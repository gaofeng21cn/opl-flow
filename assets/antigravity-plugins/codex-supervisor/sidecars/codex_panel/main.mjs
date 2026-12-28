// Native local Sidecar backend for Codex Supervisor.
// Serves the panel directly from 127.0.0.1 with zero remote sandbox latency,
// instant offline first-paint from local logs/preferences, and automatic live Bridge upgrade.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { setTimeout as delay } from "node:timers/promises";
import { buildPanelState, readLoggedThreadSelection } from "./panel-state.mjs";
import { secureDirectory, verifyAncestorsClean } from "../../lib/fs-security.mjs";
import { validateSelection, isValidServiceTierString, normalizeServiceTierForModel } from "../../lib/service-tier.mjs";
import { createPreferences } from "../../lib/preferences.mjs";
import { loadThreadOwners, threadIdPattern } from "../../lib/thread-ownership.mjs";
import { readUsage } from "../../lib/usage.mjs";
import { createUpdateChecker, pluginVersion, repositoryUrl } from "../../lib/update.mjs";
import { hasPanelWriteClaim, matchesPanelOwner } from "../../skills/codex-supervisor/scripts/panel-access.mjs";
import { legacyBindingFile, readConsistentPanel, readPersistedPanelCatalog, readPersistedStartupCwd, readPersistedUsageLineage, validateAndNormalizeSessionName } from "../../lib/session-management.mjs";
import { createDraftStore, fetchConversationMeta, isFreshRootConversation, normalizeWorkspaceKey } from "../../lib/draft-selection.mjs";
import { readOfflineCodexRows } from "../../lib/codex-store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const vendorDir = path.join(__dirname, "vendor");
const bridgeDaemon = fileURLToPath(new URL("../../skills/codex-supervisor/scripts/bridge-daemon.mjs", import.meta.url));
const checkUpdate = createUpdateChecker();

const NO_STORE = { "Cache-Control": "no-store" };
const CONVERSATION_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const CATALOG_RETRY_MS = 30_000;
const { DatabaseSync } = await import("node:sqlite").catch(() => ({}));
const onlineRetryAt = new Map();
const draftStore = createDraftStore();
const DRAFT_SELECTION_KEYS = ["model", "effort", "serviceTier"];
const emptyCatalog = { models: [], configuredModel: "", configuredEffort: "", configuredServiceTier: "",
  serviceTiersKnown: false, catalogComplete: false, daemonInstanceId: null, bridgeSupportsServiceTier: false };
const bridgeStartups = new Map();
const sessionTools = new Map([["archive_session", "archive"], ["unarchive_session", "unarchive"], ["rename_session", "rename"],
  ["reconcile_session", "reconcile"], ["unbind_session", "unbind"], ["session_lease", "lease"]]);
const writeTools = new Set(["save_settings", "save_session", "save_draft", "apply_draft", "verify_usage", ...sessionTools.keys()]);
const sessionFields = { threadId: "string", ticket: "string", opId: "string", history: "boolean" };

export const ALLOWED_SIDECAR_TOOLS = Object.freeze([
  "connect_panel",
  "read_panel",
  "read_usage",
  "verify_usage",
  "read_settings",
  "save_settings",
  "save_session",
  "read_draft",
  "save_draft",
  "apply_draft",
  "model_catalog",
  "check_updates",
  ...sessionTools.keys(),
]);

const TOOL_SCHEMAS = {
  connect_panel: { fields: { ticket: "string", passive: "boolean" }, required: [] },
  read_panel: {
    fields: {
      ticket: "string",
      threadId: ["string", "null"],
      etag: "string",
      query: "string",
      limit: "number",
      offset: "number",
      pageToken: "string",
      archived: "boolean",
    },
    required: [],
  },
  read_usage: { fields: { ticket: "string" }, required: [] },
  verify_usage: { fields: { ticket: "string" }, required: [] },
  read_settings: { fields: { ticket: "string" }, required: [] },
  save_settings: { fields: { ticket: "string", patch: "object" }, required: ["patch"] },
  save_session: { fields: { ticket: "string", threadId: ["string", "null"], patch: "object" }, required: ["threadId", "patch"] },
  read_draft: { fields: { workspaceUris: "array" }, required: [] },
  save_draft: { fields: { workspaceUris: "array", patch: "object" }, required: ["workspaceUris", "patch"] },
  apply_draft: { fields: { ticket: "string", workspaceUris: "array" }, required: ["workspaceUris"] },
  model_catalog: { fields: { ticket: "string" }, required: [] },
  check_updates: { fields: { ticket: "string", force: "boolean" }, required: [] },
  archive_session: { fields: sessionFields, required: ["threadId"] },
  unarchive_session: { fields: sessionFields, required: ["threadId"] },
  rename_session: { fields: { ...sessionFields, name: "string" }, required: ["threadId", "name"] },
  reconcile_session: { fields: { ...sessionFields }, required: ["opId"] },
  unbind_session: { fields: { threadId: "string", ticket: "string", bindingGen: "number" }, required: ["threadId", "bindingGen"] },
  session_lease: { fields: { threadId: "string", ticket: "string", holderId: "string", leaseMs: "number", release: "boolean" }, required: ["threadId", "holderId"] },
};

function matchesType(value, spec) {
  const actual = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  return Array.isArray(spec) ? spec.includes(actual) : actual === spec;
}

function getStateDir() {
  return process.env.CODEX_BRIDGE_STATE_DIR || process.env.CODEX_SUPERVISOR_STATE_DIR || path.join(os.homedir(), ".gemini", "cache", "codex-supervisor");
}

const hardenedRoots = new Map(); // resolved -> { dev, ino }
function ensureRootHardened(rootDir) {
  const resolved = path.resolve(rootDir);
  const canonical = verifyAncestorsClean(resolved);
  const st = fs.lstatSync(canonical, { throwIfNoEntry: false });
  const prev = hardenedRoots.get(resolved);
  if (prev && st && !st.isSymbolicLink() && st.isDirectory() && st.dev === prev.dev && st.ino === prev.ino) {
    return canonical;
  }
  const secured = secureDirectory(resolved);
  const after = fs.lstatSync(secured);
  hardenedRoots.set(resolved, { dev: after.dev, ino: after.ino });
  return secured;
}

function ensureCleanParent(filePath) {
  const stateRoot = path.resolve(getStateDir());
  const parent = path.resolve(path.dirname(filePath));
  if (parent === stateRoot || parent.startsWith(stateRoot + path.sep)) {
    ensureRootHardened(stateRoot);
  }
  const existing = fs.lstatSync(parent, { throwIfNoEntry: false });
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw Object.assign(new Error("目录路径不是普通文件夹。"), { statusCode: 400 });
    }
    return;
  }
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
}

function writeJsonAtomic(filePath, data) {
  ensureCleanParent(filePath);
  const existing = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw Object.assign(new Error("目标路径不是普通文件。"), { statusCode: 400 });
  }
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

let cachedPrefsDir = "";
let cachedPrefs = null;
function getPreferences() {
  const dir = getStateDir();
  if (cachedPrefs && cachedPrefsDir === dir) return cachedPrefs;
  cachedPrefsDir = dir;
  cachedPrefs = createPreferences(dir, secureDirectory, writeJsonAtomic, () => {});
  return cachedPrefs;
}

function isDaemonAlive(info) {
  if (!info) return false;
  if (!Number.isInteger(info.pid) || info.pid <= 0) return true;
  try {
    process.kill(info.pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function readDaemonInfo() {
  const file = path.join(getStateDir(), "daemon.json");
  try {
    const entry = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!entry || entry.isSymbolicLink() || !entry.isFile()) return null;
    const raw = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    if (!Number.isInteger(raw?.port) || raw.port < 1 || raw.port > 65535) return null;
    return raw;
  } catch {
    return null;
  }
}

function getCatalogCachePath() {
  return path.join(getStateDir(), "model-catalog-cache.json");
}

function readCachedModelCatalog() {
  try {
    const file = getCatalogCachePath();
    const entry = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!entry || entry.isSymbolicLink() || !entry.isFile()) return null;
    const raw = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.models) || raw.models.length === 0) return null;
    return catalogFields(raw, raw.schemaVersion === 2);
  } catch {
    return null;
  }
}

function catalogFields(raw, modern) {
  return {
    schemaVersion: 2,
    configuredModel: typeof raw.configuredModel === "string" ? raw.configuredModel : "",
    configuredEffort: typeof raw.configuredEffort === "string" ? raw.configuredEffort : "",
    configuredServiceTier: modern && isValidServiceTierString(raw.configuredServiceTier) ? raw.configuredServiceTier : "",
    serviceTiersKnown: modern && raw.serviceTiersKnown === true,
    catalogComplete: modern && raw.catalogComplete === true,
    bridgeSupportsServiceTier: modern && raw.bridgeSupportsServiceTier === true,
    daemonInstanceId: modern && typeof raw.daemonInstanceId === "string" ? raw.daemonInstanceId : null,
    models: raw.models.map(m => ({ ...m, serviceTiersKnown: modern && m.serviceTiersKnown === true,
      serviceTiers: modern && Array.isArray(m.serviceTiers) ? m.serviceTiers : [] })),
  };
}

function endpointId(daemon) {
  if (!daemon) return null;
  const identity = daemon.instanceId || [daemon.pid, daemon.startedAt].filter(Boolean).join("-");
  return `${identity}:${daemon.port}`;
}

function instanceChanged() {
  return Object.assign(new Error("Bridge 实例已切换，请重试。"), { statusCode: 409, code: "PANEL_RETRYABLE" });
}

function checkCatalogInstance(catalog, daemon, priorDiskId) {
  const current = readDaemonInfo();
  if (!isDaemonAlive(current) || endpointId(current) !== endpointId(daemon)) throw instanceChanged();
  const diskId = readCachedModelCatalog()?.daemonInstanceId;
  if (diskId && diskId !== priorDiskId && diskId !== catalog.daemonInstanceId) throw instanceChanged();
}

