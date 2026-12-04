'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { all, get, run, tx, nowISO, setSetting, getSettings, generateInviteCode, writeAudit } = require('./db');
const { hashPassword, verifyPassword, tokenHash, can, ROLES, MODULES } = require('./auth');
const M = require('./member');
const { MultipartParser } = require('./multipart');

const SESSION_TTL = 7 * 24 * 3600 * 1000;
const COOKIE = 'ylsid';

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function send(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    ...headers
  });
  res.end(body);
}

function readBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, '请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req, limit) {
  const buf = await readBody(req, limit);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch (_) { throw new HttpError(400, 'JSON 格式错误'); }
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  raw.split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}

function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return String(fwd).split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || '';
}

function loadAdmin(req) {
  const token = parseCookies(req)[COOKIE];
  if (!token) return null;
  const th = tokenHash(token);
  const row = get('SELECT * FROM sessions WHERE token_hash=?', th);
  if (!row) return null;
  if (Number(row.expires_at) < Date.now()) {
    run('DELETE FROM sessions WHERE token_hash=?', th);
    return null;
  }
  const admin = get('SELECT id, username, role, display_name, status, created_at, last_login_at FROM admins WHERE id=?', row.admin_id);
  if (!admin || !admin.status) return null;
  return admin;
}

function requireAuth(ctx) {
  if (!ctx.admin) throw new HttpError(401, '请先登录');
  return ctx.admin;
}

function requirePerm(ctx, moduleKey, mode = 'read') {
  const admin = requireAuth(ctx);
  if (!can(admin, moduleKey, mode)) throw new HttpError(403, '当前账号没有该操作权限');
  return admin;
}

function normalizeSlug(input, fallback) {
  const s = String(input || '').trim().toLowerCase().replace(/[^a-z0-9\-_]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  return s || fallback;
}

function uniqueSlug(table, slug, excludeId) {
  let candidate = slug;
  let i = 2;
  while (true) {
    const row = get(`SELECT id FROM ${table} WHERE slug=?`, candidate);
    if (!row || Number(row.id) === Number(excludeId)) return candidate;
    candidate = `${slug}-${i++}`;
  }
}

function pageSnapshot(page) {
  return JSON.stringify({
    title: page.title,
    slug: page.slug,
    column_id: page.column_id,
    summary: page.summary,
    cover_url: page.cover_url,
    blocks: page.blocks,
    seo_title: page.seo_title,
    seo_keywords: page.seo_keywords,
    seo_desc: page.seo_desc,
    status: page.status
  });
}

function addRevision(page, kind, note, admin, payload) {
  run(
    'INSERT INTO revisions(page_id, kind, payload, snapshot, note, admin_id, username, created_at) VALUES(?,?,?,?,?,?,?,?)',
    page.id, kind, payload || page.blocks || '[]', pageSnapshot(page), note || '', admin ? admin.id : null, admin ? admin.username : 'system', nowISO()
  );
}

/* --------------------------- auth --------------------------- */

const loginAttempts = new Map();

function handleLogin(ctx) {
  const { username, password } = ctx.body || {};
  const key = `${ctx.ip}|${username}`;
  const rec = loginAttempts.get(key) || { count: 0, at: 0 };
  if (rec.count >= 8 && Date.now() - rec.at < 10 * 60 * 1000) {
    throw new HttpError(429, '尝试次数过多，请 10 分钟后再试');
  }
  if (!username || !password) throw new HttpError(400, '请输入账号和密码');
  const admin = get('SELECT * FROM admins WHERE username=?', String(username).trim());
  if (!admin || !verifyPassword(password, admin.password_hash, admin.salt)) {
    loginAttempts.set(key, { count: rec.count + 1, at: Date.now() });
    throw new HttpError(401, '账号或密码错误');
  }
  if (!admin.status) throw new HttpError(403, '该账号已被停用');
  loginAttempts.delete(key);
  const token = crypto.randomBytes(32).toString('hex');
  const expires = Date.now() + SESSION_TTL;
  run('INSERT INTO sessions(token_hash, admin_id, expires_at, created_at, ip, ua) VALUES(?,?,?,?,?,?)',
    tokenHash(token), admin.id, expires, nowISO(), ctx.ip, String(ctx.req.headers['user-agent'] || '').slice(0, 300));
  run('UPDATE admins SET last_login_at=? WHERE id=?', nowISO(), admin.id);
  writeAudit(admin, 'login', 'auth', '登录后台', ctx.ip);
  const secure = /^https:/i.test(String(ctx.req.headers['x-forwarded-proto'] || '')) ? '; Secure' : '';
  ctx.res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Set-Cookie': `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL / 1000)}${secure}`,
    'Cache-Control': 'no-store'
  });
  ctx.res.end(JSON.stringify({ ok: true, admin: { id: admin.id, username: admin.username, role: admin.role, display_name: admin.display_name } }));
}

function handleLogout(ctx) {
  const token = parseCookies(ctx.req)[COOKIE];
  if (token) run('DELETE FROM sessions WHERE token_hash=?', tokenHash(token));
  ctx.res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Set-Cookie': `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
    'Cache-Control': 'no-store'
  });
  ctx.res.end(JSON.stringify({ ok: true }));
}

/* --------------------------- pages --------------------------- */

function listPages(ctx) {
  const admin = requirePerm(ctx, 'pages');
  const q = ctx.query;
  let sql = `SELECT p.id, p.title, p.slug, p.column_id, p.summary, p.cover_url, p.status, p.is_home, p.sort_order,
    p.updated_at, p.published_at, p.blocks, p.published_blocks, c.name AS column_name
    FROM pages p LEFT JOIN columns c ON c.id = p.column_id WHERE 1=1`;
  const params = [];
  if (q.column) { sql += ' AND p.column_id=?'; params.push(Number(q.column)); }
  if (q.status) { sql += ' AND p.status=?'; params.push(q.status); }
  if (q.q) { sql += ' AND (p.title LIKE ? OR p.slug LIKE ?)'; params.push(`%${q.q}%`, `%${q.q}%`); }
  sql += ' ORDER BY p.is_home DESC, p.sort_order, p.id DESC';
  const rows = all(sql, ...params).map((r) => ({
    ...r,
    blocks: undefined,
    published_blocks: undefined,
    has_draft_changes: (r.blocks || '[]') !== (r.published_blocks || '[]')
  }));
  send(ctx.res, 200, { ok: true, items: rows, permissions: { write: can(admin, 'pages', 'write') } });
}

function getPage(ctx, id) {
  requirePerm(ctx, 'pages');
  const page = get('SELECT * FROM pages WHERE id=?', id);
  if (!page) throw new HttpError(404, '页面不存在');
  const revisions = all('SELECT id, kind, note, username, created_at FROM revisions WHERE page_id=? ORDER BY id DESC LIMIT 30', id);
  send(ctx.res, 200, { ok: true, item: page, revisions });
}

