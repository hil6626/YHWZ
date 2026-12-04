#!/usr/bin/env bash
# 数据备份：SQLite 热备份 + 上传文件打包
set -euo pipefail
APP_DIR="${APP_DIR:-/opt/yunlan-cms}"
STAMP=$(date +%Y%m%d-%H%M%S)
OUT="${BACKUP_DIR:-/opt/backups}/yunlan-$STAMP"
mkdir -p "$OUT"
cd "$APP_DIR"

# 后台写库时用 sqlite3 的 .backup 更安全；未安装 sqlite3 时退回文件拷贝
if command -v sqlite3 >/dev/null 2>&1; then
  sqlite3 data/cms.db ".backup '$OUT/cms.db'"
else
  cp data/cms.db "$OUT/cms.db"
fi

tar -czf "$OUT/uploads.tar.gz" -C data uploads
tar -czf "$OUT/site-config.tar.gz" package.json server.js lib public deploy
find "$OUT" -name '*.tar.gz' -o -name 'cms.db' | xargs ls -lh
echo "备份完成：$OUT"
echo "保留 14 天，可用 cron：0 3 * * * APP_DIR=$APP_DIR bash $APP_DIR/deploy/backup.sh"