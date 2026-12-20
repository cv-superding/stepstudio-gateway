#!/usr/bin/env node
// Local OpenAI-compatible gateway for Step Studio's non-public chat models.
// It reuses the reverse-engineered runtime from opencode-stepx-auth (vendored
// under ./provider so image attachments and the tool prompt can be extended):
//   provider/{session,models,transport}.mjs
// Auth is a StepX web session cookie kept in cookie.txt (never printed).
//
//   GET  /health
//   GET  /v1/models
//   POST /v1/chat/completions   (stream=true -> SSE passthrough)

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { timingSafeEqual, randomUUID } from 'node:crypto';
import { WebSocket as WsWebSocket } from 'ws';

import { createAccountRuntime } from './provider/session.mjs';
import { FALLBACK_MODELS, fetchAccountModels } from './provider/models.mjs';
import { createTransport, api } from './provider/transport.mjs';
import { fitPayload, estimateUpstreamBytes } from './trim.mjs';

// The provider passes a Cookie header to its WebSocket; Node's built-in
// (WHATWG) WebSocket cannot send custom headers, so use the ws package.
const transport = createTransport({ WebSocket: WsWebSocket });

const DIR = path.dirname(fileURLToPath(import.meta.url));
const COOKIE_FILE = process.env.STEPX_COOKIE_FILE || path.join(DIR, 'cookie.txt');
const TOKEN_FILE = process.env.STEPX_GATEWAY_TOKEN_FILE || path.join(DIR, 'token.txt');
const STATE_FILE = process.env.STEPX_STATE_FILE || path.join(DIR, 'state.json');
const WORKSPACE_FILE = process.env.STEPX_WORKSPACE_FILE || path.join(DIR, 'workspace.json');
const HOST = process.env.STEPX_GATEWAY_HOST || '127.0.0.1';
const PORT = Number(process.env.STEPX_GATEWAY_PORT || 8789);
const ENABLE_STEP5_TOOLS = process.env.STEPX_ENABLE_STEP5_TOOLS === '1';
const MAX_BODY = 64 * 1024 * 1024;
const MAX_TURN_BYTES = Number(process.env.STEPX_MAX_TURN_BYTES || 1_000_000);
const TRIM_TARGET_BYTES = Math.floor(MAX_TURN_BYTES * 0.92);
const ELIDE_TOOL_RESULTS = process.env.STEPX_ELIDE_TOOL_RESULTS !== '0';

function readTrim(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}

const token = process.env.STEPX_GATEWAY_TOKEN || readTrim(TOKEN_FILE);
if (!token) {
  console.error(`[gateway] missing gateway token: set STEPX_GATEWAY_TOKEN or create ${TOKEN_FILE}`);
  process.exit(2);
}

let cookie = readTrim(COOKIE_FILE);
if (!cookie) console.error(`[gateway] no StepX cookie yet in ${COOKIE_FILE}; chat requests will fail until it is filled`);

function persistCookie(next) {
  cookie = String(next || '');
  if (cookie) fs.writeFileSync(COOKIE_FILE, cookie + '\n', { mode: 0o600 });
  console.error('[gateway] session cookie rotated; persisted file updated');
}

let runtime = null;
let latestStates = loadStates();
let latestWorkspace = loadWorkspace();
let saveTimer = null;
function loadWorkspace() {
  try {
    const parsed = JSON.parse(fs.readFileSync(WORKSPACE_FILE, 'utf8'));
    const projects = parsed?.projects && typeof parsed.projects === 'object' ? parsed.projects : parsed;
    if (!projects || typeof projects !== 'object' || Array.isArray(projects)) return {};
    const out = {};
    for (const [model, projectId] of Object.entries(projects)) {
      if (typeof projectId === 'string' && projectId) out[model] = projectId;
    }
    return out;
  } catch {
    return {};
  }
}
function saveWorkspace() {
  try {
    const tmp = WORKSPACE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, projects: latestWorkspace }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, WORKSPACE_FILE);
  } catch (e) {
    console.error('[gateway] workspace save failed:', e?.message || e);
  }
}
function loadStates() {
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}
function scheduleSaveStates() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      const text = JSON.stringify(latestStates);
      if (Buffer.byteLength(text) > 8 * 1024 * 1024) {
        console.error('[gateway] state.json too large; skipping persistence');
        return;
      }
      const tmp = STATE_FILE + '.tmp';
      fs.writeFileSync(tmp, text, { mode: 0o600 });
      fs.renameSync(tmp, STATE_FILE);
    } catch (e) {
      console.error('[gateway] state save failed:', e?.message || e);
    }
  }, 1500);
  saveTimer.unref?.();
}
function buildRuntime() {
  runtime = createAccountRuntime({
    transport,
    cookie,
    persistCookie,
    options: {
      initialStates: latestStates,
      workspaceProjects: latestWorkspace,
      onWorkspaceProjects: (projects) => {
        latestWorkspace = { ...projects };
        saveWorkspace();
      },
      onStates: (states) => {
        latestStates = states;
        scheduleSaveStates();
      },
      enableStep5Tools: ENABLE_STEP5_TOOLS,
      persona: process.env.STEPX_PERSONA !== '0',
      maxTurnBytes: MAX_TURN_BYTES,
      elideToolResults: ELIDE_TOOL_RESULTS,
    },
  });
  return runtime;
}
buildRuntime();

