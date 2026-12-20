import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildLedger } from '../provider/ledger.mjs';
import { composeTurnText, TOOL_RULE_VISIBLE } from '../provider/prompt.mjs';
import { createToolContext, toolPreamble } from '../provider/tools.mjs';
import { ToolStreamParser } from '../provider/parser.mjs';
import { createAccountRuntime } from '../provider/session.mjs';
import { createTransport, createProject } from '../provider/transport.mjs';
import { sseResponse } from '../provider/stream.mjs';
import { fitPayload, estimateUpstreamBytes } from '../trim.mjs';

const bashTool = {
  type: 'function',
  function: {
    name: 'bash',
    description: 'Run a shell command',
    parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
  },
};

test('ledger turns image parts into tokens and records them', () => {
  const ledger = buildLedger([
    {
      role: 'user',
      content: [
        { type: 'text', text: '看看这张图' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
      ],
    },
  ]);
  assert.equal(ledger.images.length, 1);
  assert.match(ledger.text, /\[\[image:[0-9a-f]{16}\]\]/);
  assert.match(ledger.text, /看看这张图/);
});

test('ledger rejects non text/image content parts', () => {
  assert.throws(
    () => buildLedger([{ role: 'user', content: [{ type: 'input_audio', input_audio: {} }] }]),
    (e) => e && (e.status === 400 || e.code === 'UNSUPPORTED_CONTENT'),
  );
});

test('visible tool rule is prepended whenever tools are declared', () => {
  const plain = composeTurnText({ firstTurn: true, persona: true, toolsPresent: false, deltaText: 'hi' });
  assert.equal(plain.text, 'hi');
  const withTools = composeTurnText({ firstTurn: true, persona: true, toolsPresent: true, deltaText: 'hi', toolBlock: 'block' });
  assert.ok(withTools.text.startsWith(TOOL_RULE_VISIBLE));
  assert.match(withTools.invisible, /block/);
});

test('tool preamble covers the full DSH tool set', () => {
  const file = new URL('./fixtures/dsh-tools.json', import.meta.url);
  const tools = JSON.parse(fs.readFileSync(file, 'utf8'));
  const ctx = createToolContext({ tools, toolChoice: 'auto' });
  assert.equal(ctx.fns.length, tools.length);
  const preamble = toolPreamble(ctx);
  assert.match(preamble, /m_bash/);
  assert.ok(Buffer.byteLength(preamble) > 10_000);
});

test('stream parser turns <fn:invoke> text into a validated tool call', () => {
  const ctx = createToolContext({ tools: [bashTool], toolChoice: 'auto' });
  const events = [];
  const parser = new ToolStreamParser((e) => events.push(e), ctx);
  parser.push('好的，我来执行：\n<fn:invoke>\n{"name":"m_bash","arguments":{"command":"echo hi"}}\n</fn:invoke>');
  parser.end();
  const calls = events.filter((e) => e.toolCall);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].toolCall.name, 'bash');
  assert.match(calls[0].toolCall.arguments, /echo hi/);
  assert.equal(events.filter((e) => e.protocolError).length, 0);
});

test('parser repairs trailing commas, raw control chars and missing close tag', () => {
  const ctx = createToolContext({ tools: [bashTool], toolChoice: 'auto' });
  const run = (text) => {
    const events = [];
    const parser = new ToolStreamParser((e) => events.push(e), ctx);
    parser.push(text);
    parser.end();
    return events;
  };
  const trailing = run('<fn:invoke>{"name":"m_bash","arguments":{"command":"echo hi",}}</fn:invoke>');
  assert.equal(trailing.filter((e) => e.toolCall).length, 1);
  const newline = run('<fn:invoke>{"name":"m_bash","arguments":{"command":"echo a\necho b"}}</fn:invoke>');
  assert.equal(newline.filter((e) => e.toolCall).length, 1);
  assert.match(newline[0].toolCall?.arguments ?? newline.find((e) => e.toolCall).toolCall.arguments, /echo a/);
  const noClose = run('<fn:invoke>{"name":"m_bash","arguments":{"command":"echo hi"}}');
  assert.equal(noClose.filter((e) => e.toolCall).length, 1);
  assert.equal(noClose.filter((e) => e.protocolError).length, 0);
});

test('oversized history is shortened below the target', () => {
  const big = 'x'.repeat(200_000);
  const messages = [{ role: 'system', content: 'sys' }];
  for (let i = 0; i < 8; i++) {
    messages.push({ role: 'assistant', content: 'call' });
    messages.push({ role: 'tool', tool_call_id: `c${i}`, content: big });
  }
  messages.push({ role: 'user', content: 'question' });
  const payload = { messages, model: 'deepseek-flash[1m]' };
  const before = estimateUpstreamBytes(payload, { elideToolResults: false });
  assert.ok(before > 500_000);
  const fitted = fitPayload(payload, { maxTurnBytes: 200_000, trimTargetBytes: 150_000, elideToolResults: false });
  assert.equal(fitted.trimmed, true);
  assert.ok(fitted.after <= 150_000, `after=${fitted.after}`);
  assert.equal(messages[0].content, 'sys');
});

