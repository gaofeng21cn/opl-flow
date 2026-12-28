import path from "node:path";

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const LOOPBACK_ADDR_RE = /^(?:127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})$/i;
const WINDOWS_DRIVE_PATH_RE = /^\/([a-zA-Z]):(\/.*)?$/;
const SELECTION_KEYS = ["model", "effort", "serviceTier"];

export const DRAFT_TTL_MS = 300_000;
export const DRAFT_CLAIM_TIMEOUT_MS = 10_000;
export const DRAFT_MAX_BUCKETS = 32;
export const FRESH_CONVERSATION_CLOCK_SKEW_MS = 250;
export const FRESH_CONVERSATION_MAX_AGE_MS = 60_000;

function normalizePosixPath(rawPath) {
  const replaced = rawPath.replace(/\\/g, "/");
  let normalized = path.posix.normalize(replaced);
  if (!normalized.startsWith("/")) normalized = "/" + normalized;
  normalized = normalized.replace(/^\/+/, "/");
  if (normalized.length > 1) normalized = normalized.replace(/\/+$/, "") || "/";
  return normalized;
}

function normalizeSingleWorkspaceUri(raw) {
  if (typeof raw !== "string" || raw.length < 1 || raw.length > 2048 || CONTROL_CHAR_RE.test(raw)) {
    return "";
  }
  const trimmed = raw.trim();
  if (!trimmed) return "";
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return "";
  }
  const protocol = url.protocol.toLowerCase();
  let decoded;
  try {
    decoded = decodeURIComponent(url.pathname);
  } catch {
    return "";
  }
  if (!decoded || CONTROL_CHAR_RE.test(decoded)) return "";

  if (protocol === "file:") {
    if (url.username || url.password || url.search || url.hash) return "";
    const host = url.hostname.toLowerCase() === "localhost" ? "" : url.hostname.toLowerCase();
    // Parse the raw path before WHATWG URL dot-segment resolution so `..` / `%2e%2e` cannot strip drive/share roots.
    const rawFileMatch = /^file:\/\/([^/?#]*)(\/.*)?$/i.exec(trimmed);
    if (!rawFileMatch) return "";
    const rawPathPart = rawFileMatch[2] || "/";
    let rawDecoded;
    try {
      rawDecoded = decodeURIComponent(rawPathPart);
    } catch {
      return "";
    }
    if (!rawDecoded || CONTROL_CHAR_RE.test(rawDecoded)) return "";
    const slashPath = rawDecoded.replace(/\\/g, "/").replace(/^\/+/, "/");
    let normalizedPath;
    if (!host) {
      const driveMatch = WINDOWS_DRIVE_PATH_RE.exec(slashPath);
      if (driveMatch) {
        const drive = driveMatch[1].toLowerCase();
        const subRaw = driveMatch[2] || "/";
        let sub = path.posix.normalize(subRaw.startsWith("/") ? subRaw : "/" + subRaw);
        sub = sub.replace(/^\/+/, "/");
        if (sub.length > 1) sub = sub.replace(/\/+$/, "") || "/";
        normalizedPath = sub === "/" ? `/${drive}:/` : `/${drive}:${sub.toLowerCase()}`;
      } else {
        normalizedPath = normalizePosixPath(slashPath);
      }
    } else {
      // Anchor the UNC share segment so `..` / `%2e%2e` traversal can never escape into another share.
      const uncMatch = /^\/([^/]+)(\/.*)?$/.exec(slashPath);
      if (!uncMatch) return "";
      const share = uncMatch[1];
      if (!share || share === "." || share === "..") return "";
      const subRaw = uncMatch[2] || "/";
      let sub = path.posix.normalize(subRaw.startsWith("/") ? subRaw : "/" + subRaw);
      sub = sub.replace(/^\/+/, "/");
      if (sub.length > 1) sub = sub.replace(/\/+$/, "") || "/";
      normalizedPath = sub === "/" ? `/${share}` : `/${share}${sub}`;
    }
    return `file://${host}${normalizedPath}`;
  }

  const host = url.host.toLowerCase();
  if (!host || !decoded.startsWith("/")) return "";
  const normalizedPath = normalizePosixPath(decoded);
  return `${protocol}//${host}${normalizedPath}${url.search}${url.hash}`;
}

export function normalizeWorkspaceKey(workspaceUris) {
  if (!Array.isArray(workspaceUris) || workspaceUris.length < 1 || workspaceUris.length > 32) {
    return "";
  }
  const normalized = new Set();
  for (const item of workspaceUris) {
    const entry = normalizeSingleWorkspaceUri(item);
    if (!entry) return "";
    normalized.add(entry);
  }
  return JSON.stringify([...normalized].sort());
}

export function isLoopbackLsAddress(addr) {
  if (typeof addr !== "string") return false;
  const trimmed = addr.trim();
  const match = LOOPBACK_ADDR_RE.exec(trimmed);
  if (!match) return false;
  const port = Number(match[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

export async function fetchConversationMeta({
  lsAddress,
  csrfToken,
  conversationId,
  timeoutMs = 1500,
  fetchImpl = fetch,
} = {}) {
  const addr = typeof lsAddress === "string" ? lsAddress.trim() : "";
  const token = typeof csrfToken === "string" ? csrfToken.trim() : "";
  const owner = typeof conversationId === "string" ? conversationId.trim() : "";
  if (!isLoopbackLsAddress(addr) || !token || CONTROL_CHAR_RE.test(token) || !owner) {
    return { ok: false, reason: "ls_unavailable" };
  }
  let response;
  try {
    response = await fetchImpl(`http://${addr}/product.v1.ConversationService/GetConversation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": token,
      },
      body: JSON.stringify({ conversationId: owner }),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return { ok: false, reason: "ls_unavailable" };
  }
  if (!response?.ok) {
    return { ok: false, reason: "ls_unavailable" };
  }
  let body;
  try {
    body = await response.json();
  } catch {
    return { ok: false, reason: "ls_invalid" };
  }
  if (!body || typeof body !== "object" || Array.isArray(body) || body.id !== owner) {
    return { ok: false, reason: "ls_invalid" };
  }
  const createTime = body.metadata?.createTime;
  if (typeof createTime !== "string") {
    return { ok: false, reason: "ls_invalid" };
  }
  const createTimeMs = Date.parse(createTime);
  if (!Number.isFinite(createTimeMs)) {
    return { ok: false, reason: "ls_invalid" };
  }
  return {
    ok: true,
    id: body.id,
    createTimeMs,
    parentConversationId: typeof body.metadata.parentConversationId === "string" ? body.metadata.parentConversationId : "",
    rootConversationId: typeof body.metadata.rootConversationId === "string" ? body.metadata.rootConversationId : "",
    projectId: typeof body.metadata.projectId === "string" ? body.metadata.projectId : "",
  };
}

export function isFreshRootConversation(meta, draftUpdatedAt, nowMs, owner) {
  if (!meta || typeof meta !== "object" || meta.ok === false) return false;
  if (!Number.isFinite(meta.createTimeMs) || !Number.isFinite(draftUpdatedAt) || !Number.isFinite(nowMs)) {
    return false;
  }
  if (meta.parentConversationId) return false;
  const expectedOwner = owner ?? meta.conversationId ?? meta.id ?? "";
  if (meta.rootConversationId && (!expectedOwner || meta.rootConversationId !== expectedOwner)) {
    return false;
  }
  if (meta.createTimeMs < draftUpdatedAt - FRESH_CONVERSATION_CLOCK_SKEW_MS) return false;
  if (meta.createTimeMs > nowMs + FRESH_CONVERSATION_CLOCK_SKEW_MS) return false;
  if (nowMs - meta.createTimeMs > FRESH_CONVERSATION_MAX_AGE_MS) return false;
  return true;
}

function cleanSelection(input) {
  const cleaned = {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return cleaned;
  for (const key of SELECTION_KEYS) {
    const value = input[key];
    if (typeof value === "string" && value.length > 0) cleaned[key] = value;
  }
  return cleaned;
}

export function createDraftStore({
  ttlMs = DRAFT_TTL_MS,
  claimTimeoutMs = DRAFT_CLAIM_TIMEOUT_MS,
  maxBuckets = DRAFT_MAX_BUCKETS,
  now = Date.now,
} = {}) {
  const entries = new Map();
  let seq = 0;

  function prune() {
    const ts = now();
    for (const [key, entry] of entries) {
      if (entry.state === "claiming") {
        // Fail-closed: a timed-out claim may have already committed remotely, so drop it instead of rolling back.
        if (ts - entry.claimingAt > claimTimeoutMs) entries.delete(key);
      } else if (ts - entry.updatedAt > ttlMs) {
        entries.delete(key);
      }
    }
  }

  function evictOldestPending() {
    let victimKey = null;
    let victimUpdatedAt = Infinity;
    let victimRev = Infinity;
    for (const [key, entry] of entries) {
      if (entry.state !== "pending") continue;
      if (entry.updatedAt < victimUpdatedAt || (entry.updatedAt === victimUpdatedAt && entry.revision < victimRev)) {
        victimKey = key;
        victimUpdatedAt = entry.updatedAt;
        victimRev = entry.revision;
      }
    }
    if (victimKey === null) return false;
    entries.delete(victimKey);
    return true;
  }

  function hasPending() {
    prune();
    for (const entry of entries.values()) {
      if (entry.state === "pending") return true;
    }
    return false;
  }

  function get(workspaceKey) {
    if (!workspaceKey) return null;
    prune();
    const entry = entries.get(workspaceKey);
    if (!entry || entry.state !== "pending") return null;
    return {
      selection: { ...entry.selection },
      updatedAt: entry.updatedAt,
      expiresAt: entry.updatedAt + ttlMs,
      revision: entry.revision,
    };
  }

  function set(workspaceKey, nextSelection, { expectedRevision } = {}) {
    prune();
    const existing = entries.get(workspaceKey);
    if (existing?.state === "claiming") {
      throw Object.assign(new Error("草稿预选正在同步到新对话，请稍候重试。"), {
        statusCode: 409,
        code: "PANEL_RETRYABLE",
      });
    }
    if (expectedRevision !== undefined && (existing?.revision ?? null) !== expectedRevision) {
      throw Object.assign(new Error("草稿预选刚刚已被更新，请重试。"), {
        statusCode: 409,
        code: "PANEL_RETRYABLE",
        revisionConflict: true,
      });
    }
    const selection = cleanSelection(nextSelection);
    if (Object.keys(selection).length === 0) {
      entries.delete(workspaceKey);
      return { selection: {}, active: false, expiresAt: null, revision: null };
    }
    if (!existing && entries.size >= maxBuckets && !evictOldestPending()) {
      throw Object.assign(new Error("草稿预选暂存已满，请稍候重试。"), {
        statusCode: 409,
        code: "PANEL_RETRYABLE",
      });
    }
    const updatedAt = now();
    const revision = ++seq;
    entries.set(workspaceKey, {
      workspaceKey,
      selection,
      updatedAt,
      revision,
      state: "pending",
      claimingOwner: null,
      claimingAt: null,
    });
    return {
      selection: { ...selection },
      active: true,
      updatedAt,
      expiresAt: updatedAt + ttlMs,
      revision,
    };
  }

  function tryClaim(workspaceKey, owner) {
    if (!workspaceKey) return { ok: false, reason: "no_draft" };
    prune();
    const entry = entries.get(workspaceKey);
    if (!entry) return { ok: false, reason: "no_draft" };
    if (entry.state === "claiming") {
      return { ok: false, reason: entry.claimingOwner === owner ? "in_progress" : "busy" };
    }
    entry.state = "claiming";
    entry.claimingOwner = owner;
    entry.claimingAt = now();
    return { ok: true, entry: { ...entry, selection: { ...entry.selection } } };
  }

  function finishClaim(workspaceKey, owner, revision, action) {
    const entry = entries.get(workspaceKey);
    if (!entry || entry.state !== "claiming" || entry.claimingOwner !== owner || entry.revision !== revision) {
      return false;
    }
    if (action === "consume") {
      entries.delete(workspaceKey);
      return true;
    }
    if (action === "release") {
      const ts = now();
      if (ts - entry.claimingAt > claimTimeoutMs || ts - entry.updatedAt > ttlMs) {
        entries.delete(workspaceKey);
        return false;
      }
      entry.state = "pending";
      entry.claimingOwner = null;
      entry.claimingAt = null;
      return true;
    }
    return false;
  }

  function clearForTest() {
    entries.clear();
    seq = 0;
  }

  return { hasPending, get, set, tryClaim, finishClaim, clearForTest };
}