function saveCachedModelCatalog(catalog, daemon, priorDiskId) {
  if (!catalog.models.length || !DatabaseSync) return checkCatalogInstance(catalog, daemon, priorDiskId);
  const lock = path.join(ensureRootHardened(getStateDir()), "catalog-writer.sqlite");
  const entry = fs.lstatSync(lock, { throwIfNoEntry: false });
  if (entry && !entry.isFile()) throw new Error("目录缓存锁不是普通文件。");
  const db = new DatabaseSync(lock, { timeout: 5000 });
  try {
    db.exec("BEGIN IMMEDIATE");
    checkCatalogInstance(catalog, daemon, priorDiskId);
    writeJsonAtomic(getCatalogCachePath(), { ...catalog, updatedAt: new Date().toISOString() });
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

async function readBridgeHealth(daemon, signal, timeoutMs = 4000) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const response = await fetch(`http://127.0.0.1:${daemon.port}/health`, {
    redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) throw new Error("无法读取 Bridge 能力。");
  const health = await response.json();
  if (daemon.instanceId && health.instanceId && health.instanceId !== daemon.instanceId) {
    throw instanceChanged();
  }
  return health;
}

async function bridgeTierCapability(daemon) { return (await readBridgeHealth(daemon)).capabilities?.serviceTier === true; }

async function fetchOnlineCatalog(owner, explicitTicket, requestDaemon = readDaemonInfo()) {
  const priorDiskId = readCachedModelCatalog()?.daemonInstanceId;
  const live = await callLivePanel(owner, "models", {}, { allowOffline: true, timeoutMs: 8000, explicitTicket, requestDaemon });
  if (live.offline) return null;
  const { data, daemon } = live;
  if (daemon.instanceId && data.daemonInstanceId && daemon.instanceId !== data.daemonInstanceId) {
    throw instanceChanged();
  }
  const catalog = catalogFields({ ...data, daemonInstanceId: data.daemonInstanceId || endpointId(daemon),
    bridgeSupportsServiceTier: await bridgeTierCapability(daemon) }, true);
  try {
    saveCachedModelCatalog(catalog, daemon, priorDiskId);
  } catch (err) {
    if (err.code === "PANEL_RETRYABLE") throw err;
    checkCatalogInstance(catalog, daemon, priorDiskId);
    console.warn("[codex-supervisor sidecar] could not cache live model catalog:", err.message);
  }
  return { ...catalog, fromCache: false };
}

function offlineModelCatalog() {
  const cached = readCachedModelCatalog();
  if (cached) return { ...cached, fromCache: true };
  return { ...emptyCatalog, offline: true, fromCache: true };
}

function hasNonEmptyLog(logsDir, threadId) {
  if (!threadId || !threadIdPattern.test(threadId)) return false;
  const st = fs.lstatSync(path.join(logsDir, threadId + ".jsonl"), { throwIfNoEntry: false });
  return Boolean(st?.isFile() && st.size > 0);
}

function readDiskExcludedIds(stateDir) {
  const excluded = new Set();
  try {
    const file = path.join(stateDir, "excluded-threads.json");
    const entry = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!entry || entry.isSymbolicLink() || !entry.isFile()) return excluded;
    const raw = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return excluded;
    for (const [tid, rec] of Object.entries(raw)) {
      if (threadIdPattern.test(tid) && (rec?.kind === "ignored" || rec?.kind === "unattached_subagent")) {
        excluded.add(tid);
      }
    }
  } catch {}
  return excluded;
}

function readDiskThreadOwners(stateDir) {
  try {
    const dir = path.join(stateDir, "thread-owners");
    const entry = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!entry || entry.isSymbolicLink() || !entry.isDirectory()) return new Map();
    return loadThreadOwners(stateDir);
  } catch {
    return new Map();
  }
}

function readOfflineHome(owner, catalog, { checkArchive = false } = {}) {
  const stateDir = getStateDir();
  const logsDir = path.join(stateDir, "logs");
  const preferences = getPreferences();
  const defaults = preferences.settings();
  if (!owner) {
    return {
      currentThreadId: null,
      currentModel: null,
      currentEffort: null,
      currentServiceTier: null,
      selection: {},
      defaults,
    };
  }
  const excluded = readDiskExcludedIds(stateDir);
  const binding = catalog?.bindings?.find(row => row.owner === owner);
  const candidate = catalog ? (binding?.status === "active" ? binding.threadId : null) : preferences.bound(owner);
  const verifiedOwner = catalog ? catalog.owners?.find(row => row.threadId === candidate)?.ownerConversationId : readDiskThreadOwners(stateDir).get(candidate)?.ownerConversationId;
  let currentThreadId =
    candidate &&
    verifiedOwner === owner &&
    (!catalog || catalog.verifiedLineage?.some(row => row.threadId === candidate && row.rootThreadId === candidate && row.revokedAt === null)) &&
    !excluded.has(candidate) &&
    hasNonEmptyLog(logsDir, candidate)
      ? candidate
      : null;
  if (currentThreadId && checkArchive) {
    const row = readOfflineCodexRows([currentThreadId], catalog?.startup).get(currentThreadId);
    if (row ? row.archived : catalog?.archives?.some(row => row.threadId === currentThreadId)) currentThreadId = null;
  }
  const boundSel = currentThreadId
    ? readLoggedThreadSelection(path.join(logsDir, currentThreadId + ".jsonl"), currentThreadId)
    : { model: null, effort: null };
  return {
    currentThreadId,
    bindingGen: binding?.bindingGen ?? 0,
    currentModel: boundSel.model,
    currentEffort: boundSel.effort,
    currentServiceTier: boundSel.serviceTier ?? null,
    selection: preferences.selection(owner, currentThreadId),
    defaults,
  };
}

// Sidecar-managed session handle (`sidecar:<owner>` or legacy `local:<owner>`) allows the backend
// to transparently renew Bridge tickets across daemon restarts and 8h expiry, while raw Bridge
// tickets passed explicitly are verified strictly without silent re-issue.
function isManagedHandle(ticket) {
  return typeof ticket === "string" && (ticket.startsWith("sidecar:") || ticket.startsWith("local:"));
}

function managedHandleMatchesOwner(ticket, owner) {
  return Boolean(owner) && (ticket === `sidecar:${owner}` || ticket === `local:${owner}`);
}

function verifyTicketOwner(ticket, owner) {
  if (typeof ticket !== "string" || !ticket) {
    throw Object.assign(new Error("面板票据无效。"), { statusCode: 403 });
  }
  if (isManagedHandle(ticket)) {
    if (!owner || !managedHandleMatchesOwner(ticket, owner)) {
      throw Object.assign(new Error("面板票据属于其他对话。"), { statusCode: 403 });
    }
    return;
  }
  if (owner && !matchesPanelOwner(ticket, owner)) {
    throw Object.assign(new Error("面板票据属于其他对话。"), { statusCode: 403 });
  }
}

// Separate read and preferences tickets per daemon and owner.
const ticketCache = new Map();
let cachedInstanceKey = "";

function ticketCacheKey(daemon, owner, isWrite) {
  const inst = endpointId(daemon);
  if (inst !== cachedInstanceKey) {
    ticketCache.clear();
    cachedInstanceKey = inst;
  }
  return JSON.stringify([owner, isWrite]);
}

function isDefinitelyNotSent(err) {
  const code = err?.cause?.code || err?.code || "";
  return code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EHOSTUNREACH";
}

