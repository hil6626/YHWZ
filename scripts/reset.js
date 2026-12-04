'use strict';
/**
 * 重置演示数据：备份现有数据库与上传文件后，重新生成干净的种子数据。
 * 用法：node scripts/reset.js --yes
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
const yes = process.argv.includes('--yes');

if (!yes) {
  console.log('该操作会清空 data/cms.db 与 data/uploads 下的非种子文件。');
  console.log('确认请执行：node scripts/reset.js --yes');
  process.exit(1);
}

if (fs.existsSync(DATA)) {
  const backup = path.join(ROOT, 'backups', `data-${Date.now()}`);
  fs.mkdirSync(backup, { recursive: true });
  for (const f of ['cms.db', 'cms.db-wal', 'cms.db-shm']) {
    const src = path.join(DATA, f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(backup, f));
  }
  console.log('已备份数据库到', backup);
}

for (const f of ['cms.db', 'cms.db-wal', 'cms.db-shm']) {
  const p = path.join(DATA, f);
  if (fs.existsSync(p)) fs.unlinkSync(p);
}

const uploadDir = path.join(DATA, 'uploads');
if (fs.existsSync(uploadDir)) {
  for (const name of fs.readdirSync(uploadDir)) {
    if (name === 'seed') continue;
    fs.rmSync(path.join(uploadDir, name), { recursive: true, force: true });
  }
}

require('../lib/db').init(DATA);
console.log('已重建数据库与种子数据：admin / admin123456');
process.exit(0);