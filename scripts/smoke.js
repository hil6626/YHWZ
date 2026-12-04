'use strict';
/**
 * 端到端验收脚本：真实 HTTP 请求，覆盖登录、CRUD、上传、发布、预览、回滚、权限、前台渲染。
 * 用法：node scripts/smoke.js [baseUrl]
 */
const fs = require('node:fs');
const path = require('node:path');

const BASE = process.argv[2] || process.env.BASE_URL || 'http://127.0.0.1:8080';
let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond, extra) {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; failures.push(name); console.log(`  FAIL  ${name}${extra ? '  → ' + extra : ''}`); }
}

function cookieFrom(res, name) {
  const sc = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  const raw = sc.join('; ');
  const m = new RegExp((name || 'ylsid') + '=([^;]+)').exec(raw);
  return m ? `${name || 'ylsid'}=${m[1]}` : '';
}

async function req(method, url, { body, cookie, headers } = {}) {
  const h = Object.assign({}, headers);
  if (cookie) h.Cookie = cookie;
  if (body !== undefined && !(body instanceof FormData)) {
    h['Content-Type'] = 'application/json';
    h['X-Requested-With'] = 'fetch';
    body = JSON.stringify(body);
  } else if (method !== 'GET') {
    h['X-Requested-With'] = 'fetch';
  }
  const res = await fetch(BASE + url, { method, headers: h, body, redirect: 'manual' });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* html */ }
  return { status: res.status, text, json, res };
}