async function rawBridgePost(daemon, route, body, authHeader, timeoutMs = 4500, extraHeaders = {}, signal) {
  let response;
  try {
    response = await fetch(`http://127.0.0.1:${daemon.port}${route}`, {
      method: "POST",
      headers: { Authorization: authHeader, "Content-Type": "application/json", ...extraHeaders },
      body: JSON.stringify(body),
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return { offline: true, notSent: isDefinitelyNotSent(err) };
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    return { offline: false, ok: false, status: response.status, invalidBody: true, payload: { error: "Bridge 响应格式无效。" } };
  }
  return { offline: false, ok: response.ok, status: response.status, payload };
}

async function issueLiveTicket(daemon, owner, isWrite, signal) {
  if (typeof daemon?.token !== "string" || !daemon.token) return { offline: true, notSent: true };
  const res = await rawBridgePost(
    daemon,
    "/panel/grant",
    { ownerConversationId: owner, ...(isWrite ? { cap: "preferences" } : {}) },
    `Bearer ${daemon.token}`,
    4000,
    {},
    signal
  );
  if (signal?.aborted) throw bridgeStartupError(503, "OP_CANCELLED", "请求已取消。");
  if (res.offline) return { offline: true, notSent: res.notSent };
  if (!res.ok || typeof res.payload?.ticket !== "string" || !res.payload.ticket) {
    const err = new Error(res.payload?.error || "无法申请面板授权。");
    err.statusCode = res.status || 500;
    if (typeof res.payload?.code === "string" && res.payload.code) err.code = res.payload.code;
    throw err;
  }
  const key = ticketCacheKey(daemon, owner, isWrite);
  ticketCache.set(key, res.payload.ticket);
  return { offline: false, ticket: res.payload.ticket };
}

async function panelPost(daemon, route, body, ticket, timeoutMs, signal) {
  if (body.patch?.serviceTier && !await bridgeTierCapability(daemon)) {
    throw Object.assign(new Error("当前 Bridge 不支持速度档位，请重启升级 Bridge。"), { statusCode: 409 });
  }
  const res = await rawBridgePost(daemon, `/panel/${route}`, body, `Panel ${ticket}`, timeoutMs, {}, signal);
  if (signal?.aborted) throw bridgeStartupError(503, "OP_CANCELLED", "请求已取消。");
  return res;
}

async function callLiveWithExplicitTicket(
  ticket,
  route,
  body = {},
  { allowOffline = false, isWrite = false, timeoutMs = 4500, requestDaemon = readDaemonInfo() } = {}
) {
  const daemon = requestDaemon;
  if (!daemon) {
    if (allowOffline) return { offline: true, notSent: true };
    throw Object.assign(new Error("监管 Bridge 未启动。"), { statusCode: 503, code: "ENOENT" });
  }
  const res = await panelPost(daemon, route, body, ticket, timeoutMs);
  if (res.offline) {
    if (isWrite && !res.notSent) {
      throw Object.assign(new Error("Bridge 响应超时，请刷新确认设置是否已保存。"), { statusCode: 504 });
    }
    if (allowOffline) return { offline: true, notSent: res.notSent };
    throw Object.assign(new Error("监管 Bridge 未启动。"), { statusCode: 503, code: "ENOENT" });
  }
  if (!res.ok) {
    const err = new Error(res.payload?.error || "Bridge 请求失败。");
    err.statusCode = res.status;
    if (typeof res.payload?.code === "string" && res.payload.code) err.code = res.payload.code;
    throw err;
  }
  if (route === "scope" && !Array.isArray(res.payload?.threadIds)) {
    throw Object.assign(new Error("面板授权响应无效。"), { statusCode: 502 });
  }
  return { offline: false, ticket, daemon, data: res.payload };
}

async function callLivePanel(
  owner,
  route,
  body = {},
  { allowOffline = true, isWrite = false, timeoutMs = 4500, explicitTicket, requestDaemon = readDaemonInfo(), signal } = {}
) {
  // Explicit raw Bridge tickets (non-managed handles) are verified strictly and NEVER silently re-issued
  if (explicitTicket !== undefined && !isManagedHandle(explicitTicket)) {
    verifyTicketOwner(explicitTicket, owner);
    return callLiveWithExplicitTicket(explicitTicket, route, body, { allowOffline, isWrite, timeoutMs, requestDaemon });
  }
  if (explicitTicket !== undefined && isManagedHandle(explicitTicket)) {
    verifyTicketOwner(explicitTicket, owner);
  }
  let currentDaemon = requestDaemon;
  if (!currentDaemon) {
    if (allowOffline) return { offline: true, notSent: true };
    throw Object.assign(new Error("监管 Bridge 未启动。"), { statusCode: 503, code: "ENOENT" });
  }
  if (!owner) {
    throw Object.assign(new Error("当前为草稿对话，发送消息后自动连接。"), { statusCode: 400 });
  }
  let key = ticketCacheKey(currentDaemon, owner, isWrite);
  let ticket = ticketCache.get(key);
  let priorAuthErr = null;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (!ticket) {
      const issued = await issueLiveTicket(currentDaemon, owner, isWrite, signal);
      if (issued.offline) {
        if (priorAuthErr) throw priorAuthErr;
        if (allowOffline) return { offline: true, notSent: true };
        throw Object.assign(new Error("监管 Bridge 未启动。"), { statusCode: 503, code: "ENOENT" });
      }
      ticket = issued.ticket;
    }
    const res = await panelPost(currentDaemon, route, body, ticket, timeoutMs, signal);
    if (res.offline) {
      ticketCache.delete(key);
      if (priorAuthErr) throw priorAuthErr;
      if (isWrite && !res.notSent) {
        throw Object.assign(new Error("Bridge 响应超时，请刷新确认设置是否已保存。"), { statusCode: 504 });
      }
      if (allowOffline) return { offline: true, notSent: res.notSent };
      throw Object.assign(new Error("监管 Bridge 未启动。"), { statusCode: 503, code: "ENOENT" });
    }
    if ((res.status === 401 || res.status === 403) && attempt === 0) {
      priorAuthErr = Object.assign(new Error(res.payload?.error || "Bridge 请求失败。"), {
        statusCode: res.status,
        ...(typeof res.payload?.code === "string" && res.payload.code ? { code: res.payload.code } : {}),
      });
      ticketCache.delete(key);
      // Never downgrade a live Bridge 401/403 rejection into an offline fallback
      const freshDaemon = readDaemonInfo();
      if (!freshDaemon) throw priorAuthErr;
      if (route === "models" && endpointId(freshDaemon) !== endpointId(requestDaemon)) throw instanceChanged();
      currentDaemon = freshDaemon;
      key = ticketCacheKey(currentDaemon, owner, isWrite);
      const reissued = await issueLiveTicket(currentDaemon, owner, isWrite, signal);
      if (reissued.offline) throw priorAuthErr;
      ticket = reissued.ticket;
      continue;
    }
    if (!res.ok) {
      const err = new Error(res.payload?.error || "Bridge 请求失败。");
      err.statusCode = res.status;
      if (typeof res.payload?.code === "string" && res.payload.code) err.code = res.payload.code;
      throw err;
    }
    if (route === "scope" && !Array.isArray(res.payload?.threadIds)) {
      throw Object.assign(new Error("面板授权响应无效。"), { statusCode: 502 });
    }
    return { offline: false, ticket, daemon: currentDaemon, data: res.payload };
  }
  if (priorAuthErr) throw priorAuthErr;
  return { offline: true, notSent: true };
}

const scopeSig = sc => JSON.stringify([
  sc.catalogRevision,
  sc.currentThreadId ?? null,
  sc.currentModel ?? null,
  sc.currentEffort ?? null,
  Object.hasOwn(sc, "currentServiceTier"), sc.currentServiceTier ?? null,
  sc.daemonInstanceId ?? "",
  sc.selection ?? null,
  sc.defaults ?? null,
]);
const storeReadUnavailable = scope => scope.storeInstanceId ? !scope.codexMetaVersion : scope.managementConfigured === true;

async function callGlobalBridge(route, body = {}, { allowOffline = true, isWrite = false, timeoutMs = 4500, requestDaemon = readDaemonInfo(), health: preloadedHealth } = {}) {
  if (!isDaemonAlive(requestDaemon) || typeof requestDaemon?.token !== "string" || !requestDaemon.token) {
    if (allowOffline) return { offline: true, notSent: true };
    throw Object.assign(new Error("监管 Bridge 未启动。"), { statusCode: 503, code: "ENOENT" });
  }
  let health = preloadedHealth;
  if (!health) {
    try {
      health = await readBridgeHealth(requestDaemon, undefined, 4000);
    } catch (err) {
      if (err?.code === "PANEL_RETRYABLE") throw err;
      if (!isDaemonAlive(requestDaemon) || isDefinitelyNotSent(err)) {
        if (allowOffline) return { offline: true, notSent: true };
        throw Object.assign(new Error("监管 Bridge 未启动。"), { statusCode: 503, code: "ENOENT" });
      }
      throw Object.assign(new Error("无法读取 Bridge 能力。"), { statusCode: 503, code: "PANEL_RETRYABLE" });
    }
    if (endpointId(readDaemonInfo()) !== endpointId(requestDaemon)) throw instanceChanged();
  }
  const supportsGlobal = health.capabilities?.globalPreferences === true;
  const bridgeSupportsServiceTier = health.capabilities?.serviceTier === true;
  if (!supportsGlobal) {
    if (isWrite) {
      throw Object.assign(
        new Error("当前 Bridge 版本暂不支持草稿态修改全局设置，请重启升级 Bridge 或发送消息后修改。"),
        { statusCode: 409, code: "GLOBAL_PREFERENCES_UNSUPPORTED" }
      );
    }
    return { offline: true, legacyBridge: true, daemon: requestDaemon, bridgeSupportsServiceTier };
  }
  if (route === "settings" && body.patch?.serviceTier && normalizeServiceTierForModel(body.patch.serviceTier) !== "default" && !bridgeSupportsServiceTier) {
    throw Object.assign(new Error("当前 Bridge 不支持速度档位，请重启升级 Bridge。"), { statusCode: 409 });
  }
  const res = await rawBridgePost(requestDaemon, `/global/${route}`, body, `Bearer ${requestDaemon.token}`, timeoutMs);
  if (res.offline) {
    if (isWrite && !res.notSent) {
      throw Object.assign(new Error("Bridge 响应超时，请刷新确认设置是否已保存。"), { statusCode: 504 });
    }
    if (allowOffline) return { offline: true, notSent: res.notSent };
    throw Object.assign(new Error("监管 Bridge 未启动。"), { statusCode: 503, code: "ENOENT" });
  }
  if (!res.ok) {
    const err = new Error(res.payload?.error || "Bridge 请求失败。");
    err.statusCode = res.status;
    if (typeof res.payload?.code === "string" && res.payload.code) err.code = res.payload.code;
    throw err;
  }
  return { offline: false, daemon: requestDaemon, data: res.payload, bridgeSupportsServiceTier };
}

async function fetchOnlineGlobalCatalog(requestDaemon = readDaemonInfo(), preloadedHealth) {
  const priorDiskId = readCachedModelCatalog()?.daemonInstanceId;
  const live = await callGlobalBridge("models", {}, { allowOffline: true, timeoutMs: 8000, requestDaemon, health: preloadedHealth });
  if (live.offline) return live.legacyBridge ? live : null;
  const { data, daemon, bridgeSupportsServiceTier } = live;
  if (daemon.instanceId && data.daemonInstanceId && daemon.instanceId !== data.daemonInstanceId) {
    throw instanceChanged();
  }
  const catalog = catalogFields({ ...data, daemonInstanceId: data.daemonInstanceId || endpointId(daemon),
    bridgeSupportsServiceTier }, true);
  try {
    saveCachedModelCatalog(catalog, daemon, priorDiskId);
  } catch (err) {
    if (err.code === "PANEL_RETRYABLE") throw err;
    checkCatalogInstance(catalog, daemon, priorDiskId);
    console.warn("[codex-supervisor sidecar] could not cache live model catalog:", err.message);
  }
  return { ...catalog, fromCache: false };
}

function isValidDraftPatch(patch) {
  return patch !== null && typeof patch === "object" && !Array.isArray(patch) &&
    Object.entries(patch).every(([key, value]) =>
      DRAFT_SELECTION_KEYS.includes(key) &&
      (key === "serviceTier" ? isValidServiceTierString(value) : typeof value === "string" && value.length <= 256)
    );
}

function isTransientIoError(err) {
  return Boolean(err?.code && ["EACCES", "EPERM", "EIO", "EBUSY", "EMFILE", "ENFILE", "ESTALE"].includes(err.code));
}

function runPreWriteCleanCheck(fn) {
  try {
    return fn();
  } catch (err) {
    if (isTransientIoError(err)) {
      throw Object.assign(new Error(`读取会话状态失败：${err.message}`), { statusCode: 503, code: "PANEL_RETRYABLE" });
    }
    throw err;
  }
}

function hasHistoricalBindingForOwner(stateDir, owner, persisted) {
  if (persisted?.usageProofUnavailable) {
    throw Object.assign(new Error("会话管理数据暂不可核实，请重试。"), { statusCode: 503, code: "PANEL_RETRYABLE" });
  }
  if (persisted?.bindings?.some(row => row.owner === owner)) return true;
  return Boolean(fs.lstatSync(legacyBindingFile(stateDir, owner), { throwIfNoEntry: false }));
}

async function saveSessionForOwner(owner, threadId, patch, { explicitTicket, requireCleanUnbound = false } = {}) {
  const changedKeys = Object.keys(patch);
  const isRawExplicit = explicitTicket !== undefined && !isManagedHandle(explicitTicket);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (requireCleanUnbound) {
      const stateDir = getStateDir();
      const preferences = getPreferences();
      const requestDaemon = readDaemonInfo();
      if (isDaemonAlive(requestDaemon)) {
        const preCheck = () => {
          const persisted = readPersistedPanelCatalog(stateDir);
          return hasHistoricalBindingForOwner(stateDir, owner, persisted) || preferences.hasSelectionFile(owner, null);
        };
        const hasExistingBeforeScope = runPreWriteCleanCheck(preCheck);
        const scopeLive = await callLivePanel(owner, "scope", {}, {
          allowOffline: true, isWrite: false, explicitTicket, requestDaemon,
        });
        if (!scopeLive.offline) {
          const scope = scopeLive.data;
          if ((scope.currentThreadId ?? null) !== null) {
            throw Object.assign(new Error("当前会话已绑定。"), { statusCode: 403, code: "DRAFT_ALREADY_BOUND" });
          }
          const hasExistingAfterScope = runPreWriteCleanCheck(preCheck);
          if ((scope.bindingGen ?? 0) > 0 || hasExistingBeforeScope || hasExistingAfterScope) {
            throw Object.assign(new Error("当前会话已有历史绑定或配置。"), { statusCode: 409, code: "DRAFT_ALREADY_CONFIGURED" });
          }
          const saved = await callLivePanel(
            owner,
            "session-settings",
            { threadId: null, patch },
            { allowOffline: true, isWrite: true, explicitTicket, requestDaemon: scopeLive.daemon }
          );
          if (!saved.offline) return saved.data;
          if (!saved.notSent) {
            throw Object.assign(new Error("Bridge 响应超时，请刷新确认设置是否已保存。"), { statusCode: 504 });
          }
        }
      }
    } else {
      const live = await callLivePanel(
        owner,
        "session-settings",
        { threadId, patch },
        { allowOffline: Boolean(owner) && !isRawExplicit, isWrite: true, explicitTicket }
      );
      if (!live.offline) return live.data;
      if (!owner) {
        throw Object.assign(new Error("当前为草稿对话，发送消息后自动生效。"), { statusCode: 400 });
      }
    }
    ensureRootHardened(getStateDir());
    const preferences = getPreferences();
    let bridgeCameOnline = false;
    const result = preferences.withSessionLock(() => {
      const latestDaemon = readDaemonInfo();
      if (latestDaemon && isDaemonAlive(latestDaemon)) {
        bridgeCameOnline = true;
        return null;
      }
      const stateDir = getStateDir();
      const persisted = readPersistedPanelCatalog(stateDir);
      const offlineHome = readOfflineHome(owner, persisted, { checkArchive: true });
      if (requireCleanUnbound) {
        if ((offlineHome.currentThreadId ?? null) !== null) {
          throw Object.assign(new Error("当前会话已绑定。"), { statusCode: 403, code: "DRAFT_ALREADY_BOUND" });
        }
        if (runPreWriteCleanCheck(() => hasHistoricalBindingForOwner(stateDir, owner, persisted) || preferences.hasSelectionFile(owner, null))) {
          throw Object.assign(new Error("当前会话已有历史绑定或配置。"), { statusCode: 409, code: "DRAFT_ALREADY_CONFIGURED" });
        }
      } else if ((threadId ?? null) !== (offlineHome.currentThreadId ?? null)) {
        throw Object.assign(new Error("当前会话已切换，请刷新后重试。"), { statusCode: 403 });
      }
      const cached = readCachedModelCatalog();
      const selection = preferences.saveSelection(owner, offlineHome.currentThreadId, patch, value =>
        validateSelection(cached || emptyCatalog, value, { changedKeys, scope: "session",
          boundModel: offlineHome.currentModel, defaults: offlineHome.defaults }));
      return { selection };
    });
    if (!bridgeCameOnline) return result;
  }
  throw Object.assign(new Error("Bridge 状态正在切换，请重试。"), { statusCode: 409, code: "PANEL_RETRYABLE" });
}

