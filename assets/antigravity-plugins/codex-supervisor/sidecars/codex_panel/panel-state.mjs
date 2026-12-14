// Read-only indexes and timelines for the supervisor panel.
import { fallbackDisplayName, isValidServiceTierString, normalizeServiceTierForModel } from "../../lib/service-tier.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readOfflineCodexRows } from "../../lib/codex-store.mjs";
import {
  cleanPathPrefix,
  formatSubagentLabels,
  normalizeProjectInfo,
  parseSessionSource,
} from "../../skills/codex-supervisor/scripts/session-source.mjs";

const MAX_ROOT_SESSIONS = 40;
const MAX_PAGE_SIZE = 100;
const MAX_PAGE_SNAPSHOTS = 8;
const PAGE_SNAPSHOT_TTL_MS = 5 * 60 * 1000;
const SQLITE_BATCH_SIZE = 100;
const MAX_SUBAGENT_DEPTH = 8;
const THREAD_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const pageSnapshots = new Map(); // token -> { query, orderedIds, createdAt }

function getRuntimePaths() {
  const stateDir = process.env.CODEX_BRIDGE_STATE_DIR || process.env.CODEX_SUPERVISOR_STATE_DIR || path.join(os.homedir(), ".gemini", "cache", "codex-supervisor");
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  return {
    logsDir: path.join(stateDir, "logs"),
    exclusionsFile: path.join(stateDir, "excluded-threads.json"),
    sessionIndex: path.join(codexHome, "session_index.jsonl"),
    stateDb: process.env.CODEX_STATE_DB || path.join(codexHome, "state_5.sqlite"),
  };
}

function loadDiskExclusions(exclusionsFile) {
  const map = new Map();
  try {
    const entry = fs.lstatSync(exclusionsFile, { throwIfNoEntry: false });
    if (!entry || !entry.isFile()) return map;
    const raw = JSON.parse(fs.readFileSync(exclusionsFile, "utf8").replace(/^\uFEFF/, ""));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return map;
    for (const [tid, rec] of Object.entries(raw)) {
      if (!THREAD_ID_RE.test(tid)) continue;
      if (rec?.kind !== "ignored" && rec?.kind !== "unattached_subagent") continue;
      map.set(tid, { kind: rec.kind, sourceVerified: true });
    }
  } catch {}
  return map;
}

function pruneExpiredPageSnapshots(nowMs) {
  for (const [tok, snap] of pageSnapshots.entries()) {
    if (nowMs < snap.createdAt || nowMs - snap.createdAt > PAGE_SNAPSHOT_TTL_MS) pageSnapshots.delete(tok);
  }
}

function getValidPageSnapshot(token, query, nowMs) {
  pruneExpiredPageSnapshots(nowMs);
  if (!token || !pageSnapshots.has(token)) return null;
  const snap = pageSnapshots.get(token);
  if (snap.query !== query) return null;
  // Refresh LRU order
  pageSnapshots.delete(token);
  pageSnapshots.set(token, snap);
  return snap;
}

function arraysEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function createPageSnapshot(query, orderedIds, nowMs) {
  pruneExpiredPageSnapshots(nowMs);
  for (const [existingToken, existingSnap] of pageSnapshots.entries()) {
    if (existingSnap.query === query && arraysEqual(existingSnap.orderedIds, orderedIds)) {
      pageSnapshots.delete(existingToken);
      pageSnapshots.set(existingToken, existingSnap);
      return { token: existingToken, snap: existingSnap };
    }
  }
  while (pageSnapshots.size >= MAX_PAGE_SNAPSHOTS) {
    const oldest = pageSnapshots.keys().next().value;
    if (oldest) pageSnapshots.delete(oldest);
    else break;
  }
  const token = crypto.randomBytes(8).toString("hex");
  const snap = { query, orderedIds, createdAt: nowMs };
  pageSnapshots.set(token, snap);
  return { token, snap };
}

function fieldMatchesQuery(value, q) {
  return Boolean(value) && String(value).toLowerCase().includes(q);
}

function entryMatchesQuery(entry, q) {
  if (!q) return true;
  const { root, subs } = entry;
  if (
    fieldMatchesQuery(root.projectName, q) ||
    fieldMatchesQuery(root.name, q) ||
    fieldMatchesQuery(root.shortName, q) ||
    fieldMatchesQuery(root.threadId, q)
  ) {
    return true;
  }
  return subs.some((c) =>
    fieldMatchesQuery(c.shortName, q) ||
    fieldMatchesQuery(c.name, q) ||
    fieldMatchesQuery(c.agentNickname, q) ||
    fieldMatchesQuery(c.agentPath, q) ||
    fieldMatchesQuery(c.threadId, q)
  );
}

let sqliteMod = null;
try {
  sqliteMod = await import("node:sqlite");
} catch {}

// ---------- Read-only SQLite Metadata Loader (PRAGMA per-column fallback + per-ID freshness + lock backoff) ----------
const DB_CACHE_TTL_MS = 15_000;
let dbTrustedMap = new Map(); // threadId -> { cwd, model, sourceInfo, agentNickname, agentRole, updatedAtMs }
let dbMissingMap = new Map(); // threadId -> checkedAtMs (per-ID freshness for confirmed absence)
let dbBackoffUntil = 0;
let dbBackoffMs = 1500;
let dbLastPath = "";
let dbColumnsCache = { path: "", mtimeMs: -1, cols: null };

function isSqliteLockError(err) {
  const msg = String(err?.message || err || "").toLowerCase();
  return msg.includes("busy") || msg.includes("locked") || err?.errcode === 5 || err?.errcode === 6;
}

function getSqliteColumns(db, dbPath, mtimeMs) {
  if (dbColumnsCache.path === dbPath && dbColumnsCache.mtimeMs === mtimeMs && dbColumnsCache.cols) {
    return dbColumnsCache.cols;
  }
  const rows = db.prepare("PRAGMA table_info(threads)").all();
  const cols = new Set(rows.map((r) => String(r.name || "").toLowerCase()));
  dbColumnsCache = { path: dbPath, mtimeMs, cols };
  return cols;
}

export function getCodexDbMetaMap(
  threadIds,
  { dbPath = getRuntimePaths().stateDb, nowMs = Date.now(), cacheTtlMs = DB_CACHE_TTL_MS } = {}
) {
  if (dbPath !== dbLastPath) {
    dbTrustedMap = new Map();
    dbMissingMap = new Map();
    dbBackoffUntil = 0;
    dbBackoffMs = 1500;
    dbColumnsCache = { path: "", mtimeMs: -1, cols: null };
    dbLastPath = dbPath;
  }

  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const ttl = Number.isFinite(cacheTtlMs) && cacheTtlMs >= 0 ? cacheTtlMs : DB_CACHE_TTL_MS;
  const uniqueIds = Array.from(new Set(threadIds.filter((id) => typeof id === "string" && id.length > 0)));
  const isFreshHit = (id) => {
    const r = dbTrustedMap.get(id);
    return Boolean(r && now - r.updatedAtMs < ttl);
  };
  const isFreshMiss = (id) => {
    const ts = dbMissingMap.get(id);
    return ts !== undefined && now - ts < ttl;
  };
  const buildFreshMissingSet = () => new Set(uniqueIds.filter((id) => !dbTrustedMap.has(id) && isFreshMiss(id)));

  if (!sqliteMod?.DatabaseSync || uniqueIds.length === 0) {
    return { map: dbTrustedMap, dbAvailable: false, missingSet: new Set() };
  }
  if (!fs.existsSync(dbPath)) {
    return { map: dbTrustedMap, dbAvailable: false, dbNotFound: true, missingSet: new Set() };
  }

  if (now < dbBackoffUntil) {
    return { map: dbTrustedMap, dbAvailable: false, locked: true, missingSet: new Set() };
  }
  const staleIds = uniqueIds.filter((id) => !isFreshHit(id) && !isFreshMiss(id));
  if (staleIds.length === 0) {
    return { map: dbTrustedMap, dbAvailable: true, missingSet: buildFreshMissingSet() };
  }

  let db = null;
  let anyBatchFailed = false;
  let hadLockError = false;
  try {
    const dbStat = fs.statSync(dbPath);
    db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true, timeout: 150 });
    const cols = getSqliteColumns(db, dbPath, dbStat.mtimeMs);
    if (!cols.has("id")) {
      return { map: dbTrustedMap, dbAvailable: false, missingSet: buildFreshMissingSet() };
    }

    const selectExprs = [
      "id",
      cols.has("cwd") ? "cwd" : "NULL AS cwd",
      cols.has("model") ? "model" : "NULL AS model",
      cols.has("source") ? "source" : "NULL AS source",
      cols.has("agent_nickname") ? "agent_nickname" : "NULL AS agent_nickname",
      cols.has("agent_role") ? "agent_role" : "NULL AS agent_role",
    ].join(", ");

    for (let i = 0; i < staleIds.length; i += SQLITE_BATCH_SIZE) {
      const chunk = staleIds.slice(i, i + SQLITE_BATCH_SIZE);
      const placeholders = chunk.map(() => "?").join(",");
      try {
        const rows = db
          .prepare(`SELECT ${selectExprs} FROM threads WHERE id IN (${placeholders})`)
          .all(...chunk);
        const foundInChunk = new Set();
        for (const r of rows) {
          foundInChunk.add(r.id);
          dbMissingMap.delete(r.id);
          const sourceInfo = parseSessionSource(r.source);
          const agentNickname = sourceInfo.agentNickname || (typeof r.agent_nickname === "string" && r.agent_nickname.trim() ? r.agent_nickname.trim() : null);
          const agentRole = sourceInfo.agentRole || (typeof r.agent_role === "string" && r.agent_role.trim() ? r.agent_role.trim() : null);
          dbTrustedMap.set(r.id, {
            cwd: cleanPathPrefix(r.cwd),
            model: r.model || null,
            sourceInfo,
            hasSourceColumn: cols.has("source"),
            agentNickname,
            agentRole,
            updatedAtMs: now,
          });
        }
        for (const id of chunk) {
          if (!foundInChunk.has(id) && !dbTrustedMap.has(id)) {
            dbMissingMap.set(id, now);
          }
        }
      } catch (batchErr) {
        anyBatchFailed = true;
        if (isSqliteLockError(batchErr)) hadLockError = true;
        // Preserve last trusted classification for failed batch
        break;
      }
    }

    if (!anyBatchFailed) {
      dbBackoffMs = 1500;
      dbBackoffUntil = 0;
    } else if (hadLockError) {
      dbBackoffUntil = now + dbBackoffMs;
      dbBackoffMs = Math.min(10_000, dbBackoffMs * 2);
    }
    return { map: dbTrustedMap, dbAvailable: !anyBatchFailed, locked: hadLockError, missingSet: buildFreshMissingSet() };
  } catch (err) {
    const locked = isSqliteLockError(err);
    if (locked) {
      dbBackoffUntil = now + dbBackoffMs;
      dbBackoffMs = Math.min(10_000, dbBackoffMs * 2);
    }
    return { map: dbTrustedMap, dbAvailable: false, locked, missingSet: buildFreshMissingSet() };
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

// ---------- Session Title Index (cached by path + mtime + size) ----------
let indexCache = { path: "", mtimeMs: 0, size: 0, titles: new Map() };
function getSessionTitleMap(sessionIndexPath = getRuntimePaths().sessionIndex) {
  try {
    const st = fs.statSync(sessionIndexPath);
    if (
      sessionIndexPath === indexCache.path &&
      st.mtimeMs === indexCache.mtimeMs &&
      st.size === indexCache.size
    ) {
      return indexCache.titles;
    }
    const titles = new Map();
    const raw = fs.readFileSync(sessionIndexPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const j = JSON.parse(line);
        if (j.id && j.thread_name) titles.set(j.id, j.thread_name);
      } catch {}
    }
    indexCache = { path: sessionIndexPath, mtimeMs: st.mtimeMs, size: st.size, titles };
    return titles;
  } catch {
    if (sessionIndexPath !== indexCache.path) {
      indexCache = { path: sessionIndexPath, mtimeMs: 0, size: 0, titles: new Map() };
    }
    return indexCache.titles;
  }
}