test('small payloads pass through untouched', () => {
  const payload = { model: 'auto', messages: [{ role: 'user', content: 'hi' }] };
  const fitted = fitPayload(payload, { maxTurnBytes: 1_000_000 });
  assert.equal(fitted.trimmed, false);
  assert.equal(payload.messages[0].content, 'hi');
});

test('persisted conversation state is restored and unusable states are dropped', () => {
  const state = {
    projectId: 'p_saved',
    sessionId: 's_saved',
    model: 'deepseek-flash[1m]',
    entries: [{ role: 'user', content: 'hi' }],
    lastFull: 'hi',
    lastReply: { content: 'ok', toolCalls: [] },
    lastReplyWire: { content: 'ok', toolCalls: [] },
    lastUsed: 1,
    exhausted: false,
    unusable: false,
    toolsKey: null,
    emittedCallIds: [],
    sentImages: [['abc', { key: 'attachments/p/x', name: 'x.png', mediaType: 'image/png', size: '1', path: '' }]],
  };
  const dead = { ...state, projectId: 'p_dead', unusable: true };
  const runtime = createAccountRuntime({
    transport: createTransport(),
    cookie: 'c',
    options: { initialStates: { k1: [state], k2: [dead] } },
  });
  assert.equal(runtime._pool.get('k1').length, 1);
  assert.equal(runtime._pool.get('k1')[0].projectId, 'p_saved');
  assert.ok(runtime._pool.get('k1')[0].sentImages instanceof Map);
  assert.equal(runtime._pool.has('k2'), false);
});

test('daily project creation limit maps to a clear gateway error', async () => {
  const transport = createTransport({
    fetch: async () =>
      new Response(JSON.stringify({ error_code: 'CORE_PROJECT_DAILY_CREATE_LIMIT_EXCEEDED', error: 'limit' }), {
        status: 429,
        headers: { 'content-type': 'application/json' },
      }),
  });
  await assert.rejects(
    () => createProject(transport, 'cookie', 'deepseek-flash[1m]', 'label'),
    (e) => e.status === 429 && e.code === 'PROJECT_CREATE_LIMIT',
  );
});

test('new conversations reuse one workspace project and create sessions instead', async () => {
  const calls = [];
  let sessionCount = 0;
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const method = init.method || 'GET';
    calls.push({ method, path, body: init.body });
    const json = (obj, status = 200) =>
      new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
    if (path === '/api/chat-models') {
      return json({ items: [{ id: 'deepseek-flash[1m]', name: 'DeepSeek V4.1 Flash', isDefault: true }] });
    }
    if (path === '/api/projects' && method === 'POST') {
      return json({ project: { id: 'p_workspace' } });
    }
    if (/^\/api\/projects\/[^/]+\/sessions$/.test(path) && method === 'POST') {
      sessionCount += 1;
      const title = JSON.parse(init.body || '{}').title || '';
      return json({ session: { id: `s_${sessionCount}`, title, branch: '' } });
    }
    if (/\/sessions\/[^/]+$/.test(path) && method === 'DELETE') return new Response('', { status: 204 });
    return json({}, 404);
  };
  class FakeSocket {
    constructor() {
      this.readyState = 0;
      setTimeout(() => {
        this.readyState = 3;
        this.onerror?.();
        this.onclose?.();
      }, 5);
    }
    send() {}
    close() {}
  }
  const transport = createTransport({ fetch: fetchImpl, WebSocket: FakeSocket });
  let workspace = {};
  const runtime = createAccountRuntime({
    transport,
    cookie: 'c',
    options: {
      workspaceProjects: workspace,
      onWorkspaceProjects: (p) => {
        workspace = p;
      },
    },
  });
  const call = (content) =>
    runtime.handle('https://studio.stepx.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-flash[1m]',
        messages: [{ role: 'user', content }],
        stream: false,
      }),
    });
  await call('hello one');
  await call('hello two');
  const projectCreates = calls.filter((c) => c.method === 'POST' && c.path === '/api/projects');
  const sessionCreates = calls.filter((c) => c.method === 'POST' && c.path.endsWith('/sessions'));
  assert.equal(projectCreates.length, 1, 'only one project is created for all conversations');
  // Each conversation gets its own session. The fake socket always fails,
  // so the new transient-error retry opens one replacement session too.
  assert.ok(sessionCreates.length >= 2, 'each conversation gets its own session');
  assert.deepEqual(workspace, { 'deepseek-flash[1m]': 'p_workspace' });
});

test('SSE sends keep-alive comments while the upstream is thinking', async () => {
  process.env.STEPX_SSE_HEARTBEAT_MS = '5';
  try {
    async function* events() {
      await new Promise((resolve) => setTimeout(resolve, 30));
      yield { content: 'hi' };
    }
    const response = sseResponse({ id: 'x', created: 1, model: 'm', events: events() });
    const text = await response.text();
    assert.match(text, /: keep-alive/);
    assert.match(text, /"content":"hi"/);
  } finally {
    delete process.env.STEPX_SSE_HEARTBEAT_MS;
  }
});
