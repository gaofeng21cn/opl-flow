import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { matchesCodexStartupProof, matchesCodexStateOverride, prepareCodexStoreLaunch, verifyDowngradeTarget } from "./codex-store.mjs";
import { validateAndNormalizeSessionName } from "./session-name.mjs";
export { validateAndNormalizeSessionName } from "./session-name.mjs";
import { secureDirectory as secureStateDirectory } from "./fs-security.mjs";
import { probeProcessGeneration } from "./process-generation.mjs";
import { loadThreadOwners, threadIdPattern, threadOwnerFile } from "./thread-ownership.mjs";

let sqlite;
try { sqlite = await import("node:sqlite"); } catch {}

const schema = `
  CREATE TABLE IF NOT EXISTS meta_seq (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), localMgmtVersion INTEGER NOT NULL);
  INSERT INTO meta_seq SELECT 1, 0 WHERE NOT EXISTS (SELECT 1 FROM meta_seq);
  CREATE TABLE IF NOT EXISTS store_instances (
    storeInstanceId TEXT PRIMARY KEY, storeKey TEXT NOT NULL, dev TEXT NOT NULL, ino TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active','reconcile_required','retired')),
    verifiedAt INTEGER NOT NULL, retiredAt INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS current_store ON store_instances(storeKey) WHERE status IN ('active','reconcile_required');
  CREATE TABLE IF NOT EXISTS upstream_connections (
    appServerConnId TEXT PRIMARY KEY, bridgePid INTEGER NOT NULL, appServerPid INTEGER NOT NULL,
    appServerProcessGen TEXT NOT NULL, appServerExecPathDiag TEXT,
    state TEXT NOT NULL CHECK (state IN ('alive','exited')), exitedAt INTEGER,
    storeKey TEXT, storeInstanceId TEXT REFERENCES store_instances(storeInstanceId), storeVerified INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS upstream_launches (
    appServerConnId TEXT PRIMARY KEY, bridgePid INTEGER NOT NULL, createdAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS store_startup_proofs (
    storeInstanceId TEXT PRIMARY KEY REFERENCES store_instances(storeInstanceId), startupCwd TEXT NOT NULL, fingerprint TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS bindings_v2 (
    owner TEXT PRIMARY KEY, storeKey TEXT NOT NULL, storeInstanceId TEXT NOT NULL REFERENCES store_instances(storeInstanceId),
    threadId TEXT, bindingGen INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('active','invalidated')),
    invalidatedThreadId TEXT, projectionDirty INTEGER NOT NULL, updatedAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS thread_owners_v2 (
    storeKey TEXT NOT NULL, storeInstanceId TEXT NOT NULL REFERENCES store_instances(storeInstanceId),
    threadId TEXT NOT NULL, ownerConversationId TEXT, ownerStableGen INTEGER NOT NULL, verifiedAt INTEGER NOT NULL,
    requiresV2 INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (storeKey, storeInstanceId, threadId)
  );
  CREATE TABLE IF NOT EXISTS verified_lineage (
    storeKey TEXT NOT NULL, storeInstanceId TEXT NOT NULL REFERENCES store_instances(storeInstanceId),
    threadId TEXT NOT NULL, rootThreadId TEXT NOT NULL, parentThreadId TEXT, origin TEXT NOT NULL,
    revokedAt INTEGER, verifiedAt INTEGER NOT NULL, PRIMARY KEY (storeKey, storeInstanceId, threadId)
  );
  CREATE TABLE IF NOT EXISTS backfill_state (
    storeKey TEXT NOT NULL, storeInstanceId TEXT NOT NULL REFERENCES store_instances(storeInstanceId),
    backfillComplete INTEGER NOT NULL, updatedAt INTEGER NOT NULL, PRIMARY KEY (storeKey, storeInstanceId)
  );
  CREATE TABLE IF NOT EXISTS local_archives (
    storeKey TEXT NOT NULL, storeInstanceId TEXT NOT NULL REFERENCES store_instances(storeInstanceId),
    threadId TEXT NOT NULL, archivedAt INTEGER NOT NULL, opId TEXT NOT NULL, PRIMARY KEY (storeKey, storeInstanceId, threadId)
  );
  CREATE TABLE IF NOT EXISTS local_renames (
    opId TEXT PRIMARY KEY, storeKey TEXT NOT NULL, storeInstanceId TEXT NOT NULL REFERENCES store_instances(storeInstanceId),
    threadId TEXT NOT NULL, name TEXT NOT NULL, source TEXT NOT NULL CHECK (source IN ('codex','local_only')),
    projectionDirty INTEGER NOT NULL, updatedAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS rename_thread ON local_renames(storeKey, storeInstanceId, threadId);
  CREATE TABLE IF NOT EXISTS active_leases (
    storeKey TEXT NOT NULL, storeInstanceId TEXT NOT NULL REFERENCES store_instances(storeInstanceId),
    threadId TEXT NOT NULL, holderId TEXT NOT NULL, ownerConversationId TEXT NOT NULL, expiresAt INTEGER NOT NULL,
    PRIMARY KEY (storeKey, storeInstanceId, threadId, holderId)
  );
  CREATE TABLE IF NOT EXISTS pending_ops (
    opId TEXT PRIMARY KEY, actorKey TEXT NOT NULL, action TEXT NOT NULL, threadId TEXT NOT NULL,
    targetName TEXT, requestHash TEXT NOT NULL, storeKey TEXT NOT NULL,
    storeInstanceId TEXT NOT NULL REFERENCES store_instances(storeInstanceId),
    appServerConnId TEXT NOT NULL REFERENCES upstream_connections(appServerConnId),
    expectedOwner TEXT, expectedBindingGen INTEGER, expectedRuntimeGen INTEGER,
    phase TEXT NOT NULL CHECK (phase IN ('prepared','dispatched','unknown','upstream_confirmed','local_pending','settled','settled_unproven')),
    observedStateJson TEXT, resultJson TEXT, createdAtMs INTEGER NOT NULL, updatedAtMs INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS pending_thread ON pending_ops(storeKey, storeInstanceId, threadId, phase);
  PRAGMA user_version = 3;
`;

const unsettled = "phase NOT IN ('settled','settled_unproven')";
const scopeWhere = "storeKey = ? AND storeInstanceId = ?";
const threadWhere = `${scopeWhere} AND threadId = ?`;
const scopeArgs = ({ storeKey, storeInstanceId }) => [storeKey, storeInstanceId];
const threadArgs = (scope, threadId) => [...scopeArgs(scope), threadId];
const sameScope = (a, b) => a?.storeKey === b?.storeKey && a?.storeInstanceId === b?.storeInstanceId;
const terminal = row => row.phase === "settled" || row.phase === "settled_unproven";
const requiredText = value => typeof value === "string" && value.length > 0;
const actions = new Set(["archive", "unarchive", "rename", "fork_source"]);
// Dispatch belongs to the Bridge that owns the app-server pipe. This also fences a synchronously
// revoked connection while another SQLite writer temporarily prevents persisting the revocation.
const locallyVerifiedConnections = new Set();

function problem(statusCode, code, message, cause) {
  return Object.assign(new Error(message, { cause }), { statusCode, code });
}

export const legacyBindingFile = (stateDir, owner) => path.join(stateDir, "bindings",
  createHash("sha256").update(JSON.stringify(owner)).digest("hex") + ".json");

function checkEntry(file, directory = false) {
  const entry = fs.lstatSync(file, { throwIfNoEntry: false });
  if (entry && !(directory ? entry.isDirectory() : entry.isFile())) {
    throw problem(503, "SESSION_STATE_UNAVAILABLE", `Unsafe management state path: ${file}`);
  }
  return entry;
}

function readJson(file) {
  checkEntry(path.dirname(file), true);
  if (!checkEntry(file)) return undefined;
  return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
}

function sqliteBusy(error) {
  return [5, 6].includes(error?.errcode & 0xff);
}

function decodeOp(row) {
  return row && { ...row, observedState: JSON.parse(row.observedStateJson), result: JSON.parse(row.resultJson) };
}

function checkThreadId(threadId) {
  if (typeof threadId !== "string" || !threadIdPattern.test(threadId)) throw problem(400, "INVALID_THREAD_ID", "Invalid thread ID");
}

function fresh(readback, scope, threadId) {
  return readback?.source === "fresh_tx" && readback.storeVerified === true && sameScope(readback, scope) &&
    readback.threadId === threadId && ["present", "absent_confirmed"].includes(readback.rowStatus);
}

