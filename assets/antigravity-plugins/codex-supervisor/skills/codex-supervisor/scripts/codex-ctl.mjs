#!/usr/bin/env node
/**
 * Thin CLI client for Codex Supervisor Bridge Daemon.
 * Validates CLI flags before starting the daemon, auto-starts the local bridge
 * safely without deleting shared state files, and handles UTF-8 stdin/files.
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { validateAndNormalizeSessionName } from "../../../lib/session-name.mjs";
import { threadIdPattern } from "../../../lib/thread-ownership.mjs";
import { readThreadResult, DEFAULT_RESULT_LIMIT, MAX_RESULT_LIMIT } from "../../../lib/thread-result.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DAEMON_SCRIPT = path.join(__dirname, "bridge-daemon.mjs");
const STATE_DIR = process.env.CODEX_BRIDGE_STATE_DIR || path.join(os.homedir(), ".gemini", "cache", "codex-supervisor");
const STATE_FILE = path.join(STATE_DIR, "daemon.json");
const MAX_STDIN_BYTES = 5 * 1024 * 1024;
const OWNER_CONV_ID =
  typeof process.env.ANTIGRAVITY_CONVERSATION_ID === "string" && process.env.ANTIGRAVITY_CONVERSATION_ID.trim()
    ? process.env.ANTIGRAVITY_CONVERSATION_ID.trim()
    : null;

import { isValidServiceTierString } from "../../../lib/service-tier.mjs";

const BOOL_FLAGS = new Set(["ephemeral", "stdin", "fallback-send", "force", "help", "claim", "no-ack", "no-spawn"]);
const managementCommands = new Set(["archive", "unarchive", "rename", "reconcile", "manage-panel"]);

const ALLOWED_FLAGS = {
  health: new Set([]),
  panel: new Set(["no-spawn"]),
  models: new Set(["limit"]),
  threads: new Set(["limit", "cwd"]),
  start: new Set(["cwd", "model", "sandbox", "approval", "effort", "service-tier", "mode", "name", "ephemeral", "prompt", "prompt-file", "stdin"]),
  resume: new Set(["cwd", "model", "sandbox", "approval", "effort", "service-tier", "mode", "claim", "prompt", "prompt-file", "stdin"]),
  fork: new Set(["cwd", "model", "sandbox", "approval", "effort", "service-tier", "mode", "name", "ephemeral", "prompt", "prompt-file", "stdin"]),
  send: new Set(["cwd", "model", "approval", "effort", "service-tier", "mode", "prompt", "prompt-file", "stdin"]),
  steer: new Set(["turn-id", "fallback-send", "service-tier", "prompt", "prompt-file", "stdin"]),
  interrupt: new Set(["turn-id"]),
  respond: new Set(["decision", "scope", "reason", "permissions", "answer", "answers"]),
  wait: new Set(["after", "timeout", "stall-timeout", "events", "force", "no-ack"]),
  inbox: new Set(["limit", "no-ack"]),
  status: new Set([]),
  history: new Set(["limit"]),
  result: new Set(["turn-id", "offset", "limit"]),
  stop: new Set([]),
  archive: new Set(["op-id"]),
  unarchive: new Set(["op-id"]),
  rename: new Set(["name", "op-id"]),
  reconcile: new Set([]),
  "manage-panel": new Set([]),
};

function parseBoolValue(flag, raw) {
  if (raw === true || raw === "true" || raw === "1") return true;
  if (raw === false || raw === "false" || raw === "0") return false;
  throw new Error(`Invalid boolean value for --${flag}: "${raw}" (expected true or false)`);
}

function parseIntFlag(flag, raw, min = 0, max = Number.MAX_SAFE_INTEGER, details = null) {
  if (raw === undefined) return undefined;
  const fail = (msg) => (details ? Object.assign(new Error(msg), { details }) : new Error(msg));
  if (!/^-?\d+$/.test(String(raw))) {
    throw fail(`Invalid integer for --${flag}: "${raw}"`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw fail(`Out-of-range integer for --${flag}: ${raw} (expected ${min}..${max})`);
  }
  return n;
}

const RESULT_FLAG_ERROR_CODES = {
  "turn-id": "INVALID_TURN_ID",
  offset: "INVALID_OFFSET",
  limit: "INVALID_LIMIT",
};

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  let stopFlags = false;
  const isResultCmd = argv[0] === "result";
  const resultOptionErr = (key, msg) => {
    const code = isResultCmd ? RESULT_FLAG_ERROR_CODES[key] : null;
    if (!code) return new Error(msg);
    const threadId = positional[1];
    return Object.assign(new Error(msg), { details: { code, ...(threadId ? { threadId } : {}) } });
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!stopFlags && a === "--") {
      stopFlags = true;
      continue;
    }
    if (!stopFlags && a.startsWith("--")) {
      const key = a.slice(2);
      const eq = key.indexOf("=");
      if (eq !== -1) {
        const k = key.slice(0, eq);
        const v = key.slice(eq + 1);
        flags[k] = BOOL_FLAGS.has(k) ? parseBoolValue(k, v) : v;
      } else if (BOOL_FLAGS.has(key)) {
        flags[key] = true;
      } else {
        if (i + 1 >= argv.length) {
          throw resultOptionErr(key, `Option --${key} requires a value`);
        }
        const nextVal = argv[i + 1];
        if (nextVal.startsWith("--")) {
          throw resultOptionErr(
            key,
            `Option --${key} requires a value (got option "${nextVal}"; use --${key}=... for literal values starting with --)`
          );
        }
        flags[key] = argv[++i];
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function validateFlags(cmd, flags) {
  const allowed = ALLOWED_FLAGS[cmd];
  if (!allowed) throw new Error(`Unknown command: ${cmd}`);
  for (const k of Object.keys(flags)) {
    if (k === "help") continue;
    if (!allowed.has(k)) {
      throw new Error(`Unknown option --${k} for command "${cmd}"`);
    }
  }
}

async function readStdin() {
  const chunks = [];
  let total = 0;
  for await (const c of process.stdin) {
    const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
    total += buf.length;
    if (total > MAX_STDIN_BYTES) {
      throw new Error(`stdin exceeds ${MAX_STDIN_BYTES} bytes`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function resolvePrompt(flags) {
  const sources = [Boolean(flags["prompt-file"]), Boolean(flags.stdin || flags.prompt === "-"), typeof flags.prompt === "string" && flags.prompt !== "-"].filter(Boolean).length;
  if (sources > 1) {
    throw new Error("Specify only one of --prompt, --prompt-file, or --stdin");
  }
  if (flags["prompt-file"]) {
    const st = fs.statSync(flags["prompt-file"]);
    if (st.size > MAX_STDIN_BYTES) {
      throw new Error(`prompt file exceeds ${MAX_STDIN_BYTES} bytes`);
    }
    return fs.readFileSync(flags["prompt-file"], "utf8");
  }
  if (flags.stdin || flags.prompt === "-") {
    return await readStdin();
  }
  if (typeof flags.prompt === "string") {
    return flags.prompt;
  }
  return undefined;
}

function readState() {
  if (!fs.existsSync(STATE_FILE)) return null;
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    return null;
  }
}

function httpRequestJson(port, method, route, { headers = {}, body = undefined, timeoutMs = 1860_000 } = {}) {
  return new Promise((resolve, reject) => {
    const reqHeaders = { ...headers };
    let payloadBuf = null;
    if (body !== undefined) {
      payloadBuf = Buffer.from(JSON.stringify(body), "utf8");
      reqHeaders["Content-Type"] = "application/json; charset=utf-8";
      reqHeaders["Content-Length"] = payloadBuf.length;
    }
    let settled = false;
    let req;
    const finishOk = (val) => {
      if (settled) return;
      settled = true;
      if (deadline) clearTimeout(deadline);
      resolve(val);
    };
    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      if (deadline) clearTimeout(deadline);
      reject(err);
    };
    const deadline =
      timeoutMs > 0
        ? setTimeout(() => {
            const err = new Error(`HTTP request timeout (${timeoutMs}ms) on ${method} ${route}`);
            try {
              req?.destroy(err);
            } catch {}
            finishErr(err);
          }, timeoutMs)
        : null;

    req = http.request(
      { host: "127.0.0.1", port, method, path: route, headers: reqHeaders },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("aborted", () => finishErr(new Error(`HTTP response aborted on ${method} ${route}`)));
        res.on("error", finishErr);
        res.on("close", () => {
          if (!res.complete) finishErr(new Error(`HTTP response closed prematurely on ${method} ${route}`));
        });
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let data;
          let jsonValid = false;
          try {
            data = JSON.parse(text);
            jsonValid = Boolean(data && typeof data === "object" && !Array.isArray(data));
          } catch {
            data = { raw: text };
          }
          finishOk({ status: res.statusCode || 0, ok: res.statusCode >= 200 && res.statusCode < 300, jsonValid, data, text });
        });
      }
    );
    req.setTimeout(0);
    req.on("socket", (sock) => sock.setKeepAlive?.(true, 30_000));
    req.on("error", finishErr);
    if (payloadBuf) req.write(payloadBuf);
    req.end();
  });
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return Boolean(e && e.code === "EPERM");
  }
}

async function fetchHealth(state) {
  if (!state || !state.port) return null;
  if (state.pid !== undefined && !isPidAlive(state.pid)) return null;
  try {
    const res = await httpRequestJson(state.port, "GET", "/health", { timeoutMs: 1500 });
    if (res.ok && res.jsonValid) return res.data;
    return null;
  } catch {
    return null;
  }
}

async function fetchStrictHealthyDaemon(state) {
  if (!state || !state.port) {
    throw new Error("Bridge daemon state is missing port");
  }
  if (state.pid !== undefined && !isPidAlive(state.pid)) {
    throw new Error(`Bridge daemon process (pid=${state.pid}) is not running`);
  }
  const res = await httpRequestJson(state.port, "GET", "/health", { timeoutMs: 2500 });
  if (res.status !== 200 || !res.jsonValid || !res.data || res.data.ok !== true) {
    throw new Error(`Bridge daemon health check failed (status=${res.status}, ok=${res.data?.ok ?? "invalid"})`);
  }
  if (state.instanceId && (typeof res.data.instanceId !== "string" || res.data.instanceId !== state.instanceId)) {
    throw new Error(`Bridge daemon instance mismatch (expected ${state.instanceId}, got ${res.data.instanceId ?? "missing"})`);
  }
  return res.data;
}

async function checkHealth(state) {
  const h = await fetchHealth(state);
  return Boolean(h && h.ok);
}

let lastStdoutError = null;
process.stdout.on("error", (err) => {
  lastStdoutError = err;
});

function writeStdoutComplete(text) {
  return new Promise((resolve, reject) => {
    if (lastStdoutError || process.stdout.destroyed || !process.stdout.writable) {
      return reject(lastStdoutError || new Error("stdout is not writable"));
    }
    let settled = false;
    const onErr = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    process.stdout.once("error", onErr);
    process.stdout.write(text, "utf8", (err) => {
      if (settled) return;
      settled = true;
      if (err) {
        // Keep the module-level stdout error listener active so Node's post-callback 'error' event never crashes as unhandled
        reject(err);
      } else {
        process.stdout.off("error", onErr);
        resolve();
      }
    });
  });
}

async function sendBestEffortAck(state, batchId, conversationId) {
  if (!batchId) return;
  try {
    await httpRequestJson(state.port, "POST", "/inbox/ack", {
      headers: { Authorization: `Bearer ${state.token}` },
      body: { batchId, conversationId: conversationId || null },
      timeoutMs: 1000,
    });
  } catch {
    // Best-effort: preserve already-printed output; lease expiry guarantees retry
  }
}

async function ensureDaemon() {
  let state = readState();
  if (await checkHealth(state)) return state;

  // Do NOT pre-create STATE_DIR here: let bridge-daemon.mjs validate ancestor/reparse safety before mkdirSync!
  // Never delete daemon.json from CLI (avoids racing with another client's fresh daemon).
  // Capture early stderr/exit diagnostics so startup failures (e.g. ReparsePoint or ConstrainedLanguage) surface immediately.
  const child = spawn(process.execPath, [DAEMON_SCRIPT], {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    env: process.env,
  });

  let diagErr = "";
  let diagOut = "";
  let closed = false;
  let exitCode = null;
  let spawnErr = null;
  const appendCap = (cur, chunk) => (cur.length >= 4096 ? cur : (cur + chunk.toString("utf8")).slice(0, 4096));
  child.stderr?.on("data", (c) => {
    diagErr = appendCap(diagErr, c);
  });
  child.stdout?.on("data", (c) => {
    diagOut = appendCap(diagOut, c);
  });
  child.once("error", (err) => {
    spawnErr = err;
    closed = true;
  });
  // Wait for `close` (NOT `exit`) so stdout/stderr pipes are completely drained before inspecting diagnostics
  child.once("close", (code) => {
    closed = true;
    exitCode = code;
  });

  const detachChild = () => {
    try {
      child.stdout?.destroy();
      child.stderr?.destroy();
    } catch {}
    try {
      child.unref();
    } catch {}
  };

  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 150));
    state = readState();
    if (await checkHealth(state)) {
      detachChild();
      return state;
    }
    if (closed) {
      if (spawnErr) {
        throw new Error(`Failed to spawn Codex bridge daemon: ${spawnErr.message}`);
      }
      // If child exited 0 with {"alreadyRunning":true}, give the winning daemon a moment to publish daemon.json
      let alreadyRunning = false;
      try {
        const firstLine = diagOut.trim().split(/\r?\n/)[0] || "";
        alreadyRunning = Boolean(firstLine && JSON.parse(firstLine)?.alreadyRunning === true);
      } catch {}
      if (exitCode === 0 && alreadyRunning) {
        continue;
      }
      const detail = (diagErr || diagOut).trim();
      throw new Error(
        `Codex bridge daemon exited early (code=${exitCode})${detail ? `: ${detail}` : `. Check ${path.join(STATE_DIR, "daemon.log")}`}`
      );
    }
  }
  detachChild();
  const detail = (diagErr || diagOut).trim();
  throw new Error(
    `Codex bridge daemon failed to start within 12s${detail ? `: ${detail}` : `. Check ${path.join(STATE_DIR, "daemon.log")}`}`
  );
}

function apiError(res) {
  const details = {};
  for (const key of ["code", "threadId", "stage", "bound", "requested", "effective", "opId", "outcome", "descendants", "observedState", "stillBlocking"]) {
    if (res.data && Object.hasOwn(res.data, key)) details[key] = res.data[key];
  }
  return Object.assign(new Error(res.data?.error || res.text || `HTTP ${res.status}`), { details });
}

async function api(state, method, route, body = undefined, timeoutMs = 1860_000) {
  const res = await httpRequestJson(state.port, method, route, {
    headers: { Authorization: `Bearer ${state.token}` },
    body,
    timeoutMs,
  });
  if (!res.ok) {
    throw apiError(res);
  }
  return res.data;
}

async function apiStrict(state, method, route, body = undefined, timeoutMs = 1860_000) {
  const res = await httpRequestJson(state.port, method, route, {
    headers: { Authorization: `Bearer ${state.token}` },
    body,
    timeoutMs,
  });
  if (!res.ok) {
    throw apiError(res);
  }
  if (!res.jsonValid) {
    throw new Error(`Invalid JSON response from ${method} ${route}`);
  }
  return res.data;
}

function usage() {
  console.log(`Usage: node codex-ctl.mjs <command> [args] [options]

Commands:
  archive <threadId> [--op-id ID]          Archive an idle verified managed root
  unarchive <threadId> [--op-id ID]        Restore a verified archived root
  rename <threadId> --name NAME [--op-id ID]
  reconcile <opId>                         Reconcile an unproven operation
  manage-panel <threadId>                  Issue an owned management ticket
  health                                  Check bridge daemon health
  panel [threadId]                        Grant panel access in the current conversation
  models [--limit N]                      List available Codex models
  threads [--limit N] [--cwd DIR]         List recent Codex threads
  start [--cwd DIR] [--model M] [--service-tier ID] [--sandbox danger-full-access|workspace-write|read-only]
        [--approval never|on-request|untrusted] [--effort low|medium|high|xhigh]
        [--mode plan|default] [--name TITLE] [--ephemeral] [--prompt TEXT | --prompt-file FILE | --stdin]
  resume <threadId> [--cwd DIR] [--model M] [--service-tier ID] [--sandbox ...] [--approval ...] [--mode plan|default] [--claim] [--prompt ...]
  fork <threadId> [--cwd DIR] [--model M] [--service-tier ID] [--sandbox ...] [--approval ...] [--mode plan|default] [--name TITLE] [--ephemeral] [--prompt ...]
  send <threadId> [--model M] [--effort ...] [--service-tier ID] [--mode plan|default] (--prompt TEXT | --prompt-file FILE | --stdin)
  steer <threadId> [--turn-id ID] [--fallback-send [--service-tier ID]] (--prompt TEXT | --prompt-file FILE | --stdin)
  interrupt <threadId> [--turn-id ID]     Request interruption of active turn
  respond <reqId> --decision accept|acceptForSession|decline|cancel [--scope turn|session]
          [--reason TEXT] [--permissions JSON] | --answer TEXT | --answers JSON
  wait <threadId> [--after CURSOR] [--timeout SEC (0=unlimited, default 0)] [--stall-timeout SEC (0=disabled)] [--events critical|milestone|all] [--force] [--no-ack]
  inbox [threadId] [--limit N] [--no-ack] Read unread Codex notifications & live blocking requests for this conversation
  inbox ack <batchId>                     Explicitly acknowledge a leased inbox/wait batch
  status [threadId]                       Snapshot active thread(s) without blocking
  history <threadId> [--limit N]          Read compact recent turns from Codex thread
  result <threadId> [--turn-id ID] [--offset N] [--limit N]
                                          Read untruncated completed final answer offline from local thread log
  stop                                    Stop local bridge daemon

  --service-tier ID persists for subsequent turns (default selects standard speed).
  Supported by start, resume, fork, send, and steer with --fallback-send.`);
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const cmd = positional[0];
  if (!cmd || cmd === "help" || flags.help) {
    usage();
    return;
  }

  validateFlags(cmd, flags);
  const serviceTier = flags["service-tier"];
  if (serviceTier !== undefined) {
    if (!isValidServiceTierString(serviceTier, { allowEmpty: false })) throw new Error("Invalid --service-tier value.");
    if (cmd === "steer" && !flags["fallback-send"]) throw new Error("--service-tier requires --fallback-send with steer.");
  }

  // Pre-validate arguments BEFORE spawning daemon
  let prompt;
  let parsedAnswers;
  let parsedPermissions;
  let limit;
  let explicitTimeoutSec;
  let explicitStallSec;

  if (flags.mode !== undefined && flags.mode !== "plan" && flags.mode !== "default") {
    throw new Error(`Invalid --mode "${flags.mode}" (expected "plan" or "default")`);
  }
  if (cmd === "models" || cmd === "threads" || cmd === "history" || cmd === "inbox") {
    limit = parseIntFlag("limit", flags.limit, 1, 200);
  }
  if (cmd === "panel" && !OWNER_CONV_ID) {
    throw new Error("panel requires ANTIGRAVITY_CONVERSATION_ID");
  }
  if (cmd === "inbox" && positional[1] === "ack") {
    if (!positional[2]) throw new Error("inbox ack requires <batchId>");
  }
  if (cmd === "wait") {
    if (!positional[1]) throw new Error("wait requires <threadId>");
    if (flags.timeout !== undefined) {
      explicitTimeoutSec = parseIntFlag("timeout", flags.timeout, 0, 86400);
    }
    if (flags["stall-timeout"] !== undefined) {
      explicitStallSec = parseIntFlag("stall-timeout", flags["stall-timeout"], 0, 86400);
    }
    if (explicitTimeoutSec !== undefined && explicitTimeoutSec > 0 && explicitStallSec !== undefined && explicitStallSec > explicitTimeoutSec) {
      throw new Error(`--stall-timeout (${explicitStallSec}) cannot exceed --timeout (${explicitTimeoutSec})`);
    }
    if (flags.events && !["milestone", "critical", "all"].includes(flags.events)) {
      throw new Error(`Invalid --events value: "${flags.events}" (expected critical|milestone|all)`);
    }
  }
  if (cmd === "start" || cmd === "resume" || cmd === "fork" || cmd === "send" || cmd === "steer") {
    prompt = await resolvePrompt(flags);
    if (cmd === "resume" && flags.claim && prompt) {
      throw new Error("resume --claim cannot be combined with --prompt/--prompt-file/--stdin");
    }
    if ((cmd === "send" || cmd === "steer") && (!positional[1] || !prompt)) {
      throw new Error(`${cmd} requires <threadId> and --prompt/--prompt-file/--stdin`);
    }
    if ((cmd === "resume" || cmd === "fork") && !positional[1]) {
      throw new Error(`${cmd} requires <threadId>`);
    }
  }
  if (cmd === "interrupt" && !positional[1]) {
    throw new Error("interrupt requires <threadId>");
  }
  if (cmd === "history" && !positional[1]) {
    throw new Error("history requires <threadId>");
  }
  if (cmd === "result") {
    if (positional.length !== 2) {
      throw Object.assign(
        new Error(positional.length < 2 ? "result requires <threadId>" : `Unexpected extra arguments for result: ${positional.slice(2).join(" ")}`),
        { details: { code: "INVALID_THREAD_ID" } }
      );
    }
    const resultOffset =
      flags.offset !== undefined
        ? parseIntFlag("offset", flags.offset, 0, Number.MAX_SAFE_INTEGER, { code: "INVALID_OFFSET", threadId: positional[1] })
        : 0;
    const resultLimit =
      flags.limit !== undefined
        ? parseIntFlag("limit", flags.limit, 1, MAX_RESULT_LIMIT, { code: "INVALID_LIMIT", threadId: positional[1] })
        : DEFAULT_RESULT_LIMIT;
    const res = await readThreadResult({
      stateDir: STATE_DIR,
      threadId: positional[1],
      turnId: flags["turn-id"],
      offset: resultOffset,
      limit: resultLimit,
    });
    await writeStdoutComplete(JSON.stringify(res) + "\n");
    return;
  }
  if (cmd === "respond") {
    if (!positional[1]) throw new Error("respond requires <reqId>");
    const hasPermissionsFlag = Object.prototype.hasOwnProperty.call(flags, "permissions");
    if (!flags.decision && !hasPermissionsFlag && flags.answer === undefined && !flags.answers) {
      throw new Error("respond requires explicit --decision, --permissions, --answer, or --answers");
    }
    if (flags.answers) parsedAnswers = JSON.parse(flags.answers);
    if (hasPermissionsFlag) parsedPermissions = JSON.parse(flags.permissions);
  }

  if (cmd === "stop") {
    const state = readState();
    const health = await fetchHealth(state);
    if (!health) {
      console.log(JSON.stringify({ stopped: true, wasRunning: false }));
      return;
    }
    const r = await api(state, "POST", "/stop");
    console.log(JSON.stringify(r, null, 2));
    return;
  }

  if (cmd === "inbox") {
    // Prefer reading any live published daemon without spawning a fresh app-server
    const state = readState();
    const health = await fetchHealth(state);
    if (!health) {
      if (positional[1] === "ack") {
        throw new Error("Bridge daemon is not running");
      }
      await writeStdoutComplete(JSON.stringify({ daemonRunning: false, items: [], pendingRequests: [], overflows: [] }, null, 2) + "\n");
      return;
    }
    if (!health.capabilities?.inbox) {
      if (positional[1] === "ack") {
        throw new Error("Running bridge daemon does not support inbox/ack (upgrade by running `codex-ctl.mjs stop` after current tasks finish).");
      }
      await writeStdoutComplete(
        JSON.stringify(
          {
            daemonRunning: true,
            upgradeRequired: true,
            message: "Running bridge daemon predates inbox/hook support. Finish active tasks and run `codex-ctl.mjs stop` to restart with the upgraded daemon.",
            items: [],
            pendingRequests: [],
            overflows: [],
          },
          null,
          2
        ) + "\n"
      );
      return;
    }

    if (positional[1] === "ack") {
      const ackRes = await apiStrict(state, "POST", "/inbox/ack", {
        batchId: positional[2],
        conversationId: OWNER_CONV_ID,
      }, 5000);
      await writeStdoutComplete(JSON.stringify(ackRes, null, 2) + "\n");
      return;
    }

    const body = { conversationId: OWNER_CONV_ID };
    if (positional[1]) body.threadId = positional[1];
    if (limit) body.limit = limit;
    const data = await apiStrict(state, "POST", "/inbox", body, 10_000);
    // Compact JSON keeps CLI stdout strictly aligned with the daemon's 16 KiB UTF-8 payload budget
    await writeStdoutComplete(JSON.stringify(data) + "\n");
    if (!flags["no-ack"] && data.batchId) {
      await sendBestEffortAck(state, data.batchId, OWNER_CONV_ID);
    }
    return;
  }

  if (cmd === "panel" && flags["no-spawn"]) {
    const state = readState();
    const health = await fetchHealth(state);
    if (!health) {
      throw new Error("Bridge daemon is not running");
    }
    const result = await api(state, "POST", "/panel/grant", { threadId: positional[1], ownerConversationId: OWNER_CONV_ID });
    console.log(JSON.stringify(result));
    return;
  }

  let managementName;
  if (managementCommands.has(cmd)) {
    if (positional.length !== 2 || !threadIdPattern.test(positional[1]) || (flags["op-id"] !== undefined && !threadIdPattern.test(flags["op-id"]))) {
      throw new Error(`${cmd} requires a valid ${cmd === "reconcile" ? "operation" : "thread"} ID`);
    }
    if (cmd === "rename") managementName = validateAndNormalizeSessionName(flags.name);
    if (cmd === "manage-panel" && !OWNER_CONV_ID) throw new Error("manage-panel requires ANTIGRAVITY_CONVERSATION_ID");
  }
  const state = await ensureDaemon();
  if (managementCommands.has(cmd)) {
    if ((await fetchStrictHealthyDaemon(state)).capabilities?.sessionManagement !== true) {
      throw Object.assign(new Error("Running Bridge does not support session management"), { details: { code: "SESSION_MANAGEMENT_UNSUPPORTED" } });
    }
    const value = positional[1];
    const route = cmd === "reconcile" ? `/ops/${encodeURIComponent(value)}/reconcile` : cmd === "manage-panel" ? "/panel/manage-grant" : `/${cmd}`;
    const opId = flags["op-id"] ?? randomUUID();
    const body = cmd === "reconcile" ? {} : cmd === "manage-panel" ? { threadId: value, ownerConversationId: OWNER_CONV_ID } :
      { threadId: value, name: managementName, opId };
    try { console.log(JSON.stringify(await apiStrict(state, "POST", route, body, 30_000), null, 2)); }
    catch (error) {
      if (!error.details && cmd !== "manage-panel") error.details = { opId: cmd === "reconcile" ? value : opId, outcome: "unknown" };
      throw error;
    }
    return;
  }
  if (serviceTier !== undefined && (await fetchStrictHealthyDaemon(state)).capabilities?.serviceTier !== true) {
    throw new Error("Running bridge daemon does not support --service-tier. Finish active tasks and run `codex-ctl.mjs stop` to upgrade.");
  }

  if (cmd === "health") {
    const res = await httpRequestJson(state.port, "GET", "/health", { timeoutMs: 5000 });
    console.log(JSON.stringify(res.data, null, 2));
    return;
  }

  if (cmd === "panel") {
    const result = await api(state, "POST", "/panel/grant", { threadId: positional[1], ownerConversationId: OWNER_CONV_ID });
    console.log(JSON.stringify(result));
    return;
  }

  if (cmd === "models") {
    const q = limit ? `?limit=${limit}` : "";
    console.log(JSON.stringify(await api(state, "GET", `/models${q}`), null, 2));
    return;
  }

  if (cmd === "threads") {
    const qs = new URLSearchParams();
    if (limit) qs.set("limit", String(limit));
    if (flags.cwd) qs.set("cwd", String(flags.cwd));
    const suffix = qs.toString() ? `?${qs}` : "";
    console.log(JSON.stringify(await api(state, "GET", `/threads${suffix}`), null, 2));
    return;
  }

  if (cmd === "start") {
    const r = await api(state, "POST", "/start", {
      ownerConversationId: OWNER_CONV_ID,
      cwd: flags.cwd || process.cwd(),
      model: flags.model,
      sandbox: flags.sandbox || "workspace-write",
      approvalPolicy: flags.approval || "on-request",
      effort: flags.effort,
      serviceTier,
      mode: flags.mode,
      name: flags.name,
      ephemeral: Boolean(flags.ephemeral),
      prompt,
    });
    console.log(JSON.stringify(r, null, 2));
    return;
  }

  if (cmd === "resume") {
    if (flags.claim) {
      const health = await fetchHealth(state);
      if (!health?.capabilities?.inbox) {
        throw new Error("Running bridge daemon does not support `resume --claim`. Finish active tasks and run `codex-ctl.mjs stop` to upgrade.");
      }
      if (!OWNER_CONV_ID) {
        throw new Error("resume --claim requires ANTIGRAVITY_CONVERSATION_ID.");
      }
    }
    const r = await apiStrict(state, "POST", "/resume", {
      ownerConversationId: OWNER_CONV_ID,
      claimOwner: Boolean(flags.claim),
      threadId: positional[1],
      cwd: flags.cwd,
      model: flags.model,
      sandbox: flags.sandbox,
      approvalPolicy: flags.approval,
      effort: flags.effort,
      serviceTier,
      mode: flags.mode,
      prompt,
    });
    if (flags.claim && r.ownerConversationId !== OWNER_CONV_ID) {
      throw new Error(`resume --claim failed to bind ownership (effective ownerConversationId=${r.ownerConversationId ?? "null"})`);
    }
    console.log(JSON.stringify(r, null, 2));
    return;
  }

  if (cmd === "fork") {
    const r = await api(state, "POST", "/fork", {
      ownerConversationId: OWNER_CONV_ID,
      threadId: positional[1],
      cwd: flags.cwd,
      model: flags.model,
      sandbox: flags.sandbox,
      approvalPolicy: flags.approval,
      effort: flags.effort,
      serviceTier,
      mode: flags.mode,
      name: flags.name,
      ephemeral: flags.ephemeral !== undefined ? Boolean(flags.ephemeral) : undefined,
      prompt,
    });
    console.log(JSON.stringify(r, null, 2));
    return;
  }

  if (cmd === "send") {
    const r = await api(state, "POST", "/send", {
      ownerConversationId: OWNER_CONV_ID,
      threadId: positional[1],
      model: flags.model,
      effort: flags.effort,
      serviceTier,
      mode: flags.mode,
      cwd: flags.cwd,
      approvalPolicy: flags.approval,
      prompt,
    });
    console.log(JSON.stringify(r, null, 2));
    return;
  }

  if (cmd === "steer") {
    const r = await api(state, "POST", "/steer", {
      ownerConversationId: OWNER_CONV_ID,
      threadId: positional[1],
      expectedTurnId: flags["turn-id"],
      serviceTier,
      fallbackSend: Boolean(flags["fallback-send"]),
      prompt,
    });
    console.log(JSON.stringify(r, null, 2));
    return;
  }

  if (cmd === "interrupt") {
    const body = { threadId: positional[1] };
    if (flags["turn-id"] !== undefined) body.turnId = flags["turn-id"];
    const r = await api(state, "POST", "/interrupt", body);
    console.log(JSON.stringify(r, null, 2));
    return;
  }

  if (cmd === "respond") {
    const body = { reqId: positional[1] };
    if (flags.decision) body.decision = flags.decision;
    if (flags.scope) body.scope = flags.scope;
    if (flags.reason) body.reason = flags.reason;
    if (Object.prototype.hasOwnProperty.call(flags, "permissions")) body.permissions = parsedPermissions;
    if (flags.answer !== undefined) body.answer = flags.answer;
    if (parsedAnswers) body.answers = parsedAnswers;
    const r = await api(state, "POST", "/respond", body);
    console.log(JSON.stringify(r, null, 2));
    return;
  }

  if (cmd === "wait") {
    const health = await fetchStrictHealthyDaemon(state);
    const hasStallWatchdog = health.capabilities?.stallWatchdog === true;

    if (!hasStallWatchdog && explicitStallSec !== undefined) {
      throw new Error(
        "Running bridge daemon does not support --stall-timeout. Finish active tasks and run `codex-ctl.mjs stop` to upgrade."
      );
    }

    const effectiveTimeoutSec = hasStallWatchdog
      ? (explicitTimeoutSec ?? 0)
      : (explicitTimeoutSec ?? 600);

    const reqBody = {
      ownerConversationId: OWNER_CONV_ID,
      // Always declare batch support on new CLI so `--no-ack` still receives `ackBatchId` for manual `inbox ack`
      supportsAckBatch: true,
      threadId: positional[1],
      after: flags.after ?? 0,
      timeout: effectiveTimeoutSec,
      events: flags.events || "critical",
      forceWait: Boolean(flags.force),
    };

    if (hasStallWatchdog) {
      reqBody.stallTimeout =
        explicitStallSec !== undefined
          ? explicitStallSec
          : (effectiveTimeoutSec > 0 ? Math.min(600, effectiveTimeoutSec) : 0);
      reqBody.timeoutReceiptMode = flags["no-ack"] ? "manual" : "auto";
      if (effectiveTimeoutSec === 0 || effectiveTimeoutSec > 1800 || reqBody.stallTimeout > 1800) {
        reqBody.allowExtendedTimeout = true;
      }
    }

    const httpTimeoutMs = effectiveTimeoutSec > 0 ? (effectiveTimeoutSec + 15) * 1000 : 0;
    const r = await apiStrict(state, "POST", "/wait", reqBody, httpTimeoutMs);
    await writeStdoutComplete(JSON.stringify(r) + "\n");
    if (!flags["no-ack"] && r.ackBatchId) {
      await sendBestEffortAck(state, r.ackBatchId, OWNER_CONV_ID);
    }
    return;
  }

  if (cmd === "status") {
    const threadId = positional[1];
    const q = threadId ? `?threadId=${encodeURIComponent(threadId)}` : "";
    console.log(JSON.stringify(await api(state, "GET", `/status${q}`), null, 2));
    return;
  }

  if (cmd === "history") {
    const qs = new URLSearchParams({ threadId: positional[1] });
    if (limit) qs.set("limit", String(limit));
    console.log(JSON.stringify(await api(state, "GET", `/history?${qs}`), null, 2));
    return;
  }
}

main().catch((err) => {
  console.error(JSON.stringify({ error: err.message || String(err), ...err.details }));
  process.exit(1);
});
