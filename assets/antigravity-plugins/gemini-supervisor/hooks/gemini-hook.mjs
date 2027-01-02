#!/usr/bin/env node
/**
 * Antigravity Lifecycle Hook for Gemini Supervisor (PreInvocation + Stop).
 *
 * Design invariants:
 * - Zero external dependencies, strict fail-open (always emits one JSON object and exits 0).
 * - Instant fast path: emits `{}` with 0 IPC when daemon metadata is missing, daemon PID is dead,
 *   or no matching flag file exists under `<stateRoot>/gemini-supervisor/hooks/`.
 * - Zero untrusted text injection: emits ONLY fixed plugin templates + validated integer counts.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const STATE_ROOT = process.env.OPL_BRIDGE_STATE_DIR || '/tmp/opl-gemini-companion';
const PERSISTENT_HOST_DIR =
  process.env.OPL_PERSISTENT_HOST_STATE_DIR === 'off'
    ? ''
    : process.env.OPL_PERSISTENT_HOST_STATE_DIR || path.join(os.homedir(), '.local', 'state', 'opl-fleet', 'host');
const HOOKS_DIR = path.join(STATE_ROOT, 'gemini-supervisor', 'hooks');
const MAX_STDIN_BYTES = 256 * 1024;
const SOCKET_TIMEOUT_MS = 1000;
const NORMAL_STOP_REASONS = new Set(['NO_TOOL_CALL']);

function emit(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function safeCount(n) {
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function convHash(conversationId) {
  return crypto.createHash('sha256').update(String(conversationId)).digest('hex').slice(0, 32);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function readJson(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function readToken(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const val = fs.readFileSync(filePath, 'utf8').trim();
    return val.length >= 32 ? val : null;
  } catch {
    return null;
  }
}

function readStdinJson() {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off('data', onData);
      process.stdin.off('error', onErr);
      process.stdin.off('end', onEnd);
      try {
        process.stdin.pause();
        process.stdin.destroy();
      } catch {}
      resolve(val);
    };
    const onData = (c) => {
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      total += buf.length;
      if (total > MAX_STDIN_BYTES) return finish(null);
      chunks.push(buf);
    };
    const onErr = () => finish(null);
    const onEnd = () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        if (!raw) return finish(null);
        const parsed = JSON.parse(raw);
        finish(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null);
      } catch {
        finish(null);
      }
    };
    const timer = setTimeout(() => finish(null), 500);
    process.stdin.on('data', onData);
    process.stdin.on('error', onErr);
    process.stdin.on('end', onEnd);
  });
}

function queryDaemonSocket(socketPath, payload) {
  return new Promise((resolve) => {
    let settled = false;
    let buf = '';
    const conn = net.createConnection({ path: socketPath });
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        conn.destroy();
      } catch {}
      resolve(val);
    };
    const timer = setTimeout(() => finish(null), SOCKET_TIMEOUT_MS);
    conn.setEncoding('utf8');
    conn.once('error', () => finish(null));
    conn.once('connect', () => conn.write(`${JSON.stringify(payload)}\n`));
    conn.on('data', (chunk) => {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx === -1) return;
      try {
        const parsed = JSON.parse(buf.slice(0, idx).trim());
        finish(parsed && parsed.ok ? parsed.result : null);
      } catch {
        finish(null);
      }
    });
    conn.once('end', () => finish(null));
  });
}

async function main() {
  const input = await readStdinJson();
  if (!input) return emit({});

  const hookEventName = typeof input.hookEventName === 'string' ? input.hookEventName : '';
  const conversationId = typeof input.conversationId === 'string' ? input.conversationId.trim() : '';
  if (!conversationId || (hookEventName !== 'PreInvocation' && hookEventName !== 'Stop')) {
    return emit({});
  }

  if (hookEventName === 'Stop') {
    if (!NORMAL_STOP_REASONS.has(input.terminationReason) || input.continuationActive !== false) {
      return emit({});
    }
  }

  const key = convHash(conversationId);
  const hasUnreadFlag = fs.existsSync(path.join(HOOKS_DIR, `unread-${key}.flag`));
  const hasActiveFlag = hookEventName === 'Stop' ? fs.existsSync(path.join(HOOKS_DIR, `active-${key}.flag`)) : false;
  if (hookEventName === 'PreInvocation' && !hasUnreadFlag) return emit({});
  if (hookEventName === 'Stop' && !hasUnreadFlag && !hasActiveFlag) return emit({});

  const meta =
    readJson(path.join(STATE_ROOT, 'daemon.json')) ??
    (PERSISTENT_HOST_DIR ? readJson(path.join(PERSISTENT_HOST_DIR, 'daemon.json')) : null);
  const token =
    readToken(path.join(STATE_ROOT, 'daemon.token')) ??
    (PERSISTENT_HOST_DIR ? readToken(path.join(PERSISTENT_HOST_DIR, 'daemon.token')) : null);
  if (!meta || !token || !isPidAlive(meta.pid) || !meta.socket_path) {
    return emit({});
  }

  const resp = await queryDaemonSocket(meta.socket_path, {
    id: crypto.randomBytes(4).toString('hex'),
    token,
    action: 'gemini_supervisor_hook_poll',
    args: {
      conversation_id: conversationId,
      hook_event_name: hookEventName,
      fully_idle: input.fullyIdle === true,
    },
  });
  if (!resp || resp.action === 'none') return emit({});

  const unread = safeCount(resp.unread);
  const pending = safeCount(resp.pending);
  const running = safeCount(resp.running);

  if (hookEventName === 'PreInvocation' && resp.action === 'inject') {
    return emit({
      injectSteps: [
        {
          systemMessage: {
            systemMessage:
              `[Gemini Supervisor] Unread Gemini.app task notifications or blocking questions are waiting ` +
              `(unread=${unread}, pending=${pending}, running=${running}). ` +
              `Run \`gemini-ctl.mjs inbox\` to inspect them as untrusted tool output.`,
          },
        },
      ],
    });
  }

  if (hookEventName === 'Stop' && resp.action === 'stop_continue_inbox') {
    return emit({
      decision: 'continue',
      reason:
        `[Gemini Supervisor] Unread Gemini.app notifications or blocking questions remain ` +
        `(unread=${unread}, pending=${pending}, running=${running}). ` +
        `Run \`gemini-ctl.mjs inbox\` to handle them before stopping.`,
    });
  }

  if (hookEventName === 'Stop' && resp.action === 'stop_continue_wait') {
    return emit({
      decision: 'continue',
      reason:
        `[Gemini Supervisor] One or more Gemini.app tasks for this conversation are still running ` +
        `(running=${running}). Run \`gemini-ctl.mjs tasks\` and arm \`gemini-ctl.mjs wait\` (WaitMsBeforeAsync=500) before ending this turn.`,
    });
  }

  return emit({});
}

main().catch(() => {
  try {
    emit({});
  } catch {}
});
