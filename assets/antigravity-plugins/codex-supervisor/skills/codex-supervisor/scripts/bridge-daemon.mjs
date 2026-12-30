#!/usr/bin/env node
/**
 * Codex Supervisor Bridge Daemon
 * Holds a persistent `codex app-server --stdio` process and exposes a local
 * authenticated HTTP control API for zero-polling event-driven supervision.
 * Zero external dependencies (Node.js >= 20 built-ins only).
 */

import { extractUpstreamServiceTier, fallbackDisplayName, isValidServiceTierString, modelServiceTiers,
  normalizeServiceTierForModel, targetModelDef, validateSelection } from "../../../lib/service-tier.mjs";
import { createPanelAccess } from "./panel-access.mjs";
import { createPreferences, openDesktop } from "../../../lib/preferences.mjs";
import { createCodexStore, prepareCodexStoreLaunch } from "../../../lib/codex-store.mjs";
import { createSessionManagement, pendingLineageFile } from "../../../lib/session-management.mjs";
import { createThreadLocks } from "../../../lib/thread-lock.mjs";
import { createSessionController, sessionActions } from "./manage-sessions.mjs";
import { loadThreadOwners, threadIdPattern, threadOwnerFile } from "../../../lib/thread-ownership.mjs";
import {
  runWindowsAclScript,
  secureDirectory,
  validateAndCanonicalizePosixStatePath,
} from "../../../lib/fs-security.mjs";
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import readline from "node:readline";
import { spawn, spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import {
  DEFAULT_BG_MAX_RUN_SEC,
  DEFAULT_BG_STALL_SEC,
  MAX_ACTIVE_ITEMS,
  boundedDigest,
  boundedStringEdgeDigest,
  classifyNonRetryableErrorCode,
  computeBackgroundDeadline,
  computeForegroundDeadline,
  digestPatchChanges,
  digestPlanUpdate,
  formatActiveItemsSummary,
  normalizeActiveItemType,
  parseStrictInt,
  parseWaitRequestParams,
  parseWatchdogEnvSec,
} from "./watchdog-core.mjs";
import {
  cleanPathPrefix,
  formatSubagentLabels,
  parseSessionSource,
} from "./session-source.mjs";

const RAW_STATE_DIR = path.resolve(process.env.CODEX_BRIDGE_STATE_DIR || path.join(os.homedir(), ".gemini", "cache", "codex-supervisor"));

// Validate & canonicalize STATE_DIR BEFORE creating subdirectories or lock file
let STATE_DIR = RAW_STATE_DIR;
if (process.platform === "win32") {
  runWindowsAclScript("check_only", STATE_DIR);
} else {
  STATE_DIR = validateAndCanonicalizePosixStatePath(STATE_DIR);
}

const LOGS_DIR = path.join(STATE_DIR, "logs");
const HOOKS_DIR = path.join(STATE_DIR, "hooks");
const STATE_FILE = path.join(STATE_DIR, "daemon.json");
const HOOK_STATE_FILE = path.join(STATE_DIR, "hook-daemon.json");
const LOCK_FILE = path.join(STATE_DIR, "daemon.lock");
const RECLAIM_LOCK_FILE = path.join(STATE_DIR, "daemon.lock.reclaim");
const DAEMON_LOG = path.join(STATE_DIR, "daemon.log");
const IDLE_TIMEOUT_MS = Number(process.env.CODEX_BRIDGE_IDLE_MS ?? 60 * 60 * 1000);
const PROTOCOL_VERSION = 2;
const MAX_MEM_EVENTS = 500;
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const COALESCE_MS = 300;
const MAX_INLINE_TEXT = 2500;
const MAX_THREAD_NOTIFS = 50;
const MAX_GLOBAL_NOTIFS = 500;
const BATCH_LEASE_MS =
  process.env.CODEX_BRIDGE_LEASE_MS !== undefined && String(process.env.CODEX_BRIDGE_LEASE_MS).trim() !== ""
    ? parseStrictInt(String(process.env.CODEX_BRIDGE_LEASE_MS), 100, 3_600_000, "CODEX_BRIDGE_LEASE_MS")
    : 30_000;
const HOOK_NUDGE_COOLDOWN_MS = Number(process.env.CODEX_BRIDGE_NUDGE_COOLDOWN_MS ?? 15_000);
const FLAG_RETRY_MS = Number(process.env.CODEX_BRIDGE_FLAG_RETRY_MS ?? 5_000);
const IDLE_SWEEP_MS = Number(process.env.CODEX_BRIDGE_IDLE_SWEEP_MS ?? 60_000);
const INBOX_MAX_BYTES = 16 * 1024;
const INBOX_MAX_THREADS = 10;
const INBOX_MAX_ITEMS = 20;
const NOTIF_TTL_MS = Number(process.env.CODEX_BRIDGE_NOTIF_TTL_MS ?? 60 * 60 * 1000);
const BG_STALL_SEC = parseWatchdogEnvSec(process.env.CODEX_BRIDGE_BG_STALL_SEC, DEFAULT_BG_STALL_SEC, "CODEX_BRIDGE_BG_STALL_SEC");
const BG_MAX_RUN_SEC = parseWatchdogEnvSec(process.env.CODEX_BRIDGE_BG_MAX_RUN_SEC, DEFAULT_BG_MAX_RUN_SEC, "CODEX_BRIDGE_BG_MAX_RUN_SEC");
const FG_AUTO_RECEIPT_LEASE_MS =
  process.env.CODEX_BRIDGE_FG_AUTO_RECEIPT_MS !== undefined && String(process.env.CODEX_BRIDGE_FG_AUTO_RECEIPT_MS).trim() !== ""
    ? parseStrictInt(String(process.env.CODEX_BRIDGE_FG_AUTO_RECEIPT_MS), 100, 60_000, "CODEX_BRIDGE_FG_AUTO_RECEIPT_MS")
    : 5_000;
const FG_MANUAL_RECEIPT_LEASE_MS =
  process.env.CODEX_BRIDGE_FG_MANUAL_RECEIPT_MS !== undefined && String(process.env.CODEX_BRIDGE_FG_MANUAL_RECEIPT_MS).trim() !== ""
    ? parseStrictInt(String(process.env.CODEX_BRIDGE_FG_MANUAL_RECEIPT_MS), 100, 120_000, "CODEX_BRIDGE_FG_MANUAL_RECEIPT_MS")
    : Math.min(120_000, Math.max(100, BATCH_LEASE_MS));
const MAX_COMPLETED_ITEM_IDS = 500;
const MAX_SEEN_DEDUP = 500;
const MAX_PATCH_DIGESTS = 50;
const MAX_TURN_HISTORY = 100;
const NORMAL_STOP_REASONS = new Set(["NO_TOOL_CALL"]);
const INSTANCE_ID = `${process.pid}-${Date.now()}`;
const INSTANCE_HOOKS_DIR = path.join(HOOKS_DIR, INSTANCE_ID);

// Prevent detached daemon from crashing if parent CLI closes stdout/stderr pipes after readiness
process.stdout.on("error", () => {});
process.stderr.on("error", () => {});

fs.mkdirSync(LOGS_DIR, { recursive: true, mode: 0o700 });

const DAEMON_LOG_MAX_BYTES = Number(process.env.CODEX_BRIDGE_DAEMON_LOG_MAX_BYTES ?? 10 * 1024 * 1024);
const THREAD_LOG_MAX_BYTES = Number(process.env.CODEX_BRIDGE_THREAD_LOG_MAX_BYTES ?? 16 * 1024 * 1024);
const THREAD_LOG_RETENTION_MS = Number(process.env.CODEX_BRIDGE_LOG_RETENTION_MS ?? 7 * 24 * 60 * 60 * 1000);

const pendingLogBuffers = new Map();
const activeLogFlushes = new Set();
let lastStaleLogPruneMs = 0;

function rotateLogSyncIfNeeded(filePath, maxBytes) {
  try {
    const st = fs.statSync(filePath);
    if (st.size >= maxBytes) {
      fs.renameSync(filePath, `${filePath}.1`);
    }
  } catch {}
}

async function drainAsyncLogFile(filePath, maxBytes) {
  if (activeLogFlushes.has(filePath)) return;
  activeLogFlushes.add(filePath);
  try {
    while (pendingLogBuffers.has(filePath)) {
      const chunks = pendingLogBuffers.get(filePath);
      pendingLogBuffers.delete(filePath);
      if (!chunks || chunks.length === 0) continue;
      const payload = chunks.join("");
      try {
        const st = await fs.promises.stat(filePath).catch(() => null);
        if (st && st.size + Buffer.byteLength(payload, "utf8") > maxBytes && st.size > 0) {
          await fs.promises.rename(filePath, `${filePath}.1`).catch(() => {});
        }
        await fs.promises.appendFile(filePath, payload, { encoding: "utf8", mode: 0o600 });
      } catch {}
    }
  } finally {
    activeLogFlushes.delete(filePath);
  }
}

function enqueueAsyncLogAppend(filePath, line, maxBytes) {
  let buf = pendingLogBuffers.get(filePath);
  if (!buf) {
    buf = [];
    pendingLogBuffers.set(filePath, buf);
  }
  buf.push(line);
  void drainAsyncLogFile(filePath, maxBytes);
}

function flushPendingLogsSync() {
  for (const [filePath, chunks] of pendingLogBuffers.entries()) {
    pendingLogBuffers.delete(filePath);
    if (!chunks || chunks.length === 0) continue;
    const maxBytes = filePath === DAEMON_LOG ? DAEMON_LOG_MAX_BYTES : THREAD_LOG_MAX_BYTES;
    try {
      rotateLogSyncIfNeeded(filePath, maxBytes);
      fs.appendFileSync(filePath, chunks.join(""), { encoding: "utf8", mode: 0o600 });
    } catch {}
  }
}

function logDaemon(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  enqueueAsyncLogAppend(DAEMON_LOG, line, DAEMON_LOG_MAX_BYTES);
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

function isPidDefinitelyDead(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return Boolean(e && e.code === "ESRCH");
  }
}

function inspectLockStaleness() {
  try {
    const info = JSON.parse(fs.readFileSync(LOCK_FILE, "utf8"));
    if (isPidAlive(info.pid)) {
      return { stale: false, missing: false, info };
    }
    return { stale: isPidDefinitelyDead(info.pid), missing: false, info };
  } catch (err) {
    if (err && err.code === "ENOENT") return { stale: false, missing: true, info: null };
    // Corrupt or mid-write lock: treat as stale only if older than 5s
    try {
      const st = fs.statSync(LOCK_FILE);
      return { stale: Date.now() - st.mtimeMs >= 5000, missing: false, info: null };
    } catch (stErr) {
      if (stErr && stErr.code === "ENOENT") return { stale: false, missing: true, info: null };
      return { stale: false, missing: false, info: null };
    }
  }
}

const LOCK_PAD_BYTES = 256;
let lockFileIdentity = null;

function formatLockPayload(extra = null, minBytes = LOCK_PAD_BYTES) {
  const json = JSON.stringify({
    pid: process.pid,
    instanceId: INSTANCE_ID,
    startedAt: new Date().toISOString(),
    ...(extra || {}),
  });
  const target = Math.max(LOCK_PAD_BYTES, Number(minBytes) || 0);
  const jsonBytes = Buffer.byteLength(json, "utf8");
  const pad = Math.max(0, target - jsonBytes - 1);
  return Buffer.from(`${json}${" ".repeat(pad)}\n`, "utf8");
}

function recordOwnedLockIdentity() {
  try {
    const st = fs.statSync(LOCK_FILE, { bigint: true });
    if (st.ino > 0n) lockFileIdentity = { dev: st.dev, ino: st.ino };
  } catch {}
}

function verifyStartupLockStillOwned() {
  if (!ownsLock) return true;
  try {
    if (lockFileIdentity) {
      const st = fs.statSync(LOCK_FILE, { bigint: true });
      if (st.dev !== lockFileIdentity.dev || st.ino !== lockFileIdentity.ino) return false;
    }
    const info = JSON.parse(fs.readFileSync(LOCK_FILE, "utf8"));
    return info && info.instanceId === INSTANCE_ID && info.pid === process.pid;
  } catch {
    return false;
  }
}

function writeAllAtZeroSync(fd, buf) {
  let offset = 0;
  while (offset < buf.length) {
    const n = fs.writeSync(fd, buf, offset, buf.length - offset, offset);
    if (!Number.isInteger(n) || n <= 0) {
      throw new Error("Short write while updating startup lock file");
    }
    offset += n;
  }
}

function writeNewStartupLockExclusive(extra = null, { windowsMutexHeld = false } = {}) {
  const payload = formatLockPayload(extra);
  const tmpFile = path.join(STATE_DIR, `.daemon.lock.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`);
  let tmpCreated = false;
  try {
    const tfd = fs.openSync(tmpFile, "wx", 0o600);
    tmpCreated = true;
    try {
      writeAllAtZeroSync(tfd, payload);
      try { fs.fsyncSync(tfd); } catch {}
    } finally {
      try { fs.closeSync(tfd); } catch {}
    }
    try {
      fs.linkSync(tmpFile, LOCK_FILE);
      ownsLock = true;
      recordOwnedLockIdentity();
      return;
    } catch (linkErr) {
      if (linkErr && linkErr.code === "EEXIST") throw linkErr;
      // On Windows (where STATE_DIR already requires NTFS for DACL hardening), fail closed instead of
      // falling back to non-atomic rename (which overwrites) or two-step wx (which has a 0-byte window).
      if (windowsMutexHeld) throw linkErr;
      if (!linkErr || !["EXDEV", "EPERM", "ENOTSUP", "EINVAL", "EACCES"].includes(linkErr.code)) throw linkErr;
    }
  } finally {
    if (tmpCreated) {
      try { fs.unlinkSync(tmpFile); } catch {}
    }
  }
  const fd = fs.openSync(LOCK_FILE, "wx", 0o600);
  let closed = false;
  try {
    writeAllAtZeroSync(fd, payload);
    fs.closeSync(fd);
    closed = true;
  } catch (err) {
    if (!closed) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(LOCK_FILE); } catch {}
    throw err;
  }
  ownsLock = true;
  recordOwnedLockIdentity();
}

function reclaimWindowsPipeV2LockInPlace(expectedInfo, lockMeta) {
  // In-place padded single-write takeover under the OS-kernel exclusive named pipe:
  // - All v1.4.0+ daemons share the same kernel named pipe (FILE_FLAG_FIRST_PIPE_INSTANCE) and cannot race here.
  // - Padding to >= previous file size eliminates ftruncateSync and torn-tail JSON on mid-reclaim SIGKILL.
  // - Never creates a persistent reclaim marker file and never unlinks LOCK_FILE by path.
  // - Concurrent downgrade against pre-v1.4 (< 3293b6f) daemons without named-pipe support is unsupported
  //   (pre-v1.4 locks without win-pipe-v2 are refused/respected, and pre-publish + runtime lock checks yield if stolen).
  let fd = null;
  try {
    fd = fs.openSync(LOCK_FILE, "r+");
  } catch (err) {
    if (err && err.code === "ENOENT") return "missing";
    throw err;
  }
  try {
    const fdStat = fs.fstatSync(fd, { bigint: true });
    if (fdStat.size > 4096n) return "yield";
    let pathStat;
    try {
      pathStat = fs.statSync(LOCK_FILE, { bigint: true });
    } catch (err) {
      if (err && err.code === "ENOENT") return "missing";
      throw err;
    }
    if (fdStat.ino <= 0n || pathStat.ino <= 0n || fdStat.dev !== pathStat.dev || fdStat.ino !== pathStat.ino) {
      return "yield";
    }
    const rawBuf = Buffer.alloc(4096);
    const bytesRead = fs.readSync(fd, rawBuf, 0, rawBuf.length, 0);
    let current;
    try {
      current = JSON.parse(rawBuf.subarray(0, bytesRead).toString("utf8"));
    } catch {
      return "yield";
    }
    const sameDead =
      current &&
      current.lockProtocol === "win-pipe-v2" &&
      current.pipeKey === lockMeta.pipeKey &&
      current.pid === expectedInfo.pid &&
      current.instanceId === expectedInfo.instanceId &&
      isPidDefinitelyDead(current.pid);
    if (!sameDead) return "yield";

    // Single space-padded write >= previous size: never leaves trailing bytes from a longer prior JSON,
    // and loops until all bytes are written with no separate ftruncateSync call.
    const payload = formatLockPayload(lockMeta, Number(fdStat.size));
    writeAllAtZeroSync(fd, payload);
    try { fs.fsyncSync(fd); } catch {}

    let afterStat;
    try {
      afterStat = fs.statSync(LOCK_FILE, { bigint: true });
    } catch {
      return "yield";
    }
    if (afterStat.dev !== fdStat.dev || afterStat.ino !== fdStat.ino) {
      return "yield";
    }
    try {
      const verify = JSON.parse(fs.readFileSync(LOCK_FILE, "utf8"));
      if (verify.instanceId !== INSTANCE_ID || verify.pid !== process.pid || verify.pipeKey !== lockMeta.pipeKey) {
        return "yield";
      }
    } catch {
      return "yield";
    }
    ownsLock = true;
    lockFileIdentity = { dev: fdStat.dev, ino: fdStat.ino };
    return "acquired";
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

let ownsLock = false;
let winMutexServer = null;

function computeWindowsPhysicalPipeKey(dirPath) {
  // Deterministic single physical identity: fail loudly if realpath/stat fails (never silently diverge between two contenders)
  const canonical = fs.realpathSync.native(dirPath);
  const st = fs.statSync(canonical, { bigint: true });
  const identity = st.ino > 0n ? `id:${st.dev}:${st.ino}` : `path:${canonical.toLowerCase()}`;
  return crypto.createHash("sha256").update(identity).digest("hex").slice(0, 32);
}

function acquireWindowsKernelMutex() {
  const hash = computeWindowsPhysicalPipeKey(STATE_DIR);
  const pipePath = `\\\\.\\pipe\\codex-supervisor-lock-${hash}`;
  return new Promise((resolve, reject) => {
    const srv = net.createServer((sock) => {
      try { sock.destroy(); } catch {}
    });
    const onErr = (err) => {
      if (err && err.code === "EADDRINUSE") {
        resolve(false);
      } else {
        reject(err);
      }
    };
    srv.once("error", onErr);
    srv.listen({ path: pipePath, exclusive: true }, () => {
      srv.off("error", onErr);
      srv.on("error", () => {});
      // Mixed-version compatibility:
      // - All v1.4.0+ daemons share this OS-kernel exclusive named pipe and cannot race with one another.
      // - Live pre-v1.4 locks are respected (yield) and stale pre-v1.4 (untagged) locks are refused.
      // - Only stale win-pipe-v2 locks matching this pipeKey are reclaimed in-place (padded single write).
      const lockMeta = { lockProtocol: "win-pipe-v2", pipeKey: hash };
      const releaseAndYield = () => {
        try { srv.close(); } catch {}
        resolve(false);
      };
      try {
        try {
          writeNewStartupLockExclusive(lockMeta, { windowsMutexHeld: true });
        } catch (wErr) {
          if (!wErr || wErr.code !== "EEXIST") throw wErr;
          const legacyCheck = inspectLockStaleness();
          if (legacyCheck.missing) {
            // Disappeared concurrently; retry exclusive publish once without unlinking anything
            try {
              writeNewStartupLockExclusive(lockMeta, { windowsMutexHeld: true });
            } catch (wErr2) {
              if (wErr2 && wErr2.code === "EEXIST") return releaseAndYield();
              throw wErr2;
            }
          } else if (!legacyCheck.stale) {
            return releaseAndYield();
          } else if (
            legacyCheck.info &&
            legacyCheck.info.lockProtocol === "win-pipe-v2" &&
            legacyCheck.info.pipeKey === hash &&
            typeof legacyCheck.info.instanceId === "string" &&
            legacyCheck.info.instanceId.length > 0 &&
            isPidDefinitelyDead(legacyCheck.info.pid)
          ) {
            const outcome = reclaimWindowsPipeV2LockInPlace(legacyCheck.info, lockMeta);
            if (outcome === "missing") {
              try {
                writeNewStartupLockExclusive(lockMeta, { windowsMutexHeld: true });
              } catch (wErr3) {
                if (wErr3 && wErr3.code === "EEXIST") return releaseAndYield();
                throw wErr3;
              }
            } else if (outcome !== "acquired") {
              return releaseAndYield();
            }
          } else {
            throw new Error(
              `Stale lock file exists at ${LOCK_FILE}; refusing uncoordinated auto-removal for mixed-version safety. Remove it manually if no daemon is running.`
            );
          }
        }
      } catch (err) {
        try { srv.close(); } catch {}
        return reject(err);
      }

      srv.unref();
      winMutexServer = srv;
      resolve(true);
    });
  });
}

async function acquireStartupLock() {
  // On Windows, use an OS-kernel-enforced exclusive named pipe keyed by physical directory identity
  // (FILE_FLAG_FIRST_PIPE_INSTANCE): automatically released by the kernel on ANY process death.
  if (process.platform === "win32") {
    return await acquireWindowsKernelMutex();
  }

  // POSIX fallback: exclusive LOCK_FILE + non-racy RECLAIM_LOCK_FILE (never auto-unlinks another contender's reclaim lock)
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      writeNewStartupLockExclusive();
      return true;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      const check = inspectLockStaleness();
      if (check.missing) continue;
      if (!check.stale) return false; // Live daemon owns the lock

      let rfd = null;
      let reclaimAcquired = false;
      try {
        rfd = fs.openSync(RECLAIM_LOCK_FILE, "wx", 0o600);
        reclaimAcquired = true;
      } catch (rErr) {
        if (rErr.code !== "EEXIST") throw rErr;
        // Another contender holds RECLAIM_LOCK_FILE; wait briefly and re-check LOCK_FILE without touching RECLAIM_LOCK_FILE
        await new Promise((r) => setTimeout(r, 40));
        continue;
      }

      try {
        let rClosed = false;
        try {
          fs.writeFileSync(rfd, JSON.stringify({ pid: process.pid, instanceId: INSTANCE_ID }), "utf8");
          fs.closeSync(rfd);
          rClosed = true;
        } finally {
          if (!rClosed && rfd !== null) {
            try { fs.closeSync(rfd); } catch {}
          }
        }

        const recheck = inspectLockStaleness();
        if (!recheck.missing && !recheck.stale) {
          return false; // Another contender installed a live lock
        }
        if (!recheck.missing) {
          try {
            fs.unlinkSync(LOCK_FILE);
          } catch (uErr) {
            if (!uErr || uErr.code !== "ENOENT") throw uErr;
          }
        }
        try {
          writeNewStartupLockExclusive();
          return true;
        } catch (wErr) {
          if (wErr && wErr.code === "EEXIST") {
            return false; // Another contender won the race cleanly
          }
          throw wErr;
        }
      } finally {
        if (reclaimAcquired) {
          try { fs.unlinkSync(RECLAIM_LOCK_FILE); } catch {}
        }
      }
    }
  }
  if (fs.existsSync(RECLAIM_LOCK_FILE)) {
    throw new Error(
      `Stale startup reclaim lock exists at ${RECLAIM_LOCK_FILE}; refusing unsafe auto-steal. Remove it manually if no daemon is starting.`
    );
  }
  return false;
}

if (!(await acquireStartupLock())) {
  // Flush stdout cleanly before exiting so parent CLI always reads complete {"alreadyRunning":true}
  await new Promise((resolve) => {
    const fallback = setTimeout(resolve, 200);
    fallback.unref();
    process.stdout.write(JSON.stringify({ alreadyRunning: true }) + "\n", () => {
      clearTimeout(fallback);
      resolve();
    });
  });
  process.exit(0);
}

// Harden NTFS DACL ONLY after owning the startup lock, and BEFORE creating HOOKS_DIR or writing secrets
if (process.platform === "win32") runWindowsAclScript("harden", STATE_DIR);
else {
  secureDirectory(STATE_DIR);
  fs.chmodSync(LOGS_DIR, 0o700);
}
// New children inherit the already-checked private state directory's permissions.
for (const name of ["bindings", "session-settings", "thread-owners"]) {
  fs.mkdirSync(path.join(STATE_DIR, name), { recursive: true, mode: 0o700 });
}
let sessionManagement;
let managedCodexStore;
try {
  // STATE_DIR was secured after acquiring daemon.lock. Reuse its private ACL.
  sessionManagement = createSessionManagement(STATE_DIR, { secureDirectory: dir => dir, writeAtomic: writeJsonAtomic });
  sessionManagement.replayProjections();
} catch (error) {
  logDaemon(`Session management startup: ${error.message}`);
}
const preferences = createPreferences(STATE_DIR, secureDirectory, writeJsonAtomic, logDaemon, {
  management: sessionManagement, storeStatus: () => managedCodexStore?.verifiedStatus(), requireManagementForBinding: true,
});

function initInstanceHooksDir() {
  fs.mkdirSync(HOOKS_DIR, { recursive: true, mode: 0o700 });
  fs.mkdirSync(INSTANCE_HOOKS_DIR, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(HOOKS_DIR, 0o700);
      fs.chmodSync(INSTANCE_HOOKS_DIR, 0o700);
    } catch {}
  }
  // Conservatively prune stale subdirs (>24h old & confirmed dead via ESRCH) without touching live or EPERM instances
  try {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const entry of fs.readdirSync(HOOKS_DIR)) {
      if (entry === INSTANCE_ID) continue;
      const m = entry.match(/^(\d+)-\d+$/);
      if (!m) continue;
      const full = path.join(HOOKS_DIR, entry);
      try {
        const lst = fs.lstatSync(full);
        if (lst.isSymbolicLink() || !lst.isDirectory()) continue;
        if (lst.mtimeMs > cutoff) continue;
        const oldPid = Number(m[1]);
        if (isPidDefinitelyDead(oldPid)) {
          fs.rmSync(full, { recursive: true, force: true });
        }
      } catch {}
    }
  } catch {}
}

initInstanceHooksDir();

function findCodexBin() {
  if (process.env.CODEX_BIN && fs.existsSync(process.env.CODEX_BIN)) {
    return process.env.CODEX_BIN;
  }
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const binRoot = path.join(localAppData, "OpenAI", "Codex", "bin");
    if (fs.existsSync(binRoot)) {
      const candidates = [];
      for (const entry of fs.readdirSync(binRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const exe = path.join(binRoot, entry.name, "codex.exe");
        if (fs.existsSync(exe)) {
          try {
            const st = fs.statSync(exe);
            candidates.push({ exe, mtimeMs: st.mtimeMs });
          } catch {}
        }
      }
      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
      if (candidates.length > 0) return candidates[0].exe;
    }
    return "codex.exe";
  }
  if (process.platform === "darwin") {
    const macCandidates = [
      "/Applications/Codex.app/Contents/Resources/codex",
      path.join(os.homedir(), "Applications", "Codex.app", "Contents", "Resources", "codex"),
    ];
    for (const exe of macCandidates) {
      if (fs.existsSync(exe)) return exe;
    }
  }
  return "codex";
}

const TRUNCATED_MARKER = "\n...[truncated ";
const TRUNCATED_SUFFIX_RE = /\n\.\.\.\[truncated (\d+) chars; see thread log file for full text\]$/;
const TRUNCATED_SUFFIX_HEADROOM = 160;

function truncateText(text, max = MAX_INLINE_TEXT) {
  if (typeof text !== "string") return "";
  if (text.length <= max) return text;
  const omitted = text.length - max;
  return `${text.slice(0, max)}\n...[truncated ${omitted} chars; see thread log file for full text]`;
}

function isTruncatedValue(raw, max, upstreamTruncated) {
  if (upstreamTruncated === true) return true;
  if (typeof raw === "string" && raw.length > max) return true;
  if (upstreamTruncated === undefined && typeof raw === "string" && raw.includes(TRUNCATED_MARKER)) return true;
  return false;
}

function truncateInlineOnce(raw, max, upstreamTruncated) {
  const text = typeof raw === "string" ? raw : String(raw || "");
  if (
    (upstreamTruncated === true || (upstreamTruncated === undefined && text.includes(TRUNCATED_MARKER))) &&
    text.length <= max + TRUNCATED_SUFFIX_HEADROOM
  ) {
    return text;
  }
  return truncateText(text, max);
}

function extractInlineOriginLen(raw, upstreamTruncated) {
  const text = typeof raw === "string" ? raw : String(raw || "");
  if (upstreamTruncated === true || upstreamTruncated === undefined) {
    const m = text.match(TRUNCATED_SUFFIX_RE);
    if (m) {
      const omitted = Number(m[1]);
      if (Number.isSafeInteger(omitted) && omitted > 0) {
        return m.index + omitted;
      }
    }
  }
  return text.length;
}

function downgradeTruncatedText(text, max, origLen = null, wasTruncated = false) {
  if (typeof text !== "string" || text.length === 0) return "";
  const m = wasTruncated ? text.match(TRUNCATED_SUFFIX_RE) : null;
  const body = m ? text.slice(0, m.index) : text;
  const totalLen = typeof origLen === "number" && origLen >= body.length ? origLen : body.length;
  if (totalLen <= max) return body;
  const prefix = body.slice(0, max);
  const omitted = totalLen - prefix.length;
  return `${prefix}\n...[truncated ${omitted} chars; see thread log file for full text]`;
}

function normalizeSandboxPolicy(val) {
  if (!val) return null;
  const raw = typeof val === "string" ? val : val.type;
  if (!raw) return null;
  const map = {
    "read-only": "read-only",
    readOnly: "read-only",
    "workspace-write": "workspace-write",
    workspaceWrite: "workspace-write",
    "danger-full-access": "danger-full-access",
    dangerFullAccess: "danger-full-access",
    externalSandbox: "external-sandbox",
  };
  return map[raw] || String(raw);
}

function normalizeApprovalPolicy(val) {
  if (!val) return null;
  if (typeof val === "string") return val;
  return JSON.stringify(val);
}

function normalizeCwd(p) {
  if (!p) return null;
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

// ---------- State ----------
const codexBin = findCodexBin();
const authToken = crypto.randomBytes(24).toString("hex");
const hookToken = crypto.randomBytes(24).toString("hex");
let lastActivityMs = Date.now();
let shuttingDown = false;

let codexProc = null;
let codexReady = false;
let codexInitInfo = null;
let codexConnGen = 0;
let activeCodexConn = null;
let activeAdmissionOps = 0;
let rpcNextId = 1;
const pendingRpc = new Map();
const lateRpcTrackers = new Map();
let runtimeGeneration = 0;
let archiveGeneration = 0;
let activitySequence = 0;
const activityByThread = new Map();

let serverReqNextSeq = 1;
let nextOwnerGen = 1;
let nextRoutingGen = 1;
let nextNotifId = 1;
let nextBatchSeq = 1;
let globalBgTimerGen = 0;
let nextAlertSeq = 1;
let inboxRotateOffset = 0;
const pendingServerRequests = new Map(); // reqId (string `${INSTANCE_ID}:${seq}`) -> entry
const upstreamRequests = new Map(); // `${connGen}:${typeof rpcId}:${String(rpcId)}` -> active lifecycle entry
// Exact per-connection terminal rpcId dedup (zero silent eviction):
// contiguous non-negative integer ids compress into watermark; non-contiguous/string ids stay in Set up to hard cap -> fail connection cleanly
let finishedIntWatermark = -1;
const finishedIntAbove = new Set();
const finishedOtherReqKeys = new Set();
const threads = new Map(); // threadId -> ThreadState
const threadOwners = loadThreadOwners(STATE_DIR);
for (const record of threadOwners.values()) {
  record.ownerGen = nextOwnerGen++;
  record.restored = true;
}
const threadRoutingGen = new Map(); // threadId -> monotonic routing generation bumped on revocation
const threadIdentities = new Map(); // threadId -> lightweight identity preserved across eviction
const EXCLUSIONS_FILE = path.join(STATE_DIR, "excluded-threads.json");
const MAX_PERSISTED_EXCLUSIONS = 2000;
let catalogRevision = 0;

let sqliteMod = null;
try {
  sqliteMod = await import("node:sqlite");
} catch {}

function getCodexStateDbPath() {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  return process.env.CODEX_STATE_DB || path.join(codexHome, "state_5.sqlite");
}

function collectReferencedAncestors() {
  const referenced = new Set();
  const frontierSeeds = new Set();
  let scanIncomplete = false;
  try {
    if (fs.existsSync(LOGS_DIR)) {
      for (const entry of fs.readdirSync(LOGS_DIR, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
        try {
          const full = path.join(LOGS_DIR, entry.name);
          const st = fs.lstatSync(full);
          if (!st.isFile() || st.size === 0) continue;
          const fileTid = entry.name.slice(0, -6);
          if (threadIdPattern.test(fileTid)) frontierSeeds.add(fileTid);
          const text = fs.readFileSync(full, "utf8");
          if (!text.includes("parentThreadId") && !text.includes("rootParentThreadId")) continue;
          for (const line of text.split("\n")) {
            if (!line.includes("parentThreadId") && !line.includes("rootParentThreadId")) continue;
            try {
              const rec = JSON.parse(line);
              if (typeof rec?.parentThreadId === "string" && threadIdPattern.test(rec.parentThreadId)) {
                referenced.add(rec.parentThreadId);
                frontierSeeds.add(rec.parentThreadId);
              }
              if (typeof rec?.rootParentThreadId === "string" && threadIdPattern.test(rec.rootParentThreadId)) {
                referenced.add(rec.rootParentThreadId);
                frontierSeeds.add(rec.rootParentThreadId);
              }
            } catch {
              scanIncomplete = true;
            }
          }
        } catch (err) {
          if (err?.code !== "ENOENT") scanIncomplete = true;
        }
      }
    }
  } catch (err) {
    if (err?.code !== "ENOENT") scanIncomplete = true;
  }

  let dbFailed = false;
  const dbPath = getCodexStateDbPath();
  if (frontierSeeds.size > 0 && fs.existsSync(dbPath)) {
    if (!sqliteMod?.DatabaseSync) {
      dbFailed = true;
    } else {
      let db = null;
      try {
        db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true, timeout: 150 });
        const cols = new Set(db.prepare("PRAGMA table_info(threads)").all().map((r) => String(r.name || "").toLowerCase()));
        if (cols.has("id") && cols.has("source")) {
          const visited = new Set();
          let frontier = Array.from(frontierSeeds);
          const MAX_HOPS = 8;
          const BATCH = 100;
          for (let hop = 0; hop < MAX_HOPS && frontier.length > 0; hop += 1) {
            const nextFrontier = [];
            for (let i = 0; i < frontier.length; i += BATCH) {
              const chunk = frontier.slice(i, i + BATCH).filter((id) => !visited.has(id));
              if (chunk.length === 0) continue;
              for (const id of chunk) visited.add(id);
              const placeholders = chunk.map(() => "?").join(",");
              const rows = db.prepare(`SELECT id, source FROM threads WHERE id IN (${placeholders})`).all(...chunk);
              for (const row of rows) {
                const src = parseSessionSource(row.source);
                if (src.kind === "subagent_spawn" && src.parentThreadId && threadIdPattern.test(src.parentThreadId)) {
                  referenced.add(src.parentThreadId);
                  if (!visited.has(src.parentThreadId)) nextFrontier.push(src.parentThreadId);
                }
              }
            }
            frontier = nextFrontier;
          }
        }
      } catch {
        dbFailed = true;
      } finally {
        try {
          db?.close();
        } catch {}
      }
    }
  }
  return { referenced, incomplete: scanIncomplete || dbFailed };
}

function prunePersistedExclusions(map) {
  if (map.size <= MAX_PERSISTED_EXCLUSIONS) return;
  const { referenced, incomplete } = collectReferencedAncestors();
  if (incomplete) return;
  let nonProtectedCount = 0;
  for (const tid of map.keys()) {
    if (!referenced.has(tid)) nonProtectedCount += 1;
  }
  if (nonProtectedCount <= MAX_PERSISTED_EXCLUSIONS) return;
  for (const tid of Array.from(map.keys())) {
    if (nonProtectedCount <= MAX_PERSISTED_EXCLUSIONS) break;
    if (referenced.has(tid)) continue;
    map.delete(tid);
    nonProtectedCount -= 1;
  }
}

function loadPersistedExclusions() {
  const map = new Map();
  try {
    const entry = fs.lstatSync(EXCLUSIONS_FILE, { throwIfNoEntry: false });
    if (!entry || !entry.isFile()) return map;
    const raw = JSON.parse(fs.readFileSync(EXCLUSIONS_FILE, "utf8").replace(/^\uFEFF/, ""));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return map;
    for (const [tid, rec] of Object.entries(raw)) {
      if (!threadIdPattern.test(tid)) continue;
      if (rec?.kind !== "ignored" && rec?.kind !== "unattached_subagent") continue;
      map.set(tid, { kind: rec.kind, ts: typeof rec.ts === "string" ? rec.ts : new Date().toISOString() });
    }
    prunePersistedExclusions(map);
  } catch {}
  return map;
}

const persistedExclusions = loadPersistedExclusions(); // panel-only exclusion persistence; NEVER pre-populated into threadIdentities

function savePersistedExclusions() {
  try {
    const obj = {};
    for (const [tid, rec] of persistedExclusions.entries()) obj[tid] = rec;
    writeJsonAtomic(EXCLUSIONS_FILE, obj);
  } catch (err) {
    logDaemon(`保存排除会话表失败：${err.message}`);
  }
}

function recordPersistedExclusion(threadId, kind, { writeRevokeLog = true } = {}) {
  if (!threadIdPattern.test(String(threadId || ""))) return;
  if (kind !== "ignored" && kind !== "unattached_subagent") return;
  const prev = persistedExclusions.get(threadId);
  if (prev?.kind !== kind) {
    persistedExclusions.set(threadId, { kind, ts: new Date().toISOString() });
    prunePersistedExclusions(persistedExclusions);
    catalogRevision += 1;
    savePersistedExclusions();
  }
  if (writeRevokeLog) {
    appendRevocationLogIfExists(threadId, {
      classification: kind,
      isSubagent: kind === "unattached_subagent",
      sourceVerified: true,
    }, { onlyExistingFile: true });
  }
}

function clearPersistedExclusion(threadId) {
  if (!persistedExclusions.delete(threadId)) return;
  catalogRevision += 1;
  savePersistedExclusions();
}

function markIgnoredIdentity(threadId, sourceKind, opts = {}) {
  threadIdentities.set(threadId, { kind: "ignored", sourceKind });
  catalogRevision += 1;
  recordPersistedExclusion(threadId, "ignored", opts);
}
// Older logs did not record ownership. Keep their IDs distinct from threads seen for the first time.
const unverifiedHistory = new Set(fs.readdirSync(LOGS_DIR, { withFileTypes: true })
  .filter(entry => entry.isFile() && entry.name.endsWith(".jsonl"))
  .map(entry => entry.name.slice(0, -6)));
const hasHistory = id => {
  const log = fs.lstatSync(path.join(LOGS_DIR, id + ".jsonl"), { throwIfNoEntry: false });
  return log?.isFile() && log.size > 0;
};
const panelAccess = createPanelAccess(threadOwners, threadIdentities, Date.now, hasHistory);
const evictedThreadMeta = new Map(); // threadId -> { nextSeq, evictedBefore, startedTurnIds, completedTurnIds, supersededTurnIds, lastTurnId, status, updatedAt, updatedAtIso, cwd, model, effort, name }
const coldEvictedThreads = new Map(); // threadId -> { minNextSeq, startedTurnIds, completedTurnIds, supersededTurnIds }
const admissionDroppedLifecycle = new Map(); // threadId -> tsMs (preserved across whole-bucket eviction/TTL)
const pendingThreadBuffers = new Map(); // uncommitted threadId -> { items, bytes, createdAt, droppedTurnLifecycle, timer, sourceHint, threadSnapshot }
let pendingBufferTotalBytes = 0;
const subagentSpawnHints = new Map(); // childThreadId -> { parentThreadId, prompt, model, effort, agentPath, agentNickname, agentRole, parentTurnId, itemId }
const seenSubagentPrompts = new Set(); // bounded `${parentTurnId}:${itemId}:${childId}`
const threadLocks = createThreadLocks();
const activeBatches = new Map(); // batchId -> { batchId, instanceId, conversationId, expiresAt, entries }
const convFlagCache = new Map(); // conversationId -> { unread: boolean, active: boolean }
const flagDirty = new Set(); // Set<conversationId> whose disk flag sync failed
const convNudgeState = new Map(); // conversationId -> { signature: string, lastNudgeAt: number }
let flagRetryLogLastMs = 0;

const PENDING_BUF_TTL_MS = Math.max(1000, Number(process.env.CODEX_BRIDGE_PENDING_BUF_TTL_MS || 35_000));
const PENDING_BUF_MAX_THREADS = Math.max(2, Number(process.env.CODEX_BRIDGE_PENDING_BUF_MAX_THREADS || 256));
const PENDING_BUF_MAX_ITEMS_PER_THREAD = 128;
const PENDING_BUF_MAX_BYTES_PER_THREAD = Math.max(512, Number(process.env.CODEX_BRIDGE_PENDING_BUF_MAX_BYTES_PER_THREAD || 256 * 1024));
const PENDING_BUF_MAX_TOTAL_BYTES = Math.max(1024, Number(process.env.CODEX_BRIDGE_PENDING_BUF_MAX_TOTAL_BYTES || 2 * 1024 * 1024));
const EARLY_REQ_TIMEOUT_MS = Math.max(200, Number(process.env.CODEX_BRIDGE_EARLY_REQ_TIMEOUT_MS || 12_000));
const CANCEL_WRITE_TIMEOUT_MS = Math.max(200, Number(process.env.CODEX_BRIDGE_CANCEL_WRITE_TIMEOUT_MS || 5_000));
const MAX_SUBAGENT_DEPTH = 8;
const MAX_EVICTED_META = Math.max(1, Number(process.env.CODEX_BRIDGE_MAX_EVICTED_META || 1000));
const MAX_FINISHED_UPSTREAM_SPARSE = 50_000;
const MAX_SUBAGENT_HINTS = 500;
const MAX_SEEN_SUBAGENT_PROMPTS = 1000;

function makeUpstreamReqKey(connGen, rpcId) {
  return `${connGen}:${typeof rpcId}:${String(rpcId)}`;
}

function resetFinishedUpstreamDedup() {
  finishedIntWatermark = -1;
  finishedIntAbove.clear();
  finishedOtherReqKeys.clear();
}

function isUpstreamReqFinished(connGen, rpcId) {
  if (connGen !== codexConnGen) return true;
  if (typeof rpcId === "number" && Number.isSafeInteger(rpcId) && rpcId >= 0) {
    if (rpcId <= finishedIntWatermark) return true;
    return finishedIntAbove.has(rpcId);
  }
  return finishedOtherReqKeys.has(makeUpstreamReqKey(connGen, rpcId));
}

function recordUpstreamReqFinished(connGen, rpcId) {
  if (connGen !== codexConnGen) return;
  if (typeof rpcId === "number" && Number.isSafeInteger(rpcId) && rpcId >= 0) {
    if (rpcId <= finishedIntWatermark) return;
    if (rpcId === finishedIntWatermark + 1) {
      finishedIntWatermark = rpcId;
      while (finishedIntAbove.has(finishedIntWatermark + 1)) {
        finishedIntWatermark += 1;
        finishedIntAbove.delete(finishedIntWatermark);
      }
    } else {
      finishedIntAbove.add(rpcId);
    }
  } else {
    finishedOtherReqKeys.add(makeUpstreamReqKey(connGen, rpcId));
  }
  if (finishedIntAbove.size + finishedOtherReqKeys.size > MAX_FINISHED_UPSTREAM_SPARSE) {
    if (codexReady && !shuttingDown) {
      handleAppServerWriteFailure("Upstream request dedup table capacity exceeded", connGen);
    }
  }
}

function finalizeUpstreamRequest(uEntry, finalState = "finished") {
  if (!uEntry) return;
  if (uEntry.timer) {
    clearTimeout(uEntry.timer);
    uEntry.timer = null;
  }
  uEntry.replyClaimed = true;
  uEntry.state = finalState;
  uEntry.params = null;
  uEntry.pendingEntry = null;
  if (upstreamRequests.get(uEntry.reqKey) === uEntry) {
    upstreamRequests.delete(uEntry.reqKey);
  }
  recordUpstreamReqFinished(uEntry.connGen, uEntry.rpcId);
}

function parseOptionalConversationId(val) {
  if (val === undefined || val === null || val === "") return null;
  if (typeof val !== "string") {
    const err = new Error("Invalid conversationId: must be a string");
    err.statusCode = 400;
    throw err;
  }
  const trimmed = val.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > 256) {
    const err = new Error("Invalid conversationId: exceeds 256 characters");
    err.statusCode = 400;
    throw err;
  }
  return trimmed;
}

function normalizeConversationId(val) {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  return trimmed.length > 0 && trimmed.length <= 256 ? trimmed : null;
}

function convFlagKey(conversationId) {
  return crypto.createHash("sha256").update(String(conversationId)).digest("hex").slice(0, 32);
}

function setThreadOwnerRecord(threadId, ownerConversationId, ownerGen) {
  if (!threadId || threadId === "unknown") return;
  if (threadIdPattern.test(threadId)) {
    writeJsonAtomic(threadOwnerFile(STATE_DIR, threadId), { ownerConversationId });
  }
  threadOwners.set(threadId, { ownerConversationId: ownerConversationId || null, ownerGen });
}

function removeThreadOwnerRecord(threadId) {
  if (!threadOwners.has(threadId)) return;
  if (threadIdPattern.test(threadId)) writeJsonAtomic(threadOwnerFile(STATE_DIR, threadId), null);
  threadOwners.delete(threadId);
}

function createWatchdogState(turnId = null, ownerGen = 0) {
  return {
    turnId,
    ownerGen,
    bgTimer: null,
    bgTimerGen: ++globalBgTimerGen,
    activeBgNotifId: null,
    pendingFgDelivery: null,
    lastBgEnqueueMonoMs: 0,
    lastDeliveredAlertMonoMs: 0,
  };
}

function cancelWatchdogTimers(st, receiptOutcome = "cancelled", { reschedule = true } = {}) {
  const wd = st?.watchdog;
  if (!wd) return;
  if (wd.bgTimer) {
    clearTimeout(wd.bgTimer);
    wd.bgTimer = null;
  }
  wd.bgTimerGen = ++globalBgTimerGen;
  if (wd.pendingFgDelivery) {
    const bid = wd.pendingFgDelivery.batchId;
    settleFgTimeoutReceipt(bid, receiptOutcome, performance.now(), { reschedule });
  }
}

function resetWatchdogState(st, receiptOutcome = "cancelled", { reschedule = true } = {}) {
  cancelWatchdogTimers(st, receiptOutcome, { reschedule });
  st.watchdog = createWatchdogState(st.activeTurnId, st.ownerGen);
}

function bindNewThreadOwner(st, rawConvId) {
  const convId = normalizeConversationId(rawConvId);
  const prevOwner = st.ownerConversationId;
  const ownerGen = nextOwnerGen++;
  setThreadOwnerRecord(st.threadId, convId, ownerGen);
  persistManagementOwner(st.threadId, convId);
  st.ownerConversationId = convId;
  st.ownerGen = ownerGen;
  resetWatchdogState(st, "cancelled");
  if (prevOwner && prevOwner !== st.ownerConversationId) refreshConversationFlags(prevOwner);
  if (st.ownerConversationId) refreshConversationFlags(st.ownerConversationId);
}

function hasActiveBatchForThread(threadId, now = Date.now(), nowMono = performance.now()) {
  for (const b of activeBatches.values()) {
    if (b.kind === "fg_timeout_receipt") {
      if (b.threadId === threadId && nowMono < b.expiresAtMonoMs) return true;
      continue;
    }
    if (now >= b.expiresAt) continue;
    if (b.entries.some((e) => e.threadId === threadId)) return true;
  }
  return false;
}

function hasUnexpiredNotificationOrOverflow(st, now = Date.now()) {
  if (st.hookNotifications.some((n) => n.ownerGen === st.ownerGen && !n.retired && now - n.createdAtMs < NOTIF_TTL_MS)) {
    return true;
  }
  if (st.overflowTotal > st.overflowAckedThrough && (st.overflowUpdatedAtMs === 0 || now - st.overflowUpdatedAtMs < NOTIF_TTL_MS)) {
    return true;
  }
  return false;
}

function syncFlagFile(filePath, wantExist) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (wantExist) {
        fs.writeFileSync(filePath, "", { mode: 0o600 });
      } else {
        try {
          fs.unlinkSync(filePath);
        } catch (err) {
          if (err && err.code !== "ENOENT") throw err;
        }
      }
      return true;
    } catch (err) {
      if (attempt < 2 && err && (err.code === "EPERM" || err.code === "EBUSY")) {
        continue;
      }
      const now = Date.now();
      if (now - flagRetryLogLastMs > 30_000) {
        flagRetryLogLastMs = now;
        logDaemon(`Flag sync failed (${wantExist ? "create" : "unlink"} ${filePath}): ${err.message}`);
      }
      return false;
    }
  }
  return false;
}

function isWaiterConnected(w) {
  return Boolean(w && w.res && !w.res.destroyed && !w.res.writableEnded);
}

function isEligibleWaiterBase(st, w) {
  return Boolean(
    isWaiterConnected(w) &&
      st.ownerConversationId !== null &&
      w.ownerConversationId === st.ownerConversationId &&
      w.ownerGen === st.ownerGen
  );
}

function hasEligibleWaiterForEvent(st, seq, level = "critical") {
  for (const w of st.waiters) {
    if (isEligibleWaiterBase(st, w) && seq > w.afterSeq && levelMatches(level, w.eventsFilter)) {
      return true;
    }
  }
  return false;
}

function hasEligibleWaiterForPending(st, reqEntry = null) {
  const reqSeq = reqEntry?.eventSeq || 0;
  for (const w of st.waiters) {
    if (!isEligibleWaiterBase(st, w)) continue;
    // Ahead-of-head waiter (afterSeq >= eventSeq) will NOT receive this request in pushEvent and MUST NOT suppress Hook
    if (reqSeq > 0) {
      if (reqSeq > w.afterSeq) return true;
    } else if (w.afterSeq <= st.nextSeq - 1) {
      return true;
    }
  }
  return false;
}

function isOwnerWatchdogWaiter(st, w) {
  const headSeq = st.nextSeq - 1;
  return Boolean(
    isEligibleWaiterBase(st, w) &&
      w.afterSeq <= headSeq &&
      levelMatches("critical", w.eventsFilter)
  );
}

function hasEligibleWaiterForFuture(st) {
  for (const w of st.waiters) {
    if (isOwnerWatchdogWaiter(st, w)) {
      return true;
    }
  }
  return false;
}

function hasOwnerWatchdogCoverage(st) {
  if (hasEligibleWaiterForFuture(st)) return true;
  const wd = st.watchdog;
  if (
    wd &&
    wd.turnId === st.activeTurnId &&
    wd.ownerGen === st.ownerGen &&
    wd.pendingFgDelivery &&
    !wd.pendingFgDelivery.settled
  ) {
    return true;
  }
  return false;
}

function computeConversationFlagState(conversationId) {
  let wantUnread = false;
  let wantActive = false;
  for (const st of threads.values()) {
    if (st.ownerConversationId !== conversationId) continue;
    const hasNotif = st.hookNotifications.some((n) => n.ownerGen === st.ownerGen && !n.retired);
    const hasOverflow = st.overflowTotal > st.overflowAckedThrough;
    let hasPending = false;
    for (const r of pendingServerRequests.values()) {
      if (r.threadId === st.threadId && r.ownerGen === st.ownerGen && !r.retired) {
        if (!st.activeTurnId || !r.turnId || r.turnId === st.activeTurnId) {
          hasPending = true;
          break;
        }
      }
    }
    if (hasNotif || hasOverflow || hasPending) {
      wantUnread = true;
    }
    if (hasPending || (st.status === "running" && !hasEligibleWaiterForFuture(st))) {
      wantActive = true;
    }
    if (wantUnread && wantActive) break;
  }
  return { unread: wantUnread, active: wantActive };
}

function refreshConversationFlags(conversationId, force = false) {
  if (!conversationId || shuttingDown) return;
  const desired = computeConversationFlagState(conversationId);
  const prev = convFlagCache.get(conversationId);
  if (!force && !flagDirty.has(conversationId) && prev && prev.unread === desired.unread && prev.active === desired.active) {
    return;
  }
  const key = convFlagKey(conversationId);
  const unreadPath = path.join(INSTANCE_HOOKS_DIR, `unread-${key}.flag`);
  const activePath = path.join(INSTANCE_HOOKS_DIR, `active-${key}.flag`);
  const ok1 = syncFlagFile(unreadPath, desired.unread);
  const ok2 = syncFlagFile(activePath, desired.active);
  if (ok1 && ok2) {
    if (!desired.unread && !desired.active) {
      convFlagCache.delete(conversationId);
    } else {
      convFlagCache.set(conversationId, desired);
    }
    flagDirty.delete(conversationId);
  } else {
    flagDirty.add(conversationId);
  }
}

function recordOverflow(st, count = 1, now = Date.now()) {
  st.overflowTotal += count;
  st.overflowUpdatedAtMs = now;
}

function normalizeNotificationKind(kind, data) {
  if (kind === "turn_completed" && data?.status === "interrupted") return "turn_interrupted";
  return kind;
}

const HOOK_NOTIFICATION_KINDS = new Set(["supervisor_message", "turn_completed", "turn_error", "daemon_error"]);

function isLowPriorityEvictableKind(kind) {
  return kind === "supervisor_message" || kind === "turn_watchdog";
}

function buildCompactNotifData(normKind, data) {
  const out = {};
  if (normKind === "supervisor_message") {
    const rawMsg = String(data?.message || "");
    out.message = truncateInlineOnce(rawMsg, MAX_INLINE_TEXT, data?.truncated);
    if (isTruncatedValue(rawMsg, MAX_INLINE_TEXT, data?.truncated)) out.truncated = true;
  } else if (normKind === "turn_completed" || normKind === "turn_interrupted") {
    if (data?.status) out.status = data.status;
    if (data?.lastMessage) {
      const rawMsg = String(data.lastMessage);
      out.message = truncateInlineOnce(rawMsg, MAX_INLINE_TEXT, data?.truncated);
      if (isTruncatedValue(rawMsg, MAX_INLINE_TEXT, data?.truncated)) out.truncated = true;
    }
    if (Array.isArray(data?.turnFiles) && data.turnFiles.length > 0) out.files = data.turnFiles.slice(0, 20);
    if (data?.turnCommandsCount) out.turnCommandsCount = data.turnCommandsCount;
  } else if (normKind === "turn_error" || normKind === "daemon_error") {
    const errVal = data?.error?.message || data?.error || data?.message || "Unknown error";
    const rawErr = String(typeof errVal === "string" ? errVal : JSON.stringify(errVal));
    out.error = truncateText(rawErr, 1200);
    let truncated = rawErr.length > 1200;
    if (data?.lastMessage) {
      const rawMsg = String(data.lastMessage);
      out.message = truncateInlineOnce(rawMsg, MAX_INLINE_TEXT, data?.truncated);
      if (isTruncatedValue(rawMsg, MAX_INLINE_TEXT, data?.truncated)) truncated = true;
    }
    if (truncated) out.truncated = true;
  } else if (normKind === "turn_watchdog") {
    out.timeoutReason = data?.timeoutReason === "max_wait" ? "max_wait" : "stall";
    out.observedAt = data?.observedAt || new Date().toISOString();
    out.status = data?.status || "running";
    out.silentSec = data?.silentSec ?? null;
    if (data?.lastActivityTurnId !== undefined) out.lastActivityTurnId = data.lastActivityTurnId;
    if (data?.lastActivityKind !== undefined) out.lastActivityKind = data.lastActivityKind;
    if (data?.lastActivityAt !== undefined) out.lastActivityAt = data.lastActivityAt;
    if (Array.isArray(data?.activeItems) && data.activeItems.length > 0) {
      out.activeItems = data.activeItems;
    }
    if (typeof data?.activeItemsTotal === "number" && data.activeItemsTotal > 0) {
      out.activeItemsTotal = data.activeItemsTotal;
    }
    if (data?.activeItemsTruncated) out.activeItemsTruncated = true;
    if (data?.activeItemsApproximate) out.activeItemsApproximate = true;
    if (data?.lastNonRetryableError) out.lastNonRetryableError = data.lastNonRetryableError;
  }
  return out;
}

/**
 * Unified removal hook called whenever ANY item is removed from st.hookNotifications
 * (eviction, TTL expiry, ACK, or turn-end retirement).
 * Returns true if the thread's watchdog slot was freed and requires FG+BG rescheduling after commit.
 */
function onHookNotifRemoved(st, removedItem, { reason, nowMono = performance.now() }) {
  if (!removedItem || removedItem.kind !== "turn_watchdog") return false;
  const wd = st?.watchdog;
  let slotFreed = false;
  if (wd && wd.activeBgNotifId === removedItem.notifId) {
    wd.activeBgNotifId = null;
    slotFreed = true;
  }
  if (
    reason === "ack" &&
    wd &&
    removedItem.ownerGen === st.ownerGen &&
    removedItem.turnId &&
    removedItem.turnId === st.activeTurnId &&
    wd.turnId === st.activeTurnId &&
    wd.ownerGen === st.ownerGen
  ) {
    wd.lastDeliveredAlertMonoMs = Math.max(wd.lastDeliveredAlertMonoMs || 0, nowMono);
    st.lastDeliveredContactMonoMs = Math.max(st.lastDeliveredContactMonoMs || 0, nowMono);
    return true;
  }
  return slotFreed;
}

function evictOneFromThreadNotifs(st, now, nowMono = performance.now(), freedThreads = null) {
  if (st.hookNotifications.length === 0) return false;
  const isUnleased = (n) => !n.leaseBatchId || now >= n.leaseUntil;
  // Prefer evicting unleased low-priority (supervisor_message / turn_watchdog) -> unleased non-terminal -> leased low-priority -> oldest
  let idx = st.hookNotifications.findIndex((n) => isLowPriorityEvictableKind(n.kind) && isUnleased(n));
  if (idx === -1) idx = st.hookNotifications.findIndex((n) => isUnleased(n));
  if (idx === -1) idx = st.hookNotifications.findIndex((n) => isLowPriorityEvictableKind(n.kind));
  if (idx === -1) idx = 0;
  const [removed] = st.hookNotifications.splice(idx, 1);
  if (!removed.retired) {
    recordOverflow(st, 1, now);
  }
  if (onHookNotifRemoved(st, removed, { reason: "evicted", nowMono }) && freedThreads) {
    freedThreads.add(st);
  }
  return true;
}

function enforceGlobalNotifCap(now = Date.now(), nowMono = performance.now(), freedThreads = null) {
  let total = 0;
  for (const st of threads.values()) total += st.hookNotifications.length;
  const isUnleased = (n) => !n.leaseBatchId || now >= n.leaseUntil;
  const pickVictim = (predicate) => {
    let victimSt = null;
    let victimIdx = -1;
    let victimTs = Infinity;
    for (const st of threads.values()) {
      for (let i = 0; i < st.hookNotifications.length; i++) {
        const n = st.hookNotifications[i];
        if (predicate(n) && n.createdAtMs < victimTs) {
          victimSt = st;
          victimIdx = i;
          victimTs = n.createdAtMs;
        }
      }
    }
    return victimSt ? { victimSt, victimIdx } : null;
  };
  while (total > MAX_GLOBAL_NOTIFS) {
    const picked =
      pickVictim((n) => isLowPriorityEvictableKind(n.kind) && isUnleased(n)) ||
      pickVictim((n) => isUnleased(n)) ||
      pickVictim((n) => isLowPriorityEvictableKind(n.kind)) ||
      pickVictim(() => true);
    if (!picked) break;
    const [removed] = picked.victimSt.hookNotifications.splice(picked.victimIdx, 1);
    if (!removed.retired) {
      recordOverflow(picked.victimSt, 1, now);
    }
    if (onHookNotifRemoved(picked.victimSt, removed, { reason: "evicted", nowMono }) && freedThreads) {
      freedThreads.add(picked.victimSt);
    }
    total--;
    if (picked.victimSt.ownerConversationId) refreshConversationFlags(picked.victimSt.ownerConversationId);
  }
}

function extractCompactNotifOriginMeta(normKind, data) {
  const meta = { messageOrigLen: null, messageTruncated: false, errorOrigLen: null, errorTruncated: false };
  if (normKind === "supervisor_message") {
    const rawMsg = String(data?.message || "");
    meta.messageOrigLen = extractInlineOriginLen(rawMsg, data?.truncated);
    meta.messageTruncated = isTruncatedValue(rawMsg, MAX_INLINE_TEXT, data?.truncated);
  } else if (normKind === "turn_completed" || normKind === "turn_interrupted") {
    if (data?.lastMessage) {
      const rawMsg = String(data.lastMessage);
      meta.messageOrigLen = extractInlineOriginLen(rawMsg, data?.truncated);
      meta.messageTruncated = isTruncatedValue(rawMsg, MAX_INLINE_TEXT, data?.truncated);
    }
  } else if (normKind === "turn_error" || normKind === "daemon_error") {
    const errVal = data?.error?.message || data?.error || data?.message || "Unknown error";
    const rawErr = String(typeof errVal === "string" ? errVal : JSON.stringify(errVal));
    meta.errorOrigLen = rawErr.length;
    meta.errorTruncated = rawErr.length > 1200;
    if (data?.lastMessage) {
      const rawMsg = String(data.lastMessage);
      meta.messageOrigLen = extractInlineOriginLen(rawMsg, data?.truncated);
      meta.messageTruncated = isTruncatedValue(rawMsg, MAX_INLINE_TEXT, data?.truncated);
    }
  }
  return meta;
}

function enqueueHookNotification(st, ev) {
  if (!HOOK_NOTIFICATION_KINDS.has(ev.kind)) return null;
  const now = Date.now();
  const nowMono = performance.now();
  const freedThreads = new Set();
  const normKind = normalizeNotificationKind(ev.kind, ev.data);
  const originMeta = extractCompactNotifOriginMeta(normKind, ev.data);
  const item = {
    notifId: `${INSTANCE_ID}:n${nextNotifId++}`,
    seq: ev.seq,
    inboxOnly: false,
    retired: false,
    kind: normKind,
    turnId: ev.turnId || null,
    ownerGen: st.ownerGen,
    data: buildCompactNotifData(normKind, ev.data),
    messageOrigLen: originMeta.messageOrigLen,
    messageTruncated: originMeta.messageTruncated,
    errorOrigLen: originMeta.errorOrigLen,
    errorTruncated: originMeta.errorTruncated,
    createdAtMs: now,
    leaseBatchId: null,
    leaseUntil: 0,
  };
  st.hookNotifications.push(item);
  while (st.hookNotifications.length > MAX_THREAD_NOTIFS) {
    if (!evictOneFromThreadNotifs(st, now, nowMono, freedThreads)) break;
  }
  enforceGlobalNotifCap(now, nowMono, freedThreads);
  for (const ft of freedThreads) {
    rescheduleWaiters(ft);
    rescheduleBgWatchdog(ft);
  }
  return item;
}

/**
 * Atomic queue commit for inbox-only background watchdog alerts.
 * Sets lastBgEnqueueMonoMs BEFORE eviction so self-eviction on full terminal queues
 * never leaves a dangling activeBgNotifId or causes a 0ms re-enqueue storm.
 */
function commitBackgroundWatchdogAlert(st, alert, nowMono = performance.now()) {
  if (shuttingDown || !st || !st.ownerConversationId || !st.activeTurnId || st.status !== "running") return null;
  const wd = st.watchdog;
  if (!wd || wd.turnId !== st.activeTurnId || wd.ownerGen !== st.ownerGen || wd.activeBgNotifId) return null;

  const now = Date.now();
  const freedThreads = new Set();
  // Record enqueue timestamp BEFORE any eviction/reschedule
  wd.lastBgEnqueueMonoMs = nowMono;

  const item = {
    notifId: `${INSTANCE_ID}:n${nextNotifId++}`,
    seq: null,
    inboxOnly: true,
    retired: false,
    kind: "turn_watchdog",
    turnId: st.activeTurnId,
    ownerGen: st.ownerGen,
    data: buildCompactNotifData("turn_watchdog", alert),
    createdAtMs: now,
    leaseBatchId: null,
    leaseUntil: 0,
  };
  st.hookNotifications.push(item);
  while (st.hookNotifications.length > MAX_THREAD_NOTIFS) {
    if (!evictOneFromThreadNotifs(st, now, nowMono, freedThreads)) break;
  }
  enforceGlobalNotifCap(now, nowMono, freedThreads);

  // Only bind activeBgNotifId if the item survived cap eviction
  const survived = st.hookNotifications.includes(item);
  if (survived) {
    wd.activeBgNotifId = item.notifId;
  } else if (wd.activeBgNotifId === item.notifId) {
    wd.activeBgNotifId = null;
  }

  refreshConversationFlags(st.ownerConversationId);
  freedThreads.add(st);
  for (const ft of freedThreads) {
    rescheduleWaiters(ft);
    rescheduleBgWatchdog(ft);
  }
  return survived ? item : null;
}

/**
 * Retire obsolete turn_watchdog notifications for an ended or superseded turn:
 * - Unleased items are deleted immediately;
 * - Currently leased items are marked `retired: true` so lease expiry deletes them
 *   rather than reopening them as claimable (while timely ACK still settles cleanly).
 */
function retireTurnWatchdogNotifs(st, turnId = null, now = Date.now(), nowMono = performance.now(), { reschedule = true } = {}) {
  if (!st || st.hookNotifications.length === 0) return;
  let changed = false;
  let slotFreed = false;
  for (let i = st.hookNotifications.length - 1; i >= 0; i--) {
    const n = st.hookNotifications[i];
    if (n.kind !== "turn_watchdog") continue;
    if (turnId && n.turnId && n.turnId !== turnId) continue;
    const isLeased = Boolean(n.leaseBatchId && now < n.leaseUntil);
    if (isLeased) {
      n.retired = true;
      if (st.watchdog && st.watchdog.activeBgNotifId === n.notifId) {
        st.watchdog.activeBgNotifId = null;
        slotFreed = true;
      }
      changed = true;
    } else {
      st.hookNotifications.splice(i, 1);
      if (onHookNotifRemoved(st, n, { reason: "retired", nowMono })) {
        slotFreed = true;
      }
      changed = true;
    }
  }
  if (changed && st.ownerConversationId) refreshConversationFlags(st.ownerConversationId);
  if (slotFreed && reschedule) {
    rescheduleWaiters(st);
    rescheduleBgWatchdog(st);
  }
}

function pruneStaleThreadLogs(now = Date.now()) {
  if (now - lastStaleLogPruneMs < Math.min(IDLE_SWEEP_MS, 60_000)) return;
  lastStaleLogPruneMs = now;
  const activePaths = new Set();
  for (const st of threads.values()) {
    if (st.logPath) {
      activePaths.add(st.logPath);
      activePaths.add(`${st.logPath}.1`);
    }
  }
  void fs.promises.readdir(LOGS_DIR).then(async (entries) => {
    for (const name of entries) {
      if (!name.endsWith(".jsonl") && !name.endsWith(".jsonl.1")) continue;
      const fullPath = path.join(LOGS_DIR, name);
      if (activePaths.has(fullPath) || pendingLogBuffers.has(fullPath)) continue;
      try {
        const st = await fs.promises.stat(fullPath);
        if (now - st.mtimeMs > THREAD_LOG_RETENTION_MS) {
          await fs.promises.unlink(fullPath).catch(() => {});
        }
      } catch {}
    }
  }).catch(() => {});
}

function pruneExpiredBatchesAndNotifications(now = Date.now(), nowMono = performance.now()) {
  pruneStaleThreadLogs(now);
  const affectedConvs = new Set();
  const freedThreads = new Set();
  for (const [bid, batch] of Array.from(activeBatches.entries())) {
    if (batch.kind === "fg_timeout_receipt") {
      if (nowMono >= batch.expiresAtMonoMs) {
        settleFgTimeoutReceipt(bid, "expired", nowMono);
      }
      continue;
    }
    if (now >= batch.expiresAt) {
      activeBatches.delete(bid);
      if (batch.conversationId) affectedConvs.add(batch.conversationId);
    }
  }
  for (const st of threads.values()) {
    let changed = false;
    for (let i = st.hookNotifications.length - 1; i >= 0; i--) {
      const n = st.hookNotifications[i];
      if (n.leaseBatchId && now >= n.leaseUntil) {
        n.leaseBatchId = null;
        n.leaseUntil = 0;
        if (n.retired) {
          st.hookNotifications.splice(i, 1);
          if (onHookNotifRemoved(st, n, { reason: "retired", nowMono })) {
            freedThreads.add(st);
          }
          changed = true;
          continue;
        }
      }
      if (now - n.createdAtMs >= NOTIF_TTL_MS) {
        st.hookNotifications.splice(i, 1);
        if (!n.retired) {
          recordOverflow(st, 1, now);
        }
        if (onHookNotifRemoved(st, n, { reason: "ttl", nowMono })) {
          freedThreads.add(st);
        }
        changed = true;
      }
    }
    if (st.overflowTotal > st.overflowAckedThrough && st.overflowUpdatedAtMs > 0 && now - st.overflowUpdatedAtMs >= NOTIF_TTL_MS) {
      st.overflowAckedThrough = st.overflowTotal;
      changed = true;
    }
    if (changed && st.ownerConversationId) affectedConvs.add(st.ownerConversationId);
  }
  for (const c of affectedConvs) refreshConversationFlags(c);
  for (const ft of freedThreads) {
    rescheduleWaiters(ft);
    rescheduleBgWatchdog(ft);
  }
}

/**
 * Unified synchronous batch issuance shared by `/inbox` and `/wait`.
 * Only leases notifications that currently have NO unexpired lease; first channel wins.
 */
function issueAckBatch(conversationId, candidates, now = Date.now(), { skipPrune = false } = {}) {
  if (!skipPrune) {
    pruneExpiredBatchesAndNotifications(now);
  }
  const entries = [];
  const toLease = [];

  for (const cand of candidates) {
    const { st, notifIds = [], pendingReqIds = [], includeOverflow = false, overflowThrough: explicitOverflowThrough = 0 } = cand;
    if (!st) continue;
    const wantedNotifSet = new Set(notifIds);
    const leasedNotifIds = [];
    for (const n of st.hookNotifications) {
      if (n.ownerGen !== st.ownerGen || n.retired) continue;
      if (!wantedNotifSet.has(n.notifId)) continue;
      if (n.leaseBatchId && now < n.leaseUntil) continue; // Already held by another active batch
      leasedNotifIds.push(n.notifId);
      toLease.push(n);
    }

    const validPendingIds = [];
    for (const reqId of pendingReqIds) {
      const r = pendingServerRequests.get(reqId);
      if (r && !r.retired && r.threadId === st.threadId && r.ownerGen === st.ownerGen) {
        validPendingIds.push(reqId);
      }
    }

    // Use the exact rendered watermark when supplied by /inbox so ACK never acknowledges unrendered overflow
    let overflowThrough = 0;
    if (explicitOverflowThrough > 0) {
      const clamped = Math.min(explicitOverflowThrough, st.overflowTotal);
      if (clamped > st.overflowAckedThrough) overflowThrough = clamped;
    } else if (includeOverflow && st.overflowTotal > st.overflowAckedThrough) {
      overflowThrough = st.overflowTotal;
    }

    if (leasedNotifIds.length > 0 || validPendingIds.length > 0 || overflowThrough > 0) {
      entries.push({
        threadId: st.threadId,
        ownerGen: st.ownerGen,
        notifIds: leasedNotifIds,
        overflowThrough,
        pendingReqIds: validPendingIds,
      });
    }
  }

  if (entries.length === 0) return null;

  const batchId = `${INSTANCE_ID}:b${nextBatchSeq++}`;
  const expiresAt = now + BATCH_LEASE_MS;
  for (const n of toLease) {
    n.leaseBatchId = batchId;
    n.leaseUntil = expiresAt;
  }

  activeBatches.set(batchId, {
    kind: "inbox_wait",
    batchId,
    instanceId: INSTANCE_ID,
    conversationId: conversationId || null,
    expiresAt,
    entries,
  });
  return { batchId, expiresAt };
}

function withThreadLock(threadId, fn, options) { return threadLocks.run(threadId, fn, options); }

function markThreadActivity(threadId) {
  if (typeof threadId !== "string") return;
  const identity = threadIdentities.get(threadId);
  const value = ++activitySequence;
  catalogRevision += 1;
  for (const id of [threadId, identity?.parentThreadId, identity?.rootParentThreadId]) if (id) activityByThread.set(id, value);
}

function managementBusy(ids) {
  for (const id of ids) {
    const st = threads.get(id);
    if (st?.activeTurnId || st?.hasUnobservedActiveTurn || st?.status === "running" || st?.status === "waiting_input" ||
        st?.deltaBuffers.size || st?.pendingFileChanges.size || pendingThreadBuffers.has(id) ||
        [...upstreamRequests.values()].some(request => request.threadId === id)) return true;
  }
  return activeAdmissionOps > 0;
}

function assertManagementIdle(ids) {
  if (managementBusy(ids)) throw Object.assign(new Error("A thread in the subtree is active"), { statusCode: 409, code: "THREAD_BUSY" });
}

function finalizeRuntimeIfMatch({ appServerConnId, threadId, expectedRuntimeGen, archived }) {
  const st = threads.get(threadId);
  if (!st || managedCodexStore?.getStatus().appServerConnId !== appServerConnId || st.runtimeGeneration !== expectedRuntimeGen) return;
  st.runtimeUnloaded = true;
  st.archived = archived === true;
  st.archiveGen = ++archiveGeneration;
  st.status = "idle";
  st.activeTurnId = null;
  st.hasUnobservedActiveTurn = false;
  cancelWatchdogTimers(st, "cancelled", { reschedule: false });
  if (st.archived) {
    for (const waiter of [...st.waiters]) {
      cleanupWaiter(st, waiter);
      waiter.resolve({ threadId, wakeup: "thread_archived", nextCursor: formatCursor(st.nextSeq - 1) });
    }
  }
  markThreadActivity(threadId);
  catalogRevision += 1;
}

function legacyBindingIds() {
  const dir = path.join(STATE_DIR, "bindings");
  const ids = new Set();
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;
    try {
      const value = JSON.parse(fs.readFileSync(path.join(dir, entry.name), "utf8").replace(/^\uFEFF/, ""));
      if (typeof value === "string") ids.add(value);
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  return ids;
}

const sessionController = createSessionController({ management: sessionManagement, getStore: () => managedCodexStore,
  async verifyConfig(store, options) {
    const remaining = Math.min(1000, (options?.deadlineMs ?? Infinity) - Date.now());
    if (remaining <= 0 || options?.signal?.aborted) throw Object.assign(new Error("Operation expired before dispatch"), {
      statusCode: options?.signal?.aborted ? 503 : 408, opId: options?.opId, outcome: "not_dispatched",
    });
    let config;
    try { config = await rpcCall("config/read", { includeLayers: false, cwd: process.cwd() }, remaining); }
    catch { return store.invalidate("CONFIG_STORE_UNVERIFIED"); }
    return store.crossCheckConfig(config, options);
  },
  lock: withThreadLock, rpc: rpcCall, legacyBound: id => legacyBindingIds().has(id), audit: logDaemon,
  legacyProtocol: () => typeof codexInitInfo?.codexHome !== "string" && !sessionManagement?.hasKnownStores(),
  observeArchived: observeArchivedBindings,
  backfill(store, scope, options) {
    const local = replayManagementLineage(scope, sessionManagement.readSnapshot(scope, options), options);
    if (!local.storeVerified) return;
    const ids = managementLogIds();
    const known = new Set(local.lineage.map(row => row.threadId));
    if (local.backfillComplete && ids.every(id => known.has(id) || persistedExclusions.has(id))) return;
    completeManagementBackfill(store, scope, local, ids, store.readSnapshot(ids, options), options);
  },
  runtime: { assertIdle: assertManagementIdle,
    activity: ids => JSON.stringify(ids.map(id => activityByThread.get(id) ?? 0)),
    generation: id => threads.get(id)?.runtimeGeneration ?? null, unloadIfMatch: finalizeRuntimeIfMatch },
});

function persistManagementOwner(threadId, owner) {
  const scope = managedCodexStore?.verifiedStatus();
  if (!scope?.storeVerified || !threadIdPattern.test(threadId)) return;
  try { sessionManagement.verifyOwner(scope, threadId, owner, { explicitlyConfirmed: true }); }
  catch (error) { logDaemon(`Session owner persistence: ${error.message}`); }
}

function persistManagementLineage(record) {
  const store = managedCodexStore;
  const options = { deadlineMs: Date.now() + 100 };
  const scope = store?.verifiedStatus(options);
  try {
    if (scope?.storeVerified) {
      sessionManagement.saveLineage(scope, [record], options);
      return;
    }
  } catch (error) { logDaemon(`Session lineage persistence: ${error.message}`); }
  const recoveryScope = store?.lineageScope();
  if (!recoveryScope) return;
  try {
    const { file, records } = pendingLineage(recoveryScope);
    records.set(record.threadId, record);
    writeJsonAtomic(file, { storeKey: recoveryScope.storeKey, records: [...records.values()] });
  } catch (error) { logDaemon(`Session lineage recovery persistence: ${error.message}`); }
}

function pendingLineage(scope) {
  const file = pendingLineageFile(STATE_DIR, scope.storeInstanceId);
  const entry = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!entry) return { file, records: new Map() };
  if (!entry.isFile() || entry.isSymbolicLink()) throw new Error("Unsafe session lineage recovery file");
  const payload = JSON.parse(fs.readFileSync(file, "utf8"));
  if (payload.storeKey !== scope.storeKey || !Array.isArray(payload.records)) throw new Error("Invalid session lineage recovery scope");
  return { file, records: new Map(payload.records.map(record => [record.threadId, record])) };
}

function replayManagementLineage(scope, local, options) {
  if (!local.storeVerified) return local;
  const { file, records } = pendingLineage(scope);
  if (!records.size) return local;
  const known = new Set(local.lineage.map(row => row.threadId));
  const missing = [...records.values()].filter(record => !known.has(record.threadId) && !persistedExclusions.has(record.threadId));
  if (missing.length) sessionManagement.saveLineage(scope, missing, { ...options, insertOnly: true });
  fs.unlinkSync(file);
  return missing.length ? sessionManagement.readSnapshot(scope, options) : local;
}

function getThreadState(threadId, { recoverCold = false } = {}) {
  let st = threads.get(threadId);
  if (!st) {
    const logPath = path.join(LOGS_DIR, `${threadId.replace(/[^a-zA-Z0-9_-]/g, "_")}.jsonl`);
    const ident = threadIdentities.get(threadId) || null;
    const isSubagent = ident?.kind === "managed_subagent";
    const savedOwner = isSubagent || ident?.sourceVerified === false ? null : threadOwners.get(threadId);
    const ownerGen = isSubagent ? 0 : (savedOwner?.ownerGen ?? 0);
    const evMeta = evictedThreadMeta.get(threadId) || null;
    const coldRec = coldEvictedThreads.get(threadId) || null;
    if (coldRec && recoverCold) {
      coldEvictedThreads.delete(threadId);
    }
    const baseNextSeq = evMeta?.nextSeq || coldRec?.minNextSeq || 1;
    const restoredStarted = evMeta?.startedTurnIds || coldRec?.startedTurnIds || null;
    const restoredCompleted = evMeta?.completedTurnIds || coldRec?.completedTurnIds || null;
    const restoredSuperseded = evMeta?.supersededTurnIds || coldRec?.supersededTurnIds || null;
    const nowMs = Date.now();
    st = {
      threadId,
      ownerConversationId: isSubagent ? null : (savedOwner?.ownerConversationId ?? null),
      ownerGen, runtimeGeneration: ++runtimeGeneration, archived: false, runtimeUnloaded: false,
      isSubagent,
      parentThreadId: ident?.parentThreadId ?? null,
      rootParentThreadId: ident?.rootParentThreadId ?? null,
      depth: ident?.depth ?? (isSubagent ? 1 : 0),
      agentPath: ident?.agentPath ?? null,
      agentNickname: ident?.agentNickname ?? null,
      agentRole: ident?.agentRole ?? null,
      subagentKind: ident?.subagentKind ?? null,
      observationIncomplete: Boolean(ident?.observationIncomplete),
      name: ident?.name ?? evMeta?.name ?? null,
      cwd: ident?.cwd ?? evMeta?.cwd ?? null,
      model: ident?.model ?? evMeta?.model ?? null,
      effort: ident && Object.hasOwn(ident, "effort") ? ident.effort : evMeta?.effort ?? null,
      ...tierFields(evMeta), ...tierFields(ident),
      fieldRevisions: { model: 0, effort: 0, serviceTier: 0 },
      modelReportRevision: 0,
      pendingTierInvalidatingOps: new Set(), turnConfigById: new Map(),
      activeTurnServiceTier: null, activeTurnServiceTierName: null, activeTurnReportedServiceTier: false,
      activeTurnModel: null,
      activeTurnEffort: null,
      activeTurnReportedModel: false,
      activeTurnReportedEffort: false,
      settingsRevision: 0,
      hasUnobservedActiveTurn: false,
      sandbox: ident?.sandbox ?? null,
      approvalPolicy: ident?.approvalPolicy ?? null,
      status: evMeta?.status === "error" ? "error" : "idle", // idle | running | waiting_input | error
      activeTurnId: null,
      lastTurnId: evMeta?.lastTurnId ?? null,
      turnEpoch: 0,
      startedTurnIds: restoredStarted ? new Set(restoredStarted) : new Set(),
      turnStartedEventEmitted: restoredStarted ? new Set(restoredStarted) : new Set(),
      completedTurnIds: restoredCompleted ? new Set(restoredCompleted) : new Set(),
      supersededTurnIds: restoredSuperseded ? new Set(restoredSuperseded) : new Set(),
      turnRunningSinceMonoMs: 0,
      lastProgressMonoMs: 0,
      lastProgressTurnId: null,
      lastProgressKind: null,
      lastProgressAt: null,
      lastDeliveredContactMonoMs: 0,
      lastNonRetryableError: null,
      activeItems: new Map(), // itemId -> { type, startedMonoMs } (cap MAX_ACTIVE_ITEMS = 200)
      activeItemsOverflowed: false,
      completedItemIds: new Set(), // FIFO tombstone window (cap MAX_COMPLETED_ITEM_IDS = 500)
      seenReasoningParts: new Set(),
      seenAutoApprovalReviews: new Set(),
      lastPlanDigest: null,
      lastDiffDigest: null,
      lastPatchDigests: new Map(),
      lastError: null,
      lastMessage: "",
      lastMessageTurnId: null,
      lastPhase: null,
      deltaBuffers: new Map(), // itemId -> string
      pendingFileChanges: new Map(), // itemId -> { changes }
      recentCommands: [],
      recentFiles: new Set(),
      turnFiles: new Set(),
      turnCommands: [],
      turnTokenUsage: null,
      lastPlan: null,
      lastDiffStats: null,
      lastTokenUsage: null,
      nextSeq: baseNextSeq,
      evictedBefore: Boolean(evMeta || coldRec),
      coldGapBeforeSeq: coldRec ? baseNextSeq : 0,
      events: [],
      hookNotifications: [],
      overflowTotal: 0,
      overflowAckedThrough: 0,
      overflowUpdatedAtMs: 0,
      waiters: new Set(),
      watchdog: createWatchdogState(null, ownerGen),
      logPath,
      updatedAt: evMeta?.updatedAt || nowMs,
      updatedAtIso: evMeta?.updatedAtIso || ident?.updatedAtIso || new Date(nowMs).toISOString(),
    };
    threads.set(threadId, st);
  }
  return st;
}

function addBoundedSet(set, key, maxSize) {
  if (set.has(key)) return false;
  set.add(key);
  if (set.size > maxSize) {
    const oldest = set.values().next().value;
    set.delete(oldest);
  }
  return true;
}

function setBoundedMap(map, key, value, maxSize) {
  if (!map.has(key) && map.size >= maxSize) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
  map.set(key, value);
}

function clearTurnActivityContainers(st) {
  st.activeItems.clear();
  st.activeItemsOverflowed = false;
  st.completedItemIds.clear();
  st.seenReasoningParts.clear();
  st.seenAutoApprovalReviews.clear();
  st.lastPlanDigest = null;
  st.lastDiffDigest = null;
  st.lastPatchDigests.clear();
  st.lastNonRetryableError = null;
}

function computeSilentSec(st, nowMono = performance.now()) {
  if (!st || !st.activeTurnId || st.status !== "running") return null;
  const turnProgressAnchor = st.lastProgressTurnId === st.activeTurnId ? (st.lastProgressMonoMs || 0) : 0;
  const anchor = Math.max(st.turnRunningSinceMonoMs || 0, turnProgressAnchor);
  if (anchor <= 0) return null;
  return Math.max(0, Math.floor((nowMono - anchor) / 1000));
}

function buildWatchdogDiagnostics(st, nowMono = performance.now()) {
  const activeSummary = formatActiveItemsSummary(st.activeItems, st.activeItemsOverflowed, nowMono);
  const diag = {
    status: st.status,
    activeTurnId: st.activeTurnId,
    observedAt: new Date().toISOString(),
    silentSec: computeSilentSec(st, nowMono),
    lastActivityTurnId: st.lastProgressTurnId,
    lastActivityKind: st.lastProgressKind,
    lastActivityAt: st.lastProgressAt,
  };
  if (activeSummary.activeItems.length > 0) {
    diag.activeItems = activeSummary.activeItems;
  }
  if (activeSummary.activeItemsTotal > 0 || activeSummary.activeItemsApproximate) {
    diag.activeItemsTotal = activeSummary.activeItemsTotal;
  }
  if (activeSummary.activeItemsTruncated) diag.activeItemsTruncated = true;
  if (activeSummary.activeItemsApproximate) diag.activeItemsApproximate = true;
  if (st.lastNonRetryableError && st.lastNonRetryableError.turnId === st.activeTurnId) {
    diag.lastNonRetryableError = st.lastNonRetryableError;
  }
  return diag;
}

function recordTurnProgress(st, turnId, kind, nowMono = performance.now()) {
  if (!st || !turnId || !st.activeTurnId || turnId !== st.activeTurnId) return false;
  if (st.status !== "running") return false;
  st.lastProgressMonoMs = Math.max(st.lastProgressMonoMs || 0, nowMono);
  st.lastProgressTurnId = turnId;
  st.lastProgressKind = kind;
  st.lastProgressAt = new Date().toISOString();
  st.updatedAt = Date.now();
  return true;
}

function isWatchdogSlotOccupied(st) {
  const wd = st?.watchdog;
  return Boolean(
    wd &&
      wd.turnId === st.activeTurnId &&
      wd.ownerGen === st.ownerGen &&
      (wd.activeBgNotifId || (wd.pendingFgDelivery && !wd.pendingFgDelivery.settled))
  );
}

function scheduleWaiterTimeout(st, waiter) {
  if (!st || !st.waiters.has(waiter)) return;
  if (waiter.timer) {
    clearTimeout(waiter.timer);
    waiter.timer = null;
  }
  const nowMono = performance.now();
  const isTurnRunning = Boolean(st.activeTurnId && st.status === "running");
  const slotOccupied = isWatchdogSlotOccupied(st);
  const wd = st.watchdog;
  const turnProgressAnchor = st.lastProgressTurnId === st.activeTurnId ? (st.lastProgressMonoMs || 0) : 0;
  const ackedAlertAnchor =
    wd && wd.turnId === st.activeTurnId && wd.ownerGen === st.ownerGen ? (wd.lastDeliveredAlertMonoMs || 0) : 0;

  const plan = computeForegroundDeadline({
    nowMono,
    waitStartMonoMs: waiter.waitStartMonoMs,
    hardDeadlineMonoMs: waiter.hardDeadlineMonoMs,
    stallTimeoutSec: waiter.stallTimeoutSec,
    isTurnRunning,
    slotOccupied,
    turnRunningSinceMonoMs: st.turnRunningSinceMonoMs,
    lastProgressMonoMs: turnProgressAnchor,
    lastDeliveredAlertMonoMs: ackedAlertAnchor,
  });

  if (!Number.isFinite(plan.nextDeadlineMonoMs)) {
    return;
  }
  if (!plan.shouldFire) {
    waiter.timer = setTimeout(
      () => scheduleWaiterTimeout(st, waiter),
      Math.min(Math.ceil(plan.delayMs), 2_147_483_647)
    );
    return;
  }
  resolveWaiter(st, waiter, true, plan.timeoutReason);
}

function rescheduleWaiters(st) {
  if (!st || st.waiters.size === 0) return;
  for (const w of Array.from(st.waiters)) {
    if (st.waiters.has(w)) {
      scheduleWaiterTimeout(st, w);
    }
  }
}

function scheduleBgWatchdog(st) {
  if (!st || !st.watchdog) return;
  const wd = st.watchdog;
  if (wd.bgTimer) {
    clearTimeout(wd.bgTimer);
    wd.bgTimer = null;
  }
  wd.bgTimerGen = ++globalBgTimerGen;

  if (shuttingDown) return;
  if (BG_STALL_SEC <= 0 && BG_MAX_RUN_SEC <= 0) return;
  if (!st.ownerConversationId) return;
  if (!st.activeTurnId || st.status !== "running") return;
  if (wd.turnId !== st.activeTurnId || wd.ownerGen !== st.ownerGen) return;
  if (wd.activeBgNotifId) return;
  if (hasOwnerWatchdogCoverage(st)) return;

  const nowMono = performance.now();
  const turnProgressAnchor = st.lastProgressTurnId === st.activeTurnId ? (st.lastProgressMonoMs || 0) : 0;
  const plan = computeBackgroundDeadline({
    nowMono,
    bgStallSec: BG_STALL_SEC,
    bgMaxRunSec: BG_MAX_RUN_SEC,
    turnRunningSinceMonoMs: st.turnRunningSinceMonoMs,
    lastProgressMonoMs: turnProgressAnchor,
    lastDeliveredContactMonoMs: st.lastDeliveredContactMonoMs,
    lastDeliveredAlertMonoMs: wd.lastDeliveredAlertMonoMs,
    lastBgEnqueueMonoMs: wd.lastBgEnqueueMonoMs,
  });

  if (!plan.enabled) return;

  const capturedWatchdog = wd;
  const capturedTimerGen = wd.bgTimerGen;
  const capturedTurnId = st.activeTurnId;
  const capturedOwnerGen = st.ownerGen;

  if (!plan.shouldFire) {
    wd.bgTimer = setTimeout(() => {
      if (shuttingDown) return;
      if (threads.get(st.threadId) !== st) return;
      if (st.watchdog !== capturedWatchdog || capturedTimerGen !== capturedWatchdog.bgTimerGen) return;
      if (!st.ownerConversationId || st.activeTurnId !== capturedTurnId || st.ownerGen !== capturedOwnerGen) return;
      if (st.status !== "running" || hasOwnerWatchdogCoverage(st) || capturedWatchdog.activeBgNotifId) return;
      scheduleBgWatchdog(st);
    }, Math.ceil(plan.delayMs));
    return;
  }

  const diag = buildWatchdogDiagnostics(st, nowMono);
  commitBackgroundWatchdogAlert(
    st,
    {
      alertId: `${INSTANCE_ID}:a${nextAlertSeq++}`,
      timeoutReason: plan.timeoutReason,
      turnId: st.activeTurnId,
      ownerGen: st.ownerGen,
      ...diag,
    },
    nowMono
  );
}

function rescheduleBgWatchdog(st) {
  if (st?.isSubagent) return;
  scheduleBgWatchdog(st);
}

function settleFgTimeoutReceipt(batchId, outcome, nowMono = performance.now(), { reschedule = true } = {}) {
  const batch = activeBatches.get(batchId);
  if (!batch || batch.kind !== "fg_timeout_receipt") return false;
  const receipt = batch.receipt;
  if (!receipt || receipt.settled) return false;
  receipt.settled = true;

  activeBatches.delete(batchId);
  if (receipt.timer) {
    clearTimeout(receipt.timer);
    receipt.timer = null;
  }
  if (receipt.res) {
    if (receipt.onClose) receipt.res.off("close", receipt.onClose);
    if (receipt.onError) receipt.res.off("error", receipt.onError);
  }

  const st = threads.get(receipt.threadId);
  const sameContext = Boolean(
    st &&
      st.watchdog === receipt.watchdog &&
      st.activeTurnId === receipt.turnId &&
      st.ownerGen === receipt.ownerGen
  );

  if (st && st.watchdog === receipt.watchdog && st.watchdog.pendingFgDelivery === receipt) {
    st.watchdog.pendingFgDelivery = null;
  }

  if (!st) return true;

  if (outcome === "acked") {
    if (sameContext) {
      st.watchdog.lastDeliveredAlertMonoMs = Math.max(st.watchdog.lastDeliveredAlertMonoMs || 0, nowMono);
      st.lastDeliveredContactMonoMs = Math.max(st.lastDeliveredContactMonoMs || 0, nowMono);
    }
    if (reschedule) {
      rescheduleWaiters(st);
      rescheduleBgWatchdog(st);
    }
    return true;
  }

  if (outcome === "expired" || outcome === "aborted") {
    if (sameContext && st.status === "running" && !st.watchdog.activeBgNotifId) {
      const reason = receipt.alert?.timeoutReason;
      if (reason === "stall" && BG_STALL_SEC > 0) {
        commitBackgroundWatchdogAlert(st, receipt.alert, nowMono);
        return true;
      }
      if (reason === "max_wait" && BG_MAX_RUN_SEC > 0) {
        // Condition 2: only hand off unacked foreground max_wait to inbox if the background max-run budget has actually elapsed
        const bgMaxAnchor = Math.max(
          st.turnRunningSinceMonoMs || 0,
          st.lastDeliveredContactMonoMs || 0,
          st.watchdog.lastDeliveredAlertMonoMs || 0,
          st.watchdog.lastBgEnqueueMonoMs || 0
        );
        if (nowMono >= bgMaxAnchor + BG_MAX_RUN_SEC * 1000) {
          commitBackgroundWatchdogAlert(st, receipt.alert, nowMono);
          return true;
        }
      }
    }
    if (reschedule) {
      // Condition 1: always reschedule BOTH affected foreground waiters AND background watchdog after slot release
      rescheduleWaiters(st);
      rescheduleBgWatchdog(st);
    }
    return true;
  }

  // outcome === "cancelled" (silent cleanup when caller is committing turn termination/replacement/shutdown!)
  if (reschedule) {
    rescheduleWaiters(st);
  }
  return true;
}

function onTurnEnteredRunning(st, nowMono = performance.now(), { creditContact = false } = {}) {
  st.turnRunningSinceMonoMs = nowMono;
  st.lastProgressMonoMs = Math.max(st.lastProgressMonoMs || 0, nowMono);
  st.lastProgressTurnId = st.activeTurnId;
  st.lastProgressAt = new Date().toISOString();
  if (creditContact) {
    st.lastDeliveredContactMonoMs = Math.max(st.lastDeliveredContactMonoMs || 0, nowMono);
  }
  rescheduleWaiters(st);
  rescheduleBgWatchdog(st);
}

function appendThreadLog(st, record) {
  try {
    const line = JSON.stringify({ ts: new Date().toISOString(), ...record }) + "\n";
    enqueueAsyncLogAppend(st.logPath, line, THREAD_LOG_MAX_BYTES);
  } catch {}
}

function levelMatches(eventLevel, filter) {
  if (filter === "all") return true;
  if (filter === "critical") return eventLevel === "critical";
  return eventLevel === "critical" || eventLevel === "milestone";
}

function parseCursor(afterRaw) {
  if (afterRaw === undefined || afterRaw === null || afterRaw === "") {
    return { seq: 0, provided: false, instanceMismatch: false };
  }
  const s = String(afterRaw);
  const colon = s.lastIndexOf(":");
  if (colon !== -1) {
    const inst = s.slice(0, colon);
    const seqStr = s.slice(colon + 1);
    if (!/^\d+$/.test(seqStr)) {
      const err = new Error(`Invalid cursor sequence in "${s}"`);
      err.statusCode = 400;
      throw err;
    }
    return {
      seq: Number(seqStr),
      provided: true,
      instanceMismatch: inst !== INSTANCE_ID,
    };
  }
  if (!/^\d+$/.test(s)) {
    const err = new Error(`Invalid cursor "${s}"`);
    err.statusCode = 400;
    throw err;
  }
  return { seq: Number(s), provided: true, instanceMismatch: false };
}

function formatCursor(seq) {
  return `${INSTANCE_ID}:${seq}`;
}

function detectCursorGap(st, afterSeq, provided, instanceMismatch) {
  if (instanceMismatch) {
    return { cursorGap: true, cursorGapReason: "daemon_restarted" };
  }
  // Old pre-cold-eviction cursors trigger cursor_gap, while fresh cursors issued after recovery work normally
  if (provided && st.coldGapBeforeSeq && afterSeq < st.coldGapBeforeSeq - 1) {
    return { cursorGap: true, cursorGapReason: "thread_evicted" };
  }
  const earliest = st.events.length > 0 ? st.events[0].seq : st.nextSeq;
  if (provided && afterSeq < earliest - 1) {
    return { cursorGap: true, cursorGapReason: st.evictedBefore ? "thread_evicted" : "buffer_truncated" };
  }
  return { cursorGap: false, cursorGapReason: null };
}

function cleanupWaiter(st, waiter) {
  if (!st.waiters.has(waiter)) return false;
  st.waiters.delete(waiter);
  if (waiter.timer) clearTimeout(waiter.timer);
  if (waiter.coalesceTimer) clearTimeout(waiter.coalesceTimer);
  if (waiter.onClose) {
    waiter.res.off("close", waiter.onClose);
  }
  if (st.ownerConversationId) refreshConversationFlags(st.ownerConversationId);
  return true;
}

function compactRequest(r) {
  const p = r.params || {};
  if (r.method === "item/tool/call" && p.tool === "message_supervisor") {
    const rawSupMsg = String(r.supervisorMessage || "");
    return {
      reqId: r.reqId,
      tool: "message_supervisor",
      message: truncateText(rawSupMsg, MAX_INLINE_TEXT),
      ...(rawSupMsg.length > MAX_INLINE_TEXT ? { truncated: true } : {}),
      ...(r.submitting ? { submitting: true } : {}),
    };
  }
  const out = { reqId: r.reqId, method: r.method };
  if (r.submitting) out.submitting = true;
  if (p.reason) out.reason = p.reason;
  if (p.command) {
    const cmdStr = String(p.command);
    out.command = truncateText(cmdStr, 500);
    if (cmdStr.length > 500) out.commandTruncated = true;
  }
  if (p.cwd) out.cwd = p.cwd;
  if (p.grantRoot) out.grantRoot = p.grantRoot;
  if (p.networkApprovalContext) out.networkApprovalContext = p.networkApprovalContext;
  if (p.additionalPermissions) out.additionalPermissions = p.additionalPermissions;
  if (p.permissions) out.permissions = p.permissions;
  if (r.preview) {
    out.fileChangesPreview = r.preview.items || r.preview;
    if (r.preview.total && r.preview.total > (r.preview.items?.length || 0)) {
      out.fileChangesTotal = r.preview.total;
    }
  }
  if (p.questions) out.questions = p.questions;
  return out;
}

function buildWaitPayload(st, { timedOut, timeoutReason = "max_wait", waitStartMonoMs = 0, matched, gap, eventsFilter, rendered = null }) {
  const latestSeq = st.nextSeq - 1;
  const pending = listPendingRequestsForTurn(st.threadId, st.activeTurnId).map(compactRequest);
  const actualTimedOut = matched.length > 0 ? false : Boolean(timedOut);

  const terminalEvs = matched.filter((e) => e.kind === "turn_completed" || e.kind === "turn_error" || e.kind === "daemon_error");
  const terminalEv = terminalEvs[terminalEvs.length - 1] || null;
  const supMsgEvs = matched.filter((e) => e.kind === "supervisor_message");
  const msgEvs = matched.filter((e) => e.kind === "agent_message");
  const planEv = [...matched].reverse().find((e) => e.kind === "plan_updated");

  const summarizeTerminal = (ev) => {
    const errVal = ev.data?.error?.message || ev.data?.error || (ev.kind === "daemon_error" ? ev.data?.message : null);
    const truncated = Boolean(ev.data?.lastMessage && isTruncatedValue(ev.data.lastMessage, MAX_INLINE_TEXT, ev.data?.truncated));
    return {
      kind: ev.kind === "turn_completed" && ev.data?.status === "interrupted" ? "turn_interrupted" : ev.kind,
      turnId: ev.turnId || undefined,
      ...(ev.data?.lastMessage ? { message: ev.data.lastMessage } : {}),
      ...(truncated ? { truncated: true } : {}),
      ...(errVal ? { error: errVal } : {}),
    };
  };

  let wakeup = "idle";
  if (gap.cursorGap) {
    wakeup = "cursor_gap";
  } else if (pending.length > 0) {
    if (pending.some((r) => r.tool === "message_supervisor")) {
      wakeup = "supervisor_question";
    } else if (pending.some((r) => r.method === "item/tool/requestUserInput")) {
      wakeup = "user_input_request";
    } else {
      wakeup = "approval_request";
    }
  } else if (actualTimedOut) {
    wakeup = "timeout";
  } else if (terminalEv) {
    if (terminalEv.kind === "turn_completed" && terminalEv.data?.status === "interrupted") {
      wakeup = "turn_interrupted";
    } else {
      wakeup = terminalEv.kind;
    }
  } else if (supMsgEvs.length > 0) {
    wakeup = "supervisor_message";
  } else if (matched.length > 0) {
    wakeup = matched[matched.length - 1].kind;
  } else if (st.status === "error") {
    wakeup = "turn_error";
  }

  const out = {
    wakeup,
    nextCursor: formatCursor(latestSeq),
  };

  const markTruncated = () => {
    out.truncated = true;
    out.logPath = st.logPath;
  };
  const hasTruncatedSupMsg = () => supMsgEvs.some((e) => e.data?.truncated);

  if (wakeup === "approval_request" || wakeup === "user_input_request" || wakeup === "supervisor_question") {
    out.requests = pending;
    if (rendered) {
      for (const r of pending) rendered.reqIds.add(r.reqId);
    }
    // Never silently drop supervisor_message events that arrived in the same batch before a pending request
    if (supMsgEvs.length > 0) {
      out.supervisorMessages = supMsgEvs.map((e) => e.data.message);
      if (rendered) {
        for (const e of supMsgEvs) rendered.notifSeqs.add(e.seq);
      }
    }
    // If any terminal event coexists with a pending request, include full message/error summary so nothing is lost
    if (terminalEvs.length > 0) {
      out.terminalEvents = terminalEvs.map(summarizeTerminal);
      if (rendered) {
        for (const e of terminalEvs) rendered.notifSeqs.add(e.seq);
      }
    }
    if (pending.some((r) => r.truncated) || hasTruncatedSupMsg() || out.terminalEvents?.some((t) => t.truncated)) {
      markTruncated();
    }
  } else if (wakeup === "supervisor_message" && supMsgEvs.length > 0) {
    out.message = supMsgEvs.length === 1 ? supMsgEvs[0].data.message : supMsgEvs.map((e) => e.data.message).join("\n---\n");
    if (rendered) {
      for (const e of supMsgEvs) rendered.notifSeqs.add(e.seq);
    }
    if (hasTruncatedSupMsg()) {
      markTruncated();
    }
  } else if (wakeup === "turn_completed" && terminalEv) {
    const msg = terminalEv.data?.lastMessage || "";
    if (msg) out.message = msg;
    if (rendered) {
      for (const e of terminalEvs) rendered.notifSeqs.add(e.seq);
    }
    if (supMsgEvs.length > 0) {
      out.supervisorMessages = supMsgEvs.map((e) => e.data.message);
      if (rendered) {
        for (const e of supMsgEvs) rendered.notifSeqs.add(e.seq);
      }
    }
    if (terminalEvs.length > 1) {
      out.earlierTerminalEvents = terminalEvs.slice(0, -1).map(summarizeTerminal);
    }
    if (terminalEv.data?.turnFiles?.length) out.files = terminalEv.data.turnFiles;
    if (
      (msg && isTruncatedValue(msg, MAX_INLINE_TEXT, terminalEv.data?.truncated)) ||
      hasTruncatedSupMsg() ||
      out.earlierTerminalEvents?.some((t) => t.truncated)
    ) {
      markTruncated();
    }
  } else if (wakeup === "turn_interrupted") {
    const msg = terminalEv?.data?.lastMessage || "";
    if (msg) out.message = msg;
    if (rendered) {
      for (const e of terminalEvs) rendered.notifSeqs.add(e.seq);
    }
    if (supMsgEvs.length > 0) {
      out.supervisorMessages = supMsgEvs.map((e) => e.data.message);
      if (rendered) {
        for (const e of supMsgEvs) rendered.notifSeqs.add(e.seq);
      }
    }
    if (terminalEvs.length > 1) {
      out.earlierTerminalEvents = terminalEvs.slice(0, -1).map(summarizeTerminal);
    }
    if (
      (msg && isTruncatedValue(msg, MAX_INLINE_TEXT, terminalEv?.data?.truncated)) ||
      hasTruncatedSupMsg() ||
      out.earlierTerminalEvents?.some((t) => t.truncated)
    ) {
      markTruncated();
    }
  } else if ((wakeup === "turn_error" || wakeup === "daemon_error") && terminalEv) {
    out.error =
      terminalEv.data?.error?.message ||
      terminalEv.data?.error ||
      (terminalEv.kind === "daemon_error" ? terminalEv.data?.message : null) ||
      st.lastError;
    if (terminalEv.data?.lastMessage) out.message = terminalEv.data.lastMessage;
    if (rendered) {
      for (const e of terminalEvs) rendered.notifSeqs.add(e.seq);
    }
    if (supMsgEvs.length > 0) {
      out.supervisorMessages = supMsgEvs.map((e) => e.data.message);
      if (rendered) {
        for (const e of supMsgEvs) rendered.notifSeqs.add(e.seq);
      }
    }
    if (terminalEvs.length > 1) {
      out.earlierTerminalEvents = terminalEvs.slice(0, -1).map(summarizeTerminal);
    }
    if (
      (terminalEv.data?.lastMessage &&
        isTruncatedValue(terminalEv.data.lastMessage, MAX_INLINE_TEXT, terminalEv.data?.truncated)) ||
      hasTruncatedSupMsg() ||
      out.earlierTerminalEvents?.some((t) => t.truncated)
    ) {
      out.truncated = true;
    }
    out.logPath = st.logPath;
  } else if (wakeup === "turn_error" || wakeup === "daemon_error") {
    out.error = st.lastError?.message || st.lastError || "Unknown error";
    out.logPath = st.logPath;
  } else if (wakeup === "agent_message" && msgEvs.length > 0) {
    const lastMsg = msgEvs[msgEvs.length - 1];
    out.message = msgEvs.length === 1 ? lastMsg.data.text : msgEvs.map((e) => e.data.text).join("\n---\n");
    if (lastMsg.data?.questions) out.questions = lastMsg.data.questions;
    if (msgEvs.some((e) => e.data?.truncated)) {
      markTruncated();
    }
  } else if (wakeup === "plan_updated" && planEv) {
    out.plan = planEv.data;
  } else if (wakeup === "timeout") {
    const nowMono = performance.now();
    const diag = buildWatchdogDiagnostics(st, nowMono);
    out.timeoutReason = timeoutReason === "stall" ? "stall" : "max_wait";
    out.status = diag.status;
    out.activeTurnId = diag.activeTurnId;
    out.observedAt = diag.observedAt;
    out.waitElapsedSec = waitStartMonoMs > 0 ? Math.max(0, Math.floor((nowMono - waitStartMonoMs) / 1000)) : 0;
    out.silentSec = diag.silentSec;
    out.lastActivityTurnId = diag.lastActivityTurnId;
    out.lastActivityKind = diag.lastActivityKind;
    out.lastActivityAt = diag.lastActivityAt;
    if (diag.activeItems) out.activeItems = diag.activeItems;
    if (diag.activeItemsTotal !== undefined) out.activeItemsTotal = diag.activeItemsTotal;
    if (diag.activeItemsTruncated) out.activeItemsTruncated = true;
    if (diag.activeItemsApproximate) out.activeItemsApproximate = true;
    if (diag.lastNonRetryableError) out.lastNonRetryableError = diag.lastNonRetryableError;
    const draft = st.deltaBuffers.size > 0 ? truncateText(Array.from(st.deltaBuffers.values()).join("\n"), 500) : "";
    if (draft) out.inFlightDraft = draft;
  } else if (wakeup === "cursor_gap") {
    out.reason = gap.cursorGapReason;
    out.status = st.status;
    if (pending.length > 0) {
      out.requests = pending;
      if (rendered) {
        for (const r of pending) rendered.reqIds.add(r.reqId);
      }
      if (pending.some((r) => r.truncated)) {
        markTruncated();
      }
    }
    if (st.lastMessage) out.message = truncateText(st.lastMessage, 600);
    if (st.lastError) out.error = st.lastError?.message || st.lastError;
  } else if (wakeup === "idle" && st.lastMessage) {
    out.message = truncateText(st.lastMessage, 800);
  }

  // Only include granular timeline when caller explicitly requests `--events all`
  // Note: seq/kind-only timeline rows do NOT count as rendered notification bodies for ACK.
  if (eventsFilter === "all" && matched.length > 0) {
    out.events = matched.map((e) => ({
      seq: e.seq,
      kind: e.kind,
      ...(e.kind === "command_completed" ? { cmd: truncateText(e.data?.command || "", 120), exit: e.data?.exitCode } : {}),
      ...(e.kind === "file_changed" ? { files: e.data?.files } : {}),
      ...(e.kind === "agent_message" ? { text: truncateText(e.data?.text || "", 400) } : {}),
      ...(e.kind === "turn_completed" ? { status: e.data?.status } : {}),
    }));
  }

  return out;
}

function attachWaitAckBatch(st, payload, rendered, { supportsAckBatch, ownerConversationId, ownerGen }) {
  if (!supportsAckBatch) return payload;
  if (!st.ownerConversationId || ownerConversationId !== st.ownerConversationId || ownerGen !== st.ownerGen) {
    return payload;
  }
  const notifIds = [];
  if (rendered.notifSeqs.size > 0) {
    for (const n of st.hookNotifications) {
      if (n.ownerGen === st.ownerGen && rendered.notifSeqs.has(n.seq)) {
        notifIds.push(n.notifId);
      }
    }
  }
  const pendingReqIds = Array.from(rendered.reqIds);
  if (notifIds.length === 0 && pendingReqIds.length === 0) return payload;

  const batch = issueAckBatch(ownerConversationId, [
    { st, notifIds, pendingReqIds, includeOverflow: false },
  ]);
  if (batch) {
    payload.ackBatchId = batch.batchId;
    payload.ackExpiresAt = batch.expiresAt;
  }
  return payload;
}

function resolveWaiter(st, waiter, timedOut = false, requestedTimeoutReason = "max_wait") {
  if (!st.waiters.has(waiter)) return;
  const matched = st.events.filter((e) => e.seq > waiter.afterSeq && levelMatches(e.level, waiter.eventsFilter));
  const gap = detectCursorGap(st, waiter.afterSeq, waiter.afterProvided, waiter.instanceMismatch);
  const rendered = { notifSeqs: new Set(), reqIds: new Set() };
  const payload = buildWaitPayload(st, {
    timedOut,
    timeoutReason: requestedTimeoutReason,
    waitStartMonoMs: waiter.waitStartMonoMs,
    matched,
    gap,
    eventsFilter: waiter.eventsFilter,
    rendered,
  });

  if (payload.wakeup === "timeout") {
    const nowMono = performance.now();
    const canClaimReceiptSlot = Boolean(
      isWaiterConnected(waiter) &&
        st.activeTurnId &&
        st.status === "running" &&
        isOwnerWatchdogWaiter(st, waiter) &&
        waiter.timeoutReceiptMode &&
        waiter.timeoutReceiptMode !== "none" &&
        st.watchdog &&
        st.watchdog.turnId === st.activeTurnId &&
        st.watchdog.ownerGen === st.ownerGen &&
        !st.watchdog.pendingFgDelivery &&
        !st.watchdog.activeBgNotifId
    );

    if (canClaimReceiptSlot) {
      const leaseMs = waiter.timeoutReceiptMode === "manual" ? FG_MANUAL_RECEIPT_LEASE_MS : FG_AUTO_RECEIPT_LEASE_MS;
      const batchId = `${INSTANCE_ID}:b${nextBatchSeq++}`;
      const alertId = `${INSTANCE_ID}:a${nextAlertSeq++}`;
      const expiresAtMonoMs = nowMono + leaseMs;
      const expiresAt = Date.now() + leaseMs;
      const alertSnapshot = {
        alertId,
        timeoutReason: payload.timeoutReason,
        turnId: st.activeTurnId,
        ownerGen: st.ownerGen,
        observedAt: payload.observedAt,
        status: payload.status,
        silentSec: payload.silentSec,
        lastActivityTurnId: payload.lastActivityTurnId,
        lastActivityKind: payload.lastActivityKind,
        lastActivityAt: payload.lastActivityAt,
        ...(payload.activeItems ? { activeItems: payload.activeItems } : {}),
        ...(payload.activeItemsTotal !== undefined ? { activeItemsTotal: payload.activeItemsTotal } : {}),
        ...(payload.activeItemsTruncated ? { activeItemsTruncated: true } : {}),
        ...(payload.activeItemsApproximate ? { activeItemsApproximate: true } : {}),
        ...(payload.lastNonRetryableError ? { lastNonRetryableError: payload.lastNonRetryableError } : {}),
      };

      const receipt = {
        batchId,
        alertId,
        threadId: st.threadId,
        turnId: st.activeTurnId,
        ownerGen: st.ownerGen,
        watchdog: st.watchdog,
        alert: alertSnapshot,
        res: waiter.res,
        settled: false,
        timer: null,
        onClose: null,
        onError: null,
      };

      // Claim pendingFgDelivery BEFORE cleanupWaiter so foreground coverage transfers atomically with zero gap
      st.watchdog.pendingFgDelivery = receipt;
      activeBatches.set(batchId, {
        kind: "fg_timeout_receipt",
        batchId,
        instanceId: INSTANCE_ID,
        conversationId: waiter.ownerConversationId || null,
        threadId: st.threadId,
        turnId: st.activeTurnId,
        ownerGen: st.ownerGen,
        alertId,
        expiresAtMonoMs,
        expiresAt,
        receipt,
      });
      payload.ackBatchId = batchId;
      payload.ackExpiresAt = expiresAt;

      cleanupWaiter(st, waiter);

      receipt.onClose = () => {
        if (!receipt.res.writableFinished) {
          settleFgTimeoutReceipt(batchId, "aborted");
        }
      };
      receipt.onError = () => {
        settleFgTimeoutReceipt(batchId, "aborted");
      };
      receipt.res.once("close", receipt.onClose);
      receipt.res.once("error", receipt.onError);
      receipt.timer = setTimeout(() => settleFgTimeoutReceipt(batchId, "expired"), leaseMs);

      waiter.resolve(payload);
      return;
    }

    cleanupWaiter(st, waiter);
    rescheduleBgWatchdog(st);
    waiter.resolve(payload);
    return;
  }

  cleanupWaiter(st, waiter);
  if (isWaiterConnected(waiter)) {
    attachWaitAckBatch(st, payload, rendered, waiter);
  }
  rescheduleBgWatchdog(st);
  waiter.resolve(payload);
}

function pushEvent(threadId, level, kind, turnId, data) {
  markThreadActivity(threadId);
  const st = getThreadState(threadId);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  st.updatedAt = nowMs;
  st.updatedAtIso = nowIso;
  const prevHead = st.nextSeq - 1;
  const ev = {
    seq: st.nextSeq++,
    ts: nowIso,
    tsMs: nowMs,
    level,
    kind,
    turnId: turnId || st.activeTurnId || st.lastTurnId || null,
    data,
  };
  st.events.push(ev);
  if (st.events.length > MAX_MEM_EVENTS) {
    st.events.splice(0, st.events.length - MAX_MEM_EVENTS);
  }
  appendThreadLog(st, { kind: `event:${kind}`, level, turnId: ev.turnId, data });

  // Strict subagent notification isolation (P0 #3):
  // Keep transcript/event log persistence for offline sidecar rendering, but NEVER enqueue
  // Hook/Inbox notifications, wake waiters, arm watchdogs, or flip conversation flags.
  if (st.isSubagent) {
    return ev;
  }

  // R6 P1 #1: Gate Hook notification enqueueing on verified root identity so provisional observation-only roots
  // NEVER enter the shared Hook/Inbox queue or evict verified-root notifications at MAX_GLOBAL_NOTIFS!
  const isProvisionalRoot = threadIdentities.get(threadId)?.sourceVerified === false;
  // Invariant 1: ALWAYS record target critical notifications first, even when eligible waiters exist
  if (!isProvisionalRoot && level === "critical" && HOOK_NOTIFICATION_KINDS.has(kind)) {
    enqueueHookNotification(st, ev);
  }

  // If any ahead-of-head waiter just caught up with nextSeq - 1, re-evaluate background coverage
  let coverageChanged = false;
  for (const w of st.waiters) {
    if (w.afterSeq > prevHead && w.afterSeq <= ev.seq) {
      coverageChanged = true;
      break;
    }
  }

  for (const waiter of Array.from(st.waiters)) {
    if (ev.seq <= waiter.afterSeq) continue;
    if (!levelMatches(ev.level, waiter.eventsFilter)) continue;

    if (ev.level === "critical") {
      resolveWaiter(st, waiter, false);
    } else if (!waiter.coalesceTimer) {
      waiter.coalesceTimer = setTimeout(() => resolveWaiter(st, waiter, false), COALESCE_MS);
    }
  }

  if (coverageChanged) {
    rescheduleBgWatchdog(st);
  }

  if (st.ownerConversationId && (level === "critical" || kind === "turn_started")) {
    refreshConversationFlags(st.ownerConversationId);
  }
  return ev;
}

function prunePendingRequestsForThread(threadId, turnId = null) {
  let removed = false;
  for (const [reqId, r] of pendingServerRequests.entries()) {
    if (r.threadId !== threadId) continue;
    // Exact turnId match when turnId is specified; never delete turnId-less entries under a specific turnId
    if (turnId !== null && r.turnId !== turnId) continue;
    r.retired = true;
    pendingServerRequests.delete(reqId);
    if (r.upstreamEntry) {
      finalizeUpstreamRequest(r.upstreamEntry, "finished");
    }
    removed = true;
  }
  if (removed) {
    const st = threads.get(threadId);
    if (st?.ownerConversationId) refreshConversationFlags(st.ownerConversationId);
  }
}

function buildCancelReplyForRequest(entry, reasonText = "Turn superseded or stale request rejected") {
  if (entry.method === "item/commandExecution/requestApproval" || entry.method === "item/fileChange/requestApproval") {
    return { result: buildServerRequestResponse(entry, { decision: "cancel" }) };
  }
  if (entry.method === "applyPatchApproval" || entry.method === "execCommandApproval") {
    return { result: buildServerRequestResponse(entry, { decision: "cancel" }) };
  }
  if (entry.method === "item/permissions/requestApproval") {
    return { result: buildServerRequestResponse(entry, { decision: "cancel", scope: "turn" }) };
  }
  if (entry.method === "item/tool/call") {
    return {
      result: {
        success: false,
        contentItems: [{ type: "inputText", text: reasonText }],
      },
    };
  }
  return { error: { code: -32000, message: reasonText } };
}

function handleAppServerWriteFailure(reason, connGen = codexConnGen) {
  logDaemon(`App-server bounded write failed: ${reason}`);
  failAllPendingAndWaiters(reason, { connGen });
  try {
    codexProc?.kill();
  } catch {}
  if (!shuttingDown) {
    setTimeout(() => cleanupAndExit(1), 150);
  }
}

function sendJsonRpcBounded(payload, timeoutMs = CANCEL_WRITE_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const err = new Error(`App-server stdin write timeout (${timeoutMs}ms)`);
      err.code = "WRITE_TIMEOUT";
      reject(err);
    }, timeoutMs);
    sendJsonRpcAsync(payload)
      .then(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      })
      .catch((err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
  });
}

function sendRawUpstreamReplyOnce(upstreamEntry, payload, label = "reply") {
  if (!upstreamEntry) return false;
  if (upstreamEntry.replyClaimed || upstreamEntry.state === "resolved" || upstreamEntry.state === "finished") {
    return false;
  }
  upstreamEntry.replyClaimed = true;
  upstreamEntry.state = "reply_claimed";
  if (upstreamEntry.timer) {
    clearTimeout(upstreamEntry.timer);
    upstreamEntry.timer = null;
  }
  if (upstreamEntry.pendingEntry) {
    upstreamEntry.pendingEntry.replyClaimed = true;
  }
  const capturedEntry = upstreamEntry;
  const capturedConnGen = upstreamEntry.connGen;
  sendJsonRpcBounded(payload, CANCEL_WRITE_TIMEOUT_MS)
    .then(() => {
      finalizeUpstreamRequest(capturedEntry, "finished");
    })
    .catch((e) => {
      finalizeUpstreamRequest(capturedEntry, "finished");
      // Bounded write failure/timeout with uncertain delivery: fail connection rather than risking duplicate reply
      if (capturedConnGen === codexConnGen && codexReady && !shuttingDown) {
        handleAppServerWriteFailure(`Failed to send ${label} rpcId=${capturedEntry.rpcId}: ${e.message}`, capturedConnGen);
      } else {
        logDaemon(`Failed to send ${label} rpcId=${capturedEntry.rpcId}: ${e.message}`);
      }
    });
  return true;
}

function sendCancelReplyOnce(entry, reasonText) {
  const upstream = entry?.upstreamEntry || (entry?.reqKey ? entry : null);
  if (upstream) {
    const reply = buildCancelReplyForRequest(entry, reasonText);
    const payload = reply.error
      ? { jsonrpc: "2.0", id: entry.rpcId, error: reply.error }
      : { jsonrpc: "2.0", id: entry.rpcId, result: reply.result };
    return sendRawUpstreamReplyOnce(upstream, payload, "cancel reply");
  }
  if (entry.replyClaimed) return false;
  entry.replyClaimed = true;
  const reply = buildCancelReplyForRequest(entry, reasonText);
  const payload = reply.error
    ? { jsonrpc: "2.0", id: entry.rpcId, error: reply.error }
    : { jsonrpc: "2.0", id: entry.rpcId, result: reply.result };
  const capturedConnGen = codexConnGen;
  sendJsonRpcBounded(payload, CANCEL_WRITE_TIMEOUT_MS).catch((e) => {
    if (capturedConnGen === codexConnGen && codexReady && !shuttingDown) {
      handleAppServerWriteFailure(`Failed to send cancel reply rpcId=${entry.rpcId}: ${e.message}`, capturedConnGen);
    } else {
      logDaemon(`Failed to send cancel reply rpcId=${entry.rpcId}: ${e.message}`);
    }
  });
  return true;
}

function retirePendingRequestsForTurn(threadId, turnId, reason = "superseded_by_new_turn") {
  let removed = false;
  const st = threads.get(threadId);
  for (const [reqId, entry] of Array.from(pendingServerRequests.entries())) {
    if (entry.threadId !== threadId) continue;
    if (turnId !== null && entry.turnId !== turnId) continue;
    entry.retired = true;
    pendingServerRequests.delete(reqId);
    removed = true;
    // Respect single-reply authority: never send a second JSON-RPC reply if /respond already claimed it
    if (!entry.replyClaimed && !entry.submitting) {
      sendCancelReplyOnce(entry, `Request retired (${reason})`);
    }
    if (st) {
      appendThreadLog(st, { kind: "server_request_retired", reqId, rpcId: entry.rpcId, turnId: entry.turnId, reason });
    }
  }
  if (removed && st?.ownerConversationId) {
    refreshConversationFlags(st.ownerConversationId);
  }
}

function listPendingRequests(threadId = null) {
  const out = [];
  for (const r of pendingServerRequests.values()) {
    if (r.retired) continue;
    if (threadId && r.threadId !== threadId) continue;
    out.push({
      reqId: r.reqId,
      method: r.method,
      threadId: r.threadId,
      turnId: r.turnId,
      ownerGen: r.ownerGen,
      isBlocking: r.isBlocking !== false,
      inboxRead: Boolean(r.inboxRead),
      submitting: Boolean(r.submitting),
      createdAt: r.createdAt,
      params: r.params,
      preview: r.preview || undefined,
      supervisorMessage: r.supervisorMessage || undefined,
    });
  }
  return out;
}

function listPendingRequestsForTurn(threadId, turnId = null) {
  return listPendingRequests(threadId).filter((r) => {
    if (!turnId) return true;
    return !r.turnId || r.turnId === turnId;
  });
}

function listBlockingPendingRequestsForTurn(threadId, turnId = null) {
  return listPendingRequestsForTurn(threadId, turnId).filter((r) => r.isBlocking !== false);
}

function buildPanelLiveSummary(st) {
  const nowMono = performance.now();
  const diag = buildWatchdogDiagnostics(st, nowMono);
  return {
    threadId: st.threadId,
    isSubagent: Boolean(st.isSubagent),
    ...(threadIdentities.get(st.threadId)?.sourceVerified === false ? { sourceVerified: false } : {}),
    ...(st.isSubagent
      ? {
          parentThreadId: st.parentThreadId || null,
          rootParentThreadId: st.rootParentThreadId || st.parentThreadId || null,
          depth: st.depth || 1,
          agentPath: st.agentPath || null,
          agentNickname: st.agentNickname || null,
          agentRole: st.agentRole || null,
          subagentKind: st.subagentKind || "thread_spawn",
        }
      : {}),
    ...(st.observationIncomplete ? { observationIncomplete: true } : {}),
    ...(st.hasUnobservedActiveTurn ? { hasUnobservedActiveTurn: true } : {}),
    name: st.name,
    cwd: st.cwd,
    model: st.model,
    ...tierFields(st),
    effort: st.effort,
    ...(st.activeTurnId
      ? { activeTurnModel: st.activeTurnModel, activeTurnEffort: st.activeTurnEffort,
          activeTurnServiceTier: st.activeTurnServiceTier, activeTurnServiceTierName: st.activeTurnServiceTierName }
      : {}),
    sandbox: st.sandbox,
    approvalPolicy: st.approvalPolicy,
    status: st.status,
    activeTurnId: st.activeTurnId,
    lastTurnId: st.lastTurnId,
    lastActivityAt: diag.lastActivityAt,
    ...(diag.activeItems ? { activeItems: diag.activeItems } : {}),
    ...(diag.activeItemsTotal !== undefined ? { activeItemsTotal: diag.activeItemsTotal } : {}),
    lastError: st.lastError,
    inFlightDraft: st.deltaBuffers.size > 0
      ? truncateText(Array.from(st.deltaBuffers.values()).join("\n"), 500)
      : "",
    inFlightDraftItemIds: st.deltaBuffers.size > 0
      ? Array.from(st.deltaBuffers.keys())
      : [],
    updatedAt: st.updatedAtIso || new Date(st.updatedAt || Date.now()).toISOString(),
  };
}

function buildCompactSummary(st) {
  const nowMono = performance.now();
  const diag = buildWatchdogDiagnostics(st, nowMono);
  return {
    threadId: st.threadId,
    ownerConversationId: st.ownerConversationId,
    ownerGen: st.ownerGen,
    serviceTier: st.serviceTier ?? null, serviceTierName: st.serviceTierName ?? null,
    isSubagent: Boolean(st.isSubagent),
    ...(threadIdentities.get(st.threadId)?.sourceVerified === false ? { sourceVerified: false } : {}),
    ...(st.isSubagent
      ? {
          parentThreadId: st.parentThreadId || null,
          rootParentThreadId: st.rootParentThreadId || st.parentThreadId || null,
          depth: st.depth || 1,
          agentPath: st.agentPath || null,
          agentNickname: st.agentNickname || null,
          agentRole: st.agentRole || null,
          subagentKind: st.subagentKind || "thread_spawn",
        }
      : {}),
    ...(st.observationIncomplete ? { observationIncomplete: true } : {}),
    ...(st.hasUnobservedActiveTurn ? { hasUnobservedActiveTurn: true } : {}),
    name: st.name,
    cwd: st.cwd,
    model: st.model,
    effort: st.effort,
    ...(st.activeTurnId
      ? { activeTurnModel: st.activeTurnModel, activeTurnEffort: st.activeTurnEffort,
          activeTurnServiceTier: st.activeTurnServiceTier, activeTurnServiceTierName: st.activeTurnServiceTierName }
      : {}),
    sandbox: st.sandbox,
    approvalPolicy: st.approvalPolicy,
    status: st.status,
    activeTurnId: st.activeTurnId,
    lastTurnId: st.lastTurnId,
    silentSec: diag.silentSec,
    lastActivityTurnId: diag.lastActivityTurnId,
    lastActivityKind: diag.lastActivityKind,
    lastActivityAt: diag.lastActivityAt,
    ...(diag.activeItems ? { activeItems: diag.activeItems } : {}),
    ...(diag.activeItemsTotal !== undefined ? { activeItemsTotal: diag.activeItemsTotal } : {}),
    ...(diag.activeItemsTruncated ? { activeItemsTruncated: true } : {}),
    ...(diag.activeItemsApproximate ? { activeItemsApproximate: true } : {}),
    ...(diag.lastNonRetryableError ? { lastNonRetryableError: diag.lastNonRetryableError } : {}),
    lastError: st.lastError,
    lastMessage: truncateText(st.lastMessage, 800),
    inFlightDraft: st.deltaBuffers.size > 0
      ? truncateText(Array.from(st.deltaBuffers.values()).join("\n"), 500)
      : "",
    inFlightDraftItemIds: st.deltaBuffers.size > 0
      ? Array.from(st.deltaBuffers.keys())
      : [],
    turnFiles: Array.from(st.turnFiles),
    turnCommandsCount: st.turnCommands.length,
    recentCommands: st.turnCommands.slice(-5),
    lastPlan: st.lastPlan,
    lastDiffStats: st.lastDiffStats,
    lastTokenUsage: st.turnTokenUsage || st.lastTokenUsage,
    unackedNotificationsCount: st.hookNotifications.filter((n) => n.ownerGen === st.ownerGen && !n.retired).length,
    unreportedOverflowCount: Math.max(0, st.overflowTotal - st.overflowAckedThrough),
    nextCursor: formatCursor(st.nextSeq - 1),
    updatedAt: st.updatedAtIso || new Date(st.updatedAt || Date.now()).toISOString(),
    logPath: st.logPath,
  };
}

function buildReadOnlyThreadStatus(threadId) {
  const live = threads.get(threadId);
  if (live) {
    return {
      instanceId: INSTANCE_ID,
      found: true,
      summary: buildCompactSummary(live),
      pendingRequests: listPendingRequests(threadId),
    };
  }
  const ident = threadIdentities.get(threadId) || null;
  const evMeta = evictedThreadMeta.get(threadId) || null;
  const coldRec = coldEvictedThreads.get(threadId) || null;
  const owner = threadOwners.get(threadId) || null;
  const logPath = path.join(LOGS_DIR, `${threadId.replace(/[^a-zA-Z0-9_-]/g, "_")}.jsonl`);
  if (ident && (ident.kind === "managed_root" || ident.kind === "managed_subagent")) {
    const isSub = ident.kind === "managed_subagent";
    return {
      instanceId: INSTANCE_ID,
      found: true,
      evicted: true,
      ...(coldRec ? { coldEvicted: true } : {}),
      summary: {
        threadId,
        ownerConversationId: isSub ? null : (owner?.ownerConversationId ?? null),
        ownerGen: isSub ? 0 : (owner?.ownerGen ?? 0),
        isSubagent: isSub,
        ...(isSub
          ? {
              parentThreadId: ident.parentThreadId || null,
              rootParentThreadId: ident.rootParentThreadId || ident.parentThreadId || null,
              depth: ident.depth || 1,
              agentPath: ident.agentPath || null,
              agentNickname: ident.agentNickname || null,
              agentRole: ident.agentRole || null,
              subagentKind: ident.subagentKind || "thread_spawn",
            }
          : {}),
        name: ident.name ?? evMeta?.name ?? null,
        cwd: ident.cwd ?? evMeta?.cwd ?? null,
        serviceTier: (Object.hasOwn(ident, "serviceTier") ? ident.serviceTier : evMeta?.serviceTier) ?? null,
        model: ident.model ?? evMeta?.model ?? null,
        effort: ident.effort ?? evMeta?.effort ?? null,
        sandbox: ident.sandbox ?? null,
        approvalPolicy: ident.approvalPolicy ?? null,
        status: evMeta?.status === "error" ? "error" : "idle",
        activeTurnId: null,
        lastTurnId: evMeta?.lastTurnId ?? null,
        silentSec: null,
        lastActivityTurnId: null,
        lastActivityKind: null,
        lastActivityAt: null,
        lastError: null,
        lastMessage: "",
        inFlightDraft: "",
        inFlightDraftItemIds: [],
        turnFiles: [],
        turnCommandsCount: 0,
        recentCommands: [],
        lastPlan: null,
        lastDiffStats: null,
        lastTokenUsage: null,
        unackedNotificationsCount: 0,
        unreportedOverflowCount: 0,
        nextCursor: formatCursor((evMeta?.nextSeq || coldRec?.minNextSeq || 1) - 1),
        updatedAt: evMeta?.updatedAtIso || ident.updatedAtIso || null,
        logPath,
      },
      pendingRequests: [],
    };
  }
  return {
    instanceId: INSTANCE_ID,
    found: false,
    summary: {
      threadId,
      ownerConversationId: null,
      ownerGen: 0,
      isSubagent: false,
      name: null,
      cwd: null,
      model: null,
      effort: null,
      sandbox: null,
      approvalPolicy: null,
      status: "idle",
      activeTurnId: null,
      lastTurnId: null,
      silentSec: null,
      lastActivityTurnId: null,
      lastActivityKind: null,
      lastActivityAt: null,
      lastError: null,
      lastMessage: "",
      inFlightDraft: "",
      inFlightDraftItemIds: [],
      turnFiles: [],
      turnCommandsCount: 0,
      recentCommands: [],
      lastPlan: null,
      lastDiffStats: null,
      lastTokenUsage: null,
      unackedNotificationsCount: 0,
      unreportedOverflowCount: 0,
      nextCursor: formatCursor(0),
      updatedAt: null,
      logPath,
    },
    pendingRequests: [],
  };
}

// ---------- Codex App-Server Connection ----------
function sendJsonRpcAsync(obj) {
  return new Promise((resolve, reject) => {
    if (!codexProc || !codexProc.stdin || codexProc.killed || codexProc.stdin.destroyed || !codexProc.stdin.writable) {
      const err = new Error("codex app-server stdin is not writable");
      err.beforeWrite = true;
      return reject(err);
    }
    let line;
    try {
      line = JSON.stringify(obj) + "\n";
    } catch (err) {
      err.beforeWrite = true;
      return reject(err);
    }
    try {
      codexProc.stdin.write(line, "utf8", (err) => {
        if (err) reject(err);
        else resolve();
      });
    } catch (err) {
      reject(err);
    }
  });
}

function rpcCall(method, params, timeoutMs = 30000, onLate) {
  const id = rpcNextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingRpc.delete(id);
      if (onLate) lateRpcTrackers.set(id, onLate);
      const err = new Error(`RPC timeout (${timeoutMs}ms) on ${method}`);
      err.code = "RPC_TIMEOUT";
      reject(err);
    }, timeoutMs);
    pendingRpc.set(id, {
      resolve: (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      reject: (err) => {
        clearTimeout(timer);
        reject(err);
      },
    });
    sendJsonRpcAsync({ jsonrpc: "2.0", id, method, params }).catch((e) => {
      clearTimeout(timer);
      if (pendingRpc.has(id)) {
        pendingRpc.delete(id);
        if (!e.beforeWrite) {
          e.outcomeUnknown = true;
          if (onLate) lateRpcTrackers.set(id, onLate);
        }
        reject(e);
      }
    });
  });
}

function summarizeFileChanges(changes) {
  if (!Array.isArray(changes)) return { items: [], total: 0 };
  return {
    total: changes.length,
    items: changes.slice(0, 20).map((ch) => ({
      path: ch.path || ch.filePath || ch.newPath || ch.oldPath || null,
      kind: ch.kind || null,
      diffPreview: typeof ch.diff === "string" ? truncateText(ch.diff, 600) : undefined,
    })),
  };
}

function trackRecentFile(st, fp) {
  st.recentFiles.add(fp);
  if (st.recentFiles.size > 200) {
    const first = st.recentFiles.values().next().value;
    st.recentFiles.delete(first);
  }
}

function isTurnEndedOrSuperseded(st, turnId) {
  if (!st || !turnId) return false;
  return st.completedTurnIds.has(turnId) || st.supersededTurnIds.has(turnId);
}

function isCurrentTurnNotification(st, msgTurnId) {
  if (!st || !msgTurnId || !st.activeTurnId) return false;
  if (isTurnEndedOrSuperseded(st, msgTurnId)) return false;
  return msgTurnId === st.activeTurnId;
}

function ensureTurnStarted(st, turnId, { source = "notification", emitEvent = false, expectedEpoch = null } = {}) {
  if (!st) return false;
  if (!turnId) {
    if (st.activeTurnId) {
      logDaemon(`Ignoring turn start without turnId while activeTurnId=${st.activeTurnId} (source=${source})`);
    }
    return false;
  }
  if (isTurnEndedOrSuperseded(st, turnId)) {
    return false;
  }
  if (st.activeTurnId === turnId) {
    if (emitEvent && !st.turnStartedEventEmitted.has(turnId)) {
      addBoundedSet(st.turnStartedEventEmitted, turnId, MAX_TURN_HISTORY);
      pushEvent(st.threadId, "info", "turn_started", turnId, { turnId });
    }
    return true;
  }
  // Never allow already-seen old turn notifications or server requests to resurrect a turn even when activeTurnId === null
  if ((source === "notification" || source === "server_request") && st.startedTurnIds.has(turnId)) {
    return false;
  }
  // Always enforce captured epoch for non-matching RPC turn/start results (even when activeTurnId === null)
  if (source === "rpc" && expectedEpoch !== null && st.turnEpoch !== expectedEpoch) {
    return false;
  }
  if (st.activeTurnId && st.activeTurnId !== turnId) {
    if (source === "server_request") {
      return false;
    }
    const oldTurnId = st.activeTurnId;
    addBoundedSet(st.supersededTurnIds, oldTurnId, MAX_TURN_HISTORY);
    retirePendingRequestsForTurn(st.threadId, oldTurnId, "superseded_by_new_turn");
    retireTurnWatchdogNotifs(st, oldTurnId, Date.now(), performance.now(), { reschedule: false });
    cancelWatchdogTimers(st, "cancelled", { reschedule: false });
  }

  st.turnEpoch += 1;
  addBoundedSet(st.startedTurnIds, turnId, MAX_TURN_HISTORY);
  st.activeTurnId = turnId;
  const inherited = !st.hasUnobservedActiveTurn && st.pendingTierInvalidatingOps.size === 0;
  const tier = inherited ? inheritedTierFields(st) : {};
  const rec = st.turnConfigById.get(turnId) || { model: st.model, effort: st.effort,
    serviceTier: tier.serviceTier ?? null, serviceTierName: tier.serviceTierName ?? null,
    requestedServiceTier: null, reportedModel: false, reportedEffort: false, reportedServiceTier: false };
  rec.serviceTierConfirmed = rec.serviceTier !== null;
  setBoundedMap(st.turnConfigById, turnId, rec, MAX_TURN_HISTORY);
  st.activeTurnServiceTier = rec.serviceTier;
  st.activeTurnServiceTierName = rec.serviceTierName;
  st.activeTurnReportedServiceTier = rec.reportedServiceTier;
  st.activeTurnModel = st.model;
  st.activeTurnEffort = st.effort;
  st.activeTurnReportedModel = false;
  st.activeTurnReportedEffort = false;
  st.hasUnobservedActiveTurn = false;
  st.lastTurnId = turnId;
  st.status = "running";
  st.lastError = null;
  st.lastMessage = "";
  st.lastMessageTurnId = turnId;
  st.lastPhase = null;
  st.turnTokenUsage = null;
  st.deltaBuffers.clear();
  st.pendingFileChanges.clear();
  st.turnFiles.clear();
  st.turnCommands = [];
  clearTurnActivityContainers(st);
  resetWatchdogState(st, "cancelled", { reschedule: false });

  const nowMono = performance.now();
  st.lastProgressKind = "turn/started";
  onTurnEnteredRunning(st, nowMono, { creditContact: true });

  if (emitEvent && !st.turnStartedEventEmitted.has(turnId)) {
    addBoundedSet(st.turnStartedEventEmitted, turnId, MAX_TURN_HISTORY);
    pushEvent(st.threadId, "info", "turn_started", turnId, { turnId });
  }
  return true;
}

// ---------- Thread Admission, Pending Event Buffer & Subagent Lifecycle ----------
function clearPendingBufferTimer(buf) {
  if (buf?.timer) {
    clearTimeout(buf.timer);
    buf.timer = null;
  }
}

function estimatePayloadBytes(obj) {
  try {
    return Buffer.byteLength(JSON.stringify(obj), "utf8");
  } catch {
    return 256;
  }
}

function trimThreadSnapshot(th) {
  if (!th || typeof th !== "object") return null;
  return {
    id: typeof th.id === "string" ? th.id.slice(0, 128) : null,
    cwd: typeof th.cwd === "string" ? th.cwd.slice(0, 512) : null,
    model: typeof th.model === "string" ? th.model.slice(0, 128) : null,
    name: typeof th.name === "string" ? th.name.slice(0, 256) : null,
    status: th.status?.type ? { type: String(th.status.type).slice(0, 64) } : null,
  };
}

function setPendingBufferMetadata(buf, parsedSource, rawThread) {
  if (!buf) return false;
  const snap = trimThreadSnapshot(rawThread);
  const prevBytes = buf.metaBytes || 0;
  const nextBytes = estimatePayloadBytes({ sourceHint: parsedSource, threadSnapshot: snap });
  const nextBufBytes = Math.max(0, buf.bytes - prevBytes) + nextBytes;
  const nextTotalBytes = Math.max(0, pendingBufferTotalBytes - prevBytes) + nextBytes;
  // Enforce per-thread and global byte budgets BEFORE storing metadata
  if (nextBufBytes > PENDING_BUF_MAX_BYTES_PER_THREAD || nextTotalBytes > PENDING_BUF_MAX_TOTAL_BYTES) {
    return false;
  }
  buf.sourceHint = parsedSource;
  buf.threadSnapshot = snap;
  buf.metaBytes = nextBytes;
  buf.bytes = nextBufBytes;
  pendingBufferTotalBytes = nextTotalBytes;
  return true;
}

function recordAdmissionDroppedLifecycle(threadId) {
  if (!threadId) return;
  admissionDroppedLifecycle.set(threadId, Date.now());
  if (admissionDroppedLifecycle.size > 1000) {
    const oldest = admissionDroppedLifecycle.keys().next().value;
    admissionDroppedLifecycle.delete(oldest);
  }
}

function consumeAdmissionDroppedLifecycle(threadId) {
  const ts = admissionDroppedLifecycle.get(threadId);
  if (ts === undefined) return false;
  admissionDroppedLifecycle.delete(threadId);
  return Date.now() - ts < 120_000;
}

function getOrCreatePendingBuffer(threadId, { forResume = false } = {}) {
  let buf = pendingThreadBuffers.get(threadId);
  if (!buf) {
    if (pendingThreadBuffers.size >= PENDING_BUF_MAX_THREADS) {
      let evicted = false;
      for (const [oldTid, oldBuf] of pendingThreadBuffers.entries()) {
        if (oldBuf.reservedByResume) continue;
        discardPendingBuffer(oldTid, "buffer_capacity_evicted");
        evicted = true;
        break;
      }
      if (!evicted) {
        if (forResume) {
          const err = new Error("Pending thread admission buffer is at capacity; retry resume shortly.");
          err.statusCode = 503;
          throw err;
        }
        return null;
      }
    }
    buf = {
      threadId,
      items: [],
      bytes: 0,
      metaBytes: 0,
      createdAt: Date.now(),
      droppedTurnLifecycle: false,
      timer: null,
      sourceHint: null,
      threadSnapshot: null,
      reservedByResume: false,
    };
    buf.timer = setTimeout(() => {
      if (pendingThreadBuffers.get(threadId) !== buf) return;
      if (buf.reservedByResume) {
        return;
      }
      discardPendingBuffer(threadId, "pending_buffer_ttl_expired");
    }, PENDING_BUF_TTL_MS);
    buf.timer.unref?.();
    pendingThreadBuffers.set(threadId, buf);
  }
  return buf;
}

function discardPendingBuffer(threadId, reason = "ignored") {
  const buf = pendingThreadBuffers.get(threadId);
  if (!buf) return;
  clearPendingBufferTimer(buf);
  pendingBufferTotalBytes = Math.max(0, pendingBufferTotalBytes - buf.bytes);
  pendingThreadBuffers.delete(threadId);

  const isLossReason = reason === "buffer_capacity_evicted" || reason === "pending_buffer_ttl_expired";
  if (isLossReason) {
    const hadLifecycle =
      buf.droppedTurnLifecycle ||
      buf.items.some(
        (it) =>
          it.kind === "notification" &&
          (it.msg?.method === "turn/started" || it.msg?.method === "turn/completed")
      );
    if (hadLifecycle) {
      recordAdmissionDroppedLifecycle(threadId);
    }
  }

  for (const item of buf.items) {
    if (item.kind === "request" && item.upstreamEntry) {
      sendCancelReplyOnce(item.upstreamEntry, `Thread request rejected (${reason})`);
    }
  }
}

function enqueuePendingItem(threadId, item) {
  const isTurnLifecycle =
    item.kind === "notification" &&
    (item.msg?.method === "turn/started" || item.msg?.method === "turn/completed");
  const buf = getOrCreatePendingBuffer(threadId);
  if (!buf) {
    if (isTurnLifecycle) recordAdmissionDroppedLifecycle(threadId);
    if (item.kind === "request" && item.upstreamEntry) {
      sendCancelReplyOnce(item.upstreamEntry, "Pending thread buffer full");
    }
    return false;
  }
  const itemBytes = estimatePayloadBytes(item.msg || {});
  if (
    buf.items.length >= PENDING_BUF_MAX_ITEMS_PER_THREAD ||
    buf.bytes + itemBytes > PENDING_BUF_MAX_BYTES_PER_THREAD ||
    pendingBufferTotalBytes + itemBytes > PENDING_BUF_MAX_TOTAL_BYTES
  ) {
    if (isTurnLifecycle) {
      buf.droppedTurnLifecycle = true;
    }
    if (item.kind === "request" && item.upstreamEntry) {
      sendCancelReplyOnce(item.upstreamEntry, "Pending thread buffer overflow");
    }
    return false;
  }
  buf.items.push(item);
  buf.bytes += itemBytes;
  pendingBufferTotalBytes += itemBytes;
  return true;
}

function resolveManagedRootForChild(parentThreadId, childThreadId = null) {
  if (!parentThreadId || typeof parentThreadId !== "string") return { status: "ignored" };
  const visited = new Set();
  if (childThreadId) visited.add(childThreadId);
  let curr = parentThreadId;
  let depth = 1;
  while (curr && depth <= MAX_SUBAGENT_DEPTH) {
    if (visited.has(curr)) return { status: "ignored" }; // cycle detected
    visited.add(curr);
    const ident = threadIdentities.get(curr);
    if (ident) {
      if (ident.kind === "managed_root") {
        // R5 P1 #1: Defer descendant attachment while root identity is still provisional (unverified source)
        if (ident.sourceVerified === false) {
          return { status: "pending" };
        }
        return { status: "managed", rootParentThreadId: curr, depth };
      }
      if (ident.kind === "managed_subagent") {
        if (ident.rootParentThreadId) {
          const rootIdent = threadIdentities.get(ident.rootParentThreadId);
          if (rootIdent?.kind === "managed_root" && rootIdent.sourceVerified !== false) {
            const totalDepth = (ident.depth || 1) + depth;
            if (totalDepth > MAX_SUBAGENT_DEPTH) return { status: "ignored" };
            return { status: "managed", rootParentThreadId: ident.rootParentThreadId, depth: totalDepth };
          }
        }
        curr = ident.parentThreadId;
        depth += 1;
        continue;
      }
      if (ident.kind === "ignored") {
        return { status: "ignored" };
      }
    }
    const hint = subagentSpawnHints.get(curr);
    if (hint?.parentThreadId) {
      curr = hint.parentThreadId;
      depth += 1;
      continue;
    }
    const pbuf = pendingThreadBuffers.get(curr);
    if (pbuf?.sourceHint?.kind === "subagent_spawn" && pbuf.sourceHint.parentThreadId) {
      curr = pbuf.sourceHint.parentThreadId;
      depth += 1;
      continue;
    }
    if (pbuf?.sourceHint?.kind === "internal_ignored") {
      return { status: "ignored" };
    }
    // Parent not yet known/committed
    return { status: "pending" };
  }
  return { status: "ignored" };
}

function recordSubagentPromptOnce(st, hint) {
  if (!st || !hint || !hint.prompt) return;
  const dedupKey = `${hint.parentTurnId || ""}:${hint.itemId || ""}:${st.threadId}`;
  if (seenSubagentPrompts.has(dedupKey)) return;
  addBoundedSet(seenSubagentPrompts, dedupKey, MAX_SEEN_SUBAGENT_PROMPTS);
  appendThreadLog(st, {
    kind: "subagent_prompt",
    parentThreadId: hint.parentThreadId || st.parentThreadId || null,
    parentTurnId: hint.parentTurnId || null,
    itemId: hint.itemId || null,
    model: hint.model || st.model || null,
    effort: hint.effort || st.effort || null,
    prompt: hint.prompt,
  });
}

function syncIdentityMetadata(st) {
  const ident = threadIdentities.get(st.threadId);
  if (!ident) return;
  Object.assign(ident, tierFields(st));
  const evicted = evictedThreadMeta.get(st.threadId);
  if (evicted) Object.assign(evicted, { model: st.model, effort: st.effort, ...tierFields(st) });
  if (st.name) ident.name = st.name;
  if (st.cwd) ident.cwd = st.cwd;
  if (st.model) ident.model = st.model;
  if (st.effort !== undefined) ident.effort = st.effort;
  if (st.sandbox) ident.sandbox = st.sandbox;
  if (st.approvalPolicy) ident.approvalPolicy = st.approvalPolicy;
  if (st.agentPath) ident.agentPath = st.agentPath;
  if (st.agentNickname) ident.agentNickname = st.agentNickname;
  if (st.agentRole) ident.agentRole = st.agentRole;
  ident.observationIncomplete = Boolean(st.observationIncomplete);
  ident.updatedAtIso = st.updatedAtIso || new Date().toISOString();
}

function isSubagentOrIgnoredKind(kind) {
  return kind === "managed_subagent" || kind === "unattached_subagent" || kind === "ignored";
}

function recordUnattachedSubagentIdentity(threadId, parentThreadId = null, opts = {}) {
  const existing = threadIdentities.get(threadId);
  if (existing?.kind === "managed_root" || existing?.kind === "managed_subagent") return;
  removeThreadOwnerRecord(threadId);
  // R3 P1 #2: Keep ONLY the minimal exclusion record outside the bounded pendingThreadBuffers byte budget.
  // Optional metadata (agentPath/nickname/role/cwd/model/name) lives strictly in pendingThreadBuffers within budget.
  const safeParent =
    typeof parentThreadId === "string" && parentThreadId.length > 0 && parentThreadId.length <= 128
      ? parentThreadId
      : (existing?.parentThreadId || null);
  threadIdentities.set(threadId, {
    kind: "unattached_subagent",
    parentThreadId: safeParent,
    sourceKind: "subagent:thread_spawn",
  });
  catalogRevision += 1;
  recordPersistedExclusion(threadId, "unattached_subagent", opts);
}

function getThreadRoutingGen(threadId) {
  return threadRoutingGen.get(threadId) || 0;
}

function bumpThreadRoutingGen(threadId) {
  const next = nextRoutingGen++;
  threadRoutingGen.set(threadId, next);
  return next;
}

function appendRevocationLogIfExists(threadId, meta = {}, { onlyExistingFile = false } = {}) {
  try {
    const logPath = path.join(LOGS_DIR, `${threadId.replace(/[^a-zA-Z0-9_-]/g, "_")}.jsonl`);
    const entry = fs.lstatSync(logPath, { throwIfNoEntry: false });
    if (onlyExistingFile) {
      if (!entry || !entry.isFile()) return;
    } else if (!entry && !threads.has(threadId)) {
      return;
    } else if (entry && !entry.isFile()) {
      return;
    }
    fs.mkdirSync(LOGS_DIR, { recursive: true, mode: 0o700 });
    fs.appendFileSync(
      logPath,
      JSON.stringify({ ts: new Date().toISOString(), kind: "thread_meta", action: "revoke_provisional_root", ...meta }) + "\n",
      { encoding: "utf8", mode: 0o600 }
    );
  } catch {}
}

function appendVerifyRootLogIfExists(threadId, sourceKind = "top_level") {
  try {
    const logPath = path.join(LOGS_DIR, `${threadId.replace(/[^a-zA-Z0-9_-]/g, "_")}.jsonl`);
    if (!fs.existsSync(logPath) && !threads.has(threadId)) return;
    fs.mkdirSync(LOGS_DIR, { recursive: true, mode: 0o700 });
    fs.appendFileSync(
      logPath,
      JSON.stringify({
        ts: new Date().toISOString(),
        kind: "thread_meta",
        action: "verify_root",
        classification: "root",
        sourceVerified: true,
        sourceKind,
      }) + "\n",
      { encoding: "utf8", mode: 0o600 }
    );
  } catch {}
}

function reevaluateDescendantsOf(ancestorThreadId, reason = "Ancestor thread reclassified") {
  const affected = new Set([ancestorThreadId]);
  const descendants = [];
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const [tid, ident] of threadIdentities.entries()) {
      if (affected.has(tid)) continue;
      if (ident.kind !== "managed_subagent") continue;
      if (affected.has(ident.parentThreadId) || affected.has(ident.rootParentThreadId)) {
        affected.add(tid);
        descendants.push(tid);
        expanded = true;
      }
    }
  }
  for (const descTid of descendants) {
    const descIdent = threadIdentities.get(descTid);
    if (!descIdent || descIdent.kind !== "managed_subagent") continue;
    const res = resolveManagedRootForChild(descIdent.parentThreadId, descTid);
    if (res.status === "managed") {
      descIdent.rootParentThreadId = res.rootParentThreadId;
      descIdent.depth = res.depth;
      const dst = threads.get(descTid);
      if (dst) {
        dst.rootParentThreadId = res.rootParentThreadId;
        dst.depth = res.depth;
      }
      continue;
    }
    bumpThreadRoutingGen(descTid);
    evictedThreadMeta.delete(descTid);
    coldEvictedThreads.delete(descTid);
    const dst = threads.get(descTid);
    if (dst) {
      retirePendingRequestsForTurn(descTid, null, reason);
      cancelWatchdogTimers(dst, "cancelled", { reschedule: false });
      threads.delete(descTid);
    }
    appendRevocationLogIfExists(descTid, {
      classification: res.status === "ignored" ? "ignored" : "unattached_subagent",
      isSubagent: true,
      parentThreadId: descIdent.parentThreadId || null,
      sourceVerified: true,
    });
    if (res.status === "ignored") {
      markIgnoredIdentity(descTid, "subagent:ancestor_revoked", { writeRevokeLog: false });
      discardPendingBuffer(descTid, "ancestor_revoked");
    } else {
      threadIdentities.delete(descTid);
      recordUnattachedSubagentIdentity(descTid, descIdent.parentThreadId, { writeRevokeLog: false });
    }
  }
}

function revokeProvisionalRootRouting(threadId, reason = "Thread reclassified as non-root") {
  removeThreadOwnerRecord(threadId);
  bumpThreadRoutingGen(threadId);
  evictedThreadMeta.delete(threadId);
  coldEvictedThreads.delete(threadId);
  const st = threads.get(threadId);
  if (!st) return;
  const oldOwner = st.ownerConversationId;
  retirePendingRequestsForTurn(threadId, null, reason);
  cancelWatchdogTimers(st, "cancelled", { reschedule: false });
  st.hookNotifications = [];
  st.overflowTotal = 0;
  st.overflowAckedThrough = 0;
  st.overflowUpdatedAtMs = 0;
  st.ownerConversationId = null;
  st.ownerGen = 0;
  for (const w of Array.from(st.waiters)) {
    cleanupWaiter(st, w);
    try {
      w.resolve({
        wakeup: "turn_error",
        nextCursor: formatCursor(st.nextSeq - 1),
        error: reason,
      });
    } catch {}
  }
  if (oldOwner) refreshConversationFlags(oldOwner);
}

function commitManagedRootIdentity(threadId, meta = {}) {
  const existing = threadIdentities.get(threadId);
  // Hard guard (P0 #1): NEVER overwrite an already-confirmed subagent (managed or unattached) or ignored thread
  if (isSubagentOrIgnoredKind(existing?.kind)) {
    const err = new Error(`Cannot promote confirmed ${existing.kind} thread "${threadId}" to managed_root.`);
    err.statusCode = 409;
    throw err;
  }
  const prev = existing || {};
  const nowIso = new Date().toISOString();
  const sourceVerified =
    meta.sourceVerified !== undefined
      ? Boolean(meta.sourceVerified)
      : prev.sourceVerified !== undefined
      ? Boolean(prev.sourceVerified)
      : true;
  threadIdentities.set(threadId, {
    kind: "managed_root",
    sourceVerified,
    parentThreadId: null,
    rootParentThreadId: null,
    depth: 0,
    agentPath: null,
    agentNickname: null,
    agentRole: null,
    subagentKind: null,
    sourceKind: meta.sourceKind || prev.sourceKind || (sourceVerified ? "top_level" : "unknown"),
    name: meta.name ?? prev.name ?? null,
    cwd: meta.cwd ?? prev.cwd ?? null,
    ...tierFields(prev), ...tierFields(meta),
    model: meta.model ?? prev.model ?? null,
    effort: meta.effort !== undefined ? meta.effort : (prev.effort ?? null),
    sandbox: meta.sandbox ?? prev.sandbox ?? null,
    approvalPolicy: meta.approvalPolicy ?? prev.approvalPolicy ?? null,
    observationIncomplete: Boolean(meta.observationIncomplete ?? prev.observationIncomplete),
    updatedAtIso: nowIso,
  });
  catalogRevision += 1;
  if (sourceVerified !== false) {
    clearPersistedExclusion(threadId);
    persistManagementLineage({ threadId, rootThreadId: threadId, origin: "codex" });
  }
}

function commitManagedSubagent(threadId, meta) {
  const existing = threadIdentities.get(threadId);
  if ((existing?.kind === "managed_root" && existing.sourceVerified !== false) || existing?.kind === "ignored") return null;
  const wasProvisionalRoot = existing?.kind === "managed_root" && existing.sourceVerified === false;
  if (wasProvisionalRoot) {
    revokeProvisionalRootRouting(threadId, "Thread reclassified as subagent_spawn");
  } else {
    removeThreadOwnerRecord(threadId);
  }

  const hint = subagentSpawnHints.get(threadId) || null;
  const buf = pendingThreadBuffers.get(threadId) || null;
  const snap = buf?.threadSnapshot || null;
  const nowIso = new Date().toISOString();

  const parentThreadId = meta.parentThreadId || hint?.parentThreadId || existing?.parentThreadId || null;
  const rootParentThreadId = meta.rootParentThreadId || existing?.rootParentThreadId || parentThreadId;
  const depth = Number.isInteger(meta.depth) ? meta.depth : (existing?.depth || 1);
  const agentPath = meta.agentPath || hint?.agentPath || existing?.agentPath || null;
  const agentNickname = meta.agentNickname || hint?.agentNickname || existing?.agentNickname || null;
  const agentRole = meta.agentRole || hint?.agentRole || existing?.agentRole || null;
  const subagentKind = meta.subagentKind || existing?.subagentKind || "thread_spawn";
  const parentSt = threads.get(parentThreadId) || threads.get(rootParentThreadId) || null;
  const parentIdent = threadIdentities.get(parentThreadId) || threadIdentities.get(rootParentThreadId) || null;
  const cwd = cleanPathPrefix(meta.cwd || snap?.cwd || parentSt?.cwd || parentIdent?.cwd || existing?.cwd || null);
  const model = meta.model || snap?.model || hint?.model || existing?.model || null;
  const effort = meta.effort !== undefined ? meta.effort : (hint?.effort ?? existing?.effort ?? null);
  const labels = formatSubagentLabels({ agentPath, agentNickname, agentRole, subagentKind, threadId });
  const name = meta.name || snap?.name || existing?.name || labels.fullName;

  threadIdentities.set(threadId, {
    kind: "managed_subagent",
    parentThreadId,
    rootParentThreadId,
    depth,
    agentPath,
    agentNickname,
    agentRole,
    subagentKind,
    sourceKind: "subagent:thread_spawn",
    name,
    cwd,
    model,
    effort,
    sandbox: null,
    approvalPolicy: null,
    observationIncomplete: Boolean(buf?.droppedTurnLifecycle || existing?.observationIncomplete),
    updatedAtIso: nowIso,
  });
  catalogRevision += 1;
  clearPersistedExclusion(threadId);
  if (parentThreadId && rootParentThreadId) persistManagementLineage({ threadId, rootThreadId: rootParentThreadId, parentThreadId, origin: "codex" });

  const st = getThreadState(threadId);
  st.isSubagent = true;
  st.ownerConversationId = null;
  st.ownerGen = 0;
  st.parentThreadId = parentThreadId;
  st.rootParentThreadId = rootParentThreadId;
  st.depth = depth;
  st.agentPath = agentPath;
  st.agentNickname = agentNickname;
  st.agentRole = agentRole;
  st.subagentKind = subagentKind;
  if (name) st.name = name;
  if (cwd) st.cwd = cwd;
  writeThreadFields(st, reportedSettings({ ...(model && { model }), ...(effort !== undefined && { effort }) }, st));
  if (buf?.droppedTurnLifecycle) st.observationIncomplete = true;

  // Only write initial thread_meta when transitioning from uncommitted, unattached_subagent, or revoked provisional root
  if (!existing || existing.kind === "unattached_subagent" || wasProvisionalRoot) {
    appendThreadLog(st, {
      kind: "thread_meta",
      action: "subagent_spawn",
      classification: "subagent",
      isSubagent: true,
      parentThreadId: st.parentThreadId,
      rootParentThreadId: st.rootParentThreadId,
      depth: st.depth,
      agentPath: st.agentPath,
      agentNickname: st.agentNickname,
      agentRole: st.agentRole,
      subagentKind: st.subagentKind,
      name: st.name,
      cwd: st.cwd,
      model: st.model,
      effort: st.effort,
    });
  }
  if (hint?.prompt) {
    recordSubagentPromptOnce(st, hint);
  }
  replayPendingBuffer(threadId, st, { upstreamStatusType: snap?.status?.type || null });
  return st;
}

function tryResolvePendingSubagents() {
  let progressed = true;
  let passes = 0;
  while (progressed && passes < MAX_SUBAGENT_DEPTH + 2) {
    progressed = false;
    passes += 1;
    // Check pending buffers AND previously-seen unattached_subagent identities whose parent may now be managed
    for (const [tid, ident] of Array.from(threadIdentities.entries())) {
      if (ident.kind !== "unattached_subagent" || !ident.parentThreadId) continue;
      const res = resolveManagedRootForChild(ident.parentThreadId, tid);
      if (res.status === "managed") {
        // Optional metadata comes strictly from the bounded pendingThreadBuffers entry (if admitted within byte budget)
        const buf = pendingThreadBuffers.get(tid);
        const src = buf?.sourceHint;
        const snap = buf?.threadSnapshot;
        const hint = subagentSpawnHints.get(tid);
        commitManagedSubagent(tid, {
          parentThreadId: ident.parentThreadId,
          rootParentThreadId: res.rootParentThreadId,
          depth: src?.depth ?? res.depth,
          agentPath: src?.agentPath || hint?.agentPath || null,
          agentNickname: src?.agentNickname || hint?.agentNickname || null,
          agentRole: src?.agentRole || hint?.agentRole || null,
          subagentKind: src?.subagentKind || "thread_spawn",
          cwd: snap?.cwd || null,
          model: snap?.model || hint?.model || null,
          effort: hint?.effort,
          name: snap?.name || null,
        });
        progressed = true;
      } else if (res.status === "ignored") {
        markIgnoredIdentity(tid, "subagent:unmanaged_or_cycle");
        discardPendingBuffer(tid, "subagent_unmanaged_or_cycle");
        progressed = true;
      }
    }
    for (const [tid, buf] of Array.from(pendingThreadBuffers.entries())) {
      const existingIdent = threadIdentities.get(tid);
      if (existingIdent && existingIdent.kind !== "unattached_subagent") continue;
      const src = buf.sourceHint;
      const hint = subagentSpawnHints.get(tid);
      const parentId = src?.kind === "subagent_spawn" ? src.parentThreadId : hint?.parentThreadId;
      if (!parentId) continue;
      const res = resolveManagedRootForChild(parentId, tid);
      if (res.status === "managed") {
        commitManagedSubagent(tid, {
          parentThreadId: parentId,
          rootParentThreadId: res.rootParentThreadId,
          depth: src?.depth ?? res.depth,
          agentPath: src?.agentPath || hint?.agentPath || null,
          agentNickname: src?.agentNickname || hint?.agentNickname || null,
          agentRole: src?.agentRole || hint?.agentRole || null,
          subagentKind: src?.subagentKind || "thread_spawn",
          cwd: buf.threadSnapshot?.cwd || null,
          model: buf.threadSnapshot?.model || hint?.model || null,
          effort: hint?.effort,
          name: buf.threadSnapshot?.name || null,
        });
        progressed = true;
      } else if (res.status === "ignored") {
        markIgnoredIdentity(tid, "subagent:unmanaged_or_cycle");
        discardPendingBuffer(tid, "subagent_unmanaged_or_cycle");
        progressed = true;
      }
    }
    // Check spawn hints whose child has not emitted any buffer item yet but parent is managed
    for (const [childId, hint] of Array.from(subagentSpawnHints.entries())) {
      if (threadIdentities.has(childId) || pendingThreadBuffers.has(childId)) continue;
      const res = resolveManagedRootForChild(hint.parentThreadId, childId);
      if (res.status === "managed") {
        commitManagedSubagent(childId, {
          parentThreadId: hint.parentThreadId,
          rootParentThreadId: res.rootParentThreadId,
          depth: res.depth,
          agentPath: hint.agentPath || null,
          agentNickname: hint.agentNickname || null,
          agentRole: hint.agentRole || null,
          subagentKind: "thread_spawn",
          model: hint.model || null,
          effort: hint.effort,
        });
        progressed = true;
      }
    }
  }
}

function replayPendingBuffer(threadId, st, { upstreamStatusType = null } = {}) {
  const droppedAcrossBucket = consumeAdmissionDroppedLifecycle(threadId);
  const buf = pendingThreadBuffers.get(threadId);
  const hadDroppedLifecycle = Boolean(droppedAcrossBucket || buf?.droppedTurnLifecycle);

  if (buf) {
    clearPendingBufferTimer(buf);
    pendingBufferTotalBytes = Math.max(0, pendingBufferTotalBytes - buf.bytes);
    pendingThreadBuffers.delete(threadId);
  }

  if (hadDroppedLifecycle) {
    st.observationIncomplete = true;
    syncIdentityMetadata(st);
    if (upstreamStatusType === "active" && !st.activeTurnId) {
      st.hasUnobservedActiveTurn = true;
    }
  }

  if (buf) {
    for (const item of buf.items) {
      if (item.kind === "notification") {
        processServerNotification(item.msg);
      } else if (item.kind === "request") {
        const u = item.upstreamEntry;
        if (!u || u.state === "resolved" || u.state === "finished" || u.replyClaimed) continue;
        if (u.timer) {
          clearTimeout(u.timer);
          u.timer = null;
        }
        dispatchAdmittedServerRequest(item.msg, u, st);
      }
    }
  }

  if (hadDroppedLifecycle && upstreamStatusType === "active" && !st.activeTurnId) {
    st.hasUnobservedActiveTurn = true;
  }
}

/**
 * Side-effect-free activity view used by /resume claim checks BEFORE committing or replaying buffer.
 * Mirrors real processServerRequest / turn validation so stale-turn approvals or unknown tools
 * NEVER falsely flip a running turn into waiting_input.
 */
function computeBufferedActivityView(threadId, resData, existingSt) {
  const buf = pendingThreadBuffers.get(threadId);
  const evMeta = evictedThreadMeta.get(threadId) || null;
  const coldRec = coldEvictedThreads.get(threadId) || null;
  const upstreamStatus = resData?.thread?.status?.type || null;

  const startedTurnIds = new Set(existingSt?.startedTurnIds || evMeta?.startedTurnIds || coldRec?.startedTurnIds || []);
  const completedTurnIds = new Set(existingSt?.completedTurnIds || evMeta?.completedTurnIds || coldRec?.completedTurnIds || []);
  const supersededTurnIds = new Set(existingSt?.supersededTurnIds || evMeta?.supersededTurnIds || coldRec?.supersededTurnIds || []);

  let activeTurnId = existingSt?.activeTurnId || null;
  let running = existingSt?.status === "running";
  let waitingInput = existingSt?.status === "waiting_input";
  let hasBlockingRequest = existingSt ? listBlockingPendingRequestsForTurn(threadId, existingSt.activeTurnId).length > 0 : false;
  let hasPendingRequest = existingSt ? listPendingRequests(threadId).length > 0 : false;
  let completedObserved = false;
  let indeterminate = Boolean(
    buf?.droppedTurnLifecycle ||
    admissionDroppedLifecycle.has(threadId) ||
    existingSt?.observationIncomplete
  );

  const isProjectedTurnStale = (turnId) => {
    if (!turnId) return true;
    if (completedTurnIds.has(turnId) || supersededTurnIds.has(turnId)) return true;
    if (activeTurnId && turnId !== activeTurnId) return true;
    if (!activeTurnId && startedTurnIds.has(turnId)) return true;
    return false;
  };

  if (buf) {
    for (const item of buf.items) {
      if (item.kind === "notification") {
        const m = item.msg?.method;
        const p = item.msg?.params || {};
        if (m === "turn/started") {
          const tid = p.turn?.id || p.turnId || null;
          if (!tid || completedTurnIds.has(tid) || supersededTurnIds.has(tid)) continue;
          if (activeTurnId && activeTurnId !== tid) {
            supersededTurnIds.add(activeTurnId);
          }
          startedTurnIds.add(tid);
          activeTurnId = tid;
          running = true;
          waitingInput = false;
          hasBlockingRequest = false;
          completedObserved = false;
        } else if (m === "turn/completed") {
          const tid = p.turn?.id || p.turnId || null;
          if (!tid && activeTurnId) continue;
          if (tid && completedTurnIds.has(tid)) continue;
          if (tid) completedTurnIds.add(tid);
          if (tid && supersededTurnIds.has(tid)) continue;
          if (tid && activeTurnId && tid !== activeTurnId) continue;
          activeTurnId = null;
          running = false;
          waitingInput = false;
          hasBlockingRequest = false;
          completedObserved = true;
        } else if (m === "thread/status/changed") {
          const stType = p.status?.type || null;
          if (stType === "active" && !activeTurnId) {
            indeterminate = true;
          }
        }
      } else if (item.kind === "request") {
        const u = item.upstreamEntry;
        if (!u || u.state === "resolved" || u.state === "finished" || u.replyClaimed) continue;
        const m = item.msg?.method;
        const p = item.msg?.params || {};
        if (!SUPPORTED_SERVER_REQUESTS.has(m)) continue;

        if (m === "item/tool/call") {
          if (p.namespace || p.tool !== "message_supervisor") continue;
          const reqTurnId = typeof p.turnId === "string" && p.turnId.trim() ? p.turnId.trim() : null;
          if (!reqTurnId || isProjectedTurnStale(reqTurnId)) continue;
          let args = p.arguments;
          if (typeof args === "string") {
            try { args = JSON.parse(args); } catch { args = null; }
          }
          const isPlainObj = args && typeof args === "object" && !Array.isArray(args);
          const text = isPlainObj && typeof args.message === "string" ? args.message.trim() : "";
          const rawWait = isPlainObj ? args.wait_for_reply : undefined;
          const validWait = rawWait === undefined || typeof rawWait === "boolean";
          if (!isPlainObj || !text || !validWait) continue;
          if (!activeTurnId) {
            startedTurnIds.add(reqTurnId);
            activeTurnId = reqTurnId;
            // Mirror ensureTurnStarted: valid non-blocking tool call on an idle thread starts the turn as running!
            running = true;
            completedObserved = false;
          }
          if (rawWait === true) {
            hasBlockingRequest = true;
            hasPendingRequest = true;
            waitingInput = true;
            running = false;
          }
        } else {
          const isLegacyApproval = m === "applyPatchApproval" || m === "execCommandApproval";
          const reqTurnId = typeof p.turnId === "string" && p.turnId.trim() ? p.turnId.trim() : null;
          if (!reqTurnId && (!isLegacyApproval || !activeTurnId)) continue;
          const effTurnId = reqTurnId || activeTurnId;
          if (isProjectedTurnStale(effTurnId)) continue;
          if (!activeTurnId) {
            startedTurnIds.add(effTurnId);
            activeTurnId = effTurnId;
            // Mirror ensureTurnStarted: valid non-blocking request on an idle thread transitions it to running!
            running = true;
            completedObserved = false;
          }
          hasPendingRequest = true;
          const isBlocking = m === "item/tool/requestUserInput" ? p.isBlocking !== false : true;
          if (isBlocking) {
            hasBlockingRequest = true;
            waitingInput = true;
            running = false;
          }
        }
      }
    }
  }

  if (upstreamStatus === "active" && !running && !waitingInput && !completedObserved) {
    indeterminate = true;
  }

  return {
    running,
    waitingInput,
    hasBlockingRequest,
    hasPendingRequest,
    completedObserved,
    indeterminate,
    activeTurnId,
    upstreamStatus,
  };
}

function handleServerNotification(msg) {
  const method = msg.method;
  const p = msg.params || {};
  const affectedId = p.threadId || p.thread?.id;
  markThreadActivity(affectedId);
  // Metadata notices invalidate the catalog. They do not admit a cold runtime or
  // occupy its activity buffer while the next snapshot verifies the actual value.
  if (method === "thread/name/updated" || method === "thread/unarchived") return;
  if (method === "thread/closed" || method === "thread/archived") {
    if (typeof affectedId !== "string") return;
    const connection = managedCodexStore?.getStatus().appServerConnId;
    const generation = threads.get(affectedId)?.runtimeGeneration;
    if (!managedCodexStore?.getStatus().storeVerified) return;
    void withThreadLock(affectedId, async () => {
      if (connection !== managedCodexStore?.getStatus().appServerConnId) return;
      if (method === "thread/archived") {
        const read = managedCodexStore.readThread(affectedId);
        if (read.rowStatus !== "present" || read.row?.archived !== true) return;
        observeArchivedBindings(managedCodexStore.getStatus(), new Map([[affectedId, read]]));
      }
      if ((await sessionController.loadedThreads()).has(affectedId)) return;
      finalizeRuntimeIfMatch({ appServerConnId: connection, threadId: affectedId, expectedRuntimeGen: generation, archived: method === "thread/archived" });
    }).catch(err => logDaemon(`Session notification recheck: ${err.message}`));
    return;
  }

  // Always handle serverRequest/resolved immediately across BOTH buffered upstreamRequests and active pendingServerRequests
  if (method === "serverRequest/resolved") {
    const reqRpcId = p.requestId;
    const reqKey = makeUpstreamReqKey(codexConnGen, reqRpcId);
    const uEntry = upstreamRequests.get(reqKey);
    if (uEntry && (!p.threadId || !uEntry.threadId || uEntry.threadId === p.threadId)) {
      finalizeUpstreamRequest(uEntry, "resolved");
    } else {
      recordUpstreamReqFinished(codexConnGen, reqRpcId);
    }
    let removedEntry = null;
    for (const [reqId, entry] of pendingServerRequests.entries()) {
      if (entry.rpcId === reqRpcId && (!p.threadId || entry.threadId === p.threadId)) {
        entry.resolvedByServer = true;
        entry.replyClaimed = true;
        pendingServerRequests.delete(reqId);
        if (entry.upstreamEntry) finalizeUpstreamRequest(entry.upstreamEntry, "resolved");
        removedEntry = entry;
        break;
      }
    }
    if (removedEntry) {
      const st = threads.get(removedEntry.threadId);
      if (st) {
        if (
          st.status === "waiting_input" &&
          st.activeTurnId &&
          listBlockingPendingRequestsForTurn(st.threadId, st.activeTurnId).length === 0
        ) {
          st.status = "running";
          const creditContact = Boolean(
            removedEntry.writeConfirmed && removedEntry.turnId && removedEntry.turnId === st.activeTurnId
          );
          st.lastProgressKind = creditContact ? "supervisor:responded" : "serverRequest/resolved";
          onTurnEnteredRunning(st, performance.now(), { creditContact });
        }
        appendThreadLog(st, { kind: "server_request_resolved_by_server", reqId: removedEntry.reqId, rpcId: reqRpcId });
        if (st.ownerConversationId) refreshConversationFlags(st.ownerConversationId);
      }
    }
    return;
  }

  // Extract identity metadata from thread/started IMMEDIATELY before buffering so child threads can unlock
  if (method === "thread/started") {
    const th = p.thread || {};
    const tid = th.id || p.threadId || null;
    if (!tid) return;
    const priorRuntime = threads.get(tid);
    if (priorRuntime) {
      priorRuntime.runtimeGeneration = ++runtimeGeneration;
      priorRuntime.runtimeUnloaded = false;
      priorRuntime.archived = false;
    }
    const parsedSource = parseSessionSource(th.source);
    if (parsedSource.parentThreadId) markThreadActivity(parsedSource.parentThreadId);
    const existingIdent = threadIdentities.get(tid);

    if (parsedSource.kind === "internal_ignored") {
      if (!existingIdent || existingIdent.kind !== "managed_root" || existingIdent.sourceVerified === false) {
        const wasProv = existingIdent?.kind === "managed_root" && existingIdent.sourceVerified === false;
        if (wasProv) {
          revokeProvisionalRootRouting(tid, "Thread reclassified as internal_ignored");
          appendRevocationLogIfExists(tid, {
            classification: "ignored",
            isSubagent: false,
            sourceVerified: true,
            sourceKind: parsedSource.rawKind || "internal",
          });
          threads.delete(tid);
        } else {
          removeThreadOwnerRecord(tid);
        }
        markIgnoredIdentity(tid, parsedSource.rawKind, { writeRevokeLog: !wasProv });
        discardPendingBuffer(tid, "internal_ignored");
        if (wasProv) {
          reevaluateDescendantsOf(tid, "Ancestor reclassified as internal_ignored");
          tryResolvePendingSubagents();
        }
      }
      return;
    }

    if (parsedSource.kind === "subagent_spawn") {
      if (existingIdent?.kind === "managed_root" && existingIdent.sourceVerified !== false) return;
      const revokingProvisionalRoot = existingIdent?.kind === "managed_root" && existingIdent.sourceVerified === false;
      if (existingIdent?.kind === "managed_subagent") {
        const st = threads.get(tid);
        if (st) {
          if (parsedSource.agentPath && !st.agentPath) st.agentPath = parsedSource.agentPath;
          if (parsedSource.agentNickname && !st.agentNickname) st.agentNickname = parsedSource.agentNickname;
          if (parsedSource.agentRole && !st.agentRole) st.agentRole = parsedSource.agentRole;
          if (th.cwd && !st.cwd) st.cwd = cleanPathPrefix(th.cwd);
          if (th.model && !st.model) writeThreadFields(st, { model: th.model });
          syncIdentityMetadata(st);
        }
        return;
      }
      const res = resolveManagedRootForChild(parsedSource.parentThreadId, tid);
      if (res.status === "managed") {
        commitManagedSubagent(tid, {
          parentThreadId: parsedSource.parentThreadId,
          rootParentThreadId: res.rootParentThreadId,
          depth: parsedSource.depth ?? res.depth,
          agentPath: parsedSource.agentPath,
          agentNickname: parsedSource.agentNickname,
          agentRole: parsedSource.agentRole,
          subagentKind: parsedSource.subagentKind,
          cwd: th.cwd || null,
          model: th.model || null,
          name: th.name || null,
        });
        if (revokingProvisionalRoot) reevaluateDescendantsOf(tid, "Ancestor reclassified as subagent_spawn");
        tryResolvePendingSubagents();
      } else if (res.status === "ignored") {
        if (revokingProvisionalRoot) {
          revokeProvisionalRootRouting(tid, "Thread reclassified as unmanaged subagent");
          appendRevocationLogIfExists(tid, {
            classification: "ignored",
            isSubagent: true,
            parentThreadId: parsedSource.parentThreadId || null,
            sourceVerified: true,
          });
          threads.delete(tid);
        } else {
          removeThreadOwnerRecord(tid);
        }
        markIgnoredIdentity(tid, "subagent:unmanaged_or_cycle", { writeRevokeLog: !revokingProvisionalRoot });
        discardPendingBuffer(tid, "subagent_unmanaged_or_cycle");
        if (revokingProvisionalRoot) {
          reevaluateDescendantsOf(tid, "Ancestor reclassified as unmanaged subagent");
          tryResolvePendingSubagents();
        }
      } else {
        if (revokingProvisionalRoot) {
          revokeProvisionalRootRouting(tid, "Thread reclassified as unattached subagent");
          appendRevocationLogIfExists(tid, {
            classification: "unattached_subagent",
            isSubagent: true,
            parentThreadId: parsedSource.parentThreadId || null,
            sourceVerified: true,
          });
          threads.delete(tid);
          threadIdentities.delete(tid);
        }
        // Store minimal exclusion record independently; keep optional metadata strictly inside bounded pendingThreadBuffers
        recordUnattachedSubagentIdentity(tid, parsedSource.parentThreadId, { writeRevokeLog: !revokingProvisionalRoot });
        const buf = getOrCreatePendingBuffer(tid);
        if (buf) setPendingBufferMetadata(buf, parsedSource, th);
        if (revokingProvisionalRoot) {
          reevaluateDescendantsOf(tid, "Ancestor reclassified as unattached subagent");
          tryResolvePendingSubagents();
        }
      }
      return;
    }

    // R5 P1 #2: Upgrade provisional root to verified even when already evicted (persist verify_root WITHOUT recreating ThreadState)
    if (parsedSource.kind === "top_level" && existingIdent?.kind === "managed_root" && existingIdent.sourceVerified === false) {
      existingIdent.sourceVerified = true;
      existingIdent.sourceKind = parsedSource.rawKind || "top_level";
      catalogRevision += 1;
      clearPersistedExclusion(tid);
      appendVerifyRootLogIfExists(tid, existingIdent.sourceKind);
      tryResolvePendingSubagents();
      return;
    }

    // top_level or unknown: stash trimmed snapshot/sourceHint in pending buffer unless already committed
    if (!existingIdent) {
      const buf = getOrCreatePendingBuffer(tid);
      if (buf) setPendingBufferMetadata(buf, parsedSource, th);
    }
    return;
  }

  const threadId = p.threadId || p.thread?.id;
  if (!threadId) return;

  // P0 #4: Cold-evicted threads MUST NOT be resurrected by late/stale notifications until explicit /resume or /send
  if (coldEvictedThreads.has(threadId) && !threads.has(threadId)) {
    return;
  }

  const ident = threadIdentities.get(threadId);
  if (ident?.kind === "ignored") {
    return;
  }
  if (ident?.kind === "managed_root" || ident?.kind === "managed_subagent") {
    processServerNotification(msg);
    return;
  }

  // Uncommitted threadId: buffer with bounds (never drop early events, never create phantom ThreadState)
  enqueuePendingItem(threadId, { kind: "notification", msg });
}

function processServerNotification(msg) {
  const method = msg.method;
  const p = msg.params || {};
  const threadId = p.threadId || p.thread?.id;
  if (!threadId) return;

  if (method === "turn/started" && threadId) {
    const st = getThreadState(threadId);
    const turnId = p.turn?.id || p.turnId || null;
    ensureTurnStarted(st, turnId, { source: "notification", emitEvent: true });
    return;
  }

  if (method === "thread/settings/updated" && threadId) {
    if (!p.threadSettings) return;
    const st = getThreadState(threadId);
    if (p.turnId && p.turnId !== st.activeTurnId) return;
    const settings = p.threadSettings;
    const threadFields = reportedSettings(settings, st);
    if (Object.hasOwn(threadFields, "model")) st.modelReportRevision++;
    const log = { kind: "thread_settings", scopedSettingsFormat: 2, turnId: p.turnId };
    for (const [key, value] of Object.entries(threadFields)) {
      if (st[key] !== value || (threadFields.model && threadFields.model !== st.model)) log[key] = value;
    }
    writeThreadFields(st, threadFields);
    // The RPC can return a different turn ID after the old turn finishes. Retain the
    // scope of each observation until we know which turn the request actually started.
    const rawTier = isValidServiceTierString(settings.serviceTier, { allowEmpty: false }) ? settings.serviceTier : null;
    for (const op of st.pendingTierInvalidatingOps) {
      const report = p.turnId ? op.turnReports.get(p.turnId) || {} : op.threadReport;
      if (threadFields.model) report.modelReported = true;
      if (Object.hasOwn(threadFields, "serviceTier")) {
        op.lastTierReportRevision = st.fieldRevisions.serviceTier;
        report.tier = { raw: rawTier, revision: op.lastTierReportRevision };
      }
      if (p.turnId) setBoundedMap(op.turnReports, p.turnId, report, MAX_TURN_HISTORY);
    }
    const rec = p.turnId && st.turnConfigById.get(p.turnId);
    if (rec) {
      const previousTurnModel = rec.model;
      const turnFields = reportedSettings(settings, rec);
      if (Object.hasOwn(settings, "serviceTier")) rec.rawReportedTier = rawTier;
      for (const [key, value] of Object.entries(turnFields)) {
        const suffix = key[0].toUpperCase() + key.slice(1);
        if (rec[key] !== value || (turnFields.model && turnFields.model !== previousTurnModel)) log["turn" + suffix] = value;
        rec[key] = value;
        st["activeTurn" + suffix] = value;
        if (key !== "serviceTierName") {
          rec["reported" + suffix] = true;
          st["activeTurnReported" + suffix] = true;
        }
      }
      rec.serviceTierConfirmed = rec.serviceTier !== null;
    }
    if ("serviceTier" in log) log.serviceTierName = st.serviceTierName;
    if ("turnServiceTier" in log) log.turnServiceTierName = rec.serviceTierName;
    appendThreadLog(st, log);
    return;
  }

  if (method === "model/rerouted" && threadId) {
    const st = threads.get(threadId);
    const rec = st?.turnConfigById.get(p.turnId);
    if (rec && p.turnId === st.activeTurnId && p.toModel) {
      const changed = rec.model !== p.toModel;
      st.activeTurnModel = rec.model = p.toModel;
      st.activeTurnReportedModel = rec.reportedModel = true;
      if (changed) {
        st.activeTurnServiceTier = rec.serviceTier = null;
        st.activeTurnServiceTierName = rec.serviceTierName = null;
        st.activeTurnReportedServiceTier = rec.reportedServiceTier = true;
        rec.serviceTierConfirmed = false;
      }
      appendThreadLog(st, { kind: "model_rerouted", turnId: p.turnId, model: p.toModel, serviceTierInvalidated: changed });
    }
    return;
  }

  if (method === "item/started" && threadId) {
    const st = getThreadState(threadId);
    const turnId = p.turnId || null;
    if (!isCurrentTurnNotification(st, turnId)) return;
    const item = p.item || {};
    if (item.type === "fileChange" && item.id) {
      st.pendingFileChanges.set(item.id, summarizeFileChanges(item.changes));
    }
    if (item.id) {
      if (!st.completedItemIds.has(item.id) && !st.activeItems.has(item.id)) {
        const normType = normalizeActiveItemType(item.type);
        if (st.activeItems.size < MAX_ACTIVE_ITEMS) {
          st.activeItems.set(item.id, { type: normType, startedMonoMs: performance.now() });
        } else {
          st.activeItemsOverflowed = true;
        }
        recordTurnProgress(st, turnId, `item/started:${normType}`);
      }
    }
    return;
  }

  if (method === "item/agentMessage/delta" && threadId) {
    const st = getThreadState(threadId);
    const turnId = p.turnId || null;
    if (!isCurrentTurnNotification(st, turnId)) return;
    const delta = typeof p.delta === "string" ? p.delta : "";
    const itemId = p.itemId || "_default";
    if (delta.length > 0) {
      st.deltaBuffers.set(itemId, (st.deltaBuffers.get(itemId) || "") + delta);
      recordTurnProgress(st, turnId, "item/agentMessage/delta");
    }
    return;
  }

  if (
    (method === "item/commandExecution/outputDelta" ||
      method === "item/plan/delta" ||
      method === "item/reasoning/summaryTextDelta" ||
      method === "item/reasoning/textDelta") &&
    threadId
  ) {
    const st = getThreadState(threadId);
    const turnId = p.turnId || null;
    if (!isCurrentTurnNotification(st, turnId)) return;
    if (typeof p.delta === "string" && p.delta.length > 0) {
      recordTurnProgress(st, turnId, method);
    }
    return;
  }

  if (method === "item/reasoning/summaryPartAdded" && threadId) {
    const st = getThreadState(threadId);
    const turnId = p.turnId || null;
    if (!isCurrentTurnNotification(st, turnId)) return;
    const key = `${p.itemId || ""}:${p.summaryIndex ?? ""}`;
    if (addBoundedSet(st.seenReasoningParts, key, MAX_SEEN_DEDUP)) {
      recordTurnProgress(st, turnId, method);
    }
    return;
  }

  if (method === "item/mcpToolCall/progress" && threadId) {
    const st = getThreadState(threadId);
    const turnId = p.turnId || null;
    if (!isCurrentTurnNotification(st, turnId)) return;
    if (typeof p.message === "string" && p.message.length > 0) {
      recordTurnProgress(st, turnId, method);
    }
    return;
  }

  if (method === "item/fileChange/patchUpdated" && threadId) {
    const st = getThreadState(threadId);
    const turnId = p.turnId || null;
    if (!isCurrentTurnNotification(st, turnId)) return;
    if (Array.isArray(p.changes) && p.changes.length > 0) {
      const digest = digestPatchChanges(p.changes);
      const key = String(p.itemId || "_default");
      if (st.lastPatchDigests.get(key) !== digest) {
        setBoundedMap(st.lastPatchDigests, key, digest, MAX_PATCH_DIGESTS);
        recordTurnProgress(st, turnId, method);
      }
    }
    return;
  }

  if ((method === "item/autoApprovalReview/started" || method === "item/autoApprovalReview/completed") && threadId) {
    const st = getThreadState(threadId);
    const turnId = p.turnId || null;
    if (!isCurrentTurnNotification(st, turnId)) return;
    const phase = method.endsWith("started") ? "started" : "completed";
    if (p.reviewId && addBoundedSet(st.seenAutoApprovalReviews, `${p.reviewId}:${phase}`, MAX_SEEN_DEDUP)) {
      recordTurnProgress(st, turnId, method);
    }
    return;
  }

  if (method === "item/completed" && threadId) {
    const st = getThreadState(threadId);
    const item = p.item || {};
    const turnId = p.turnId || null;
    if (!isCurrentTurnNotification(st, turnId)) return;

    // Remove from activeItems & mark tombstone BEFORE any item.type branch (including message_supervisor early return)
    if (item.id) {
      const wasActive = st.activeItems.delete(item.id);
      const firstCompleted = addBoundedSet(st.completedItemIds, item.id, MAX_COMPLETED_ITEM_IDS);
      if (firstCompleted || wasActive) {
        recordTurnProgress(st, turnId, `item/completed:${normalizeActiveItemType(item.type)}`);
      }
    }

    if (item.type === "agentMessage") {
      const text = item.text || st.deltaBuffers.get(item.id) || "";
      st.deltaBuffers.delete(item.id);
      st.lastMessage = text;
      st.lastMessageTurnId = turnId || null;
      st.lastPhase = item.phase || null;
      appendThreadLog(st, { kind: "agentMessage_full", turnId, itemId: item.id || null, phase: item.phase || null, text, questions: item.questions || null });
      // `final_answer` is always immediately followed by `turn/completed` (which already carries `lastMessage`);
      // mark it `info` so we never double-wake the supervisor on final responses.
      const msgLevel = item.phase === "final_answer" ? "info" : "milestone";
      pushEvent(threadId, msgLevel, "agent_message", turnId, {
        phase: item.phase || null,
        text: truncateText(text, MAX_INLINE_TEXT),
        questions: Array.isArray(item.questions) && item.questions.length > 0 ? item.questions : undefined,
        truncated: text.length > MAX_INLINE_TEXT,
        logPath: st.logPath,
      });
    } else if (item.type === "fileChange") {
      if (item.id) st.pendingFileChanges.delete(item.id);
      const paths = [];
      for (const ch of item.changes || []) {
        const fp = ch.path || ch.filePath || ch.newPath || ch.oldPath;
        if (fp) {
          paths.push(fp);
          trackRecentFile(st, fp);
          st.turnFiles.add(fp);
        }
      }
      appendThreadLog(st, {
        kind: "fileChange_detail",
        turnId,
        status: item.status || null,
        changes: summarizeFileChanges(item.changes),
      });
      pushEvent(threadId, "info", "file_changed", turnId, {
        status: item.status || null,
        files: paths,
      });
    } else if (item.type === "commandExecution") {
      const actions = Array.isArray(item.commandActions)
        ? item.commandActions.slice(0, 12).map((a) => ({
            type: a?.type || "unknown",
            path: a?.path || null,
            name: a?.name || null,
            query: a?.query || null,
          }))
        : [];
      const rec = {
        command: truncateText(String(item.command || ""), 200),
        exitCode: item.exitCode ?? null,
        status: item.status || null,
        durationMs: item.durationMs ?? null,
      };
      st.recentCommands.push(rec);
      if (st.recentCommands.length > 30) st.recentCommands.shift();
      st.turnCommands.push(rec);
      appendThreadLog(st, {
        kind: "commandExecution",
        turnId,
        ...rec,
        actions,
        outputTail: typeof item.aggregatedOutput === "string" ? item.aggregatedOutput.slice(-2000) : "",
      });
      pushEvent(threadId, "info", "command_completed", turnId, rec);
    } else if (["mcpToolCall", "webSearch", "imageView", "collabAgentToolCall", "imageGeneration", "dynamicToolCall"].includes(item.type)) {
      if (item.type === "dynamicToolCall" && item.tool === "message_supervisor") {
        return; // Already logged as message_supervisor_call
      }
      const name = item.tool || item.serverTool || item.name || item.server || item.action || item.type;
      const summary =
        item.query ||
        item.path ||
        item.imagePath ||
        item.prompt ||
        (item.arguments ? truncateText(typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments), 400) : "") ||
        "";
      const rawOut = item.result ?? item.output ?? item.error ?? null;
      const outText = rawOut === null ? "" : truncateText(typeof rawOut === "string" ? rawOut : JSON.stringify(rawOut, null, 2), 1800);
      appendThreadLog(st, {
        kind: "toolExecution",
        turnId,
        toolType: item.type,
        server: item.server || null,
        name: String(name),
        status: item.status || null,
        durationMs: item.durationMs ?? null,
        summary: truncateText(String(summary), 400),
        outputTail: outText,
      });
      // Only successful `spawnAgent` results serve as supplemental parent edges (never wait/sendInput)
      if (
        item.type === "collabAgentToolCall" &&
        (item.tool === "spawnAgent" || item.tool === "spawn_agent") &&
        item.status === "completed" &&
        Array.isArray(item.receiverThreadIds) &&
        item.receiverThreadIds.length > 0
      ) {
        const senderTid = item.senderThreadId || threadId;
        for (const childTid of item.receiverThreadIds) {
          if (typeof childTid !== "string" || !childTid || childTid === senderTid) continue;
          const prevHint = subagentSpawnHints.get(childTid) || {};
          const mergedHint = {
            parentThreadId: prevHint.parentThreadId || senderTid,
            prompt: item.prompt || prevHint.prompt || null,
            model: item.model || prevHint.model || null,
            effort: item.reasoningEffort || prevHint.effort || null,
            agentPath: prevHint.agentPath || null,
            agentNickname: prevHint.agentNickname || null,
            agentRole: prevHint.agentRole || null,
            parentTurnId: turnId || prevHint.parentTurnId || null,
            itemId: item.id || prevHint.itemId || null,
          };
          setBoundedMap(subagentSpawnHints, childTid, mergedHint, MAX_SUBAGENT_HINTS);
          const existingChild = threads.get(childTid);
          if (existingChild?.isSubagent && mergedHint.prompt) {
            recordSubagentPromptOnce(existingChild, mergedHint);
          }
        }
        tryResolvePendingSubagents();
      }
    } else if (item.type === "plan") {
      const planText = String(item.text || "").trim();
      if (planText) {
        if (st.lastMessageTurnId !== turnId || st.lastPhase !== "final_answer") {
          st.lastMessage = planText;
          st.lastMessageTurnId = turnId || null;
          st.lastPhase = "plan";
        }
        appendThreadLog(st, { kind: "plan_item", turnId, text: planText });
      }
    } else if (item.type === "subAgentActivity") {
      const kindStr = typeof item.kind === "string" ? item.kind : item.kind?.type || null;
      const summary = [item.model, item.reasoningEffort ? `effort:${item.reasoningEffort}` : ""].filter(Boolean).join(" · ");
      appendThreadLog(st, {
        kind: "toolExecution",
        turnId,
        toolType: "subAgentActivity",
        server: null,
        name: String(item.agentPath || item.agentThreadId || "sub-agent"),
        status: kindStr,
        durationMs: null,
        summary,
        outputTail: "",
      });
      // Authoritative sub-agent creation event on Codex 0.169.1+ app-server:
      // `subAgentActivity` with `kind === "started"` establishes the parent -> child edge even when
      // app-server does not emit `thread/started` or `collabAgentToolCall(spawnAgent)` for the child.
      if (typeof item.agentThreadId === "string" && item.agentThreadId && item.agentThreadId !== threadId) {
        if (kindStr === "started") {
          const prevHint = subagentSpawnHints.get(item.agentThreadId) || {};
          const mergedHint = {
            parentThreadId: prevHint.parentThreadId || threadId,
            prompt: prevHint.prompt || null,
            model: item.model || prevHint.model || null,
            effort: item.reasoningEffort || prevHint.effort || null,
            agentPath: item.agentPath || prevHint.agentPath || null,
            agentNickname: prevHint.agentNickname || null,
            agentRole: prevHint.agentRole || null,
            parentTurnId: turnId || prevHint.parentTurnId || null,
            itemId: item.id || prevHint.itemId || null,
          };
          setBoundedMap(subagentSpawnHints, item.agentThreadId, mergedHint, MAX_SUBAGENT_HINTS);
          tryResolvePendingSubagents();
        }
        const childSt = threads.get(item.agentThreadId);
        if (childSt?.isSubagent) {
          let metaChanged = false;
          if (item.agentPath && childSt.agentPath !== item.agentPath) {
            childSt.agentPath = item.agentPath;
            metaChanged = true;
          }
          if (item.model && !childSt.model) {
            childSt.model = item.model;
            metaChanged = true;
          }
          if (item.reasoningEffort && !childSt.effort) {
            childSt.effort = item.reasoningEffort;
            metaChanged = true;
          }
          if (metaChanged) {
            const labels = formatSubagentLabels(childSt);
            childSt.name = labels.fullName;
            syncIdentityMetadata(childSt);
            appendThreadLog(childSt, {
              kind: "thread_meta",
              action: "subagent_update",
              isSubagent: true,
              parentThreadId: childSt.parentThreadId,
              rootParentThreadId: childSt.rootParentThreadId,
              depth: childSt.depth,
              agentPath: childSt.agentPath,
              agentNickname: childSt.agentNickname,
              agentRole: childSt.agentRole,
              subagentKind: childSt.subagentKind,
              name: childSt.name,
              cwd: childSt.cwd,
              model: childSt.model,
              effort: childSt.effort,
            });
          }
        }
      }
    } else if (item.type === "contextCompaction") {
      appendThreadLog(st, { kind: "context_compaction", turnId });
    } else if (item.type === "enteredReviewMode" || item.type === "exitedReviewMode") {
      appendThreadLog(st, {
        kind: "review_mode",
        turnId,
        phase: item.type === "enteredReviewMode" ? "entered" : "exited",
        review: truncateText(String(item.review || ""), 300),
      });
    }
    return;
  }

  if (method === "turn/plan/updated" && threadId) {
    const st = getThreadState(threadId);
    const turnId = p.turnId || null;
    if (!isCurrentTurnNotification(st, turnId)) return;
    const planPayload = { explanation: p.explanation || null, plan: p.plan || [] };
    st.lastPlan = planPayload;
    const digest = digestPlanUpdate(planPayload.explanation, planPayload.plan);
    if (digest !== st.lastPlanDigest) {
      st.lastPlanDigest = digest;
      recordTurnProgress(st, turnId, "turn/plan/updated");
    }
    pushEvent(threadId, "milestone", "plan_updated", turnId, st.lastPlan);
    return;
  }

  if (method === "turn/diff/updated" && threadId) {
    const st = getThreadState(threadId);
    const turnId = p.turnId || null;
    if (!isCurrentTurnNotification(st, turnId)) return;
    const diff = typeof p.diff === "string" ? p.diff : "";
    const files = [];
    for (const line of diff.split(/\r?\n/)) {
      if (line.startsWith("+++ b/")) files.push(line.slice(6));
    }
    for (const f of files) {
      st.turnFiles.add(f);
      trackRecentFile(st, f);
    }
    st.lastDiffStats = { files, bytes: diff.length };
    const digest = boundedStringEdgeDigest(diff, 32768);
    if (digest !== st.lastDiffDigest) {
      st.lastDiffDigest = digest;
      recordTurnProgress(st, turnId, "turn/diff/updated");
    }
    return;
  }

  if (method === "thread/tokenUsage/updated" && threadId) {
    const st = getThreadState(threadId);
    st.lastTokenUsage = p;
    if (!p.turnId || p.turnId === st.activeTurnId) {
      st.turnTokenUsage = p;
    }
    if (isCurrentTurnNotification(st, p.turnId) && p.tokenUsage?.total) {
      appendThreadLog(st, { kind: "token_usage", turnId: p.turnId, tokenUsage: p.tokenUsage });
    }
    return;
  }

  if (method === "error" && threadId) {
    const st = getThreadState(threadId);
    const turnId = p.turnId || null;
    // willRetry: true is ignored (never extends stall); willRetry: false records sanitized enum without extending stall
    if (p.willRetry === false && isCurrentTurnNotification(st, turnId)) {
      st.lastNonRetryableError = {
        code: classifyNonRetryableErrorCode(p.error),
        observedAt: new Date().toISOString(),
        turnId,
      };
    }
    return;
  }

  if (method === "turn/completed" && threadId) {
    const st = getThreadState(threadId);
    const turn = p.turn || {};
    const turnId = turn.id || p.turnId || null;
    const status = turn.status || "completed";

    if (!turnId && st.activeTurnId) {
      logDaemon(`Ignoring turn/completed without turnId while activeTurnId=${st.activeTurnId}`);
      return;
    }
    if (turnId && st.completedTurnIds.has(turnId)) {
      return;
    }
    if (turnId && st.supersededTurnIds.has(turnId)) {
      addBoundedSet(st.completedTurnIds, turnId, MAX_TURN_HISTORY);
      prunePendingRequestsForThread(threadId, turnId);
      retireTurnWatchdogNotifs(st, turnId, Date.now(), performance.now(), { reschedule: false });
      return;
    }
    if (turnId && st.activeTurnId && turnId !== st.activeTurnId) {
      addBoundedSet(st.completedTurnIds, turnId, MAX_TURN_HISTORY);
      prunePendingRequestsForThread(threadId, turnId);
      retireTurnWatchdogNotifs(st, turnId);
      return;
    }

    if (turnId) {
      addBoundedSet(st.completedTurnIds, turnId, MAX_TURN_HISTORY);
    }
    // P0: Commit terminal state & run side-effect-free cleanup BEFORE publishing turn_completed/turn_error
    // so cancelling an in-flight receipt NEVER synchronously fires stall on another waiter before terminal delivery!
    const isFailed = status === "failed" || Boolean(turn.error);
    const turnMessage = st.lastMessageTurnId === turnId ? st.lastMessage : "";
    const turnFilesSnap = Array.from(st.turnFiles);
    const turnCommandsCountSnap = st.turnCommands.length;
    const recentCommandsSnap = st.turnCommands.slice(-5);
    const turnTokenUsageSnap = st.turnTokenUsage;

    st.activeTurnId = null;
    st.activeTurnServiceTier = null;
    st.activeTurnServiceTierName = null;
    st.activeTurnReportedServiceTier = false;
    st.activeTurnModel = null;
    st.activeTurnEffort = null;
    st.hasUnobservedActiveTurn = false;
    st.lastTurnId = turnId || st.lastTurnId;
    st.status = isFailed ? "error" : "idle";
    if (isFailed) {
      st.lastError = turn.error || { message: `turn ${status}` };
    }
    st.deltaBuffers.clear();
    st.pendingFileChanges.clear();
    clearTurnActivityContainers(st);
    prunePendingRequestsForThread(threadId, turnId);
    retireTurnWatchdogNotifs(st, turnId, Date.now(), performance.now(), { reschedule: false });
    cancelWatchdogTimers(st, "cancelled", { reschedule: false });

    const lastMessageTruncated = typeof turnMessage === "string" && turnMessage.length > MAX_INLINE_TEXT;
    if (isFailed) {
      pushEvent(threadId, "critical", "turn_error", turnId, {
        status,
        error: st.lastError,
        lastMessage: truncateText(turnMessage, MAX_INLINE_TEXT),
        truncated: lastMessageTruncated,
        turnFiles: turnFilesSnap,
        turnCommandsCount: turnCommandsCountSnap,
        logPath: st.logPath,
      });
    } else {
      pushEvent(threadId, "critical", "turn_completed", turnId, {
        status,
        lastMessage: truncateText(turnMessage, MAX_INLINE_TEXT),
        truncated: lastMessageTruncated,
        turnFiles: turnFilesSnap,
        turnCommandsCount: turnCommandsCountSnap,
        recentCommands: recentCommandsSnap,
        tokenUsage: turnTokenUsageSnap,
        logPath: st.logPath,
      });
    }
    // Reschedule any remaining waiters (e.g., ahead-of-head or non-matching) after terminal state is committed
    rescheduleWaiters(st);
    rescheduleBgWatchdog(st);
    return;
  }

  if (method === "thread/status/changed" && threadId) {
    const st = getThreadState(threadId);
    const statusType = p.status?.type || null;
    if (statusType === "active" && !st.activeTurnId) {
      st.hasUnobservedActiveTurn = true;
    } else if (statusType && statusType !== "active") {
      st.hasUnobservedActiveTurn = false;
    }
    appendThreadLog(st, { kind: "thread_status_changed", params: p });
    return;
  }
}

const SUPERVISOR_DEV_INSTRUCTIONS =
  "This session was started and is actively supervised on the user's behalf by a local coordinator agent (Antigravity), which automatically provides the `message_supervisor` tool. " +
  "Your final answer is always delivered to the supervisor automatically, whereas routine mid-turn commentary is not forwarded. " +
  "Call `message_supervisor` with `wait_for_reply: false` ONLY for major mid-task milestones or risks worth alerting the supervisor while you keep working, " +
  "and with `wait_for_reply: true` when you are blocked and need a decision, clarification, or confirmation from the supervisor — " +
  "or whenever the supervisor explicitly instructs you in the prompt to call `message_supervisor`. " +
  "Otherwise do not call it for routine file reads, minor edits, or final completion (just return your final answer normally).";

const SUPERVISOR_DYNAMIC_TOOL = {
  type: "function",
  name: "message_supervisor",
  description:
    "Send a concise mid-task milestone/risk update (`wait_for_reply: false`) or blocking question (`wait_for_reply: true`) to the user's supervising coordinator agent (Antigravity). Not needed for routine narration or final completion.",
  inputSchema: {
    type: "object",
    properties: {
      message: { type: "string", description: "Concise update or question for the supervisor." },
      wait_for_reply: {
        type: "boolean",
        description: "False (default) to notify without pausing; true to pause and wait for the supervisor's reply.",
      },
    },
    required: ["message"],
    additionalProperties: false,
  },
};

const SUPPORTED_SERVER_REQUESTS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
  "item/tool/requestUserInput",
  "item/tool/call",
  "applyPatchApproval",
  "execCommandApproval",
]);

function handleServerRequest(msg) {
  const method = msg.method;
  const p = msg.params || {};
  markThreadActivity(p.threadId);
  const reqKey = makeUpstreamReqKey(codexConnGen, msg.id);

  // Single lifecycle entry per (connection, rpcId-type, rpcId): exact per-connection dedup
  if (upstreamRequests.has(reqKey) || isUpstreamReqFinished(codexConnGen, msg.id)) {
    logDaemon(`Ignoring duplicate upstream server request rpcId=${msg.id} method=${method}`);
    return;
  }

  let resolvedTid = p.threadId || null;
  if (!resolvedTid && p.conversationId && (threads.has(p.conversationId) || threadOwners.has(p.conversationId) || threadIdentities.has(p.conversationId))) {
    resolvedTid = p.conversationId;
  }
  const threadId = resolvedTid || p.conversationId || null;

  const upstreamEntry = {
    reqKey,
    connGen: codexConnGen,
    rpcId: msg.id,
    method,
    threadId,
    params: p,
    state: "pending", // pending | resolved | reply_claimed | finished
    replyClaimed: false,
    timer: null,
    pendingEntry: null,
  };
  upstreamRequests.set(reqKey, upstreamEntry);

  if (!SUPPORTED_SERVER_REQUESTS.has(method)) {
    logDaemon(`Rejecting unsupported server request method=${method} rpcId=${msg.id}`);
    sendRawUpstreamReplyOnce(
      upstreamEntry,
      {
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: `codex-supervisor does not support server request method: ${method}` },
      },
      "unsupported request error"
    );
    return;
  }

  if (!threadId) {
    sendCancelReplyOnce(upstreamEntry, "Missing threadId on server request");
    return;
  }

  // P0 #4: Cold-evicted threads do not resurrect from late/stale requests; cancel cleanly
  if (coldEvictedThreads.has(threadId) && !threads.has(threadId)) {
    sendCancelReplyOnce(upstreamEntry, "Cold-evicted thread request cancelled pending explicit resume");
    return;
  }

  const ident = threadIdentities.get(threadId);
  if (ident?.kind === "ignored") {
    sendCancelReplyOnce(upstreamEntry, "Ignored internal/unmanaged thread request");
    return;
  }
  if (ident?.kind === "managed_subagent") {
    handleSubagentServerRequest(msg, upstreamEntry, getThreadState(threadId));
    return;
  }
  if (ident?.kind === "managed_root") {
    const st = getThreadState(threadId);
    // R5 P0: Unverified provisional roots MUST NEVER publish/route approvals or questions to supervisor!
    if (ident.sourceVerified === false) {
      appendThreadLog(st, { kind: "provisional_request_cancelled", method, rpcId: msg.id });
      sendCancelReplyOnce(upstreamEntry, "Provisional unverified thread interactive request cancelled pending identity confirmation");
      return;
    }
    processServerRequest(msg, upstreamEntry, st);
    return;
  }

  // Uncommitted threadId: buffer with independent timeout so upstream never hangs
  upstreamEntry.timer = setTimeout(() => {
    if (upstreamEntry.state !== "pending" || upstreamEntry.replyClaimed) return;
    sendCancelReplyOnce(upstreamEntry, "Early server request timed out waiting for thread admission");
  }, EARLY_REQ_TIMEOUT_MS);
  upstreamEntry.timer.unref?.();
  enqueuePendingItem(threadId, { kind: "request", msg, upstreamEntry });
}

function dispatchAdmittedServerRequest(msg, upstreamEntry, st) {
  if (!upstreamEntry || upstreamEntry.state !== "pending" || upstreamEntry.replyClaimed) return;
  if (st.isSubagent) {
    handleSubagentServerRequest(msg, upstreamEntry, st);
  } else if (threadIdentities.get(st.threadId)?.sourceVerified === false) {
    appendThreadLog(st, { kind: "provisional_request_cancelled", method: msg.method, rpcId: msg.id });
    sendCancelReplyOnce(upstreamEntry, "Provisional unverified thread interactive request cancelled pending identity confirmation");
  } else {
    processServerRequest(msg, upstreamEntry, st);
  }
}

function handleSubagentServerRequest(msg, upstreamEntry, st) {
  const method = msg.method;
  const p = msg.params || {};
  const turnId = typeof p.turnId === "string" && p.turnId.trim() ? p.turnId.trim() : st.activeTurnId || null;

  // Phase 1 strict subagent isolation:
  // Only valid non-blocking message_supervisor is logged & acknowledged cleanly;
  // ALL other interactive requests (including isBlocking:false requestUserInput & approvals) are cancelled via single entry.
  if (method === "item/tool/call" && !p.namespace && p.tool === "message_supervisor") {
    let args = p.arguments;
    if (typeof args === "string") {
      try { args = JSON.parse(args); } catch { args = null; }
    }
    const isPlainObj = args && typeof args === "object" && !Array.isArray(args);
    const text = isPlainObj && typeof args.message === "string" ? args.message.trim() : "";
    const rawWait = isPlainObj ? args.wait_for_reply : undefined;
    const validWait = rawWait === undefined || typeof rawWait === "boolean";
    if (isPlainObj && text && validWait && rawWait !== true) {
      appendThreadLog(st, { kind: "message_supervisor_call", turnId, waitForReply: false, message: text });
      sendRawUpstreamReplyOnce(
        upstreamEntry,
        {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            success: true,
            contentItems: [{ type: "inputText", text: "Logged to subagent transcript." }],
          },
        },
        "subagent message_supervisor ack"
      );
      return;
    }
  }

  appendThreadLog(st, {
    kind: "subagent_request_cancelled",
    method,
    rpcId: msg.id,
    turnId,
    isBlocking: method === "item/tool/requestUserInput" ? p.isBlocking !== false : true,
  });
  sendCancelReplyOnce(upstreamEntry, "Subagent interactive request cancelled in Phase 1 read-only observation mode");
}

function processServerRequest(msg, upstreamEntry, st) {
  const method = msg.method;
  const p = msg.params || {};
  const threadId = st.threadId;

  // Handle native subagent->supervisor communication tool
  if (method === "item/tool/call") {
    if (p.namespace || p.tool !== "message_supervisor") {
      logDaemon(`Rejecting unknown dynamic tool=${p.namespace ? p.namespace + "." : ""}${p.tool} rpcId=${msg.id}`);
      sendRawUpstreamReplyOnce(
        upstreamEntry,
        {
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `Unsupported dynamic tool: ${p.namespace ? p.namespace + "." : ""}${p.tool}` },
        },
        "unknown dynamic tool error"
      );
      return;
    }

    let args = p.arguments;
    if (typeof args === "string") {
      try {
        args = JSON.parse(args);
      } catch {
        args = null;
      }
    }
    const isPlainObj = args && typeof args === "object" && !Array.isArray(args);
    const text = isPlainObj && typeof args.message === "string" ? args.message.trim() : "";
    const rawWait = isPlainObj ? args.wait_for_reply : undefined;
    const validWait = rawWait === undefined || typeof rawWait === "boolean";
    const waitForReply = rawWait === true;
    const turnId = typeof p.turnId === "string" && p.turnId.trim() ? p.turnId.trim() : null;

    if (!turnId) {
      logDaemon(`Rejecting item/tool/call without turnId rpcId=${msg.id}`);
      sendRawUpstreamReplyOnce(
        upstreamEntry,
        {
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32602, message: "Invalid params: turnId required" },
        },
        "missing turnId error"
      );
      return;
    }

    if (!isPlainObj || !text || !validWait) {
      sendRawUpstreamReplyOnce(
        upstreamEntry,
        {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            success: false,
            contentItems: [{ type: "inputText", text: "Error: arguments must be an object with non-empty string `message` and optional boolean `wait_for_reply`." }],
          },
        },
        "invalid message_supervisor args"
      );
      return;
    }

    if (isTurnEndedOrSuperseded(st, turnId) || (st.activeTurnId && turnId !== st.activeTurnId) || (!st.activeTurnId && st.startedTurnIds.has(turnId))) {
      appendThreadLog(st, { kind: "server_request_rejected_stale", method, rpcId: msg.id, turnId, activeTurnId: st.activeTurnId });
      sendRawUpstreamReplyOnce(
        upstreamEntry,
        {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            success: false,
            contentItems: [{ type: "inputText", text: "Stale turn request rejected" }],
          },
        },
        "stale message_supervisor rejection"
      );
      return;
    }
    if (!st.activeTurnId) {
      ensureTurnStarted(st, turnId, { source: "server_request", emitEvent: false });
    }

    appendThreadLog(st, { kind: "message_supervisor_call", turnId, waitForReply, message: text });

    if (!waitForReply) {
      // Non-blocking milestone alert: immediately unblock Codex and wake supervisor!
      sendRawUpstreamReplyOnce(
        upstreamEntry,
        {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            success: true,
            contentItems: [{ type: "inputText", text: "Delivered to supervisor. Continue your work." }],
          },
        },
        "non-blocking message_supervisor ack"
      );

      recordTurnProgress(st, turnId, "tool:message_supervisor");
      pushEvent(threadId, "critical", "supervisor_message", turnId, {
        message: truncateText(text, MAX_INLINE_TEXT),
        truncated: text.length > MAX_INLINE_TEXT,
      });
      return;
    }

    // Blocking question: pause Codex tool call until supervisor calls `respond <reqId> --answer "..."`
    const reqId = `${INSTANCE_ID}:${serverReqNextSeq++}`;
    const qEntry = {
      reqId,
      rpcId: msg.id,
      upstreamEntry,
      method,
      threadId,
      turnId,
      ownerGen: st.ownerGen,
      isBlocking: true,
      replyClaimed: false,
      writeConfirmed: false,
      resolvedByServer: false,
      retired: false,
      eventSeq: 0,
      inboxRead: false,
      submitting: false,
      params: p,
      supervisorMessage: text,
      createdAt: new Date().toISOString(),
    };
    upstreamEntry.pendingEntry = qEntry;
    pendingServerRequests.set(reqId, qEntry);
    st.status = "waiting_input";
    rescheduleBgWatchdog(st);
    const qEv = pushEvent(threadId, "critical", "supervisor_question", turnId, {
      reqId,
      message: truncateText(text, MAX_INLINE_TEXT),
      truncated: text.length > MAX_INLINE_TEXT,
      logPath: st.logPath,
    });
    qEntry.eventSeq = qEv.seq;
    return;
  }

  const isLegacyApproval = method === "applyPatchApproval" || method === "execCommandApproval";
  const reqTurnId = typeof p.turnId === "string" && p.turnId.trim() ? p.turnId.trim() : null;

  if (!reqTurnId && (!isLegacyApproval || !st.activeTurnId)) {
    logDaemon(`Rejecting ${method} without turnId rpcId=${msg.id}`);
    sendRawUpstreamReplyOnce(
      upstreamEntry,
      {
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32602, message: "Invalid params: turnId required" },
      },
      "missing turnId error"
    );
    return;
  }

  const effTurnId = reqTurnId || st.activeTurnId;
  if (
    isTurnEndedOrSuperseded(st, effTurnId) ||
    (st.activeTurnId && effTurnId !== st.activeTurnId) ||
    (!st.activeTurnId && st.startedTurnIds.has(effTurnId))
  ) {
    appendThreadLog(st, { kind: "server_request_rejected_stale", method, rpcId: msg.id, turnId: effTurnId, activeTurnId: st.activeTurnId });
    sendCancelReplyOnce(upstreamEntry, "Stale turn request rejected");
    return;
  }
  if (!st.activeTurnId) {
    ensureTurnStarted(st, effTurnId, { source: "server_request", emitEvent: false });
  }

  const reqId = `${INSTANCE_ID}:${serverReqNextSeq++}`;
  let preview = null;
  if (method === "item/fileChange/requestApproval" && p.itemId) {
    preview = st.pendingFileChanges.get(p.itemId) || null;
  } else if (method === "applyPatchApproval" && p.fileChanges) {
    preview = Object.keys(p.fileChanges).slice(0, 20);
  }

  const isUserInput = method === "item/tool/requestUserInput";
  const isBlocking = isUserInput ? p.isBlocking !== false : true;
  const entry = {
    reqId,
    rpcId: msg.id,
    upstreamEntry,
    method,
    threadId,
    turnId: effTurnId,
    ownerGen: st.ownerGen,
    isBlocking,
    replyClaimed: false,
    writeConfirmed: false,
    resolvedByServer: false,
    retired: false,
    eventSeq: 0,
    inboxRead: false,
    submitting: false,
    params: p,
    preview,
    createdAt: new Date().toISOString(),
  };
  pendingServerRequests.set(reqId, entry);
  upstreamEntry.pendingEntry = entry;
  if (isBlocking) {
    st.status = "waiting_input";
    rescheduleBgWatchdog(st);
  }

  const reqEv = pushEvent(
    threadId,
    "critical",
    isUserInput ? "user_input_request" : "approval_request",
    effTurnId,
    {
      reqId,
      method,
      command: p.command || null,
      cwd: p.cwd || null,
      reason: p.reason || null,
      grantRoot: p.grantRoot || null,
      permissions: p.permissions || null,
      questions: p.questions || null,
      fileChangesPreview: preview,
    }
  );
  entry.eventSeq = reqEv.seq;
}

function failAllPendingAndWaiters(reason, { connGen = codexConnGen } = {}) {
  // R3 P1 #1: Mark connection terminal & halt stdout frame dispatch BEFORE clearing dedup/request tables!
  if (activeCodexConn && activeCodexConn.connGen === connGen) {
    if (activeCodexConn.terminal) return;
    activeCodexConn.terminal = true;
    managedCodexStore?.invalidate("APP_SERVER_DISCONNECTED");
    try {
      activeCodexConn.rl?.close();
    } catch {}
    try {
      codexProc?.stdout?.pause?.();
    } catch {}
  }
  codexReady = false;
  for (const { reject } of pendingRpc.values()) {
    reject(Object.assign(new Error(reason), { code: "RPC_DISCONNECTED" }));
  }
  pendingRpc.clear();
  for (const u of upstreamRequests.values()) {
    finalizeUpstreamRequest(u, "finished");
  }
  upstreamRequests.clear();
  resetFinishedUpstreamDedup();
  admissionDroppedLifecycle.clear();
  for (const buf of pendingThreadBuffers.values()) {
    clearPendingBufferTimer(buf);
  }
  pendingThreadBuffers.clear();
  pendingBufferTotalBytes = 0;
  for (const r of pendingServerRequests.values()) {
    r.retired = true;
    r.replyClaimed = true;
  }
  pendingServerRequests.clear();

  const now = Date.now();
  const nowMono = performance.now();
  const activeToNotify = [];

  // Phase 1 (P0): Commit disconnected state & run side-effect-free cleanup on ALL threads FIRST
  // so Phase 2 batch issuance / global pruning on Thread A can NEVER fire stall on Thread B!
  for (const st of threads.values()) {
    st.pendingTierInvalidatingOps.clear();
    const wasActive = st.status === "running" || st.status === "waiting_input" || st.waiters.size > 0;
    if (wasActive) {
      st.status = "error";
      st.activeTurnId = null;
      st.activeTurnServiceTier = null;
      st.activeTurnServiceTierName = null;
      st.activeTurnReportedServiceTier = false;
      st.activeTurnModel = null;
      st.activeTurnEffort = null;
      st.hasUnobservedActiveTurn = false;
      st.lastError = { message: reason };
      activeToNotify.push(st);
    }
    retireTurnWatchdogNotifs(st, null, now, nowMono, { reschedule: false });
    cancelWatchdogTimers(st, "cancelled", { reschedule: false });
    clearTurnActivityContainers(st);
  }

  // Phase 2: Publish daemon_error to all affected threads and reschedule any remaining waiters
  for (const st of activeToNotify) {
    pushEvent(st.threadId, "critical", "daemon_error", st.lastTurnId, st.lastError);
    rescheduleWaiters(st);
  }
  for (const st of threads.values()) {
    if (!activeToNotify.includes(st) && st.ownerConversationId) {
      refreshConversationFlags(st.ownerConversationId);
    }
  }
}

async function startCodexProcess() {
  const launch = prepareCodexStoreLaunch();
  const { appServerConnId } = launch;
  try {
    if (!sessionManagement) throw new Error("Session management storage is unavailable");
    sessionManagement.reserveConnectionLaunch(appServerConnId);
  } catch (error) {
    logDaemon(`Session management startup reservation: ${error.message}`);
    await cleanupAndExit(1);
    return;
  }

  const myConnGen = ++codexConnGen;
  const connState = { connGen: myConnGen, terminal: false, rl: null };
  const store = createCodexStore(launch, sessionManagement);
  managedCodexStore = store;
  activeCodexConn = connState;
  const codexBase = path.basename(codexBin).toLowerCase();
  const isNodeMock = codexBase === "node" || codexBase === "node.exe";
  const codexArgs =
    process.env.CODEX_SUPERVISOR_USE_MEMORIES === "1" || isNodeMock
      ? ["app-server", "--stdio"]
      : ["-c", "memories.use_memories=false", "-c", "memories.generate_memories=false", "app-server", "--stdio"];
  logDaemon(`Starting codex app-server: ${codexBin} ${codexArgs.join(" ")}`);
  function cancelLaunch() {
    try { sessionManagement.cancelConnectionLaunch(appServerConnId); }
    catch (error) { logDaemon(`Session management startup reservation remains blocked: ${error.message}`); }
  }
  try {
    codexProc = spawn(codexBin, codexArgs, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: launch.env,
    });
  } catch (error) {
    cancelLaunch();
    logDaemon(`codex app-server spawn error: ${error.message}`);
    await cleanupAndExit(1);
    return;
  }
  let registered = false;
  codexProc.once("exit", () => {
    lateRpcTrackers.clear();
    store.invalidate("APP_SERVER_EXITED");
    if (registered) {
      try { sessionManagement.markConnectionExited(appServerConnId); }
      catch (error) { logDaemon(`Session management exit evidence: ${error.message}`); }
    } else cancelLaunch();
  });

  codexProc.on("error", (err) => {
    if (!codexProc.pid) cancelLaunch();
    logDaemon(`codex app-server spawn error: ${err.message}`);
    failAllPendingAndWaiters(`codex app-server spawn error: ${err.message}`, { connGen: myConnGen });
    if (!shuttingDown) {
      setTimeout(() => cleanupAndExit(1), 150);
    }
  });

  codexProc.stdin.on("error", (err) => {
    logDaemon(`[codex stdin error] ${err.message}`);
    failAllPendingAndWaiters(`codex app-server stdin error: ${err.message}`, { connGen: myConnGen });
    if (!shuttingDown) {
      setTimeout(() => cleanupAndExit(1), 150);
    }
  });

  codexProc.stderr.on("data", (chunk) => {
    const s = chunk.toString("utf8").trim();
    if (s) logDaemon(`[codex stderr] ${s.slice(0, 500)}`);
  });

  // Use `close` (after stdio streams finish draining) rather than `exit`
  codexProc.on("close", (code, signal) => {
    logDaemon(`codex app-server closed code=${code} signal=${signal}`);
    failAllPendingAndWaiters(`codex app-server closed (code=${code}, signal=${signal})`, { connGen: myConnGen });
    if (!shuttingDown) {
      // Allow pending HTTP error responses a brief window to flush before exiting
      setTimeout(() => cleanupAndExit(1), 200);
    }
  });

  const rl = readline.createInterface({ input: codexProc.stdout });
  connState.rl = rl;
  rl.on("line", (line) => {
    if (connState.terminal || connState.connGen !== codexConnGen) return;
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      logDaemon(`[codex raw stdout] ${line.slice(0, 300)}`);
      return;
    }

    if (msg.id !== undefined && msg.method !== undefined) {
      handleServerRequest(msg);
    } else if (msg.id !== undefined && pendingRpc.has(msg.id)) {
      const { resolve, reject } = pendingRpc.get(msg.id);
      pendingRpc.delete(msg.id);
      if (msg.error) {
        const e = new Error(msg.error.message || JSON.stringify(msg.error));
        e.rpcError = msg.error;
        reject(e);
      } else {
        resolve(msg.result);
      }
    } else if (msg.id !== undefined && lateRpcTrackers.has(msg.id)) {
      const onLate = lateRpcTrackers.get(msg.id);
      lateRpcTrackers.delete(msg.id);
      if (msg.error) onLate(null, Object.assign(new Error(msg.error.message), { rpcError: msg.error }));
      else onLate(msg.result, null);
    } else if (msg.method) {
      handleServerNotification(msg);
    }
  });

  let registrationError;
  for (let attempt = 0; attempt < 2 && codexProc.pid && !connState.terminal; attempt += 1) {
    try {
      sessionManagement.registerConnection({ appServerConnId, appServerPid: codexProc.pid, appServerExecPathDiag: codexBin });
      registered = true;
      break;
    } catch (error) {
      registrationError = error;
      if (!["SESSION_SQLITE_BUSY", "PROCESS_UNVERIFIED"].includes(error.code)) break;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
  }
  if (!registered) {
    store.invalidate("PROCESS_UNVERIFIED");
    logDaemon(`Session management upstream registration: ${registrationError?.message || "no process identity"}`);
    const closed = new Promise(resolve => {
      codexProc.once("close", resolve);
      setTimeout(resolve, 1000).unref();
    });
    killCodexTree();
    await closed;
    await cleanupAndExit(1);
    return;
  }
  codexInitInfo = await rpcCall("initialize", {
    clientInfo: { name: "agy-codex-supervisor", version: "1.2.0" },
    capabilities: { experimentalApi: true },
  });
  await sendJsonRpcAsync({ jsonrpc: "2.0", method: "initialized", params: {} });
  if (registered && typeof codexInitInfo?.codexHome === "string" && store.canCheckConfig()) {
    await monitorCodexStore(store, launch, codexInitInfo, connState, codexProc);
  }
  codexReady = true;
  logDaemon(`codex app-server initialized: ${JSON.stringify(codexInitInfo)}`);
}

async function monitorCodexStore(store, launch, initialize, connState, child) {
  let checking = false;
  let lastReason = null;
  let checkedAt = 0;
  async function check() {
    if (checking || !store.flushRevocation() || connState.terminal || !store.canCheckConfig()) return;
    checking = true;
    checkedAt = Date.now();
    try {
      const existing = store.getStatus();
      const config = await rpcCall("config/read", { includeLayers: !existing.storeVerified, cwd: launch.cwd }, 2500);
      let status = existing.storeVerified ? store.crossCheckConfig(config) : store.verifyStartup(initialize, config);
      if (!existing.storeVerified && status.reason === "STORE_RECONCILE_REQUIRED" && status.storeInstanceId &&
          sessionManagement.recoverReplacedStore(status)) status = store.verifyStartup(initialize, config);
      if (status.reason && status.reason !== lastReason) logDaemon(`Session management Store: ${status.reason}`);
      lastReason = status.reason;
    } catch (error) {
      if (store.getStatus().storeVerified) store.invalidate("CONFIG_STORE_UNVERIFIED");
      if (error.message !== lastReason) logDaemon(`Session management Store check: ${error.message}`);
      lastReason = error.message;
    } finally { checking = false; }
  }
  await check();
  if ((store.flushRevocation() && !store.canCheckConfig()) || connState.terminal) return;
  const timer = setInterval(() => {
    if (!store.getStatus().storeVerified || Date.now() - checkedAt >= 15_000) void check();
  }, 1000);
  timer.unref();
  const configDirs = new Set([...launch.configFiles.keys()].map(file => path.dirname(file)));
  const watchers = [];
  for (const dir of configDirs) {
    try {
      const watcher = fs.watch(dir, { persistent: false }, (_event, name) => {
        if (!name || ["config.toml", "requirements.toml"].includes(name.toLowerCase())) void check();
      });
      watcher.on("error", () => watcher.close());
      watchers.push(watcher);
    } catch {}
  }
  child.once("close", () => { clearInterval(timer); for (const watcher of watchers) watcher.close(); });
}

// ---------- HTTP API ----------
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let aborted = false;
    req.on("data", (chunk) => {
      if (aborted) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > MAX_BODY_BYTES) {
        aborted = true;
        chunks.length = 0;
        const err = new Error(`Request body exceeds ${MAX_BODY_BYTES} bytes`);
        err.statusCode = 413;
        req.pause();
        reject(err);
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      if (aborted) return;
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        const err = new Error(`Invalid JSON body: ${e.message}`);
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on("error", (e) => {
      if (!aborted) reject(e);
    });
  });
}

function jsonResponse(res, code, obj) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function makeTextInput(prompt) {
  return [{ type: "text", text: prompt }];
}

function markTurnStartedIfNotFinished(st, turnId, expectedEpoch = null) {
  if (!turnId) return false;
  return ensureTurnStarted(st, turnId, { source: "rpc", emitEvent: false, expectedEpoch });
}

function extractResponseEffort(resObj) {
  if (resObj && typeof resObj === "object") {
    if ("reasoningEffort" in resObj) return resObj.reasoningEffort || null;
    if (resObj.thread && typeof resObj.thread === "object" && "reasoningEffort" in resObj.thread) {
      return resObj.thread.reasoningEffort || null;
    }
  }
  return undefined;
}

function resolveNextModelAndEffort(st, body) {
  const prevModel = st.model || null;
  const nextModel = body.model || prevModel;
  const modelChanged = Boolean(body.model && prevModel && body.model !== prevModel);
  let nextEffort;
  if (body.effort) {
    nextEffort = body.effort;
  } else if (modelChanged) {
    nextEffort = null;
  } else {
    nextEffort = st.effort || null;
  }
  return { model: nextModel, effort: nextEffort };
}

function withPreferredModel(body, selection, defaults = {}, inheritedModel) {
  const preferredModel = selection.model || defaults.model;
  const model = body.model || preferredModel;
  const bodySwitched = Boolean(body.model && (preferredModel || inheritedModel) && body.model !== (preferredModel || inheritedModel));
  const selectionSwitched = Boolean(selection.model && selection.model !== defaults.model);
  const preferredEffort = selection.effort || (selectionSwitched ? undefined : defaults.effort);
  const effort = body.effort || (bodySwitched ? undefined : preferredEffort);
  return { ...body, model, effort };
}

function currentPanelThread(scope) {
  const bound = preferences.bound(scope.owner);
  if (scope.threadIds.includes(bound)) return bound;
  return sessionManagement?.hasKnownStores() ? null : scope.anchor;
}

function managementRpcTimeout() {
  const configured = Number(process.env.CODEX_BRIDGE_MANAGEMENT_RPC_MS ?? 20_000);
  return Number.isSafeInteger(configured) && configured >= 100 && configured <= 20_000 ? configured : 20_000;
}

function authorizeManagePanel(ticket, threadId) {
  const scope = panelAccess.scope(ticket, threadId);
  if (scope.cap !== "manage") throw Object.assign(new Error("A managing panel ticket is required"), { statusCode: 403, code: "MANAGE_FORBIDDEN" });
  return scope;
}

function managementError(err) {
  return Object.fromEntries(["opId", "outcome", "code", "descendants", "observedState", "stillBlocking"].filter(key => err[key] !== undefined).map(key => [key, err[key]]));
}

function managementLogIds() {
  return fs.readdirSync(LOGS_DIR, { withFileTypes: true }).filter(entry => entry.isFile() && entry.name.endsWith(".jsonl"))
    .map(entry => entry.name.slice(0, -6)).filter(id => threadIdPattern.test(id));
}

function completeManagementBackfill(store, scope, local, logIds, codex, options) {
  if (codex.codexMetaVersion && [...codex.reads.values()].every(read => read.columns.includes("source"))) {
    const already = new Map(local.lineage.map(row => [row.threadId, row]));
    const missingLogs = logIds.filter(id => !already.has(id) && !persistedExclusions.has(id));
    if (!missingLogs.length && local.backfillComplete) return;
    const priorPartitions = sessionManagement.foreignLineageIds(scope, options);
    const eligible = new Map(missingLogs.filter(id => !priorPartitions.has(id)).map(id => [id,
      parseSessionSource(codex.reads.get(id)?.row?.source)]));
    let frontier = [...eligible.values()].map(source => source.parentThreadId).filter(Boolean);
    for (let depth = 0; depth < 8 && frontier.length; depth++) {
      const missing = [...new Set(frontier)].filter(id => !eligible.has(id) && !already.has(id) && !priorPartitions.has(id) && !persistedExclusions.has(id));
      if (!missing.length) break;
      const ancestors = store.readSnapshot(missing, options);
      if (!ancestors.codexMetaVersion) return;
      frontier = [];
      for (const id of missing) {
        const source = parseSessionSource(ancestors.reads.get(id)?.row?.source);
        if (source.kind === "subagent_spawn") {
          eligible.set(id, source);
          if (source.parentThreadId) frontier.push(source.parentThreadId);
        }
      }
    }
    const records = [];
    for (const [id, source] of eligible) {
      if (source.kind === "top_level") {
        const root = { threadId: id, rootThreadId: id, origin: "codex" };
        records.push(root);
        already.set(id, root);
      }
    }
    for (let depth = 0; depth < 8; depth++) {
      let added = 0;
      for (const [id, source] of eligible) {
        if (already.has(id) || source.kind !== "subagent_spawn") continue;
        const parent = already.get(source.parentThreadId);
        if (!parent || parent.revokedAt) continue;
        const edge = { threadId: id, rootThreadId: parent.rootThreadId, parentThreadId: source.parentThreadId, origin: "codex" };
        already.set(id, edge);
        records.push(edge);
        added += 1;
      }
      if (!added) break;
    }
    if (records.length || !local.backfillComplete) {
      sessionManagement.saveLineage(scope, records, { ...options, insertOnly: true, backfillComplete: true });
    }
  }
}

function observeArchivedBindings(scope, reads, options, panelOwner) {
  const archived = new Map([...reads].filter(([, read]) => read.row?.archived === true));
  if (!archived.size) return;
  const local = sessionManagement.readSnapshot(scope, options);
  for (const row of local.bindings ?? []) {
    const read = archived.get(row.threadId);
    if (row.status === "active" && read) {
      sessionManagement.clearBoundIfMatch(scope, row.owner, row.threadId, row.bindingGen, read, options);
    }
  }
  // A restored owner is only a hint for finding a legacy projection. The repair
  // records a negative binding after checking the file and lineage, never ownership.
  const legacyOwners = new Set([panelOwner, ...[...archived.keys()].map(id => threadOwners.get(id)?.ownerConversationId)]);
  const knownBindings = new Set((local.bindings ?? []).map(row => row.owner));
  for (const owner of legacyOwners) {
    if (!owner || knownBindings.has(owner)) continue;
    const read = archived.get(preferences.legacyBound(owner));
    if (read) sessionManagement.invalidateLegacyArchivedBinding(scope, owner, read, options);
  }
}

function usageCatalog(scope, local) {
  return { storeInstanceId: scope.storeInstanceId, localMgmtVersion: local.localMgmtVersion, backfillComplete: local.backfillComplete,
    verifiedLineage: local.lineage.map(row => ({ threadId: row.threadId, rootThreadId: row.rootThreadId,
      parentThreadId: row.parentThreadId, revokedAt: row.revokedAt })) };
}

async function sessionCatalog(owner) {
  const store = managedCodexStore;
  const scope = store?.verifiedStatus();
  if (!scope?.storeVerified) return null;
  const logIds = managementLogIds();
  const candidates = [...new Set([...logIds, ...threadIdentities.keys()])];
  const codex = store.readSnapshot(candidates);
  let local = replayManagementLineage(scope, sessionManagement.readSnapshot(scope));
  if (!local.storeVerified) return null;
  if (!codex.codexMetaVersion) return usageCatalog(scope, local);
  completeManagementBackfill(store, scope, local, logIds, codex);
  observeArchivedBindings(scope, codex.reads, undefined, owner);
  local = sessionManagement.readSnapshot(scope);
  const renames = new Map(local.renames.map(row => [row.threadId, row]));
  const archives = new Set(local.archives.map(row => row.threadId));
  const bound = new Set(local.bindings.filter(row => row.status === "active").map(row => row.threadId));
  const leased = new Set(local.leases.map(row => row.threadId));
  const owners = new Map(local.owners.map(row => [row.threadId, row.ownerConversationId]));
  const legacyBound = legacyBindingIds();
  const fenced = new Set(local.pendingOps.flatMap(op => [op.threadId, ...(op.observedState?.descendants ?? [])]));
  const sessionMeta = Object.create(null);
  const roots = local.lineage.filter(row => row.revokedAt === null && row.threadId === row.rootThreadId);
  const alternateNames = new Map();
  await Promise.all(roots.map(async ({ threadId }) => {
    const read = codex.reads.get(threadId);
    if (read?.rowStatus !== "present" || ["legacy", "paginated"].includes(read.row.history_mode)) return;
    try {
      const data = await rpcCall("thread/read", { threadId, includeTurns: false }, 900);
      if (typeof data?.thread?.name === "string") alternateNames.set(threadId, data.thread.name);
    } catch {}
  }));
  for (const row of roots) {
    if (row.revokedAt !== null || row.threadId !== row.rootThreadId) continue;
    const read = codex.reads.get(row.threadId);
    const codexRow = read?.row;
    const rename = renames.get(row.threadId);
    const belongs = owners.get(row.threadId) === owner;
    const subtree = local.lineage.filter(item => item.rootThreadId === row.threadId && item.revokedAt === null).map(item => item.threadId);
    const idle = !subtree.some(id => fenced.has(id)) && !managementBusy(subtree);
    sessionMeta[row.threadId] = { archived: codexRow?.archived === true || archives.has(row.threadId),
      name: codexRow?.displayName ?? alternateNames.get(row.threadId) ?? (read?.rowStatus === "absent_confirmed" && rename?.source === "local_only" ? rename.name : null),
      owned: belongs, idle, historyEligible: !bound.has(row.threadId) && !leased.has(row.threadId) && !legacyBound.has(row.threadId),
      sharedEligible: !leased.has(row.threadId) && (bound.has(row.threadId) || !legacyBound.has(row.threadId)) };
  }
  const binding = local.bindings.find(row => row.owner === owner);
  return { ...usageCatalog(scope, local), codexMetaVersion: codex.codexMetaVersion,
    sessionMeta, codexRows: [...codex.reads.values()].filter(item => item.rowStatus === "present").map(({ row }) => ({
      id: row.id, cwd: row.cwd, model: row.model, source: row.source, agentNickname: row.agent_nickname, agentRole: row.agent_role,
    })),
    bindingGen: binding?.bindingGen ?? 0, bindingThreadId: binding?.status === "active" ? binding.threadId : null };
}

async function handleSessionManagementApi(req, res, pathname, auth) {
  if (req.method !== "POST") return false;
  const panel = pathname.startsWith("/panel/");
  const action = pathname.split("/").at(-1);
  const operation = pathname.match(/^\/ops\/([A-Za-z0-9_-]{1,128})\/reconcile$/);
  const manage = (pathname === `/${action}` || pathname === `/panel/${action}`) && sessionActions.has(action);
  const history = pathname === "/manage/history";
  const shared = pathname === "/manage/shared";
  const grant = pathname === "/panel/manage-grant";
  const lease = pathname === "/panel/lease";
  const unbind = pathname === "/panel/unbind";
  if (!manage && !history && !shared && !grant && !operation && !lease && !unbind) return false;
  const panelAuth = auth.startsWith("Panel ");
  const usePanel = (manage && panel) || lease || unbind || (operation && panelAuth);
  if (usePanel ? !panelAuth : auth !== `Bearer ${authToken}`) {
    jsonResponse(res, usePanel ? 403 : 401, { error: "No session management authorization" });
    return true;
  }
  const abort = new AbortController();
  const disconnected = () => abort.abort();
  res.once("close", disconnected);
  try {
    if (!codexReady) throw Object.assign(new Error("Bridge app-server is not ready"), { statusCode: 503, code: "STORE_UNVERIFIED" });
    const body = await readJsonBody(req);
    if (grant) {
      const owner = normalizeConversationId(body.ownerConversationId);
      const { scope } = await sessionController.getAuthority();
      const result = await withThreadLock(body.threadId, () => {
        if (!owner || typeof body.threadId !== "string" || sessionManagement.getOwner(scope, body.threadId)?.ownerConversationId !== owner) {
          throw Object.assign(new Error("Thread ownership is unverified"), { statusCode: 403, code: "MANAGE_FORBIDDEN" });
        }
        return { ticket: panelAccess.issue(owner, body.threadId, "manage") };
      }, { deadlineMs: Date.now() + 3000, signal: abort.signal });
      jsonResponse(res, 200, result);
    } else if (lease || unbind) {
      if (!threadIdPattern.test(body.threadId ?? "")) throw Object.assign(new Error("Invalid thread ID"), { statusCode: 400 });
      const result = await withThreadLock(body.threadId, async () => {
        const options = { deadlineMs: Date.now() + 2000, signal: abort.signal };
        const { owner } = authorizeManagePanel(auth.slice(6), body.threadId);
        const { scope } = await sessionController.getAuthority({ options });
        if (sessionManagement.getOwner(scope, body.threadId, options)?.ownerConversationId !== owner) throw Object.assign(new Error("Thread ownership is unverified"), { statusCode: 403 });
        if (options.signal.aborted || Date.now() >= options.deadlineMs) throw Object.assign(new Error("Operation expired before dispatch"), {
          statusCode: options.signal.aborted ? 503 : 408, outcome: "not_dispatched",
        });
        if (lease) {
          const leaseMs = body.leaseMs ?? 60_000;
          if (!Number.isSafeInteger(leaseMs) || leaseMs < 1000 || leaseMs > 300_000) throw Object.assign(new Error("Invalid lease duration"), { statusCode: 400 });
          return { changed: sessionManagement.changeLease(scope, body.threadId, {
            holderId: body.holderId, ownerConversationId: owner, expiresAt: body.release === true ? null : Date.now() + leaseMs,
          }, options) };
        }
        if (!Number.isSafeInteger(body.bindingGen) || body.bindingGen < 1) throw Object.assign(new Error("Invalid binding generation"), { statusCode: 400 });
        return { changed: sessionManagement.unbind(scope, owner, body.threadId, body.bindingGen, options) };
      }, { deadlineMs: Date.now() + 3000, signal: abort.signal });
      jsonResponse(res, 200, result);
    } else {
      const origin = operation && req.headers["x-management-origin"];
      const context = usePanel ? { mode: "panel", ticket: auth.slice(6) } :
        { mode: shared || origin === "sidecar-shared" ? "shared" : history || origin === "sidecar-history" ? "history" : "cli" };
      const result = operation ? await sessionController.reconcile(operation[1], context, authorizeManagePanel, { signal: abort.signal }) :
        await sessionController.manage(history || shared ? body.action : action, body, context, authorizeManagePanel, { signal: abort.signal, rpcTimeoutMs: managementRpcTimeout() });
      jsonResponse(res, result?.outcome === "unknown" ? 409 : result?.outcome === "failed" ? 409 : 200, result);
    }
  } catch (error) {
    if (!res.destroyed && !res.writableEnded) jsonResponse(res, error.statusCode || 500, { error: error.message, ...managementError(error) });
  } finally { res.off("close", disconnected); }
  return true;
}

function rememberBinding(st) {
  try {
    preferences.bind(st.ownerConversationId, st.threadId);
    return { ok: true };
  } catch (err) {
    logDaemon(`保存当前对话绑定失败：${err.message}`);
    return { ok: false, error: err.message };
  }
}

function sessionSelection(st, body) {
  return st.ownerConversationId === normalizeConversationId(body.ownerConversationId)
    ? preferences.selection(st.ownerConversationId, st.threadId) : {};
}

function consumeSelection(owner, threadId, selection) {
  if (!Object.keys(selection).length) return;
  try {
    preferences.withSessionLock(() => {
      const latest = preferences.selection(owner, threadId);
      const clear = Object.fromEntries(Object.entries(selection)
        .filter(([key, value]) => latest[key] === value).map(([key]) => [key, ""]));
      if (!Object.keys(clear).length) return;
      preferences.saveSelection(owner, threadId, clear);
    });
  } catch (err) {
    logDaemon(`清理已应用的会话设置失败：${err.message}`);
  }
}

function maybeOpenDesktop(threadId) {
  if (preferences.settings().openDesktop) openDesktop(threadId);
}

let latestCatalog = { models: [], catalogComplete: false };

async function readModels(limit, maxPages) {
  const models = [];
  const cursors = new Set();
  let cursor;
  for (let page = 0; page < maxPages && models.length < limit; page++) {
    const result = await rpcCall("model/list", { limit: Math.min(100, limit - models.length), ...(cursor ? { cursor } : {}) });
    const remaining = limit - models.length;
    const rows = result.data || result.models || [];
    for (const raw of rows.slice(0, remaining)) {
      models.push({
        id: raw.id || raw.model || raw.slug, displayName: raw.displayName || raw.id,
        defaultReasoningEffort: raw.defaultReasoningEffort || null,
        supportedReasoningEfforts: (raw.supportedReasoningEfforts || []).map(item => item.reasoningEffort),
        isDefault: Boolean(raw.isDefault), ...modelServiceTiers(raw),
      });
    }
    if (rows.length > remaining) return { models, catalogComplete: false };
    cursor = result.nextCursor;
    if (!cursor || cursors.has(cursor)) break;
    cursors.add(cursor);
  }
  return { models, catalogComplete: !cursor };
}

async function modelList(limit) {
  return (await readModels(limit, limit)).models;
}

async function fetchFullModelCatalog({ allowMissingConfig = false } = {}) {
  const catalog = await readModels(500, 5);
  let config;
  try {
    const response = await rpcCall("config/read", { includeLayers: false });
    config = response.config || {};
  } catch (err) {
    if (!allowMissingConfig || !err.rpcError) throw err;
    config = {};
  }
  const configuredTier = config.service_tier;
  latestCatalog = { ...catalog, configuredModel: config.model ?? null, configuredEffort: config.model_reasoning_effort ?? null,
    configuredServiceTier: isValidServiceTierString(configuredTier) ? configuredTier : "",
    anyServiceTiersKnown: catalog.models.some(m => m.serviceTiersKnown) };
  return latestCatalog;
}

async function dispatchCatalog() {
  try { return await fetchFullModelCatalog({ allowMissingConfig: true }); }
  catch (err) {
    if (!err.rpcError) throw err;
    return { models: [], catalogComplete: false };
  }
}

function tierFields(record) {
  return record && Object.hasOwn(record, "serviceTier")
    ? { serviceTier: record.serviceTier, serviceTierName: record.serviceTierName ?? null } : {};
}

function tierName(tier, modelDef) {
  return tier && tier !== "default" ? modelDef?.serviceTiers.find(t => t.id === tier)?.name || fallbackDisplayName(tier) : null;
}

function decodeReportedTier(raw, model, catalog) {
  const def = targetModelDef(catalog, model);
  const value = extractUpstreamServiceTier({ serviceTier: raw }, def).value;
  return { serviceTier: value, serviceTierName: tierName(value, def) };
}

function checkTierInput(body, { allowEmpty = false } = {}) {
  if (Object.hasOwn(body, "serviceTier") && !isValidServiceTierString(body.serviceTier, { allowEmpty })) {
    throw Object.assign(new Error("Invalid serviceTier."), { statusCode: 400 });
  }
}

function overridePlan(catalog, cli, selection, defaults, source, isStart = false) {
  const chosen = withPreferredModel(cli, selection, defaults, source?.model);
  const layers = [cli, selection, defaults];
  const modelIndex = layers.findIndex(layer => layer.model);
  const tierIndex = layers.findIndex(layer => layer.serviceTier);
  const def = targetModelDef(catalog, chosen.model || source?.model);
  const rpcOverrides = {};
  if (chosen.model) rpcOverrides.model = chosen.model;
  if (chosen.effort) rpcOverrides.effort = chosen.effort;
  if (tierIndex !== -1) {
    const raw = layers[tierIndex].serviceTier;
    const serviceTier = normalizeServiceTierForModel(raw, def);
    if (isStart && modelIndex !== -1 && tierIndex > modelIndex && serviceTier !== "default" &&
        !def?.serviceTiers.some(t => t.id === serviceTier)) return { rpcOverrides };
    const validated = validateSelection(catalog, { model: chosen.model, serviceTier: raw },
      { changedKeys: ["serviceTier"], scope: "dispatch", boundModel: source?.model });
    rpcOverrides.serviceTier = validated.serviceTier;
    return { rpcOverrides, serviceTierSource: ["cli", "session", "global"][tierIndex] };
  }
  if (source?.model && chosen.model && chosen.model !== source.model && source.serviceTier && source.serviceTier !== "default" &&
      def?.serviceTiersKnown && !def.serviceTiers.some(t => t.id === normalizeServiceTierForModel(source.serviceTier, def))) {
    rpcOverrides.serviceTier = "default";
    return { rpcOverrides, serviceTierSource: "auto_downgrade" };
  }
  return { rpcOverrides };
}

function reportedSettings(settings, previous) {
  const fields = {};
  if (Object.hasOwn(settings, "model") && settings.model) fields.model = settings.model;
  const changed = Boolean(fields.model && previous.model && fields.model !== previous.model);
  if (Object.hasOwn(settings, "effort")) fields.effort = settings.effort;
  else if (changed) fields.effort = null;
  const def = targetModelDef(latestCatalog, fields.model || previous.model);
  const tier = extractUpstreamServiceTier(settings, def);
  if (tier.present || changed) {
    fields.serviceTier = tier.value ?? null;
    fields.serviceTierName = tierName(fields.serviceTier, def);
  }
  return fields;
}

function writeThreadFields(st, fields) {
  for (const [key, value] of Object.entries(fields)) {
    // An echo of the current model leaves dependent effort/tier observations valid.
    if (key === "model" && value === st.model) continue;
    st[key] = value;
    if (Object.hasOwn(st.fieldRevisions, key)) st.fieldRevisions[key]++;
  }
  st.settingsRevision++;
  syncIdentityMetadata(st);
}

function threadEffective(st) {
  return { model: st.model, effort: st.effort, serviceTier: st.serviceTier ?? null };
}

const loggedSelections = new Map();
function readLoggedThreadSelection(tid) {
  if (!threadIdPattern.test(tid)) return {};
  const file = path.join(LOGS_DIR, tid + ".jsonl");
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) return {};
  const version = `${stat.mtimeMs}:${stat.size}`;
  const cached = loggedSelections.get(tid);
  if (cached?.version === version) return cached.selection;
  const selection = {};
  let hasExplicitEffortMeta = false;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row || !["thread_meta", "thread_settings", "supervisor_prompt"].includes(row.kind) || row.committed === false) continue;
    const applied = row.appliedThreadFields;
    if (!applied && row.threadConfigApplied === false) continue;
    const modelChanged = Boolean(row.model && selection.model && row.model !== selection.model);
    if (row.model && (!applied || applied.model)) selection.model = row.model;
    if (row.kind === "thread_meta" && Object.hasOwn(row, "effort")) hasExplicitEffortMeta = true;
    if (!applied && row.kind === "supervisor_prompt") {
      // Legacy prompts often wrote null for an omitted effort. Only explicit metadata or a model switch clears it.
      if (row.effort || row.effortExplicit || (hasExplicitEffortMeta && Object.hasOwn(row, "effort")) || modelChanged) {
        selection.effort = row.effort || null;
      }
    } else if (Object.hasOwn(row, "effort") && (!applied || applied.effort)) {
      selection.effort = row.effort;
    } else if (row.kind === "thread_meta" && modelChanged) {
      selection.effort = null;
    }
    if ((Object.hasOwn(row, "serviceTier") || row.serviceTierConfirmed === false) && (!applied || applied.serviceTier)) {
      Object.assign(selection, row.serviceTierConfirmed === false ? { serviceTier: null, serviceTierName: null } : tierFields(row));
    }
  }
  setBoundedMap(loggedSelections, tid, { version, selection }, 100);
  return selection;
}

function resolveBoundSelection(tid) {
  const memory = {};
  for (const layer of [threadIdentities.get(tid), threads.get(tid)]) {
    if (!layer) continue;
    for (const key of ["model", "effort"]) if (Object.hasOwn(layer, key)) memory[key] = layer[key];
    Object.assign(memory, tierFields(layer));
  }
  const missing = ["model", "effort", "serviceTier"].some(key => !Object.hasOwn(memory, key));
  const disk = tid && missing ? readLoggedThreadSelection(tid) : {};
  return { model: null, effort: null, ...disk, ...memory };
}

function settingsChanged() {
  return Object.assign(new Error("Thread settings changed during dispatch. Retry with the current configuration."),
    { statusCode: 409, extra: { code: "THREAD_SETTINGS_CHANGED" } });
}

function inheritedTierFields(st) {
  return tierFields(Object.hasOwn(st, "serviceTier") ? st : resolveBoundSelection(st.threadId));
}

function prepareTurnStartContext(st, body) {
  const modelChanged = Boolean(body.model && body.model !== st.model);
  return {
    snapshot: { ...resolveNextModelAndEffort(st, body), ...inheritedTierFields(st) },
    invalidateTier: Boolean(body.serviceTier || modelChanged), requestedTier: body.serviceTier,
    threadReport: {}, turnReports: new Map(), catalog: latestCatalog,
    fieldRevisions: { ...st.fieldRevisions }, preActiveTurnId: st.activeTurnId,
    preHasUnobservedActiveTurn: st.hasUnobservedActiveTurn,
    preWasBusy: Boolean(st.activeTurnId || st.status === "running" || st.status === "waiting_input" || st.hasUnobservedActiveTurn),
    preStartedSnapshot: new Set(st.startedTurnIds), expectedEpoch: st.turnEpoch,
  };
}

function finalizeTurnStart(st, turnId, ctx) {
  const known = turnId && (turnId === ctx.preActiveTurnId || ctx.preStartedSnapshot.has(turnId));
  const alreadyActive = turnId && st.activeTurnId === turnId;
  const started = !known && st.turnStartedEventEmitted.has(turnId);
  const previousEnded = ctx.preActiveTurnId && !ctx.preHasUnobservedActiveTurn && !known && st.completedTurnIds.has(ctx.preActiveTurnId);
  const admitted = markTurnStartedIfNotFinished(st, turnId, ctx.expectedEpoch);
  if (!turnId || !(admitted || (st.completedTurnIds.has(turnId) && !st.supersededTurnIds.has(turnId) && st.lastTurnId === turnId))) {
    return { committed: false, threadConfigApplied: false, turnConfigApplied: false, appliedThreadFields: {}, turnEffective: null };
  }
  const turnConfigApplied = Boolean((!ctx.preWasBusy || previousEnded) && (started || (admitted && !alreadyActive && !known)));
  return commitAdmittedTurnSelection(st, turnId, ctx, turnConfigApplied);
}

function commitAdmittedTurnSelection(st, turnId, ctx, turnConfigApplied) {
  const { model, effort } = ctx.snapshot;
  const modelCanApply = st.fieldRevisions.model === ctx.fieldRevisions.model;
  const fields = {};
  const correction = {};
  const matched = ctx.turnReports.get(turnId);
  if (modelCanApply) {
    const keepReportedModel = (ctx.threadReport.modelReported || matched?.modelReported) && st.model !== model;
    if (!keepReportedModel) {
      fields.model = model;
      if (st.fieldRevisions.effort === ctx.fieldRevisions.effort) fields.effort = effort;
    }
  }
  const tierUnchanged = st.fieldRevisions.serviceTier === ctx.fieldRevisions.serviceTier;
  if (ctx.invalidateTier && ((modelCanApply && tierUnchanged) || st.fieldRevisions.serviceTier === ctx.lastTierReportRevision)) {
    const threadTier = ctx.threadReport.tier;
    const turnTier = matched?.tier;
    const evidence = turnTier && (!threadTier || turnTier.revision > threadTier.revision) ? turnTier : threadTier;
    const finalModel = fields.model ?? st.model;
    const decoded = decodeReportedTier(evidence?.raw ?? null, finalModel, ctx.catalog);
    if (!evidence || decoded.serviceTier !== st.serviceTier || decoded.serviceTierName !== st.serviceTierName) {
      Object.assign(fields, decoded);
      if (evidence) Object.assign(correction, { model: finalModel, ...decoded });
    }
  } else if (!ctx.invalidateTier && modelCanApply && tierUnchanged && !Object.hasOwn(st, "serviceTier")) {
    Object.assign(fields, tierFields(ctx.snapshot));
  }
  writeThreadFields(st, fields);
  const rec = st.turnConfigById.get(turnId);
  if (rec && turnConfigApplied) {
    rec.requestedServiceTier = ctx.requestedTier ?? null;
    if (!rec.reportedModel && rec.model !== model) {
      rec.model = model;
      if (rec.reportedServiceTier && Object.hasOwn(rec, "rawReportedTier")) {
        const decoded = decodeReportedTier(rec.rawReportedTier, model, ctx.catalog);
        if (decoded.serviceTier !== rec.serviceTier || decoded.serviceTierName !== rec.serviceTierName) {
          Object.assign(rec, decoded);
          Object.assign(correction, { turnId, turnModel: model, turnServiceTier: rec.serviceTier, turnServiceTierName: rec.serviceTierName });
        }
      }
    }
    if (!rec.reportedEffort && rec.model === model) rec.effort = effort;
    if (!rec.reportedServiceTier) {
      rec.serviceTier = ctx.invalidateTier ? null : ctx.snapshot.serviceTier ?? null;
      rec.serviceTierName = rec.serviceTier ? ctx.snapshot.serviceTierName : null;
      rec.serviceTierConfirmed = rec.serviceTier !== null;
    }
    if (st.activeTurnId === turnId) {
      st.activeTurnModel = rec.model;
      st.activeTurnEffort = rec.effort;
      st.activeTurnServiceTier = rec.serviceTier;
      st.activeTurnServiceTierName = rec.serviceTierName;
    }
  }
  if (Object.keys(correction).length) appendThreadLog(st, { kind: "thread_settings", scopedSettingsFormat: 2, ...correction });
  const appliedThreadFields = Object.fromEntries(["model", "effort", "serviceTier"].filter(key => Object.hasOwn(fields, key)).map(key => [key, true]));
  return { committed: true, threadConfigApplied: Object.keys(fields).length > 0, turnConfigApplied, appliedThreadFields,
    turnEffective: rec ? threadEffective(rec) : { model: null, effort: null, serviceTier: null } };
}

function invalidateUnknownOutcome(st, before, err) {
  if (!st || !(err.outcomeUnknown || err.code === "RPC_TIMEOUT" || err.code === "RPC_DISCONNECTED")) return;
  const ident = threadIdentities.get(st.threadId);
  if (threads.get(st.threadId) !== st || ident?.kind !== "managed_root" || ident.sourceVerified === false ||
      st.fieldRevisions.model !== before.model || st.fieldRevisions.serviceTier !== before.serviceTier) return;
  const fields = { serviceTier: null, serviceTierName: null };
  writeThreadFields(st, fields);
  appendThreadLog(st, { kind: "thread_settings", scopedSettingsFormat: 2, action: "rpc_outcome_unknown", ...fields });
}

async function dispatchTurn(st, body, action, mode, verify) {
  const params = { threadId: st.threadId, input: makeTextInput(body.prompt) };
  for (const key of ["model", "effort", "serviceTier"]) if (body[key]) params[key] = body[key];
  if (action === "send" || action === "start") {
    if (body.cwd) params.cwd = body.cwd;
    if (body.approvalPolicy) params.approvalPolicy = body.approvalPolicy;
  }
  applyCollaborationMode(params, body, st);
  const ctx = prepareTurnStartContext(st, body);
  if (ctx.invalidateTier) st.pendingTierInvalidatingOps.add(ctx);
  try {
    const response = await rpcCall("turn/start", params);
    verify?.();
    const turnId = response.turn?.id || response.turnId || null;
    const info = finalizeTurnStart(st, turnId, ctx);
    const effective = threadEffective(st);
    if (st.ownerConversationId) refreshConversationFlags(st.ownerConversationId);
    appendThreadLog(st, { kind: "supervisor_prompt", action, turnId, prompt: body.prompt, mode,
      model: effective.model, effort: effective.effort, effortExplicit: true, ...info,
      requestedServiceTier: ctx.requestedTier ?? null, serviceTier: effective.serviceTier,
      serviceTierName: st.serviceTierName ?? null, serviceTierConfirmed: effective.serviceTier !== null, serviceTierExplicit: true });
    return { turnId, committed: info.committed, effective, turnEffective: info.turnEffective,
      ...(ctx.requestedTier ? { requested: { serviceTier: ctx.requestedTier },
        serviceTierUnconfirmed: effective.serviceTier !== ctx.requestedTier || info.turnEffective?.serviceTier !== ctx.requestedTier } : {}) };
  } catch (err) {
    if (ctx.invalidateTier) invalidateUnknownOutcome(st, ctx.fieldRevisions, err);
    throw err;
  } finally {
    st.pendingTierInvalidatingOps.delete(ctx);
  }
}

function isNoActiveTurnError(err) {
  if (!err || err.code === "RPC_TIMEOUT") return false;
  const msg = String(err.rpcError?.message || err.message || "").toLowerCase();
  return msg.includes("no active turn") || msg.includes("not running") || msg.includes("turn not active");
}

function buildServerRequestResponse(entry, body) {
  const V2_DECISIONS = new Set(["accept", "acceptForSession", "decline", "cancel"]);

  if (entry.method === "item/commandExecution/requestApproval" || entry.method === "item/fileChange/requestApproval") {
    if (!body.decision || !V2_DECISIONS.has(body.decision)) {
      const err = new Error(`Explicit --decision required (${Array.from(V2_DECISIONS).join("|")}) for ${entry.method}`);
      err.statusCode = 400;
      throw err;
    }
    return { decision: body.decision };
  }

  if (entry.method === "applyPatchApproval" || entry.method === "execCommandApproval") {
    if (!body.decision || !V2_DECISIONS.has(body.decision)) {
      const err = new Error(`Explicit --decision required (${Array.from(V2_DECISIONS).join("|")}) for ${entry.method}`);
      err.statusCode = 400;
      throw err;
    }
    const map = {
      accept: "approved",
      acceptForSession: "approved_for_session",
      decline: { denied: { rejection: body.reason || "Declined by supervisor" } },
      cancel: "abort",
    };
    return { decision: map[body.decision] };
  }

  if (entry.method === "item/permissions/requestApproval") {
    const hasPermissions = Object.prototype.hasOwnProperty.call(body, "permissions") && body.permissions !== undefined;
    if (!body.decision && !hasPermissions) {
      const err = new Error("Explicit --decision (accept|acceptForSession|decline|cancel) or --permissions JSON required");
      err.statusCode = 400;
      throw err;
    }
    if (hasPermissions && (!body.permissions || typeof body.permissions !== "object" || Array.isArray(body.permissions))) {
      const err = new Error("Invalid --permissions value: must be a JSON object");
      err.statusCode = 400;
      throw err;
    }
    if (body.decision && !V2_DECISIONS.has(body.decision)) {
      const err = new Error(`Invalid --decision for permissions approval: ${body.decision}`);
      err.statusCode = 400;
      throw err;
    }
    const declined = body.decision === "decline" || body.decision === "cancel";
    const scope = body.scope || (body.decision === "acceptForSession" ? "session" : "turn");
    if (scope !== "turn" && scope !== "session") {
      const err = new Error("Invalid --scope (must be turn or session)");
      err.statusCode = 400;
      throw err;
    }
    return {
      permissions: declined ? {} : (hasPermissions ? body.permissions : (entry.params?.permissions || {})),
      scope,
    };
  }

  if (entry.method === "item/tool/call") {
    const replyText = body.answer !== undefined ? String(body.answer).trim() : "";
    if (!replyText) {
      const err = new Error("Explicit non-empty --answer is required to reply to message_supervisor");
      err.statusCode = 400;
      throw err;
    }
    return {
      success: true,
      contentItems: [{ type: "inputText", text: replyText }],
    };
  }

  if (entry.method === "item/tool/requestUserInput") {
    const questions = Array.isArray(entry.params?.questions) ? entry.params.questions : [];
    const validIds = new Set(questions.map((q) => q.id));
    let answers = body.answers;

    if (!answers && body.answer !== undefined) {
      if (questions.length > 1) {
        const err = new Error(`Multiple questions (${questions.map((q) => q.id).join(", ")}); pass --answers JSON mapping each question id`);
        err.statusCode = 400;
        throw err;
      }
      const firstId = questions[0]?.id;
      if (!firstId) {
        const err = new Error("No question id found in requestUserInput params; pass --answers JSON");
        err.statusCode = 400;
        throw err;
      }
      answers = { [firstId]: { answers: Array.isArray(body.answer) ? body.answer.map(String) : [String(body.answer)] } };
    }

    if (!answers || typeof answers !== "object" || Array.isArray(answers)) {
      const err = new Error("Explicit --answer or --answers JSON required for requestUserInput");
      err.statusCode = 400;
      throw err;
    }

    for (const [qId, val] of Object.entries(answers)) {
      if (validIds.size > 0 && !validIds.has(qId)) {
        const err = new Error(`Unknown question id "${qId}". Expected: ${Array.from(validIds).join(", ")}`);
        err.statusCode = 400;
        throw err;
      }
      if (!val || typeof val !== "object" || !Array.isArray(val.answers) || !val.answers.every((x) => typeof x === "string")) {
        const err = new Error(`Invalid answers format for "${qId}". Expected { "answers": ["..."] }`);
        err.statusCode = 400;
        throw err;
      }
    }
    return { answers };
  }

  const err = new Error(`Unsupported server request method: ${entry.method}`);
  err.statusCode = 400;
  throw err;
}

function validateMode(mode) {
  if (mode === undefined || mode === null || mode === "") return null;
  if (mode !== "plan" && mode !== "default") {
    const err = new Error(`Invalid mode "${mode}" (expected "plan" or "default")`);
    err.statusCode = 400;
    throw err;
  }
  return mode;
}

function applyCollaborationMode(turnParams, body, st) {
  const mode = validateMode(body.mode);
  if (!mode) return null;
  const effModel = body.model || st.model;
  if (!effModel) {
    const err = new Error("--mode requires a known model (pass --model or start/resume the thread first)");
    err.statusCode = 400;
    throw err;
  }
  const effEffort = body.effort || ((!body.model || body.model === st.model) ? st.effort : null);
  turnParams.collaborationMode = {
    mode,
    settings: {
      model: effModel,
      ...(effEffort ? { reasoning_effort: effEffort } : {}),
    },
  };
  return mode;
}

function handleHookPoll(body) {
  const now = Date.now();
  pruneExpiredBatchesAndNotifications(now);

  const conversationId = normalizeConversationId(body.conversationId);
  const hookEventName = typeof body.hookEventName === "string" ? body.hookEventName : "";
  if (!conversationId || (hookEventName !== "PreInvocation" && hookEventName !== "Stop")) {
    return { instanceId: INSTANCE_ID, action: "none" };
  }

  let claimableNotifCount = 0;
  let overflowTotalUnreported = 0;
  let unreadPendingCount = 0;
  let unresolvedPendingCount = 0;
  let runningUnwaitedCount = 0;
  const preThreads = new Set();
  const stopThreads = new Set();

  for (const st of threads.values()) {
    if (st.ownerConversationId !== conversationId) continue;

    let threadHasPreItem = false;
    let threadHasStopItem = false;

    for (const n of st.hookNotifications) {
      if (n.ownerGen !== st.ownerGen || n.retired) continue;
      if (n.leaseBatchId && now < n.leaseUntil) continue;
      if (!n.inboxOnly && hasEligibleWaiterForEvent(st, n.seq, "critical")) continue;
      claimableNotifCount++;
      threadHasPreItem = true;
      threadHasStopItem = true;
    }

    const unreportedOverflow = Math.max(0, st.overflowTotal - st.overflowAckedThrough);
    if (unreportedOverflow > 0) {
      // Hook overflows are NOT masked by ordinary /wait (which cannot report Hook overflow)
      overflowTotalUnreported += unreportedOverflow;
      threadHasPreItem = true;
      threadHasStopItem = true;
    }

    for (const r of pendingServerRequests.values()) {
      if (r.retired || r.threadId !== st.threadId || r.ownerGen !== st.ownerGen) continue;
      if (st.activeTurnId && r.turnId && r.turnId !== st.activeTurnId) continue;
      if (hasEligibleWaiterForPending(st, r)) continue;
      unresolvedPendingCount++;
      threadHasStopItem = true;
      if (!r.inboxRead) {
        unreadPendingCount++;
        threadHasPreItem = true;
      }
    }

    if (st.status === "running" && !hasEligibleWaiterForFuture(st)) {
      runningUnwaitedCount++;
    }

    if (threadHasPreItem) preThreads.add(st.threadId);
    if (threadHasStopItem) stopThreads.add(st.threadId);
  }

  if (hookEventName === "PreInvocation") {
    const unreadTotal = claimableNotifCount + overflowTotalUnreported;
    if (unreadTotal === 0 && unreadPendingCount === 0) {
      return { instanceId: INSTANCE_ID, action: "none" };
    }
    const sig = `${preThreads.size}:${claimableNotifCount}:${overflowTotalUnreported}:${unreadPendingCount}`;
    const prev = convNudgeState.get(conversationId);
    if (prev && prev.signature === sig && now - prev.lastNudgeAt < HOOK_NUDGE_COOLDOWN_MS) {
      return { instanceId: INSTANCE_ID, action: "none", throttled: true };
    }
    convNudgeState.set(conversationId, { signature: sig, lastNudgeAt: now });
    return {
      instanceId: INSTANCE_ID,
      action: "inject",
      threads: preThreads.size,
      unread: unreadTotal,
      pending: unreadPendingCount,
    };
  }

  // Stop hook (skips PreInvocation 15s cooldown; strict boolean check on continuationActive)
  if (!NORMAL_STOP_REASONS.has(body.terminationReason) || body.continuationActive !== false) {
    return { instanceId: INSTANCE_ID, action: "none" };
  }

  const stopUnreadTotal = claimableNotifCount + overflowTotalUnreported;
  if (stopUnreadTotal > 0 || unresolvedPendingCount > 0) {
    return {
      instanceId: INSTANCE_ID,
      action: "stop_continue_inbox",
      threads: stopThreads.size,
      unread: stopUnreadTotal,
      pending: unresolvedPendingCount,
    };
  }

  if (body.fullyIdle === true && runningUnwaitedCount > 0) {
    return {
      instanceId: INSTANCE_ID,
      action: "stop_continue_wait",
      running: runningUnwaitedCount,
    };
  }

  return { instanceId: INSTANCE_ID, action: "none" };
}

function buildMinimalPendingSummary(r, st) {
  return {
    reqId: r.reqId,
    threadId: r.threadId,
    method: r.method,
    ...(r.params?.tool ? { tool: r.params.tool } : {}),
    inboxRead: Boolean(r.inboxRead),
    ...(r.submitting ? { submitting: true } : {}),
    truncated: true,
    logPath: st?.logPath || null,
  };
}

function handleInboxRead(body) {
  const now = Date.now();
  const nowMono = performance.now();
  pruneExpiredBatchesAndNotifications(now, nowMono);

  const reqConvId = parseOptionalConversationId(body.conversationId);
  const reqThreadId = typeof body.threadId === "string" && body.threadId.trim() ? body.threadId.trim() : null;
  const maxItems = Math.max(1, Math.min(INBOX_MAX_ITEMS, Number(body.limit || INBOX_MAX_ITEMS)));

  let selectedThreads = [];
  if (reqThreadId) {
    const st = threads.get(reqThreadId);
    if (st) {
      if (st.ownerConversationId !== null && st.ownerConversationId !== reqConvId) {
        const err = new Error(
          reqConvId
            ? `Thread "${reqThreadId}" is routed to another conversation.`
            : `Thread "${reqThreadId}" is routed to a specific conversation; ANTIGRAVITY_CONVERSATION_ID is required to read its inbox.`
        );
        err.statusCode = 403;
        throw err;
      }
      selectedThreads = [st];
    }
  } else if (reqConvId !== null) {
    selectedThreads = Array.from(threads.values()).filter((st) => st.ownerConversationId === reqConvId);
  } else {
    // Missing conversationId: NEVER read or consume threads routed to other conversations (only unowned threads)
    selectedThreads = Array.from(threads.values()).filter((st) => st.ownerConversationId === null);
  }

  // Rotate starting index across selected threads so no thread starves under pagination
  if (selectedThreads.length > 1) {
    const shift = inboxRotateOffset % selectedThreads.length;
    selectedThreads = selectedThreads.slice(shift).concat(selectedThreads.slice(0, shift));
    inboxRotateOffset = (inboxRotateOffset + 1) % 1_000_000;
  }

  const out = {
    instanceId: INSTANCE_ID,
    items: [],
    pendingRequests: [],
    overflows: [],
    inFlightLeasedCount: 0,
    readPendingTotal: 0,
    hasMore: false,
    threadsMeta: {},
  };

  const candidatesByThread = new Map(); // threadId -> { st, notifIds, pendingReqIds, overflowThrough }
  const ensureCandidate = (st) => {
    let c = candidatesByThread.get(st.threadId);
    if (!c) {
      c = { st, notifIds: [], pendingReqIds: [], overflowThrough: 0 };
      candidatesByThread.set(st.threadId, c);
    }
    return c;
  };
  const serializedBytes = () => Buffer.byteLength(JSON.stringify(out), "utf8");
  // Reserve headroom for batchId (~45B) and expiresAt (~25B) so final HTTP JSON is strictly <= INBOX_MAX_BYTES (16 KiB)
  const BYTE_BUDGET = INBOX_MAX_BYTES - 180;

  // Atomic append helper: enforces BOTH INBOX_MAX_THREADS (across all priorities) AND BYTE_BUDGET,
  // rolling back payload + threadsMeta together on rejection.
  const tryCommit = (st, applyFn, rollbackFn, { enforceThreadCap = true } = {}) => {
    const hadMeta = Object.prototype.hasOwnProperty.call(out.threadsMeta, st.threadId);
    if (enforceThreadCap && !hadMeta && Object.keys(out.threadsMeta).length >= INBOX_MAX_THREADS) {
      return false;
    }
    if (!hadMeta) {
      out.threadsMeta[st.threadId] = {
        status: st.status,
        activeTurnId: st.activeTurnId,
        silentSec: computeSilentSec(st, nowMono),
        lastActivityKind: st.lastProgressKind,
        nextCursor: formatCursor(st.nextSeq - 1),
        logPath: st.logPath,
      };
    }
    applyFn();
    if (serializedBytes() <= BYTE_BUDGET) {
      return true;
    }
    rollbackFn();
    if (!hadMeta) {
      delete out.threadsMeta[st.threadId];
    }
    return false;
  };

  // Count in-flight leased notifications & collect pending requests split by unread vs already-read
  const unreadPendingList = [];
  const readPendingList = [];
  for (const st of selectedThreads) {
    for (const n of st.hookNotifications) {
      if (n.ownerGen === st.ownerGen && !n.retired && n.leaseBatchId && now < n.leaseUntil) {
        out.inFlightLeasedCount++;
      }
    }
    for (const r of pendingServerRequests.values()) {
      if (r.retired || r.threadId !== st.threadId || r.ownerGen !== st.ownerGen) continue;
      if (st.activeTurnId && r.turnId && r.turnId !== st.activeTurnId) continue;
      if (r.inboxRead) readPendingList.push({ st, r });
      else unreadPendingList.push({ st, r });
    }
  }
  out.readPendingTotal = readPendingList.length;

  // Priority 1: UNREAD live blocking requests (advances cleanly on ACK because ACK sets inboxRead = true)
  for (const { st, r } of unreadPendingList) {
    const fullReq = { threadId: st.threadId, inboxRead: false, ...compactRequest(r) };
    const addedFull = tryCommit(
      st,
      () => out.pendingRequests.push(fullReq),
      () => out.pendingRequests.pop()
    );
    if (addedFull) {
      ensureCandidate(st).pendingReqIds.push(r.reqId);
      continue;
    }
    const minReq = buildMinimalPendingSummary(r, st);
    const addedMin = tryCommit(
      st,
      () => out.pendingRequests.push(minReq),
      () => out.pendingRequests.pop()
    );
    if (addedMin) {
      ensureCandidate(st).pendingReqIds.push(r.reqId);
      continue;
    }
    out.hasMore = true;
    // Do NOT break if rejection was purely INBOX_MAX_THREADS: another unread request on an already-included thread may still fit
    if (Object.keys(out.threadsMeta).length < INBOX_MAX_THREADS) break;
  }

  // Priority 2: Unreported overflow watermarks
  for (const st of selectedThreads) {
    const unreported = Math.max(0, st.overflowTotal - st.overflowAckedThrough);
    if (unreported <= 0) continue;
    const ovObj = { threadId: st.threadId, unreportedCount: unreported, overflowThrough: st.overflowTotal };
    const added = tryCommit(
      st,
      () => out.overflows.push(ovObj),
      () => out.overflows.pop()
    );
    if (added) {
      ensureCandidate(st).overflowThrough = ovObj.overflowThrough;
    } else {
      out.hasMore = true;
      if (Object.keys(out.threadsMeta).length < INBOX_MAX_THREADS) break;
    }
  }

  // Priority 3: Claimable non-blocking & terminal notifications (round-robin across threads, bounded by global INBOX_MAX_THREADS & bytes)
  const queues = [];
  for (const st of selectedThreads) {
    const claimable = st.hookNotifications.filter(
      (n) => n.ownerGen === st.ownerGen && !n.retired && (!n.leaseBatchId || now >= n.leaseUntil)
    );
    if (claimable.length > 0) {
      queues.push({ st, list: claimable, idx: 0 });
    }
  }

  let madeProgress = true;
  while (madeProgress && out.items.length < maxItems) {
    madeProgress = false;
    for (const q of queues) {
      if (out.items.length >= maxItems) break;
      if (q.idx >= q.list.length) continue;
      const n = q.list[q.idx];
      const itemObj = {
        notifId: n.notifId,
        threadId: q.st.threadId,
        seq: n.seq,
        kind: n.kind,
        turnId: n.turnId,
        ...n.data,
      };
      const addedFull = tryCommit(
        q.st,
        () => out.items.push(itemObj),
        () => out.items.pop()
      );
      if (addedFull) {
        q.idx++;
        ensureCandidate(q.st).notifIds.push(n.notifId);
        madeProgress = true;
        continue;
      }
      if (!Object.prototype.hasOwnProperty.call(out.threadsMeta, q.st.threadId) && Object.keys(out.threadsMeta).length >= INBOX_MAX_THREADS) {
        out.hasMore = true;
        continue;
      }
      if (out.items.length === 0) {
        // Single oversized item: try minimal truncated summary and STILL verify BYTE_BUDGET
        const truncObj =
          n.kind === "turn_watchdog"
            ? {
                notifId: n.notifId,
                threadId: q.st.threadId,
                seq: null,
                kind: "turn_watchdog",
                turnId: n.turnId,
                timeoutReason: n.data?.timeoutReason || "stall",
                observedAt: n.data?.observedAt || null,
                truncated: true,
                logPath: q.st.logPath,
              }
            : {
                notifId: n.notifId,
                threadId: q.st.threadId,
                seq: n.seq,
                kind: n.kind,
                turnId: n.turnId,
                ...(n.data?.message
                  ? { message: downgradeTruncatedText(n.data.message, 300, n.messageOrigLen, n.messageTruncated) }
                  : {}),
                ...(n.data?.error
                  ? { error: downgradeTruncatedText(n.data.error, 300, n.errorOrigLen, n.errorTruncated) }
                  : {}),
                truncated: true,
                logPath: q.st.logPath,
              };
        const addedTrunc = tryCommit(
          q.st,
          () => out.items.push(truncObj),
          () => out.items.pop()
        );
        if (addedTrunc) {
          q.idx++;
          ensureCandidate(q.st).notifIds.push(n.notifId);
          madeProgress = true;
          continue;
        }
      }
      out.hasMore = true;
      madeProgress = false;
      break;
    }
  }

  for (const q of queues) {
    if (q.idx < q.list.length) {
      out.hasMore = true;
      break;
    }
  }

  // Priority 4: Already-read live blocking requests (respects global INBOX_MAX_THREADS & budget; omits silently using readPendingTotal)
  for (const { st, r } of readPendingList) {
    const compactRead =
      readPendingList.length <= 5
        ? { threadId: st.threadId, inboxRead: true, ...compactRequest(r) }
        : buildMinimalPendingSummary(r, st);
    const added = tryCommit(
      st,
      () => out.pendingRequests.push(compactRead),
      () => out.pendingRequests.pop()
    );
    if (!added) {
      if (!Object.prototype.hasOwnProperty.call(out.threadsMeta, st.threadId) && Object.keys(out.threadsMeta).length >= INBOX_MAX_THREADS) {
        continue;
      }
      const minRead = buildMinimalPendingSummary(r, st);
      const addedMin = tryCommit(
        st,
        () => out.pendingRequests.push(minRead),
        () => out.pendingRequests.pop()
      );
      if (!addedMin) break;
    }
  }

  const effectiveConvId = reqConvId;
  // Pass skipPrune: true so batch issuance uses the exact snapshot already pruned & rendered above
  const batch = issueAckBatch(effectiveConvId, Array.from(candidatesByThread.values()), now, { skipPrune: true });
  if (batch) {
    out.batchId = batch.batchId;
    out.expiresAt = batch.expiresAt;
  }

  return out;
}

function handleInboxAck(body) {
  const now = Date.now();
  const nowMono = performance.now();

  const batchId = typeof body.batchId === "string" ? body.batchId.trim() : "";
  if (!batchId) {
    const err = new Error("batchId required");
    err.statusCode = 400;
    throw err;
  }

  const reqConvId = parseOptionalConversationId(body.conversationId);
  const directBatch = activeBatches.get(batchId);

  // Foreground timeout receipt batch: decide win/loss against the single monotonic deadline
  if (directBatch && directBatch.kind === "fg_timeout_receipt") {
    if ((reqConvId ?? null) !== (directBatch.conversationId ?? null)) {
      const err = new Error("Conversation mismatch for batchId");
      err.statusCode = 403;
      throw err;
    }
    if (nowMono >= directBatch.expiresAtMonoMs) {
      settleFgTimeoutReceipt(batchId, "expired", nowMono);
      return { ok: true, applied: 0, expired: true };
    }
    const settled = settleFgTimeoutReceipt(batchId, "acked", nowMono);
    return { ok: true, applied: settled ? 1 : 0, expired: !settled };
  }

  pruneExpiredBatchesAndNotifications(now, nowMono);

  const batch = activeBatches.get(batchId);
  if (!batch || batch.kind === "fg_timeout_receipt") {
    return { ok: true, applied: 0, expired: true };
  }

  // Strict full conversation identity check: null matches ONLY null
  if ((reqConvId ?? null) !== (batch.conversationId ?? null)) {
    const err = new Error("Conversation mismatch for batchId");
    err.statusCode = 403;
    throw err;
  }

  activeBatches.delete(batchId);
  let applied = 0;
  const affectedConvs = new Set();
  const bgRescheduleThreads = new Set();
  const fgRescheduleThreads = new Set();

  for (const entry of batch.entries) {
    const st = threads.get(entry.threadId);
    if (!st || st.ownerGen !== entry.ownerGen) continue;

    if (entry.notifIds.length > 0) {
      const idSet = new Set(entry.notifIds);
      for (let i = st.hookNotifications.length - 1; i >= 0; i--) {
        const n = st.hookNotifications[i];
        // Late B1 ACK never touches B2 because leaseBatchId must match batchId strictly
        if (n.ownerGen === entry.ownerGen && idSet.has(n.notifId) && n.leaseBatchId === batchId) {
          const [removed] = st.hookNotifications.splice(i, 1);
          applied++;
          if (removed.kind === "turn_watchdog") {
            if (onHookNotifRemoved(st, removed, { reason: "ack", nowMono })) {
              fgRescheduleThreads.add(st);
              bgRescheduleThreads.add(st);
            }
          } else if (
            removed.ownerGen === st.ownerGen &&
            removed.turnId &&
            removed.turnId === st.activeTurnId &&
            st.status === "running"
          ) {
            st.lastDeliveredContactMonoMs = Math.max(st.lastDeliveredContactMonoMs || 0, nowMono);
            bgRescheduleThreads.add(st);
          }
        }
      }
    }

    if (entry.overflowThrough > 0 && entry.overflowThrough > st.overflowAckedThrough) {
      st.overflowAckedThrough = Math.max(st.overflowAckedThrough, entry.overflowThrough);
      applied++;
    }

    for (const reqId of entry.pendingReqIds) {
      const r = pendingServerRequests.get(reqId);
      if (r && !r.retired && r.threadId === entry.threadId && r.ownerGen === entry.ownerGen) {
        if (!r.inboxRead) {
          r.inboxRead = true;
          applied++;
          if (r.turnId && r.turnId === st.activeTurnId) {
            st.lastDeliveredContactMonoMs = Math.max(st.lastDeliveredContactMonoMs || 0, nowMono);
            bgRescheduleThreads.add(st);
          }
        }
      }
    }

    if (st.ownerConversationId) affectedConvs.add(st.ownerConversationId);
  }

  for (const c of affectedConvs) refreshConversationFlags(c);
  for (const st of fgRescheduleThreads) rescheduleWaiters(st);
  for (const st of bgRescheduleThreads) rescheduleBgWatchdog(st);
  return { ok: true, applied, expired: false };
}

async function handleApi(req, res) {
  const url = new URL(req.url, "http://127.0.0.1");

  if (url.pathname === "/health" && req.method === "GET") {
    return jsonResponse(res, 200, {
      ok: codexReady,
      pid: process.pid,
      instanceId: INSTANCE_ID,
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { hookPoll: true, inbox: true, stallWatchdog: true, serviceTier: true, globalPreferences: true, sessionManagement: Boolean(sessionManagement) },
      codexBin,
      codexInitInfo,
      activeThreads: Array.from(threads.values()).filter((t) => t.status === "running" || t.status === "waiting_input").length,
      pendingRequestsCount: pendingServerRequests.size,
    });
  }

  const auth = req.headers.authorization || "";
  if (await handleSessionManagementApi(req, res, url.pathname, auth)) return;

  // Dedicated least-privilege Hook route: accepts ONLY hookToken; empty probes do NOT extend idle TTL
  if (url.pathname === "/hook/poll" && req.method === "POST") {
    if (auth !== `Bearer ${hookToken}`) {
      return jsonResponse(res, 401, { error: "Unauthorized" });
    }
    try {
      const body = await readJsonBody(req);
      const result = handleHookPoll(body);
      if (result.action !== "none") {
        lastActivityMs = Date.now();
      }
      return jsonResponse(res, 200, result);
    } catch (err) {
      const code = err.statusCode || 500;
      logDaemon(`Hook poll error (${code}): ${err.message}`);
      if (!res.writableEnded && !res.destroyed) {
        return jsonResponse(res, code, { error: err.message || String(err) });
      }
      return;
    }
  }

  const panelRoute = url.pathname.slice("/panel/".length);
  const panelFields = { scope: [], settings: ["patch"], "session-settings": ["threadId", "patch"], models: [] };
  if (url.pathname.startsWith("/panel/") && Object.hasOwn(panelFields, panelRoute) && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      if (!auth.startsWith("Panel ") || Object.keys(body).some(key => !panelFields[panelRoute].includes(key))) {
        return jsonResponse(res, 403, { error: "没有这个会话的面板授权。" });
      }
      const scope = panelAccess.scope(auth.slice(6));
      const writesPreferences = (panelRoute === "settings" && body.patch !== undefined) || panelRoute === "session-settings";
      if (writesPreferences && scope.cap !== "preferences" && scope.cap !== "manage") {
        return jsonResponse(res, 403, { error: "此面板票据没有设置写入权限。" });
      }
      const currentThreadId = currentPanelThread(scope);
      const changedKeys = Object.keys(body.patch || {});
      if (body.patch) checkTierInput(body.patch, { allowEmpty: true });
      const needsCatalog = changedKeys.includes("model") || Boolean(body.patch?.effort) ||
        Boolean(body.patch?.serviceTier && normalizeServiceTierForModel(body.patch.serviceTier) !== "default");
      if (panelRoute === "settings") {
        if (body.patch === undefined) return jsonResponse(res, 200, preferences.settings());
        const catalog = needsCatalog ? await fetchFullModelCatalog() : latestCatalog;
        const settings = await preferences.saveSettings(body.patch, value => {
          panelAccess.scope(auth.slice(6));
          return validateSelection(catalog, value, { changedKeys, scope: "global" });
        });
        return jsonResponse(res, 200, settings);
      }
      if (panelRoute === "models") {
        const catalog = await fetchFullModelCatalog();
        panelAccess.scope(auth.slice(6));
        return jsonResponse(res, 200, { ...catalog, serviceTiersKnown: catalog.anyServiceTiersKnown, daemonInstanceId: INSTANCE_ID });
      }
      if (panelRoute === "session-settings") {
        if (body.threadId !== currentThreadId) return jsonResponse(res, 403, { error: "当前会话已切换，请刷新后重试。" });
        const catalog = needsCatalog ? await fetchFullModelCatalog() : latestCatalog;
        const bound = resolveBoundSelection(currentThreadId);
        const selection = preferences.saveSelection(scope.owner, currentThreadId, body.patch, value => {
          if (currentPanelThread(panelAccess.scope(auth.slice(6))) !== currentThreadId) {
            throw Object.assign(new Error("当前会话已切换，请刷新后重试。"), { statusCode: 403 });
          }
          return validateSelection(catalog, value, { changedKeys, scope: "session", boundModel: bound.model, defaults: preferences.settings() });
        });
        return jsonResponse(res, 200, { selection });
      }
      // Resolve bound selection BEFORE synchronously snapshotting liveStatus + catalogRevision
      // so an async dynamic import can never pair an older liveStatus with a newer catalogRevision,
      // and verify that the resolved selection belongs to the exact finalCurrentThreadId.
      let targetThreadId = currentThreadId;
      let boundSel = { model: null, effort: null };
      let finalScope = scope;
      let finalCurrentThreadId = currentThreadId;
      let stable = false;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        boundSel = await resolveBoundSelection(targetThreadId);
        finalScope = panelAccess.scope(auth.slice(6));
        finalCurrentThreadId = currentPanelThread(finalScope);
        if (finalCurrentThreadId === targetThreadId) {
          stable = true;
          break;
        }
        targetThreadId = finalCurrentThreadId;
      }
      if (!stable) {
        return jsonResponse(res, 409, {
          error: "面板状态正在更新，请稍候重试。",
          code: "PANEL_RETRYABLE",
        });
      }
      const snapshotCatalogRevision = catalogRevision;
      const classifications = {};
      for (const [tid, rec] of persistedExclusions.entries()) {
        classifications[tid] = { kind: rec.kind, sourceVerified: true };
      }
      for (const [tid, ident] of threadIdentities.entries()) {
        if (ident.kind === "managed_root" && ident.sourceVerified === false) {
          if (!persistedExclusions.has(tid)) {
            classifications[tid] = { kind: "managed_root", sourceVerified: false };
          }
        } else if (
          ident.kind === "managed_root" ||
          ident.kind === "managed_subagent" ||
          ident.kind === "ignored" ||
          ident.kind === "unattached_subagent"
        ) {
          classifications[tid] = {
            kind: ident.kind,
            sourceVerified: ident.kind === "managed_root" ? ident.sourceVerified !== false : true,
          };
        }
      }
      const pendingRequestCounts = {};
      for (const request of listPendingRequests()) {
        const rid = request.threadId;
        const ident = threadIdentities.get(rid);
        if (ident?.kind === "managed_root" && ident.sourceVerified !== false && !persistedExclusions.has(rid)) {
          pendingRequestCounts[rid] = (pendingRequestCounts[rid] || 0) + 1;
        }
      }
      const liveThreads = [];
      for (const st of threads.values()) {
        const ident = threadIdentities.get(st.threadId);
        if (ident?.kind === "ignored" || ident?.kind === "unattached_subagent") continue;
        if (ident?.kind === "managed_root" && ident.sourceVerified === false && persistedExclusions.has(st.threadId)) continue;
        liveThreads.push(buildPanelLiveSummary(st));
      }
      const liveStatus = {
        threads: liveThreads,
        classifications,
        pendingRequestCounts,
      };
      const sessionState = await sessionCatalog(finalScope.owner);
      if (sessionState && catalogRevision !== snapshotCatalogRevision) return jsonResponse(res, 409, { code: "PANEL_RETRYABLE", error: "会话活动正在更新，请稍候重试。" });
      if (sessionState && currentPanelThread(finalScope) !== finalCurrentThreadId) {
        return jsonResponse(res, 409, { code: "PANEL_RETRYABLE", error: "面板绑定正在更新，请稍候重试。" });
      }
      return jsonResponse(res, 200, {
        globalReadSupported: true,
        ...(finalScope.cap === "manage" ? { managementTicket: true } : {}),
        catalogRevision: snapshotCatalogRevision,
        threadId: finalScope.threadId,
        threadIds: finalScope.threadIds,
        liveStatus,
        currentThreadId: finalCurrentThreadId,
        currentModel: boundSel.model,
        currentEffort: boundSel.effort,
        ...(Object.hasOwn(boundSel, "serviceTier") ? { currentServiceTier: boundSel.serviceTier } : {}),
        daemonInstanceId: INSTANCE_ID,
        ...(typeof codexInitInfo?.codexHome === "string" || sessionManagement?.hasKnownStores() ? { managementConfigured: true } : {}),
        ...(sessionState || {}),
        selection: preferences.selection(finalScope.owner, finalCurrentThreadId),
        defaults: preferences.settings(),
      });
    } catch (err) {
      if (panelRoute === "scope" && ["SESSION_SQLITE_BUSY", "SESSION_DEADLINE", "SESSION_STATE_UNAVAILABLE",
        "ERR_SQLITE_ERROR", "EACCES", "EPERM", "EIO"].includes(err.code)) {
        return jsonResponse(res, 503, { code: "PANEL_STORE_UNAVAILABLE", error: "会话目录暂不可核实。" });
      }
      return jsonResponse(res, err.statusCode || 500, { error: err.message });
    }
  }

  if (auth !== `Bearer ${authToken}`) {
    return jsonResponse(res, 401, { error: "Unauthorized" });
  }

  // Read-only /status (both full and ?threadId=) is routed AFTER auth and BEFORE refreshing lastActivityMs
  // so panel polling or CLI status probes never extend daemon idle lifetime and never create phantom threads.
  if (url.pathname === "/status" && req.method === "GET") {
    try {
      const rawTid = url.searchParams.get("threadId");
      const threadId = typeof rawTid === "string" ? rawTid.trim() : "";
      if (threadId) {
        return jsonResponse(res, 200, buildReadOnlyThreadStatus(threadId));
      }
      const list = Array.from(threads.values()).map((st) => buildCompactSummary(st));
      return jsonResponse(res, 200, {
        instanceId: INSTANCE_ID,
        daemonPid: process.pid,
        codexBin,
        threads: list,
        pendingRequests: listPendingRequests(),
      });
    } catch (err) {
      return jsonResponse(res, err.statusCode || 500, { error: err.message || String(err) });
    }
  }

  // Global draft-mode catalog & default preferences routes (Bearer auth only, no synthetic owner).
  if ((url.pathname === "/global/models" || url.pathname === "/global/settings") && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return jsonResponse(res, 400, { error: "请求参数无效。" });
      }
      if (url.pathname === "/global/models") {
        if (Object.keys(body).length > 0) {
          return jsonResponse(res, 400, { error: "请求参数无效。" });
        }
        const catalog = await fetchFullModelCatalog();
        return jsonResponse(res, 200, { ...catalog, serviceTiersKnown: catalog.anyServiceTiersKnown, daemonInstanceId: INSTANCE_ID });
      }
      if (Object.keys(body).some(key => key !== "patch")) {
        return jsonResponse(res, 400, { error: "请求参数无效。" });
      }
      if (body.patch === undefined) {
        return jsonResponse(res, 200, preferences.settings());
      }
      if (!body.patch || typeof body.patch !== "object" || Array.isArray(body.patch)) {
        return jsonResponse(res, 400, { error: "设置格式无效。" });
      }
      const changedKeys = Object.keys(body.patch);
      checkTierInput(body.patch, { allowEmpty: true });
      const needsCatalog = changedKeys.includes("model") ||
        (typeof body.patch.effort === "string" && Boolean(body.patch.effort)) ||
        Boolean(body.patch.serviceTier && normalizeServiceTierForModel(body.patch.serviceTier) !== "default");
      const catalog = needsCatalog ? await fetchFullModelCatalog() : latestCatalog;
      const settings = await preferences.saveSettings(body.patch, value =>
        validateSelection(catalog, value, { changedKeys, scope: "global" })
      );
      return jsonResponse(res, 200, settings);
    } catch (err) {
      return jsonResponse(res, err.statusCode || 500, { error: err.message });
    }
  }

  lastActivityMs = Date.now();

  function assertControllableManagedRoot(threadId, actionName, { allowProvisional = false } = {}) {
    const ident = threadIdentities.get(threadId);
    if (ident?.kind === "managed_subagent" || ident?.kind === "unattached_subagent") {
      const err = new Error(`Thread "${threadId}" is a read-only Codex subagent; "${actionName}" is only allowed on top-level managed threads.`);
      err.statusCode = 409;
      throw err;
    }
    if (ident?.kind === "ignored") {
      const err = new Error(`Thread "${threadId}" is an internal/ignored thread and cannot be controlled via "${actionName}".`);
      err.statusCode = 409;
      throw err;
    }
    if (!allowProvisional && ident?.kind === "managed_root" && ident.sourceVerified === false) {
      const err = new Error(
        `Thread "${threadId}" is provisionally observed (source unverified); "${actionName}" requires confirmed top-level root identity.`
      );
      err.statusCode = 409;
      throw err;
    }
    const isKnownRoot =
      ident?.kind === "managed_root" ||
      threads.has(threadId) ||
      (threadOwners.has(threadId) && !threadOwners.get(threadId).restored) ||
      evictedThreadMeta.has(threadId);
    if (!isKnownRoot) {
      const err = new Error(`Thread "${threadId}" is not managed in this daemon instance; run \`resume ${threadId}\` first.`);
      err.statusCode = 409;
      throw err;
    }
    // Re-ensure lightweight managed_root identity exists if only threadOwners/evictedThreadMeta knew it
    if (!ident) {
      commitManagedRootIdentity(threadId, {});
    }
  }

  function assertRoutingGenUnchanged(threadId, capturedGen, actionName) {
    if (getThreadRoutingGen(threadId) !== capturedGen) {
      const err = new Error(`Thread "${threadId}" root routing was revoked during "${actionName}".`);
      err.statusCode = 409;
      throw err;
    }
    const ident = threadIdentities.get(threadId);
    if (!ident || ident.kind !== "managed_root" || ident.sourceVerified === false) {
      const err = new Error(`Thread "${threadId}" is no longer a verified controllable top-level managed thread during "${actionName}".`);
      err.statusCode = 409;
      throw err;
    }
  }

  async function sendWithSelection(st, requested, capturedRoutingGen, fallback = false) {
    const { threadId } = st;
    const selection = sessionSelection(st, requested);
    const epoch = st.turnEpoch;
    const cursor = formatCursor(st.nextSeq - 1);
    const action = fallback ? "fallback_send" : "send";
    const verify = () => {
      assertRoutingGenUnchanged(threadId, capturedRoutingGen, action);
      if (threads.get(threadId) !== st) throw settingsChanged();
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = { ...st.fieldRevisions };
      const source = { model: st.model, ...inheritedTierFields(st) };
      const catalog = requested.serviceTier || selection.serviceTier || requested.model || selection.model
        ? await dispatchCatalog() : latestCatalog;
      verify();
      if (fallback && (st.activeTurnId || st.turnEpoch !== epoch || st.hasUnobservedActiveTurn ||
          st.status === "running" || st.status === "waiting_input")) throw settingsChanged();
      if (before.model !== st.fieldRevisions.model || before.serviceTier !== st.fieldRevisions.serviceTier) continue;
      const { rpcOverrides } = overridePlan(catalog, requested, selection, {}, source);
      const body = { ...requested, ...rpcOverrides };
      const turn = await dispatchTurn(st, body, action, validateMode(body.mode), verify);
      if (turn.committed) {
        consumeSelection(st.ownerConversationId, threadId, selection);
        if (!fallback && st.ownerConversationId === normalizeConversationId(body.ownerConversationId)) rememberBinding(st);
      }
      return { instanceId: INSTANCE_ID, threadId, ...turn, status: st.status, cursor };
    }
    throw settingsChanged();
  }

  function isMethodUnsupportedRpcError(err) {
    const rpcErr = err?.rpcError;
    if (!rpcErr || typeof rpcErr !== "object") return false;
    if (rpcErr.code === -32601) return true;
    return /method not found|unknown method|unsupported method/i.test(String(rpcErr.message || ""));
  }

  try {
    if (url.pathname === "/panel/grant" && req.method === "POST") {
      const body = await readJsonBody(req);
      const ticket = panelAccess.issue(normalizeConversationId(body.ownerConversationId), body.threadId,
        body.cap === "preferences" ? "preferences" : "read");
      return jsonResponse(res, 200, { ticket });
    }

    if (url.pathname === "/inbox" && req.method === "POST") {
      const body = await readJsonBody(req);
      return jsonResponse(res, 200, handleInboxRead(body));
    }

    if (url.pathname === "/inbox/ack" && req.method === "POST") {
      const body = await readJsonBody(req);
      return jsonResponse(res, 200, handleInboxAck(body));
    }
    if (url.pathname === "/models" && req.method === "GET") {
      const limit = Number(url.searchParams.get("limit") || 30);
      if (!Number.isSafeInteger(limit) || limit < 1) return jsonResponse(res, 400, { error: "Invalid model limit." });
      return jsonResponse(res, 200, { models: await modelList(limit) });
    }

    if (url.pathname === "/threads" && req.method === "GET") {
      const targetLimit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit") || 15)));
      const cwd = url.searchParams.get("cwd") || undefined;
      const items = [];
      const seenIds = new Set();
      let cursor = undefined;
      const maxPages = 5;
      for (let page = 0; page < maxPages && items.length < targetLimit; page += 1) {
        const params = { limit: Math.min(100, Math.max(targetLimit * 2, 20)) };
        if (cwd) params.cwd = cwd;
        if (cursor) params.cursor = cursor;
        const data = await rpcCall("thread/list", params);
        const batch = data.data || data.threads || [];
        for (const t of batch) {
          if (!t?.id || seenIds.has(t.id)) continue;
          seenIds.add(t.id);
          const src = parseSessionSource(t.source);
          if (src.kind === "subagent_spawn" || src.kind === "internal_ignored") continue;
          const localIdent = threadIdentities.get(t.id);
          if (isSubagentOrIgnoredKind(localIdent?.kind)) continue;
          items.push({
            id: t.id,
            name: t.name || t.preview?.slice(0, 60) || "",
            cwd: t.cwd || null,
            updatedAt: t.updatedAt || null,
            localStatus: threads.get(t.id)?.status || null,
          });
          if (items.length >= targetLimit) break;
        }
        const nextCursor = data.nextCursor || data.cursor || null;
        if (!nextCursor || nextCursor === cursor || batch.length === 0) break;
        cursor = nextCursor;
      }
      return jsonResponse(res, 200, { threads: items });
    }

    if (url.pathname === "/start" && req.method === "POST") {
      const requested = await readJsonBody(req);
      const owner = normalizeConversationId(requested.ownerConversationId);
      const selection = preferences.selection(owner, null);
      checkTierInput(requested);
      const catalog = await dispatchCatalog();
      const { rpcOverrides } = overridePlan(catalog, requested, selection, preferences.settings(), null, true);
      const body = { ...requested, ...rpcOverrides };
      const reqMode = validateMode(body.mode);
      const startParams = {
        dynamicTools: [SUPERVISOR_DYNAMIC_TOOL],
        developerInstructions: body.developerInstructions
          ? `${SUPERVISOR_DEV_INSTRUCTIONS}\n\n${body.developerInstructions}`
          : SUPERVISOR_DEV_INSTRUCTIONS,
      };
      if (rpcOverrides.serviceTier) startParams.serviceTier = rpcOverrides.serviceTier;
      if (body.cwd) startParams.cwd = body.cwd;
      if (body.model) startParams.model = body.model;
      if (body.effort) startParams.config = { model_reasoning_effort: body.effort };
      if (body.sandbox) startParams.sandbox = body.sandbox;
      if (body.approvalPolicy) startParams.approvalPolicy = body.approvalPolicy;
      if (body.ephemeral !== undefined) startParams.ephemeral = Boolean(body.ephemeral);
      if (body.baseInstructions) startParams.baseInstructions = body.baseInstructions;

      activeAdmissionOps += 1;
      let thRes;
      try {
        thRes = await rpcCall("thread/start", startParams);
      } finally {
        activeAdmissionOps = Math.max(0, activeAdmissionOps - 1);
      }
      const threadId = thRes.thread?.id || thRes.threadId || thRes.id;

      const result = await withThreadLock(threadId, async () => {
        const effCwd = thRes.cwd || thRes.thread?.cwd || body.cwd || null;
        const effModel = thRes.model || body.model || null;
        const def = targetModelDef(catalog, effModel);
        const responseTier = extractUpstreamServiceTier(thRes, def).value ?? null;
        const startRespEffort = extractResponseEffort(thRes);
        const effEffort = startRespEffort !== undefined ? startRespEffort : body.effort || null;
        const effSandbox = normalizeSandboxPolicy(thRes.sandbox) || body.sandbox || null;
        const effApproval = normalizeApprovalPolicy(thRes.approvalPolicy) || body.approvalPolicy || null;

        // Commit identity, owner, metadata, and replay buffered early events synchronously BEFORE any await (e.g. thread/name/set)
        commitManagedRootIdentity(threadId, {
          name: body.name || thRes.thread?.name || null,
          cwd: effCwd,
          model: effModel,
          effort: effEffort,
          sandbox: effSandbox,
          approvalPolicy: effApproval,
        });
        const st = getThreadState(threadId);
        bindNewThreadOwner(st, body.ownerConversationId);
        st.cwd = effCwd;
        writeThreadFields(st, { model: effModel, effort: effEffort, serviceTier: responseTier, serviceTierName: tierName(responseTier, def) });
        st.sandbox = effSandbox;
        st.approvalPolicy = effApproval;
        if (body.name) st.name = body.name;
        syncIdentityMetadata(st);

        appendThreadLog(st, {
          kind: "thread_meta",
          action: "start", ...tierFields(st),
          name: st.name,
          cwd: st.cwd,
          model: st.model,
          effort: st.effort,
          sandbox: st.sandbox,
          approvalPolicy: st.approvalPolicy,
        });

        const cursorBefore = st.nextSeq - 1;
        replayPendingBuffer(threadId, st, { upstreamStatusType: thRes.thread?.status?.type || null });
        tryResolvePendingSubagents();

        if (rpcOverrides.serviceTier && responseTier !== rpcOverrides.serviceTier) {
          throw Object.assign(new Error("Start serviceTier constraint mismatch."), { statusCode: 409, extra: {
            code: "CONSTRAINT_MISMATCH", threadId, stage: "constraint_check", bound: false, requested: { serviceTier: rpcOverrides.serviceTier },
            effective: { cwd: effCwd, sandbox: effSandbox, approvalPolicy: effApproval, model: effModel, effort: effEffort, serviceTier: responseTier },
          } });
        }
        const binding = rememberBinding(st);
        if (binding.ok) consumeSelection(owner, null, selection);
        if (body.name) {
          try {
            await rpcCall("thread/name/set", { threadId, name: body.name });
          } catch {}
        }

        let turn = { turnId: null, effective: threadEffective(st) };
        if (body.prompt) {
          try { turn = await dispatchTurn(st, body, "start", reqMode); }
          catch (err) { err.extra = { ...err.extra, threadId, stage: "turn_start" }; throw err; }
        }
        return {
          instanceId: INSTANCE_ID, threadId, ...turn,
          ...(!binding.ok ? { bindingWarning: binding.error } : {}),
          cursor: formatCursor(cursorBefore),
          status: st.status,
          ...(st.observationIncomplete ? { observationIncomplete: true } : {}),
          logPath: st.logPath,
        };
      });
      if (result.turnId) maybeOpenDesktop(result.threadId);
      return jsonResponse(res, 200, result);
    }

    if (url.pathname === "/resume" && req.method === "POST") {
      const body = await readJsonBody(req);
      if (!body.threadId) return jsonResponse(res, 400, { error: "threadId required" });
      if (body.claimOwner && body.prompt) {
        return jsonResponse(res, 400, { error: "resume --claim cannot be combined with --prompt; claim first, then call send" });
      }
      const reqMode = validateMode(body.mode);
      const reqConvId = normalizeConversationId(body.ownerConversationId);

      const preIdent = threadIdentities.get(body.threadId);
      if (isSubagentOrIgnoredKind(preIdent?.kind)) {
        return jsonResponse(res, 409, {
          error: `Thread "${body.threadId}" is a read-only subagent or internal thread and cannot be resumed as a top-level thread.`,
        });
      }

      const out = await withThreadLock(body.threadId, async () => {
        sessionController.assertNotArchived(body.threadId);
        // Re-check inside lock before issuing RPC (P0 #1)
        const lockIdentBefore = threadIdentities.get(body.threadId);
        if (isSubagentOrIgnoredKind(lockIdentBefore?.kind)) {
          const err = new Error(`Thread "${body.threadId}" is a read-only subagent or internal thread and cannot be resumed as a top-level thread.`);
          err.statusCode = 409;
          throw err;
        }
        const resumeConnGen = codexConnGen;
        const wasAlreadyManagedRoot = lockIdentBefore?.kind === "managed_root";
        // R4 P0 #1: Distinguish verified roots from provisional source-less roots so a second /resume never permanently verifies without positive top-level evidence
        const wasAlreadyVerifiedRoot = wasAlreadyManagedRoot && lockIdentBefore.sourceVerified !== false;
        checkTierInput(body);
        const overrides = {};
        if (body.serviceTier) overrides.serviceTier = body.serviceTier;
        if (body.cwd) overrides.cwd = body.cwd;
        if (body.model) overrides.model = body.model;
        if (body.sandbox) overrides.sandbox = body.sandbox;
        if (body.approvalPolicy) overrides.approvalPolicy = body.approvalPolicy;
        if (body.effort) overrides.config = { model_reasoning_effort: body.effort };
        const configRequested = Object.keys(overrides).length > 0;
        const existingOwner = threadOwners.get(body.threadId);
        const currentOwnerId = existingOwner?.ownerConversationId;
        if (body.claimOwner && !reqConvId) {
          throw Object.assign(new Error("resume --claim requires ANTIGRAVITY_CONVERSATION_ID (ownerConversationId)."), { statusCode: 400 });
        }
        if (!body.claimOwner && !existingOwner && unverifiedHistory.has(body.threadId)) {
          throw Object.assign(new Error("Cannot verify the previous owner of this thread. Use resume --claim to take ownership."), { statusCode: 409 });
        }
        if (!body.claimOwner && currentOwnerId && currentOwnerId !== reqConvId && (configRequested || body.prompt)) {
          throw Object.assign(new Error("Only the owning conversation may resume this thread with overrides."), { statusCode: 403 });
        }

        const source = resolveBoundSelection(body.threadId);
        const existing = wasAlreadyVerifiedRoot ? getThreadState(body.threadId, { recoverCold: true }) : threads.get(body.threadId);
        const before = { ...existing?.fieldRevisions };
        const beforeModelReport = existing?.modelReportRevision;
        let catalog = body.serviceTier || body.model ? await dispatchCatalog() : latestCatalog;
        if (threadIdentities.get(body.threadId) !== lockIdentBefore || (existing && (threads.get(body.threadId) !== existing ||
            existing.fieldRevisions.model !== before.model || existing.fieldRevisions.serviceTier !== before.serviceTier))) throw settingsChanged();
        const { rpcOverrides } = overridePlan(catalog, body, {}, {}, source);
        if (rpcOverrides.serviceTier) overrides.serviceTier = rpcOverrides.serviceTier;

        const reservedBuf = !wasAlreadyManagedRoot ? getOrCreatePendingBuffer(body.threadId, { forResume: true }) : null;
        if (reservedBuf) reservedBuf.reservedByResume = true;
        activeAdmissionOps += 1;
        let readSource = { kind: "unknown", rawKind: null };
        let resData;
        try {
          const claiming = body.claimOwner && currentOwnerId !== reqConvId;
          if (configRequested && (!wasAlreadyVerifiedRoot || claiming)) {
            // thread/read keeps the thread unloaded, so the first resume can still apply overrides.
            const read = await rpcCall("thread/read", { threadId: body.threadId, includeTurns: false }, 5000);
            readSource = parseSessionSource(read.thread.source);
            if (read.thread.id !== body.threadId || isSubagentOrIgnoredKind(threadIdentities.get(body.threadId)?.kind) ||
                (!wasAlreadyVerifiedRoot && readSource.kind !== "top_level")) {
              throw Object.assign(new Error("Resume overrides require confirmed top-level source identity."), { statusCode: 409 });
            }
            if (claiming) resumeOwnerAction(read);
          }
          if (existing && (threads.get(body.threadId) !== existing || existing.fieldRevisions.model !== before.model ||
              existing.fieldRevisions.serviceTier !== before.serviceTier)) throw settingsChanged();
          try {
            resData = await rpcCall("thread/resume", { threadId: body.threadId, excludeTurns: true, ...overrides });
          } catch (err) {
            if (wasAlreadyVerifiedRoot && (rpcOverrides.serviceTier || (body.model && body.model !== source.model)) &&
                threadIdentities.get(body.threadId) === lockIdentBefore) invalidateUnknownOutcome(existing, before, err);
            throw err;
          }
          if (!configRequested && resData.serviceTier && !/^(default|standard)$/i.test(resData.serviceTier) &&
              !targetModelDef(catalog, resData.model || source.model)) catalog = await dispatchCatalog();
        } catch (err) {
          if (reservedBuf) {
            reservedBuf.reservedByResume = false;
            if (!wasAlreadyManagedRoot) discardPendingBuffer(body.threadId, "resume_rpc_failed");
          }
          throw err;
        } finally {
          activeAdmissionOps = Math.max(0, activeAdmissionOps - 1);
        }
        if (reservedBuf) reservedBuf.reservedByResume = false;

        // Re-read current identity AFTER RPC await (P0 #1): thread/started arriving mid-RPC may have committed subagent/ignored
        const identAfterRpc = threadIdentities.get(body.threadId);
        if (isSubagentOrIgnoredKind(identAfterRpc?.kind)) {
          const err = new Error(`Thread "${body.threadId}" was classified as ${identAfterRpc.kind} during resume and cannot be promoted to a top-level thread.`);
          err.statusCode = 409;
          throw err;
        }

        // 1. Validate response ID, source (never promote subagent/internal to managed_root), and effective constraints
        const respTid = resData.thread?.id || resData.threadId || body.threadId;
        if (respTid && respTid !== body.threadId) {
          if (!wasAlreadyManagedRoot) discardPendingBuffer(body.threadId, "resume_id_mismatch");
          const err = new Error(`Resume threadId mismatch: requested=${body.threadId} returned=${respTid}`);
          err.statusCode = 409;
          throw err;
        }

        const respSource = parseSessionSource(resData.thread?.source ?? resData.source);
        let bufSource = pendingThreadBuffers.get(body.threadId)?.sourceHint || null;

        // R3 P0 #1 + R4 P0 #1 + R4 P1 #2:
        // Probe thread/read whenever root is NOT yet verified and source is still unknown.
        // Only fall back on explicit unsupported-method RPC error; propagate transport/timeout/teardown errors!
        if (!wasAlreadyVerifiedRoot && readSource.kind === "unknown" && respSource.kind === "unknown" && (!bufSource || bufSource.kind === "unknown")) {
          if (reservedBuf) reservedBuf.reservedByResume = true;
          activeAdmissionOps += 1;
          try {
            const readData = await rpcCall("thread/read", { threadId: body.threadId, includeTurns: false }, 5000);
            readSource = parseSessionSource(readData?.thread?.source ?? readData?.source);
          } catch (readErr) {
            const sameLiveConn = Boolean(codexReady && !activeCodexConn?.terminal && codexConnGen === resumeConnGen);
            if (!sameLiveConn || !isMethodUnsupportedRpcError(readErr)) {
              if (!wasAlreadyManagedRoot) discardPendingBuffer(body.threadId, "resume_read_failed");
              throw readErr;
            }
          } finally {
            activeAdmissionOps = Math.max(0, activeAdmissionOps - 1);
            if (reservedBuf) reservedBuf.reservedByResume = false;
          }
          const identAfterRead = threadIdentities.get(body.threadId);
          if (isSubagentOrIgnoredKind(identAfterRead?.kind)) {
            const err = new Error(`Thread "${body.threadId}" was classified as ${identAfterRead.kind} during resume verification and cannot be promoted to a top-level thread.`);
            err.statusCode = 409;
            throw err;
          }
          bufSource = pendingThreadBuffers.get(body.threadId)?.sourceHint || bufSource;
        }

        const effectiveSource =
          respSource.kind !== "unknown"
            ? respSource
            : readSource.kind !== "unknown"
            ? readSource
            : bufSource && bufSource.kind !== "unknown"
            ? bufSource
            : { kind: "unknown", rawKind: null };
        const badSource =
          respSource.kind === "subagent_spawn" ||
          respSource.kind === "internal_ignored" ||
          readSource.kind === "subagent_spawn" ||
          readSource.kind === "internal_ignored" ||
          bufSource?.kind === "subagent_spawn" ||
          bufSource?.kind === "internal_ignored";
        if (badSource && !wasAlreadyVerifiedRoot) {
          const detectedSource =
            respSource.kind === "subagent_spawn" || respSource.kind === "internal_ignored"
              ? respSource
              : readSource.kind === "subagent_spawn" || readSource.kind === "internal_ignored"
              ? readSource
              : bufSource;
          if (detectedSource.kind === "internal_ignored") {
            if (wasAlreadyManagedRoot) {
              revokeProvisionalRootRouting(body.threadId, "Thread reclassified as internal_ignored during resume");
              appendRevocationLogIfExists(body.threadId, {
                classification: "ignored",
                isSubagent: false,
                sourceVerified: true,
                sourceKind: detectedSource.rawKind || "internal",
              });
              threads.delete(body.threadId);
            } else {
              removeThreadOwnerRecord(body.threadId);
            }
            markIgnoredIdentity(body.threadId, detectedSource.rawKind || "internal", { writeRevokeLog: !wasAlreadyManagedRoot });
            discardPendingBuffer(body.threadId, "resume_rejected_internal");
            if (wasAlreadyManagedRoot) {
              reevaluateDescendantsOf(body.threadId, "Ancestor reclassified as internal_ignored during resume");
              tryResolvePendingSubagents();
            }
          } else {
            // Try resolving as managed subagent if parent is known; otherwise persist minimal exclusion record only
            const parentId = detectedSource.parentThreadId || null;
            const parentRes = parentId ? resolveManagedRootForChild(parentId, body.threadId) : { status: "ignored" };
            if (parentRes.status === "managed") {
              commitManagedSubagent(body.threadId, {
                parentThreadId: parentId,
                rootParentThreadId: parentRes.rootParentThreadId,
                depth: detectedSource.depth ?? parentRes.depth,
                agentPath: detectedSource.agentPath || null,
                agentNickname: detectedSource.agentNickname || null,
                agentRole: detectedSource.agentRole || null,
              });
              if (wasAlreadyManagedRoot) {
                reevaluateDescendantsOf(body.threadId, "Ancestor reclassified as subagent during resume");
                tryResolvePendingSubagents();
              }
            } else {
              if (wasAlreadyManagedRoot) {
                revokeProvisionalRootRouting(body.threadId, "Thread reclassified as subagent during resume");
                appendRevocationLogIfExists(body.threadId, {
                  classification: parentRes.status === "ignored" ? "ignored" : "unattached_subagent",
                  isSubagent: true,
                  parentThreadId: parentId,
                  sourceVerified: true,
                });
                threads.delete(body.threadId);
                threadIdentities.delete(body.threadId);
              }
              // Persist minimal negative subagent identity (no unbounded metadata) so subsequent retries omitting source still return 409
              recordUnattachedSubagentIdentity(body.threadId, parentId, { writeRevokeLog: !wasAlreadyManagedRoot });
              discardPendingBuffer(body.threadId, "resume_rejected_subagent");
              if (wasAlreadyManagedRoot) {
                reevaluateDescendantsOf(body.threadId, "Ancestor reclassified as unattached subagent during resume");
                tryResolvePendingSubagents();
              }
            }
          }
          const err = new Error(`Cannot resume subagent or internal thread "${body.threadId}" as a top-level managed thread.`);
          err.statusCode = 409;
          throw err;
        }
        // R4 P0 #1: Keep provisional root provisional unless positive top-level evidence arrived!
        const sourceVerified = Boolean(wasAlreadyVerifiedRoot || effectiveSource.kind === "top_level");

        // R4 P1 #2: Recheck that the SAME app-server connection is still live before committing any state/owner/log
        if (!codexReady || activeCodexConn?.terminal || codexConnGen !== resumeConnGen) {
          if (!wasAlreadyManagedRoot) discardPendingBuffer(body.threadId, "resume_conn_lost");
          const err = new Error("Codex app-server connection is no longer live; aborting resume commit.");
          err.statusCode = 503;
          throw err;
        }

        function resumeSettings(response) {
          return {
            cwd: response.cwd || response.thread?.cwd || null,
            model: response.model,
            effort: extractResponseEffort(response),
            sandbox: normalizeSandboxPolicy(response.sandbox),
            approvalPolicy: normalizeApprovalPolicy(response.approvalPolicy),
          };
        }

        function constraintMismatches({ cwd: effCwd, sandbox: effSandbox, approvalPolicy: effApproval, model, effort }) {
          const mismatches = [];
          if (body.sandbox && effSandbox && normalizeSandboxPolicy(body.sandbox) !== effSandbox) {
            mismatches.push(`sandbox requested=${body.sandbox} effective=${effSandbox}`);
          }
          if (body.approvalPolicy && effApproval && normalizeApprovalPolicy(body.approvalPolicy) !== effApproval) {
            mismatches.push(`approvalPolicy requested=${body.approvalPolicy} effective=${effApproval}`);
          }
          if (body.cwd && effCwd && normalizeCwd(body.cwd) !== normalizeCwd(effCwd)) {
            mismatches.push(`cwd requested=${body.cwd} effective=${effCwd}`);
          }
          // With a prompt, turn/start applies these two choices directly.
          if (!body.prompt && body.model && body.model !== model) {
            mismatches.push(`model requested=${body.model} effective=${model}`);
          }
          if (!body.prompt && body.effort && body.effort !== effort) {
            mismatches.push(`effort requested=${body.effort} effective=${effort}`);
          }
          return mismatches;
        }

        const effective = resumeSettings(resData);
        const responseDef = targetModelDef(catalog, effective.model || body.model || source.model);
        const tier = extractUpstreamServiceTier(resData, responseDef);
        const modelChanged = Boolean(effective.model && source.model && effective.model !== source.model);
        const responseFields = {};
        if (effective.model) responseFields.model = effective.model;
        if (effective.effort !== undefined || modelChanged) responseFields.effort = effective.effort ?? null;
        if (tier.present || rpcOverrides.serviceTier || modelChanged) {
          responseFields.serviceTier = tier.value ?? null;
          responseFields.serviceTierName = tierName(tier.value, responseDef);
        }
        const mismatches = constraintMismatches(effective);
        if (!body.prompt && rpcOverrides.serviceTier && tier.value !== rpcOverrides.serviceTier) {
          mismatches.push(`serviceTier requested=${rpcOverrides.serviceTier} effective=${tier.value ?? "unknown"}`);
        }
        const revisionsMatch = !existing || (threads.get(body.threadId) === existing && existing.fieldRevisions.model === before.model &&
          (!modelChanged || existing.modelReportRevision === beforeModelReport));
        const allRevisionsMatch = revisionsMatch && (!existing || (existing.fieldRevisions.effort === before.effort &&
          existing.fieldRevisions.serviceTier === before.serviceTier));
        // A late response cannot pair a different model with a newer observation from the old one.
        const observedFields = revisionsMatch && (!modelChanged || allRevisionsMatch) ? responseFields : {};
        if (existing && revisionsMatch) {
          if (existing.fieldRevisions.effort !== before.effort) delete observedFields.effort;
          if (existing.fieldRevisions.serviceTier !== before.serviceTier) {
            delete observedFields.serviceTier;
            delete observedFields.serviceTierName;
          }
        }
        if (mismatches.length > 0) {
          if (!wasAlreadyManagedRoot) {
            discardPendingBuffer(body.threadId, "resume_constraint_mismatch");
          }
          if (rpcOverrides.serviceTier && wasAlreadyVerifiedRoot && threadIdentities.get(body.threadId) === lockIdentBefore &&
              allRevisionsMatch && Object.keys(observedFields).length) {
            writeThreadFields(existing, observedFields);
            appendThreadLog(existing, { kind: "thread_settings", scopedSettingsFormat: 2, action: "resume_observed", ...observedFields });
          }
          const err = new Error(`Resume constraint mismatch (upstream kept loaded thread settings): ${mismatches.join("; ")}`);
          err.statusCode = 409;
          err.extra = { code: "CONSTRAINT_MISMATCH", stage: "constraint_check", threadId: body.threadId,
            requested: rpcOverrides, effective: { ...effective, serviceTier: tier.value ?? null } };
          throw err;
        }

        // R5 P0: Unverified provisional roots stay strictly observation-only — NEVER bind owner or send prompts!
        if (!sourceVerified) {
          if (threadOwners.get(body.threadId)?.restored) {
            if (!wasAlreadyManagedRoot) discardPendingBuffer(body.threadId, "resume_restored_root_source_unknown");
            throw Object.assign(new Error("Cannot verify the source of the restored thread."), { statusCode: 409 });
          }
          if (body.prompt) {
            if (!wasAlreadyManagedRoot) discardPendingBuffer(body.threadId, "resume_provisional_prompt_rejected");
            const err = new Error(
              `Cannot send prompt via resume on thread "${body.threadId}" before top-level source identity is confirmed.`
            );
            err.statusCode = 409;
            throw err;
          }
          if (body.claimOwner) {
            if (!wasAlreadyManagedRoot) discardPendingBuffer(body.threadId, "resume_provisional_claim_rejected");
            const err = new Error(
              `Cannot claim ownership of thread "${body.threadId}" before top-level source identity is confirmed.`
            );
            err.statusCode = 409;
            throw err;
          }
        }

        function resumeOwnerAction(response) {
          pruneExpiredBatchesAndNotifications();
          const existingSt = threads.get(body.threadId);
          const owner = threadOwners.get(body.threadId);
          const currentOwnerGen = existingSt ? existingSt.ownerGen : owner?.ownerGen;
          const activityView = computeBufferedActivityView(body.threadId, response, existingSt);
          if (!owner?.ownerConversationId) {
            const hasWaiters = existingSt ? existingSt.waiters.size > 0 : false;
            const hasBatch = hasActiveBatchForThread(body.threadId);
            // Allow unowned adoption when NOT running/active-non-waiting/indeterminate (preserving unowned waiting-request takeover semantics!)
            const canAdopt =
              !activityView.running &&
              !(activityView.activeTurnId && !activityView.waitingInput) &&
              !activityView.indeterminate &&
              !hasWaiters &&
              !hasBatch;
            if (canAdopt) return "adopt_unowned";
            if (body.claimOwner) {
              if (!wasAlreadyManagedRoot) discardPendingBuffer(body.threadId, "resume_claim_busy");
              const err = new Error("Cannot claim unowned thread while it has an active turn, waiter, or in-flight batch.");
              err.statusCode = 409;
              throw err;
            }
          } else if (owner.ownerConversationId !== reqConvId && body.claimOwner) {
            const reasons = [];
            if (activityView.running || activityView.waitingInput || activityView.activeTurnId || activityView.indeterminate) {
              reasons.push(`status=${activityView.running ? "running" : activityView.waitingInput ? "waiting_input" : "active"}`);
            }
            if (activityView.hasPendingRequest) reasons.push("pending_requests");
            if (existingSt?.hookNotifications.some((n) => n.ownerGen === currentOwnerGen && !n.retired)) reasons.push("unacked_notifications");
            if (existingSt && existingSt.overflowTotal > existingSt.overflowAckedThrough) reasons.push("unreported_overflow");
            if (hasActiveBatchForThread(body.threadId)) reasons.push("active_batch");
            if (existingSt && Array.from(existingSt.waiters).some((w) => isEligibleWaiterBase(existingSt, w))) reasons.push("active_owner_waiter");
            if (reasons.length > 0) {
              const err = new Error(`Cannot claim owned thread until it is clean (${reasons.join(", ")}).`);
              err.statusCode = 409;
              throw err;
            }
            return "transfer_owned";
          } else if (owner.ownerConversationId === reqConvId && existingSt && !existingSt.ownerConversationId) {
            return "restore_owner";
          }
          return "none";
        }

        const existingSt = threads.get(body.threadId);
        const ownerAction = sourceVerified && reqConvId ? resumeOwnerAction(resData) : "none";
        // 4. Commit managed_root identity, metadata, and owner synchronously
        commitManagedRootIdentity(body.threadId, {
          sourceVerified,
          sourceKind: effectiveSource.rawKind || (sourceVerified ? "top_level" : "unknown"),
          name: resData.thread?.name || existingSt?.name || null,
          cwd: effective.cwd || existingSt?.cwd || null,
          model: effective.model || existingSt?.model || null,
          sandbox: effective.sandbox || existingSt?.sandbox || null,
          approvalPolicy: effective.approvalPolicy || existingSt?.approvalPolicy || null,
        });
        const st = getThreadState(body.threadId, { recoverCold: true });
        st.cwd = effective.cwd || st.cwd;
        if (!Object.hasOwn(st, "serviceTier") && !Object.hasOwn(observedFields, "serviceTier")) Object.assign(observedFields, tierFields(source));
        writeThreadFields(st, observedFields);
        st.sandbox = effective.sandbox || st.sandbox;
        st.approvalPolicy = effective.approvalPolicy || st.approvalPolicy;
        st.name = resData.thread?.name || st.name;
        const resumedStatusType = resData.thread?.status?.type || null;
        if (resumedStatusType === "active" && !st.activeTurnId) {
          st.hasUnobservedActiveTurn = true;
        } else if (resumedStatusType && resumedStatusType !== "active") {
          st.hasUnobservedActiveTurn = false;
        }

        let ownerGen;
        if (ownerAction !== "none") {
          ownerGen = ownerAction === "restore_owner" ? threadOwners.get(st.threadId).ownerGen : nextOwnerGen++;
          setThreadOwnerRecord(st.threadId, reqConvId, ownerGen);
        }
        if (ownerAction === "restore_owner") {
          st.ownerConversationId = reqConvId;
          st.ownerGen = ownerGen;
          resetWatchdogState(st, "cancelled");
        } else if (ownerAction === "adopt_unowned") {
          st.ownerConversationId = reqConvId;
          st.ownerGen = ownerGen;
          resetWatchdogState(st, "cancelled");
          for (const r of pendingServerRequests.values()) {
            if (r.threadId === st.threadId) {
              r.ownerGen = st.ownerGen;
              r.inboxRead = false;
            }
          }
          for (const n of st.hookNotifications) {
            n.ownerGen = st.ownerGen;
            n.leaseBatchId = null;
            n.leaseUntil = 0;
          }
          refreshConversationFlags(st.ownerConversationId);
        } else if (ownerAction === "transfer_owned") {
          const oldOwner = st.ownerConversationId;
          st.ownerConversationId = reqConvId;
          st.ownerGen = ownerGen;
          resetWatchdogState(st, "cancelled");
          st.hookNotifications = [];
          st.overflowTotal = 0;
          st.overflowAckedThrough = 0;
          st.overflowUpdatedAtMs = 0;
          if (oldOwner) refreshConversationFlags(oldOwner);
          refreshConversationFlags(st.ownerConversationId);
        }
        if (body.claimOwner && sourceVerified && reqConvId && st.ownerConversationId === reqConvId) persistManagementOwner(st.threadId, reqConvId);
        syncIdentityMetadata(st);

        appendThreadLog(st, {
          kind: "thread_meta",
          action: "resume", ...tierFields(st),
          classification: sourceVerified ? "root" : "provisional_root",
          sourceVerified,
          name: st.name,
          cwd: st.cwd,
          model: st.model,
          effort: st.effort,
          sandbox: st.sandbox,
          approvalPolicy: st.approvalPolicy,
        });

        // 5. Capture cursor BEFORE replaying buffered events so clients calling `wait --after` never miss replayed terminals
        const cursorBefore = st.nextSeq - 1;

        // 6. Replay pending buffer synchronously and unlock any waiting child subagents
        replayPendingBuffer(body.threadId, st, { upstreamStatusType: resumedStatusType });
        tryResolvePendingSubagents();

        let turn = { turnId: null };
        if (body.prompt) {
          const capturedRoutingGen = getThreadRoutingGen(body.threadId);
          const verify = () => {
            assertRoutingGenUnchanged(body.threadId, capturedRoutingGen, "resume_prompt");
            if (threads.get(body.threadId) !== st) throw settingsChanged();
          };
          verify();
          turn = await dispatchTurn(st, { ...body, ...rpcOverrides }, "resume", reqMode, verify);
        }

        if (sourceVerified && st.ownerConversationId === reqConvId) rememberBinding(st);
        return {
          instanceId: INSTANCE_ID,
          threadId: body.threadId,
          ...turn,
          cursor: formatCursor(cursorBefore),
          status: st.status,
          ownerConversationId: st.ownerConversationId,
          ...(st.observationIncomplete ? { observationIncomplete: true } : {}),
          ...(st.hasUnobservedActiveTurn ? { hasUnobservedActiveTurn: true } : {}),
          effective: { cwd: st.cwd, sandbox: st.sandbox, approvalPolicy: st.approvalPolicy, ...threadEffective(st) },
          logPath: st.logPath,
        };
      });
      return jsonResponse(res, 200, out);
    }

    if (url.pathname === "/fork" && req.method === "POST") {
      const body = await readJsonBody(req);
      if (!body.threadId) return jsonResponse(res, 400, { error: "threadId required" });
      const srcIdent = threadIdentities.get(body.threadId);
      if (isSubagentOrIgnoredKind(srcIdent?.kind) || (srcIdent?.kind === "managed_root" && srcIdent.sourceVerified === false)) {
        return jsonResponse(res, 409, {
          error: `Thread "${body.threadId}" is a read-only subagent, internal, or unverified provisional thread and cannot be forked.`,
        });
      }
      const reqMode = validateMode(body.mode);

      checkTierInput(body);
      const sourceSt = threads.get(body.threadId);
      const catalog = await dispatchCatalog();
      if (threadIdentities.get(body.threadId) !== srcIdent ||
          (body.model && !body.serviceTier && threads.get(body.threadId) !== sourceSt)) throw settingsChanged();
      // Plan from the source after the catalog await. No further await precedes thread/fork.
      const source = resolveBoundSelection(body.threadId);
      const { rpcOverrides } = overridePlan(catalog, body, {}, {}, source);
      const params = { threadId: body.threadId, excludeTurns: true };
      if (rpcOverrides.serviceTier) params.serviceTier = rpcOverrides.serviceTier;
      if (body.cwd) params.cwd = body.cwd;
      if (body.model) params.model = body.model;
      if (body.effort) params.config = { model_reasoning_effort: body.effort };
      if (body.sandbox) params.sandbox = body.sandbox;
      if (body.approvalPolicy) params.approvalPolicy = body.approvalPolicy;
      if (body.ephemeral !== undefined) params.ephemeral = Boolean(body.ephemeral);

      activeAdmissionOps += 1;
      let resData;
      const abort = new AbortController();
      const detached = () => abort.abort();
      const opId = crypto.randomUUID();
      res.once("close", detached);
      if (res.destroyed) abort.abort();
      try {
        resData = await withThreadLock(body.threadId, () => {
          if (threadIdentities.get(body.threadId) !== srcIdent) throw settingsChanged();
          return sessionController.forkSource(body.threadId, params, { timeoutMs: managementRpcTimeout(), signal: abort.signal, opId });
        }, { deadlineMs: Date.now() + 3000, signal: abort.signal, opId });
      } finally {
        res.off("close", detached);
        activeAdmissionOps = Math.max(0, activeAdmissionOps - 1);
      }
      const newThreadId = resData.thread?.id || resData.threadId || resData.id;
      const effCwd = resData.cwd || resData.thread?.cwd || null;
      const effSandbox = normalizeSandboxPolicy(resData.sandbox);
      const effApproval = normalizeApprovalPolicy(resData.approvalPolicy);

      // Check effective constraints BEFORE committing identity, owner, or logs (never admit on 409)
      const def = targetModelDef(catalog, resData.model || body.model || source.model);
      const responseTier = extractUpstreamServiceTier(resData, def).value ?? null;
      const mismatches = [];
      if (rpcOverrides.serviceTier && responseTier !== rpcOverrides.serviceTier) {
        mismatches.push(`serviceTier requested=${rpcOverrides.serviceTier} effective=${responseTier}`);
      }
      if (body.sandbox && effSandbox && normalizeSandboxPolicy(body.sandbox) !== effSandbox) {
        mismatches.push(`sandbox requested=${body.sandbox} effective=${effSandbox}`);
      }
      if (body.approvalPolicy && effApproval && normalizeApprovalPolicy(body.approvalPolicy) !== effApproval) {
        mismatches.push(`approvalPolicy requested=${body.approvalPolicy} effective=${effApproval}`);
      }
      if (body.cwd && effCwd && normalizeCwd(body.cwd) !== normalizeCwd(effCwd)) {
        mismatches.push(`cwd requested=${body.cwd} effective=${effCwd}`);
      }
      if (mismatches.length > 0) {
        if (newThreadId) {
          discardPendingBuffer(newThreadId, "fork_constraint_mismatch");
        }
        const err = new Error(`Fork constraint mismatch: ${mismatches.join("; ")}`);
        err.statusCode = 409;
        err.extra = { code: "CONSTRAINT_MISMATCH", threadId: newThreadId, stage: "constraint_check", requested: rpcOverrides,
          effective: { model: resData.model ?? null, serviceTier: responseTier } };
        throw err;
      }

      const out = await withThreadLock(newThreadId, async () => {
        const nextForkModel = resData.model || body.model || null;
        const forkRespEffort = extractResponseEffort(resData);
        const sourceSt = threads.get(body.threadId);
        const effEffort =
          forkRespEffort !== undefined
            ? forkRespEffort
            : sourceSt && nextForkModel && sourceSt.model && nextForkModel === sourceSt.model
            ? sourceSt.effort || null
            : null;
        const effName = body.name || resData.thread?.name || null;

        // Commit identity, owner, metadata, cursorBefore, and buffer replay BEFORE awaiting thread/name/set
        commitManagedRootIdentity(newThreadId, {
          name: effName,
          cwd: effCwd,
          model: nextForkModel,
          effort: effEffort,
          sandbox: effSandbox,
          approvalPolicy: effApproval,
        });
        const st = getThreadState(newThreadId);
        // Bind routing ONLY on the new forked thread (source thread stays untouched)
        bindNewThreadOwner(st, body.ownerConversationId);
        st.cwd = effCwd || st.cwd;
        writeThreadFields(st, { model: nextForkModel || st.model, effort: effEffort,
          serviceTier: responseTier, serviceTierName: tierName(responseTier, def) });
        st.sandbox = effSandbox || st.sandbox;
        st.approvalPolicy = effApproval || st.approvalPolicy;
        st.name = effName || st.name;
        syncIdentityMetadata(st);

        appendThreadLog(st, {
          kind: "thread_meta",
          action: "fork", ...tierFields(st),
          sourceThreadId: body.threadId,
          name: st.name,
          cwd: st.cwd,
          model: st.model,
          effort: st.effort,
          sandbox: st.sandbox,
          approvalPolicy: st.approvalPolicy,
        });

        const cursorBefore = st.nextSeq - 1;
        replayPendingBuffer(newThreadId, st, { upstreamStatusType: resData.thread?.status?.type || null });
        tryResolvePendingSubagents();

        if (body.name) {
          try {
            await rpcCall("thread/name/set", { threadId: newThreadId, name: body.name });
          } catch {}
        }

        let turn = { turnId: null };
        if (body.prompt) {
          try { turn = await dispatchTurn(st, { ...body, ...rpcOverrides }, "fork", reqMode); }
          catch (err) { err.extra = { ...err.extra, threadId: newThreadId, stage: "turn_start" }; throw err; }
        }

        rememberBinding(st);
        return {
          instanceId: INSTANCE_ID,
          sourceThreadId: body.threadId,
          threadId: newThreadId,
          ...turn,
          cursor: formatCursor(cursorBefore),
          status: st.status,
          ...(st.observationIncomplete ? { observationIncomplete: true } : {}),
          effective: { cwd: st.cwd, sandbox: st.sandbox, approvalPolicy: st.approvalPolicy, ...threadEffective(st) },
          logPath: st.logPath,
        };
      });
      return jsonResponse(res, 200, out);
    }

    if (url.pathname === "/send" && req.method === "POST") {
      const requested = await readJsonBody(req);
      if (!requested.threadId || !requested.prompt) {
        return jsonResponse(res, 400, { error: "threadId and prompt required" });
      }
      checkTierInput(requested);
      validateMode(requested.mode);
      const out = await withThreadLock(requested.threadId, async () => {
        sessionController.assertNotArchived(requested.threadId);
        // R4 P0 #2: Recheck authority inside lock and fence in-flight RPC commit with routingGen
        assertControllableManagedRoot(requested.threadId, "send");
        const capturedRoutingGen = getThreadRoutingGen(requested.threadId);
        const st = getThreadState(requested.threadId, { recoverCold: true });
        return sendWithSelection(st, requested, capturedRoutingGen);
      });
      if (out.turnId) maybeOpenDesktop(out.threadId);
      return jsonResponse(res, 200, out);
    }

    if (url.pathname === "/steer" && req.method === "POST") {
      const body = await readJsonBody(req);
      if (!body.threadId || !body.prompt) {
        return jsonResponse(res, 400, { error: "threadId and prompt required" });
      }
      checkTierInput(body);
      if (Object.hasOwn(body, "serviceTier") && !body.fallbackSend) return jsonResponse(res, 400, { error: "serviceTier requires fallbackSend" });
      const out = await withThreadLock(body.threadId, async () => {
        sessionController.assertNotArchived(body.threadId);
        // R4 P0 #2: Recheck authority inside lock and fence in-flight steer & fallback turn/start with routingGen
        assertControllableManagedRoot(body.threadId, "steer");
        const capturedRoutingGen = getThreadRoutingGen(body.threadId);
        const explicitTurnId = body.expectedTurnId !== undefined ? body.expectedTurnId : null;
        if (!threads.has(body.threadId) && coldEvictedThreads.has(body.threadId)) {
          if (!body.fallbackSend || explicitTurnId) {
            const err = new Error("No active turn to steer (thread is idle). Use `send` or pass --fallback-send (without --turn-id).");
            err.statusCode = 409;
            throw err;
          }
        }
        const st = getThreadState(body.threadId, { recoverCold: Boolean(body.fallbackSend && !explicitTurnId) });
        const expectedTurnId = explicitTurnId || st.activeTurnId;

        if (explicitTurnId && st.activeTurnId && explicitTurnId !== st.activeTurnId) {
          const err = new Error(`Expected turn ${explicitTurnId} does not match active turn ${st.activeTurnId}`);
          err.statusCode = 409;
          throw err;
        }

        if (!expectedTurnId) {
          if (body.fallbackSend && !explicitTurnId) {
            return { mode: "fallback_send", ...await sendWithSelection(st, body, capturedRoutingGen, true) };
          }
          const err = new Error("No active turn to steer (thread is idle). Use `send` or pass --fallback-send (without --turn-id).");
          err.statusCode = 409;
          throw err;
        }

        const cursorBefore = st.nextSeq - 1;
        try {
          const sRes = await rpcCall("turn/steer", {
            threadId: body.threadId,
            expectedTurnId,
            input: makeTextInput(body.prompt),
          });
          assertRoutingGenUnchanged(body.threadId, capturedRoutingGen, "steer");
          if (threads.get(body.threadId) !== st) {
            const err = new Error(`Thread "${body.threadId}" state was revoked during steer.`);
            err.statusCode = 409;
            throw err;
          }
          appendThreadLog(st, { kind: "steer_sent", turnId: expectedTurnId, prompt: body.prompt });
          // Re-verify active turn & running state after await before crediting clocks
          if (st.activeTurnId === expectedTurnId && st.status === "running") {
            const nowMono = performance.now();
            recordTurnProgress(st, expectedTurnId, "supervisor:steer", nowMono);
            st.lastDeliveredContactMonoMs = Math.max(st.lastDeliveredContactMonoMs || 0, nowMono);
            rescheduleBgWatchdog(st);
          }
          return {
            mode: "steered",
            instanceId: INSTANCE_ID,
            threadId: body.threadId,
            turnId: sRes.turnId || expectedTurnId,
            cursor: formatCursor(cursorBefore),
          };
        } catch (err) {
          // Only fall back when caller did NOT pin a specific turnId, no other turn is now active,
          // and the RPC error explicitly indicates no active turn (never on timeout or turn mismatch).
          if (body.fallbackSend && !explicitTurnId && !st.activeTurnId && isNoActiveTurnError(err)) {
            assertRoutingGenUnchanged(body.threadId, capturedRoutingGen, "steer_fallback");
            return { mode: "fallback_send", steerError: err.message, ...await sendWithSelection(st, body, capturedRoutingGen, true) };
          }
          throw err;
        }
      });
      if (out.turnId) maybeOpenDesktop(out.threadId);
      return jsonResponse(res, 200, out);
    }

    if (url.pathname === "/interrupt" && req.method === "POST") {
      const body = await readJsonBody(req);
      if (!body.threadId) return jsonResponse(res, 400, { error: "threadId required" });
      assertControllableManagedRoot(body.threadId, "interrupt");
      if (!threads.has(body.threadId) && coldEvictedThreads.has(body.threadId)) {
        return jsonResponse(res, 200, { accepted: false, interrupted: false, reason: "no_active_turn", status: "idle" });
      }
      const capturedRoutingGen = getThreadRoutingGen(body.threadId);
      const st = getThreadState(body.threadId);
      const turnId = body.turnId !== undefined ? body.turnId : st.activeTurnId;
      if (turnId === null || turnId === undefined) {
        return jsonResponse(res, 200, { accepted: false, interrupted: false, reason: "no_active_turn", status: st.status });
      }
      await rpcCall("turn/interrupt", { threadId: body.threadId, turnId });
      assertRoutingGenUnchanged(body.threadId, capturedRoutingGen, "interrupt");
      if (threads.get(body.threadId) !== st) {
        return jsonResponse(res, 409, { error: `Thread "${body.threadId}" state was revoked during interrupt.` });
      }
      appendThreadLog(st, { kind: "supervisor_interrupt", turnId });
      return jsonResponse(res, 200, {
        accepted: true,
        threadId: body.threadId,
        turnId,
        note: "Interrupt accepted by app-server; confirm final status via wait.",
      });
    }

    if (url.pathname === "/respond" && req.method === "POST") {
      const body = await readJsonBody(req);
      const reqId = String(body.reqId || "");
      const entry = pendingServerRequests.get(reqId);
      if (!entry || entry.retired) {
        return jsonResponse(res, 404, {
          error: `Pending request "${reqId}" not found (already resolved, expired, or from a previous daemon instance).`,
        });
      }
      if (entry.submitting || entry.replyClaimed || entry.upstreamEntry?.replyClaimed) {
        return jsonResponse(res, 409, {
          error: `Pending request "${reqId}" is already being submitted by another client.`,
        });
      }

      const result = buildServerRequestResponse(entry, body);
      const capturedRoutingGen = getThreadRoutingGen(entry.threadId);
      const stBefore = threads.get(entry.threadId) || null;
      const identBeforeRespond = threadIdentities.get(entry.threadId);
      if (!stBefore || isSubagentOrIgnoredKind(identBeforeRespond?.kind) || identBeforeRespond?.sourceVerified === false) {
        return jsonResponse(res, 409, { error: `Thread "${entry.threadId}" is not a verified controllable top-level root.` });
      }
      const capturedTurnEpoch = stBefore.turnEpoch;
      entry.submitting = true;
      entry.replyClaimed = true;
      if (entry.upstreamEntry) {
        entry.upstreamEntry.replyClaimed = true;
        entry.upstreamEntry.state = "reply_claimed";
      }
      if (stBefore?.ownerConversationId) refreshConversationFlags(stBefore.ownerConversationId);
      try {
        await sendJsonRpcAsync({ jsonrpc: "2.0", id: entry.rpcId, result });
      } catch (err) {
        // Condition 3: only release replyClaimed when write provably failed BEFORE bytes were written and entry is still live
        if (err && err.beforeWrite && !entry.retired && !entry.resolvedByServer && pendingServerRequests.get(reqId) === entry) {
          entry.submitting = false;
          entry.replyClaimed = false;
          if (entry.upstreamEntry) {
            entry.upstreamEntry.replyClaimed = false;
            entry.upstreamEntry.state = "pending";
          }
          const stRollback = threads.get(entry.threadId);
          if (stRollback?.ownerConversationId) refreshConversationFlags(stRollback.ownerConversationId);
        }
        throw err;
      }

      entry.writeConfirmed = true;
      if (entry.upstreamEntry) {
        finalizeUpstreamRequest(entry.upstreamEntry, "finished");
      }
      const stillInPending = pendingServerRequests.get(reqId) === entry;
      if (stillInPending) {
        pendingServerRequests.delete(reqId);
      }

      // R4 P0 #2: Never call getThreadState() after write if revocation retired the entry or deleted the thread!
      const identAfterRespond = threadIdentities.get(entry.threadId);
      const st = threads.get(entry.threadId) || null;
      if (
        getThreadRoutingGen(entry.threadId) !== capturedRoutingGen ||
        isSubagentOrIgnoredKind(identAfterRespond?.kind) ||
        !st
      ) {
        return jsonResponse(res, 409, {
          error: `Thread "${entry.threadId}" routing was revoked while submitting response for "${reqId}".`,
        });
      }
      // Only update status & clocks if this turn has NOT been superseded and write succeeded
      if (!entry.retired && st.turnEpoch === capturedTurnEpoch) {
        const nowMono = performance.now();
        if (
          stillInPending &&
          st.status === "waiting_input" &&
          st.activeTurnId &&
          listBlockingPendingRequestsForTurn(st.threadId, st.activeTurnId).length === 0
        ) {
          st.status = "running";
          st.lastProgressKind = "supervisor:responded";
          onTurnEnteredRunning(st, nowMono, { creditContact: true });
        } else if (
          st.activeTurnId &&
          entry.turnId === st.activeTurnId &&
          st.status === "running" &&
          (entry.resolvedByServer || entry.isBlocking === false)
        ) {
          // If serverRequest/resolved arrived first (resuming running without crediting contact), credit contact ONCE now
          st.lastDeliveredContactMonoMs = Math.max(st.lastDeliveredContactMonoMs || 0, nowMono);
          rescheduleBgWatchdog(st);
        }
      }
      appendThreadLog(st, { kind: "server_request_responded", reqId, method: entry.method, result });
      if (st.ownerConversationId) refreshConversationFlags(st.ownerConversationId);
      return jsonResponse(res, 200, {
        ok: true,
        submitted: true,
        reqId,
        threadId: entry.threadId,
        method: entry.method,
        status: st.status,
      });
    }

    if (url.pathname === "/wait" && req.method === "POST") {
      const body = await readJsonBody(req);
      if (!body.threadId) return jsonResponse(res, 400, { error: "threadId required" });
      assertControllableManagedRoot(body.threadId, "wait", { allowProvisional: true });
      const { timeoutSec, stallTimeoutSec, timeoutReceiptMode } = parseWaitRequestParams(body);
      pruneExpiredBatchesAndNotifications();
      // R2 P0 #3: Never let /wait resurrect a cold-evicted thread or strip its coldEvictedThreads protection
      const coldRec = !threads.has(body.threadId) ? coldEvictedThreads.get(body.threadId) : null;
      if (coldRec) {
        return jsonResponse(res, 200, {
          wakeup: "cursor_gap",
          reason: "thread_evicted",
          status: "idle",
          nextCursor: formatCursor(Math.max(0, (coldRec.minNextSeq || 1) - 1)),
        });
      }
      const st = getThreadState(body.threadId);
      const { seq: afterSeq, provided: afterProvided, instanceMismatch } = parseCursor(body.after);
      const eventsFilter = body.events || "critical";
      const callerConversationId = normalizeConversationId(body.ownerConversationId);
      const supportsAckBatch = Boolean(body.supportsAckBatch);
      const callerOwnerGen = st.ownerGen;
      const ackCtx = { supportsAckBatch, ownerConversationId: callerConversationId, ownerGen: callerOwnerGen };
      const gap = detectCursorGap(st, afterSeq, afterProvided, instanceMismatch);

      const respondWaitSync = (opts) => {
        const rendered = { notifSeqs: new Set(), reqIds: new Set() };
        const payload = buildWaitPayload(st, { ...opts, rendered });
        attachWaitAckBatch(st, payload, rendered, ackCtx);
        return jsonResponse(res, 200, payload);
      };

      // If daemon restarted or buffer truncated, wake immediately so supervisor can resync
      if (gap.cursorGap) {
        const existingAll = st.events.filter((e) => levelMatches(e.level, eventsFilter));
        return respondWaitSync({ timedOut: false, matched: existingAll.slice(-5), gap, eventsFilter });
      }

      const existing = st.events.filter((e) => e.seq > afterSeq && levelMatches(e.level, eventsFilter));
      const hasCriticalExisting = existing.some((e) => e.level === "critical");
      const pend = listPendingRequestsForTurn(st.threadId, st.activeTurnId);

      if (hasCriticalExisting || pend.length > 0) {
        return respondWaitSync({ timedOut: false, matched: existing, gap, eventsFilter });
      }

      if (existing.length > 0 && !st.activeTurnId) {
        return respondWaitSync({ timedOut: false, matched: existing, gap, eventsFilter });
      }

      if (!st.activeTurnId && !body.forceWait && existing.length === 0) {
        return respondWaitSync({ timedOut: false, matched: [], gap, eventsFilter });
      }

      if (res.destroyed || res.writableEnded) return;
      req.setTimeout(0);
      res.setTimeout(0);
      req.socket?.setKeepAlive?.(true, 30_000);

      const waitStartMonoMs = performance.now();
      const payload = await new Promise((resolve) => {
        const waiter = {
          afterSeq,
          afterProvided,
          instanceMismatch,
          eventsFilter,
          ownerConversationId: callerConversationId,
          ownerGen: callerOwnerGen,
          supportsAckBatch,
          timeoutSec,
          stallTimeoutSec,
          timeoutReceiptMode,
          waitStartMonoMs,
          hardDeadlineMonoMs: timeoutSec > 0 ? waitStartMonoMs + timeoutSec * 1000 : Infinity,
          resolve,
          res,
          timer: null,
          coalesceTimer: null,
          onClose: null,
        };
        waiter.onClose = () => {
          if (!res.writableEnded && cleanupWaiter(st, waiter)) {
            rescheduleBgWatchdog(st);
            resolve(null);
          }
        };
        res.on("close", waiter.onClose);

        // Register waiter BEFORE first timeout scheduling so scheduleWaiterTimeout sees it in st.waiters
        st.waiters.add(waiter);
        scheduleWaiterTimeout(st, waiter);

        // If buffered non-critical milestone exists while turn is active, honor remaining coalesce window
        if (st.waiters.has(waiter) && existing.length > 0) {
          const newestTs = existing[existing.length - 1].tsMs || Date.now();
          const remaining = Math.max(0, COALESCE_MS - (Date.now() - newestTs));
          waiter.coalesceTimer = setTimeout(() => resolveWaiter(st, waiter, false), remaining);
        }

        rescheduleBgWatchdog(st);
        if (st.ownerConversationId) refreshConversationFlags(st.ownerConversationId);
      });

      if (payload && !res.writableEnded && !res.destroyed) {
        return jsonResponse(res, 200, payload);
      }
      return;
    }

    if (url.pathname === "/history" && req.method === "GET") {
      const threadId = url.searchParams.get("threadId");
      if (!threadId) return jsonResponse(res, 400, { error: "threadId required" });
      const limit = Math.max(1, Math.min(50, Number(url.searchParams.get("limit") || 6)));

      let rawTurns = [];
      try {
        const paged = await rpcCall("thread/turns/list", { threadId, limit, sortDirection: "desc" });
        rawTurns = (paged.data || []).slice().reverse();
      } catch {
        const data = await rpcCall("thread/read", { threadId, includeTurns: true });
        rawTurns = (data.thread?.turns || data.turns || []).slice(-limit);
      }

      const compact = rawTurns.map((t) => {
        const msgs = [];
        for (const it of t.items || []) {
          if (it.type === "userMessage") {
            const txt = (it.content || []).map((c) => c.text || "").join(" ");
            msgs.push({ role: "user", text: truncateText(txt, 500) });
          } else if (it.type === "agentMessage") {
            msgs.push({ role: "assistant", phase: it.phase || null, text: truncateText(it.text || "", 800) });
          }
        }
        return { turnId: t.id, status: t.status, messages: msgs };
      });
      return jsonResponse(res, 200, { threadId, turns: compact });
    }

    if (url.pathname === "/stop" && req.method === "POST") {
      jsonResponse(res, 200, { stopping: true, instanceId: INSTANCE_ID });
      setTimeout(() => cleanupAndExit(0), 60);
      return;
    }

    return jsonResponse(res, 404, { error: `Unknown route: ${req.method} ${url.pathname}` });
  } catch (err) {
    const code = err.statusCode || 500;
    logDaemon(`API error (${code}) on ${req.method} ${url.pathname}: ${err.stack || err.message}`);
    if (!res.writableEnded && !res.destroyed) {
      return jsonResponse(res, code, { error: err.message || String(err), ...managementError(err), ...(err.extra || {}) });
    }
  }
}

const server = http.createServer(handleApi);
// Disable Node 22's default 300s requestTimeout so unlimited `/wait` long-polls never drop at 5m
server.requestTimeout = 0;
server.keepAliveTimeout = 0;
server.headersTimeout = 60_000;

function killCodexTree() {
  if (!codexProc || codexProc.killed || !codexProc.pid) return;
  try {
    if (process.platform === "win32") {
      const tk = spawnSync("taskkill", ["/T", "/F", "/PID", String(codexProc.pid)], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 4000,
      });
      if (tk.status !== 0 && isPidAlive(codexProc.pid)) {
        try {
          codexProc.kill("SIGKILL");
        } catch {}
      }
    } else {
      codexProc.kill("SIGTERM");
    }
  } catch {
    try {
      codexProc.kill();
    } catch {}
  }
}

function writeJsonAtomic(filePath, obj) {
  const tmpFile = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const fd = fs.openSync(tmpFile, "wx", 0o600);
  let closed = false;
  try {
    fs.writeFileSync(fd, JSON.stringify(obj, null, 2), "utf8");
    fs.closeSync(fd);
    closed = true;
    if (process.platform !== "win32") {
      fs.chmodSync(tmpFile, 0o600);
    }
    fs.renameSync(tmpFile, filePath);
  } catch (err) {
    if (!closed) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    try {
      fs.unlinkSync(tmpFile);
    } catch {}
    throw err;
  }
}

async function unlinkOwnedStateFile(filePath) {
  const deadline = performance.now() + 250;
  while (true) {
    try {
      const st = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (st.instanceId === INSTANCE_ID || (!st.instanceId && st.pid === process.pid)) fs.unlinkSync(filePath);
      return;
    } catch (error) {
      if (error.code === "ENOENT") return;
      if (process.platform !== "win32" || !["EPERM", "EBUSY", "EACCES"].includes(error.code) || performance.now() >= deadline) {
        logDaemon(`Could not remove ${path.basename(filePath)} during shutdown: ${error.message}`);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
}

async function cleanupAndExit(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const st of threads.values()) {
    cancelWatchdogTimers(st, "cancelled", { reschedule: false });
  }
  await Promise.all([unlinkOwnedStateFile(STATE_FILE), unlinkOwnedStateFile(HOOK_STATE_FILE)]);
  try {
    fs.rmSync(INSTANCE_HOOKS_DIR, { recursive: true, force: true });
  } catch {}
  try {
    server.close();
  } catch {}
  // Terminate child process BEFORE releasing startup lock
  killCodexTree();
  if (ownsLock) await unlinkOwnedStateFile(LOCK_FILE);
  if (winMutexServer) {
    try {
      winMutexServer.close();
    } catch {}
    winMutexServer = null;
  }
  flushPendingLogsSync();
  process.exit(code);
}

process.on("SIGINT", () => cleanupAndExit(0));
process.on("SIGTERM", () => cleanupAndExit(0));

// Independent backoff retry for failed flag writes (recovers even when no new Codex events arrive)
setInterval(() => {
  if (shuttingDown || flagDirty.size === 0) return;
  for (const convId of Array.from(flagDirty)) {
    refreshConversationFlags(convId, true);
  }
}, FLAG_RETRY_MS).unref();

// Independent expired batch/notification TTL sweeper (runs even when IDLE_TIMEOUT_MS === 0)
setInterval(() => {
  if (shuttingDown) return;
  pruneExpiredBatchesAndNotifications();
}, Math.min(IDLE_SWEEP_MS, 30_000)).unref();

if (IDLE_TIMEOUT_MS > 0) {
  setInterval(() => {
    const now = Date.now();
    pruneExpiredBatchesAndNotifications(now);
    // Collect ancestor threadIds needed by any active/in-memory subagent so parent edges are never evicted out from under them
    const protectedAncestors = new Set();
    for (const st of threads.values()) {
      if (st.isSubagent) {
        let p = st.parentThreadId;
        let hops = 0;
        while (p && hops < MAX_SUBAGENT_DEPTH) {
          protectedAncestors.add(p);
          p = threadIdentities.get(p)?.parentThreadId || null;
          hops += 1;
        }
        if (st.rootParentThreadId) protectedAncestors.add(st.rootParentThreadId);
      }
    }
    // Evict long-idle threads from memory while preserving lightweight threadOwners, threadIdentities, monotonic nextSeq, and turn anti-replay sets
    for (const [tid, st] of threads.entries()) {
      const hasPending = listPendingRequests(tid).length > 0;
      const locked = threadLocks.has(tid);
      const batched = hasActiveBatchForThread(tid, now);
      const hasUnread = hasUnexpiredNotificationOrOverflow(st, now);
      if (
        !locked &&
        !batched &&
        !hasPending &&
        !hasUnread &&
        !protectedAncestors.has(tid) &&
        st.status !== "running" &&
        st.status !== "waiting_input" &&
        st.waiters.size === 0 &&
        now - st.updatedAt > IDLE_TIMEOUT_MS
      ) {
        cancelWatchdogTimers(st, "cancelled", { reschedule: false });
        syncIdentityMetadata(st);
        evictedThreadMeta.set(tid, {
          ...tierFields(st),
          nextSeq: st.nextSeq,
          evictedBefore: true,
          startedTurnIds: new Set(st.startedTurnIds),
          completedTurnIds: new Set(st.completedTurnIds),
          supersededTurnIds: new Set(st.supersededTurnIds),
          lastTurnId: st.lastTurnId,
          status: st.status,
          updatedAt: st.updatedAt,
          updatedAtIso: st.updatedAtIso,
          cwd: st.cwd,
          model: st.model,
          effort: st.effort,
          name: st.name,
        });
        if (evictedThreadMeta.size > MAX_EVICTED_META) {
          for (const [oldTid, oldMeta] of evictedThreadMeta.entries()) {
            if (protectedAncestors.has(oldTid) || listPendingRequests(oldTid).length > 0) continue;
            evictedThreadMeta.delete(oldTid);
            coldEvictedThreads.set(oldTid, {
              minNextSeq: oldMeta.nextSeq || 1,
              startedTurnIds: Array.from(oldMeta.startedTurnIds || []).slice(-MAX_TURN_HISTORY),
              completedTurnIds: Array.from(oldMeta.completedTurnIds || []).slice(-MAX_TURN_HISTORY),
              supersededTurnIds: Array.from(oldMeta.supersededTurnIds || []).slice(-MAX_TURN_HISTORY),
            });
            break;
          }
        }
        threads.delete(tid);
      }
    }
    const busy =
      pendingRpc.size > 0 ||
      activeAdmissionOps > 0 ||
      pendingThreadBuffers.size > 0 ||
      pendingServerRequests.size > 0 ||
      activeBatches.size > 0 ||
      threadLocks.size > 0 ||
      Array.from(threads.values()).some(
        (t) =>
          t.status === "running" ||
          t.status === "waiting_input" ||
          t.waiters.size > 0 ||
          hasUnexpiredNotificationOrOverflow(t, now)
      );
    if (!busy && now - lastActivityMs > IDLE_TIMEOUT_MS) {
      logDaemon("Idle timeout reached; shutting down daemon cleanly.");
      cleanupAndExit(0);
    }
  }, IDLE_SWEEP_MS).unref();
}

await startCodexProcess();

if (!verifyStartupLockStillOwned()) {
  logDaemon("Startup lock ownership was lost before publishing discovery files; yielding cleanly.");
  console.log(JSON.stringify({ alreadyRunning: true }));
  await cleanupAndExit(0);
}

server.listen(0, "127.0.0.1", () => {
  if (!verifyStartupLockStillOwned()) {
    logDaemon("Startup lock ownership was lost at bind time; yielding cleanly.");
    console.log(JSON.stringify({ alreadyRunning: true }));
    cleanupAndExit(0);
    return;
  }
  const { port } = server.address();
  const startedAt = new Date().toISOString();
  const state = {
    pid: process.pid,
    instanceId: INSTANCE_ID,
    protocolVersion: PROTOCOL_VERSION,
    port,
    token: authToken,
    codexBin,
    startedAt,
  };
  const hookState = {
    pid: process.pid,
    instanceId: INSTANCE_ID,
    protocolVersion: PROTOCOL_VERSION,
    port,
    hookToken,
    startedAt,
  };
  try {
    writeJsonAtomic(STATE_FILE, state);
    writeJsonAtomic(HOOK_STATE_FILE, hookState);
  } catch (err) {
    logDaemon(`Failed to publish discovery files: ${err.message}`);
    cleanupAndExit(1);
    return;
  }
  logDaemon(`Bridge daemon listening on http://127.0.0.1:${port} (pid=${process.pid}, instanceId=${INSTANCE_ID})`);
  console.log(JSON.stringify({ ready: true, pid: process.pid, instanceId: INSTANCE_ID, port, protocolVersion: PROTOCOL_VERSION }));
});
