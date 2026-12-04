#!/usr/bin/env bash
# 友见 CMS · Ubuntu/Debian 云服务器一键部署脚本
# 用法：sudo bash deploy.sh example.com
# 说明：脚本只做安装与配置，不改动已有站点；域名解析指向本机后执行。
set -euo pipefail

DOMAIN="${1:-}"
APP_DIR="/opt/yunlan-cms"
NGINX_CONF="/etc/nginx/conf.d/yunlan.conf"

if [[ $EUID -ne 0 ]]; then echo "请用 root 或 sudo 执行"; exit 1; fi
if [[ -z "$DOMAIN" ]]; then echo "用法：sudo bash deploy.sh 你的域名"; exit 1; fi

echo "==> 1/6 检查 Node.js"
if ! command -v node >/dev/null 2>&1 || [[ "$(node -v | cut -c2- | cut -d. -f1)" -lt 22 ]]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
node -v

echo "==> 2/6 部署代码到 $APP_DIR"
mkdir -p "$APP_DIR"
# 若当前目录就是项目目录，直接同步；否则请先把项目上传到本机再执行
if [[ -f "./server.js" ]]; then
  cp -r server.js package.json lib public scripts deploy "$APP_DIR"/
else
  echo "未在当前目录找到 server.js，请将项目解压到 $APP_DIR 后重跑"; exit 1
fi

echo "==> 3/6 数据目录与权限"
mkdir -p "$APP_DIR/data/uploads"
id -u www-data >/dev/null 2>&1 || useradd -r -s /usr/sbin/nologin www-data
chown -R www-data:www-data "$APP_DIR/data"

echo "==> 4/6 systemd 服务"
cp "$APP_DIR/deploy/yunlan-cms.service" /etc/systemd/system/yunlan-cms.service
systemctl daemon-reload
systemctl enable --now yunlan-cms
sleep 2
systemctl --no-pager --lines=5 status yunlan-cms || true

echo "==> 5/6 Nginx 反向代理"
if ! command -v nginx >/dev/null 2>&1; then apt-get install -y nginx; fi
sed "s/example.com/$DOMAIN/g; s/www\.$DOMAIN/$DOMAIN/g" "$APP_DIR/deploy/nginx.conf" > "$NGINX_CONF"
nginx -t
systemctl reload nginx

echo "==> 6/6 完成"
IP=$(curl -s --max-time 5 https://api.ipify.org || echo "服务器公网IP")
echo "站点：   http://$DOMAIN/  （解析生效后）"
echo "后台：   http://$DOMAIN/admin"
echo "默认账号：admin / admin123456  —— 请登录后立刻在「管理员」中修改密码"
echo "公网 IP：$IP"
echo "如需 HTTPS：apt-get install -y certbot python3-certbot-nginx && certbot --nginx -d $DOMAIN"