// ---------- Human-friendly Log Parser ----------
function shortCmd(cmd) {
  const s = String(cmd || "").trim();
  const pwshMatch = s.match(/pwsh(?:\.exe)?["']?\s+-Command\s+['"]?([\s\S]*)$/i);
  const cleaned = pwshMatch ? pwshMatch[1].replace(/['"]$/, "") : s;
  return cleaned.length > 260 ? cleaned.slice(0, 260) + "…" : cleaned;
}

function formatDecisionResponse(method, result) {
  if (!result || typeof result !== "object") return { badge: "监工回复", tone: "blue", text: "已提交回复" };

  if (method === "item/tool/call") {
    const txt = (result.contentItems || []).map((x) => x.text || "").filter(Boolean).join("\n");
    return { badge: "回复请示", tone: "blue", text: txt || "已回复" };
  }

  if (method === "item/tool/requestUserInput") {
    const ans = result.answers || {};
    const lines = Object.entries(ans).map(([k, v]) => {
      const vals = Array.isArray(v?.answers) ? v.answers.join(", ") : String(v ?? "");
      return Object.keys(ans).length === 1 ? vals : `${k}: ${vals}`;
    });
    return { badge: "回答提问", tone: "blue", text: lines.join("\n") || "已提交回答" };
  }

  if (method === "item/permissions/requestApproval") {
    const granted = result.permissions && Object.keys(result.permissions).length > 0;
    const scopeLabel = result.scope === "session" ? "本会话" : "当前回合";
    return granted
      ? { badge: "已授予权限", tone: "green", text: `同意权限申请（范围：${scopeLabel}）` }
      : { badge: "已拒绝授权", tone: "red", text: "拒绝额外权限申请" };
  }

  const d = result.decision;
  if (d === "accept" || d === "approved") return { badge: "已批准", tone: "green", text: "允许执行该操作" };
  if (d === "acceptForSession" || d === "approved_for_session") {
    return { badge: "本会话放行", tone: "green", text: "批准执行，本会话同类操作自动放行" };
  }
  if (d === "decline") return { badge: "已拒绝", tone: "red", text: "拒绝执行该操作，继续尝试其他方案" };
  if (d && typeof d === "object" && d.denied) {
    return { badge: "已拒绝", tone: "red", text: d.denied.rejection || "拒绝执行该操作" };
  }
  if (d === "cancel" || d === "abort") return { badge: "已拒绝并中断", tone: "red", text: "拒绝操作并立即中断当前回合" };

  return { badge: "审批响应", tone: "blue", text: String(d ?? "已提交") };
}

function formatApprovalRequest(data) {
  const parts = [];
  if (data.reason) parts.push(data.reason);
  if (data.command) parts.push(`命令：\n\`\`\`\n${shortCmd(data.command)}\n\`\`\``);
  if (data.cwd) parts.push(`目录：\`${data.cwd}\``);
  if (data.grantRoot) parts.push(`写权限范围：\`${data.grantRoot}\``);
  if (data.fileChangesPreview) {
    const items = Array.isArray(data.fileChangesPreview) ? data.fileChangesPreview : data.fileChangesPreview.items || [];
    if (items.length > 0) {
      const files = items.map((f) => (typeof f === "string" ? f : f.path || "(file)")).slice(0, 8);
      parts.push(`拟修改文件：${files.map((f) => `\`${f}\``).join("、")}`);
    }
  }
  if (data.permissions && typeof data.permissions === "object") {
    const keys = Object.keys(data.permissions);
    if (keys.length) parts.push(`申请权限：${keys.join("、")}`);
  }
  return parts.join("\n\n") || "请求执行受限操作";
}

function formatUserInputRequest(data) {
  const qs = Array.isArray(data.questions) ? data.questions : [];
  if (!qs.length) return "请求监工提供额外信息";
  return qs
    .map((q) => {
      const opts = Array.isArray(q.options) && q.options.length
        ? "\n选项：" + q.options.map((o) => `「${o.label}」`).join(" / ")
        : "";
      return `${q.header ? `**${q.header}**：` : ""}${q.question || ""}${opts}`;
    })
    .join("\n\n");
}

function tierName(selection, models) {
  const id = selection?.serviceTier;
  if (!id || id === "default") return null;
  const model = models?.find(m => m.id === selection.model);
  const canonical = normalizeServiceTierForModel(id, model);
  return model?.serviceTiers?.find(t => t.id === canonical)?.name || selection.serviceTierName || fallbackDisplayName(id);
}

function formatModelSub(model, effort, speed) {
  return [model, effort ? `effort:${effort}` : null, speed].filter(Boolean).join(" · ") || null;
}

function selectionSub(choice, models) {
  return formatModelSub(choice?.model, choice?.effort,
    choice?.serviceTier && choice.serviceTier !== "default" ? tierName(choice, models) : null);
}

function selectionState(model = null) {
  return { thread: { model, effort: null }, turns: new Map(), hasExplicitEffortMeta: false,
    hasPrompt: false, lastTurn: null };
}

// Read only fields recorded for this scope. A present null clears an earlier confirmation.
function selectionFields(rec, turnScope = false) {
  const fields = {};
  const key = name => turnScope ? "turn" + name[0].toUpperCase() + name.slice(1) : name;
  for (const name of ["model", "effort", "serviceTier"]) {
    if (Object.hasOwn(rec, key(name))) fields[name] = rec[key(name)] || null;
  }
  if (!turnScope && rec.serviceTierConfirmed === false) fields.serviceTier = null;
  if (Object.hasOwn(fields, "serviceTier")) {
    if (!isValidServiceTierString(fields.serviceTier, { allowEmpty: false })) fields.serviceTier = null;
    fields.serviceTierName = fields.serviceTier ? rec[key("serviceTierName")] || null : null;
  } else if (Object.hasOwn(rec, key("serviceTierName"))) {
    fields.serviceTierName = rec[key("serviceTierName")] || null;
  }
  return fields;
}

function applySelectionLogRecord(state, rec) {
  const { thread, turns } = state;
  if (rec.kind === "supervisor_prompt") state.hasPrompt = true;
  if (rec.committed === false) return;
  if (rec.kind === "thread_meta") {
    const fields = selectionFields(rec);
    if (Object.hasOwn(fields, "effort")) state.hasExplicitEffortMeta = true;
    else if (fields.model && thread.model && fields.model !== thread.model) fields.effort = null;
    if (!fields.model) delete fields.model;
    Object.assign(thread, fields);
    return;
  }
  if (rec.kind === "thread_settings" || rec.kind === "model_rerouted") {
    const fields = selectionFields(rec);
    const scoped = rec.scopedSettingsFormat === 2;
    if (!scoped && !fields.model) delete fields.model;
    if (rec.kind === "thread_settings") Object.assign(thread, fields);
    if (rec.turnId) {
      const report = scoped ? selectionFields(rec, true) : fields;
      if (rec.serviceTierInvalidated === true) Object.assign(report, { serviceTier: null, serviceTierName: null });
      if (Object.keys(report).length) turns.set(rec.turnId, { ...turns.get(rec.turnId), ...report });
    }
    return;
  }
  if (rec.kind !== "supervisor_prompt") return;
  const fields = selectionFields(rec);
  if (!rec.appliedThreadFields) {
    if (!fields.model) delete fields.model;
    if (!rec.effort) {
      if (rec.effortExplicit || (state.hasExplicitEffortMeta && Object.hasOwn(rec, "effort")) ||
          (rec.model && thread.model && rec.model !== thread.model)) fields.effort = null;
      else delete fields.effort;
    }
  }
  const choice = { ...thread, ...fields };
  if (rec.turnId && rec.turnConfigApplied !== false) {
    const snapshot = rec.turnEffective ? selectionFields(rec.turnEffective) : {};
    const reported = turns.get(rec.turnId);
    if (snapshot.serviceTier) {
      if (snapshot.serviceTier === reported?.serviceTier) snapshot.serviceTierName ||= reported.serviceTierName;
      if (snapshot.serviceTier === choice.serviceTier && snapshot.model === choice.model) snapshot.serviceTierName ||= choice.serviceTierName;
    }
    turns.set(rec.turnId, { ...choice, ...reported, ...snapshot });
    state.lastTurn = rec.turnId;
  } else if (rec.turnId && rec.turnEffective) {
    // An append can identify a pre-existing turn with only partial earlier reports.
    // Fill its missing fields from that turn's snapshot, preserving every recorded field.
    turns.set(rec.turnId, { ...selectionFields(rec.turnEffective), ...turns.get(rec.turnId) });
    state.lastTurn = rec.turnId;
  }
  const applied = rec.appliedThreadFields;
  for (const [key, value] of Object.entries(fields)) {
    if (applied ? applied[key === "serviceTierName" ? "serviceTier" : key] : rec.threadConfigApplied !== false) {
      thread[key] = value;
    }
  }
}

// ---------- Lightweight File-Version Index Cache (avoids full message parsing for non-active threads) ----------
const logIndexCache = new Map(); // filePath -> { versionKey, summary }
const parsedLogCache = new Map(); // filePath -> { cacheKey, parsed }
const liveFirstSeenCache = new Map(); // threadId -> { iso, ms }

function getStableLiveTimestamp(tid, live) {
  const rawIso = live?.updatedAt || live?.lastActivityAt || null;
  if (typeof rawIso === "string" && rawIso.trim()) {
    const parsedMs = Date.parse(rawIso);
    if (!Number.isNaN(parsedMs)) {
      liveFirstSeenCache.set(tid, { iso: new Date(parsedMs).toISOString(), ms: parsedMs });
      return { iso: new Date(parsedMs).toISOString(), ms: parsedMs };
    }
  }
  let cached = liveFirstSeenCache.get(tid);
  if (!cached) {
    const now = Date.now();
    cached = { iso: new Date(now).toISOString(), ms: now };
    liveFirstSeenCache.set(tid, cached);
    if (liveFirstSeenCache.size > 400) {
      const oldest = liveFirstSeenCache.keys().next().value;
      liveFirstSeenCache.delete(oldest);
    }
  }
  return cached;
}

function scanLogLightCached(filePath, st, threadId) {
  const versionKey = `${st.mtimeMs}|${st.size}`;
  const cached = logIndexCache.get(filePath);
  if (cached && cached.versionKey === versionKey) {
    return cached.summary;
  }

  const raw = fs.readFileSync(filePath, "utf8");
  const contentHash = crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
  const lines = raw.split(/\r?\n/);

  let hasThreadMeta = false;
  let hasSupervisorPrompt = false;
  let logClassification = null; // "root" | "provisional_root" | "subagent" | "unattached_subagent" | "ignored" | null
  let explicitRootVerified = false;
  let isSubagent = null;
  let parentThreadId = null;
  let rootParentThreadId = null;
  let depth = null;
  let agentPath = null;
  let agentNickname = null;
  let agentRole = null;
  let subagentKind = null;
  let name = null;
  let cwd = null;
  const selection = selectionState();
  let sandbox = null;
  let approvalPolicy = null;
  let status = "idle";
  let firstCoreText = "";
  let coreCount = 0;
  let narrationCount = 0;
  let toolCount = 0;
  let sawFileChangeDetail = false;
  const lastFinalTextByTurn = new Map();

  for (const line of lines) {
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
      if (!rec || typeof rec !== "object" || Array.isArray(rec)) continue;
    } catch {
      continue;
    }
    const kind = rec.kind;
    applySelectionLogRecord(selection, rec);
    if (kind === "thread_meta") {
      hasThreadMeta = true;
      if (rec.classification === "ignored") {
        logClassification = "ignored";
        explicitRootVerified = false;
        isSubagent = false;
      } else if (rec.classification === "unattached_subagent") {
        logClassification = "unattached_subagent";
        explicitRootVerified = false;
        isSubagent = true;
      } else if (rec.classification === "subagent" || rec.isSubagent === true) {
        logClassification = "subagent";
        explicitRootVerified = false;
        isSubagent = true;
      } else if (rec.classification === "provisional_root" || rec.sourceVerified === false) {
        logClassification = "provisional_root";
        explicitRootVerified = false;
        isSubagent = false;
      } else if (rec.classification === "root" || rec.action === "verify_root") {
        logClassification = "root";
        explicitRootVerified = true;
        isSubagent = false;
      } else if (rec.isSubagent === false || !("isSubagent" in rec)) {
        logClassification = "root";
        isSubagent = false;
      }
      if (typeof rec.isSubagent === "boolean") isSubagent = rec.isSubagent;
      if (rec.parentThreadId) parentThreadId = rec.parentThreadId;
      if (rec.rootParentThreadId) rootParentThreadId = rec.rootParentThreadId;
      if (Number.isInteger(rec.depth)) depth = rec.depth;
      if (rec.agentPath) agentPath = rec.agentPath;
      if (rec.agentNickname) agentNickname = rec.agentNickname;
      if (rec.agentRole) agentRole = rec.agentRole;
      if (rec.subagentKind) subagentKind = rec.subagentKind;
      if (rec.name) name = rec.name;
      if (rec.cwd) cwd = cleanPathPrefix(rec.cwd);
      if (rec.sandbox) sandbox = rec.sandbox;
      if (rec.approvalPolicy) approvalPolicy = rec.approvalPolicy;
      continue;
    }
    if (kind === "thread_settings") {
      if (rec.cwd) cwd = cleanPathPrefix(rec.cwd);
      if (rec.sandbox) sandbox = rec.sandbox;
      if (rec.approvalPolicy) approvalPolicy = rec.approvalPolicy;
      continue;
    }
    if (kind === "supervisor_prompt") {
      hasSupervisorPrompt = true;
      coreCount += 1;
      if (!firstCoreText && rec.prompt) firstCoreText = String(rec.prompt);
      continue;
    }
    if (kind === "subagent_prompt") {
      coreCount += 1;
      if (!firstCoreText && rec.prompt) firstCoreText = String(rec.prompt);
      if (rec.parentThreadId && !parentThreadId) parentThreadId = rec.parentThreadId;
      continue;
    }
    if (
      kind === "steer_sent" ||
      kind === "supervisor_interrupt" ||
      kind === "server_request_responded" ||
      kind === "message_supervisor_call" ||
      kind === "event:approval_request" ||
      kind === "event:user_input_request"
    ) {
      coreCount += 1;
      if (!firstCoreText && (rec.prompt || rec.message)) firstCoreText = String(rec.prompt || rec.message);
      continue;
    }
    if (kind === "agentMessage_full") {
      const txt = String(rec.text || "").trim();
      if (!txt) continue;
      if (rec.phase === "commentary") {
        narrationCount += 1;
      } else {
        coreCount += 1;
        if (rec.turnId) lastFinalTextByTurn.set(rec.turnId, true);
        if (!firstCoreText) firstCoreText = txt;
      }
      continue;
    }
    if (kind === "plan_item") {
      const txt = String(rec.text || "").trim();
      if (txt) {
        coreCount += 1;
        if (rec.turnId) lastFinalTextByTurn.set(rec.turnId, true);
        if (!firstCoreText) firstCoreText = txt;
      }
      continue;
    }
    if (kind === "event:plan_updated") {
      const steps = Array.isArray(rec.data?.plan) ? rec.data.plan : [];
      if (rec.data?.explanation || steps.length > 0) narrationCount += 1;
      continue;
    }
    if (kind === "context_compaction" || kind === "review_mode") {
      narrationCount += 1;
      continue;
    }
    if (kind === "fileChange_detail") {
      sawFileChangeDetail = true;
      toolCount += 1;
      continue;
    }
    if (kind === "event:file_changed") {
      if (!sawFileChangeDetail && Array.isArray(rec.data?.files) && rec.data.files.length > 0) {
        toolCount += 1;
      }
      continue;
    }
    if (kind === "commandExecution" || kind === "toolExecution") {
      toolCount += 1;
      continue;
    }
    if (kind === "event:turn_error" || kind === "event:daemon_error") {
      status = "error";
      coreCount += 1;
      continue;
    }
    if (kind === "event:turn_completed") {
      status = "idle";
      if (rec.data?.status === "interrupted") {
        coreCount += 1;
      } else if (rec.data?.lastMessage && !lastFinalTextByTurn.has(rec.turnId)) {
        coreCount += 1;
        if (!firstCoreText) firstCoreText = String(rec.data.lastMessage);
      }
    }
  }

  const snippet = firstCoreText.replace(/\s+/g, " ").trim().slice(0, 28);
  const summary = {
    threadId,
    filePath,
    mtimeMs: st.mtimeMs,
    size: st.size,
    updatedAt: st.mtime.toISOString(),
    contentHash,
    hasThreadMeta,
    hasSupervisorPrompt,
    logClassification,
    explicitRootVerified,
    isSubagent,
    parentThreadId,
    rootParentThreadId,
    depth,
    agentPath,
    agentNickname,
    agentRole,
    subagentKind,
    name,
    fallbackSnippet: snippet ? `${snippet}${firstCoreText.length > 28 ? "…" : ""}` : null,
    cwd,
    ...selection.thread,
    sandbox,
    approvalPolicy,
    status,
    lastChoice: selection.turns.get(selection.lastTurn) || selection.thread,
    counts: { core: coreCount, narration: narrationCount, tool: toolCount },
    visibleCount: coreCount,
    displayCount: coreCount + narrationCount,
    processCount: narrationCount + toolCount,
  };

  logIndexCache.set(filePath, { versionKey, summary });
  return summary;
}

function pruneStaleLogIndexEntries(presentPaths) {
  for (const fp of logIndexCache.keys()) {
    if (!presentPaths.has(fp)) {
      logIndexCache.delete(fp);
    }
  }
}

// ---------- Full Message Parser (invoked ONLY for the active selected thread) ----------
export function parseThreadLogDisk(filePath, st, threadId, titleHint, dbFallback, models) {
  const raw = fs.readFileSync(filePath, "utf8");
  const contentHash = crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
  const lines = raw.split(/\r?\n/);

  const records = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line);
      if (rec && typeof rec === "object" && !Array.isArray(rec)) records.push(rec);
    } catch {
      continue;
    }
  }

  const meta = {
    threadId,
    name: titleHint || null,
    cwd: dbFallback?.cwd || null,
    model: dbFallback?.model || null,
    effort: null,
    sandbox: null,
    approvalPolicy: null,
    status: "idle",
    updatedAt: st.mtime.toISOString(),
    mtimeMs: st.mtimeMs,
    size: st.size,
  };

  // Pass 1 indexes reported turn settings even when notifications precede the prompt.
  const selection = selectionState(meta.model);
  for (const rec of records) {
    applySelectionLogRecord(selection, rec);
    if (rec.kind === "thread_meta" || rec.kind === "thread_settings") {
      if (rec.kind === "thread_meta" && rec.name) meta.name = rec.name;
      if (rec.cwd) meta.cwd = cleanPathPrefix(rec.cwd);
      if (rec.sandbox) meta.sandbox = rec.sandbox;
      if (rec.approvalPolicy) meta.approvalPolicy = rec.approvalPolicy;
    }
  }
  Object.assign(meta, selection.thread, { serviceTier: selection.thread.serviceTier ?? null,
    serviceTierName: tierName(selection.thread, models) });
  const lastModelSub = selectionSub(selection.turns.get(selection.lastTurn) || selection.thread, models);
  const messages = [];
  let seq = 0;
  let lastFinalTextByTurn = new Map();
  let completedMessageItemIds = new Set();
  let finalizedTurns = new Set();
  let lastErrorText = null;
  let sawFileChangeDetail = false;

  // Never attribute unmapped/unknown turns in prompted logs to the latest turn's model/effort
  const resolveModelSub = turnId => selectionSub(selection.turns.get(turnId), models) ||
    (!selection.hasPrompt && !selection.turns.has(turnId) ? formatModelSub(meta.model, meta.effort) : null);
  const joinSub = (...parts) => parts.filter(Boolean).join(" · ") || null;

  // Pass 2: render timeline messages using the pre-built turn index
  for (const rec of records) {
    const kind = rec.kind;
    const ts = rec.ts || null;
    const choice = selection.turns.get(rec.turnId);
    const speed = { serviceTier: choice?.serviceTier ?? null, serviceTierName: tierName(choice, models) };

    if (kind === "thread_meta") {
      continue;
    }

    if (
      rec.turnId &&
      (kind === "supervisor_prompt" ||
        kind === "subagent_prompt" ||
        kind === "steer_sent" ||
        kind === "message_supervisor_call" ||
        kind === "event:approval_request" ||
        kind === "event:user_input_request" ||
        kind === "fileChange_detail" ||
        kind === "event:file_changed" ||
        kind === "commandExecution" ||
        kind === "toolExecution")
    ) {
      finalizedTurns.delete(rec.turnId);
    }

    if (kind === "supervisor_prompt") {
      const actionMap = {
        start: "派发任务",
        send: "继续指令",
        resume: "接管续聊",
        fork: "分叉续聊",
        fallback_send: "插队转新轮",
      };
      const baseBadge = actionMap[rec.action] || "发送指令";
      messages.push({
        id: ++seq,
        side: "supervisor",
        badge: rec.mode === "plan" ? `${baseBadge} · Plan` : baseBadge,
        tone: "blue",
        ts,
        text: String(rec.prompt || ""),
      });
      continue;
    }

    if (kind === "subagent_prompt") {
      messages.push({
        id: ++seq,
        side: "supervisor",
        roleLabel: "父 Codex",
        badge: "父会话派发",
        tone: "blue",
        sub: formatModelSub(rec.model || null, rec.effort || null),
        ts,
        text: String(rec.prompt || ""),
      });
      continue;
    }

    if (kind === "steer_sent") {
      messages.push({
        id: ++seq,
        side: "supervisor",
        badge: "中途插队 steer",
        tone: "amber",
        ts,
        text: String(rec.prompt || ""),
      });
      continue;
    }

    if (kind === "supervisor_interrupt") {
      messages.push({
        id: ++seq,
        side: "supervisor",
        badge: "喊停 interrupt",
        tone: "red",
        ts,
        text: "请求立即中断当前回合",
      });
      continue;
    }

    if (kind === "server_request_responded") {
      const formatted = formatDecisionResponse(rec.method, rec.result);
      messages.push({
        id: ++seq,
        side: "supervisor",
        badge: formatted.badge,
        tone: formatted.tone,
        ts,
        text: formatted.text,
      });
      continue;
    }

    if (kind === "message_supervisor_call") {
      messages.push({
        id: ++seq,
        side: "codex",
        badge: rec.waitForReply ? "阻塞请示 · 等我拍板" : "主动阶段汇报",
        tone: rec.waitForReply ? "amber" : "teal",
        ...speed,
        sub: resolveModelSub(rec.turnId),
        ts,
        text: String(rec.message || ""),
      });
      continue;
    }

    if (kind === "agentMessage_full") {
      const isCommentary = rec.phase === "commentary";
      const txt = String(rec.text || "").trim();
      if (!txt) continue;
      if (!isCommentary && rec.turnId) lastFinalTextByTurn.set(rec.turnId, txt);
      if (rec.turnId) {
        if (rec.phase === "final_answer") finalizedTurns.add(rec.turnId);
        else finalizedTurns.delete(rec.turnId);
      }
      if (rec.itemId && rec.itemId !== "_default") completedMessageItemIds.add(rec.itemId);
      messages.push({
        id: ++seq,
        itemId: rec.itemId || null,
        side: "codex",
        tier: isCommentary ? "narration" : "core",
        badge: isCommentary ? "过程说明" : "Codex 回复",
        tone: isCommentary ? "muted" : "indigo",
        ...speed,
        sub: resolveModelSub(rec.turnId),
        ts,
        text: txt,
      });
      continue;
    }

    if (kind === "event:approval_request") {
      messages.push({
        id: ++seq,
        side: "codex",
        tier: "core",
        badge: "请求审批",
        tone: "amber",
        ...speed,
        sub: resolveModelSub(rec.turnId),
        ts,
        text: formatApprovalRequest(rec.data || {}),
      });
      continue;
    }

    if (kind === "event:user_input_request") {
      messages.push({
        id: ++seq,
        side: "codex",
        tier: "core",
        badge: "向监工提问",
        tone: "amber",
        ...speed,
        sub: resolveModelSub(rec.turnId),
        ts,
        text: formatUserInputRequest(rec.data || {}),
      });
      continue;
    }

    if (kind === "event:plan_updated") {
      const steps = Array.isArray(rec.data?.plan) ? rec.data.plan : [];
      const linesTxt = steps.map((s) => `- [${s.status === "completed" ? "x" : " "}] ${s.step || s.title || ""}`).join("\n");
      const txt = [rec.data?.explanation, linesTxt].filter(Boolean).join("\n");
      if (txt) {
        messages.push({
          id: ++seq,
          side: "codex",
          tier: "narration",
          badge: "更新计划",
          tone: "muted",
          ...speed,
          sub: resolveModelSub(rec.turnId),
          ts,
          text: txt,
        });
      }
      continue;
    }

    if (kind === "fileChange_detail") {
      sawFileChangeDetail = true;
      const items = rec.changes?.items || (Array.isArray(rec.changes) ? rec.changes : []);
      const total = rec.changes?.total || items.length;
      const fileLines = items.map((ch) => `- \`${ch.path || "(file)"}\`${ch.kind ? ` (${typeof ch.kind === "string" ? ch.kind : ch.kind.type || ""})` : ""}`).join("\n");
      const diffDetail = items.map((ch) => (ch.diffPreview ? `--- ${ch.path}\n${ch.diffPreview}` : "")).filter(Boolean).join("\n\n");
      messages.push({
        id: ++seq,
        side: "codex",
        tier: "tool",
        badge: "修改文件",
        tone: rec.status === "failed" ? "red" : "muted",
        ...speed,
        sub: joinSub(resolveModelSub(rec.turnId), total ? `${total} 个文件` : rec.status || null),
        ts,
        text: fileLines || "应用文件补丁",
        detail: diffDetail || null,
      });
      continue;
    }

    if (kind === "event:file_changed") {
      if (sawFileChangeDetail) continue;
      const files = Array.isArray(rec.data?.files) ? rec.data.files : [];
      if (files.length > 0) {
        messages.push({
          id: ++seq,
          side: "codex",
          tier: "tool",
          badge: "修改文件",
          tone: rec.data?.status === "failed" ? "red" : "muted",
          ...speed,
          sub: joinSub(resolveModelSub(rec.turnId), `${files.length} 个文件`),
          ts,
          text: files.map((f) => `- \`${f}\``).join("\n"),
        });
      }
      continue;
    }

    if (kind === "commandExecution") {
      const exitStr = rec.exitCode !== null && rec.exitCode !== undefined ? `exit ${rec.exitCode}` : rec.status || "";
      const durStr = rec.durationMs ? `${rec.durationMs}ms` : "";
      const actions = Array.isArray(rec.actions) ? rec.actions : [];
      const cmdShort = shortCmd(rec.command);
      const rawOut = rec.outputTail ? String(rec.outputTail).trim() : "";

      let badge = "执行命令";
      let bodyText = `\`\`\`\n${cmdShort}\n\`\`\``;
      let detailText = rawOut || null;

      if (actions.length > 0 && actions.every((a) => a.type === "read")) {
        badge = "读取文件";
        const files = [...new Set(actions.map((a) => a.name || a.path).filter(Boolean))];
        bodyText = files.length === 1
          ? `\`${files[0]}\``
          : files.length > 1
            ? files.map((f) => `- \`${f}\``).join("\n")
            : bodyText;
        detailText = [cmdShort ? `$ ${cmdShort}` : "", rawOut].filter(Boolean).join("\n\n") || null;
      } else if (actions.length > 0 && actions.every((a) => a.type === "listFiles")) {
        badge = "列出目录";
        const dirs = [...new Set(actions.map((a) => a.path).filter(Boolean))];
        bodyText = dirs.length ? dirs.map((d) => `\`${d}\``).join("、") : "当前工作区目录";
        detailText = [cmdShort ? `$ ${cmdShort}` : "", rawOut].filter(Boolean).join("\n\n") || null;
      } else if (actions.length > 0 && actions.every((a) => a.type === "search")) {
        badge = "搜索代码";
        const linesSearch = actions.map((a) => {
          const q = a.query ? `\`${a.query}\`` : "";
          const p = a.path ? `（\`${a.path}\`）` : "";
          return q || p ? `- ${q}${p}` : "";
        }).filter(Boolean);
        bodyText = linesSearch.length ? linesSearch.join("\n") : bodyText;
        detailText = [cmdShort ? `$ ${cmdShort}` : "", rawOut].filter(Boolean).join("\n\n") || null;
      }

      messages.push({
        id: ++seq,
        side: "codex",
        tier: "tool",
        badge,
        tone: rec.exitCode && rec.exitCode !== 0 ? "red" : "muted",
        ...speed,
        sub: joinSub(resolveModelSub(rec.turnId), exitStr, durStr),
        ts,
        text: bodyText,
        detail: detailText,
      });
      continue;
    }

    if (kind === "toolExecution") {
      const labelMap = {
        mcpToolCall: "MCP 工具",
        webSearch: "网页搜索",
        imageView: "查看图片",
        collabAgentToolCall: "协作子代理",
        subAgentActivity: "子代理动态",
        imageGeneration: "生成图片",
        dynamicToolCall: "动态工具",
      };
      const badge = labelMap[rec.toolType] || "工具调用";
      const title = rec.server ? `${rec.server} / ${rec.name}` : rec.name || badge;
      const bodyText = rec.summary ? `**${title}**\n\n${rec.summary}` : `**${title}**`;
      messages.push({
        id: ++seq,
        side: "codex",
        tier: "tool",
        badge,
        tone: rec.status === "failed" ? "red" : "muted",
        ...speed,
        sub: joinSub(resolveModelSub(rec.turnId), rec.status, rec.durationMs ? `${rec.durationMs}ms` : ""),
        ts,
        text: bodyText,
        detail: rec.outputTail ? String(rec.outputTail).trim() : null,
      });
      continue;
    }

    if (kind === "plan_item") {
      const txt = String(rec.text || "").trim();
      if (txt) {
        if (rec.turnId) {
          lastFinalTextByTurn.set(rec.turnId, txt);
          finalizedTurns.delete(rec.turnId);
        }
        messages.push({
          id: ++seq,
          side: "codex",
          tier: "core",
          badge: "方案计划",
          tone: "indigo",
          ...speed,
          sub: resolveModelSub(rec.turnId),
          ts,
          text: txt,
        });
      }
      continue;
    }

    if (kind === "context_compaction") {
      messages.push({
        id: ++seq,
        side: "system",
        tier: "narration",
        ts,
        text: "Codex 已自动压缩上下文",
      });
      continue;
    }

    if (kind === "review_mode") {
      const label = rec.phase === "entered" ? "进入代码审查模式" : "退出代码审查模式";
      const suffix = rec.review && rec.review.length <= 60 ? ` · ${rec.review}` : "";
      messages.push({
        id: ++seq,
        side: "system",
        tier: "narration",
        ts,
        text: `${label}${suffix}`,
      });
      continue;
    }

    if (kind === "event:turn_error" || kind === "event:daemon_error") {
      const errMsg = rec.data?.error?.message || (typeof rec.data?.error === "string" ? rec.data.error : JSON.stringify(rec.data?.error || "未知错误"));
      meta.status = "error";
      lastErrorText = errMsg;
      messages.push({
        id: ++seq,
        side: "codex",
        badge: "执行出错",
        tone: "red",
        ...speed,
        sub: resolveModelSub(rec.turnId),
        ts,
        text: errMsg,
      });
      continue;
    }

    if (kind === "event:turn_completed") {
      meta.status = "idle";
      if (rec.data?.status === "interrupted") {
        messages.push({
          id: ++seq,
          side: "system",
          ts,
          text: "当前回合已中断",
        });
      } else if (rec.data?.lastMessage && !lastFinalTextByTurn.has(rec.turnId)) {
        messages.push({
          id: ++seq,
          side: "codex",
          badge: "Codex 回复",
          tone: "indigo",
          ...speed,
          sub: resolveModelSub(rec.turnId),
          ts,
          text: String(rec.data.lastMessage),
        });
      }
      continue;
    }
  }

  for (const m of messages) {
    if (!m.tier) m.tier = "core";
  }

  const coreCount = messages.filter((m) => m.tier === "core").length;
  const narrationCount = messages.filter((m) => m.tier === "narration").length;
  const toolCount = messages.filter((m) => m.tier === "tool").length;

  return {
    contentHash,
    meta: {
      ...meta,
      lastModelSub,
      visibleCount: coreCount,
      displayCount: coreCount + narrationCount,
      processCount: narrationCount + toolCount,
      counts: { core: coreCount, narration: narrationCount, tool: toolCount },
    },
    lastErrorText,
    finalizedTurns,
    completedMessageItemIds,
    messages,
  };
}

