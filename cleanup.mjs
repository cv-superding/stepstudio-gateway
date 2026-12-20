#!/usr/bin/env node
// Remove Step Studio projects this gateway created (labels `magpie-` from the
// original provider and `dsh-gateway-` from this fork). Step Studio limits
// concurrent sandboxes per user, and orphaned projects keep that quota.
//
//   node cleanup.mjs                    # delete old per-conversation projects
//   node cleanup.mjs --all              # delete every per-conversation project
//   node cleanup.mjs --include-workspace # also delete reusable workspace projects
//   node cleanup.mjs --dry-run          # list only

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTransport, api } from './provider/transport.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const COOKIE_FILE = process.env.STEPX_COOKIE_FILE || path.join(DIR, 'cookie.txt');
const PREFIXES = ['dsh-gateway-', 'magpie-', 'debug-', 'dsh-image-debug-'];
const args = new Set(process.argv.slice(2));
const dryRun = args.has('--dry-run');
const all = args.has('--all');
const includeWorkspace = args.has('--include-workspace');
const maxAgeMs = all ? 0 : 15 * 60 * 1000;

const cookie = fs.readFileSync(COOKIE_FILE, 'utf8').trim();
const transport = createTransport();

function projectList(json) {
  const items = json?.projects ?? json?.items ?? json?.data ?? json;
  return Array.isArray(items) ? items : [];
}

const list = await api(transport, cookie, '/projects', { signal: AbortSignal.timeout(30_000) });
if (!list.ok) {
  console.error(`读取项目列表失败（HTTP ${list.status}）`);
  process.exit(1);
}
const now = Date.now();
const candidates = projectList(list.json).filter((p) => {
  const name = String(p?.name ?? '');
  // Reusable workspace projects are shared by every conversation; deleting
  // one forces a new project creation (and burns the daily quota).
  if (name.startsWith('dsh-gateway-workspace-') && !includeWorkspace) return false;
  if (!PREFIXES.some((prefix) => name.startsWith(prefix))) return false;
  const t = Date.parse(p?.createdAt ?? p?.updatedAt ?? 0) || 0;
  return all || now - t > maxAgeMs;
});
console.log(`共 ${projectList(list.json).length} 个项目，匹配待清理 ${candidates.length} 个${dryRun ? '（dry-run）' : ''}`);
let deleted = 0;
let failed = 0;
for (const p of candidates) {
  console.log(`- ${p.id} ${p.name}`);
  if (dryRun) continue;
  const r = await api(transport, cookie, `/projects/${encodeURIComponent(p.id)}`, {
    method: 'DELETE',
    signal: AbortSignal.timeout(30_000),
  }).catch((e) => ({ ok: false, status: 0, text: String(e?.message || e) }));
  if (r.ok || r.status === 404) deleted += 1;
  else {
    failed += 1;
    console.error(`  删除失败 HTTP ${r.status} ${(r.text || '').slice(0, 160)}`);
  }
  await new Promise((resolve) => setTimeout(resolve, 300));
}
if (!dryRun) console.log(`已删除 ${deleted} 个，失败 ${failed} 个`);