(async () => {
  console.log(`\n== PW Club CMS 端到端验收 @ ${BASE} ==\n`);

  // ---------- public pages ----------
  console.log('[1] 前台渲染');
  const home = await req('GET', '/');
  ok('首页 200', home.status === 200);
  ok('首页包含站点标题', home.text.includes('PW Club'));
  ok('首页渲染首个 hero 区块', home.text.includes('Fewer introductions'));
  ok('首页含导航栏目', home.text.includes('Gatherings'));
  ok('页脚显示俱乐部地址', home.text.includes('35 West 44th Street') && home.text.includes('New York, NY 10036'));
  ok('页脚不再暴露电话与邮箱', !home.text.includes('+1 415 555 0132') && !home.text.includes('hello@meetly.club'));
  ok('联系弹窗随页面输出且含四类价值主张',
    home.text.includes('id="contactModal"') && ['Exclusive privacy', 'Trusted connections', 'High-quality matches', 'Selected connections']
      .every((s) => home.text.includes(s)));
  ok('静态样式可访问', (await req('GET', '/site.css')).status === 200);
  ok('上传图片可访问', (await req('GET', '/uploads/seed/hero.jpg')).status === 200);
  ok('sitemap 可访问', (await req('GET', '/sitemap.xml')).status === 200);
  const cjk = /[\u4e00-\u9fa5]/;
  const frontPages = ['/', '/p/meetups', '/p/about', '/p/meetup-coffee', '/p/meetup-hike', '/member/register', '/support', '/live', '/no-such-page'];
  const dirty = [];
  for (const p of frontPages) {
    const r = await req('GET', p);
    if (cjk.test(r.text)) dirty.push(p);
  }
  ok('前台所有页面无中文残留（海外版）', dirty.length === 0, dirty.join(','));

  // ---------- auth ----------
  console.log('\n[2] 登录与权限');
  const bad = await req('POST', '/api/auth/login', { body: { username: 'admin', password: 'wrong-pass' } });
  ok('错误密码被拒绝 401', bad.status === 401);
  const login = await req('POST', '/api/auth/login', { body: { username: 'admin', password: 'admin123456' } });
  const cookie = cookieFrom(login.res);
  ok('超级管理员登录成功', login.status === 200 && !!cookie);
  const me = await req('GET', '/api/auth/me', { cookie });
  ok('会话有效并可读取权限', me.status === 200 && me.json.admin.role === 'super');
  const noCsrf = await fetch(BASE + '/api/pages', { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: '{}' });
  ok('缺少 X-Requested-With 的写请求被拒绝', noCsrf.status === 403);

  const editorLogin = await req('POST', '/api/auth/login', { body: { username: 'editor', password: 'editor123456' } });
  const editorCookie = cookieFrom(editorLogin.res);
  ok('编辑账号登录成功', editorLogin.status === 200 && !!editorCookie);
  const editorAdmin = await req('GET', '/api/admins', { cookie: editorCookie });
  ok('编辑无管理员权限 403', editorAdmin.status === 403);
  const editorSettings = await req('PUT', '/api/settings', { cookie: editorCookie, body: { site_name: 'HACK' } });
  ok('编辑无系统设置权限 403', editorSettings.status === 403);

  // ---------- page CRUD + publish ----------
  console.log('\n[3] 页面创建 / 保存草稿 / 发布');
  const created = await req('POST', '/api/pages', { cookie, body: { title: '验收测试页', slug: `smoke-${Date.now()}`, summary: '自动验收' } });
  ok('创建页面', created.status === 200 && created.json.id > 0, created.text);
  const pageId = created.json.id;
  const slug = created.json.slug;

  const draft = await req('GET', `/p/${slug}`);
  ok('未发布页面前台 404', draft.status === 404);

  const blocks = [
    { id: 'b1', type: 'heading', props: { title: '验收区块标题', subtitle: '草稿内容', align: 'left' } },
    { id: 'b2', type: 'richText', props: { html: '<p>验收段落 <strong>加粗</strong></p>' } }
  ];
  const saved = await req('PUT', `/api/pages/${pageId}`, { cookie, body: { blocks, seo_title: '验收 SEO' } });
  ok('保存草稿', saved.status === 200);

  const previewNoAuth = await fetch(BASE + `/preview/p/${pageId}`, { redirect: 'manual' });
  ok('未登录不能预览草稿（302 到后台）', previewNoAuth.status === 302);
  const previewAuth = await req('GET', `/preview/p/${pageId}`, { cookie });
  ok('登录后可预览草稿内容', previewAuth.status === 200 && previewAuth.text.includes('验收区块标题'));

  const published = await req('POST', `/api/pages/${pageId}/publish`, { cookie });
  ok('发布页面', published.status === 200);
  const live = await req('GET', `/p/${slug}`);
  ok('发布后前台可见', live.status === 200 && live.text.includes('验收区块标题'));
  ok('发布后 SEO 标题生效', live.text.includes('验收 SEO'));

  const revs = await req('GET', `/api/pages/${pageId}`, { cookie });
  ok('生成版本记录', revs.json.revisions.length >= 1);

  // modify + rollback
  await req('PUT', `/api/pages/${pageId}`, { cookie, body: { blocks: [{ id: 'b1', type: 'heading', props: { title: '被改坏的标题' } }] } });
  const mid = await req('GET', `/p/${slug}`);
  ok('草稿修改未影响前台', mid.text.includes('验收区块标题') && !mid.text.includes('被改坏的标题'));
  const revList = await req('GET', `/api/pages/${pageId}`, { cookie });
  const publishRev = revList.json.revisions.find((r) => r.kind === 'publish');
  const rb = await req('POST', `/api/pages/${pageId}/rollback`, { cookie, body: { revisionId: publishRev.id } });
  ok('回滚到发布版本', rb.status === 200);
  const afterRb = await req('GET', `/p/${slug}`);
  ok('回滚后前台内容恢复', afterRb.text.includes('验收区块标题'));

  // ---------- media upload ----------
  console.log('\n[4] 图片上传 / 替换 / 删除');
  const imgPath = path.join(__dirname, '..', 'data', 'uploads', 'seed', 'meet-1.jpg');
  const buf = fs.readFileSync(imgPath);
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: 'image/jpeg' }), 'smoke-upload.jpg');
  fd.append('title', '验收上传图');
  const up = await req('POST', '/api/upload', { cookie, body: fd });
  ok('上传图片成功', up.status === 200 && up.json.items && up.json.items.length === 1, up.text);
  const media = up.json.items[0];
  const mediaGet = await req('GET', media.url);
  ok('上传文件可通过 URL 访问', mediaGet.status === 200);

  const fd2 = new FormData();
  fd2.append('file', new Blob([buf], { type: 'image/jpeg' }), 'smoke-replace.jpg');
  fd2.append('replaceId', String(media.id));
  const rep = await req('POST', '/api/upload', { cookie, body: fd2 });
  ok('替换图片（保持素材 ID）', rep.status === 200 && rep.json.items[0].id === media.id);

  const del = await req('DELETE', `/api/media/${media.id}`, { cookie });
  ok('删除素材', del.status === 200);
  const gone = await req('GET', media.url);
  ok('删除后文件不可访问', gone.status === 404);

  // ---------- lead form ----------
  console.log('\n[5] 前台表单提交');
  const lead = await req('POST', '/api/leads', { body: { formId: 1, data: { nickname: '验收访客', contact: '13800000000', message: '自动化验收' } } });
  ok('提交留言成功', lead.status === 200 && lead.json.ok);
  const leadBad = await req('POST', '/api/leads', { body: { formId: 1, data: { nickname: '', message: '' } } });
  ok('必填校验生效 400', leadBad.status === 400);
  const subs = await req('GET', '/api/submissions', { cookie });
  ok('后台可读取留言', subs.status === 200 && subs.json.items.some((s) => JSON.parse(s.data).nickname === '验收访客'));

  // ---------- members ----------
  console.log('\n[6] 会员体系（注册 / 登录 / 积分 / 停用）');
  const loginPage = await req('GET', '/member/login');
  ok('会员登录页可访问', loginPage.status === 200 && loginPage.text.includes('Member log in'));
  const accountAnon = await req('GET', '/account');
  ok('未登录访问 /account 跳转登录', accountAnon.status === 302);

  const uname = 'smk' + String(Date.now()).slice(-8);
  const reg = await req('POST', '/api/member/register', { body: { username: uname, password: 'smoke12345', nickname: '验收会员' } });
  const memberCookie = cookieFrom(reg.res, 'ylmid');
  ok('会员注册成功并下发会话', reg.status === 200 && !!memberCookie, reg.text);
  const memberId = reg.json && reg.json.member ? reg.json.member.id : 0;
  const welcome = reg.json && reg.json.member ? reg.json.member.points : -1;
  ok('注册赠送积分到账', welcome > 0, 'points=' + welcome);
  ok('会员编号生成', /^U\d{6}$/.test((reg.json && reg.json.member.code) || ''));

  const dup = await req('POST', '/api/member/register', { body: { username: uname, password: 'smoke12345' } });
  ok('重复用户名被拒绝 409', dup.status === 409);
  const weakPwd = await req('POST', '/api/member/register', { body: { username: uname + 'x', password: '123' } });
  ok('弱密码被拒绝 400', weakPwd.status === 400);

  const mlogin = await req('POST', '/api/member/login', { body: { username: uname, password: 'smoke12345' } });
  const mc2 = cookieFrom(mlogin.res, 'ylmid');
  ok('会员登录成功', mlogin.status === 200 && !!mc2);

  const acc = await req('GET', '/account', { cookie: mc2 });
  ok('登录后可打开「我的」', acc.status === 200 && acc.text.includes('U' + String(memberId).padStart(6, '0')));
  ok('「我的」展示活跃值明细面板', acc.text.includes('Credits history') && acc.text.includes('Settings'));

  const nick = await req('POST', '/api/member/profile', { cookie: mc2, body: { nickname: '改过的昵称' } });
  ok('会员自助改昵称', nick.status === 200 && nick.json.member.nickname === '改过的昵称');

  const badPwd = await req('POST', '/api/member/password', { cookie: mc2, body: { oldPassword: 'wrong-pass', newPassword: 'newpass12345' } });
  ok('原密码错误被拒绝 400', badPwd.status === 400);
  const chPwd = await req('POST', '/api/member/password', { cookie: mc2, body: { oldPassword: 'smoke12345', newPassword: 'newpass12345' } });
  ok('会员自助改密码', chPwd.status === 200);
  const relogin = await req('POST', '/api/member/login', { body: { username: uname, password: 'newpass12345' } });
  ok('新密码可登录', relogin.status === 200);

  // 管理员调分
  const mlist = await req('GET', '/api/members', { cookie });
  ok('后台会员列表可读', mlist.status === 200 && mlist.json.items.some((m) => m.id === memberId));
  const editorMembers = await req('GET', '/api/members', { cookie: editorCookie });
  ok('内容编辑可查看会员（有 members 权限）', editorMembers.status === 200);
  const noPermUsers = await req('GET', '/api/members');
  ok('未登录读取会员列表 401', noPermUsers.status === 401);

  const add = await req('POST', `/api/members/${memberId}/points`, { cookie, body: { delta: 500, note: '验收：活动奖励' } });
  ok('管理员增加积分', add.status === 200 && add.json.balance === welcome + 500, add.text);
  const mine = await req('GET', '/api/member/me', { cookie: mc2 });
  ok('会员端余额同步', mine.status === 200 && mine.json.member.points === welcome + 500);
  ok('积分流水含管理员记录', mine.json.points.some((p) => p.delta === 500 && p.operator === 'admin'));
  ok('积分流水写明来源说明', mine.json.points.some((p) => /验收：活动奖励/.test(p.note || '')));

  const over = await req('POST', `/api/members/${memberId}/points`, { cookie, body: { delta: -999999, note: '超额扣减' } });
  ok('扣减超过余额被拒绝 400', over.status === 400);
  const zero = await req('POST', `/api/members/${memberId}/points`, { cookie, body: { delta: 0 } });
  ok('0 积分变动被拒绝 400', zero.status === 400);
  const editorAdjust = await req('POST', `/api/members/${memberId}/points`, { cookie: editorCookie, body: { delta: 10, note: '编辑账号调整' } });
  ok('内容编辑可调整积分', editorAdjust.status === 200);

  const rst = await req('POST', `/api/members/${memberId}/password`, { cookie, body: { password: 'reset123456' } });
  ok('管理员重置会员密码', rst.status === 200);
  const afterReset = await req('POST', '/api/member/login', { body: { username: uname, password: 'reset123456' } });
  ok('重置后的密码可登录', afterReset.status === 200);

  // 停用 / 启用
  const off = await req('PUT', `/api/members/${memberId}`, { cookie, body: { status: 0 } });
  ok('停用会员', off.status === 200);
  const loginOff = await req('POST', '/api/member/login', { body: { username: uname, password: 'reset123456' } });
  ok('停用后无法登录 403', loginOff.status === 403);
  const on = await req('PUT', `/api/members/${memberId}`, { cookie, body: { status: 1 } });
  ok('重新启用会员', on.status === 200);

  // 客服 / 直播 可配置
  await req('PUT', '/api/settings', { cookie, body: { support_url: 'https://example.com/support', live_url: 'https://example.com/live' } });
  const sup = await req('GET', '/support');
  const liv = await req('GET', '/live');
  ok('客服页嵌入后台配置的链接', sup.status === 200 && sup.text.includes('https://example.com/support'));
  ok('直播页嵌入后台配置的链接', liv.status === 200 && liv.text.includes('https://example.com/live'));
  const jsFrame = await req('PUT', '/api/settings', { cookie, body: { support_url: 'javascript:alert(1)' } });
  const supBad = await req('GET', '/support');
  ok('非 http 链接被拒绝且不落库（防脚本注入）', jsFrame.status === 400 && !supBad.text.includes('javascript:alert'));
  await req('PUT', '/api/settings', { cookie, body: { support_url: '', live_url: '' } });

  const delMember = await req('DELETE', `/api/members/${memberId}`, { cookie });
  ok('删除会员', delMember.status === 200);
  const goneLogin = await req('POST', '/api/member/login', { body: { username: uname, password: 'reset123456' } });
  ok('删除后无法登录 401', goneLogin.status === 401);

  // ---------- settings + publish all ----------
  console.log('\n[7] 设置与全站发布');
  const set = await req('PUT', '/api/settings', { cookie, body: { seo_keywords: 'smoke,check' } });
  ok('保存系统设置', set.status === 200 && set.json.settings.seo_keywords === 'smoke,check');
  const all = await req('POST', '/api/publish/all', { cookie });
  ok('一键发布全部变更', all.status === 200);
  const homeAfter = await req('GET', '/');
  ok('首页仍正常渲染', homeAfter.status === 200 && homeAfter.text.includes('Fewer introductions'));

  // ---------- cleanup ----------
  console.log('\n[8] 清理');
  const delPage = await req('DELETE', `/api/pages/${pageId}`, { cookie });
  ok('删除测试页面', delPage.status === 200);
  await req('PUT', '/api/settings', { cookie, body: { seo_keywords: 'private club, women only, curated matchmaking' } });

  console.log(`\n结果：PASS ${pass} / FAIL ${fail}`);
  if (fail) {
    console.log('失败项：\n - ' + failures.join('\n - '));
    process.exit(1);
  }
  process.exit(0);
})().catch((err) => {
  console.error('验收脚本异常：', err);
  process.exit(2);
});