function createPage(ctx) {
  const admin = requirePerm(ctx, 'pages', 'write');
  const b = ctx.body || {};
  const title = String(b.title || '').trim();
  if (!title) throw new HttpError(400, '请填写页面标题');
  const slug = uniqueSlug('pages', normalizeSlug(b.slug || b.title, `page-${Date.now()}`), null);
  const t = nowISO();
  const r = run(
    `INSERT INTO pages(title, slug, column_id, summary, cover_url, blocks, status, is_home, sort_order, seo_title, seo_desc, created_at, updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    title, slug, b.column_id ? Number(b.column_id) : null, b.summary || '', b.cover_url || '',
    JSON.stringify(b.blocks || [{ id: 'blk_' + crypto.randomBytes(4).toString('hex'), type: 'richText', props: { html: '<p>开始编辑这一页的内容。</p>' } }]),
    'draft', 0, Number(b.sort_order) || 0, title, b.seo_desc || '', t, t
  );
  writeAudit(admin, 'create', 'page', `${title} (#${r.lastInsertRowid})`, ctx.ip);
  send(ctx.res, 200, { ok: true, id: Number(r.lastInsertRowid), slug });
}

function updatePage(ctx, id) {
  const admin = requirePerm(ctx, 'pages', 'write');
  const page = get('SELECT * FROM pages WHERE id=?', id);
  if (!page) throw new HttpError(404, '页面不存在');
  const b = ctx.body || {};
  const slug = b.slug ? uniqueSlug('pages', normalizeSlug(b.slug, page.slug), id) : page.slug;
  const blocks = Array.isArray(b.blocks) ? JSON.stringify(b.blocks) : page.blocks;
  run(
    `UPDATE pages SET title=?, slug=?, column_id=?, summary=?, cover_url=?, blocks=?, seo_title=?, seo_keywords=?, seo_desc=?, sort_order=?, updated_at=? WHERE id=?`,
    b.title !== undefined ? String(b.title) : page.title,
    slug,
    b.column_id !== undefined ? (b.column_id ? Number(b.column_id) : null) : page.column_id,
    b.summary !== undefined ? b.summary : page.summary,
    b.cover_url !== undefined ? b.cover_url : page.cover_url,
    blocks,
    b.seo_title !== undefined ? b.seo_title : page.seo_title,
    b.seo_keywords !== undefined ? b.seo_keywords : page.seo_keywords,
    b.seo_desc !== undefined ? b.seo_desc : page.seo_desc,
    b.sort_order !== undefined ? Number(b.sort_order) : page.sort_order,
    nowISO(),
    id
  );
  writeAudit(admin, 'update', 'page', `${page.title} (#${id}) 保存草稿`, ctx.ip);
  send(ctx.res, 200, { ok: true });
}

function deletePage(ctx, id) {
  const admin = requirePerm(ctx, 'pages', 'write');
  const page = get('SELECT * FROM pages WHERE id=?', id);
  if (!page) throw new HttpError(404, '页面不存在');
  if (page.is_home) throw new HttpError(400, '首页不能删除');
  run('DELETE FROM revisions WHERE page_id=?', id);
  run('DELETE FROM pages WHERE id=?', id);
  writeAudit(admin, 'delete', 'page', `${page.title} (#${id})`, ctx.ip);
  send(ctx.res, 200, { ok: true });
}

function publishPage(ctx, id) {
  const admin = requirePerm(ctx, 'publish', 'write');
  const page = get('SELECT * FROM pages WHERE id=?', id);
  if (!page) throw new HttpError(404, '页面不存在');
  const t = nowISO();
  run("UPDATE pages SET published_blocks=blocks, published_at=?, status='published', updated_at=? WHERE id=?", t, t, id);
  const fresh = get('SELECT * FROM pages WHERE id=?', id);
  addRevision(fresh, 'publish', '发布到前台', admin, page.blocks);
  writeAudit(admin, 'publish', 'page', `${page.title} (#${id})`, ctx.ip);
  send(ctx.res, 200, { ok: true, published_at: t });
}

function offlinePage(ctx, id) {
  const admin = requirePerm(ctx, 'publish', 'write');
  const page = get('SELECT * FROM pages WHERE id=?', id);
  if (!page) throw new HttpError(404, '页面不存在');
  if (page.is_home) throw new HttpError(400, '首页不能下线');
  run("UPDATE pages SET status='offline', updated_at=? WHERE id=?", nowISO(), id);
  writeAudit(admin, 'offline', 'page', `${page.title} (#${id})`, ctx.ip);
  send(ctx.res, 200, { ok: true });
}

function rollbackPage(ctx, id, revisionId) {
  const admin = requirePerm(ctx, 'publish', 'write');
  const page = get('SELECT * FROM pages WHERE id=?', id);
  if (!page) throw new HttpError(404, '页面不存在');
  const rev = get('SELECT * FROM revisions WHERE id=? AND page_id=?', revisionId, id);
  if (!rev || !rev.snapshot) throw new HttpError(404, '该版本不存在或不可回滚');
  let snap;
  try { snap = JSON.parse(rev.snapshot); } catch (_) { throw new HttpError(400, '版本数据损坏'); }
  const currentSnap = pageSnapshot(page);
  run(
    'UPDATE pages SET title=?, blocks=?, published_blocks=?, seo_title=?, seo_keywords=?, seo_desc=?, summary=?, status=?, published_at=?, updated_at=? WHERE id=?',
    snap.title || page.title, snap.blocks, snap.blocks, snap.seo_title || '', snap.seo_keywords || '', snap.seo_desc || '',
    snap.summary || '', 'published', nowISO(), nowISO(), id
  );
  const fresh = get('SELECT * FROM pages WHERE id=?', id);
  run('INSERT INTO revisions(page_id, kind, payload, snapshot, note, admin_id, username, created_at) VALUES(?,?,?,?,?,?,?,?)',
    id, 'rollback-backup', page.blocks || '[]', currentSnap, '回滚前自动备份', admin.id, admin.username, nowISO());
  run('INSERT INTO revisions(page_id, kind, payload, snapshot, note, admin_id, username, created_at) VALUES(?,?,?,?,?,?,?,?)',
    id, 'rollback', fresh.blocks || '[]', pageSnapshot(fresh), `回滚到版本 #${rev.id}`, admin.id, admin.username, nowISO());
  writeAudit(admin, 'rollback', 'page', `${page.title} (#${id}) → 版本 #${rev.id}`, ctx.ip);
  send(ctx.res, 200, { ok: true });
}

function duplicatePage(ctx, id) {
  const admin = requirePerm(ctx, 'pages', 'write');
  const page = get('SELECT * FROM pages WHERE id=?', id);
  if (!page) throw new HttpError(404, '页面不存在');
  const t = nowISO();
  const slug = uniqueSlug('pages', `${page.slug}-copy`, null);
  const r = run(
    `INSERT INTO pages(title, slug, column_id, summary, cover_url, blocks, status, is_home, sort_order, seo_title, seo_keywords, seo_desc, created_at, updated_at)
     VALUES(?,?,?,?,?,?,?,0,?,?,?,?,?,?)`,
    `${page.title}（副本）`, slug, page.column_id, page.summary, page.cover_url, page.blocks, 'draft',
    page.sort_order, page.seo_title, page.seo_keywords, page.seo_desc, t, t
  );
  writeAudit(admin, 'duplicate', 'page', `${page.title} → ${slug}`, ctx.ip);
  send(ctx.res, 200, { ok: true, id: Number(r.lastInsertRowid) });
}

function publishAll(ctx) {
  const admin = requirePerm(ctx, 'publish', 'write');
  const pending = all("SELECT * FROM pages WHERE published_blocks IS NULL OR published_blocks <> blocks OR status='draft'");
  const t = nowISO();
  tx(() => {
    for (const p of pending) {
      run("UPDATE pages SET published_blocks=blocks, published_at=?, status='published', updated_at=? WHERE id=?", t, t, p.id);
      run('INSERT INTO revisions(page_id, kind, payload, snapshot, note, admin_id, username, created_at) VALUES(?,?,?,?,?,?,?,?)',
        p.id, 'publish', p.blocks || '[]', pageSnapshot(p), '全站发布', admin.id, admin.username, t);
    }
  });
  writeAudit(admin, 'publish-all', 'site', `发布 ${pending.length} 个页面`, ctx.ip);
  send(ctx.res, 200, { ok: true, count: pending.length, published_at: t });
}

/* --------------------------- generic CRUD --------------------------- */

const SIMPLE_MODULES = {
  columns: {
    table: 'columns',
    fields: ['name', 'slug', 'parent_id', 'sort_order', 'visible', 'seo_title', 'seo_desc'],
    required: ['name'],
    order: 'sort_order, id'
  },
  banners: {
    table: 'banners',
    fields: ['title', 'subtitle', 'image_url', 'link_url', 'link_target', 'position', 'sort_order', 'visible'],
    required: ['image_url'],
    order: 'sort_order, id'
  },
  links: {
    table: 'links',
    fields: ['label', 'url', 'target', 'position', 'sort_order', 'visible'],
    required: ['label', 'url'],
    order: 'sort_order, id'
  },
  components: {
    table: 'components',
    fields: ['name', 'type', 'config', 'position', 'sort_order', 'visible'],
    required: ['name', 'type'],
    order: 'sort_order, id'
  },
  forms: {
    table: 'forms',
    fields: ['name', 'fields', 'submit_text', 'success_text'],
    required: ['name'],
    order: 'id DESC'
  },
  media: {
    table: 'media',
    fields: ['type', 'title', 'url', 'cover_url', 'mime', 'size', 'width', 'height', 'duration', 'sort_order'],
    required: ['url'],
    order: 'sort_order, id DESC'
  }
};

function coerceValue(field, value) {
  if (value === undefined) return undefined;
  if (['config', 'fields'].includes(field)) return typeof value === 'string' ? value : JSON.stringify(value || (field === 'fields' ? [] : {}));
  if (['sort_order', 'visible', 'parent_id', 'size', 'width', 'height', 'duration'].includes(field)) {
    if (value === '' || value === null) return field === 'parent_id' ? null : 0;
    return Number(value) || 0;
  }
  return value;
}

function moduleHandler(moduleKey) {
  const conf = SIMPLE_MODULES[moduleKey];
  const table = conf.table;
  return {
    list(ctx) {
      requirePerm(ctx, moduleKey);
      let sql = `SELECT * FROM ${table} ORDER BY ${conf.order}`;
      if (moduleKey === 'media' && ctx.query.type) {
        send(ctx.res, 200, { ok: true, items: all('SELECT * FROM media WHERE type=? ORDER BY sort_order, id DESC', ctx.query.type) });
        return;
      }
      send(ctx.res, 200, { ok: true, items: all(sql) });
    },
    create(ctx) {
      const admin = requirePerm(ctx, moduleKey, 'write');
      const b = ctx.body || {};
      for (const req of conf.required) if (!b[req]) throw new HttpError(400, `缺少必填项：${req}`);
      const row = {};
      for (const f of conf.fields) {
        let v = coerceValue(f, b[f]);
        if (v === undefined) continue;
        row[f] = v;
      }
      if (moduleKey === 'columns' || moduleKey === 'pages') {
        row.slug = uniqueSlug(table, normalizeSlug(row.slug || row.name || '', `${moduleKey}-${Date.now()}`), null);
      }
      const keys = Object.keys(row);
      const sql = `INSERT INTO ${table}(${keys.join(',')}, created_at) VALUES(${keys.map(() => '?').join(',')}, ?)`;
      const r = run(sql, ...keys.map((k) => row[k]), nowISO());
      writeAudit(admin, 'create', moduleKey, `#${r.lastInsertRowid} ${row.name || row.title || row.label || ''}`, ctx.ip);
      send(ctx.res, 200, { ok: true, id: Number(r.lastInsertRowid) });
    },
    update(ctx, id) {
      const admin = requirePerm(ctx, moduleKey, 'write');
      const existing = get(`SELECT * FROM ${table} WHERE id=?`, id);
      if (!existing) throw new HttpError(404, '记录不存在');
      const b = ctx.body || {};
      const sets = [];
      const params = [];
      for (const f of conf.fields) {
        if (b[f] === undefined) continue;
        let v = coerceValue(f, b[f]);
        if ((moduleKey === 'columns') && f === 'slug') v = uniqueSlug(table, normalizeSlug(v, existing.slug), id);
        sets.push(`${f}=?`);
        params.push(v);
      }
      if (!sets.length) { send(ctx.res, 200, { ok: true }); return; }
      run(`UPDATE ${table} SET ${sets.join(', ')} WHERE id=?`, ...params, id);
      writeAudit(admin, 'update', moduleKey, `#${id}`, ctx.ip);
      send(ctx.res, 200, { ok: true });
    },
    remove(ctx, id) {
      const admin = requirePerm(ctx, moduleKey, 'write');
      const existing = get(`SELECT * FROM ${table} WHERE id=?`, id);
      if (!existing) throw new HttpError(404, '记录不存在');
      if (moduleKey === 'columns') {
        const used = get('SELECT COUNT(*) AS c FROM pages WHERE column_id=?', id);
        if (used && used.c > 0) throw new HttpError(400, '该栏目下还有页面，不能删除');
      }
      if (moduleKey === 'forms') {
        run('DELETE FROM submissions WHERE form_id=?', id);
      }
      run(`DELETE FROM ${table} WHERE id=?`, id);
      writeAudit(admin, 'delete', moduleKey, `#${id}`, ctx.ip);
      send(ctx.res, 200, { ok: true });
    },
    move(ctx, id) {
      const admin = requirePerm(ctx, moduleKey, 'write');
      const dir = (ctx.body || {}).direction === 'up' ? -1 : 1;
      const rows = all(`SELECT id, sort_order FROM ${table} ORDER BY ${conf.order}`);
      const idx = rows.findIndex((r) => Number(r.id) === Number(id));
      if (idx < 0) throw new HttpError(404, '记录不存在');
      const swap = rows[idx + dir];
      if (!swap) { send(ctx.res, 200, { ok: true }); return; }
      tx(() => {
        run(`UPDATE ${table} SET sort_order=? WHERE id=?`, Number(swap.sort_order), id);
        run(`UPDATE ${table} SET sort_order=? WHERE id=?`, Number(rows[idx].sort_order), swap.id);
      });
      writeAudit(admin, 'move', moduleKey, `#${id} ${dir < 0 ? '上移' : '下移'}`, ctx.ip);
      send(ctx.res, 200, { ok: true });
    }
  };
}

/* --------------------------- uploads --------------------------- */

async function handleUpload(ctx) {
  const admin = requirePerm(ctx, 'media', 'write');
  const ct = String(ctx.req.headers['content-type'] || '');
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ct);
  if (!ct.startsWith('multipart/form-data') || !m) throw new HttpError(400, '请使用 multipart/form-data 上传');
  const boundary = m[1] || m[2];
  const uploadDir = ctx.uploadDir;
  const parser = new MultipartParser(boundary, {
    limit: 320 * 1024 * 1024,
    maxFileSize: 300 * 1024 * 1024,
    uploadDir
  });
  await new Promise((resolve, reject) => {
    ctx.req.on('data', (c) => parser.feed(c));
    ctx.req.on('end', resolve);
    ctx.req.on('error', reject);
  });
  const out = parser.end();
  if (out.error) {
    for (const f of out.files) { try { fs.unlinkSync(path.join(uploadDir, f.stored)); } catch (_) { /* ignore */ } }
    throw new HttpError(400, out.error);
  }
  if (!out.files.length) throw new HttpError(400, '没有收到文件');

  const replaceId = out.fields.replaceId ? Number(out.fields.replaceId) : 0;
  const created = [];
  const t = nowISO();
  for (const f of out.files) {
    if (replaceId) {
      const old = get('SELECT * FROM media WHERE id=?', replaceId);
      if (old) {
        run('UPDATE media SET type=?, url=?, mime=?, size=?, title=?, created_at=? WHERE id=?',
          f.kind, f.path, f.mime, f.size, out.fields.title || old.title, t, replaceId);
        if (old.url && old.url.startsWith('/uploads/') && !old.url.includes('/seed/')) {
          try { fs.unlinkSync(path.join(uploadDir, path.basename(old.url))); } catch (_) { /* ignore */ }
        }
        created.push(get('SELECT * FROM media WHERE id=?', replaceId));
        continue;
      }
    }
    const r = run('INSERT INTO media(type, title, url, cover_url, mime, size, sort_order, created_at) VALUES(?,?,?,?,?,?,?,?)',
      f.kind, out.fields.title || f.filename.replace(/\.[^.]+$/, ''), f.path, '', f.mime, f.size, Date.now() % 100000, t);
    created.push(get('SELECT * FROM media WHERE id=?', r.lastInsertRowid));
  }
  writeAudit(admin, 'upload', 'media', created.map((c) => c.url).join(', ').slice(0, 200), ctx.ip);
  send(ctx.res, 200, { ok: true, items: created });
}

function deleteMedia(ctx, id) {
  const admin = requirePerm(ctx, 'media', 'write');
  const row = get('SELECT * FROM media WHERE id=?', id);
  if (!row) throw new HttpError(404, '文件不存在');
  run('DELETE FROM media WHERE id=?', id);
  if (row.url && row.url.startsWith('/uploads/') && !row.url.includes('/seed/')) {
    try { fs.unlinkSync(path.join(ctx.uploadDir, path.basename(row.url))); } catch (_) { /* ignore */ }
  }
  writeAudit(admin, 'delete', 'media', row.url, ctx.ip);
  send(ctx.res, 200, { ok: true });
}

/* --------------------------- settings / admins / misc --------------------------- */

function saveSettings(ctx) {
  const admin = requirePerm(ctx, 'settings', 'write');
  const b = ctx.body || {};
  const allowed = ['site_name', 'site_full_name', 'site_slogan', 'logo_text', 'logo_url', 'seo_title', 'seo_keywords', 'seo_description',
    'domain', 'footer_text', 'contact_phone', 'contact_email', 'contact_address', 'icp', 'copyright', 'theme_color',
    'contact_modal_title', 'contact_modal_lead', 'contact_modal_body', 'contact_modal_note', 'contact_modal_link_label', 'contact_modal_link_url',
    'points_label', 'member_welcome_points', 'member_register_open', 'support_url', 'live_url', 'member_notice'];
  const guarded = ['member_welcome_points', 'member_register_open', 'support_url', 'live_url', 'contact_modal_link_url'];
  for (const k of allowed) {
    if (b[k] === undefined || guarded.includes(k)) continue;
    setSetting(k, String(b[k]).trim());
  }

  // 会员相关设置需要校验，避免把前台弄坏
  if (b.member_welcome_points !== undefined) {
    const v = Number(b.member_welcome_points);
    if (!Number.isInteger(v) || v < 0 || v > 1000000) throw new HttpError(400, '注册赠送积分需为 0 - 1000000 的整数');
    setSetting('member_welcome_points', String(v));
  }
  if (b.member_register_open !== undefined) {
    setSetting('member_register_open', String(b.member_register_open) === '1' ? '1' : '0');
  }
  for (const k of ['support_url', 'live_url', 'contact_modal_link_url']) {
    if (b[k] === undefined) continue;
    const v = String(b[k]).trim();
    if (v === '') { setSetting(k, ''); continue; }
    if (!/^https?:\/\/[^\s]+$/i.test(v)) throw new HttpError(400, '客服 / 直播地址需以 http:// 或 https:// 开头');
    if (v.length > 500) throw new HttpError(400, '地址过长（上限 500 字符）');
    setSetting(k, v);
  }
  if (b.points_label !== undefined && String(b.points_label).trim() === '') setSetting('points_label', '积分');

  writeAudit(admin, 'update', 'settings', Object.keys(b).join(','), ctx.ip);
  send(ctx.res, 200, { ok: true, settings: getSettings() });
}

function listAdmins(ctx) {
  requirePerm(ctx, 'admins');
  const items = all('SELECT id, username, role, display_name, status, created_at, last_login_at FROM admins ORDER BY id');
  send(ctx.res, 200, { ok: true, items, roles: Object.entries(ROLES).map(([k, v]) => ({ key: k, label: v.label })) });
}

function createAdmin(ctx) {
  const admin = requirePerm(ctx, 'admins', 'write');
  const b = ctx.body || {};
  const username = String(b.username || '').trim();
  const password = String(b.password || '');
  if (!/^[a-zA-Z0-9_.-]{3,24}$/.test(username)) throw new HttpError(400, '账号需为 3-24 位字母、数字、下划线');
  if (password.length < 8) throw new HttpError(400, '密码至少 8 位');
  if (!ROLES[b.role]) throw new HttpError(400, '角色不合法');
  if (get('SELECT id FROM admins WHERE username=?', username)) throw new HttpError(400, '该账号已存在');
  const h = hashPassword(password);
  const r = run('INSERT INTO admins(username, password_hash, salt, role, display_name, status, created_at) VALUES(?,?,?,?,?,1,?)',
    username, h.hash, h.salt, b.role, b.display_name || username, nowISO());
  writeAudit(admin, 'create', 'admin', `${username} (${b.role})`, ctx.ip);
  send(ctx.res, 200, { ok: true, id: Number(r.lastInsertRowid) });
}

function updateAdmin(ctx, id) {
  const admin = requirePerm(ctx, 'admins', 'write');
  const target = get('SELECT * FROM admins WHERE id=?', id);
  if (!target) throw new HttpError(404, '账号不存在');
  const b = ctx.body || {};
  if (b.role && !ROLES[b.role]) throw new HttpError(400, '角色不合法');
  if (Number(id) === Number(admin.id) && b.status !== undefined && !b.status) throw new HttpError(400, '不能停用自己的账号');
  if (Number(id) === 1 && b.role && b.role !== 'super') throw new HttpError(400, '内置超级管理员角色不可变更');
  const sets = [];
  const params = [];
  for (const f of ['role', 'display_name', 'status']) {
    if (b[f] === undefined) continue;
    sets.push(`${f}=?`);
    params.push(f === 'status' ? Number(b[f]) : b[f]);
  }
  if (b.password) {
    if (String(b.password).length < 8) throw new HttpError(400, '密码至少 8 位');
    const h = hashPassword(String(b.password));
    sets.push('password_hash=?', 'salt=?');
    params.push(h.hash, h.salt);
    run('DELETE FROM sessions WHERE admin_id=?', id);
  }
  if (sets.length) run(`UPDATE admins SET ${sets.join(', ')} WHERE id=?`, ...params, id);
  writeAudit(admin, 'update', 'admin', `#${id} ${target.username}`, ctx.ip);
  send(ctx.res, 200, { ok: true });
}

function deleteAdmin(ctx, id) {
  const admin = requirePerm(ctx, 'admins', 'write');
  if (Number(id) === 1) throw new HttpError(400, '内置超级管理员不能删除');
  if (Number(id) === Number(admin.id)) throw new HttpError(400, '不能删除当前登录账号');
  const target = get('SELECT * FROM admins WHERE id=?', id);
  if (!target) throw new HttpError(404, '账号不存在');
  run('DELETE FROM sessions WHERE admin_id=?', id);
  run('DELETE FROM admins WHERE id=?', id);
  writeAudit(admin, 'delete', 'admin', target.username, ctx.ip);
  send(ctx.res, 200, { ok: true });
}

function changeOwnPassword(ctx) {
  const admin = requireAuth(ctx);
  const b = ctx.body || {};
  const row = get('SELECT * FROM admins WHERE id=?', admin.id);
  if (!verifyPassword(b.oldPassword || '', row.password_hash, row.salt)) throw new HttpError(400, '原密码不正确');
  if (String(b.newPassword || '').length < 8) throw new HttpError(400, '新密码至少 8 位');
  const h = hashPassword(String(b.newPassword));
  run('UPDATE admins SET password_hash=?, salt=? WHERE id=?', h.hash, h.salt, admin.id);
  run('DELETE FROM sessions WHERE admin_id=? AND token_hash<>?', admin.id, tokenHash(parseCookies(ctx.req)[COOKIE] || ''));
  writeAudit(admin, 'password', 'admin', '修改本人密码', ctx.ip);
  send(ctx.res, 200, { ok: true });
}

function stats(ctx) {
  requirePerm(ctx, 'dashboard');
  const counts = {
    pages: get('SELECT COUNT(*) AS c FROM pages').c,
    published: get("SELECT COUNT(*) AS c FROM pages WHERE status='published'").c,
    drafts: get("SELECT COUNT(*) AS c FROM pages WHERE status<>'published' OR published_blocks IS NULL OR published_blocks <> blocks").c,
    columns: get('SELECT COUNT(*) AS c FROM columns').c,
    media: get('SELECT COUNT(*) AS c FROM media').c,
    images: get("SELECT COUNT(*) AS c FROM media WHERE type='image'").c,
    videos: get("SELECT COUNT(*) AS c FROM media WHERE type='video'").c,
    leads: get('SELECT COUNT(*) AS c FROM submissions').c,
    unread: get('SELECT COUNT(*) AS c FROM submissions WHERE is_read=0').c,
    members: get('SELECT COUNT(*) AS c FROM members').c,
    members_active: get('SELECT COUNT(*) AS c FROM members WHERE status=1').c,
    points_total: get('SELECT COALESCE(SUM(points),0) AS c FROM members').c
  };
  const recent = all('SELECT id, title, slug, status, updated_at, published_at FROM pages ORDER BY updated_at DESC LIMIT 6');
  const leads = all('SELECT s.id, s.data, s.created_at, s.is_read, f.name AS form_name FROM submissions s LEFT JOIN forms f ON f.id=s.form_id ORDER BY s.id DESC LIMIT 5');
  const publishLog = all("SELECT id, page_id, kind, note, username, created_at FROM revisions ORDER BY id DESC LIMIT 8");
  send(ctx.res, 200, { ok: true, counts, recent, leads, publishLog, settings: getSettings() });
}

function listAudit(ctx) {
  requirePerm(ctx, 'audit');
  const limit = Math.min(Number(ctx.query.limit) || 100, 300);
  send(ctx.res, 200, { ok: true, items: all('SELECT * FROM audit ORDER BY id DESC LIMIT ?', limit) });
}

function listSubmissions(ctx) {
  requirePerm(ctx, 'forms');
  const items = all('SELECT s.*, f.name AS form_name FROM submissions s LEFT JOIN forms f ON f.id=s.form_id ORDER BY s.id DESC LIMIT 200');
  send(ctx.res, 200, { ok: true, items });
}

function markSubmission(ctx, id) {
  requirePerm(ctx, 'forms', 'write');
  run('UPDATE submissions SET is_read=1 WHERE id=?', id);
  send(ctx.res, 200, { ok: true });
}

function deleteSubmission(ctx, id) {
  requirePerm(ctx, 'forms', 'write');
  run('DELETE FROM submissions WHERE id=?', id);
  send(ctx.res, 200, { ok: true });
}

function submitLead(ctx) {
  const b = ctx.body || {};
  const formId = Number(b.formId) || 1;
  const form = get('SELECT * FROM forms WHERE id=?', formId);
  if (!form) throw new HttpError(404, '表单不存在');
  let fields = [];
  try { fields = JSON.parse(form.fields || '[]'); } catch (_) { fields = []; }
  const data = {};
  for (const f of fields) {
    const v = String((b.data || {})[f.key] ?? '').trim();
    if (f.required && !v) throw new HttpError(400, `请填写${f.label}`);
    if (v.length > 2000) throw new HttpError(400, `${f.label}内容过长`);
    data[f.key] = v;
  }
  if (!Object.values(data).some((v) => v)) throw new HttpError(400, 'Please fill in the form');
  const r = run('INSERT INTO submissions(form_id, data, ip, ua, created_at) VALUES(?,?,?,?,?)',
    formId, JSON.stringify(data), ctx.ip, String(ctx.req.headers['user-agent'] || '').slice(0, 300), nowISO());
  send(ctx.res, 200, { ok: true, id: Number(r.lastInsertRowid), message: form.success_text });
}

/* --------------------------- 会员：前台自助 --------------------------- */

function requireMember(ctx) {
  const m = M.getMemberFromReq(ctx.req);
  if (!m) throw new HttpError(401, 'Please log in first');
  return m;
}

function sendMember(ctx, member, token, status) {
  const settings = getSettings();
  const payload = {
    ok: true,
    member: { ...M.publicMember(member), code: M.memberCode(member.id) },
    points_label: settings.points_label || 'Credits'
  };
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
  if (token) headers['Set-Cookie'] = M.cookieHeader(token, ctx.req, Math.floor(M.SESSION_TTL / 1000));
  ctx.res.writeHead(status || 200, headers);
  ctx.res.end(JSON.stringify(payload));
}

function memberRegister(ctx) {
  const b = ctx.body || {};
  const out = M.registerMember({
    username: b.username,
    password: b.password,
    nickname: b.nickname,
    inviteCode: b.inviteCode,
    captchaToken: b.captchaToken,
    captchaAnswer: b.captchaAnswer,
    ip: ctx.ip,
    req: ctx.req
  });
  writeAudit(null, 'member_register', 'member', `${out.member.username} (#${out.member.id})`, ctx.ip);
  sendMember(ctx, out.member, out.token);
}

function memberRegistrationCaptcha(ctx) {
  send(ctx.res, 200, { ok: true, ...M.createRegistrationCaptcha() });
}

function memberLogin(ctx) {
  const b = ctx.body || {};
  const out = M.loginMember({ username: b.username, password: b.password, ip: ctx.ip, req: ctx.req });
  sendMember(ctx, out.member, out.token);
}

function memberLogout(ctx) {
  M.logoutMember(ctx.req);
  ctx.res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Set-Cookie': `${M.MEMBER_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
    'Cache-Control': 'no-store'
  });
  ctx.res.end(JSON.stringify({ ok: true }));
}