export function resetSidecarStateForTest() {
  ticketCache.clear();
  hardenedRoots.clear();
  cachedInstanceKey = "";
  cachedPrefsDir = "";
  cachedPrefs = null;
  onlineRetryAt.clear();
  draftStore.clearForTest();
}

async function probeManagementBridge(signal) {
  const daemon = readDaemonInfo();
  if (!daemon?.token || !isDaemonAlive(daemon)) return null;
  const health = await readBridgeHealth(daemon, signal, 1000).catch(() => null);
  return health && endpointId(readDaemonInfo()) === endpointId(daemon) ? { daemon, health } : null;
}

function bridgeStartupError(statusCode, code, message) {
  return Object.assign(new Error(message), { statusCode, code });
}

function checkManagementCapability(health) {
  if (health.capabilities?.sessionManagement !== true) {
    throw bridgeStartupError(409, "SESSION_MANAGEMENT_UNSUPPORTED", "当前 Bridge 不支持会话管理。");
  }
}

async function startManagementBridge(stateDir, flight) {
  const signal = AbortSignal.any([flight.controller.signal, AbortSignal.timeout(15_000)]);
  let spawnFailed = false;
  let childFailedExit = false;
  let reachable = await probeManagementBridge(signal);
  if (!signal.aborted && !reachable) {
    try {
      const cwd = readPersistedStartupCwd(stateDir);
      signal.throwIfAborted();
      const env = { ...process.env, CODEX_BRIDGE_STATE_DIR: stateDir };
      for (const key of Object.keys(env)) if (key.toUpperCase() === "ANTIGRAVITY_SIDECAR_UI_TOKEN") delete env[key];
      const child = spawn(process.execPath, [bridgeDaemon], {
        cwd, env,
        detached: true, stdio: "ignore", windowsHide: true,
      });
      flight.spawned = true;
      child.once("error", () => { spawnFailed = true; });
      // A lock-race loser exits cleanly with code 0 ("alreadyRunning": true) while the winning daemon
      // is still initializing Codex; only non-zero or signal-terminated exits indicate startup failure.
      child.once("exit", (code, exitSignal) => {
        if (code !== 0 || exitSignal !== null) childFailedExit = true;
      });
      child.unref();
    } catch {
      throw bridgeStartupError(503, "BRIDGE_START_FAILED", "无法启动本地 Bridge，请检查 Codex 和 Bridge 的配置后重试。");
    }
  }
  while (!signal.aborted) {
    if (reachable) {
      checkManagementCapability(reachable.health);
      if (reachable.health.ok === true) return reachable.daemon;
    }
    if (spawnFailed) throw bridgeStartupError(503, "BRIDGE_START_FAILED", "无法启动本地 Bridge，请检查 Codex 和 Bridge 的配置后重试。");
    if (childFailedExit) {
      const finalProbe = signal.aborted ? null : await probeManagementBridge(signal);
      if (signal.aborted) break;
      if (finalProbe) {
        checkManagementCapability(finalProbe.health);
        if (finalProbe.health.ok === true) return finalProbe.daemon;
      }
      throw bridgeStartupError(503, "BRIDGE_START_FAILED", "本地 Bridge 启动失败，请确认 Codex 可以运行后重试。");
    }
    await delay(150, undefined, { signal }).catch(() => {});
    reachable = signal.aborted ? null : await probeManagementBridge(signal);
  }
  throw bridgeStartupError(503, "BRIDGE_START_TIMEOUT", "等待本地 Bridge 就绪超时，请确认 Codex 可以启动后重试。");
}

function waitForManagementBridge(signal) {
  const cancellation = () => bridgeStartupError(503, "OP_CANCELLED", "会话操作已取消。");
  if (signal?.aborted) throw cancellation();
  const stateDir = path.resolve(getStateDir());
  let flight = bridgeStartups.get(stateDir);
  if (!flight || flight.controller.signal.aborted) {
    const controller = new AbortController();
    flight = { controller, waiters: 0 };
    const current = flight;
    flight.ready = startManagementBridge(stateDir, flight).finally(() => {
      if (bridgeStartups.get(stateDir) === current) bridgeStartups.delete(stateDir);
    });
    bridgeStartups.set(stateDir, flight);
  }
  flight.waiters++;
  let cancelled;
  return new Promise((resolve, reject) => {
    cancelled = () => reject(cancellation());
    signal?.addEventListener("abort", cancelled, { once: true });
    flight.ready.then(resolve, reject);
  }).finally(() => {
    signal?.removeEventListener("abort", cancelled);
    // A detached child may still be starting after its last caller disconnects.
    if (--flight.waiters === 0 && !flight.spawned) flight.controller.abort();
  });
}

function validateManagementArgs(action, args) {
  if (((action !== "reconcile" || args.threadId !== undefined) && !threadIdPattern.test(args.threadId ?? "")) ||
      (args.opId !== undefined && !threadIdPattern.test(args.opId)) ||
      (action === "unbind" && (!Number.isSafeInteger(args.bindingGen) || args.bindingGen < 1)) ||
      (action === "lease" && (!args.holderId || (args.leaseMs !== undefined &&
        (!Number.isSafeInteger(args.leaseMs) || args.leaseMs < 1000 || args.leaseMs > 300_000))))) {
    throw Object.assign(new Error("会话操作参数无效。"), { statusCode: 400 });
  }
}

async function manageSession(action, args, access) {
  if (access?.authorized !== true) throw Object.assign(new Error("缺少会话管理授权。"), { statusCode: 403 });
  const owner = access.fixedOwner || access.conversationId;
  if (args.ticket !== undefined) {
    verifyTicketOwner(args.ticket, owner);
    if (!isManagedHandle(args.ticket) && !hasPanelWriteClaim(args.ticket, "manage")) {
      throw Object.assign(new Error("此面板票据没有会话管理权限。"), { statusCode: 403 });
    }
  }
  const rawTicket = args.ticket !== undefined && !isManagedHandle(args.ticket);
  const shared = !rawTicket && !access.fixedOwner;
  const scopedAction = action === "unbind" || action === "lease";
  if (shared && scopedAction && (action === "lease" || !access.conversationAuthorized)) {
    throw Object.assign(new Error("此操作需要所属对话的管理凭据。"), { statusCode: 403 });
  }
  validateManagementArgs(action, args);
  const opId = args.opId ?? crypto.randomUUID();
  const { ticket: _ticket, history: _history, ...body } = args;
  if (action === "rename") body.name = validateAndNormalizeSessionName(body.name);
  if (!scopedAction && action !== "reconcile") body.opId = opId;
  const sharedAction = shared && !scopedAction;
  if (!sharedAction && !rawTicket && (!owner || !args.threadId)) {
    throw Object.assign(new Error("缺少所属对话的管理凭据。"), { statusCode: 403 });
  }

  let daemon;
  if (rawTicket) {
    const live = await probeManagementBridge(access.signal);
    if (!live?.health.ok) throw Object.assign(new Error("无法验证当前会话的管理凭据。"), { statusCode: 403 });
    checkManagementCapability(live.health);
    daemon = live.daemon;
  } else {
    try { daemon = await waitForManagementBridge(access.signal); }
    catch (error) {
      if (!scopedAction) Object.assign(error, { opId, outcome: "not_dispatched" });
      throw error;
    }
  }
  const bearer = `Bearer ${daemon.token}`;
  let ticket = rawTicket ? args.ticket : null;
  if (!sharedAction && !ticket) {
    const grant = await rawBridgePost(daemon, "/panel/manage-grant", { ownerConversationId: owner, threadId: args.threadId }, bearer, 4500, {}, access.signal);
    if (!grant.ok || !grant.payload?.ticket) throw Object.assign(new Error(grant.payload?.error || "无法签发会话管理凭据。"), { statusCode: grant.status || 503 });
    ticket = grant.payload.ticket;
  }
  const route = action === "reconcile" ? `/ops/${encodeURIComponent(opId)}/reconcile` : sharedAction ? "/manage/shared" : `/panel/${action}`;
  if (access.signal?.aborted) throw Object.assign(new Error("会话操作已在派发前取消。"), { statusCode: 503, code: "OP_CANCELLED", opId, outcome: "not_dispatched" });
  const res = await rawBridgePost(daemon, route, sharedAction ? { ...body, action } : body,
    sharedAction ? bearer : `Panel ${ticket}`, 30_000, sharedAction ? { "X-Management-Origin": "sidecar-shared" } : {}, access.signal);
  const tracksOperation = !["lease", "unbind"].includes(action);
  const hasOutcome = ["synced", "local_only", "failed", "unknown", "partial", "settled_unproven", "not_dispatched"].includes(res.payload?.outcome);
  if (res.ok && (tracksOperation ? hasOutcome && res.payload.opId === opId : typeof res.payload?.changed === "boolean")) return res.payload;
  const rejection = res.notSent || (!res.invalidBody && typeof res.payload?.error === "string" &&
    [400, 401, 403, 404, 409, 422].includes(res.status));
  const err = Object.assign(new Error(res.payload?.error || "会话操作结果暂不可用。"), {
    statusCode: res.status >= 400 ? res.status : (res.offline ? 503 : 502),
  });
  for (const key of ["opId", "outcome", "code", "descendants", "observedState", "stillBlocking"]) if (res.payload?.[key] !== undefined) err[key] = res.payload[key];
  if (tracksOperation && (!hasOutcome || res.payload.opId !== opId) && !rejection) {
    Object.assign(err, { opId, outcome: "unknown", stillBlocking: true });
  }
  throw err;
}

