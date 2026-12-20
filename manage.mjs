#!/usr/bin/env node
// Small control script for the local Step Studio gateway.
//   node manage.mjs status
//   node manage.mjs start | stop | reload | logs [lines]
//   node manage.mjs cookie [/path/to/Cookies]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.STEPX_GATEWAY_PORT || 8789);
const LOG = path.join(DIR, 'gateway.log');
const TOKEN_FILE = path.join(DIR, 'token.txt');
const cmd = process.argv[2] || 'status';

function findPids() {
  const out = [];
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const argv = fs.readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0');
      if (argv.some((a) => a.includes(path.join(DIR, 'server.mjs')))) {
        out.push(Number(name));
        continue;
      }
      const isServer = argv.some((a) => a === 'server.mjs' || a.endsWith('/stepstudio-gateway/server.mjs'));
      if (!isServer) continue;
      let cwd = '';
      try {
        cwd = fs.readlinkSync(`/proc/${name}/cwd`);
      } catch {}
      if (cwd === DIR || path.basename(cwd) === path.basename(DIR)) out.push(Number(name));
    } catch {}
  }
  return out;
}

async function health() {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(5000) });
    const text = await r.text();
    try {
      return { ok: r.ok, status: r.status, json: JSON.parse(text) };
    } catch {
      return { ok: r.ok, status: r.status, text };
    }
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  }
}

async function status() {
  const pids = findPids();
  const h = await health();
  const models = h.json?.models ? ` models=${h.json.models.join(',')}` : '';
  const cookie = h.json ? ` cookieValid=${h.json.cookieValid}` : '';
  console.log(`port=${PORT} pid=${pids.join(',') || '(none)'} ${h.ok ? 'running' : 'down'}${models}${cookie}`);
  if (!h.ok && h.error) console.log('health: ' + h.error);
  if (!h.ok && pids.length) console.log('端口未响应，可能正在启动或已卡住；日志：node manage.mjs logs');
  return h.ok;
}

function ensureToken() {
  let token = '';
  try {
    token = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
  } catch {}
  if (token) return token;
  token = randomBytes(24).toString('hex');
  fs.writeFileSync(TOKEN_FILE, token + '\n', { mode: 0o600 });
  console.log(`已生成新的网关令牌并写入 ${TOKEN_FILE}；请在 DSH 的 credentials 中同步 STEPX_GATEWAY_TOKEN`);
  return token;
}

async function start() {
  const h = await health();
  if (h.ok) {
    console.log(`已在运行：http://127.0.0.1:${PORT}/v1`);
    return;
  }
  ensureToken();
  let fd;
  try {
    fd = fs.openSync(LOG, 'a');
  } catch (e) {
    console.error('无法打开日志文件：' + e.message);
    process.exit(1);
  }
  const child = spawn(process.execPath, [path.join(DIR, 'server.mjs')], {
    cwd: DIR,
    detached: true,
    stdio: ['ignore', fd, fd],
    env: { ...process.env, STEPX_GATEWAY_PORT: String(PORT) },
  });
  child.unref();
  fs.closeSync(fd);
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if ((await health()).ok) {
      console.log(`已启动：http://127.0.0.1:${PORT}/v1（pid=${child.pid}）`);
      return;
    }
  }
  console.error(`启动超时，请查看 ${LOG}`);
  process.exit(1);
}

async function stop() {
  const pids = findPids();
  if (!pids.length) {
    console.log('没有运行中的网关进程');
    return;
  }
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {}
  }
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (!findPids().length) {
      console.log('已停止');
      return;
    }
  }
  for (const pid of findPids()) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
  console.log('已强制停止');
}

function reload() {
  const pids = findPids();
  if (!pids.length) {
    console.log('网关未运行');
    process.exit(1);
  }
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGHUP');
    } catch {}
  }
  console.log('已发送重新加载信号（重新读取 cookie.txt）');
}

function logs() {
  const n = Number(process.argv[3] || 80);
  try {
    const lines = fs.readFileSync(LOG, 'utf8').split('\n');
    console.log(lines.slice(-n - 1).join('\n'));
  } catch {
    console.log('还没有日志');
  }
}

function cookie() {
  const r = spawnSync(process.execPath, [path.join(DIR, 'import-cookie.mjs'), ...process.argv.slice(3)], {
    stdio: 'inherit',
    cwd: DIR,
  });
  process.exit(r.status ?? 1);
}

if (cmd === 'status') await status();
else if (cmd === 'start') await start();
else if (cmd === 'stop') await stop();
else if (cmd === 'reload') reload();
else if (cmd === 'logs') logs();
else if (cmd === 'cookie') cookie();
else {
  console.log('用法：node manage.mjs status | start | stop | reload | logs [lines] | cookie [/path/to/Cookies]');
  process.exit(1);
}
