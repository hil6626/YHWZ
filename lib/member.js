'use strict';
/**
 * 会员域：注册登录、会话、积分账本。
 *
 * 设计约束（重要）：
 * - 积分是站内权益凭证，只能由「管理员调整 / 注册赠送 / 站内兑换」产生，
 *   不提供任何充值、提现、转账、兑换现金的入口。
 * - 每次余额变动都写 point_logs（含变动值、变动后余额、来源、操作人），
 *   余额以账本为准，member.points 只是当前值的冗余字段。
 * - 余额不允许为负：管理员扣减也不能扣成负数。
 */
const crypto = require('node:crypto');
const { all, get, run, tx, nowISO, getSettings } = require('./db');
const { hashPassword, verifyPassword, tokenHash } = require('./auth');

const MEMBER_COOKIE = 'ylmid';
const SESSION_TTL = 7 * 24 * 3600 * 1000;
const MAX_POINTS = 99999999;

class MemberError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function normalizeUsername(input) {
  const u = String(input || '').trim();
  if (!/^[a-zA-Z0-9_]{4,20}$/.test(u)) throw new MemberError(400, 'Username must be 4-20 letters, numbers or underscores');
  return u;
}

function validatePassword(pwd) {
  const p = String(pwd || '');
  if (p.length < 8) throw new MemberError(400, 'Password must be at least 8 characters');
  if (p.length > 64) throw new MemberError(400, 'Password is too long (max 64 characters)');
  return p;
}

function publicMember(m) {
  if (!m) return null;
  return {
    id: m.id,
    username: m.username,
    nickname: m.nickname,
    avatar_url: m.avatar_url,
    level: m.level,
    points: m.points,
    status: m.status,
    created_at: m.created_at,
    last_login_at: m.last_login_at
  };
}

function memberCode(id) {
  return 'U' + String(id).padStart(6, '0');
}

function createSession(memberId, req, ip) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = Date.now() + SESSION_TTL;
  run('INSERT INTO member_sessions(token_hash, member_id, expires_at, created_at, ip, ua) VALUES(?,?,?,?,?,?)',
    tokenHash(token), memberId, expires, nowISO(), ip || '', String(req.headers['user-agent'] || '').slice(0, 300));
  return token;
}