const TRANSIENT_FS_CODES = new Set(["EBUSY", "EACCES", "EPERM", "EIO", "EMFILE", "ENFILE", "ESTALE", "CONFIG_CAPTURE_CONFLICT"]);

function readPersistedCatalog(stateDir, env, usageOnly) {
  const file = path.join(stateDir, "session-mgmt.sqlite");
  let db;
  try {
    if (!sqlite?.DatabaseSync || !checkEntry(stateDir, true) || !checkEntry(file)) return null;
    for (const suffix of ["-wal", "-shm", "-journal"]) checkEntry(file + suffix);
    db = new sqlite.DatabaseSync(file, { readOnly: true, timeout: 100 });
    db.exec("BEGIN");
    const stores = db.prepare(`SELECT s.*, p.startupCwd, p.fingerprint, b.backfillComplete
      FROM store_instances s JOIN store_startup_proofs p USING(storeInstanceId)
      LEFT JOIN backfill_state b USING(storeInstanceId, storeKey) WHERE s.status = 'active'`).all();
    if (stores.length === 0) {
      const anyRow = db.prepare("SELECT status FROM store_instances LIMIT 1").get();
      if (!anyRow) return null;
      const reconcileRow = db.prepare("SELECT 1 FROM store_instances WHERE status = 'reconcile_required' LIMIT 1").get();
      return {
        usageProofUnavailable: true,
        reason: reconcileRow ? "store_reconcile_required" : "no_active_store",
        transient: false,
      };
    }
    const matching = [];
    let firstMismatchReason = null;
    let sawTransientLaunchError = false;
    for (const store of stores) {
      const startup = prepareCodexStoreLaunch({ env, cwd: store.startupCwd });
      if (startup.error) {
        if (TRANSIENT_FS_CODES.has(startup.error.code)) sawTransientLaunchError = true;
        else if (!firstMismatchReason) firstMismatchReason = "config_changed";
        continue;
      }
      const sameIdentity = startup.prior?.storeKey === store.storeKey &&
        String(startup.prior.dev) === store.dev && String(startup.prior.ino) === store.ino;
      if (!sameIdentity) {
        if (!firstMismatchReason) firstMismatchReason = "store_identity_mismatch";
        continue;
      }
      if (!matchesCodexStateOverride(startup, startup.prior.stateDb)) {
        if (!firstMismatchReason) firstMismatchReason = "state_override_mismatch";
        continue;
      }
      if (!matchesCodexStartupProof(startup, store.fingerprint)) {
        if (!firstMismatchReason) firstMismatchReason = "config_changed";
        continue;
      }
      if (usageOnly && store.backfillComplete !== 1) {
        if (!firstMismatchReason) firstMismatchReason = "backfill_incomplete";
        continue;
      }
      matching.push({ store, startup });
    }
    if (matching.length !== 1) {
      if (matching.length > 1) {
        return { usageProofUnavailable: true, reason: "ambiguous_store", transient: false };
      }
      if (sawTransientLaunchError) {
        return { usageProofUnavailable: true, reason: "config_io_busy", transient: true };
      }
      return {
        usageProofUnavailable: true,
        reason: firstMismatchReason || "config_changed",
        transient: false,
      };
    }
    const { store, startup } = matching[0];
    if (usageOnly && checkEntry(pendingLineageFile(stateDir, store.storeInstanceId))) {
      return { usageProofUnavailable: true, reason: "pending_lineage", transient: true };
    }
    const all = (table, condition = "", ...args) => db.prepare(`SELECT * FROM ${table} WHERE ${scopeWhere} ${condition}`).all(...scopeArgs(store), ...args);
    const verifiedLineage = all("verified_lineage").map(({ threadId, rootThreadId, parentThreadId, revokedAt }) =>
      ({ threadId, rootThreadId, parentThreadId, revokedAt }));
    const localMgmtVersion = db.prepare("SELECT localMgmtVersion FROM meta_seq").get().localMgmtVersion;
    const catalog = { storeInstanceId: store.storeInstanceId, backfillComplete: Boolean(store.backfillComplete), verifiedLineage, localMgmtVersion };
    if (usageOnly) return catalog;
    return { ...catalog, startup, bindings: all("bindings_v2"), owners: all("thread_owners_v2"), archives: all("local_archives"),
      renames: all("local_renames", "ORDER BY rowid"), leases: all("active_leases", "AND expiresAt > ?", Date.now()),
      pendingOps: all("pending_ops", `AND ${unsettled}`).map(decodeOp) };
  } catch (error) {
    if (sqliteBusy(error)) return { usageProofUnavailable: true, reason: "sqlite_busy", transient: true };
    return { usageProofUnavailable: true, reason: "management_state_unavailable", transient: false };
  }
  finally { db?.close(); }
}