function panelManagementAccess(explicitTicket, access, { bridgeOffline = false, managementTicket = false } = {}) {
  const raw = explicitTicket !== undefined && !isManagedHandle(explicitTicket);
  const authorized = access?.authorized === true;
  const hosted = authorized && !raw;
  const owned = authorized && (raw ? managementTicket : Boolean(access.fixedOwner));
  const canManageBound = hosted && !access.fixedOwner;
  return { owned, history: canManageBound, canManageBound,
    canUnbind: owned || (canManageBound && access.conversationAuthorized === true),
    ...(bridgeOffline ? { bridgeOffline: true, canAutoStartBridge: hosted } : {}) };
}

function readLocalPanel(args, owner, sessionManagement) {
  const persisted = readPersistedPanelCatalog(getStateDir());
  const home = readOfflineHome(owner, persisted);
  return buildPanelState({ ...args, threadId: args.threadId === undefined ? home.currentThreadId : args.threadId }, {
    home, models: readCachedModelCatalog()?.models, sessionManagement,
    offlineCatalog: { persisted, owner, followBinding: args.threadId === undefined, unboundSelection: getPreferences().selection(owner, null) },
  });
}

const UNRECOVERABLE_USAGE_REASONS = new Set(["management_state_unavailable", "ambiguous_store"]);

function usageReverifyMessage(reason) {
  switch (reason) {
    case "config_changed": return "Codex 配置已变更，离线暂无法核实用量谱系。";
    case "backfill_incomplete": return "用量谱系尚未完成首次核实，需要启动 Bridge 完成回填。";
    case "store_reconcile_required": return "检测到 Codex 会话库变动，需要启动 Bridge 重新核对。";
    case "store_identity_mismatch": return "本地 Codex 会话库与上次记录不一致，离线暂无法核实用量。";
    case "state_override_mismatch": return "环境变量指向的 Codex 会话库与上次记录不一致，暂无法核实用量。";
    case "management_state_unavailable": return "本地会话管理数据库暂不可读，请检查状态目录后重试。";
    case "ambiguous_store": return "检测到多个冲突的本地会话库记录，暂无法自动核实用量。";
    default: return "离线暂无法核实用量谱系，需要启动 Bridge 完成核实。";
  }
}

async function readLivePanelOrUsage(name, args, owner, explicitTicket, managementAccess, live, { allowLocalRead, attempts, signal }) {
  let scope = { ...live.data, daemonInstanceId: live.data.daemonInstanceId || endpointId(live.daemon) };
  const globalRead = scope.globalReadSupported === true && Number.isInteger(scope.catalogRevision);
  if (!globalRead) {
    const options = { rootIds: scope.threadIds, liveStatusOverride: scope.liveStatus };
    let state;
    if (name === "read_usage") {
      state = await readUsage(await buildPanelState({}, { ...options, usagePaths: true }));
    } else {
      const reqTid = args.threadId === undefined ? scope.threadId : args.threadId;
      state = await buildPanelState(
        {
          threadId: reqTid,
          etag: args.etag,
          query: args.query,
          limit: args.limit,
          offset: args.offset,
          pageToken: args.pageToken,
        },
        { ...options, home: scope, models: readCachedModelCatalog()?.models }
      );
    }
    const recheck = await callLivePanel(owner, "scope", {}, { allowOffline: false, explicitTicket: live.ticket, signal });
    if (scope.daemonInstanceId !== (recheck.data.daemonInstanceId || endpointId(recheck.daemon))) throw instanceChanged();
    const latest = new Set(recheck.data.threadIds || []);
    if (scope.threadIds.some(id => !latest.has(id))) {
      throw Object.assign(new Error("监管会话归属已变更，请重新连接面板。"), { statusCode: 409 });
    }
    return state;
  }

  if (allowLocalRead && storeReadUnavailable(scope)) {
    return readLocalPanel(args, owner, panelManagementAccess(explicitTicket, undefined));
  }

  if (name === "read_usage" && scope.storeInstanceId && scope.backfillComplete !== true) {
    throw Object.assign(new Error("用量谱系正在回填，请稍候重试。"), { statusCode: 409, code: "PANEL_RETRYABLE" });
  }

  if (scope.storeInstanceId && !scope.codexMetaVersion) {
    if (name !== "read_usage") throw Object.assign(new Error("Codex 数据暂不可读，请重试。"), { statusCode: 409, code: "PANEL_RETRYABLE" });
    const state = await readUsage(await buildPanelState({}, { usagePaths: true, sessionCatalog: scope }));
    const latest = await callLivePanel(owner, "scope", {}, { allowOffline: false, explicitTicket: live.ticket, signal });
    if (scope.storeInstanceId !== latest.data.storeInstanceId || scope.localMgmtVersion !== latest.data.localMgmtVersion ||
        latest.data.backfillComplete !== true ||
        scope.daemonInstanceId !== (latest.data.daemonInstanceId || endpointId(latest.daemon))) {
      throw Object.assign(new Error("用量谱系正在更新，请重试。"), { statusCode: 409, code: "PANEL_RETRYABLE" });
    }
    return state;
  }
  if (scope.managementConfigured && !scope.storeInstanceId) {
    throw Object.assign(new Error("监管 Store 暂不可验证，请重试。"), { statusCode: 409, code: "PANEL_RETRYABLE" });
  }

  if (scope.storeInstanceId && scope.codexMetaVersion && Number.isInteger(scope.localMgmtVersion)) {
    const checkScope = async () => {
      const checked = await callLivePanel(owner, "scope", {}, { allowOffline: false, explicitTicket: live.ticket, signal });
      if (allowLocalRead && storeReadUnavailable(checked.data)) {
        throw Object.assign(new Error("会话目录暂不可核实。"), { code: "PANEL_STORE_UNAVAILABLE" });
      }
      return { ...checked.data, daemonInstanceId: checked.data.daemonInstanceId || endpointId(checked.daemon) };
    };
    let pass = 0;
    const result = readConsistentPanel(async () => {
      const current = pass++ === 0 ? scope : await checkScope();
      if (name === "read_usage" && current.storeInstanceId && current.backfillComplete !== true) {
        throw Object.assign(new Error("用量谱系正在回填，请稍候重试。"), { statusCode: 409, code: "PANEL_RETRYABLE" });
      }
      return { version: current, current };
    }, async ({ current }) => {
      const sessionManagement = panelManagementAccess(explicitTicket, managementAccess, current);
      const options = { liveStatusOverride: current.liveStatus, home: current, models: readCachedModelCatalog()?.models,
        sessionCatalog: current, sessionManagement };
      if (name === "read_usage") return readUsage(await buildPanelState({}, { ...options, usagePaths: true }));
      return buildPanelState({ ...args, threadId: args.threadId === undefined ? current.threadId : args.threadId, etag: pass === 1 && attempts === 2 ? args.etag : undefined }, options);
    }, async ({ current }) => {
      const latest = await checkScope();
      return scopeSig(current) === scopeSig(latest) && JSON.stringify(current.sessionMeta) === JSON.stringify(latest.sessionMeta) ? latest : {};
    }, { attempts });
    return allowLocalRead ? result.catch(error => {
      if (error.code !== "PANEL_STORE_UNAVAILABLE" && error.code !== "ENOENT") throw error;
      const bridgeOffline = error.code === "ENOENT";
      return readLocalPanel(args, owner, panelManagementAccess(explicitTicket, bridgeOffline ? managementAccess : undefined, { bridgeOffline }));
    }) : result;
  }

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const options = { liveStatusOverride: scope.liveStatus };
    let state;
    if (name === "read_usage") {
      state = await readUsage(await buildPanelState({}, { ...options, usagePaths: true }));
    } else {
      const reqTid = args.threadId === undefined ? scope.threadId : args.threadId;
      state = await buildPanelState(
        {
          threadId: reqTid,
          etag: attempt === 0 ? args.etag : undefined,
          query: args.query,
          limit: args.limit,
          offset: args.offset,
          pageToken: args.pageToken,
        },
        { ...options, home: scope, models: readCachedModelCatalog()?.models }
      );
    }
    const recheck = await callLivePanel(owner, "scope", {}, { allowOffline: true, explicitTicket: live.ticket, signal });
    if (recheck.offline) {
      throw Object.assign(new Error("面板状态正在更新，请稍候重试。"), { statusCode: 409, code: "PANEL_RETRYABLE" });
    }
    const latest = { ...recheck.data, daemonInstanceId: recheck.data.daemonInstanceId || endpointId(recheck.daemon) };
    if (scope.daemonInstanceId !== latest.daemonInstanceId || latest.globalReadSupported !== true ||
        !Number.isInteger(latest.catalogRevision)) throw instanceChanged();
    const changed = name === "read_usage"
      ? latest.catalogRevision !== scope.catalogRevision
      : scopeSig(latest) !== scopeSig(scope);
    if (!changed) return state;
    if (attempt === attempts - 1) {
      throw Object.assign(new Error("面板状态正在更新，请稍候重试。"), { statusCode: 409, code: "PANEL_RETRYABLE" });
    }
    scope = latest;
  }
}