function parseActiveMessagesCached(filePath, threadId, titleHint, dbFallback, models, nameDigest) {
  const st = fs.statSync(filePath);
  const cacheKey = `${st.mtimeMs}|${st.size}|${titleHint || ""}|${dbFallback?.cwd || ""}|${dbFallback?.model || ""}|${nameDigest}`;
  let base = parsedLogCache.get(filePath);
  if (!base || base.cacheKey !== cacheKey) {
    base = {
      cacheKey,
      parsed: parseThreadLogDisk(filePath, st, threadId, titleHint, dbFallback, models),
    };
    parsedLogCache.set(filePath, base);
    if (parsedLogCache.size > 40) {
      const oldest = parsedLogCache.keys().next().value;
      parsedLogCache.delete(oldest);
    }
  }
  return base.parsed;
}

export function readLoggedThreadSelection(filePath, threadId) {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat?.isFile() || !stat.size) return { model: null, effort: null, serviceTier: null };
  const light = scanLogLightCached(filePath, stat, threadId);
  return { model: light.model || null, effort: light.effort || null, serviceTier: light.serviceTier ?? null };
}

export function readLoggedThreadModel(filePath, threadId) {
  return readLoggedThreadSelection(filePath, threadId).model || undefined;
}

function listLogFiles(logsDir = getRuntimePaths().logsDir) {
  if (!fs.existsSync(logsDir)) return [];
  const out = [];
  for (const name of fs.readdirSync(logsDir)) {
    if (!name.endsWith(".jsonl")) continue;
    const full = path.join(logsDir, name);
    try {
      const st = fs.lstatSync(full);
      if (!st.isFile() || st.size === 0) continue;
      out.push({ threadId: name.slice(0, -6), filePath: full, st, mtimeMs: st.mtimeMs, size: st.size });
    } catch {}
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs || a.threadId.localeCompare(b.threadId));
  return out;
}