function cookieHeader(token, req, maxAge) {
  const secure = /^https:/i.test(String(req.headers['x-forwarded-proto'] || '')) ? '; Secure' : '';
  return `${MEMBER_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

function parseCookie(req, name) {
  const raw = req.headers.cookie || '';
  const m = new RegExp('(?:^|;\\s*)' + name + '=([^;]+)').exec(raw);
  return m ? decodeURIComponent(m[1]) : '';
}

function getMemberFromReq(req) {
  const token = parseCookie(req, MEMBER_COOKIE);
  if (!token) return null;
  const th = tokenHash(token);
  const row = get('SELECT * FROM member_sessions WHERE token_hash=?', th);
  if (!row) return null;
  if (Number(row.expires_at) < Date.now()) {
    run('DELETE FROM member_sessions WHERE token_hash=?', th);
    return null;
  }
  const member = get('SELECT * FROM members WHERE id=?', row.member_id);
  if (!member || !member.status) return null;
  return member;
}

function logAction(memberId, action, detail, ip) {
  run('INSERT INTO member_logs(member_id, action, detail, ip, created_at) VALUES(?,?,?,?,?)',
    memberId, action, String(detail || '').slice(0, 300), ip || '', nowISO());
}

/** 积分变动唯一入口：写账本 + 更新余额，负数超支直接拒绝 */
function addPoints(memberId, delta, type, note, operator) {
  const change = Math.trunc(Number(delta));
  if (!Number.isFinite(change) || change === 0) throw new MemberError(400, 'Credit change must be a non-zero whole number');
  if (Math.abs(change) > 1000000) throw new MemberError(400, 'A single change cannot exceed 1,000,000');
  return tx(() => {
    const member = get('SELECT * FROM members WHERE id=?', memberId);
    if (!member) throw new MemberError(404, 'Member not found');
    const balance = Number(member.points) + change;
    if (balance < 0) throw new MemberError(400, `Not enough credits. Current balance: ${member.points}`);
    if (balance > MAX_POINTS) throw new MemberError(400, 'Credit balance exceeds the limit');
    run('UPDATE members SET points=? WHERE id=?', balance, memberId);
    run('INSERT INTO point_logs(member_id, delta, balance_after, type, note, operator, created_at) VALUES(?,?,?,?,?,?,?)',
      memberId, change, balance, type || 'adjust', String(note || '').slice(0, 200), operator || 'system', nowISO());
    return { balance, delta: change };
  });
}

function registerMember({ username, password, nickname, ip, ua, req }) {
  const settings = getSettings();
  if (String(settings.member_register_open ?? '1') !== '1') throw new MemberError(403, 'Sign-ups are closed right now');
  const u = normalizeUsername(username);
  validatePassword(password);
  if (get('SELECT id FROM members WHERE username=?', u)) throw new MemberError(409, 'That username is already taken');
  const pwd = hashPassword(String(password));
  const nick = String(nickname || '').trim().slice(0, 24) || u;
  const welcome = Math.max(0, Number(settings.member_welcome_points || 0));
  const t = nowISO();
  const r = run(
    `INSERT INTO members(username, password_hash, salt, nickname, avatar_url, level, points, status, note, created_at, register_ip)
     VALUES(?,?,?,?,?,1,0,1,'',?,?)`,
    u, pwd.hash, pwd.salt, nick, '', t, ip || ''
  );
  const id = Number(r.lastInsertRowid);
  logAction(id, 'Sign up', 'username ' + u, ip);
  if (welcome > 0) addPoints(id, welcome, 'welcome', 'Welcome credits', 'system');
  const token = createSession(id, req, ip);
  return { member: get('SELECT * FROM members WHERE id=?', id), token };
}

const loginAttempts = new Map();

function loginMember({ username, password, ip, ua, req }) {
  const key = `${ip}|${username}`;
  const rec = loginAttempts.get(key) || { count: 0, at: 0 };
  if (rec.count >= 10 && Date.now() - rec.at < 10 * 60 * 1000) {
    throw new MemberError(429, 'Too many attempts. Try again in 10 minutes.');
  }
  const u = String(username || '').trim();
  const member = get('SELECT * FROM members WHERE username=?', u);
  if (!member || !verifyPassword(String(password || ''), member.password_hash, member.salt)) {
    loginAttempts.set(key, { count: rec.count + 1, at: Date.now() });
    throw new MemberError(401, 'Wrong account or password');
  }
  if (!member.status) throw new MemberError(403, 'This account is disabled. Please contact support.');
  loginAttempts.delete(key);
  run('UPDATE members SET last_login_at=?, last_login_ip=? WHERE id=?', nowISO(), ip || '', member.id);
  logAction(member.id, 'Log in', 'Signed in from the website', ip);
  const token = createSession(member.id, req, ip);
  return { member: get('SELECT * FROM members WHERE id=?', member.id), token };
}

function logoutMember(req) {
  const token = parseCookie(req, MEMBER_COOKIE);
  if (token) run('DELETE FROM member_sessions WHERE token_hash=?', tokenHash(token));
}

function changePassword(member, oldPwd, newPwd, ip, currentToken) {
  if (!verifyPassword(String(oldPwd || ''), member.password_hash, member.salt)) {
    throw new MemberError(400, 'Current password is incorrect');
  }
  validatePassword(newPwd);
  const pwd = hashPassword(String(newPwd));
  run('UPDATE members SET password_hash=?, salt=? WHERE id=?', pwd.hash, pwd.salt, member.id);
  // 改密后其它设备上的会话失效，当前这台保留
  if (currentToken) {
    run('DELETE FROM member_sessions WHERE member_id=? AND token_hash<>?', member.id, tokenHash(currentToken));
  }
  logAction(member.id, 'Password changed', 'Changed from the website', ip);
}

function listPoints(memberId, limit = 50) {
  return all('SELECT id, delta, balance_after, type, note, operator, created_at FROM point_logs WHERE member_id=? ORDER BY id DESC LIMIT ?', memberId, Number(limit) || 50);
}

function listActions(memberId, limit = 50) {
  return all('SELECT id, action, detail, ip, created_at FROM member_logs WHERE member_id=? ORDER BY id DESC LIMIT ?', memberId, Number(limit) || 50);
}

module.exports = {
  MEMBER_COOKIE,
  SESSION_TTL,
  MemberError,
  normalizeUsername,
  validatePassword,
  publicMember,
  memberCode,
  cookieHeader,
  getMemberFromReq,
  logAction,
  addPoints,
  registerMember,
  loginMember,
  logoutMember,
  changePassword,
  listPoints,
  listActions
};