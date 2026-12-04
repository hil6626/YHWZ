'use strict';
/**
 * 打包发布包：把运行所需文件压成 zip，供上传到云服务器解包即可运行。
 * 说明：Windows 上 PowerShell 的 Compress-Archive / .NET ZipFile 会把中文文件名
 * 写成乱码（条目名未按 UTF-8 落盘），这里手写 zip 写入器，强制 UTF-8 + 通用标志位 11。
 *
 * 用法：node scripts/pack.js [输出路径]
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ROOT = path.join(__dirname, '..');
const OUT = process.argv[2] || path.join(ROOT, '_dist', 'pwclub-cms-2.2.1.zip');

const INCLUDE_FILES = [
  'server.js', 'package.json', 'README.md', '使用手册.md', 'start.cmd',
  'Dockerfile', 'docker-compose.yml', '.dockerignore'
];
const INCLUDE_DIRS = ['lib', 'public', 'scripts', 'deploy', path.join('data', 'uploads', 'seed')];
const SKIP_EXT = new Set(['.log']);

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0 ^ -1;
  for (let i = 0; i < buf.length; i++) c = (c >>> 8) ^ CRC_TABLE[(c ^ buf[i]) & 0xff];
  return (c ^ -1) >>> 0;
}

function dosTime(d) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

function walk(absDir, relDir, out) {
  for (const name of fs.readdirSync(absDir)) {
    if (name.startsWith('.') && name !== '.dockerignore') continue;
    if (SKIP_EXT.has(path.extname(name))) continue;
    const abs = path.join(absDir, name);
    const rel = relDir ? `${relDir}/${name}` : name;
    const st = fs.statSync(abs);
    if (st.isDirectory()) walk(abs, rel, out);
    else out.push({ abs, rel, mtime: st.mtime });
  }
}

function main() {
  const entries = [];
  for (const f of INCLUDE_FILES) {
    const abs = path.join(ROOT, f);
    // 接受根目录或 _shots 下的截图
    const cand = fs.existsSync(abs) ? abs : path.join(ROOT, '_shots', f);
    if (!fs.existsSync(cand)) { console.warn('[pack] 跳过缺失文件', f); continue; }
    entries.push({ abs: cand, rel: f, mtime: fs.statSync(cand).mtime });
  }
  for (const d of INCLUDE_DIRS) {
    const abs = path.join(ROOT, d);
    if (!fs.existsSync(abs)) { console.warn('[pack] 跳过缺失目录', d); continue; }
    walk(abs, d.split(path.sep).join('/'), entries);
  }

  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const e of entries) {
    const data = fs.readFileSync(e.abs);
    const deflated = zlib.deflateRawSync(data, { level: 9 });
    const useStore = deflated.length >= data.length;
    const body = useStore ? data : deflated;
    const method = useStore ? 0 : 8;
    const nameBuf = Buffer.from(e.rel, 'utf8');
    const { time, date } = dosTime(e.mtime);
    const crc = crc32(data);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);          // version needed
    lh.writeUInt16LE(0x0800, 6);      // flag: UTF-8 文件名
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(time, 10);
    lh.writeUInt16LE(date, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(body.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    locals.push(lh, nameBuf, body);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);          // version made by
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(time, 12);
    ch.writeUInt16LE(date, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(body.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameBuf);

    offset += lh.length + nameBuf.length + body.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, Buffer.concat([...locals, centralBuf, eocd]));

  const mb = (fs.statSync(OUT).size / 1024 / 1024).toFixed(2);
  console.log(`[pack] ${entries.length} 个文件 → ${OUT} (${mb} MB)`);
  const nonAscii = entries.filter((e) => /[^\x20-\x7e]/.test(e.rel));
  console.log('[pack] 含中文名的条目：', nonAscii.map((e) => e.rel).join(', ') || '（无）');
}

main();