export function resetCachesForTest() {
  logIndexCache.clear();
  parsedLogCache.clear();
  liveFirstSeenCache.clear();
  pageSnapshots.clear();
  dbTrustedMap = new Map();
  dbMissingMap = new Map();
  dbBackoffUntil = 0;
  dbBackoffMs = 1500;
  dbLastPath = "";
  dbColumnsCache = { path: "", mtimeMs: -1, cols: null };
  indexCache = { path: "", mtimeMs: 0, size: 0, titles: new Map() };
}

function offlineSessionMetadata(catalog, owner, rows) {
  const active = (catalog?.bindings ?? []).filter(row => row.status === "active");
  const bound = new Set(active.map(row => row.threadId));
  const leased = new Set((catalog?.leases ?? []).map(row => row.threadId));
  const archived = new Set((catalog?.archives ?? []).map(row => row.threadId));
  const names = new Map((catalog?.renames ?? []).map(row => [row.threadId, row.name]));
  const owners = new Map((catalog?.owners ?? []).map(row => [row.threadId, row.ownerConversationId]));
  const fenced = new Set((catalog?.pendingOps ?? []).flatMap(op => [op.threadId, ...(op.observedState?.descendants ?? [])]));
  const lineage = (catalog?.verifiedLineage ?? []).filter(row => row.revokedAt === null);
  const blockedRoots = new Set(lineage.filter(row => fenced.has(row.threadId)).map(row => row.rootThreadId));
  const meta = Object.create(null);
  for (const { threadId, rootThreadId } of lineage) {
    if (threadId !== rootThreadId) continue;
    const row = rows.get(threadId);
    meta[threadId] = {
      archived: row ? row.archived === true : archived.has(threadId),
      name: row?.displayName ?? row?.fallbackName ?? names.get(threadId) ?? null,
      owned: owners.get(threadId) === owner,
      idle: !blockedRoots.has(threadId),
      historyEligible: !bound.has(threadId) && !leased.has(threadId),
      sharedEligible: !leased.has(threadId),
    };
  }
  return meta;
}

