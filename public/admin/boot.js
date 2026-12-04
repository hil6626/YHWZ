/* 友见 CMS · 启动与登录 */
(function () {
  'use strict';
  var A = window.Admin;

  document.addEventListener('DOMContentLoaded', function () {
    var loginForm = document.getElementById('loginForm');
    var loginErr = document.getElementById('loginError');
    var loginBtn = document.getElementById('loginBtn');

    loginForm.addEventListener('submit', function (e) {
      e.preventDefault();
      loginErr.textContent = '';
      loginBtn.disabled = true;
      loginBtn.textContent = '登录中…';
      fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
        credentials: 'same-origin',
        body: JSON.stringify({
          username: document.getElementById('loginUser').value.trim(),
          password: document.getElementById('loginPass').value
        })
      }).then(function (res) {
        return res.json().catch(function () { return { ok: false, error: '服务器返回异常' }; }).then(function (j) {
          if (!res.ok || !j.ok) throw new Error(j.error || '登录失败');
          return j;
        });
      }).then(function () {
        loginForm.reset();
        return A.boot();
      }).catch(function (err) {
        loginErr.textContent = err.message;
      }).finally(function () {
        loginBtn.disabled = false;
        loginBtn.textContent = '登 录';
      });
    });

    // user menu
    var chip = document.getElementById('userChip');
    var menu = document.getElementById('userMenu');
    chip.addEventListener('click', function (e) {
      if (e.target.closest('.user-menu')) return;
      menu.hidden = !menu.hidden;
    });
    document.addEventListener('click', function (e) {
      if (!chip.contains(e.target)) menu.hidden = true;
    });

    menu.addEventListener('click', function (e) {
      var b = e.target.closest('[data-action]');
      if (!b) return;
      menu.hidden = true;
      var action = b.getAttribute('data-action');
      if (action === 'logout') {
        A.api('POST', '/api/auth/logout').then(function () {
          location.reload();
        }).catch(function () { location.reload(); });
      }
      if (action === 'password') {
        A.modal({
          title: '修改密码',
          body: '<div class="form-grid">' +
            '<div class="field full"><label>原密码</label><input type="password" id="oldPwd"></div>' +
            '<div class="field full"><label>新密码（至少 8 位）</label><input type="password" id="newPwd1"></div>' +
            '<div class="field full"><label>确认新密码</label><input type="password" id="newPwd2"></div>' +
            '</div>',
          buttons: [
            { label: '取消' },
            {
              label: '保存', className: 'btn-primary', onClick: function (close, body) {
                var o = body.querySelector('#oldPwd').value;
                var n1 = body.querySelector('#newPwd1').value;
                var n2 = body.querySelector('#newPwd2').value;
                if (n1.length < 8) { A.toast('新密码至少 8 位', 'err'); return false; }
                if (n1 !== n2) { A.toast('两次输入的新密码不一致', 'err'); return false; }
                A.api('POST', '/api/auth/password', { oldPassword: o, newPassword: n1 }).then(function () {
                  close();
                  A.toast('密码已修改', 'ok');
                }).catch(function (e) { A.toast(e.message, 'err'); });
              }
            }
          ]
        });
      }
    });

    // mobile sidebar
    document.getElementById('menuBtn').addEventListener('click', function () {
      document.getElementById('sidebar').classList.toggle('is-open');
    });
    document.getElementById('view').addEventListener('click', function () {
      document.getElementById('sidebar').classList.remove('is-open');
    });

    window.addEventListener('hashchange', function () {
      if (A.state.admin) A.render();
    });

    // silent session restore
    A.boot();
  });
})();