function tokenOk(header) {
  const raw = String(header || '');
  const m = /^Bearer\s+(.+)$/i.exec(raw.trim());
  const given = m ? m[1] : raw.trim();
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

function sendJson(res, status, value) {
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
  });
  res.end(body);
}

let modelCache = { at: 0, list: null };
let cookieCheck = { at: 0, valid: null };
async function cookieValid() {
  if (!cookie) return false;
  if (cookieCheck.valid !== null && Date.now() - cookieCheck.at < 60_000) return cookieCheck.valid;
  try {
    const r = await api(transport, cookie, '/identity/me', { onCookieRefresh: persistCookie });
    cookieCheck = { at: Date.now(), valid: r.ok };
  } catch {
    cookieCheck = { at: Date.now(), valid: false };
  }
  return cookieCheck.valid;
}

async function listModels() {
  if (modelCache.list && Date.now() - modelCache.at < 60_000) return modelCache.list;
  let catalog = FALLBACK_MODELS;
  if (cookie) {
    try {
      const live = await fetchAccountModels(transport, cookie, {
        onCookieRefresh: persistCookie,
        enableStep5Tools: ENABLE_STEP5_TOOLS,
      });
      if (live && Object.keys(live).length) catalog = { ...FALLBACK_MODELS, ...live };
    } catch (e) {
      console.error('[gateway] live model catalog failed; using fallback:', e?.message || e);
    }
  }
  modelCache = {
    at: Date.now(),
    list: Object.entries(catalog).map(([id, info]) => ({
      id,
      object: 'model',
      created: 0,
      owned_by: 'stepx',
      name: info?.name || id,
    })),
  };
  return modelCache.list;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        req.destroy();
        reject(new Error('body_too_large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function summarizeRequest(payload) {
  const messages = Array.isArray(payload?.messages) ? payload.messages : [];
  let images = 0;
  for (const m of messages) {
    if (!Array.isArray(m?.content)) continue;
    for (const p of m.content) if (p && (p.type === 'image_url' || p.type === 'image')) images += 1;
  }
  return {
    model: String(payload?.model || 'auto'),
    stream: payload?.stream !== false ? 1 : 0,
    tools: Array.isArray(payload?.tools) ? payload.tools.length : 0,
    messages: messages.length,
    images,
  };
}

async function handleChat(req, res) {
  let bodyText;
  try {
    bodyText = await readBody(req);
  } catch (e) {
    sendJson(res, e.message === 'body_too_large' ? 413 : 400, { error: { message: e.message, type: 'invalid_request_error' } });
    return;
  }
  let payload;
  try {
    payload = JSON.parse(bodyText);
  } catch {
    sendJson(res, 400, { error: { message: 'body is not valid JSON', type: 'invalid_request_error' } });
    return;
  }

  const summary = summarizeRequest(payload);
  const startedAt = Date.now();
  console.error(`[gateway] -> ${summary.model} stream=${summary.stream} tools=${summary.tools} msgs=${summary.messages} images=${summary.images} bytes=${Buffer.byteLength(bodyText)}`);

  if (Array.isArray(payload.messages)) {
    const fitted = fitPayload(payload, {
      maxTurnBytes: MAX_TURN_BYTES,
      trimTargetBytes: TRIM_TARGET_BYTES,
      elideToolResults: ELIDE_TOOL_RESULTS,
    });
    if (fitted.trimmed) {
      payload = fitted.payload;
      console.error(`[gateway]    trimmed history estimate ${fitted.before} -> ${fitted.after} bytes (target ${TRIM_TARGET_BYTES})`);
    }
    if (fitted.after > MAX_TURN_BYTES) {
      sendJson(res, 413, {
        error: {
          message: `请求估计 ${fitted.after} 字节，超过网关上限 ${MAX_TURN_BYTES}，且自动截断后仍无法满足`,
          type: 'context_length_exceeded',
        },
      });
      return;
    }
    bodyText = JSON.stringify(payload);
  }

  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort(new Error('client disconnected'));
  };
  req.on('close', onClose);
  res.on('close', onClose);

  try {
    const upstream = await runtime.handle('https://studio.stepx.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: bodyText,
      signal: controller.signal,
    });
    const headers = {};
    for (const [k, v] of upstream.headers.entries()) {
      const key = k.toLowerCase();
      if (['content-length', 'transfer-encoding', 'connection', 'content-encoding'].includes(key)) continue;
      headers[key] = v;
    }
    res.writeHead(upstream.status, headers);
    if (!upstream.body) {
      res.end();
      return;
    }
    const stream = Readable.fromWeb(upstream.body);
    stream.on('error', (e) => {
      console.error('[gateway] upstream stream error:', e?.message || e);
      res.destroy();
    });
    stream.on('end', () => {
      console.error(`[gateway] <- ${summary.model} ${upstream.status} ${Date.now() - startedAt}ms`);
    });
    stream.pipe(res);
  } catch (e) {
    console.error(`[gateway] !! ${summary.model} ${Date.now() - startedAt}ms ${e?.message || e}`);
    if (!res.headersSent) {
      sendJson(res, 500, { error: { message: e?.message || 'gateway error', type: 'gateway_error' } });
    } else {
      res.destroy();
    }
  } finally {
    req.off('close', onClose);
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  res.setHeader('x-request-id', `req_${randomUUID().replaceAll('-', '').slice(0, 16)}`);
  try {
    if (req.method === 'GET' && url.pathname === '/health') {
      const valid = await cookieValid();
      sendJson(res, 200, {
        ok: true,
        cookie: Boolean(cookie),
        cookieValid: Boolean(valid),
        models: (await listModels()).map((m) => m.id),
      });
      return;
    }
    if (!tokenOk(req.headers.authorization)) {
      sendJson(res, 401, { error: { message: 'invalid gateway token', type: 'authentication_error' } });
      return;
    }
    if (req.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/models')) {
      sendJson(res, 200, { object: 'list', data: await listModels() });
      return;
    }
    const modelMatch = req.method === 'GET' ? /^\/v1\/models\/(.+)$/.exec(url.pathname) : null;
    if (modelMatch) {
      const modelId = decodeURIComponent(modelMatch[1]);
      const found = (await listModels()).find((m) => m.id === modelId);
      if (!found) {
        sendJson(res, 404, {
          error: {
            message: `The model '${modelId}' does not exist`,
            type: 'invalid_request_error',
            param: 'model',
            code: 'model_not_found',
          },
        });
        return;
      }
      sendJson(res, 200, found);
      return;
    }
    if (req.method === 'POST' && (url.pathname === '/v1/chat/completions' || url.pathname === '/chat/completions')) {
      await handleChat(req, res);
      return;
    }
    sendJson(res, 404, { error: { message: 'not found', type: 'invalid_request_error' } });
  } catch (e) {
    console.error('[gateway] request failed:', e?.message || e);
    if (!res.headersSent) sendJson(res, 500, { error: { message: e?.message || 'gateway error', type: 'gateway_error' } });
    else res.destroy();
  }
});