/**
 * Core read-only state builder:
 * 1. Merge ALL log indexes + live daemon threads;
 * 2. Classify roots vs thread_spawn subagents vs internal_ignored using daemon meta, thread_meta, and SQLite;
 * 3. Resolve parent chains with cycle protection, select top 40 roots (always retaining requested valid root), attach descendants;
 * 4. Full-parse messages ONLY for the active selected thread; share identical merged meta between sessions[] and active.meta.
 */
export async function buildPanelState(data = {}, opts = {}) {
  const paths = getRuntimePaths();
  const { models } = opts;
  const daemonInstanceId = opts.home?.daemonInstanceId ?? null;
  const explicitNullThread = data.threadId === null;
  let requestedThread = typeof data.threadId === "string" ? data.threadId.trim() : "";
  const normalizedQuery = typeof data.query === "string" ? data.query.trim().toLowerCase() : "";
  const effectiveLimit = Number.isSafeInteger(data.limit)
    ? Math.min(MAX_PAGE_SIZE, Math.max(1, data.limit))
    : MAX_ROOT_SESSIONS;
  const rawOffset = Number.isSafeInteger(data.offset) && data.offset >= 0 ? data.offset : 0;
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const liveStatus = opts.liveStatusOverride;
  const offline = opts.offlineCatalog;
  const managed = opts.sessionCatalog ?? (offline && (offline.persisted ?? {}));
  const verifiedLineage = new Map((managed?.verifiedLineage ?? []).filter(row => row.revokedAt === null).map(row => [row.threadId, row]));
  const allowedRoots = opts.rootIds && new Set(opts.rootIds);

  if (opts.usagePaths && managed?.backfillComplete) {
    return listLogFiles(paths.logsDir).filter(file => {
      const row = verifiedLineage.get(file.threadId);
      return row && verifiedLineage.has(row.rootThreadId) && (!allowedRoots || allowedRoots.has(row.rootThreadId));
    }).map(file => file.filePath);
  }

  const liveMap = new Map();
  if (liveStatus && Array.isArray(liveStatus.threads)) {
    const pendingByThread = new Map();
    if (liveStatus.pendingRequestCounts && typeof liveStatus.pendingRequestCounts === "object") {
      for (const [tid, cnt] of Object.entries(liveStatus.pendingRequestCounts)) {
        if (Number.isInteger(cnt) && cnt > 0) pendingByThread.set(tid, cnt);
      }
    } else {
      for (const r of liveStatus.pendingRequests || []) {
        pendingByThread.set(r.threadId, (pendingByThread.get(r.threadId) || 0) + 1);
      }
    }
    for (const t of liveStatus.threads) {
      liveMap.set(t.threadId, { ...t, pendingRequestsCount: pendingByThread.get(t.threadId) || 0 });
    }
  }

  const effectiveClassMap = new Map();
  if (liveStatus?.classifications && typeof liveStatus.classifications === "object") {
    for (const [tid, rec] of Object.entries(liveStatus.classifications)) {
      if (rec && typeof rec.kind === "string") effectiveClassMap.set(tid, rec);
    }
  } else {
    for (const [tid, rec] of loadDiskExclusions(paths.exclusionsFile).entries()) {
      effectiveClassMap.set(tid, rec);
    }
  }
  if (managed?.backfillComplete || offline) {
    for (const [id, row] of verifiedLineage) {
      if (effectiveClassMap.get(id)?.kind === "ignored") continue;
      effectiveClassMap.set(id, { kind: row.threadId === row.rootThreadId ? "managed_root" : "managed_subagent", sourceVerified: true });
    }
  }

  const titleMap = getSessionTitleMap(paths.sessionIndex);
  const logFiles = listLogFiles(paths.logsDir);
  const presentPaths = new Set(logFiles.map((f) => f.filePath));
  pruneStaleLogIndexEntries(presentPaths);
  const logById = new Map();
  const lightById = new Map();

  for (const f of logFiles) {
    try {
      const light = scanLogLightCached(f.filePath, f.st, f.threadId);
      logById.set(f.threadId, f);
      lightById.set(f.threadId, light);
    } catch {
      // Isolate per-file deletion/rotation/parse error
    }
  }

  const allIds = Array.from(new Set([...lightById.keys(), ...liveMap.keys()]));
  const offlineRows = offline && readOfflineCodexRows([...allIds, ...verifiedLineage.keys()], offline.persisted?.startup);
  const managedMeta = offline ? offlineSessionMetadata(offline.persisted, offline.owner, offlineRows) : managed?.sessionMeta ?? {};
  const dbQueryOpts = {
    dbPath: paths.stateDb,
    ...(Number.isFinite(opts.nowMs) ? { nowMs: opts.nowMs } : {}),
    ...(Number.isFinite(opts.dbCacheTtlMs) ? { cacheTtlMs: opts.dbCacheTtlMs } : {}),
  };
  const consistentDb = offline ? new Map([...offlineRows].map(([id, row]) => [id, {
    cwd: row.cwd, model: row.model, sourceInfo: parseSessionSource(row.source), hasSourceColumn: Object.hasOwn(row, "source"),
    agentNickname: row.agent_nickname, agentRole: row.agent_role,
  }])) : managed && new Map((managed.codexRows ?? []).map(row => [row.id, {
    cwd: row.cwd, model: row.model, sourceInfo: parseSessionSource(row.source), hasSourceColumn: Object.hasOwn(row, "source"),
    agentNickname: row.agentNickname, agentRole: row.agentRole,
  }]));
  const dbMetaMap = consistentDb || getCodexDbMetaMap(allIds, dbQueryOpts).map;

  // Step 1: Build unified candidate metadata for every known thread
  const candidates = new Map();
  const rejectedAncestors = new Set();
  // Seed negative classifications (including log-less excluded ancestors) before candidate & ancestor resolution
  for (const [tid, rec] of effectiveClassMap.entries()) {
    if (rec.kind === "ignored" || rec.kind === "unattached_subagent") {
      rejectedAncestors.add(tid);
    }
  }
  for (const tid of allIds) {
    const light = lightById.get(tid) || null;
    const live = liveMap.get(tid) || null;
    const liveClass = effectiveClassMap.get(tid) || null;
    const dbRow = dbMetaMap.get(tid) || null;
    const offlineRow = offlineRows?.get(tid);
    const dbSrc = dbRow?.sourceInfo || { kind: "unknown" };

    // Strict 4-tier classification: Live Bridge -> Explicit Log -> SQLite -> Legacy Fallback
    let classification = "holdback"; // "root" | "subagent" | "ignored" | "holdback"
    let rootVerified = false;
    const isLiveVerifiedRoot = Boolean(
      (live && live.isSubagent !== true && live.sourceVerified !== false) ||
      (liveClass?.kind === "managed_root" && liveClass.sourceVerified !== false)
    );
    const isLiveProvisionalRoot = Boolean(
      (live && live.isSubagent !== true && live.sourceVerified === false) ||
      (liveClass?.kind === "managed_root" && liveClass.sourceVerified === false)
    );

    if (liveClass?.kind === "ignored" || liveClass?.kind === "unattached_subagent") {
      classification = "ignored";
    } else if (live?.isSubagent === true || liveClass?.kind === "managed_subagent") {
      classification = "subagent";
    } else if (isLiveVerifiedRoot) {
      classification = "root";
      rootVerified = true;
    } else if (isLiveProvisionalRoot) {
      // Live/known provisional root stays standalone observation-only (never demoted by stale SQLite, never enters usagePaths, never attaches descendants)
      classification = "root";
      rootVerified = false;
    } else if (light?.logClassification === "ignored" || light?.logClassification === "unattached_subagent") {
      classification = "ignored";
    } else if (allowedRoots && light?.logClassification === "root") {
      // Legacy Bridge fallback preserves cold-started authorized root compatibility against stale SQLite
      classification = "root";
      rootVerified = true;
    } else if (light?.logClassification === "subagent" || light?.isSubagent === true) {
      classification = "subagent";
    } else if (light?.explicitRootVerified === true) {
      classification = "root";
      rootVerified = true;
    } else if (light?.logClassification === "provisional_root") {
      classification = "holdback";
    } else if (dbSrc.kind === "internal_ignored") {
      classification = "ignored";
    } else if (dbSrc.kind === "subagent_spawn") {
      classification = "subagent";
    } else if (dbSrc.kind === "top_level") {
      classification = "root";
      rootVerified = true;
    } else if (
      (light?.hasThreadMeta && light.isSubagent !== true) ||
      light?.hasSupervisorPrompt
    ) {
      classification = "root";
      rootVerified = true;
    } else {
      // No positive root evidence (e.g., DB locked, missing `source` column, or unverified raw log) -> hold back
      classification = "holdback";
    }

    if (classification === "ignored" || classification === "holdback" ||
        (allowedRoots && classification === "root" && !allowedRoots.has(tid))) {
      rejectedAncestors.add(tid);
      continue;
    }

    const isSubagent = classification === "subagent";
    const parentThreadId = isSubagent
      ? (verifiedLineage.get(tid)?.parentThreadId || live?.parentThreadId || light?.parentThreadId || dbSrc.parentThreadId || null)
      : null;
    const agentPath = live?.agentPath || light?.agentPath || dbSrc.agentPath || null;
    const agentNickname = live?.agentNickname || light?.agentNickname || dbRow?.agentNickname || dbSrc.agentNickname || null;
    const agentRole = live?.agentRole || light?.agentRole || dbRow?.agentRole || dbSrc.agentRole || null;
    const subagentKind = isSubagent ? (live?.subagentKind || light?.subagentKind || dbSrc.subagentKind || "thread_spawn") : null;
    const depth = isSubagent ? (live?.depth ?? light?.depth ?? dbSrc.depth ?? 1) : 0;

    const baseCwd = cleanPathPrefix(live?.cwd || light?.cwd || dbRow?.cwd || null);
    const prevModel = light?.model || dbRow?.model || null;
    const liveModel = live?.model || prevModel || null;
    const modelChanged = Boolean(live?.model && prevModel && live.model !== prevModel);
    let effEffort;
    if (live && "effort" in live) {
      effEffort = live.effort || null;
    } else if (modelChanged) {
      effEffort = null;
    } else {
      effEffort = light?.effort || null;
    }
    const tierSource = live && Object.hasOwn(live, "serviceTier") ? live : light;
    const serviceTier = isValidServiceTierString(tierSource?.serviceTier, { allowEmpty: false }) ? tierSource.serviceTier : null;
    const threadChoice = { model: liveModel, effort: effEffort, serviceTier,
      serviceTierName: tierSource?.serviceTierName };
    const running = live?.status === "running" || live?.status === "waiting_input";
    const hasTurnConfig = live && ("activeTurnModel" in live || live.hasUnobservedActiveTurn);
    const activeChoice = running ? {
      model: hasTurnConfig ? live.activeTurnModel : liveModel,
      effort: hasTurnConfig ? live.activeTurnEffort : effEffort,
      serviceTier: live.activeTurnServiceTier, serviceTierName: live.activeTurnServiceTierName,
    } : null;
    const lastModelSub = selectionSub(live ? activeChoice || threadChoice : light?.lastChoice || threadChoice, models);

    const liveTs = live ? getStableLiveTimestamp(tid, live) : null;
    const mtimeMs = Math.max(light?.mtimeMs || 0, liveTs?.ms || 0);
    const updatedAt = mtimeMs > 0 ? new Date(mtimeMs).toISOString() : (liveTs?.iso || light?.updatedAt || null);

    let name;
    let shortName;
    if (isSubagent) {
      const labels = formatSubagentLabels({ agentPath, agentNickname, agentRole, subagentKind, threadId: tid });
      shortName = labels.shortName;
      name = labels.fullName;
    } else {
      name =
        (Object.hasOwn(managedMeta, tid) && managedMeta[tid].name) || offlineRow?.displayName || offlineRow?.fallbackName || live?.name ||
        light?.name ||
        titleMap.get(tid) ||
        light?.fallbackSnippet ||
        `会话 ${tid.slice(0, 8)}`;
      shortName = name;
    }

    const counts = light?.counts || { core: 0, narration: 0, tool: 0 };
    const status = live?.status || light?.status || "idle";
    const proj = normalizeProjectInfo(baseCwd);
    // A logged root with positive local Codex evidence can request backfill on the first Bridge start.
    const canBackfill = offline && !offline.persisted && rootVerified && dbSrc.kind === "top_level" &&
      typeof offlineRow?.archived === "boolean";
    const actionMeta = managedMeta[tid] ?? (canBackfill ? {
      archived: offlineRow.archived, name, idle: true, owned: false, historyEligible: true, sharedEligible: true,
    } : null);

    candidates.set(tid, {
      threadId: tid,
      isSubagent,
      rootVerified: !isSubagent && rootVerified,
      ...(isSubagent ? {} : rootVerified ? {} : { sourceVerified: false }),
      parentThreadId,
      rootParentThreadId: isSubagent ? (verifiedLineage.get(tid)?.rootThreadId || live?.rootParentThreadId || light?.rootParentThreadId || null) : null,
      ...(actionMeta ? { archived: actionMeta.archived, sessionActions: actionMeta } :
        typeof offlineRow?.archived === "boolean" ? { archived: offlineRow.archived } : {}),
      depth,
      agentPath,
      agentNickname,
      agentRole,
      subagentKind,
      name,
      shortName,
      cwd: proj.cwd,
      projectKey: proj.projectKey,
      projectName: proj.projectName,
      model: liveModel,
      effort: effEffort,
      serviceTier: threadChoice.serviceTier,
      serviceTierName: tierName(threadChoice, models),
      lastModelSub,
      sandbox: live?.sandbox || light?.sandbox || null,
      approvalPolicy: light?.approvalPolicy || null,
      status,
      updatedAt,
      mtimeMs,
      size: light?.size || 0,
      contentHash: light?.contentHash || "live-only",
      visibleCount: counts.core,
      displayCount: counts.core + counts.narration,
      processCount: counts.narration + counts.tool,
      counts,
      isLive: Boolean(live),
      pendingRequestsCount: live?.pendingRequestsCount || 0,
      subagentCount: 0,
      activeSubagentCount: 0,
      parentName: null,
    });
  }

  // Step 1b (R9 P1 + R10 P1): Bounded fail-closed lookup of referenced ancestor IDs absent from local logs/live state.
  // Never add SQLite-only rows as display candidates; allow recorded rootParentThreadId fallback ONLY when
  // an ancestor is affirmatively confirmed absent (never when unclassified/source=NULL, budget-skipped, or DB-locked).
  const sqliteOnlyParentMap = new Map();
  const confirmedAbsentAncestors = new Set();
  {
    const inspected = new Set([...candidates.keys(), ...rejectedAncestors]);
    let frontier = new Set();
    for (const c of candidates.values()) {
      if (c.isSubagent && c.parentThreadId && !inspected.has(c.parentThreadId)) {
        frontier.add(c.parentThreadId);
      }
    }
    const maxAncestorLookups =
      Number.isInteger(opts.maxAncestorLookups) && opts.maxAncestorLookups >= 0 ? opts.maxAncestorLookups : 256;
    let totalLookedUp = 0;
    for (let hop = 0; hop < MAX_SUBAGENT_DEPTH && frontier.size > 0 && totalLookedUp < maxAncestorLookups; hop += 1) {
      const batch = Array.from(frontier).slice(0, maxAncestorLookups - totalLookedUp);
      totalLookedUp += batch.length;
      for (const id of batch) inspected.add(id);
      const ancDbRes = consistentDb ? { map: consistentDb } : getCodexDbMetaMap(batch, dbQueryOpts);
      const nextFrontier = new Set();
      for (const aid of batch) {
        const row = ancDbRes.map.get(aid);
        if (row) {
          const src = row.sourceInfo || { kind: "unknown" };
          if (src.kind === "subagent_spawn" && src.parentThreadId) {
            sqliteOnlyParentMap.set(aid, src.parentThreadId);
            if (!inspected.has(src.parentThreadId)) {
              nextFrontier.add(src.parentThreadId);
            }
          } else {
            // Covers internal_ignored, distinct top_level root, source=NULL/unknown, or parentless subagent -> block fallback
            rejectedAncestors.add(aid);
          }
        } else if ((ancDbRes.dbAvailable && ancDbRes.missingSet?.has(aid)) || ancDbRes.dbNotFound) {
          confirmedAbsentAncestors.add(aid);
        }
        // If DB was locked/failed or batch aborted, leave aid out of confirmedAbsentAncestors (fail-closed)
      }
      frontier = nextFrontier;
    }
  }

  // Step 2: Resolve descendant -> root parent chain with cycle protection; hide orphans
  const rootsMap = new Map();
  const descendantsByRoot = new Map();
  for (const [tid, c] of candidates.entries()) {
    if (!c.isSubagent) {
      rootsMap.set(tid, c);
      descendantsByRoot.set(tid, []);
    }
  }

  for (const [tid, c] of candidates.entries()) {
    if (!c.isSubagent) continue;
    const visited = new Set([tid]);
    let curr = c.parentThreadId;
    let resolvedRootId = null;
    let chainInvalid = false;
    let stoppedAtConfirmedAbsent = false;
    let hops = 0;
    while (curr) {
      if (hops >= MAX_SUBAGENT_DEPTH) {
        chainInvalid = true;
        resolvedRootId = null;
        break;
      }
      if (visited.has(curr)) {
        chainInvalid = true;
        resolvedRootId = null; // cycle
        break;
      }
      visited.add(curr);
      if (rejectedAncestors.has(curr)) {
        // R8 P1: Ancestor exists and was rejected (ignored, holdback, or unclassified SQLite row) -> block stale rootParentThreadId fallback!
        chainInvalid = true;
        resolvedRootId = null;
        break;
      }
      const node = candidates.get(curr);
      if (!node) {
        const sqlParent = sqliteOnlyParentMap.get(curr);
        if (sqlParent) {
          curr = sqlParent;
          hops += 1;
          continue;
        }
        stoppedAtConfirmedAbsent = confirmedAbsentAncestors.has(curr);
        break;
      }
      if (!node.isSubagent) {
        // R6 P1 #2 + R7 P1: Require verified root evidence; stopping at an unverified provisional root blocks stale rootParentThreadId fallback!
        if (node.rootVerified) {
          resolvedRootId = node.threadId;
        } else {
          chainInvalid = true;
        }
        break;
      }
      curr = node.parentThreadId;
      hops += 1;
    }
    // Only fall back to recorded rootParentThreadId when direct parent record was affirmatively CONFIRMED absent,
    // NEVER when chain was cyclic, exceeded max depth, hit an unresolved/budget-skipped/locked/unclassified ancestor, or points to an unverified provisional root.
    if (
      !resolvedRootId &&
      !chainInvalid &&
      stoppedAtConfirmedAbsent &&
      c.rootParentThreadId &&
      rootsMap.get(c.rootParentThreadId)?.rootVerified
    ) {
      resolvedRootId = c.rootParentThreadId;
    }
    if (!resolvedRootId || !rootsMap.get(resolvedRootId)?.rootVerified) {
      // Historical orphan subagent or child of unverified provisional root -> hide from tree (never delete disk file)
      continue;
    }
    const rootNode = rootsMap.get(resolvedRootId);
    c.rootParentThreadId = resolvedRootId;
    c.parentName = rootNode.name;
    // Descendants inherit root's project grouping while preserving their own cwd for details
    c.projectKey = rootNode.projectKey;
    c.projectName = rootNode.projectName;
    descendantsByRoot.get(resolvedRootId).push(c);
  }

  if (opts.usagePaths) {
    const scopedIds = [];
    for (const [rootId, children] of descendantsByRoot.entries()) {
      if (!rootsMap.get(rootId)?.rootVerified) continue;
      scopedIds.push(rootId, ...children.map(child => child.threadId));
    }
    return scopedIds.map(id => logById.get(id)?.filePath).filter(Boolean);
  }

  const isStatusActive = (s) => s === "running" || s === "waiting_input";

  // Compute per-root rollups & group sort keys
  const rootEntries = [];
  for (const [rootId, root] of rootsMap.entries()) {
    const subs = descendantsByRoot.get(rootId) || [];
    subs.sort((a, b) => {
      const aAct = isStatusActive(a.status) ? 1 : 0;
      const bAct = isStatusActive(b.status) ? 1 : 0;
      if (aAct !== bAct) return bAct - aAct;
      if ((b.mtimeMs || 0) !== (a.mtimeMs || 0)) return (b.mtimeMs || 0) - (a.mtimeMs || 0);
      return a.threadId.localeCompare(b.threadId);
    });
    const activeSubs = subs.filter((s) => isStatusActive(s.status)).length;
    root.subagentCount = subs.length;
    root.activeSubagentCount = activeSubs;
    const groupActive = isStatusActive(root.status) || activeSubs > 0;
    const latestGroupMtime = Math.max(root.mtimeMs || 0, ...subs.map((s) => s.mtimeMs || 0));
    rootEntries.push({ root, subs, groupActive, latestGroupMtime });
  }

  rootEntries.sort((a, b) => {
    const aAct = a.groupActive ? 1 : 0;
    const bAct = b.groupActive ? 1 : 0;
    if (aAct !== bAct) return bAct - aAct;
    if (b.latestGroupMtime !== a.latestGroupMtime) return b.latestGroupMtime - a.latestGroupMtime;
    return a.root.threadId.localeCompare(b.root.threadId);
  });

  let homeState = opts.home;
  const boundId = homeState?.currentThreadId;
  if (boundId && (managedMeta[boundId]?.archived || rootsMap.get(boundId)?.archived || offlineRows?.get(boundId)?.archived === true)) {
    homeState = { ...homeState, currentThreadId: null, currentModel: null, currentEffort: null, currentServiceTier: null,
      ...(offline ? { selection: offline.unboundSelection } : {}) };
    if (offline?.followBinding) requestedThread = "";
  }

  // Step 3: Filter + stable pageToken snapshot cursor pagination + independent pinned root merging
  let requestedRootId = null;
  if (requestedThread) {
    if (rootsMap.has(requestedThread)) {
      requestedRootId = requestedThread;
    } else {
      const reqNode = candidates.get(requestedThread);
      if (reqNode?.isSubagent && reqNode.rootParentThreadId && rootsMap.has(reqNode.rootParentThreadId)) {
        requestedRootId = reqNode.rootParentThreadId;
      }
    }
  }

  const rootEntryById = new Map(rootEntries.map((e) => [e.root.threadId, e]));
  const archivedView = data.archived === true;
  const matchedRoots = rootEntries.filter(entry => Boolean(entry.root.archived) === archivedView &&
    (!normalizedQuery || entryMatchesQuery(entry, normalizedQuery)));
  const snapshotQuery = managed ? JSON.stringify([archivedView, Boolean(offline), managed.storeInstanceId, managed.catalogRevision,
    managed.codexMetaVersion, managed.localMgmtVersion, normalizedQuery]) : normalizedQuery;
  const matchedById = new Map(matchedRoots.map((e) => [e.root.threadId, e]));

  let pageToken;
  let orderedIds;
  let effectiveOffset = rawOffset;
  let pageReset = false;
  if (typeof data.pageToken === "string" && data.pageToken) {
    const existingSnap = getValidPageSnapshot(data.pageToken, snapshotQuery, nowMs);
    if (existingSnap) {
      pageToken = data.pageToken;
      orderedIds = existingSnap.orderedIds;
    } else {
      const created = createPageSnapshot(snapshotQuery, matchedRoots.map((e) => e.root.threadId), nowMs);
      pageToken = created.token;
      orderedIds = created.snap.orderedIds;
      if (rawOffset > 0) pageReset = true;
      effectiveOffset = 0;
    }
  } else {
    const created = createPageSnapshot(snapshotQuery, matchedRoots.map((e) => e.root.threadId), nowMs);
    pageToken = created.token;
    orderedIds = created.snap.orderedIds;
  }

  // Scan original snapshot indices so deleting earlier rows never shifts or drops unseen rows
  let prevAliveCount = 0;
  const clampedStart = Math.min(effectiveOffset, orderedIds.length);
  for (let i = 0; i < clampedStart; i++) {
    if (matchedById.has(orderedIds[i])) prevAliveCount += 1;
  }
  const shownMatched = [];
  let scan = clampedStart;
  while (scan < orderedIds.length && shownMatched.length < effectiveLimit) {
    const entry = matchedById.get(orderedIds[scan]);
    scan += 1;
    if (entry) shownMatched.push(entry);
  }
  const nextOffset = scan;
  let afterAliveCount = 0;
  for (let i = nextOffset; i < orderedIds.length; i++) {
    if (matchedById.has(orderedIds[i])) afterAliveCount += 1;
  }
  const totalRoots = prevAliveCount + shownMatched.length + afterAliveCount;
  const hasPrevRoots = prevAliveCount > 0;
  const hasMoreRoots = afterAliveCount > 0;
  const currentPage = prevAliveCount > 0 ? Math.ceil(prevAliveCount / effectiveLimit) + 1 : 1;
  const totalPages = Math.max(currentPage, Math.ceil(totalRoots / effectiveLimit));

  const selectedRoots = [...shownMatched];
  const selectedIds = new Set(selectedRoots.map((e) => e.root.threadId));
  // Merge pinned roots (requested root + bound root when not searching) independently so page rows are never evicted
  const pinnedIds = [];
  if (requestedRootId) pinnedIds.push(requestedRootId);
  if (!normalizedQuery && homeState?.currentThreadId) pinnedIds.push(homeState.currentThreadId);
  for (const pinId of pinnedIds) {
    if (selectedIds.has(pinId)) continue;
    const foundEntry = rootEntryById.get(pinId);
    if (!foundEntry || (managed && Boolean(foundEntry.root.archived) !== archivedView)) continue;
    selectedRoots.push(foundEntry);
    selectedIds.add(pinId);
  }

  const sessions = [];
  const emittedById = new Map();
  for (const { root, subs } of selectedRoots) {
    sessions.push(root);
    emittedById.set(root.threadId, root);
    for (const sub of subs) {
      sessions.push(sub);
      emittedById.set(sub.threadId, sub);
    }
  }

  const requestedEntry = rootEntryById.get(requestedRootId);
  const requestedDetail = emittedById.get(requestedThread) ?? (managed && requestedEntry ?
    [requestedEntry.root, ...requestedEntry.subs].find(row => row.threadId === requestedThread) : undefined);
  if (allowedRoots && requestedThread && !requestedDetail) {
    throw Object.assign(new Error("没有这个会话的面板授权。"), { statusCode: 403 });
  }

  // Step 4: Choose activeThreadId (explicit null or MCP home mode stays on Home unless a valid thread was requested)
  let activeId = null;
  if (explicitNullThread) {
    activeId = null;
  } else if (requestedThread && requestedDetail) {
    activeId = requestedThread;
  } else if (!allowedRoots && !opts.home) {
    const topRoots = selectedRoots.map((e) => e.root);
    topRoots.sort((a, b) => {
      const aAct = isStatusActive(a.status) ? 1 : 0;
      const bAct = isStatusActive(b.status) ? 1 : 0;
      if (aAct !== bAct) return bAct - aAct;
      if ((b.mtimeMs || 0) !== (a.mtimeMs || 0)) return (b.mtimeMs || 0) - (a.mtimeMs || 0);
      return a.threadId.localeCompare(b.threadId);
    });
    activeId = topRoots[0]?.threadId || null;
  }

  // Step 5: Full-parse messages ONLY for activeId; share the exact merged meta object
  let active = null;
  let activeContentHash = "";
  if (activeId) {
    const mergedMeta = emittedById.get(activeId) ?? requestedDetail;
    const live = liveMap.get(activeId) || null;
    const logFile = logById.get(activeId) || null;
    const dbRow = dbMetaMap.get(activeId) || null;

    let parsed = null;
    if (logFile) {
      try {
        const nameDigest = crypto.createHash("sha256").update(JSON.stringify((models || []).map(m =>
          [m.id, m.serviceTiers?.map(t => [t.id, t.name])]))).digest("hex");
        parsed = parseActiveMessagesCached(logFile.filePath, activeId, titleMap.get(activeId) || null, dbRow, models, nameDigest);
      } catch {
        parsed = null;
      }
    }

    let inFlightDraft = live?.inFlightDraft || "";
    let inFlightDraftItemIds = Array.isArray(live?.inFlightDraftItemIds)
      ? live.inFlightDraftItemIds.filter((id) => typeof id === "string" && id.length > 0)
      : [];

    if (inFlightDraft && inFlightDraftItemIds.length > 0 && parsed) {
      const allCompleted = inFlightDraftItemIds.every((id) => parsed.completedMessageItemIds?.has(id));
      if (allCompleted) {
        inFlightDraft = "";
        inFlightDraftItemIds = [];
      }
    }

    const activeItemsCount = Number(live?.activeItemsTotal || 0);
    const activeItemsArr = Array.isArray(live?.activeItems) ? live.activeItems : [];
    const hasNonMessageActiveItem =
      activeItemsCount > activeItemsArr.length ||
      activeItemsArr.some((it) => it && it.type !== "agentMessage");

    mergedMeta.activeTurnFinalized = Boolean(
      live?.activeTurnId &&
      !hasNonMessageActiveItem &&
      parsed?.finalizedTurns?.has(live.activeTurnId)
    );

    if (parsed) {
      if (!live) {
        mergedMeta.lastModelSub = parsed.meta.lastModelSub;
        mergedMeta.serviceTier = parsed.meta.serviceTier;
        mergedMeta.serviceTierName = parsed.meta.serviceTierName;
      }
      // Keep counts in exact lockstep with full parsed result
      mergedMeta.counts = parsed.meta.counts;
      mergedMeta.visibleCount = parsed.meta.visibleCount;
      mergedMeta.displayCount = parsed.meta.displayCount;
      mergedMeta.processCount = parsed.meta.processCount;
      // Render-accurate digest covering actual message fields + identity/model attribution that affect bubble rendering
      const renderedSig = JSON.stringify([
        mergedMeta.isSubagent ? 1 : 0,
        mergedMeta.agentNickname || "",
        parsed.messages.map((m) => [
          m.id,
          m.side || "",
          m.roleLabel || "",
          m.tier || "",
          m.badge || "",
          m.tone || "",
          m.sub || "",
          m.serviceTier || "", m.serviceTierName || "",
          m.ts || "",
          m.text || "",
          m.detail || "",
        ]),
      ]);
      activeContentHash = crypto.createHash("sha256").update(renderedSig).digest("hex").slice(0, 16);
    } else {
      activeContentHash = "live-empty";
    }

    active = {
      meta: mergedMeta,
      contentVersion: `${activeContentHash}:${parsed ? parsed.messages.length : 0}`,
      inFlightDraft,
      inFlightDraftItemIds,
      lastErrorText: parsed?.lastErrorText || null,
      messages: parsed?.messages || [],
    };
  }

  const hasAuthoritativeBound =
    homeState &&
    (Object.prototype.hasOwnProperty.call(homeState, "currentModel") ||
      Object.prototype.hasOwnProperty.call(homeState, "currentEffort"));
  const home = homeState && {
    currentThreadId: homeState.currentThreadId ?? null,
    ...(managed ? { bindingGen: homeState.bindingGen ?? 0 } : {}),
    ...(hasAuthoritativeBound
      ? {
          currentModel: homeState.currentModel ?? null,
          currentEffort: homeState.currentEffort ?? null,
        }
      : {}),
    ...(Object.hasOwn(homeState, "currentServiceTier") ? { currentServiceTier: homeState.currentServiceTier ?? null } : {}),
    current: rootsMap.get(homeState.currentThreadId) || null,
    recent: rootEntries.filter(({ root }) => !root.archived && root.threadId !== homeState.currentThreadId).slice(0, 8).map(entry => entry.root),
    selection: homeState.selection,
    defaults: homeState.defaults,
  };

  // Step 6: Structured ETag covering tree identity/metadata, active message content, AND full draft text + draft itemIds
  const treeSigRaw = JSON.stringify([daemonInstanceId || "", managed ? snapshotQuery : null,
    sessions.map((s) => [
      s.threadId,
      s.isSubagent ? 1 : 0,
      s.sourceVerified === false ? 0 : 1,
      s.parentThreadId || "",
      s.rootParentThreadId || "",
      s.projectKey || "",
      s.projectName || "",
      s.name || "",
      s.archived ?? false,
      s.sessionActions ?? null,
      s.shortName || "",
      s.agentPath || "",
      s.agentNickname || "",
      s.status || "",
      s.updatedAt || "",
      s.size || 0,
      s.contentHash || "",
      s.cwd || "",
      s.model || "",
      s.effort || "",
      s.serviceTier || "", s.serviceTierName || "",
      s.lastModelSub || "",
      s.sandbox || "",
      s.visibleCount || 0,
      s.displayCount || 0,
      s.subagentCount || 0,
      s.activeSubagentCount || 0,
    ])
  ]);
  const treeDigest = crypto.createHash("sha256").update(treeSigRaw).digest("hex").slice(0, 20);
  const draftSig = active?.inFlightDraft || "";
  const draftIdsSig = (active?.inFlightDraftItemIds || []).join(",");
  const etag = [
    Boolean(liveStatus) ? "1" : "0",
    daemonInstanceId || "",
    treeDigest,
    activeId || "",
    active?.contentVersion || "",
    active?.meta?.status || "",
    active?.meta?.activeTurnFinalized ? 1 : 0,
    active?.meta?.lastModelSub || "",
    active?.meta?.pendingRequestsCount || 0,
    draftIdsSig,
    draftSig,
    normalizedQuery,
    effectiveOffset,
    nextOffset,
    effectiveLimit,
    totalRoots,
    hasPrevRoots ? 1 : 0,
    hasMoreRoots ? 1 : 0,
    currentPage,
    totalPages,
    pageReset ? 1 : 0,
    data.pageToken ? (pageToken || "") : "",
    opts.sessionManagement && JSON.stringify(opts.sessionManagement),
    opts.sessionManagement && archivedView,
    home && JSON.stringify(home),
  ].join("|");

  if (data.etag && data.etag === etag) {
    return { unchanged: true, etag, pageToken, daemonInstanceId };
  }

  return {
    etag,
    daemonInstanceId,
    daemonOnline: Boolean(liveStatus),
    sessions,
    activeThreadId: activeId,
    active,
    totalRoots,
    offset: effectiveOffset,
    nextOffset,
    limit: effectiveLimit,
    hasPrevRoots,
    hasMoreRoots,
    currentPage,
    totalPages,
    pageToken,
    pageReset,
    ...(opts.sessionManagement ? { sessionManagement: opts.sessionManagement, archivedView: data.archived === true } : {}),
    ...(home ? { home } : {}),
  };
}
