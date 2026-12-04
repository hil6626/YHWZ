/* 访客访问日志 */
(function (A) {
  'use strict';
  var esc = A.esc;
  var query = '';
  var page = 1;
  var pageSize = 50;

  function fmt(value) {
    return String(value || '').slice(0, 16).replace('T', ' ') || '—';
  }

  A.route('visitors', function (params, root) {
    A.setHeader('访客记录', '查看前台页面访问 IP、设备类型及浏览器信息');
    A.renderTopbarActions('');

    function load() {
      var search = query ? '?q=' + encodeURIComponent(query) + '&page=' + page + '&limit=' + pageSize : '?page=' + page + '&limit=' + pageSize;
      A.api('GET', '/api/visitors' + search).then(function (result) {
        var rows = (result.items || []).map(function (item) {
          var visitor = item.username
            ? esc(item.nickname || item.username) + '<div class="cell-sub">' + esc(item.username) + '</div>'
            : '<span class="muted">Guest</span>';
          return '<tr>' +
            '<td class="small">' + esc(item.ip || 'Unknown') + '</td>' +
            '<td>' + visitor + '</td>' +
            '<td><code>' + esc(item.path) + '</code></td>' +
            '<td>' + esc(item.device_type) + '<div class="cell-sub">' + esc(item.os) + '</div></td>' +
            '<td>' + esc(item.browser) + '</td>' +
            '<td class="small muted">' + fmt(item.created_at) + '</td>' +
            '</tr>';
        }).join('');

        root.innerHTML = '<div class="panel">' +
          '<div class="panel-head"><h2>前台访问记录 <span class="small muted">共 ' + Number(result.total) + ' 条</span></h2></div>' +
          '<div class="toolbar"><input id="visitorSearch" placeholder="搜索 IP、页面、设备或会员" value="' + esc(query) + '">' +
          '<button class="btn btn-ghost btn-sm" id="visitorSearchBtn">查询</button></div>' +
          '<div class="table-wrap"><table class="table"><thead><tr><th>访问 IP</th><th>访客 / 会员</th><th>页面</th><th>设备 / 系统</th><th>浏览器</th><th>访问时间</th></tr></thead>' +
          '<tbody>' + (rows || '<tr><td colspan="6" class="empty">暂无访问记录</td></tr>') + '</tbody></table></div>' +
          '<div class="panel-foot"><span>第 ' + Number(result.page) + ' / ' + Math.max(1, Number(result.pages)) + ' 页</span>' +
          '<div><button class="btn btn-ghost btn-sm" id="visitorPrev"' + (result.page <= 1 ? ' disabled' : '') + '>上一页</button> ' +
          '<button class="btn btn-ghost btn-sm" id="visitorNext"' + (result.page >= result.pages ? ' disabled' : '') + '>下一页</button></div></div>' +
          '<p class="small muted" style="padding:0 16px 12px;margin:0">设备和浏览器信息根据浏览器标识推断，可能不完全准确。仅记录前台 HTML 页面请求。</p>' +
          '</div>';

        root.querySelector('#visitorSearchBtn').addEventListener('click', function () {
          query = root.querySelector('#visitorSearch').value.trim();
          page = 1;
          load();
        });
        root.querySelector('#visitorSearch').addEventListener('keydown', function (event) {
          if (event.key === 'Enter') root.querySelector('#visitorSearchBtn').click();
        });
        root.querySelector('#visitorPrev').addEventListener('click', function () {
          if (page > 1) { page--; load(); }
        });
        root.querySelector('#visitorNext').addEventListener('click', function () {
          if (page < result.pages) { page++; load(); }
        });
      }).catch(function (error) {
        root.innerHTML = '<div class="panel"><div class="panel-body">' + esc(error.message) + '</div></div>';
      });
    }

    load();
  });
})(window.Admin);