export function readPersistedStartupCwd(stateDir) {
  const file = path.join(stateDir, "session-mgmt.sqlite");
  let db;
  try {
    if (!sqlite?.DatabaseSync || !checkEntry(stateDir, true) || !checkEntry(file)) return undefined;
    for (const suffix of ["-wal", "-shm", "-journal"]) checkEntry(file + suffix);
    db = new sqlite.DatabaseSync(file, { readOnly: true, timeout: 100 });
    db.exec("BEGIN");
    const rows = db.prepare(`SELECT p.startupCwd
      FROM store_instances s JOIN store_startup_proofs p USING(storeInstanceId)
      WHERE s.status = 'active'`).all();
    if (rows.length !== 1) return undefined;
    const cwd = rows[0]?.startupCwd;
    if (typeof cwd !== "string" || !cwd.trim() || !path.isAbsolute(cwd)) return undefined;
    const stat = fs.statSync(cwd, { throwIfNoEntry: false });
    return stat?.isDirectory() ? cwd : undefined;
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}

export function readPersistedUsageLineage(stateDir, env = process.env) {
  return readPersistedCatalog(stateDir, env, true);
}

export function readPersistedPanelCatalog(stateDir, env = process.env) {
  return readPersistedCatalog(stateDir, env, false);
}

export function pendingLineageFile(stateDir, storeInstanceId) {
  if (!/^[a-f0-9-]{36}$/.test(storeInstanceId)) throw new Error("Invalid session lineage store instance");
  return path.join(stateDir, `lineage-pending-${storeInstanceId}.json`);
}

export function createSessionManagement(stateDir, {
  DatabaseSync = sqlite?.DatabaseSync, secureDirectory = secureStateDirectory, writeAtomic,
  processProbe = probeProcessGeneration, now = Date.now, fault = () => {},
} = {}) {
  // `null` also permits deterministic testing of installations without node:sqlite.
  if (!DatabaseSync) throw problem(503, "SESSION_SQLITE_UNAVAILABLE", "node:sqlite is required for session management");
  stateDir = secureDirectory(path.resolve(stateDir)) || path.resolve(stateDir);
  const file = path.join(stateDir, "session-mgmt.sqlite");
  let initialized = false;

  function checkDatabaseFiles() {
    checkEntry(stateDir, true);
    for (const suffix of ["", "-journal", "-wal", "-shm"]) checkEntry(file + suffix);
  }

  function transaction(fn, { write = false, deadlineMs = Infinity } = {}) {
    const remainingMs = () => deadlineMs - Date.now();
    if (remainingMs() <= 0) throw problem(408, "SESSION_DEADLINE", "Session management deadline expired");
    checkDatabaseFiles();
    const db = new DatabaseSync(file, { timeout: 0 });
    let begun = false;
    try {
      const lockDeadline = performance.now() + Math.min(remainingMs(), 1500);
      const budget = Math.floor(Math.min(remainingMs(), 1500));
      if (budget < 0) throw problem(408, "SESSION_DEADLINE", "Session management deadline expired");
      db.exec(`PRAGMA busy_timeout = ${budget}`);
      db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
      begun = true;
      if (remainingMs() <= 0) throw problem(408, "SESSION_DEADLINE", "Session management deadline expired");
      if (!initialized) db.exec(schema);
      const tx = {
        get: (sql, ...args) => db.prepare(sql).get(...args),
        all: (sql, ...args) => db.prepare(sql).all(...args),
        run: (sql, ...args) => db.prepare(sql).run(...args).changes,
      };
      const changes = () => tx.get("SELECT total_changes() AS n").n;
      const before = changes();
      const result = fn(tx);
      if (write && changes() !== before) tx.run("UPDATE meta_seq SET localMgmtVersion = localMgmtVersion + 1");
      // A reader must never see an uncommitted version. Projection replay uses a separate transaction.
      db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(Math.min(lockDeadline - performance.now(), remainingMs())))}`);
      db.exec("COMMIT");
      begun = false;
      initialized = true;
      return result;
    } catch (error) {
      if (begun) { try { db.exec("ROLLBACK"); } catch {} }
      if (sqliteBusy(error)) throw problem(remainingMs() <= 0 ? 408 : 503, "SESSION_SQLITE_BUSY", "Session management lock unavailable", error);
      throw error;
    } finally { db.close(); }
  }

  const write = (fn, options) => transaction(fn, { ...options, write: true });
  checkDatabaseFiles();
  if (checkEntry(file)) {
    const db = new DatabaseSync(file, { readOnly: true, timeout: 0 });
    try { initialized = db.prepare("PRAGMA user_version").get().user_version === 3; }
    catch (error) { if (!sqliteBusy(error)) throw error; }
    finally { db.close(); }
  }
  if (!initialized) write(() => {});
  if (process.platform !== "win32") fs.chmodSync(file, 0o600);

  const currentStore = (tx, key) => tx.get("SELECT * FROM store_instances WHERE storeKey = ? AND status != 'retired'", key);
  const getStore = (tx, scope) => tx.get(`SELECT * FROM store_instances WHERE ${scopeWhere}`, ...scopeArgs(scope));
  function storeUsable(tx, scope) {
    if (scope.storeVerified === false || !locallyVerifiedConnections.has(scope.appServerConnId) || !connectionVerified(tx, scope)) return false;
    const store = getStore(tx, scope);
    return store?.status === "active" && storePathState(store) === "same";
  }
  function requireActiveStore(tx, scope) {
    if (!storeUsable(tx, scope) || getConnection(tx, scope.appServerConnId)?.bridgePid !== process.pid) {
      throw problem(409, "STORE_UNVERIFIED", "Store instance is not verified for this connection");
    }
  }
  const getConnection = (tx, id) => tx.get("SELECT * FROM upstream_connections WHERE appServerConnId = ?", id);
  function connectionVerified(tx, scope) {
    const conn = getConnection(tx, scope.appServerConnId);
    return conn?.state === "alive" && conn.storeVerified === 1 && sameScope(conn, scope);
  }
  const getOperation = (tx, id) => decodeOp(tx.get("SELECT * FROM pending_ops WHERE opId = ?", id));
  const getBinding = (tx, owner) => tx.get("SELECT * FROM bindings_v2 WHERE owner = ?", owner);
  const getOwner = (tx, scope, id) => tx.get(`SELECT * FROM thread_owners_v2 WHERE ${threadWhere}`, ...threadArgs(scope, id));
  const getLineage = (tx, scope, id) => tx.get(`SELECT * FROM verified_lineage WHERE ${threadWhere}`, ...threadArgs(scope, id));
  const getArchive = (tx, scope, id) => tx.get(`SELECT * FROM local_archives WHERE ${threadWhere}`, ...threadArgs(scope, id));
  const validEvidence = ({ dev, ino }) => typeof dev === "bigint" && typeof ino === "bigint" && dev !== 0n && ino !== 0n;
  const sameEvidence = (row, evidence) => row.dev === String(evidence.dev) && row.ino === String(evidence.ino);

  function reserveConnectionLaunch(appServerConnId, options) {
    return write(tx => tx.run("INSERT INTO upstream_launches VALUES (?,?,?)", appServerConnId, process.pid, now()), options);
  }

  function cancelConnectionLaunch(appServerConnId, options) {
    return write(tx => tx.run("DELETE FROM upstream_launches WHERE appServerConnId = ? AND bridgePid = ?", appServerConnId, process.pid), options);
  }

  function registerConnection({ appServerConnId, bridgePid = process.pid, appServerPid, appServerExecPathDiag = null }, options) {
    let observation;
    try { observation = processProbe(appServerPid); } catch (error) {
      throw problem(503, "PROCESS_UNVERIFIED", "Could not establish app-server process generation", error);
    }
    if (observation?.status !== "present" || !requiredText(observation.generation)) {
      throw problem(503, "PROCESS_UNVERIFIED", "Could not establish app-server process generation");
    }
    return write(tx => {
      tx.run(`INSERT INTO upstream_connections (appServerConnId,bridgePid,appServerPid,appServerProcessGen,appServerExecPathDiag,state)
        VALUES (?,?,?,?,?,'alive')`, appServerConnId, bridgePid, appServerPid, observation.generation, appServerExecPathDiag);
      tx.run("DELETE FROM upstream_launches WHERE appServerConnId = ? AND bridgePid = ?", appServerConnId, bridgePid);
      return getConnection(tx, appServerConnId);
    }, options);
  }

  function markConnectionExited(id, options) {
    locallyVerifiedConnections.delete(id);
    return write(tx => tx.run("UPDATE upstream_connections SET state = 'exited', storeVerified = 0, exitedAt = ? WHERE appServerConnId = ? AND state = 'alive'", now(), id) > 0, options);
  }

  function unverifyStoreConnection(id, options) {
    locallyVerifiedConnections.delete(id);
    return write(tx => tx.run("UPDATE upstream_connections SET storeVerified = 0 WHERE appServerConnId = ? AND storeVerified = 1", id) > 0, options);
  }

  function confirmConnectionExited(id, options) {
    const conn = transaction(tx => getConnection(tx, id), options);
    if (!conn || conn.state === "exited") return Boolean(conn);
    let observed;
    try { observed = processProbe(conn.appServerPid); } catch { return false; }
    if (observed?.status !== "absent" && (observed?.status !== "present" || !requiredText(observed.generation) ||
        observed.generation === conn.appServerProcessGen)) return false;
    markConnectionExited(id, options);
    return true;
  }

  function bindStoreConnection(appServerConnId, evidence, options) {
    if (!validEvidence(evidence)) return null;
    const store = write(tx => {
      const conn = getConnection(tx, appServerConnId);
      if (conn?.state !== "alive" || conn.bridgePid !== process.pid) return null;
      let row = currentStore(tx, evidence.storeKey);
      if (row?.status === "active" && !sameEvidence(row, evidence)) {
        tx.run("UPDATE store_instances SET status = 'reconcile_required' WHERE storeInstanceId = ?", row.storeInstanceId);
        row = getStore(tx, row);
      }
      if (conn.storeInstanceId && (!sameScope(conn, row) || row.status !== "active" || conn.storeVerified !== 1 ||
          !locallyVerifiedConnections.has(appServerConnId))) {
        return row?.status === "reconcile_required" ? row : null;
      }
      if (!row) {
        tx.run("INSERT INTO store_instances VALUES (?,?,?,?, 'active', ?, NULL)", randomUUID(), evidence.storeKey, String(evidence.dev), String(evidence.ino), now());
        row = currentStore(tx, evidence.storeKey);
      }
      if (row.status === "active" && !conn.storeInstanceId) {
        tx.run("UPDATE upstream_connections SET storeKey = ?, storeInstanceId = ?, storeVerified = 1 WHERE appServerConnId = ?", ...scopeArgs(row), appServerConnId);
      }
      if (row.status === "active" && evidence.startupProof && evidence.startupCwd) {
        tx.run(`INSERT INTO store_startup_proofs VALUES (?,?,?) ON CONFLICT(storeInstanceId) DO UPDATE SET
          startupCwd = excluded.startupCwd, fingerprint = excluded.fingerprint
          WHERE fingerprint != excluded.fingerprint OR startupCwd != excluded.startupCwd`,
        row.storeInstanceId, evidence.startupCwd, evidence.startupProof);
      }
      return row;
    }, options);
    if (store?.status === "active") locallyVerifiedConnections.add(appServerConnId);
    return store;
  }

  function requireReconciliation(scope, evidence, options) {
    if (evidence !== null && !validEvidence(evidence)) return false;
    return write(tx => {
      const row = getStore(tx, scope);
      if (row?.status !== "active" || (evidence && sameEvidence(row, evidence))) return false;
      return tx.run(`UPDATE store_instances SET status = 'reconcile_required' WHERE ${scopeWhere}`, ...scopeArgs(scope)) > 0;
    }, options);
  }

  function invalidateBinding(tx, scope, owner, bindingGen, threadId) {
    return tx.run(`UPDATE bindings_v2 SET invalidatedThreadId = threadId, threadId = NULL, bindingGen = bindingGen + 1,
      status = 'invalidated', projectionDirty = 1, updatedAt = ?
      WHERE owner = ? AND ${threadWhere} AND bindingGen = ? AND status = 'active'`, now(), owner, ...threadArgs(scope, threadId), bindingGen) > 0;
  }

  function replayProjections(options) {
    return write(tx => {
      for (const row of tx.all("SELECT * FROM bindings_v2 WHERE projectionDirty = 1")) {
        const target = legacyBindingFile(stateDir, row.owner);
        checkEntry(path.dirname(target), true);
        checkEntry(target);
        if (row.status === "active") {
          if (!writeAtomic) throw new Error("Binding projection requires an atomic JSON writer");
          fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
          writeAtomic(target, row.threadId);
        } else {
          try { fs.unlinkSync(target); } catch (error) { if (error.code !== "ENOENT") throw error; }
        }
        fault("afterBindingProjection", row);
        tx.run("UPDATE bindings_v2 SET projectionDirty = 0 WHERE owner = ? AND bindingGen = ?", row.owner, row.bindingGen);
      }
      for (const row of tx.all("SELECT * FROM local_renames WHERE projectionDirty = 1 ORDER BY rowid")) {
        const target = path.join(stateDir, "logs", row.threadId + ".jsonl");
        checkEntry(path.dirname(target), true);
        const existing = checkEntry(target) ? fs.readFileSync(target, "utf8") : "";
        const projected = existing.split("\n").some(line => {
          if (!line.includes("thread_rename")) return false;
          try { const event = JSON.parse(line); return event.kind === "thread_rename" && event.opId === row.opId; }
          catch { return false; }
        });
        if (!projected) {
          fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
          const event = { ts: new Date(row.updatedAt).toISOString(), kind: "thread_rename", threadId: row.threadId,
            name: row.name, source: row.source, opId: row.opId };
          fs.appendFileSync(target, (existing && !existing.endsWith("\n") ? "\n" : "") + JSON.stringify(event) + "\n", { mode: 0o600, flush: true });
        }
        fault("afterRenameProjection", row);
        tx.run("UPDATE local_renames SET projectionDirty = 0 WHERE opId = ?", row.opId);
      }
    }, options);
  }

  function bind(scope, owner, threadId, options) {
    checkThreadId(threadId);
    replayProjections(options);
    const row = write(tx => {
      requireActiveStore(tx, scope);
      const existing = getBinding(tx, owner);
      if (sameScope(existing, scope) && existing.status === "active" && existing.threadId === threadId) return existing;
      tx.run(`INSERT INTO bindings_v2 VALUES (?, ?, ?, ?, 1, 'active', NULL, 1, ?)
        ON CONFLICT(owner) DO UPDATE SET storeKey = excluded.storeKey, storeInstanceId = excluded.storeInstanceId,
        threadId = excluded.threadId, bindingGen = bindingGen + 1, status = 'active', invalidatedThreadId = NULL,
        projectionDirty = 1, updatedAt = excluded.updatedAt`, owner, ...scopeArgs(scope), threadId, now());
      return getBinding(tx, owner);
    }, options);
    if (row.projectionDirty) {
      fault("afterBindingCommit", row);
      replayProjections(options);
    }
    return row;
  }

  function withLegacyBinding(owner, project, options) {
    return write(tx => {
      if (getBinding(tx, owner) || tx.get("SELECT 1 FROM store_instances LIMIT 1")) {
        throw problem(409, "STORE_UNVERIFIED", "Store binding is unverified");
      }
      return project();
    }, options);
  }

  function clearBoundIfMatch(scope, owner, threadId, bindingGen, readback, options) {
    if (!fresh(readback, scope, threadId) || (readback.rowStatus !== "absent_confirmed" && readback.row?.archived !== true)) return false;
    replayProjections(options);
    const changed = write(tx => {
      requireActiveStore(tx, scope);
      return invalidateBinding(tx, scope, owner, bindingGen, threadId);
    }, options);
    if (changed) {
      fault("afterBindingCommit", { owner, threadId, bindingGen });
      replayProjections(options);
    }
    return changed;
  }

  function invalidateLegacyArchivedBinding(scope, owner, readback, options) {
    const threadId = readback?.threadId;
    if (!requiredText(owner) || typeof threadId !== "string" || !threadIdPattern.test(threadId) ||
        !fresh(readback, scope, threadId) || readback.rowStatus !== "present" || readback.row?.archived !== true) return false;
    const target = legacyBindingFile(stateDir, owner);
    const changed = write(tx => {
      requireActiveStore(tx, scope);
      const root = tx.get(`SELECT 1 FROM verified_lineage WHERE ${threadWhere}
        AND rootThreadId = threadId AND revokedAt IS NULL`, ...threadArgs(scope, threadId));
      if (!root || getBinding(tx, owner)) return false;
      try { if (readJson(target) !== threadId) return false; }
      catch (error) { if (error instanceof SyntaxError) return false; throw error; }
      tx.run(`INSERT INTO bindings_v2 VALUES (?, ?, ?, NULL, 1, 'invalidated', ?, 1, ?)`,
        owner, ...scopeArgs(scope), threadId, now());
      return true;
    }, options);
    if (changed) {
      fault("afterBindingCommit", { owner, threadId, bindingGen: 1 });
      replayProjections(options);
    }
    return changed;
  }

  function unbind(scope, owner, threadId, bindingGen, options) {
    const changed = write(tx => {
      requireActiveStore(tx, scope);
      return invalidateBinding(tx, scope, owner, bindingGen, threadId);
    }, options);
    if (changed) replayProjections(options);
    return changed;
  }

  function verifyOwner(scope, threadId, ownerConversationId, { explicitlyConfirmed = false, evidence, requiresV2 = false, ...options } = {}) {
    checkThreadId(threadId);
    if (!explicitlyConfirmed && !(sameScope(evidence, scope) && evidence.threadId === threadId &&
        evidence.ownerConversationId === ownerConversationId)) return null;
    if (ownerConversationId !== null && !requiredText(ownerConversationId)) throw new Error("Invalid conversation owner");
    const record = write(tx => {
      requireActiveStore(tx, scope);
      const existing = getOwner(tx, scope, threadId);
      for (const bound of tx.all(`SELECT owner,bindingGen FROM bindings_v2 WHERE ${threadWhere} AND status = 'active'`, ...threadArgs(scope, threadId))) {
        if (bound.owner !== ownerConversationId) invalidateBinding(tx, scope, bound.owner, bound.bindingGen, threadId);
      }
      if (existing?.ownerConversationId === ownerConversationId && existing.requiresV2 === Number(requiresV2)) return existing;
      tx.run(`INSERT INTO thread_owners_v2 VALUES (?,?,?,?,1,?,?)
        ON CONFLICT(storeKey, storeInstanceId, threadId) DO UPDATE SET ownerConversationId = excluded.ownerConversationId,
        ownerStableGen = ownerStableGen + 1, verifiedAt = excluded.verifiedAt, requiresV2 = excluded.requiresV2`,
      ...threadArgs(scope, threadId), ownerConversationId, now(), Number(requiresV2));
      return getOwner(tx, scope, threadId);
    }, options);
    replayProjections(options);
    return record;
  }

  function saveLineage(scope, records, { backfillComplete, insertOnly = false, ...options } = {}) {
    return write(tx => {
      requireActiveStore(tx, scope);
      const ts = now();
      for (const { threadId, rootThreadId, parentThreadId = null, origin, revoked = false } of records) {
        checkThreadId(threadId);
        checkThreadId(rootThreadId);
        if (parentThreadId !== null) checkThreadId(parentThreadId);
        if (!["codex", "local_only"].includes(origin) || ((threadId === rootThreadId) !== (parentThreadId === null))) {
          throw new Error("Invalid verified lineage record");
        }
        const onConflict = insertOnly ? "DO NOTHING" : `DO UPDATE SET rootThreadId = excluded.rootThreadId,
          parentThreadId = excluded.parentThreadId, origin = excluded.origin, revokedAt = excluded.revokedAt, verifiedAt = excluded.verifiedAt`;
        tx.run(`INSERT INTO verified_lineage VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(storeKey, storeInstanceId, threadId) ${onConflict}`,
        ...threadArgs(scope, threadId), rootThreadId, parentThreadId, origin, revoked ? ts : null, ts);
      }
      if (backfillComplete !== undefined) tx.run(`INSERT INTO backfill_state VALUES (?,?,?,?)
        ON CONFLICT(storeKey, storeInstanceId) DO UPDATE SET backfillComplete = excluded.backfillComplete, updatedAt = excluded.updatedAt
        WHERE backfillComplete != excluded.backfillComplete`, ...scopeArgs(scope), Number(Boolean(backfillComplete)), ts);
    }, options);
  }

  function changeLease(scope, threadId, { holderId, ownerConversationId, expiresAt = null }, options) {
    checkThreadId(threadId);
    if (!requiredText(holderId) || !requiredText(ownerConversationId) || (expiresAt !== null && !Number.isSafeInteger(expiresAt))) {
      throw problem(400, "INVALID_LEASE", "Invalid lease");
    }
    return write(tx => {
      requireActiveStore(tx, scope);
      if (getOwner(tx, scope, threadId)?.ownerConversationId !== ownerConversationId) throw problem(403, "LEASE_OWNER", "Lease owner is unverified");
      const args = [...threadArgs(scope, threadId), holderId, ownerConversationId];
      if (expiresAt === null) return tx.run(`DELETE FROM active_leases WHERE ${threadWhere} AND holderId = ? AND ownerConversationId = ?`, ...args) > 0;
      return tx.run(`INSERT INTO active_leases VALUES (?,?,?,?,?,?)
        ON CONFLICT(storeKey, storeInstanceId, threadId, holderId) DO UPDATE SET expiresAt = excluded.expiresAt
        WHERE ownerConversationId = excluded.ownerConversationId AND expiresAt != excluded.expiresAt`, ...args, expiresAt) > 0;
    }, options);
  }

  function prepareOperation(input, options) {
    const { opId, actorKey, requestHash, action, threadId, appServerConnId,
      expectedOwner = null, expectedBindingGen = null, expectedRuntimeGen = null, before = null } = input;
    checkThreadId(threadId);
    if (![opId, actorKey, requestHash, appServerConnId].every(requiredText) || !actions.has(action)) throw problem(400, "INVALID_OP", "Invalid operation intent");
    if ((expectedOwner === null) !== (expectedBindingGen === null) ||
        (expectedOwner !== null && (!requiredText(expectedOwner) || !Number.isSafeInteger(expectedBindingGen) || expectedBindingGen < 1)) ||
        (expectedRuntimeGen !== null && (!Number.isSafeInteger(expectedRuntimeGen) || expectedRuntimeGen < 0))) {
      throw problem(400, "INVALID_OP_GUARD", "Invalid operation generation guard");
    }
    const targetName = action === "rename" ? validateAndNormalizeSessionName(input.targetName) : null;
    const descendants = [...new Set(input.descendants ?? [])].filter(id => id !== threadId);
    descendants.forEach(checkThreadId);
    replayProjections(options);
    return write(tx => {
      const existing = getOperation(tx, opId);
      if (existing) {
        if (existing.actorKey !== actorKey || existing.requestHash !== requestHash || !sameScope(existing, input) ||
            existing.action !== action || existing.threadId !== threadId || existing.targetName !== targetName) {
          throw problem(409, "OP_ID_CONFLICT", "Operation ID is already in use");
        }
        return { created: false, operation: existing };
      }
      requireActiveStore(tx, input);
      for (const id of [threadId, ...descendants]) {
        if (tx.get(`SELECT opId FROM pending_ops WHERE ${threadWhere} AND ${unsettled}`, ...threadArgs(input, id))) {
          throw problem(409, "OP_STILL_BLOCKING", "A conflicting operation is unsettled");
        }
      }
      // The descendants of a pending subtree operation also reserve their thread IDs.
      const targetIds = new Set([threadId, ...descendants]);
      for (const other of tx.all(`SELECT observedStateJson FROM pending_ops WHERE ${scopeWhere} AND ${unsettled}`, ...scopeArgs(input))) {
        if (JSON.parse(other.observedStateJson)?.descendants?.some(id => targetIds.has(id))) throw problem(409, "OP_STILL_BLOCKING", "A conflicting subtree operation is unsettled");
      }
      const ts = now();
      tx.run(`INSERT INTO pending_ops (opId, actorKey, action, threadId, targetName, requestHash, storeKey, storeInstanceId,
        appServerConnId, expectedOwner, expectedBindingGen, expectedRuntimeGen, phase, observedStateJson, createdAtMs, updatedAtMs)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'prepared',?,?,?)`, opId, actorKey, action,
        threadId, targetName, requestHash, ...scopeArgs(input), appServerConnId, expectedOwner, expectedBindingGen,
        expectedRuntimeGen, JSON.stringify({ before, descendants }), ts, ts);
      return { created: true, operation: getOperation(tx, opId) };
    }, options);
  }

  function markDispatched(opId, appServerConnId, options) {
    return write(tx => {
      const op = getOperation(tx, opId);
      if (op?.phase !== "prepared" || op.appServerConnId !== appServerConnId) return false;
      requireActiveStore(tx, op);
      return tx.run("UPDATE pending_ops SET phase = 'dispatched', updatedAtMs = ? WHERE opId = ?", now(), opId) > 0;
    }, options);
  }

  function markUnknown(opId, appServerConnId, options) {
    return write(tx => tx.run(`UPDATE pending_ops SET phase = 'unknown', updatedAtMs = ?
      WHERE opId = ? AND appServerConnId = ? AND phase = 'dispatched'`, now(), opId, appServerConnId) > 0, options);
  }

  function recordOperationReply(opId, appServerConnId, reply, options) {
    return write(tx => {
      const op = getOperation(tx, opId);
      if (!op || op.appServerConnId !== appServerConnId || !["dispatched", "unknown"].includes(op.phase)) return false;
      const rpcReply = { kind: reply.kind, code: reply.code, error: reply.error };
      if (op.observedState?.rpcReply) return false;
      return tx.run("UPDATE pending_ops SET observedStateJson = ?, updatedAtMs = ? WHERE opId = ?",
        JSON.stringify({ ...op.observedState, rpcReply }), now(), opId) > 0;
    }, options);
  }

  function blockingOperation(scope, threadId, options) {
    return transaction(tx => {
      requireActiveStore(tx, scope);
      const rows = tx.all(`SELECT opId, threadId, observedStateJson FROM pending_ops WHERE ${scopeWhere} AND ${unsettled}`, ...scopeArgs(scope));
      return rows.find(row => row.threadId === threadId || JSON.parse(row.observedStateJson)?.descendants?.includes(threadId))?.opId;
    }, options);
  }

  function failUndispatched(opId, appServerConnId, code, options) {
    return write(tx => {
      const op = getOperation(tx, opId);
      if (!op || terminal(op) || op.appServerConnId !== appServerConnId || !["prepared", "dispatched"].includes(op.phase)) return null;
      return setResult(tx, op, "settled", { outcome: "not_dispatched", code }, {});
    }, options);
  }

  function setResult(tx, op, phase, result, observedState) {
    const outcome = { opId: op.opId, descendants: op.observedState?.descendants ?? [], ...result, observedState };
    tx.run("UPDATE pending_ops SET phase = ?, resultJson = ?, observedStateJson = ?, updatedAtMs = ? WHERE opId = ?",
      phase, JSON.stringify(outcome), JSON.stringify({ ...op.observedState, ...observedState }), now(), op.opId);
    return outcome;
  }

  function writeRename(tx, op, name, source) {
    tx.run("INSERT INTO local_renames VALUES (?,?,?,?,?,?,1,?)", op.opId, ...threadArgs(op, op.threadId), name, source, now());
    fault("beforeRenameCommit", op);
  }

  function projectSettlement(result, options) {
    fault("afterSettlementCommit", result);
    replayProjections(options);
    return result;
  }

  function settleLocalOnly(opId, readback, options) {
    const result = write(tx => {
      const op = getOperation(tx, opId);
      if (op && terminal(op)) return op.result;
      if (op?.phase !== "prepared" || op.action === "fork_source") throw problem(409, "OP_PHASE", "Operation is not prepared for local settlement");
      const lineage = getLineage(tx, op, op.threadId);
      if (lineage?.origin !== "local_only" || lineage.revokedAt !== null || lineage.rootThreadId !== op.threadId ||
          !fresh(readback, op, op.threadId) || readback.rowStatus !== "absent_confirmed") {
        throw problem(409, "LOCAL_ORIGIN_UNPROVEN", "Independent local origin and fresh Store absence are both required");
      }
      requireActiveStore(tx, readback);
      const observedState = { archived: op.action === "archive", rowStatus: readback.rowStatus };
      if (op.action === "rename") {
        if (getArchive(tx, op, op.threadId)) throw problem(409, "THREAD_ARCHIVED", "Archived threads cannot be renamed");
        writeRename(tx, op, op.targetName, "local_only");
        observedState.name = op.targetName;
        observedState.archived = false;
      } else if (op.action === "archive") {
        tx.run(`INSERT INTO local_archives VALUES (?,?,?,?,?) ON CONFLICT(storeKey,storeInstanceId,threadId) DO UPDATE
          SET archivedAt = excluded.archivedAt, opId = excluded.opId`, ...threadArgs(op, op.threadId), now(), opId);
        invalidateBinding(tx, op, op.expectedOwner, op.expectedBindingGen, op.threadId);
      } else {
        tx.run(`DELETE FROM local_archives WHERE ${threadWhere}`, ...threadArgs(op, op.threadId));
      }
      return setResult(tx, op, "settled", { outcome: "local_only" }, observedState);
    }, options);
    return projectSettlement(result, options);
  }

  function observeLocalArchive(scope, threadId, expectedOpId, readback, options) {
    if (!fresh(readback, scope, threadId) || readback.rowStatus !== "present") return false;
    return write(tx => {
      requireActiveStore(tx, scope);
      return tx.run(`DELETE FROM local_archives WHERE ${threadWhere} AND opId = ?`, ...threadArgs(scope, threadId), expectedOpId) > 0;
    }, options);
  }

  function archiveOpIds(scope, candidates, options) {
    if (!candidates.length) return new Map();
    return transaction(tx => {
      const opIds = new Map();
      for (let i = 0; i < candidates.length; i += 100) {
        const ids = candidates.slice(i, i + 100);
        for (const { threadId, opId } of tx.all(`SELECT threadId, opId FROM local_archives WHERE ${scopeWhere}
          AND threadId IN (${ids.map(() => "?").join(",")})`, ...scopeArgs(scope), ...ids)) opIds.set(threadId, opId);
      }
      return opIds;
    }, options);
  }

  function observeLocalArchives(scope, opIds, reads, options) {
    const present = [...opIds].filter(([id]) => fresh(reads.get(id), scope, id) && reads.get(id).rowStatus === "present");
    if (!present.length) return;
    write(tx => {
      requireActiveStore(tx, scope);
      for (const [id, opId] of present) tx.run(`DELETE FROM local_archives WHERE ${threadWhere} AND opId = ?`, ...threadArgs(scope, id), opId);
    }, options);
  }

  function finalizeConfirmed(tx, op) {
    const { observedState } = op.result;
    if (op.action === "archive" && observedState.archived === true) {
      invalidateBinding(tx, op, op.expectedOwner, op.expectedBindingGen, op.threadId);
    }
    if (op.action === "rename" && requiredText(observedState.name) && op.result.outcome === "synced") {
      writeRename(tx, op, observedState.name, "codex");
    }
    return setResult(tx, op, "settled", op.result, observedState);
  }

  function finishConfirmed(opId, { unloadRuntimeIfMatch } = {}, options) {
    const op = transaction(tx => getOperation(tx, opId), options);
    if (op && terminal(op)) return projectSettlement(op.result, options);
    if (!op || !["upstream_confirmed", "local_pending"].includes(op.phase)) return null;
    const { observedState } = op.result;
    const unloads = [];
    if (observedState.runtimeUnloaded && op.expectedRuntimeGen !== null) unloads.push({ threadId: op.threadId, expectedRuntimeGen: op.expectedRuntimeGen, archived: observedState.archived });
    for (const [threadId, state] of Object.entries(observedState.descendantsState ?? {})) {
      const prior = op.observedState?.before?.[threadId];
      if (op.action === "archive" && state.loaded === false && (prior?.loaded === true || state.archived === true) && Number.isSafeInteger(prior?.runtimeGen)) {
        unloads.push({ threadId, expectedRuntimeGen: prior.runtimeGen, archived: state.archived });
      }
    }
    if (unloads.length && !unloadRuntimeIfMatch && transaction(tx => getConnection(tx, op.appServerConnId), options)?.state !== "exited") {
      return { ...op.result, stillBlocking: true };
    }
    for (const guard of unloads) unloadRuntimeIfMatch?.({ ...guard, storeKey: op.storeKey, storeInstanceId: op.storeInstanceId, appServerConnId: op.appServerConnId });
    const result = write(tx => {
      const latest = getOperation(tx, opId);
      if (terminal(latest)) return latest.result;
      if (!["upstream_confirmed", "local_pending"].includes(latest.phase)) return null;
      return finalizeConfirmed(tx, latest);
    }, options);
    return result && projectSettlement(result, options);
  }

  function settleLateResponse(opId, appServerConnId, response, probes = {}, options) {
    const op = transaction(tx => getOperation(tx, opId), options);
    if (!op || op.appServerConnId !== appServerConnId) return null;
    if (terminal(op) || ["upstream_confirmed", "local_pending"].includes(op.phase)) return finishConfirmed(opId, probes, options);
    if (!["dispatched", "unknown"].includes(op.phase) || !["success", "error"].includes(response?.kind)) return null;
    if (transaction(tx => getConnection(tx, appServerConnId), options)?.state !== "alive") return null;
    const descendants = op.observedState.descendants;
    const ids = [op.threadId, ...descendants];
    const failure = { outcome: "failed", code: response.code, error: response.error };
    let result, observedState = {};
    if (op.action === "fork_source") {
      result = response.kind === "success" ? { outcome: "synced" } : failure;
    } else if (response.kind === "error" && [-32601, -32602].includes(response.code)) {
      // Method/parameter validation happens before dispatch to a Codex writer.
      result = failure;
    } else {
      let reads, loaded;
      try { reads = probes.readStore?.(ids); } catch {}
      if (op.action === "archive") {
        try { loaded = probes.readLoaded?.(ids); } catch {}
      }
      const baseline = op.observedState.before;
      const byId = new Map(ids.map(id => {
        const readback = reads?.get(id);
        const verified = fresh(readback, op, id);
        return [id, { rowStatus: verified ? readback.rowStatus : "unavailable",
          archived: verified ? readback.row?.archived : undefined,
          name: verified ? readback.row?.displayName : undefined,
          loaded: loaded instanceof Set ? loaded.has(id) : undefined }];
      }));
      const root = byId.get(op.threadId);
      const archivedAction = op.action !== "rename";
      const wantsArchived = op.action === "archive";
      const reached = state => archivedAction ? state.archived === wantsArchived :
        state.rowStatus === "present" && requiredText(state.name) && (response.kind === "success" || state.name === op.targetName);
      const unverifiedDescendants = descendants.filter(id => !reached(byId.get(id)) || (wantsArchived && byId.get(id).loaded !== false));
      const runtimeUnloaded = wantsArchived && root.loaded === false && (baseline?.[op.threadId]?.loaded === true || root.archived === true);
      observedState = { ...root, runtimeUnloaded, unverifiedDescendants, descendantsState: Object.fromEntries(descendants.map(id => [id, byId.get(id)])) };
      const durableUnchanged = (id, state) => {
        const prior = baseline?.[id];
        if (!prior || state.rowStatus === "unavailable" || prior.rowStatus !== state.rowStatus) return false;
        if (state.rowStatus === "absent_confirmed") return true;
        return archivedAction ? typeof state.archived === "boolean" && state.archived === prior.archived :
          typeof state.name === "string" && state.name === prior.name;
      };
      const unchanged = ids.every(id => {
        const state = byId.get(id);
        return durableUnchanged(id, state) && (!wantsArchived || (typeof state.loaded === "boolean" && state.loaded === baseline?.[id]?.loaded));
      });
      const durableChanged = (id, state) => {
        const prior = baseline?.[id];
        if (state.rowStatus === "unavailable" || (prior?.rowStatus !== "present" && prior?.rowStatus !== "absent_confirmed")) return false;
        if (state.rowStatus !== prior.rowStatus) return true;
        return archivedAction ? typeof state.archived === "boolean" && typeof prior.archived === "boolean" && state.archived !== prior.archived :
          typeof state.name === "string" && typeof prior.name === "string" && state.name !== prior.name;
      };
      const changed = ids.some(id => {
        const state = byId.get(id);
        const beforeLoaded = baseline?.[id]?.loaded;
        return durableChanged(id, state) || (wantsArchived && typeof state.loaded === "boolean" &&
          typeof beforeLoaded === "boolean" && state.loaded !== beforeLoaded);
      });
      if (response.kind === "success" && reached(root) && (!wantsArchived || root.loaded === false) && !unverifiedDescendants.length) {
        result = { outcome: "synced" };
      } else if (response.kind === "error" && unchanged) {
        result = failure;
      } else if ((changed || (response.kind === "success" && archivedAction && ids.some(id => reached(byId.get(id))))) &&
          (!wantsArchived || (typeof root.archived === "boolean" && typeof root.loaded === "boolean"))) {
        result = { ...failure, outcome: "partial" };
      }
    }
    const decided = write(tx => {
      const latest = getOperation(tx, opId);
      if (!["dispatched", "unknown"].includes(latest.phase) || getConnection(tx, appServerConnId)?.state !== "alive") return latest.result;
      if (!result) {
        tx.run("UPDATE pending_ops SET phase = 'unknown', observedStateJson = ?, updatedAtMs = ? WHERE opId = ?",
          JSON.stringify({ ...latest.observedState, lastObservation: observedState }), now(), opId);
        return null;
      }
      return setResult(tx, latest, result.outcome === "failed" || latest.action === "fork_source" ? "settled" : "upstream_confirmed", result, observedState);
    }, options);
    if (!decided) return { opId, outcome: "unknown", code: response.code, error: response.error, descendants, stillBlocking: true, observedState };
    return finishConfirmed(opId, probes, options);
  }

  function storePathState(store) {
    let stateDb, codexHome;
    try { [stateDb, codexHome] = JSON.parse(store.storeKey); } catch { return "unavailable"; }
    try {
      const stat = fs.statSync(stateDb, { bigint: true });
      if (!stat.isFile() || !validEvidence(stat)) return "unavailable";
      if (!sameEvidence(store, stat)) return "replaced";
    } catch (error) { return error.code === "ENOENT" ? "absent" : "unavailable"; }
    try {
      const canonical = file => {
        const resolved = fs.realpathSync.native(file);
        return process.platform === "win32" ? resolved.toLowerCase() : resolved;
      };
      return canonical(stateDb) === stateDb && canonical(codexHome) === codexHome ? "same" : "unavailable";
    } catch { return "unavailable"; }
  }

  function oldStoreUnreadable(store) {
    if (store?.status !== "reconcile_required" && store?.status !== "retired") return false;
    return ["absent", "replaced"].includes(storePathState(store));
  }

  function settleUnproven(tx, op, observedState) {
    if (observedState.oldStoreUnreadable || (op.action === "archive" && observedState.archived !== false)) {
      invalidateBinding(tx, op, op.expectedOwner, op.expectedBindingGen, op.threadId);
    }
    return setResult(tx, op, "settled_unproven", { outcome: "settled_unproven", code: "ORIGINAL_RESULT_UNPROVEN" }, observedState);
  }

  function reconcileOperation(opId, { actorKey, cli = false, readThread, unloadRuntimeIfMatch }, options) {
    const op = transaction(tx => getOperation(tx, opId), options);
    if (!op) throw problem(404, "OP_NOT_FOUND", "Operation not found");
    if (!cli && actorKey !== op.actorKey) throw problem(403, "OP_ACTOR", "Operation belongs to another actor");
    if (terminal(op)) return projectSettlement(op.result, options);
    if (["upstream_confirmed", "local_pending"].includes(op.phase)) {
      if (!unloadRuntimeIfMatch) confirmConnectionExited(op.appServerConnId, options);
      return finishConfirmed(opId, { unloadRuntimeIfMatch }, options);
    }
    const blocked = { opId, outcome: "unknown", stillBlocking: true, observedState: op.result?.observedState ?? op.observedState?.lastObservation ?? null };
    if (!confirmConnectionExited(op.appServerConnId, options)) return blocked;
    const store = transaction(tx => getStore(tx, op), options);
    const lost = oldStoreUnreadable(store);
    let observation;
    if (!lost) {
      let readback;
      try { readback = readThread?.(op.threadId); } catch {}
      if (!fresh(readback, op, op.threadId)) return blocked;
      observation = { rowStatus: readback.rowStatus, archived: readback.row?.archived, name: readback.row?.displayName };
    }
    const result = write(tx => {
      const latest = getOperation(tx, opId);
      if (terminal(latest)) return latest.result;
      if (["upstream_confirmed", "local_pending"].includes(latest.phase)) return finalizeConfirmed(tx, latest);
      const current = getStore(tx, latest);
      if (lost && oldStoreUnreadable(current)) return settleUnproven(tx, latest, { oldStoreUnreadable: true, retiredStoreInstanceId: op.storeInstanceId });
      if (observation && current?.status === "active") return settleUnproven(tx, latest, observation);
      return blocked;
    }, options);
    return result.stillBlocking ? result : projectSettlement(result, options);
  }

  function recoverReplacedStore(scope, options) {
    const connections = transaction(tx => {
      if (!oldStoreUnreadable(getStore(tx, scope))) return null;
      return tx.all(`SELECT appServerConnId FROM upstream_connections WHERE ${scopeWhere} AND state = 'alive'`, ...scopeArgs(scope));
    }, options);
    if (!connections) return false;
    for (const { appServerConnId } of connections) confirmConnectionExited(appServerConnId, options);
    const retired = write(tx => {
      const store = getStore(tx, scope);
      if (!oldStoreUnreadable(store)) return false;
      for (const row of tx.all(`SELECT p.* FROM pending_ops p JOIN upstream_connections c USING(appServerConnId)
        WHERE p.storeKey = ? AND p.storeInstanceId = ? AND ${unsettled} AND c.state = 'exited'`, ...scopeArgs(scope))) {
        const op = decodeOp(row);
        if (["upstream_confirmed", "local_pending"].includes(op.phase)) finalizeConfirmed(tx, op);
        else settleUnproven(tx, op, { oldStoreUnreadable: true, retiredStoreInstanceId: scope.storeInstanceId });
      }
      if (store.status === "retired") return true;
      if (tx.get(`SELECT 1 FROM upstream_connections WHERE ${scopeWhere} AND state != 'exited'`, ...scopeArgs(scope)) ||
          tx.get(`SELECT 1 FROM pending_ops WHERE ${scopeWhere} AND ${unsettled}`, ...scopeArgs(scope))) return false;
      for (const row of tx.all(`SELECT * FROM bindings_v2 WHERE ${scopeWhere} AND status = 'active'`, ...scopeArgs(scope))) {
        invalidateBinding(tx, scope, row.owner, row.bindingGen, row.threadId);
      }
      tx.run(`UPDATE store_instances SET status = 'retired', retiredAt = ? WHERE ${scopeWhere}`, now(), ...scopeArgs(scope));
      return true;
    }, options);
    replayProjections(options);
    return retired;
  }

  function readSnapshot(scope, options) {
    return transaction(tx => {
      const localMgmtVersion = tx.get("SELECT localMgmtVersion FROM meta_seq").localMgmtVersion;
      if (!storeUsable(tx, scope)) return { localMgmtVersion, storeVerified: false };
      const all = (table, condition = "", ...args) => tx.all(`SELECT * FROM ${table} WHERE ${scopeWhere} ${condition}`, ...scopeArgs(scope), ...args);
      return { localMgmtVersion, storeVerified: true, storeKey: scope.storeKey, storeInstanceId: scope.storeInstanceId,
        bindings: all("bindings_v2"), owners: all("thread_owners_v2"), archives: all("local_archives"),
        renames: tx.all(`SELECT n.* FROM local_renames n WHERE n.rowid IN
          (SELECT MAX(rowid) FROM local_renames WHERE ${scopeWhere} GROUP BY threadId)`, ...scopeArgs(scope)),
        lineage: all("verified_lineage"), backfillComplete: Boolean(all("backfill_state")[0]?.backfillComplete),
        leases: all("active_leases", "AND expiresAt > ?", now()), pendingOps: all("pending_ops", `AND ${unsettled}`).map(decodeOp) };
    }, options);
  }

  function checkDowngradeSafety({ targetStore, ...options } = {}) {
    const connections = transaction(tx => tx.all("SELECT appServerConnId FROM upstream_connections WHERE state != 'exited'"), options);
    for (const conn of connections) confirmConnectionExited(conn.appServerConnId, options);
    return transaction(tx => {
      const blockers = [];
      const dirtyBindings = tx.all("SELECT owner FROM bindings_v2 WHERE projectionDirty = 1").map(row => row.owner);
      const dirtyRenames = tx.all("SELECT opId FROM local_renames WHERE projectionDirty = 1").map(row => row.opId);
      if (dirtyBindings.length || dirtyRenames.length) blockers.push({ code: "DIRTY_PROJECTIONS", bindings: dirtyBindings, renames: dirtyRenames });
      const pendingOps = tx.all(`SELECT opId FROM pending_ops WHERE ${unsettled}`).map(row => row.opId);
      const upstreamConnections = tx.all("SELECT appServerConnId FROM upstream_connections WHERE state != 'exited'").map(row => row.appServerConnId);
      const upstreamLaunches = tx.all("SELECT appServerConnId FROM upstream_launches").map(row => row.appServerConnId);
      if (pendingOps.length || upstreamConnections.length || upstreamLaunches.length) {
        blockers.push({ code: "UNSETTLED_UPSTREAM", pendingOps, upstreamConnections, upstreamLaunches });
      }
      const archives = tx.all("SELECT a.storeInstanceId, a.threadId FROM local_archives a JOIN store_instances s USING(storeInstanceId) WHERE s.status != 'retired'");
      if (archives.length) blockers.push({ code: "LOCAL_ONLY_ARCHIVES", archives });
      const incompatible = [];
      const owners = tx.all("SELECT o.* FROM thread_owners_v2 o JOIN store_instances s USING(storeInstanceId) WHERE s.status != 'retired'");
      const legacyMatches = (file, matches) => {
        try { return matches(readJson(file)); } catch { return false; }
      };
      const seen = new Set();
      for (const row of owners) {
        if (row.requiresV2 || seen.has(row.threadId) || !legacyMatches(threadOwnerFile(stateDir, row.threadId),
          saved => saved?.ownerConversationId === row.ownerConversationId)) incompatible.push({ threadId: row.threadId });
        seen.add(row.threadId);
      }
      const bindings = tx.all("SELECT * FROM bindings_v2");
      for (const row of bindings) {
        if (row.status === "active" ? getStore(tx, row)?.status !== "active" || !legacyMatches(legacyBindingFile(stateDir, row.owner), saved => saved === row.threadId) :
          !legacyMatches(legacyBindingFile(stateDir, row.owner), saved => saved === undefined)) incompatible.push({ owner: row.owner });
        if (row.status === "active" && !legacyMatches(threadOwnerFile(stateDir, row.threadId), saved =>
          saved === undefined || saved.ownerConversationId === getOwner(tx, row, row.threadId)?.ownerConversationId)) incompatible.push({ owner: row.owner, threadId: row.threadId });
      }
      for (const row of tx.all("SELECT storeInstanceId, threadId, holderId FROM active_leases JOIN store_instances USING(storeInstanceId, storeKey) WHERE status != 'retired' AND expiresAt > ?", now())) incompatible.push(row);
      for (const { storeInstanceId } of tx.all("SELECT storeInstanceId FROM store_instances WHERE status = 'reconcile_required'")) incompatible.push({ storeInstanceId });
      const activeStores = tx.all("SELECT * FROM store_instances WHERE status = 'active'");
      for (const store of activeStores) {
        if (storePathState(store) !== "same") incompatible.push({ storeInstanceId: store.storeInstanceId, reason: "STORE_IDENTITY_UNVERIFIED" });
      }
      if (activeStores.length > 1 && (owners.length || bindings.some(row => row.status === "active"))) {
        incompatible.push({ storeInstanceIds: activeStores.map(store => store.storeInstanceId), reason: "AMBIGUOUS_LEGACY_STORE" });
      }
      const projected = [...owners, ...bindings.filter(row => row.status === "active")];
      if (projected.length) {
        const target = verifyDowngradeTarget(targetStore);
        if (!target) incompatible.push({ reason: "LEGACY_TARGET_UNVERIFIED" });
        else if (projected.some(row => !sameScope(row, target))) incompatible.push({ reason: "LEGACY_TARGET_MISMATCH", storeInstanceId: target.storeInstanceId });
      }
      // Downgrading would make every record the legacy loader actually accepts authoritative.
      // Require a current partition for each accepted owner, including owners with no v2 row at all.
      const ownersDir = path.join(stateDir, "thread-owners");
      try {
        if (checkEntry(ownersDir, true)) {
          for (const threadId of loadThreadOwners(stateDir).keys()) if (!seen.has(threadId)) incompatible.push({ threadId });
        }
      } catch { incompatible.push({ projection: "thread-owners" }); }
      const bindingsDir = path.join(stateDir, "bindings");
      const knownBindings = new Set(bindings.map(row => path.basename(legacyBindingFile(stateDir, row.owner))));
      try {
        if (checkEntry(bindingsDir, true)) {
          for (const entry of fs.readdirSync(bindingsDir, { withFileTypes: true })) {
            if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name) || knownBindings.has(entry.name)) continue;
            if (legacyMatches(path.join(bindingsDir, entry.name), value => typeof value === "string")) incompatible.push({ bindingFile: entry.name });
          }
        }
      } catch { incompatible.push({ projection: "bindings" }); }
      if (incompatible.length) blockers.push({ code: "V2_ONLY_PROTECTIONS", records: incompatible });
      return { safe: blockers.length === 0, blockers };
    }, options);
  }

  return {
    file, reserveConnectionLaunch, cancelConnectionLaunch, registerConnection, markConnectionExited,
    unverifyStoreConnection, confirmConnectionExited, bindStoreConnection, requireReconciliation,
    recoverReplacedStore, bind, withLegacyBinding, clearBoundIfMatch, invalidateLegacyArchivedBinding, unbind, replayProjections, verifyOwner, saveLineage, changeLease,
    prepareOperation, markDispatched, markUnknown, recordOperationReply, blockingOperation, failUndispatched, settleLateResponse, finishConfirmed, settleLocalOnly,
    observeLocalArchive, archiveOpIds, observeLocalArchives, reconcileOperation, readSnapshot, checkDowngradeSafety,
    getStore: scope => transaction(tx => getStore(tx, scope)),
    getCurrentStore: storeKey => transaction(tx => currentStore(tx, storeKey)),
    hasKnownStores: () => transaction(tx => Boolean(tx.get("SELECT 1 FROM store_instances LIMIT 1"))),
    foreignLineageIds: (scope, options) => transaction(tx => new Set(tx.all("SELECT DISTINCT threadId FROM verified_lineage WHERE storeInstanceId != ?", scope.storeInstanceId).map(row => row.threadId)), options),
    getConnection: id => transaction(tx => getConnection(tx, id)),
    connectionVerified: (scope, options) => locallyVerifiedConnections.has(scope.appServerConnId) &&
      transaction(tx => getStore(tx, scope)?.status === "active" && connectionVerified(tx, scope), options),
    getBinding: owner => transaction(tx => getBinding(tx, owner)),
    getOwner: (scope, threadId, options) => transaction(tx => storeUsable(tx, scope) ? getOwner(tx, scope, threadId) : undefined, options),
    getArchive: (scope, threadId, options) => transaction(tx => storeUsable(tx, scope) ? getArchive(tx, scope, threadId) : undefined, options),
    getOperation: (id, options) => transaction(tx => getOperation(tx, id), options),
  };
}

const panelVersionKeys = ["daemonInstanceId", "catalogRevision", "storeInstanceId", "codexMetaVersion", "localMgmtVersion"];

export async function readConsistentPanel(readSnapshot, assemble, readVersion, { attempts = 2 } = {}) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const snapshot = await readSnapshot();
      const version = Object.fromEntries(panelVersionKeys.map(key => [key, snapshot.version?.[key]]));
      const panel = await assemble(snapshot);
      const current = await readVersion(snapshot);
      if (panelVersionKeys.every(key => version[key] !== undefined && version[key] === current?.[key])) return panel;
    } catch (error) {
      if (error.code !== "PANEL_RETRYABLE") throw error;
    }
  }
  throw problem(409, "PANEL_RETRYABLE", "Panel changed during the read; retry the request");
}
