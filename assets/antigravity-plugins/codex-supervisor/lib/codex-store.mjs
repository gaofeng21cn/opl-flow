import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { processHoldsStore } from "./process-generation.mjs";

let sqlite;
try { sqlite = await import("node:sqlite"); } catch {}

const stateName = "state_5.sqlite";
const downgradeTargets = new WeakMap();

export function verifyDowngradeTarget(target) {
  try { return downgradeTargets.get(target)?.() ?? null; } catch { return null; }
}

const normalizedPath = file => process.platform === "win32" ? path.resolve(file).toLowerCase() : path.resolve(file);
const canonical = file => {
  const real = fs.realpathSync.native(file);
  return process.platform === "win32" ? real.toLowerCase() : real;
};

// Only the top-level sqlite_home scalar is needed before Codex can answer config/read.
// Codex still parses the entire layered configuration. Unsupported values fail verification.
function configuredSqliteHome(configFile) {
  let text;
  try { text = fs.readFileSync(configFile, "utf8"); }
  catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
  let multiline = null;
  let depth = 0;
  let value;
  for (const line of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    if (!multiline && depth === 0) {
      if (/^\s*\[/.test(line)) break;
      const entry = line.match(/^\s*(?:sqlite_home|"sqlite_home"|'sqlite_home')(?=\s|=|\.)/);
      if (entry) {
        const literal = line.slice(entry[0].length).match(/^\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/u)?.[1];
        if (!literal || value !== undefined) throw new Error("Unsupported sqlite_home in Codex startup config");
        value = literal[0] === "'" ? literal.slice(1, -1) : JSON.parse(literal);
        if (!value.trim() || /[\x00-\x1f]/.test(value)) throw new Error("Invalid sqlite_home in Codex startup config");
      }
    }
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (multiline) {
        if (ch === "\\" && multiline === '"""') i++;
        else if (line.startsWith(multiline, i)) { i += 2; multiline = null; }
        continue;
      }
      if (ch === "#") break;
      if (ch === "'" || ch === '"') {
        if (line.slice(i, i + 3) === ch.repeat(3)) { multiline = ch.repeat(3); i += 2; continue; }
        while (++i < line.length && line[i] !== ch) { if (line[i] === "\\" && ch === '"') i++; }
      } else if (ch === "[" || ch === "{") depth++;
      else if (ch === "]" || ch === "}") depth--;
    }
  }
  return value;
}

function fileEvidence(stateDb) {
  const stat = fs.statSync(stateDb, { bigint: true });
  if (!stat.isFile() || stat.dev === 0n || stat.ino === 0n) throw new Error("Store file identity is unavailable");
  return stat;
}

const sameFile = (a, b) => String(a.dev) === String(b.dev) && String(a.ino) === String(b.ino);

function configFileStamp(file) {
  const before = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  if (!before) return null;
  if (!before.isFile()) throw new Error("Invalid Codex configuration file");
  const digest = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  const after = fs.statSync(file, { bigint: true });
  const proof = stat => [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join(":");
  if (proof(before) !== proof(after)) throw new Error("Codex configuration changed during startup capture");
  return `${proof(before)}:${digest}`;
}

function captureStartupConfig(codexHome, cwd, env) {
  const systemDir = process.platform === "win32" ? path.join(env.ProgramData || "C:\\ProgramData", "OpenAI", "Codex") : "/etc/codex";
  const candidates = [path.join(codexHome, "config.toml"), path.join(systemDir, "config.toml"), path.join(systemDir, "requirements.toml")];
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    candidates.push(path.join(dir, ".codex", "config.toml"));
    if (dir === path.dirname(dir)) break;
  }
  return new Map(candidates.map(file => [normalizedPath(file), configFileStamp(file)]));
}