function memberMe(ctx) {
  const member = requireMember(ctx);
  send(ctx.res, 200, {
    ok: true,
    member: { ...M.publicMember(member), code: M.memberCode(member.id) },
    points: M.listPoints(member.id, 30),
    actions: M.listActions(member.id, 30),
    points_label: getSettings().points_label || 'Credits',
    notice: getSettings().member_notice || ''
  });
}

function memberProfile(ctx) {
  const member = requireMember(ctx);
  const b = ctx.body || {};
  const nickname = String(b.nickname || '').trim();
  if (nickname.length < 1 || nickname.length > 24) throw new HttpError(400, 'Nickname must be 1-24 characters');
  run('UPDATE members SET nickname=? WHERE id=?', nickname, member.id);
  M.logAction(member.id, 'Profile updated', 'nickname set to ' + nickname, ctx.ip);
  send(ctx.res, 200, { ok: true, member: { ...M.publicMember(get('SELECT * FROM members WHERE id=?', member.id)), code: M.memberCode(member.id) } });
}

function memberPassword(ctx) {
  const member = requireMember(ctx);
  const b = ctx.body || {};
  const token = (parseCookies(ctx.req)[M.MEMBER_COOKIE] || '');
  M.changePassword(member, b.oldPassword, b.newPassword, ctx.ip, token);
  send(ctx.res, 200, { ok: true });
}