async function readPanelScope(owner, explicitTicket, { allowOffline = false, allowLocalRead = false, signal } = {}) {
  try { return await callLivePanel(owner, "scope", {}, { allowOffline, explicitTicket, signal }); }
  catch (error) {
    if (!allowLocalRead || error.code !== "PANEL_STORE_UNAVAILABLE") throw error;
    return { localOnly: true };
  }
}

export async function handleSidecarTool({ name, args = {}, conversationId = "", managementAccess, httpAuth, draftDeps } = {}) {
  const schema = Object.hasOwn(TOOL_SCHEMAS, name) ? TOOL_SCHEMAS[name] : null;
  if (!schema) {
    throw Object.assign(new Error(`未知的面板操作：${name}`), { statusCode: 400 });
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw Object.assign(new Error("面板请求参数无效。"), { statusCode: 400 });
  }
  for (const reqKey of schema.required) {
    if (!Object.hasOwn(args, reqKey)) {
      throw Object.assign(new Error("面板请求参数无效。"), { statusCode: 400 });
    }
  }
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(schema.fields, key) || (value !== undefined && !matchesType(value, schema.fields[key]))) {
      throw Object.assign(new Error("面板请求参数无效。"), { statusCode: 400 });
    }
  }
  if (sessionTools.has(name)) return manageSession(sessionTools.get(name), args, managementAccess);
  const owner = typeof conversationId === "string" && conversationId.trim() ? conversationId.trim() : null;
  const explicitTicket = args.ticket;
  const rawWrite = writeTools.has(name) && explicitTicket !== undefined && !isManagedHandle(explicitTicket);
  if (rawWrite && !hasPanelWriteClaim(explicitTicket, "manage") && !hasPanelWriteClaim(explicitTicket, "preferences")) {
    throw Object.assign(new Error("此面板票据没有写入权限。"), { statusCode: 403 });
  }
  if (args.patch && Object.hasOwn(args.patch, "serviceTier") && !isValidServiceTierString(args.patch.serviceTier)) {
    throw Object.assign(new Error("速度档位格式无效。"), { statusCode: 400 });
  }

  const isDraftTool = name === "read_draft" || name === "save_draft" || name === "apply_draft";
  if (isDraftTool && httpAuth?.fixedOwner) {
    throw Object.assign(new Error("固定对话模式不支持草稿预选。"), { statusCode: 403 });
  }

  if (name === "read_draft" || name === "save_draft") {
    if (owner) {
      throw Object.assign(new Error("当前会话已开始，请直接使用当前会话配置。"), { statusCode: 400 });
    }
    const draftAuthOk = name === "save_draft" ? httpAuth?.writeAuthorized === true : httpAuth?.readAuthorized === true;
    if (!draftAuthOk || httpAuth?.fixedOwner) {
      throw Object.assign(new Error("请先授权监管面板。"), { statusCode: 403 });
    }
    if (name === "read_draft") {
      const workspaceKey = normalizeWorkspaceKey(args.workspaceUris);
      const daemon = readDaemonInfo();
      const daemonOnline = isDaemonAlive(daemon);
      const daemonInstanceId = daemonOnline ? endpointId(daemon) : null;
      if (!workspaceKey) {
        return { supported: false, selection: {}, expiresAt: null, daemonOnline, daemonInstanceId };
      }
      const entry = draftStore.get(workspaceKey);
      return {
        supported: true,
        selection: entry?.selection || {},
        expiresAt: entry?.expiresAt ?? null,
        daemonOnline,
        daemonInstanceId,
      };
    }
    if (!isValidDraftPatch(args.patch)) {
      throw Object.assign(new Error("草稿预选格式无效。"), { statusCode: 400 });
    }
    const workspaceKey = normalizeWorkspaceKey(args.workspaceUris);
    if (!workspaceKey) {
      throw Object.assign(new Error("当前无工作区，暂不支持草稿会话预选。"), { statusCode: 400 });
    }
    const isNonDefaultTier = val => typeof val === "string" && val.length > 0 && normalizeServiceTierForModel(val) !== "default";
    let fetchedHealth = false;
    let health = null;
    let fetchedLiveCatalog = false;
    let cachedLiveCatalog = null;
    let currentDefaults = getPreferences().settings();
    let requestDaemon = readDaemonInfo();
    const ensureDraftValidationContext = async (merged, hasNonEmptySelection) => {
      if (!isDaemonAlive(requestDaemon)) {
        return { catalog: readCachedModelCatalog(), currentDefaults };
      }
      if (!fetchedHealth) {
        fetchedHealth = true;
        try {
          health = await readBridgeHealth(requestDaemon, undefined, 4000);
        } catch (err) {
          if (err?.code === "PANEL_RETRYABLE") throw err;
          if (isDaemonAlive(requestDaemon) && !isDefinitelyNotSent(err)) {
            throw Object.assign(new Error("无法读取 Bridge 能力。"), { statusCode: 503, code: "PANEL_RETRYABLE" });
          }
        }
        if (health && endpointId(readDaemonInfo()) !== endpointId(requestDaemon)) throw instanceChanged();
      }
      if (health) {
        if (health.capabilities?.serviceTier !== true && (isNonDefaultTier(merged.serviceTier) || isNonDefaultTier(args.patch.serviceTier))) {
          throw Object.assign(new Error("当前 Bridge 不支持速度档位，请重启升级 Bridge。"), { statusCode: 409 });
        }
        if (health.capabilities?.globalPreferences === true) {
          if (hasNonEmptySelection && !fetchedLiveCatalog) {
            fetchedLiveCatalog = true;
            const liveCatalog = await fetchOnlineGlobalCatalog(requestDaemon, health);
            cachedLiveCatalog = liveCatalog && !liveCatalog.offline ? liveCatalog : readCachedModelCatalog();
            const liveSettings = await callGlobalBridge("settings", {}, { allowOffline: true, requestDaemon, health });
            if (!liveSettings.offline) currentDefaults = liveSettings.data;
          }
          return { catalog: hasNonEmptySelection ? cachedLiveCatalog : null, currentDefaults };
        }
      }
      return { catalog: readCachedModelCatalog(), currentDefaults };
    };
    const changedKeys = Object.keys(args.patch);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const existing = draftStore.get(workspaceKey);
      const baseRevision = existing?.revision ?? null;
      const merged = { ...(existing?.selection || {}), ...args.patch };
      const hasNonEmptySelection = DRAFT_SELECTION_KEYS.some(key => typeof merged[key] === "string" && merged[key].length > 0);
      const { catalog, currentDefaults: defaultsForCheck } = await ensureDraftValidationContext(merged, hasNonEmptySelection);
      const effectiveCatalog = catalog || emptyCatalog;
      if (hasNonEmptySelection && effectiveCatalog.models.length === 0) {
        throw Object.assign(new Error("模型列表暂不可用，请待目录加载后重试。"), { statusCode: 503 });
      }
      const normalized = validateSelection(effectiveCatalog, merged, {
        changedKeys,
        scope: "session",
        boundModel: null,
        defaults: defaultsForCheck,
      });
      try {
        const saved = draftStore.set(workspaceKey, normalized, { expectedRevision: baseRevision });
        return {
          selection: saved.selection,
          active: saved.active,
          expiresAt: saved.expiresAt ?? null,
          revision: saved.revision ?? null,
        };
      } catch (err) {
        if (err?.revisionConflict === true && attempt === 0) continue;
        throw err;
      }
    }
  }

  if (name === "connect_panel") {
    if (explicitTicket !== undefined) {
      verifyTicketOwner(explicitTicket, owner);
      if (!isManagedHandle(explicitTicket)) {
        const verified = await callLiveWithExplicitTicket(explicitTicket, "scope", {}, { allowOffline: false });
        return { ticket: explicitTicket, threadId: verified.data.threadId ?? verified.data.currentThreadId ?? null };
      }
    }
    if (!owner) return { ticket: null, threadId: null };
    const live = await readPanelScope(owner, undefined, { allowOffline: true, allowLocalRead: true });
    const pendingFlag = !httpAuth?.fixedOwner && draftStore.hasPending() ? { hasPendingDraft: true } : {};
    if (!live.offline && !live.localOnly) {
      const scope = live.data;
      return {
        ticket: `sidecar:${owner}`,
        threadId: scope.storeInstanceId ? (scope.currentThreadId ?? null) : (scope.threadId ?? scope.currentThreadId ?? null),
        ...pendingFlag,
      };
    }
    const catalog = readPersistedPanelCatalog(getStateDir());
    const { currentThreadId } = readOfflineHome(owner, catalog, { checkArchive: true });
    return { ticket: `sidecar:${owner}`, threadId: currentThreadId, ...(live.offline ? { offline: true } : {}), ...pendingFlag };
  }

  // Non-connect tools validate ticket if provided, and require either a ticket, an owner, or hosted draft authorization.
  const isHostedDraftRead = !owner && explicitTicket === undefined && !httpAuth?.fixedOwner && httpAuth?.readAuthorized === true;
  const isHostedDraftWrite = !owner && explicitTicket === undefined && !httpAuth?.fixedOwner && httpAuth?.writeAuthorized === true;
  const draftAllowedRead = name === "model_catalog" || name === "read_settings" || name === "check_updates";
  const draftAllowedWrite = name === "save_settings";
  if (explicitTicket !== undefined) {
    verifyTicketOwner(explicitTicket, owner);
  } else if (!owner) {
    const draftOk = (draftAllowedRead && isHostedDraftRead) || (draftAllowedWrite && isHostedDraftWrite);
    if (!draftOk) {
      throw Object.assign(new Error("请先授权监管面板。"), { statusCode: 403 });
    }
  }

  if (name === "apply_draft") {
    if (!owner || rawWrite || httpAuth?.fixedOwner || httpAuth?.writeAuthorized !== true) {
      throw Object.assign(new Error("请先授权监管面板。"), { statusCode: 403 });
    }
    const workspaceKey = normalizeWorkspaceKey(args.workspaceUris);
    if (!workspaceKey) return { status: "skipped", reason: "no_workspace" };
    if (!draftStore.get(workspaceKey)) return { status: "noop", reason: "no_draft" };
    const fetchMeta = typeof draftDeps?.fetchConversationMeta === "function" ? draftDeps.fetchConversationMeta : fetchConversationMeta;
    const nowFn = typeof draftDeps?.now === "function" ? draftDeps.now : Date.now;
    const meta = await fetchMeta({
      lsAddress: draftDeps?.lsAddress ?? process.env.ANTIGRAVITY_LS_ADDRESS,
      csrfToken: draftDeps?.csrfToken ?? process.env.ANTIGRAVITY_CSRF_TOKEN,
      conversationId: owner,
      timeoutMs: 1500,
    });
    if (!meta?.ok) return { status: "skipped", reason: "ls_unavailable" };
    const latestEntry = draftStore.get(workspaceKey);
    if (!latestEntry) return { status: "noop", reason: "no_draft" };
    if (meta.parentConversationId || (meta.rootConversationId && meta.rootConversationId !== owner)) {
      return { status: "skipped", reason: "not_root_conversation" };
    }
    if (!isFreshRootConversation(meta, latestEntry.updatedAt, nowFn(), owner)) {
      return { status: "skipped", reason: "stale_or_existing_conversation" };
    }
    const claimed = draftStore.tryClaim(workspaceKey, owner);
    if (!claimed.ok) {
      return { status: claimed.reason === "no_draft" ? "noop" : claimed.reason, reason: claimed.reason };
    }
    try {
      if (!isFreshRootConversation(meta, claimed.entry.updatedAt, nowFn(), owner)) {
        draftStore.finishClaim(workspaceKey, owner, claimed.entry.revision, "release");
        return { status: "skipped", reason: "stale_or_existing_conversation" };
      }
      const saved = await saveSessionForOwner(owner, null, claimed.entry.selection, { explicitTicket, requireCleanUnbound: true });
      draftStore.finishClaim(workspaceKey, owner, claimed.entry.revision, "consume");
      return { status: "applied", selection: saved.selection };
    } catch (err) {
      if (err?.code === "DRAFT_ALREADY_BOUND" || (err?.statusCode === 403 && typeof err?.message === "string" && err.message.includes("当前会话已切换"))) {
        draftStore.finishClaim(workspaceKey, owner, claimed.entry.revision, "consume");
        return {
          status: "already_bound",
          selection: claimed.entry.selection,
          message: "首轮已按默认启动，草稿预选未覆盖当前会话，可在此调整下一轮。",
        };
      }
      if (err?.code === "DRAFT_ALREADY_CONFIGURED") {
        draftStore.finishClaim(workspaceKey, owner, claimed.entry.revision, "consume");
        return { status: "skipped", reason: "already_configured" };
      }
      if (err?.code === "PANEL_RETRYABLE" || err?.statusCode === 503 || err?.notSent === true) {
        draftStore.finishClaim(workspaceKey, owner, claimed.entry.revision, "release");
        return { status: "retryable", error: err.message };
      }
      if (err?.statusCode === 400 || err?.statusCode === 409) {
        draftStore.finishClaim(workspaceKey, owner, claimed.entry.revision, "consume");
        return { status: "rejected", message: `草稿预选已失效（${err.message}），请重新选择。` };
      }
      draftStore.finishClaim(workspaceKey, owner, claimed.entry.revision, "consume");
      return { status: "unknown", message: "草稿预选同步结果未确认，请检查当前会话配置。" };
    }
  }

  if (name === "verify_usage") {
    const canStart = managementAccess?.authorized === true && Boolean(owner) &&
      (explicitTicket === undefined || isManagedHandle(explicitTicket));
    if (!canStart) {
      throw Object.assign(new Error("缺少启动 Bridge 核实用量的权限。"), { statusCode: 403 });
    }
    await waitForManagementBridge(managementAccess.signal);
    const deadline = Date.now() + 5000;
    while (true) {
      if (managementAccess.signal?.aborted) {
        throw bridgeStartupError(503, "OP_CANCELLED", "核实用量已取消。");
      }
      try {
        const live = await readPanelScope(owner, explicitTicket, { allowOffline: false, allowLocalRead: false, signal: managementAccess.signal });
        return await readLivePanelOrUsage("read_usage", args, owner, explicitTicket, managementAccess, live, {
          allowLocalRead: false,
          attempts: 2,
          signal: managementAccess.signal,
        });
      } catch (err) {
        if (err?.code !== "PANEL_RETRYABLE") throw err;
        if (Date.now() >= deadline) {
          throw Object.assign(new Error("Bridge 已启动，但 Codex 会话库暂未完成核实，请检查 Codex 状态后重试。"), {
            statusCode: 409,
            code: "USAGE_REVERIFY_REQUIRED",
            reason: "bridge_store_unverified",
            canAutoStartBridge: false,
          });
        }
        await delay(350, undefined, { signal: managementAccess.signal }).catch(() => {
          throw bridgeStartupError(503, "OP_CANCELLED", "核实用量已取消。");
        });
      }
    }
  }

  if (name === "read_panel" || name === "read_usage") {
    if (args.limit !== undefined && (!Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > 100)) {
      throw Object.assign(new Error("面板分页参数无效。"), { statusCode: 400 });
    }
    if (args.offset !== undefined && (!Number.isSafeInteger(args.offset) || args.offset < 0)) {
      throw Object.assign(new Error("面板偏移参数无效。"), { statusCode: 400 });
    }
    const hostedRead = Boolean(owner) && (explicitTicket === undefined || isManagedHandle(explicitTicket));
    const allowLocalRead = name === "read_panel" && hostedRead;
    const readScope = () => readPanelScope(owner, explicitTicket, { allowOffline: hostedRead, allowLocalRead });
    let live, attempts = 2;
    try { live = await readScope(); }
    catch (error) {
      if (error.code !== "PANEL_RETRYABLE") throw error;
      attempts = 1;
      live = await readScope();
    }
    if (live.localOnly) return readLocalPanel(args, owner, panelManagementAccess(explicitTicket, undefined));
    if (live.offline) {
      if (!owner) throw Object.assign(new Error("监管 Bridge 未启动。"), { statusCode: 503, code: "ENOENT" });
      if (name === "read_usage") {
        const sessionCatalog = readPersistedUsageLineage(getStateDir());
        if (sessionCatalog?.usageProofUnavailable) {
          if (sessionCatalog.transient) {
            throw Object.assign(new Error("用量谱系暂不可核实，请重试。"), { statusCode: 409, code: "PANEL_RETRYABLE" });
          }
          const reason = sessionCatalog.reason || "config_changed";
          const canAutoStartBridge = managementAccess?.authorized === true && hostedRead &&
            !UNRECOVERABLE_USAGE_REASONS.has(reason);
          throw Object.assign(new Error(usageReverifyMessage(reason)), {
            statusCode: 409,
            code: "USAGE_REVERIFY_REQUIRED",
            reason,
            canAutoStartBridge,
          });
        }
        return readUsage(await buildPanelState({}, { usagePaths: true, sessionCatalog }));
      }
      return readLocalPanel(args, owner, panelManagementAccess(explicitTicket, managementAccess, { bridgeOffline: true }));
    }

    return readLivePanelOrUsage(name, args, owner, explicitTicket, managementAccess, live, { allowLocalRead, attempts });
  }

  if (name === "model_catalog") {
    const requestDaemon = readDaemonInfo();
    if (!isDaemonAlive(requestDaemon)) return offlineModelCatalog();
    const id = endpointId(requestDaemon);
    if (Date.now() < (onlineRetryAt.get(id) || 0)) {
      throw Object.assign(new Error("模型目录刷新失败，请稍后重试。"), { statusCode: 503 });
    }
    try {
      const isGlobalDraft = !owner && explicitTicket === undefined;
      const catalog = isGlobalDraft
        ? await fetchOnlineGlobalCatalog(requestDaemon)
        : await fetchOnlineCatalog(owner, explicitTicket, requestDaemon);
      if (catalog?.legacyBridge) {
        return {
          ...offlineModelCatalog(),
          legacyBridge: true,
          daemonInstanceId: endpointId(requestDaemon),
          bridgeSupportsServiceTier: catalog.bridgeSupportsServiceTier,
        };
      }
      if (catalog) return catalog;
      onlineRetryAt.set(id, Date.now() + CATALOG_RETRY_MS);
      return offlineModelCatalog();
    } catch (err) {
      if (err.code !== "PANEL_RETRYABLE" && ![401, 403].includes(err.statusCode)) onlineRetryAt.set(id, Date.now() + CATALOG_RETRY_MS);
      throw err;
    }
  }

  if (name === "read_settings" || name === "save_settings") {
    const isWrite = name === "save_settings";
    const { patch } = args;
    const isGlobalDraft = !owner && explicitTicket === undefined;
    const cameOnline = new Error("Bridge 已上线");
    for (let attempt = 0; attempt < 2; attempt++) {
      const live = isGlobalDraft
        ? await callGlobalBridge("settings", isWrite ? { patch } : {}, { allowOffline: true, isWrite })
        : await callLivePanel(owner, "settings", isWrite ? { patch } : {}, {
            allowOffline: Boolean(owner) && !rawWrite, isWrite, explicitTicket,
          });
      if (!live.offline) return live.data;
      const preferences = getPreferences();
      if (!isWrite) return preferences.settings();
      try {
        return await preferences.saveSettings(patch, value => {
          if (isDaemonAlive(readDaemonInfo())) throw cameOnline;
          return validateSelection(readCachedModelCatalog() || emptyCatalog, value,
            { changedKeys: Object.keys(patch), scope: "global" });
        });
      } catch (err) {
        if (err !== cameOnline) throw err;
      }
    }
    throw Object.assign(new Error("Bridge 状态正在切换，请重试。"), { statusCode: 409 });
  }

  if (name === "save_session") {
    return saveSessionForOwner(owner, args.threadId, args.patch, { explicitTicket });
  }

  if (name === "check_updates") {
    const isGlobalDraft = !owner && explicitTicket === undefined;
    const live = isGlobalDraft
      ? await callGlobalBridge("settings", {}, { allowOffline: true })
      : await callLivePanel(owner, "settings", {}, { allowOffline: Boolean(owner), explicitTicket });
    const ignoredVersion = !live.offline
      ? (live.data?.ignoredUpdateVersion || "")
      : (getPreferences().settings().ignoredUpdateVersion || "");
    return checkUpdate({ force: Boolean(args.force), ignoredVersion, includeRelease: true });
  }

  throw Object.assign(new Error("未找到此面板操作。"), { statusCode: 404 });
}

