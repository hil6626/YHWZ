'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const db = require('../lib/db');
const member = require('../lib/member');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yhwz-invite-registration-'));

function answerCaptcha(challenge) {
  const numbers = challenge.prompt.match(/\d+/g).map(Number);
  return String(numbers[0] + numbers[1]);
}

function register(username, inviteCode, captcha, captchaAnswer) {
  return member.registerMember({
    username,
    password: 'validpass123',
    inviteCode,
    captchaToken: captcha,
    captchaAnswer,
    ip: '127.0.0.1',
    req: { headers: { 'user-agent': 'test' } }
  });
}

test('signup requires a one-use captcha and an admin-issued invitation code', () => {
  db.init(dataDir);
  const invites = db.all("SELECT * FROM invite_codes WHERE used_at IS NULL AND revoked_at IS NULL");
  assert.equal(invites.length, 10);
  assert.equal(db.get('SELECT COUNT(*) AS count FROM members WHERE username BETWEEN ? AND ?', 'demo003', 'demo011').count, 9);

  const invite = invites[0];
  const invalidCaptcha = member.createRegistrationCaptcha();
  assert.throws(
    () => register('inviteuser1', invite.code, invalidCaptcha.token, '0'),
    (error) => error.status === 400 && /verification answer/i.test(error.message)
  );
  assert.equal(db.get('SELECT used_at FROM invite_codes WHERE id=?', invite.id).used_at, null);

  const validCaptcha = member.createRegistrationCaptcha();
  const validAnswer = answerCaptcha(validCaptcha);
  const signup = register('inviteuser1', invite.code, validCaptcha.token, validAnswer);
  assert.equal(signup.member.username, 'inviteuser1');
  assert.equal(signup.member.points, 50);
  assert.ok(db.get('SELECT used_at FROM invite_codes WHERE id=?', invite.id).used_at);
  assert.throws(
    () => register('inviteuser2', invite.code, validCaptcha.token, validAnswer),
    (error) => error.status === 400
  );
  assert.equal(db.get('SELECT id FROM members WHERE username=?', 'inviteuser2'), undefined);

  const otherCaptcha = member.createRegistrationCaptcha();
  assert.throws(
    () => register('inviteuser2', 'YH-00000000-00000000-00000000', otherCaptcha.token, answerCaptcha(otherCaptcha)),
    (error) => error.status === 400 && /invitation code/i.test(error.message)
  );
  assert.equal(db.get('SELECT id FROM members WHERE username=?', 'inviteuser2'), undefined);
});

test.after(() => {
  db.getDb().close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});