function memberActivationRequest(ctx) {
  const member = requireMember(ctx);
  const b = ctx.body || {};
  const request = M.createActivationRequest(member.id, b, ctx.ip);
  writeAudit(null, 'activation_request', 'member', `${member.username} (#${member.id}) · ${request.category} · ${request.rating} · ${request.points} · TimeID ${request.cycle_id}`, ctx.ip);
  send(ctx.res, 200, { ok: true, request });
}

/* --------------------------- 会员：后台管理 --------------------------- */

function listMembers(ctx) {
  requirePerm(ctx, 'members');
  const q = ctx.query;
  let sql = 'SELECT id, username, nickname, avatar_url, level, points, status, note, created_at, last_login_at FROM members WHERE 1=1';
  const params = [];
  if (q.status === '0' || q.status === '1') { sql += ' AND status=?'; params.push(Number(q.status)); }
  if (q.q) { sql += ' AND (username LIKE ? OR nickname LIKE ?)'; params.push(`%${q.q}%`, `%${q.q}%`); }
  sql += ' ORDER BY id DESC';
  const rows = all(sql, ...params).map((m) => ({ ...m, code: M.memberCode(m.id) }));
  const stats = get('SELECT COUNT(*) AS total, COALESCE(SUM(points),0) AS points FROM members');
  send(ctx.res, 200, { ok: true, items: rows, summary: { total: stats.total, points: stats.points }, permissions: { write: can(ctx.admin, 'members', 'write') } });
}