function safeEqualStr(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

export function createConvSigner(secret = crypto.randomBytes(32)) {
  const sign = (convId) => {
    const payload = Buffer.from(convId, "utf8").toString("base64url");
    const sig = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
    return `${payload}.${sig}`;
  };
  const verify = (token, expectedConvId) => {
    if (typeof token !== "string" || typeof expectedConvId !== "string" || !expectedConvId) return false;
    const dot = token.indexOf(".");
    if (dot <= 0) return false;
    const payload = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const expectedSig = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
    if (!safeEqualStr(sig, expectedSig)) return false;
    try {
      return Buffer.from(payload, "base64url").toString("utf8") === expectedConvId;
    } catch {
      return false;
    }
  };
  return { sign, verify };
}

export function resolveSidecarConversationId(trustedConfigConv, requestConv, { convToken, verifyConvToken } = {}) {
  const trusted = typeof trustedConfigConv === "string" ? trustedConfigConv.trim() : "";
  if (requestConv !== undefined && typeof requestConv !== "string") {
    throw Object.assign(new Error("对话标识格式无效。"), { statusCode: 400 });
  }
  const requested = typeof requestConv === "string" ? requestConv.trim() : "";
  if (trusted) {
    if (requested && requested !== trusted) {
      throw Object.assign(new Error("对话上下文不匹配。"), { statusCode: 403 });
    }
    return trusted;
  }
  if (!requested) return "";
  if (!CONVERSATION_ID_RE.test(requested)) {
    throw Object.assign(new Error("对话标识格式无效。"), { statusCode: 400 });
  }
  // A presented convToken must match the claimed conversation. The host-gateway X-Sidecar-Token (checked before this
  // handler) is the platform's only per-request credential, so a missing convToken falls back to it with format validation.
  if (convToken !== undefined && convToken !== "") {
    if (typeof verifyConvToken !== "function" || !verifyConvToken(convToken, requested)) {
      throw Object.assign(new Error("对话凭证无效或与目标对话不匹配。"), { statusCode: 403 });
    }
  }
  return requested;
}

export function createApiToolHandler({ trustedConversationId = "", verifyConvToken, enforceHttpAuthorization = false, draftDeps } = {}) {
  return async function handleApiTool(data, credentials = {}) {
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return { status: 400, body: { isError: true, error: "面板请求参数无效。" } };
    }
    try {
      if (writeTools.has(data.name) && enforceHttpAuthorization && !credentials.writeAuthorized) {
        throw Object.assign(new Error("缺少 Sidecar 写入授权。"), { statusCode: 403 });
      }
      if (enforceHttpAuthorization && !writeTools.has(data.name) && !credentials.readAuthorized) {
        throw Object.assign(new Error("缺少 Sidecar 读取授权。"), { statusCode: 401 });
      }
      const conversationId = resolveSidecarConversationId(trustedConversationId, data.conversationId, {
        convToken: data.convToken,
        verifyConvToken,
      });
      const rawArgs = Object.hasOwn(data, "args") ? data.args : {};
      const result = await handleSidecarTool({
        name: data.name,
        args: rawArgs,
        conversationId,
        managementAccess: { authorized: credentials.writeAuthorized === true, fixedOwner: trustedConversationId.trim(), conversationId,
          conversationAuthorized: Boolean(verifyConvToken?.(data.convToken, conversationId)), signal: credentials.signal },
        httpAuth: {
          enforced: enforceHttpAuthorization,
          readAuthorized: credentials.readAuthorized === true,
          writeAuthorized: credentials.writeAuthorized === true,
          fixedOwner: trustedConversationId.trim(),
        },
        draftDeps,
      });
      return { status: 200, body: { result } };
    } catch (err) {
      const status = Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600
        ? err.statusCode
        : 500;
      return {
        status,
        body: {
          isError: true,
          error: err?.message || "面板请求失败。",
          ...(typeof err?.code === "string" && err.code ? { code: err.code } : {}),
          ...Object.fromEntries(["opId", "outcome", "descendants", "observedState", "stillBlocking", "reason", "canAutoStartBridge"].filter(key => err?.[key] !== undefined).map(key => [key, err[key]])),
        },
      };
    }
  };
}