function sameStartupConfig(launch, response) {
  if (!Array.isArray(response?.layers)) return false;
  for (const layer of response.layers) {
    if (layer.disabledReason) continue;
    const { type, file, dotCodexFolder } = layer.name ?? {};
    // Bundled defaults and Bridge-owned session flags are fixed for the child process.
    if (type === "packagedDefaults" || type === "sessionFlags") continue;
    const layerFile = type === "project" && dotCodexFolder ? path.join(dotCodexFolder, "config.toml") : file;
    if (!layerFile || !launch.configFiles.has(normalizedPath(layerFile))) return false;
  }
  for (const [file, captured] of launch.configFiles) if (configFileStamp(file) !== captured) return false;
  return true;
}

function inspect(codexHome, stateDb) {
  if (!fs.statSync(codexHome).isDirectory()) throw new Error("Invalid Codex home");
  const realDb = canonical(stateDb);
  const realHome = canonical(codexHome);
  const stat = fileEvidence(realDb);
  const wal = fs.statSync(`${realDb}-wal`, { bigint: true, throwIfNoEntry: false });
  if (wal && !wal.isFile()) throw new Error("Invalid Codex WAL file");
  return { stateDb: realDb, storeKey: JSON.stringify([realDb, realHome]), dev: stat.dev, ino: stat.ino,
    cacheStamp: JSON.stringify([stat.size, stat.mtimeMs, wal?.size, wal?.mtimeMs].map(value => value?.toString() ?? null)) };
}

export function prepareCodexStoreLaunch({ env = process.env, cwd = process.cwd() } = {}) {
  const appServerConnId = randomUUID();
  const codexHome = path.resolve(cwd, env.CODEX_HOME || path.join(os.homedir(), ".codex"));
  const configFile = path.join(codexHome, "config.toml");
  try {
    const configFiles = captureStartupConfig(codexHome, path.resolve(cwd), env);
    const configured = configuredSqliteHome(configFile);
    const sqliteHome = path.resolve(configured ? path.dirname(configFile) : cwd, configured ?? (env.CODEX_SQLITE_HOME?.trim() || codexHome));
    const stateDb = path.join(sqliteHome, stateName);
    let prior;
    try { prior = inspect(codexHome, stateDb); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    return { appServerConnId, codexHome, sqliteHome, stateDb, prior, configFile, configFiles, configured, cwd: path.resolve(cwd),
      unpinnedSqliteHome: path.resolve(cwd, env.CODEX_SQLITE_HOME?.trim() || codexHome),
      legacyStateDb: env.CODEX_STATE_DB ? path.resolve(cwd, env.CODEX_STATE_DB) : null,
      env: { ...env, CODEX_HOME: codexHome, CODEX_SQLITE_HOME: sqliteHome } };
  } catch (error) {
    return { appServerConnId, env: { ...env }, error };
  }
}

export function codexStartupFingerprint(launch) {
  if (!launch?.configFiles || launch.error) return null;
  const files = [...launch.configFiles].sort(([a], [b]) => a.localeCompare(b));
  return createHash("sha256").update(JSON.stringify([normalizedPath(launch.cwd), launch.stateDb, files])).digest("hex");
}

export function matchesCodexStateOverride(launch, stateDb) {
  try { return !launch.legacyStateDb || canonical(launch.legacyStateDb) === stateDb; } catch { return false; }
}

const metadataColumns = ["id", "archived", "archived_at", "name", "title", "history_mode", "source", "cwd", "model", "agent_nickname", "agent_role"];

function normalizeRow(raw, columns) {
  const column = raw.history_mode === "legacy" ? "title" : raw.history_mode === "paginated" ? "name" : null;
  let archived;
  if (raw.archived === 1 || raw.archived === 0) archived = raw.archived === 1;
  else if (columns.includes("archived_at")) archived = raw.archived_at !== null;
  return { ...raw, archived, displayName: column && columns.includes(column) && typeof raw[column] === "string" ? raw[column] : null };
}

function selectMetadata(db, ids, columns) {
  const selected = metadataColumns.filter(name => columns.includes(name));
  const rows = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    const batch = ids.slice(i, i + 100);
    for (const row of db.prepare(`SELECT ${selected.join(",")} FROM threads WHERE id IN (${batch.map(() => "?").join(",")})`).all(...batch)) {
      rows.set(row.id, normalizeRow(row, columns));
    }
  }
  return rows;
}