function listVisitors(ctx) {
  requirePerm(ctx, 'visitors');
  const search = String(ctx.query.q || '').trim().slice(0, 100);
  const page = Math.max(1, Math.min(10000, Number(ctx.query.page) || 1));
  const limit = Math.max(1, Math.min(100, Number(ctx.query.limit) || 50));
  const where = [];
  const params = [];
  if (search) {
    const pattern = `%${search}%`;
    where.push('(v.ip LIKE ? OR v.path LIKE ? OR v.device_type LIKE ? OR v.os LIKE ? OR v.browser LIKE ? OR m.username LIKE ? OR m.nickname LIKE ?)');
    params.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = Number(get(
    `SELECT COUNT(*) AS count FROM visitor_logs v LEFT JOIN members m ON m.id=v.member_id ${clause}`,
    ...params
  ).count);
  const items = all(
    `SELECT v.id,v.ip,v.path,v.device_type,v.os,v.browser,v.member_id,v.created_at,m.username,m.nickname
     FROM visitor_logs v LEFT JOIN members m ON m.id=v.member_id ${clause}
     ORDER BY v.id DESC LIMIT ? OFFSET ?`,
    ...params, limit, (page - 1) * limit
  );
  send(ctx.res, 200, { ok: true, items, total, page, limit, pages: Math.ceil(total / limit) });
}

function listInviteCodes(ctx) {
  const admin = requirePerm(ctx, 'members');
  const canWrite = can(admin, 'members', 'write');
  const items = all('SELECT id, code, created_by, created_at, used_by, used_at, revoked_at FROM invite_codes ORDER BY id DESC')
    .map((item) => ({
      ...item,
      code: canWrite ? item.code : `********${item.code.slice(-4)}`,
      status: item.revoked_at ? 'revoked' : item.used_at ? 'used' : 'available'
    }));
  send(ctx.res, 200, { ok: true, items, permissions: { write: canWrite } });
}

function createInviteCodes(ctx) {
  const admin = requirePerm(ctx, 'members', 'write');
  const count = Number((ctx.body || {}).count ?? 1);
  if (!Number.isInteger(count) || count < 1 || count > 50) {
    throw new HttpError(400, 'Generate between 1 and 50 invitation codes');
  }
  const createdAt = nowISO();
  const items = tx(() => {
    const created = [];
    for (let i = 0; i < count; i++) {
      let code;
      do { code = generateInviteCode(); } while (get('SELECT id FROM invite_codes WHERE code=?', code));
      const result = run('INSERT INTO invite_codes(code, created_by, created_at) VALUES(?,?,?)',
        code, admin.username, createdAt);
      created.push(get('SELECT id, code, created_by, created_at, used_by, used_at, revoked_at FROM invite_codes WHERE id=?',
        Number(result.lastInsertRowid)));
    }
    return created;
  });
  writeAudit(admin, 'create', 'invite_codes', `Issued ${items.length} invitation code(s)`, ctx.ip);
  send(ctx.res, 200, { ok: true, items });
}

function revokeInviteCode(ctx, id) {
  const admin = requirePerm(ctx, 'members', 'write');
  const invite = get('SELECT * FROM invite_codes WHERE id=?', Number(id));
  if (!invite) throw new HttpError(404, 'Invitation code not found');
  if (invite.used_at) throw new HttpError(409, 'A redeemed invitation code cannot be revoked');
  if (invite.revoked_at) throw new HttpError(409, 'This invitation code is already revoked');
  run('UPDATE invite_codes SET revoked_at=? WHERE id=? AND used_at IS NULL AND revoked_at IS NULL', nowISO(), invite.id);
  writeAudit(admin, 'revoke', 'invite_code', invite.code, ctx.ip);
  send(ctx.res, 200, { ok: true });
}

function getMemberDetail(ctx, id) {
  requirePerm(ctx, 'members');
  const member = get('SELECT * FROM members WHERE id=?', Number(id));
  if (!member) throw new HttpError(404, '会员不存在');
  send(ctx.res, 200, {
    ok: true,
    member: { ...member, password_hash: undefined, salt: undefined, code: M.memberCode(member.id) },
    points: M.listPoints(member.id, 100),
    actions: M.listActions(member.id, 100),
    activationRequests: M.listActivationRequests(member.id, 100)
  });
}

function createMember(ctx) {
  const admin = requirePerm(ctx, 'members', 'write');
  const b = ctx.body || {};
  const username = M.normalizeUsername(b.username);
  M.validatePassword(b.password);
  if (get('SELECT id FROM members WHERE username=?', username)) throw new HttpError(409, '该用户名已存在');
  const pwd = hashPassword(String(b.password));
  const t = nowISO();
  const r = run(
    `INSERT INTO members(username, password_hash, salt, nickname, avatar_url, level, points, status, note, created_at, register_ip)
     VALUES(?,?,?,?,?,?,0,?,?,?,?)`,
    username, pwd.hash, pwd.salt, String(b.nickname || username).trim().slice(0, 24), b.avatar_url || '',
    Number(b.level) || 1, Number(b.status) === 0 ? 0 : 1, String(b.note || '').slice(0, 200), t, ctx.ip
  );
  const id = Number(r.lastInsertRowid);
  M.logAction(id, 'Created', 'created by admin ' + admin.username, ctx.ip);
  const initial = Number(b.points) || 0;
  if (initial > 0) M.addPoints(id, initial, 'init', 'Initial credits set by admin', admin.username);
  writeAudit(admin, 'create', 'member', `${username} (#${id})`, ctx.ip);
  send(ctx.res, 200, { ok: true, id });
}

function updateMember(ctx, id) {
  const admin = requirePerm(ctx, 'members', 'write');
  const member = get('SELECT * FROM members WHERE id=?', Number(id));
  if (!member) throw new HttpError(404, '会员不存在');
  const b = ctx.body || {};
  const nickname = b.nickname !== undefined ? String(b.nickname).trim().slice(0, 24) : member.nickname;
  const level = b.level !== undefined ? Math.max(1, Math.min(99, Number(b.level) || 1)) : member.level;
  const status = b.status !== undefined ? (Number(b.status) ? 1 : 0) : member.status;
  const note = b.note !== undefined ? String(b.note).slice(0, 200) : member.note;
  const avatar = b.avatar_url !== undefined ? String(b.avatar_url).slice(0, 500) : member.avatar_url;
  run('UPDATE members SET nickname=?, level=?, status=?, note=?, avatar_url=? WHERE id=?', nickname, level, status, note, avatar, member.id);
  if (status === 0 && member.status === 1) {
    run('DELETE FROM member_sessions WHERE member_id=?', member.id);
    M.logAction(member.id, 'Account disabled', 'disabled by admin ' + admin.username, ctx.ip);
  } else if (status === 1 && member.status === 0) {
    M.logAction(member.id, 'Account enabled', 'enabled by admin ' + admin.username, ctx.ip);
  } else {
    M.logAction(member.id, 'Profile updated', 'updated by admin ' + admin.username, ctx.ip);
  }
  writeAudit(admin, 'update', 'member', `${member.username} (#${member.id})`, ctx.ip);
  send(ctx.res, 200, { ok: true });
}

function adjustMemberPoints(ctx, id) {
  const admin = requirePerm(ctx, 'members', 'write');
  const b = ctx.body || {};
  const member = get('SELECT * FROM members WHERE id=?', Number(id));
  if (!member) throw new HttpError(404, '会员不存在');
  const delta = Math.trunc(Number(b.delta));
  if (!Number.isFinite(delta) || delta === 0) throw new HttpError(400, 'Enter a non-zero whole number of credits');
  const out = M.addPoints(member.id, delta, 'admin', String(b.note || '').trim() || 'Adjusted by admin', admin.username);
  M.logAction(member.id, 'Credits adjusted', `${delta > 0 ? '+' : ''}${delta} → balance ${out.balance} (by ${admin.username})`, ctx.ip);
  writeAudit(admin, 'points', 'member', `${member.username} ${delta > 0 ? '+' : ''}${delta} → ${out.balance}`, ctx.ip);
  send(ctx.res, 200, { ok: true, balance: out.balance });
}

function reviewMemberActivation(ctx, memberId, requestId) {
  const admin = requirePerm(ctx, 'members', 'write');
  const b = ctx.body || {};
  const decision = String(b.decision || '');
  const out = M.reviewActivationRequest(
    Number(memberId), Number(requestId), decision, b.reviewNote, admin.username, ctx.ip
  );
  writeAudit(admin, 'activation_review', 'member', `request #${out.id} ${out.status}`, ctx.ip);
  send(ctx.res, 200, { ok: true, request: out });
}

function resetMemberPassword(ctx, id) {
  const admin = requirePerm(ctx, 'members', 'write');
  const member = get('SELECT * FROM members WHERE id=?', Number(id));
  if (!member) throw new HttpError(404, '会员不存在');
  const pwd = String((ctx.body || {}).password || '');
  M.validatePassword(pwd);
  const h = hashPassword(pwd);
  run('UPDATE members SET password_hash=?, salt=? WHERE id=?', h.hash, h.salt, member.id);
  run('DELETE FROM member_sessions WHERE member_id=?', member.id);
  M.logAction(member.id, 'Password reset', 'reset by admin ' + admin.username, ctx.ip);
  writeAudit(admin, 'reset_password', 'member', `${member.username} (#${member.id})`, ctx.ip);
  send(ctx.res, 200, { ok: true });
}

function deleteMember(ctx, id) {
  const admin = requirePerm(ctx, 'members', 'write');
  const member = get('SELECT * FROM members WHERE id=?', Number(id));
  if (!member) throw new HttpError(404, '会员不存在');
  tx(() => {
    run('DELETE FROM member_sessions WHERE member_id=?', member.id);
    run('DELETE FROM point_logs WHERE member_id=?', member.id);
    run('DELETE FROM member_logs WHERE member_id=?', member.id);
    run('DELETE FROM activation_requests WHERE member_id=?', member.id);
    run('DELETE FROM members WHERE id=?', member.id);
  });
  writeAudit(admin, 'delete', 'member', `${member.username} (#${member.id})`, ctx.ip);
  send(ctx.res, 200, { ok: true });
}

function publishOverview(ctx) {
  requirePerm(ctx, 'publish');
  const pending = all("SELECT id, title, slug, status, updated_at FROM pages WHERE published_blocks IS NULL OR published_blocks <> blocks OR status='draft' ORDER BY updated_at DESC");
  const history = all("SELECT r.id, r.kind, r.note, r.username, r.created_at, p.title, p.slug FROM revisions r LEFT JOIN pages p ON p.id=r.page_id ORDER BY r.id DESC LIMIT 60");
  const last = get("SELECT MAX(published_at) AS t FROM pages");
  send(ctx.res, 200, { ok: true, pending, history, last_published_at: last ? last.t : null });
}

/* --------------------------- router --------------------------- */

const routes = [];
function on(method, pattern, handler) { routes.push({ method, pattern, handler }); }

on('POST', /^\/api\/auth\/login$/, (c) => handleLogin(c));
on('POST', /^\/api\/auth\/logout$/, (c) => handleLogout(c));
on('GET', /^\/api\/auth\/me$/, (c) => {
  if (!c.admin) throw new HttpError(401, '未登录');
  send(c.res, 200, { ok: true, admin: c.admin, permissions: { read: ROLES[c.admin.role].read, write: ROLES[c.admin.role].write }, modules: MODULES, settings: getSettings() });
});
on('POST', /^\/api\/auth\/password$/, (c) => changeOwnPassword(c));

on('GET', /^\/api\/stats$/, (c) => stats(c));
on('GET', /^\/api\/audit$/, (c) => listAudit(c));

on('GET', /^\/api\/pages$/, (c) => listPages(c));
on('POST', /^\/api\/pages$/, (c) => createPage(c));
on('GET', /^\/api\/pages\/(\d+)$/, (c, id) => getPage(c, id));
on('PUT', /^\/api\/pages\/(\d+)$/, (c, id) => updatePage(c, id));
on('DELETE', /^\/api\/pages\/(\d+)$/, (c, id) => deletePage(c, id));
on('POST', /^\/api\/pages\/(\d+)\/publish$/, (c, id) => publishPage(c, id));
on('POST', /^\/api\/pages\/(\d+)\/offline$/, (c, id) => offlinePage(c, id));
on('POST', /^\/api\/pages\/(\d+)\/rollback$/, (c, id) => rollbackPage(c, id, (c.body || {}).revisionId));
on('POST', /^\/api\/pages\/(\d+)\/duplicate$/, (c, id) => duplicatePage(c, id));
on('POST', /^\/api\/publish\/all$/, (c) => publishAll(c));
on('GET', /^\/api\/publish\/overview$/, (c) => publishOverview(c));

for (const key of Object.keys(SIMPLE_MODULES)) {
  const h = moduleHandler(key);
  on('GET', new RegExp(`^/api/${key}$`), (c) => h.list(c));
  on('POST', new RegExp(`^/api/${key}$`), (c) => h.create(c));
  on('PUT', new RegExp(`^/api/${key}/(\\d+)$`), (c, id) => h.update(c, Number(id)));
  if (key !== 'media') {
    on('DELETE', new RegExp(`^/api/${key}/(\\d+)$`), (c, id) => h.remove(c, Number(id)));
  }
  on('POST', new RegExp(`^/api/${key}/(\\d+)/move$`), (c, id) => h.move(c, Number(id)));
}

on('POST', /^\/api\/upload$/, (c) => handleUpload(c));
on('DELETE', /^\/api\/media\/(\d+)$/, (c, id) => deleteMedia(c, id));

on('GET', /^\/api\/settings$/, (c) => { requirePerm(c, 'settings'); send(c.res, 200, { ok: true, settings: getSettings() }); });
on('PUT', /^\/api\/settings$/, (c) => saveSettings(c));

on('GET', /^\/api\/admins$/, (c) => listAdmins(c));
on('POST', /^\/api\/admins$/, (c) => createAdmin(c));
on('PUT', /^\/api\/admins\/(\d+)$/, (c, id) => updateAdmin(c, id));
on('DELETE', /^\/api\/admins\/(\d+)$/, (c, id) => deleteAdmin(c, id));

on('GET', /^\/api\/submissions$/, (c) => listSubmissions(c));
on('POST', /^\/api\/submissions\/(\d+)\/read$/, (c, id) => markSubmission(c, id));
on('DELETE', /^\/api\/submissions\/(\d+)$/, (c, id) => deleteSubmission(c, id));
on('POST', /^\/api\/leads$/, (c) => submitLead(c));

// 会员前台自助
on('GET', /^\/api\/member\/registration-captcha$/, (c) => memberRegistrationCaptcha(c));
on('POST', /^\/api\/member\/register$/, (c) => memberRegister(c));
on('POST', /^\/api\/member\/login$/, (c) => memberLogin(c));
on('POST', /^\/api\/member\/logout$/, (c) => memberLogout(c));
on('GET', /^\/api\/member\/me$/, (c) => memberMe(c));
on('POST', /^\/api\/member\/profile$/, (c) => memberProfile(c));
on('POST', /^\/api\/member\/password$/, (c) => memberPassword(c));
on('POST', /^\/api\/member\/activation-requests$/, (c) => memberActivationRequest(c));

// 会员后台管理
on('GET', /^\/api\/invites$/, (c) => listInviteCodes(c));
on('POST', /^\/api\/invites$/, (c) => createInviteCodes(c));
on('DELETE', /^\/api\/invites\/(\d+)$/, (c, id) => revokeInviteCode(c, id));
on('GET', /^\/api\/visitors$/, (c) => listVisitors(c));
on('GET', /^\/api\/members$/, (c) => listMembers(c));
on('POST', /^\/api\/members$/, (c) => createMember(c));
on('GET', /^\/api\/members\/(\d+)$/, (c, id) => getMemberDetail(c, id));
on('PUT', /^\/api\/members\/(\d+)$/, (c, id) => updateMember(c, id));
on('DELETE', /^\/api\/members\/(\d+)$/, (c, id) => deleteMember(c, id));
on('POST', /^\/api\/members\/(\d+)\/points$/, (c, id) => adjustMemberPoints(c, id));
on('POST', /^\/api\/members\/(\d+)\/activation-requests\/(\d+)\/review$/, (c, memberId, requestId) => reviewMemberActivation(c, memberId, requestId));
on('POST', /^\/api\/members\/(\d+)\/password$/, (c, id) => resetMemberPassword(c, id));

const MUTATING = new Set(['POST', 'PUT', 'DELETE', 'PATCH']);

async function handle(req, res, url, opts) {
  const pathname = url.pathname;
  if (!pathname.startsWith('/api/')) return false;
  const ctx = {
    req, res, url, opts,
    query: Object.fromEntries(url.searchParams.entries()),
    admin: loadAdmin(req),
    ip: clientIp(req),
    uploadDir: opts.uploadDir,
    body: null
  };
  try {
    if (MUTATING.has(req.method)) {
      if (!/^\/api\/leads$/.test(pathname)) {
        const xrw = String(req.headers['x-requested-with'] || '');
        if (xrw !== 'fetch') throw new HttpError(403, '缺少请求标识，请通过后台界面操作');
      }
      if (!/multipart\/form-data/i.test(String(req.headers['content-type'] || ''))) {
        ctx.body = await readJson(req);
      }
    }
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.pattern.exec(pathname);
      if (!m) continue;
      await r.handler(ctx, ...m.slice(1));
      return true;
    }
    throw new HttpError(404, '接口不存在');
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error('[api]', req.method, pathname, err);
    if (!res.headersSent) send(res, status, { ok: false, error: err.message || '服务器错误' });
    return true;
  }
}

module.exports = { handle, HttpError, SESSION_TTL };