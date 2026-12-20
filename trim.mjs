// Request-size guard: Step Studio rejects content above ~1 MB with
// CORE_CONTENT_REVIEW_TOO_LARGE. The provider's budget formula is imitated
// here so oversized histories can be shortened deterministically before the
// WS frame is built.

import { buildLedger, TOOL_ELIDE_HEAD, TOOL_ELIDE_TAIL } from './provider/ledger.mjs';
import { createToolContext, toolPreamble } from './provider/tools.mjs';

export function utf8Len(s) {
  return Buffer.byteLength(String(s ?? ''), 'utf8');
}

export function estimateUpstreamBytes(payload, options = {}) {
  const elide = options.elideToolResults !== false;
  try {
    const ledger = buildLedger(payload.messages, {
      elideToolResults: elide ? { head: TOOL_ELIDE_HEAD, tail: TOOL_ELIDE_TAIL } : null,
    });
    const ctx = createToolContext({
      tools: payload.tools,
      toolChoice: payload.tool_choice,
      parallelToolCalls: payload.parallel_tool_calls,
    });
    const preamble = ctx.hasTools ? toolPreamble(ctx) : '';
    const visibleRule = ctx.hasTools ? 600 : 0;
    return utf8Len(ledger.text) + utf8Len(preamble) + visibleRule + 4096 + 2048;
  } catch {
    return 0;
  }
}

/** Shrink text content of one message to at most `limit` UTF-8 bytes. */
export function shrinkMessage(m, limit) {
  const marker = '\n…[网关已自动截断过长的历史内容以适配上游长度限制]…\n';
  const cut = (s) => {
    if (utf8Len(s) <= limit) return s;
    const head = Math.floor(limit * 0.7);
    const tail = Math.max(0, limit - head - 80);
    const b = Buffer.from(s, 'utf8');
    return b.subarray(0, head).toString('utf8') + marker + b.subarray(Math.max(0, b.length - tail)).toString('utf8');
  };
  if (typeof m.content === 'string') m.content = cut(m.content);
  else if (Array.isArray(m.content)) {
    for (const p of m.content) if (p && p.type === 'text' && typeof p.text === 'string') p.text = cut(p.text);
  }
}

/**
 * Backstop for Step Studio's ~1 MB content-review limit: shorten tool
 * results, then older message text (oldest first), keeping system prompts
 * and the latest turn intact. Mutates and returns payload.
 */
export function fitPayload(payload, { maxTurnBytes = 1_000_000, trimTargetBytes = Math.floor(maxTurnBytes * 0.92), elideToolResults = true } = {}) {
  const before = estimateUpstreamBytes(payload, { elideToolResults });
  if (before <= trimTargetBytes || !Array.isArray(payload.messages)) {
    return { payload, before, after: before, trimmed: false };
  }
  const messages = payload.messages;

  for (const m of messages) {
    if (m?.role !== 'tool') continue;
    shrinkMessage(m, 600);
    if (estimateUpstreamBytes(payload, { elideToolResults }) <= trimTargetBytes) break;
  }
  if (estimateUpstreamBytes(payload, { elideToolResults }) > trimTargetBytes) {
    for (let i = 0; i < messages.length - 2; i++) {
      const m = messages[i];
      if (!m || m.role === 'system' || m.role === 'developer') continue;
      if (m.role === 'user' || (m.role === 'assistant' && m.content)) shrinkMessage(m, 1500);
      if (estimateUpstreamBytes(payload, { elideToolResults }) <= trimTargetBytes) break;
    }
  }
  if (estimateUpstreamBytes(payload, { elideToolResults }) > trimTargetBytes) {
    for (let i = 0; i < messages.length - 1; i++) {
      const m = messages[i];
      if (!m || m.role === 'system' || m.role === 'developer') continue;
      shrinkMessage(m, 400);
      if (estimateUpstreamBytes(payload, { elideToolResults }) <= trimTargetBytes) break;
    }
  }
  // A single oversized latest user message can still be the only thing over
  // the line; shrink it too (system prompts are never rewritten).
  if (estimateUpstreamBytes(payload, { elideToolResults }) > trimTargetBytes) {
    const last = messages[messages.length - 1];
    if (last && last.role !== 'system' && last.role !== 'developer') shrinkMessage(last, 2000);
  }
  if (estimateUpstreamBytes(payload, { elideToolResults }) > trimTargetBytes) {
    const last = messages[messages.length - 1];
    if (last && last.role !== 'system' && last.role !== 'developer') shrinkMessage(last, 400);
  }
  const after = estimateUpstreamBytes(payload, { elideToolResults });
  return { payload, before, after, trimmed: true };
}
