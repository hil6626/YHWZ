'use strict';
const crypto = require('node:crypto');

const ROLES = {
  super: {
    label: '超级管理员',
    read: ['dashboard', 'pages', 'columns', 'banners', 'media', 'links', 'components', 'forms', 'members', 'visitors', 'publish', 'admins', 'settings', 'audit'],
    write: ['pages', 'columns', 'banners', 'media', 'links', 'components', 'forms', 'members', 'publish', 'admins', 'settings']
  },
  editor: {
    label: '内容编辑',
    read: ['dashboard', 'pages', 'columns', 'banners', 'media', 'links', 'components', 'forms', 'members', 'visitors', 'publish', 'audit'],
    write: ['pages', 'columns', 'banners', 'media', 'links', 'components', 'forms', 'members', 'publish']
  },
  viewer: {
    label: '只读查看',
    read: ['dashboard', 'pages', 'columns', 'banners', 'media', 'links', 'components', 'forms', 'members', 'publish', 'audit'],
    write: []
  }
};

const PERMISSIONS = ROLES;
const MODULES = [
  { key: 'dashboard', label: '工作台', icon: '◧' },
  { key: 'pages', label: '页面管理', icon: '▤' },
  { key: 'columns', label: '栏目管理', icon: '☰' },
  { key: 'banners', label: '首页 Banner', icon: '▭' },
  { key: 'media', label: '图片 / 视频', icon: '▣' },
  { key: 'links', label: '链接管理', icon: '↗' },
  { key: 'components', label: '组件管理', icon: '◇' },
  { key: 'forms', label: '表单 / 留言', icon: '✉' },
  { key: 'members', label: '会员管理', icon: '☺' },
  { key: 'visitors', label: '访客记录', icon: '◉' },
  { key: 'publish', label: '发布与回滚', icon: '⤴' },
  { key: 'admins', label: '管理员', icon: '⚇' },
  { key: 'settings', label: '系统设置', icon: '⚙' },
  { key: 'audit', label: '操作日志', icon: '◷' }
];

function hashPassword(password, salt) {
  const s = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), s, 64).toString('hex');
  return { hash, salt: s };
}

function verifyPassword(password, hash, salt) {
  const calc = crypto.scryptSync(String(password), salt, 64);
  const target = Buffer.from(hash, 'hex');
  if (target.length !== calc.length) return false;
  return crypto.timingSafeEqual(calc, target);
}

function tokenHash(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function can(admin, moduleKey, mode = 'read') {
  if (!admin || !admin.role) return false;
  const role = ROLES[admin.role];
  if (!role) return false;
  const list = mode === 'write' ? role.write : role.read;
  return list.includes(moduleKey);
}

module.exports = { ROLES, PERMISSIONS, MODULES, hashPassword, verifyPassword, tokenHash, can };