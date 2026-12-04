/* 会员前台交互：登录、注册、账号设置、Tab 切换 */
(function () {
  'use strict';

  function $(sel, root) { return (root || document).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }

  function post(path, data) {
    return fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
      credentials: 'same-origin',
      body: JSON.stringify(data || {})
    }).then(function (res) {
      return res.json().catch(function () { return { ok: false, error: 'Unexpected server response' }; })
        .then(function (json) {
          if (!res.ok || json.ok === false) throw new Error(json.error || 'Something went wrong');
          return json;
        });
    });
  }

  function flash(form, msg, isOk) {
    var el = $('[data-msg]', form);
    if (el) { el.textContent = msg; el.style.color = isOk ? '#12a150' : '#d92d20'; }
  }

  function toast(msg) {
    var el = document.createElement('div');
    el.className = 'member-toast';
    el.textContent = msg;
    document.body.appendChild(el);
    setTimeout(function () { el.remove(); }, 2600);
  }

  /* ---------- 登录 ---------- */
  var loginForm = document.getElementById('memberLoginForm');
  if (loginForm) {
    loginForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var btn = loginForm.querySelector('button[type="submit"]');
      btn.disabled = true;
      flash(loginForm, 'Signing in…', true);
      post('/api/member/login', {
        username: loginForm.username.value.trim(),
        password: loginForm.password.value
      }).then(function () {
        location.href = '/account';
      }).catch(function (err) {
        flash(loginForm, err.message);
        btn.disabled = false;
      });
    });
  }

  /* ---------- 注册 ---------- */
  var regForm = document.getElementById('memberRegisterForm');
  if (regForm) {
    regForm.addEventListener('submit', function (e) {
      e.preventDefault();
      if (regForm.password.value !== regForm.password2.value) {
        flash(regForm, 'The two passwords do not match');
        return;
      }
      var btn = regForm.querySelector('button[type="submit"]');
      btn.disabled = true;
      flash(regForm, 'Submitting…', true);
      post('/api/member/register', {
        username: regForm.username.value.trim(),
        nickname: regForm.nickname.value.trim(),
        password: regForm.password.value
      }).then(function () {
        location.href = '/account';
      }).catch(function (err) {
        flash(regForm, err.message);
        btn.disabled = false;
      });
    });
  }

  /* ---------- 我的：Tab ---------- */
  var tabs = $$('.account-tab');
  if (tabs.length) {
    tabs.forEach(function (t) {
      t.addEventListener('click', function () {
        tabs.forEach(function (x) { x.classList.remove('is-active'); });
        t.classList.add('is-active');
        var name = t.getAttribute('data-tab');
        $$('.account-panel').forEach(function (p) {
          p.classList.toggle('is-active', p.getAttribute('data-panel') === name);
        });
        if (location.hash !== '#tab-' + name) history.replaceState(null, '', '#tab-' + name);
      });
    });
    var m = /^#tab-(points|actions|settings)$/.exec(location.hash || '');
    if (m) {
      var target = tabs.filter(function (x) { return x.getAttribute('data-tab') === m[1]; })[0];
      if (target) target.click();
    }
  }

  /* ---------- 我的：改昵称 ---------- */
  var profileForm = document.getElementById('profileForm');
  if (profileForm) {
    profileForm.addEventListener('submit', function (e) {
      e.preventDefault();
      post('/api/member/profile', { nickname: profileForm.nickname.value.trim() }).then(function (r) {
        toast('Nickname saved');
        var nameEl = $('.app-user-name');
        if (nameEl) nameEl.textContent = r.member.nickname;
        var h1 = $('.profile-meta h1');
        if (h1) h1.textContent = r.member.nickname;
        var avatar = $('.profile-avatar');
        if (avatar) avatar.textContent = r.member.nickname.slice(0, 1);
      }).catch(function (err) { toast(err.message); });
    });
  }

  /* ---------- 我的：改密码 ---------- */
  var pwdForm = document.getElementById('pwdForm');
  if (pwdForm) {
    pwdForm.addEventListener('submit', function (e) {
      e.preventDefault();
      if (pwdForm.newPassword.value !== pwdForm.newPassword2.value) {
        toast('The two new passwords do not match');
        return;
      }
      post('/api/member/password', {
        oldPassword: pwdForm.oldPassword.value,
        newPassword: pwdForm.newPassword.value
      }).then(function () {
        pwdForm.reset();
        toast('Password changed');
      }).catch(function (err) { toast(err.message); });
    });
  }

  /* ---------- 退出 ---------- */
  var logoutBtn = document.getElementById('memberLogout');
  if (logoutBtn) {
    logoutBtn.addEventListener('click', function () {
      post('/api/member/logout', {}).then(function () { location.href = '/'; })
        .catch(function () { location.href = '/'; });
    });
  }
})();