// Browse local metadata without establishing a live store connection or writing management state.
export function readOfflineCodexRows(threadIds, launch = prepareCodexStoreLaunch()) {
  let db;
  try {
    const stateDb = launch.legacyStateDb ?? launch.stateDb;
    const evidence = launch.legacyStateDb ? inspect(launch.codexHome, stateDb) : launch.prior;
    if (!sqlite?.DatabaseSync || !evidence || launch.error) return new Map();
    db = new sqlite.DatabaseSync(evidence.stateDb, { readOnly: true, timeout: 0 });
    db.exec("BEGIN");
    const columns = db.prepare("PRAGMA table_info(threads)").all().map(row => row.name.toLowerCase());
    if (!columns.includes("id")) return new Map();
    const rows = selectMetadata(db, [...new Set(threadIds)], columns);
    for (const row of rows.values()) {
      if (row.displayName !== null) continue;
      const fallback = [row.name, row.title].find(value => typeof value === "string" && value.trim());
      if (row.history_mode == null) row.displayName = fallback ?? null;
      else row.fallbackName = fallback;
    }
    const after = inspect(launch.codexHome, stateDb);
    return after.storeKey === evidence.storeKey && sameFile(after, evidence) ? rows : new Map();
  } catch { return new Map(); }
  finally { db?.close(); }
}

