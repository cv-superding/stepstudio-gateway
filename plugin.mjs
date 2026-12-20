// Engine-side launcher: starts the local Step Studio OpenAI-compatible gateway
// when the DSH engine boots (and after an HMR reload if the process is gone).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const name = 'stepstudio-gateway-autostart';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(DIR, 'server.mjs');
const LOG = path.join(DIR, 'gateway.log');
const PORT = Number(process.env.STEPX_GATEWAY_PORT || 8789);

function portOpen(port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const done = (open) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(open);
    };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.setTimeout(500, () => done(false));
  });
}

export async function apply(ctx) {
  if (await portOpen(PORT)) {
    ctx.logger?.info?.(`[stepstudio-gateway] already listening on 127.0.0.1:${PORT}`);
    return;
  }
  let logFd;
  try {
    try {
      const st = fs.statSync(LOG);
      if (st.size > 5 * 1024 * 1024) {
        fs.renameSync(LOG, LOG + '.1');
      }
    } catch {}
    logFd = fs.openSync(LOG, 'a');
  } catch (e) {
    ctx.logger?.warn?.(`[stepstudio-gateway] cannot open log: ${e?.message || e}`);
    return;
  }
  const child = spawn(process.execPath, [SERVER], {
    cwd: DIR,
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: { ...process.env, STEPX_GATEWAY_PORT: String(PORT) },
  });
  child.once('error', (e) => {
    ctx.logger?.warn?.(`[stepstudio-gateway] spawn failed: ${e?.message || e}`);
  });
  child.unref();
  fs.closeSync(logFd);
  ctx.logger?.info?.(`[stepstudio-gateway] started pid=${child.pid} on 127.0.0.1:${PORT}`);
}