let cachedMarkdownItJs = null;
function getMarkdownItJs() {
  if (cachedMarkdownItJs === null) {
    cachedMarkdownItJs = gunzipSync(fs.readFileSync(path.join(vendorDir, "markdown-it-15.0.3.js.gz"))).toString("utf8");
  }
  return cachedMarkdownItJs;
}

const sessionNameScript = `(function(){const validateAndNormalizeSessionName = ${validateAndNormalizeSessionName.toString()};\nglobalThis.codexSessionName = { validateAndNormalizeSessionName };})();\n`;
function getSessionNameScript() {
  return sessionNameScript;
}

export function renderSidecarHtml({ convToken = "" } = {}) {
  const rawHtml = fs.readFileSync(path.join(__dirname, "index.html"), "utf8");
  const metaTag = convToken
    ? `<meta name="cs-conv-token" content="${convToken.replace(/"/g, "&quot;")}">\n  `
    : "";
  const scriptTags = [
    '<script src="/preload.js"></script>',
    '<script src="/vendor/markdown-it.js"></script>',
    '<script src="/reply.js"></script>',
    '<script src="/service-tier-ui.js"></script>',
    '<script src="/session-name.js"></script>',
    '<script src="/app.js"></script>',
    '<script src="/controls.js"></script>',
    '<script src="/view.js"></script>',
    '<script src="/transport.js"></script>',
  ].join("\n  ");
  return rawHtml
    .replace("<style><!-- STYLES --></style>", `${metaTag}<link rel="stylesheet" href="/styles.css">`)
    .replaceAll("<!-- VERSION -->", () => "v" + pluginVersion)
    .replace("<!-- REPOSITORY -->", () => repositoryUrl)
    .replace("<script><!-- SCRIPTS --></script>", () => scriptTags);
}

function loadPreloadJs() {
  const candidates = [
    path.join(os.homedir(), ".gemini", "antigravity", "lib", "node_modules", "sidecar_sdk", "preload.js"),
  ];
  for (const file of candidates) {
    try {
      if (fs.existsSync(file)) return fs.readFileSync(file, "utf8");
    } catch {}
  }
  return "";
}

async function startServer() {
  const portStr = process.env.ANTIGRAVITY_SIDECAR_WEB_PORT;
  const port = parseInt(String(portStr || ""), 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Missing or invalid ANTIGRAVITY_SIDECAR_WEB_PORT.");
  }
  const uiToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || "";
  const trustedConversationId = (process.env.ANTIGRAVITY_CONVERSATION_ID || "").trim();
  const convSigner = createConvSigner();
  const preloadJs = loadPreloadJs();

  // Warm markdown-it decompression once on sidecar startup
  getMarkdownItJs();

  const staticRoutes = new Map([
    ["/styles.css", [path.join(__dirname, "styles.css"), "text/css; charset=utf-8"]],
    ["/mascot.png", [path.resolve(__dirname, "../../assets/mascot.png"), "image/png"]],
    ["/reply.js", [path.join(__dirname, "reply.js"), "application/javascript; charset=utf-8"]],
    ["/service-tier-ui.js", [path.join(__dirname, "service-tier-ui.js"), "application/javascript; charset=utf-8"]],
    ["/session-name.mjs", [path.resolve(__dirname, "../../lib/session-name.mjs"), "application/javascript; charset=utf-8"]],
    ["/app.js", [path.join(__dirname, "app.js"), "application/javascript; charset=utf-8"]],
    ["/controls.js", [path.join(__dirname, "controls.js"), "application/javascript; charset=utf-8"]],
    ["/view.js", [path.join(__dirname, "view.js"), "application/javascript; charset=utf-8"]],
    ["/transport.js", [path.join(__dirname, "transport.js"), "application/javascript; charset=utf-8"]],
  ]);

  const validateUiToken = (req, url) => {
    if (!uiToken) return true;
    const provided = req.headers["x-sidecar-token"] || url.searchParams.get("token") || "";
    return safeEqualStr(String(provided), uiToken);
  };
  const authorizeUiWrite = req => Boolean(uiToken) && safeEqualStr(req.headers["x-sidecar-token"], uiToken);

  const handleApiTool = createApiToolHandler({
    trustedConversationId,
    verifyConvToken: convSigner.verify,
    enforceHttpAuthorization: true,
  });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);

    if (req.method === "GET" && url.pathname === "/") {
      const urlConv = (url.searchParams.get("conversationId") || "").trim();
      const targetConv = trustedConversationId || urlConv;
      let convToken = "";
      if (authorizeUiWrite(req) && targetConv && CONVERSATION_ID_RE.test(targetConv)) {
        convToken = convSigner.sign(targetConv);
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", ...NO_STORE });
      res.end(renderSidecarHtml({ convToken }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/preload.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", ...NO_STORE });
      res.end(preloadJs);
      return;
    }

    if (req.method === "GET" && url.pathname === "/vendor/markdown-it.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", ...NO_STORE });
      res.end(getMarkdownItJs());
      return;
    }

    if (req.method === "GET" && url.pathname === "/session-name.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", ...NO_STORE });
      res.end(getSessionNameScript());
      return;
    }

    if (req.method === "GET" && staticRoutes.has(url.pathname)) {
      const [filePath, contentType] = staticRoutes.get(url.pathname);
      try {
        const body = fs.readFileSync(filePath);
        res.writeHead(200, { "Content-Type": contentType, ...NO_STORE });
        res.end(body);
      } catch (err) {
        if (err && err.code === "ENOENT") {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", ...NO_STORE });
          res.end("Not Found");
        } else {
          console.error(`[codex-panel] failed to read static asset ${url.pathname}:`, err?.message || err);
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8", ...NO_STORE });
          res.end("Internal Server Error");
        }
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/_sidecar/get-conversation-metadata") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...NO_STORE });
      res.end("{}");
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/tool") {
      const abort = new AbortController();
      const disconnected = () => abort.abort();
      res.once("close", disconnected);
      let body = "";
      let tooLarge = false;
      req.on("data", chunk => {
        body += chunk;
        if (body.length > 512 * 1024) {
          tooLarge = true;
          req.destroy();
        }
      });
      req.on("end", async () => {
        if (tooLarge) return;
        let parsed;
        try {
          parsed = body ? JSON.parse(body) : {};
        } catch {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...NO_STORE });
          res.end(JSON.stringify({ isError: true, error: "请求体不是有效 JSON。" }));
          return;
        }
        const { status, body: respBody } = await handleApiTool(parsed, {
          readAuthorized: validateUiToken(req, url), writeAuthorized: authorizeUiWrite(req), signal: abort.signal,
        });
        if (res.destroyed) return;
        res.off("close", disconnected);
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...NO_STORE });
        res.end(JSON.stringify(respBody));
      });
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", ...NO_STORE });
    res.end("Not found");
  });

  await new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      console.log(`[sidecar] listening on 127.0.0.1:${server.address().port}`);
      resolve(server);
    });
  });
}

if (process.argv[1] && pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url) {
  startServer().catch((err) => {
    console.error("[codex-supervisor sidecar] fatal:", err);
    process.exit(1);
  });
}
