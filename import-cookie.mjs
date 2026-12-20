#!/usr/bin/env node
// Import Step Studio's login cookie into cookie.txt.
//
// Two sources are supported:
//   1. The Step Studio Android app's WebView Cookies database:
//        node import-cookie.mjs [/path/to/Cookies]
//      (defaults to /sdcard/Download/stepstudio-Cookies)
//   2. A raw cookie header saved to a text file (e.g. copied from browser
//      DevTools after logging in at https://studio.stepx.com/):
//        node import-cookie.mjs --raw cookie-header.txt
//      The file may contain "Cookie: name=value; ..." or just the header value.
//
// The cookie is validated against /api/identity/me before being saved; its
// value is never printed.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTransport, api } from './provider/transport.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const COOKIE_FILE = process.env.STEPX_COOKIE_FILE || path.join(DIR, 'cookie.txt');

const args = process.argv.slice(2);
const rawIndex = args.indexOf('--raw');
const rawPath = rawIndex >= 0 ? args[rawIndex + 1] : null;
const positional = args.find((a, i) => !a.startsWith('--') && !(rawIndex >= 0 && i === rawIndex + 1));

let cookie = '';

if (rawPath) {
  if (!fs.existsSync(rawPath)) {
    console.error(`找不到 cookie 文本文件：${rawPath}`);
    process.exit(1);
  }
  let text = fs.readFileSync(rawPath, 'utf8').trim();
  text = text.replace(/^cookie\s*:\s*/i, '').split(/\r?\n/).find((line) => line.trim()) || '';
  cookie = text.trim();
  if (!cookie.includes('=')) {
    console.error('cookie 文本格式无效：应为 name=value; name2=value2');
    process.exit(1);
  }
} else {
  const dbPath = positional || '/sdcard/Download/stepstudio-Cookies';
  if (!fs.existsSync(dbPath)) {
    console.error(`找不到 cookies 数据库：${dbPath}`);
    console.error('方式一（手机上已登录 Step Studio App）：复制其 WebView Cookies 数据库：');
    console.error("  su -c 'cp /data/data/com.stepx.studio/app_webview/Default/Cookies /sdcard/Download/stepstudio-Cookies && chmod 644 /sdcard/Download/stepstudio-Cookies'");
    console.error('方式二（在浏览器登录 studio.stepx.com）：从开发者工具复制 Cookie 请求头的值到文本文件，再执行：');
    console.error('  node import-cookie.mjs --raw cookie-header.txt');
    process.exit(1);
  }
  let rows;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    rows = db.prepare("SELECT name, value FROM cookies WHERE host_key LIKE '%stepx.com' AND value IS NOT NULL AND value <> ''").all();
    db.close();
  } catch (e) {
    console.error('读取 Cookies 数据库失败：' + (e?.message || e));
    console.error('导入 SQLite 数据库需要 Node.js 22.5+（带 node:sqlite）；旧版本 Node 请改用 --raw 文本方式。');
    process.exit(1);
  }
  const jar = new Map();
  for (const r of rows) {
    const name = String(r.name || '');
    if (!name || name.startsWith('__')) continue;
    jar.set(name, String(r.value));
  }
  if (jar.size === 0) {
    console.error('数据库里没有 stepx.com 的登录 cookie；请先在手机上打开 Step Studio 并登录。');
    process.exit(1);
  }
  cookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

const transport = createTransport();
let data = null;
try {
  const me = await api(transport, cookie, '/identity/me', { signal: AbortSignal.timeout(20_000) });
  if (!me.ok || !me.json?.userId) {
    console.error(`cookie 校验失败（HTTP ${me.status}）；请重新登录 Step Studio 后再导入。`);
    process.exit(2);
  }
  data = me.json;
} catch (e) {
  console.error('cookie 校验请求失败：' + (e?.message || e));
  process.exit(2);
}

fs.writeFileSync(COOKIE_FILE, cookie + '\n', { mode: 0o600 });
try {
  fs.chmodSync(COOKIE_FILE, 0o600);
} catch {}
console.log(`cookie 已通过校验并保存到 ${COOKIE_FILE}（值未打印）`);
if (typeof data.nickname === 'string' && data.nickname) console.log('账号昵称：' + data.nickname);