export function createCodexStore(launch, management, {
  DatabaseSync = sqlite?.DatabaseSync, now = Date.now, cacheLimit = 4096, probeStore = processHoldsStore,
} = {}) {
  const { appServerConnId, codexHome, stateDb } = launch;
  let scope = null;
  let verified = false;
  let disconnected = false;
  let revocationPending = false;
  let reconciliationPending;
  let reason = launch.error ? "STARTUP_CONFIG_UNVERIFIED" : "STARTUP_PENDING";
  let cacheStamp = null;
  let schemaVersion = null;
  let columns = [];
  let pendingRefresh = false;
  let backoffUntil = 0;
  let verifiedConfig;
  const cache = new Map();

  function invalidate(code, { permanent = true } = {}) {
    verified = false;
    if (permanent && scope?.status === "active" && !disconnected) revocationPending = true;
    disconnected ||= permanent;
    reason = code;
    cache.clear();
    pendingRefresh = false;
    backoffUntil = 0;
    flushRevocation();
    return getStatus();
  }

  function flushRevocation() {
    try {
      if (revocationPending) {
        management.unverifyStoreConnection(appServerConnId, { deadlineMs: Date.now() + 100 });
        revocationPending = false;
      }
      if (reconciliationPending !== undefined) {
        management.requireReconciliation(scope, reconciliationPending, { deadlineMs: Date.now() + 100 });
        reconciliationPending = undefined;
      }
    } catch {}
    return !revocationPending && reconciliationPending === undefined;
  }

  function getStatus() {
    return { appServerConnId, storeVerified: verified, reason, storeKey: scope?.storeKey ?? null,
      storeInstanceId: scope?.storeInstanceId ?? null, schemaVersion, cacheStamp, pendingRefresh };
  }

  function checkConfig(response) {
    if (!response?.config || typeof response.config !== "object" || Array.isArray(response.config)) throw new Error("config/read unavailable");
    const backend = response.config.experimental_thread_store;
    if (backend != null && backend.type !== "local") return false;
    const configured = response.config.sqlite_home;
    if (configured != null && (typeof configured !== "string" || !configured.trim())) throw new Error("Invalid config/read sqlite_home");
    // Once an explicit startup setting is removed, the env pin must not mask the change.
    const effective = configured == null ? (launch.configured === undefined ? launch.sqliteHome : (launch.unpinnedSqliteHome || codexHome)) :
      path.resolve(path.dirname(launch.configFile), configured);
    return canonical(path.join(effective, stateName)) === canonical(stateDb);
  }

  function readDb(evidence, read) {
    const db = new DatabaseSync(evidence.stateDb, { readOnly: true, timeout: 0 });
    try {
      db.exec("BEGIN");
      const version = db.prepare("PRAGMA schema_version").get().schema_version;
      const dbColumns = version === schemaVersion ? columns : db.prepare("PRAGMA table_info(threads)").all().map(row => row.name.toLowerCase());
      if (!dbColumns.includes("id")) throw new Error("No readable threads table in Codex Store");
      const result = read(db, version, dbColumns);
      const after = inspect(codexHome, stateDb);
      if (after.storeKey !== evidence.storeKey || !sameFile(evidence, after)) throw new Error("Codex Store changed during the read");
      db.exec("COMMIT");
      if (schemaVersion !== version || cacheStamp !== after.cacheStamp) cache.clear();
      schemaVersion = version;
      columns = dbColumns;
      cacheStamp = after.cacheStamp;
      return { result, cacheable: evidence.cacheStamp === after.cacheStamp };
    } finally { db.close(); }
  }

  function verifyStartup(initialize, configRead, options) {
    if (disconnected || verified) return getStatus();
    if (!DatabaseSync || !codexHome || !management) return invalidate("STORE_UNAVAILABLE");
    try {
      if (!path.isAbsolute(initialize?.codexHome ?? "") || canonical(initialize.codexHome) !== canonical(codexHome)) return invalidate("CODEX_HOME_MISMATCH");
      const evidence = inspect(codexHome, stateDb);
      if (!checkConfig(configRead) || !matchesCodexStateOverride(launch, evidence.stateDb)) return invalidate("CONFIG_STORE_DRIFT");
      if (!sameStartupConfig(launch, configRead)) return invalidate("STARTUP_CONFIG_CHANGED_OR_UNPROVEN");
      const current = management.getCurrentStore(evidence.storeKey);
      if (current && !sameFile(current, evidence)) {
        management.requireReconciliation(current, evidence, options);
        scope = management.getStore(current);
      }
      if (launch.prior && (evidence.storeKey !== launch.prior.storeKey || !sameFile(evidence, launch.prior))) {
        // The connection could have opened the previous file before it was replaced.
        const old = management.getCurrentStore(launch.prior.storeKey);
        if (old && sameFile(old, launch.prior)) management.requireReconciliation(old, evidence, options);
        return invalidate("STORE_CHANGED_DURING_STARTUP");
      }
      if (current?.status === "reconcile_required" || scope?.status === "reconcile_required") {
        scope = management.getStore(current ?? scope);
        if (scope.status === "reconcile_required") return invalidate("STORE_RECONCILE_REQUIRED", { permanent: false });
      }
      const connection = management.getConnection(appServerConnId);
      if (connection?.state !== "alive" || !probeStore(connection, evidence)) {
        return invalidate("APP_SERVER_STORE_UNPROVEN", { permanent: false });
      }
      try { readDb(evidence, () => {}); }
      catch (error) {
        // A previously verified instance can still identify its durable lineage during SQLite lock backoff.
        if (current?.status !== "active" || !sameFile(current, evidence) || ![5, 6].includes(error.errcode & 0xff)) throw error;
        pendingRefresh = true;
        backoffUntil = now() + 1500;
      }
      const still = inspect(codexHome, stateDb);
      if (still.storeKey !== evidence.storeKey || !sameFile(still, evidence)) return invalidate("STORE_CHANGED_DURING_STARTUP");
      if (!sameStartupConfig(launch, configRead)) return invalidate("STARTUP_CONFIG_CHANGED_OR_UNPROVEN");
      scope = management.bindStoreConnection(appServerConnId, { ...evidence,
        startupProof: codexStartupFingerprint(launch), startupCwd: launch.cwd }, options);
      if (scope?.status === "reconcile_required") return invalidate("STORE_RECONCILE_REQUIRED", { permanent: false });
      if (scope?.status !== "active") return invalidate("PROCESS_UNVERIFIED");
      verified = true;
      verifiedConfig = configRead;
      reason = null;
      return getStatus();
    } catch {
      return invalidate("STORE_UNAVAILABLE", { permanent: false });
    }
  }

  function currentEvidence(options) {
    if (!verified) return null;
    try {
      const evidence = inspect(codexHome, stateDb);
      if (scope.storeKey !== evidence.storeKey || !sameFile(scope, evidence)) {
        if (scope.storeKey === evidence.storeKey) reconciliationPending = evidence;
        invalidate("STORE_RECONCILE_REQUIRED");
        return null;
      }
      if (!management.connectionVerified({ ...scope, appServerConnId }, options)) { invalidate("STORE_RECONCILE_REQUIRED"); return null; }
      if (cacheStamp !== evidence.cacheStamp) cache.clear();
      cacheStamp = evidence.cacheStamp;
      return evidence;
    } catch (error) {
      if (["SESSION_SQLITE_BUSY", "SESSION_DEADLINE"].includes(error.code)) { pendingRefresh = true; return null; }
      if (error.code === "ENOENT") {
        const [oldStateDb] = JSON.parse(scope.storeKey);
        try { if (!fs.statSync(oldStateDb, { throwIfNoEntry: false })) reconciliationPending = null; } catch {}
      }
      invalidate(error.code === "ENOENT" ? "STORE_RECONCILE_REQUIRED" : "STORE_UNAVAILABLE");
      return null;
    }
  }

  function verifyStartupConfigFile(evidence) {
    try {
      const configured = configuredSqliteHome(launch.configFile);
      if (configured === launch.configured) return true;
      const effective = configured === undefined ? launch.unpinnedSqliteHome : path.resolve(path.dirname(launch.configFile), configured);
      if (canonical(path.join(effective, stateName)) === evidence.stateDb) return true;
    } catch {}
    invalidate("CONFIG_STORE_DRIFT");
    return false;
  }

  function crossCheckConfig(response, options) {
    if (!verified) return getStatus();
    if (!currentEvidence(options)) return { ...getStatus(), storeVerified: false };
    try {
      if (!checkConfig(response)) return invalidate("CONFIG_STORE_DRIFT");
    } catch { return invalidate("CONFIG_STORE_UNVERIFIED"); }
    return getStatus();
  }

  function readback(threadId, source, rowStatus, row = null) {
    return { threadId, appServerConnId, storeKey: scope?.storeKey ?? null, storeInstanceId: scope?.storeInstanceId ?? null,
      storeVerified: verified, source, rowStatus, columns: [...columns], row: row && { ...row } };
  }

  function readSnapshot(threadIds, options) {
    const ids = [...new Set(threadIds)].sort();
    const unavailable = () => ({ ...getStatus(), codexMetaVersion: null,
      reads: new Map(ids.map(id => [id, readback(id, "fresh_tx", "unavailable")])) });
    const evidence = currentEvidence(options);
    if (!evidence || !verifyStartupConfigFile(evidence) || now() < backoffUntil) return unavailable();
    try {
      const archiveScope = { ...scope, appServerConnId };
      const archiveOpIds = management.archiveOpIds(archiveScope, ids, options);
      const { result, cacheable } = readDb(evidence, (db, version, dbColumns) => {
        const rows = selectMetadata(db, ids, dbColumns);
        const versionRows = ids.map(id => {
          const row = rows.get(id);
          return row ? [id, row.archived, row.name, row.title, row.history_mode] : [id];
        });
        return { rows, codexMetaVersion: createHash("sha256").update(JSON.stringify([scope.storeInstanceId, version, versionRows])).digest("hex") };
      });
      const latestEvidence = currentEvidence(options);
      if (!latestEvidence || !verifyStartupConfigFile(latestEvidence)) return unavailable();
      pendingRefresh = false;
      backoffUntil = 0;
      const reads = new Map();
      for (const id of ids) {
        const row = result.rows.get(id);
        cache.delete(id);
        if (row && cacheable && evidence.cacheStamp === latestEvidence.cacheStamp && cacheLimit > 0) {
          if (cache.size >= cacheLimit) cache.delete(cache.keys().next().value);
          cache.set(id, row);
        }
        reads.set(id, readback(id, "fresh_tx", row ? "present" : "absent_confirmed", row));
      }
      management.observeLocalArchives(archiveScope, archiveOpIds, reads, options);
      return { ...getStatus(), codexMetaVersion: result.codexMetaVersion, reads };
    } catch (error) {
      if (["SESSION_SQLITE_BUSY", "SESSION_DEADLINE"].includes(error.code) || [5, 6].includes(error.errcode & 0xff)) {
        pendingRefresh = true;
        backoffUntil = now() + 1500;
      } else currentEvidence(options);
      return unavailable();
    }
  }

  function readThread(threadId, { source = "fresh_tx", ...options } = {}) {
    if (source === "fresh_tx") return readSnapshot([threadId], options).reads.get(threadId);
    if (source !== "cache") throw new Error("Unknown Codex Store read source");
    const evidence = currentEvidence(options);
    const row = evidence && verifyStartupConfigFile(evidence) ? cache.get(threadId) : null;
    return readback(threadId, "cache", row ? "present" : "unavailable", row);
  }

  function verifiedStatus(options) {
    flushRevocation();
    const evidence = currentEvidence(options);
    if (evidence) verifyStartupConfigFile(evidence);
    const status = getStatus();
    return evidence ? status : { ...status, storeVerified: false };
  }

  // A previously verified connection can record scoped source observations while the
  // management database is busy. Replay still requires a live verified connection.
  function lineageScope() {
    if (!verified) return null;
    try {
      const evidence = inspect(codexHome, stateDb);
      if (evidence.storeKey !== scope.storeKey || !sameFile(evidence, scope) || !verifyStartupConfigFile(evidence)) return null;
      return getStatus();
    } catch { return null; }
  }

  function discoverDescendants(threadId, options) {
    const evidence = currentEvidence(options);
    if (!evidence || !verifyStartupConfigFile(evidence)) return null;
    try {
      const { result } = readDb(evidence, db => {
        const edgeColumns = db.prepare("PRAGMA table_info(thread_spawn_edges)").all().map(row => row.name);
        if (!edgeColumns.length) return [];
        if (!edgeColumns.includes("parent_thread_id") || !edgeColumns.includes("child_thread_id")) throw new Error("Unexpected thread spawn schema");
        const rows = db.prepare(`WITH RECURSIVE tree(id) AS (
          VALUES (?) UNION SELECT edge.child_thread_id FROM thread_spawn_edges edge JOIN tree ON edge.parent_thread_id = tree.id
        ) SELECT id FROM tree WHERE id != ? LIMIT 1001`).all(threadId, threadId);
        if (rows.length > 1000) throw new Error("Thread subtree exceeds the management scan limit");
        return rows.map(row => row.id);
      });
      return currentEvidence(options) ? result : null;
    } catch { return null; }
  }

  function createDowngradeTarget({ env = process.env, cwd = process.cwd() } = {}) {
    // A downgrade must use the certified startup environment and working directory.
    if (!verifiedConfig || !scope) return null;
    const { storeKey, storeInstanceId } = scope;
    const proof = () => {
      const planned = prepareCodexStoreLaunch({ env, cwd });
      if (!planned.prior || normalizedPath(planned.cwd) !== normalizedPath(launch.cwd) ||
          planned.prior.storeKey !== storeKey || !sameFile(scope, planned.prior) ||
          canonical(planned.legacyStateDb ?? path.join(planned.codexHome, stateName)) !== planned.prior.stateDb ||
          !sameStartupConfig(launch, verifiedConfig)) return null;
      return { storeKey, storeInstanceId };
    };
    try { if (!proof()) return null; } catch { return null; }
    const target = Object.freeze({});
    downgradeTargets.set(target, proof);
    return target;
  }

  return { verifyStartup, crossCheckConfig, getStatus, verifiedStatus, readSnapshot, readThread, invalidate,
    flushRevocation, createDowngradeTarget, discoverDescendants, lineageScope, canCheckConfig: () => Boolean(codexHome && !disconnected) };
}