server.listen(PORT, HOST, () => {
  console.error(`[gateway] listening http://${HOST}:${PORT}/v1 (cookie=${cookie ? 'set' : 'missing'})`);
});

server.requestTimeout = 0;
server.headersTimeout = 120_000;
server.keepAliveTimeout = 65_000;

// Picking up a freshly imported cookie should not require a restart.
let lastCookieMtime = 0;
try {
  lastCookieMtime = fs.statSync(COOKIE_FILE).mtimeMs;
} catch {}
try {
  fs.watchFile(COOKIE_FILE, { interval: 2000 }, (curr) => {
    if (!curr.mtimeMs || curr.mtimeMs === lastCookieMtime) return;
    lastCookieMtime = curr.mtimeMs;
    const next = readTrim(COOKIE_FILE);
    if (!next || next === cookie) return;
    cookie = next;
    buildRuntime();
    cookieCheck = { at: 0, valid: null };
    modelCache = { at: 0, list: null };
    console.error('[gateway] cookie file changed; runtime reloaded');
  });
} catch (e) {
  console.error('[gateway] cookie watcher unavailable:', e?.message || e);
}

function reload() {
  const fresh = readTrim(COOKIE_FILE);
  cookie = fresh;
  buildRuntime();
  modelCache = { at: 0, list: null };
  console.error(`[gateway] reloaded cookie from file (cookie=${fresh ? 'set' : 'missing'})`);
}
process.on('SIGHUP', reload);
process.on('SIGTERM', () => server.close(() => process.exit(0)));
process.on('SIGINT', () => server.close(() => process.exit(0)));
