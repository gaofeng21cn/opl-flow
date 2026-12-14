import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { threadIdPattern } from "../../../lib/thread-ownership.mjs";

const lifetimeMs = 8 * 60 * 60 * 1000;

function forbidden() {
  return Object.assign(new Error("没有这个会话的面板授权，请在所属对话重新打开面板。"), { statusCode: 403 });
}

function claims(payload) {
  return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
}

// 只用来排除其他对话的票据，签名和有效期仍由 Bridge 校验。
export function matchesPanelOwner(ticket, owner) {
  try { return claims(ticket.split(".", 1)[0])[0] === owner; } catch { return false; }
}

// An unsigned claim can reject a read ticket early. It cannot authorize a write.
export function hasPanelWriteClaim(ticket, capability) {
  try {
    return /^[\w-]{1,1024}\.[\w-]{43}$/.test(ticket) && claims(ticket.split(".", 1)[0])[4] === capability;
  } catch { return false; }
}

// A token belongs to one owning conversation and one generation of its anchor thread.
export function createPanelAccess(owners, identities, now = Date.now, hasHistory = () => false) {
  const key = randomBytes(32);
  const sign = payload => createHmac("sha256", key).update(payload).digest();
  const ownsRoot = (owner, id) => {
    const identity = identities.get(id);
    const record = owners.get(id);
    return threadIdPattern.test(id) && record?.ownerConversationId === owner &&
      (identity ? identity.kind === "managed_root" && identity.sourceVerified !== false : record.restored && hasHistory(id));
  };

  const capabilities = ["read", "manage", "preferences"];

  function issue(owner, threadId = null, cap = "read") {
    const entry = owners.get(threadId);
    if (!owner || !capabilities.includes(cap) || (cap === "manage" && threadId === null) ||
        (threadId !== null && (typeof threadId !== "string" || !ownsRoot(owner, threadId)))) throw forbidden();
    const payload = Buffer.from(JSON.stringify([owner, threadId, entry?.ownerGen ?? null, now() + lifetimeMs, cap])).toString("base64url");
    return payload + "." + sign(payload).toString("base64url");
  }

  function scope(token, requestedThread) {
    if (typeof token !== "string" || !/^[\w-]{1,1024}\.[\w-]{43}$/.test(token)) throw forbidden();
    const [payload, signature] = token.split(".");
    if (!timingSafeEqual(sign(payload), Buffer.from(signature, "base64url"))) throw forbidden();
    const [owner, anchor, ownerGen, expiresAt, cap = "read"] = claims(payload);
    const entry = owners.get(anchor);
    if (!capabilities.includes(cap) || now() >= expiresAt || (anchor !== null && (!ownsRoot(owner, anchor) || entry.ownerGen !== ownerGen))) throw forbidden();

    const threadId = requestedThread === undefined ? anchor : requestedThread;
    if (requestedThread !== undefined && (typeof threadId !== "string" || !ownsRoot(owner, threadId))) throw forbidden();
    const threadIds = Array.from(owners.keys()).filter(id => ownsRoot(owner, id));
    return { owner, anchor, threadId, threadIds, cap };
  }

  return { issue, scope };
}
