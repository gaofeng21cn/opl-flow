#!/usr/bin/env node
/**
 * Zero-dependency CLI client for OPL Fleet Bridge's `gemini-supervisor` daemon RPCs.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const STATE_ROOT = process.env.OPL_BRIDGE_STATE_DIR || '/tmp/opl-gemini-companion';
const PERSISTENT_HOST_DIR = path.join(os.homedir(), '.local', 'state', 'opl-fleet', 'host');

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

function loadDaemonContext() {
  const meta =
    readJson(path.join(STATE_ROOT, 'daemon.json')) ??
    readJson(path.join(PERSISTENT_HOST_DIR, 'daemon.json'));
  const token =
    readToken(path.join(STATE_ROOT, 'daemon.token')) ??
    readToken(path.join(PERSISTENT_HOST_DIR, 'daemon.token'));
  if (!meta || !token) {
    throw new Error(`OPL Fleet Bridge daemon metadata/token not found in ${STATE_ROOT}. Ensure OPL Fleet Bridge is running.`);
  }
  return { meta, token };
}

function callUnixSocket(socketPath, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection({ path: socketPath });
    let settled = false;
    let buf = '';
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        conn.destroy();
      } catch {}
      if (err) reject(err);
      else resolve(val);
    };
    const timer =
      timeoutMs > 0
        ? setTimeout(() => finish(new Error(`Daemon socket request timed out after ${timeoutMs}ms`)), timeoutMs)
        : null;
    conn.setEncoding('utf8');
    conn.once('error', (err) => finish(err));
    conn.once('connect', () => conn.write(`${JSON.stringify(payload)}\n`));
    conn.on('data', (chunk) => {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx === -1) return;
      try {
        finish(null, JSON.parse(buf.slice(0, idx).trim()));
      } catch (err) {
        finish(err);
      }
    });
    conn.once('end', () => {
      if (!settled) finish(new Error('Daemon closed socket before responding'));
    });
  });
}

async function callFileIpc(payload, timeoutMs) {
  const reqDir = path.join(STATE_ROOT, 'ipc', 'req');
  const resDir = path.join(STATE_ROOT, 'ipc', 'res');
  fs.mkdirSync(reqDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(resDir, { recursive: true, mode: 0o700 });
  const reqId = `${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
  const filename = `${reqId}.json`;
  const tmpPath = path.join(reqDir, `.${filename}.tmp`);
  const reqPath = path.join(reqDir, filename);
  const resPath = path.join(resDir, filename);
  fs.writeFileSync(tmpPath, JSON.stringify({ ...payload, id: reqId }), { mode: 0o600 });
  fs.renameSync(tmpPath, reqPath);
  const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : Number.POSITIVE_INFINITY;
  try {
    while (Date.now() < deadline) {
      if (fs.existsSync(resPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(resPath, 'utf8'));
          fs.rmSync(resPath, { force: true });
          return parsed;
        } catch {}
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error(`Daemon file IPC timed out after ${timeoutMs}ms`);
  } finally {
    for (const p of [tmpPath, reqPath, resPath]) {
      try {
        fs.rmSync(p, { force: true });
      } catch {}
    }
  }
}

async function rpc(action, args = {}, timeoutMs = 60_000) {
  const { meta, token } = loadDaemonContext();
  const payload = { id: crypto.randomBytes(6).toString('hex'), token, action, args };
  if (meta.socket_path) {
    try {
      return await callUnixSocket(meta.socket_path, payload, timeoutMs);
    } catch (err) {
      const code = err && err.code;
      if (code !== 'ENOENT' && code !== 'EPERM' && code !== 'EACCES' && code !== 'ECONNREFUSED') {
        throw err;
      }
    }
  }
  return callFileIpc(payload, timeoutMs);
}

function parseFlags(argv) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) {
          flags[key] = true;
        } else {
          flags[key] = next;
          i += 1;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { flags, positionals };
}

function readPrompt(flags) {
  if (typeof flags['prompt-file'] === 'string') {
    return fs.readFileSync(flags['prompt-file'], 'utf8');
  }
  if (flags.stdin) {
    return fs.readFileSync(0, 'utf8');
  }
  if (typeof flags.prompt === 'string') {
    return flags.prompt;
  }
  throw new Error('Provide --prompt, --prompt-file <path>, or --stdin');
}

function printUsage() {
  process.stderr.write(
    [
      'Usage: gemini-ctl.mjs <command> [options]',
      'Commands:',
      '  inspect [--include-controls]',
      '  config [--default-model <carbon|neon|any>] [--require-task-mode <true|false>]',
      '  start --cwd <dir> [--name <title>] [--model <carbon|neon|any>] [--no-require-task-mode] [--window <substr>] [--window-index <N>] [--new-chat] [--allow-cua-fallback] (--prompt <t> | --prompt-file <f> | --stdin)',
      '  send <task_id> [--allow-cua-fallback] (--prompt <t> | --prompt-file <f> | --stdin)',
      '  wait <task_id> [--after <cursor>] [--events critical|milestone] [--timeout <sec>] [--stall-timeout <sec>]',
      '  inbox [--no-ack] [--conversation <id>]',
      '  respond <req_id> --answer <text>',
      '  interrupt <task_id>',
      '  status <task_id>',
      '  tasks [--limit <N>]',
      '  result <task_id> [--turn <N>] [--offset <N>] [--limit <N>]',
    ].join('\n') + '\n',
  );
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    printUsage();
    process.exit(cmd ? 0 : 2);
  }
  const { flags, positionals } = parseFlags(rest);
  const convId =
    (typeof flags.conversation === 'string' && flags.conversation) ||
    process.env.ANTIGRAVITY_CONVERSATION_ID ||
    null;

  let resp;
  switch (cmd) {
    case 'inspect':
      resp = await rpc(
        'gemini_supervisor_inspect',
        { include_controls: flags['include-controls'] === true },
        20_000,
      );
      break;
    case 'config': {
      const cfgArgs = {};
      if (typeof flags['default-model'] === 'string') {
        cfgArgs.default_model = flags['default-model'];
      }
      if (typeof flags['require-task-mode'] === 'string') {
        cfgArgs.require_task_mode = flags['require-task-mode'] === 'true' || flags['require-task-mode'] === '1';
      }
      resp = await rpc('gemini_supervisor_config', cfgArgs, 15_000);
      break;
    }
    case 'start': {
      const prompt = readPrompt(flags);
      resp = await rpc(
        'gemini_supervisor_start',
        {
          workdir: typeof flags.cwd === 'string' ? path.resolve(flags.cwd) : process.cwd(),
          prompt,
          ...(typeof flags.name === 'string' ? { name: flags.name } : {}),
          ...(typeof flags.model === 'string' ? { model: flags.model } : {}),
          ...(flags['no-require-task-mode'] === true ? { require_task_mode: false } : {}),
          ...(typeof flags.window === 'string' ? { window_title_contains: flags.window } : {}),
          ...(flags['window-index'] !== undefined ? { window_index: Number.parseInt(String(flags['window-index']), 10) } : {}),
          new_chat: flags['new-chat'] === true,
          allow_cua_fallback: flags['allow-cua-fallback'] === true,
          ...(convId ? { owner_conversation_id: convId } : {}),
        },
        45_000,
      );
      break;
    }
    case 'send': {
      const taskId = positionals[0];
      if (!taskId) throw new Error('task_id is required');
      const prompt = readPrompt(flags);
      resp = await rpc(
        'gemini_supervisor_send',
        {
          task_id: taskId,
          prompt,
          allow_cua_fallback: flags['allow-cua-fallback'] === true,
          ...(convId ? { owner_conversation_id: convId } : {}),
        },
        45_000,
      );
      break;
    }
    case 'wait': {
      const taskId = positionals[0];
      if (!taskId) throw new Error('task_id is required');
      const timeoutSec = flags.timeout !== undefined ? Number.parseInt(String(flags.timeout), 10) : 0;
      const stallTimeoutSec = flags['stall-timeout'] !== undefined ? Number.parseInt(String(flags['stall-timeout']), 10) : 0;
      const rpcTimeoutMs = timeoutSec > 0 ? (timeoutSec + 30) * 1000 : 0;
      resp = await rpc(
        'gemini_supervisor_wait',
        {
          task_id: taskId,
          ...(typeof flags.after === 'string' ? { after_cursor: flags.after } : {}),
          events: flags.events === 'milestone' ? 'milestone' : 'critical',
          timeout_sec: Number.isFinite(timeoutSec) && timeoutSec >= 0 ? timeoutSec : 0,
          stall_timeout_sec: Number.isFinite(stallTimeoutSec) && stallTimeoutSec >= 0 ? stallTimeoutSec : 0,
        },
        rpcTimeoutMs,
      );
      break;
    }
    case 'inbox':
      resp = await rpc(
        'gemini_supervisor_inbox',
        {
          ...(convId ? { conversation_id: convId } : {}),
          ack: flags['no-ack'] !== true,
        },
        15_000,
      );
      break;
    case 'respond': {
      const reqId = positionals[0];
      if (!reqId) throw new Error('req_id is required');
      const answer = typeof flags.answer === 'string' ? flags.answer : readPrompt(flags);
      resp = await rpc('gemini_supervisor_respond', { req_id: reqId, answer }, 15_000);
      break;
    }
    case 'interrupt': {
      const taskId = positionals[0];
      if (!taskId) throw new Error('task_id is required');
      resp = await rpc('gemini_supervisor_interrupt', { task_id: taskId }, 20_000);
      break;
    }
    case 'status': {
      const taskId = positionals[0];
      if (!taskId) throw new Error('task_id is required');
      resp = await rpc('gemini_supervisor_status', { task_id: taskId }, 15_000);
      break;
    }
    case 'tasks':
      resp = await rpc(
        'gemini_supervisor_tasks',
        { limit: flags.limit !== undefined ? Number.parseInt(String(flags.limit), 10) : 20 },
        15_000,
      );
      break;
    case 'result': {
      const taskId = positionals[0];
      if (!taskId) throw new Error('task_id is required');
      resp = await rpc(
        'gemini_supervisor_result',
        {
          task_id: taskId,
          ...(flags.turn !== undefined ? { turn_seq: Number.parseInt(String(flags.turn), 10) } : {}),
          ...(flags.offset !== undefined ? { offset: Number.parseInt(String(flags.offset), 10) } : {}),
          ...(flags.limit !== undefined ? { limit: Number.parseInt(String(flags.limit), 10) } : {}),
        },
        15_000,
      );
      break;
    }
    default:
      throw new Error(`Unknown command: ${cmd}`);
  }

  if (!resp?.ok) {
    process.stdout.write(`${JSON.stringify(resp || { ok: false, error: 'empty_response' }, null, 2)}\n`);
    process.exit(1);
  }
  process.stdout.write(`${JSON.stringify(resp.result ?? {}, null, 2)}\n`);
}

main().catch((err) => {
  process.stderr.write(`[gemini-ctl] ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
