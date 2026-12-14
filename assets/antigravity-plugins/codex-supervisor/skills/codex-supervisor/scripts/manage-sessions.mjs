import { createHash, randomUUID } from "node:crypto";
import { validateAndNormalizeSessionName } from "../../../lib/session-management.mjs";
import { threadIdPattern } from "../../../lib/thread-ownership.mjs";

export const sessionActions = new Set(["archive", "unarchive", "rename"]);

function error(statusCode, code, message, extra = {}) {
  return Object.assign(new Error(message), { statusCode, code, ...extra });
}

function requestId(id) {
  if (id === undefined) return randomUUID();
  if (typeof id !== "string" || !threadIdPattern.test(id)) throw error(400, "INVALID_OP_ID", "Invalid operation ID");
  return id;
}

function fresh(read, scope) {
  return read?.storeVerified === true && read.source === "fresh_tx" && read.storeKey === scope.storeKey &&
    read.storeInstanceId === scope.storeInstanceId && read.rowStatus !== "unavailable";
}

const rpcMethods = { archive: "thread/archive", unarchive: "thread/unarchive", rename: "thread/name/set" };
const localActor = mode => `${mode}:local`;

export function createSessionController({ management, getStore, verifyConfig, lock, rpc, runtime, audit, legacyBound, legacyProtocol, backfill, observeArchived }) {
  const replies = new Map();
  async function getAuthority({ checkConfig = true, options } = {}) {
    const store = getStore();
    if (!management || !store?.verifiedStatus(options).storeVerified) throw error(503, "STORE_UNVERIFIED", "Codex Store is unverified");
    if (checkConfig && !(await verifyConfig(store, options))?.storeVerified) {
      throw error(503, "STORE_UNVERIFIED", "Codex Store configuration could not be verified");
    }
    const scope = store.verifiedStatus(options);
    if (!scope.storeVerified || getStore() !== store) throw error(503, "STORE_UNVERIFIED", "Codex Store changed");
    return { store, scope };
  }

  async function loadedThreads(options = { deadlineMs: Date.now() + 1800 }) {
    const loaded = new Set();
    const seen = new Set();
    let cursor;
    for (let page = 0; page < 100; page++) {
      assertDeadline(options);
      const reply = await rpc("thread/loaded/list", { limit: 100, ...(cursor ? { cursor } : {}) }, Math.max(1, options.deadlineMs - Date.now()));
      if (!Array.isArray(reply?.data) || !reply.data.every(id => typeof id === "string")) throw error(503, "RUNTIME_UNVERIFIED", "Invalid loaded thread list");
      for (const id of reply.data) loaded.add(id);
      if (reply.nextCursor === null || reply.nextCursor === undefined) return loaded;
      cursor = reply.nextCursor;
      if (typeof cursor !== "string" || !cursor || seen.has(cursor)) break;
      seen.add(cursor);
    }
    throw error(503, "RUNTIME_UNVERIFIED", "Could not exhaust the loaded thread catalog");
  }

  function authorize(context, threadId, snapshot, authorizePanel) {
    const panel = context.mode === "panel" ? authorizePanel(context.ticket, threadId) : null;
    const owned = snapshot.owners.find(row => row.threadId === threadId);
    if (panel && (panel.cap !== "manage" || owned?.ownerConversationId !== panel.owner)) {
      throw error(403, "MANAGE_FORBIDDEN", "A managing ticket and verified ownership are required");
    }
    if (context.mode === "history" || context.mode === "shared") {
      const bindings = snapshot.bindings.filter(row => row.status === "active" && row.threadId === threadId);
      const bindingProtected = context.mode === "history" ? bindings.length > 0 || legacyBound(threadId) :
        bindings.some(row => row.owner !== owned?.ownerConversationId) || (!bindings.length && legacyBound(threadId));
      if (bindingProtected || snapshot.leases.some(row => row.threadId === threadId)) {
        throw error(409, "THREAD_IN_USE", "A binding or lease protects this thread");
      }
    }
    return { actorKey: panel ? `panel:${panel.owner}` : localActor(context.mode), panel };
  }

  function assertDeadline(options) {
    if (options.signal?.aborted || Date.now() >= options.deadlineMs) {
      throw error(options.signal?.aborted ? 503 : 408, options.signal?.aborted ? "OP_CANCELLED" : "OP_DEADLINE", "Operation expired before dispatch", { opId: options.opId, outcome: "not_dispatched" });
    }
  }

  function managementSubtree(store, local, threadId, options) {
    const discovered = store.discoverDescendants(threadId, options);
    if (discovered === null) throw error(503, "LINEAGE_UNAVAILABLE", "Could not verify the Codex subtree");
    return [...new Set([...local.lineage.filter(row => row.rootThreadId === threadId && row.threadId !== threadId && row.revokedAt === null)
      .map(row => row.threadId), ...discovered])].sort();
  }

  async function admission(options, work) {
    try { return await work(); }
    catch (err) {
      if (err.outcome) throw err;
      if (options.signal?.aborted || Date.now() >= options.deadlineMs || ["RPC_TIMEOUT", "SESSION_DEADLINE"].includes(err.code)) {
        throw error(options.signal?.aborted ? 503 : 408, options.signal?.aborted ? "OP_CANCELLED" : "OP_DEADLINE", "Operation expired before dispatch",
          { opId: options.opId, outcome: "not_dispatched" });
      }
      throw Object.assign(err, { opId: options.opId, outcome: "not_dispatched" });
    }
  }

  async function threadName(threadId, options) {
    assertDeadline(options);
    const data = await rpc("thread/read", { threadId, includeTurns: false }, Math.max(1, options.deadlineMs - Date.now()));
    if (data?.thread?.id !== threadId || (typeof data.thread.name !== "string" && data.thread.name !== null)) {
      throw error(503, "NAME_UNVERIFIED", "Could not verify the upstream session name");
    }
    return data.thread.name ?? "";
  }

  async function finish(op, response, options = {}) {
    if (options.signal) assertDeadline(options);
    replies.set(op.opId, response);
    const current = getStore();
    const archived = op.action === "archive";
    const deadlineMs = Math.min(Date.now() + 2000, options.deadlineMs ?? Infinity);
    management.recordOperationReply(op.opId, op.appServerConnId, response, { deadlineMs });
    if (current?.getStatus().appServerConnId !== op.appServerConnId) return { opId: op.opId, outcome: "unknown", stillBlocking: true };
    let loaded;
    if (archived) {
      try { loaded = await loadedThreads({ deadlineMs: deadlineMs - 250, signal: options.signal, opId: op.opId }); } catch {}
    }
    let onlineName;
    const beforeFallback = op.action === "rename" ? current?.readSnapshot([op.threadId], { deadlineMs }) : null;
    const post = beforeFallback?.reads.get(op.threadId);
    if (fresh(post, op) && post.rowStatus === "present" && post.row?.displayName == null) {
      try {
        const remaining = deadlineMs - Date.now() - 250;
        if (remaining > 0) onlineName = await threadName(op.threadId, { ...options, deadlineMs: deadlineMs - 250 });
      } catch {}
    }
    if (options.signal) assertDeadline({ ...options, deadlineMs });
    const result = management.settleLateResponse(op.opId, op.appServerConnId, response, {
      readStore: ids => {
        const snapshot = current?.readSnapshot(ids, { deadlineMs });
        const reads = snapshot?.reads;
        const root = reads?.get(op.threadId);
        if (root?.row && root.row.displayName == null && typeof onlineName === "string" &&
            beforeFallback.codexMetaVersion === snapshot.codexMetaVersion) {
          reads.set(op.threadId, { ...root, row: { ...root.row, displayName: onlineName } });
        }
        return reads;
      },
      readLoaded: () => loaded,
      unloadRuntimeIfMatch: runtime.unloadIfMatch,
    }, { deadlineMs });
    if (result && !result.stillBlocking && result.outcome !== "unknown") replies.delete(op.opId);
    return result;
  }

  function responseFor(data, thrown) {
    if (!thrown) return { kind: "success", data };
    return thrown.rpcError ? { kind: "error", code: thrown.rpcError.code, error: thrown.message } : null;
  }

  function late(op, data, thrown) {
    const response = responseFor(data, thrown);
    if (!response) return;
    return lock(op.threadId, () => finish(op, response)).catch(err => audit(`Could not settle delayed operation ${op.opId}: ${err.message}`));
  }

  async function dispatch(op, method, params, options) {
    let data;
    let failure;
    let dispatched = false;
    try {
      assertDeadline(options);
      if (!management.markDispatched(op.opId, op.appServerConnId, options)) throw error(409, "OP_ALREADY_DISPATCHED", "Operation was already dispatched");
      dispatched = true;
      assertDeadline(options);
      data = await rpc(method, params, options.timeoutMs ?? 20_000, (result, err) => late(op, result, err));
    } catch (err) { failure = err; }
    const response = responseFor(data, failure);
    const settlementBudget = { deadlineMs: Date.now() + 2000 };
    if (!dispatched || failure?.beforeWrite || failure?.outcome === "not_dispatched") {
      const result = management.failUndispatched(op.opId, op.appServerConnId, failure.code, settlementBudget);
      throw Object.assign(failure, result, { statusCode: failure.statusCode || 503, opId: op.opId, outcome: "not_dispatched" });
    }
    if (!response) {
      try { management.markUnknown(op.opId, op.appServerConnId, settlementBudget); }
      catch (err) { audit(`Operation ${op.opId} remains durably dispatched: ${err.message}`); }
      return { failure, result: { opId: op.opId, outcome: "unknown", code: failure.code, error: failure.message, stillBlocking: true } };
    }
    try { return { data, failure, result: await finish(op, response) }; }
    catch (err) { return { data, failure, result: { opId: op.opId, outcome: "unknown", code: err.code, error: err.message, stillBlocking: true } }; }
  }

  async function manage(action, body, context, authorizePanel, { signal, rpcTimeoutMs } = {}) {
    const opId = requestId(body.opId);
    const { threadId } = body;
    if (!sessionActions.has(action) || typeof threadId !== "string" || !threadIdPattern.test(threadId)) throw error(400, "INVALID_TARGET", "A valid managed thread ID is required");
    const targetName = action === "rename" ? validateAndNormalizeSessionName(body.name) : undefined;
    return lock(threadId, () => {
      const options = { deadlineMs: Date.now() + 2000, signal, timeoutMs: rpcTimeoutMs, opId };
      return admission(options, async () => {
        if (context.mode === "panel") authorizePanel(context.ticket, threadId);
        const { store, scope } = await getAuthority({ options });
        backfill?.(store, scope, options);
        let local = management.readSnapshot(scope, options);
        const { actorKey } = authorize(context, threadId, local, authorizePanel);
        const requestHash = createHash("sha256").update(JSON.stringify([scope.storeInstanceId, action, threadId, targetName])).digest("hex");
        const existing = management.getOperation(opId, options);
        if (existing) {
          if (existing.actorKey !== actorKey || existing.requestHash !== requestHash) throw error(409, "OP_ID_CONFLICT", "Operation ID is already in use");
          return ["settled", "settled_unproven"].includes(existing.phase) ? existing.result : { opId, outcome: "unknown", code: "OP_STILL_BLOCKING", stillBlocking: true };
        }
        const root = local.lineage.find(row => row.threadId === threadId && row.rootThreadId === threadId && row.revokedAt === null);
        if (!root) throw error(409, "ROOT_UNVERIFIED", "Target is not a verified managed root");
        const idleRequired = action === "archive" || context.mode === "history" || context.mode === "shared";
        const checkSubtree = action !== "rename" || idleRequired;
        const subtree = checkSubtree ? managementSubtree(store, local, threadId, options) : [];
        const descendants = action === "rename" ? [] : subtree;
        const ids = [threadId, ...descendants];
        const preflightIds = [threadId, ...subtree];
        const beforeActivity = runtime.activity(preflightIds);
        const beforeStore = store.readSnapshot(preflightIds, options);
        if (preflightIds.some(id => !fresh(beforeStore.reads.get(id), scope))) throw error(503, "STORE_UNVERIFIED", "Fresh Codex readback is unavailable");
        const main = beforeStore.reads.get(threadId);
        observeArchived?.(scope, beforeStore.reads, options);
        const isLocal = root.origin === "local_only" && main.rowStatus === "absent_confirmed";
        if (!isLocal && (main.rowStatus !== "present" || typeof main.row?.archived !== "boolean")) throw error(409, "ROOT_UNVERIFIED", "Target is missing authoritative Store metadata");
        const currentlyArchived = isLocal ? local.archives.some(row => row.threadId === threadId) : main.row.archived;
        if (action === "rename" && currentlyArchived) throw error(409, "THREAD_ARCHIVED", "Archived threads cannot be renamed");
        const baselineName = action === "rename" && !isLocal && main.row?.displayName == null ?
          await threadName(threadId, options) : main.row?.displayName;
        let loaded;
        if (idleRequired) {
          runtime.assertIdle(preflightIds);
          if (!isLocal) {
            loaded = await loadedThreads(options);
            for (const id of preflightIds) if (loaded.has(id)) {
              assertDeadline(options);
              const response = await rpc("thread/read", { threadId: id, includeTurns: false }, Math.max(1, options.deadlineMs - Date.now()));
              if (response?.thread?.id !== id || response.thread.status?.type !== "idle") {
                throw error(409, "THREAD_BUSY", "A thread in the subtree is active or unverified");
              }
            }
          }
          runtime.assertIdle(preflightIds);
          if (runtime.activity(preflightIds) !== beforeActivity) throw error(409, "THREAD_BUSY", "Thread activity changed before dispatch");
        }
        assertDeadline(options);
        const finalStore = store.verifiedStatus(options);
        if (!finalStore.storeVerified || finalStore.appServerConnId !== scope.appServerConnId) throw error(503, "STORE_UNVERIFIED", "App-server connection changed");
        if (store.readSnapshot(preflightIds, options).codexMetaVersion !== beforeStore.codexMetaVersion) throw error(409, "STORE_CHANGED", "Thread metadata changed before dispatch");
        local = management.readSnapshot(scope, options);
        authorize(context, threadId, local, authorizePanel);
        if (checkSubtree && JSON.stringify(managementSubtree(store, local, threadId, options)) !== JSON.stringify(subtree)) {
          throw error(409, "STORE_CHANGED", "Thread descendants changed before dispatch");
        }
        if (context.mode === "shared") {
          const targets = new Set(preflightIds);
          if (local.pendingOps.some(op => targets.has(op.threadId) || op.observedState?.descendants?.some(id => targets.has(id)))) {
            throw error(409, "OP_STILL_BLOCKING", "A conflicting operation is unsettled");
          }
        }
        const knownOwner = local.owners.find(row => row.threadId === threadId);
        const activeBindings = local.bindings.filter(row => row.threadId === threadId && row.status === "active");
        const binding = knownOwner ? activeBindings.find(row => row.owner === knownOwner.ownerConversationId) :
          activeBindings.length === 1 ? activeBindings[0] : undefined;
        const before = Object.fromEntries(ids.map(id => {
          const item = beforeStore.reads.get(id);
          return [id, { rowStatus: item.rowStatus, archived: item.row?.archived, name: id === threadId ? baselineName : item.row?.displayName, loaded: loaded?.has(id),
            runtimeGen: runtime.generation(id) }];
        }));
        const prepared = management.prepareOperation({ ...scope, opId, actorKey, requestHash, action, threadId, targetName, descendants,
          expectedOwner: binding?.owner, expectedBindingGen: binding?.bindingGen, expectedRuntimeGen: runtime.generation(threadId), before }, options);
        if (!prepared.created) return prepared.operation.result ?? { opId, outcome: "unknown", stillBlocking: true };
        if (isLocal) return management.settleLocalOnly(opId, main, options);
        const { result } = await dispatch(prepared.operation, rpcMethods[action], { threadId, ...(targetName ? { name: targetName } : {}) }, options);
        return result ?? { opId, outcome: "unknown", stillBlocking: true };
      });
    }, { deadlineMs: Date.now() + 3000, signal, opId });
  }

  function assertNotArchived(threadId, options) {
    const store = getStore();
    const scope = store?.verifiedStatus(options);
    if (!scope?.storeVerified) {
      if (legacyProtocol()) return;
      throw error(503, "STORE_UNVERIFIED", "Could not verify the thread Store");
    }
    const info = store.readThread(threadId, options);
    const confirmed = fresh(info, scope);
    const archived = confirmed && info.row?.archived === true;
    if (archived) observeArchived?.(scope, new Map([[threadId, info]]), options);
    if (archived || management.getArchive(scope, threadId, options)) throw error(409, "THREAD_ARCHIVED", "Thread is archived");
    if (!confirmed || (info.rowStatus === "present" && typeof info.row?.archived !== "boolean")) {
      throw error(503, "STORE_UNVERIFIED", "Could not verify archive state");
    }
    if (management.blockingOperation(scope, threadId, options)) throw error(409, "OP_STILL_BLOCKING", "A conflicting operation is unsettled");
  }

  async function forkSource(threadId, params, { timeoutMs, signal, opId = randomUUID() } = {}) {
    const options = { deadlineMs: Date.now() + 2000, timeoutMs, signal, opId };
    return admission(options, async () => {
      assertNotArchived(threadId, options);
      const store = getStore();
      if (!store?.getStatus().storeVerified && legacyProtocol()) return rpc("thread/fork", params);
      const { scope } = await getAuthority({ options });
      const requestHash = createHash("sha256").update(JSON.stringify(params)).digest("hex");
      const { operation } = management.prepareOperation({ ...scope, opId, actorKey: "cli:local", requestHash, action: "fork_source", threadId }, options);
      const { data, failure, result } = await dispatch(operation, "thread/fork", params, options);
      if (failure) throw Object.assign(failure, result);
      if (result?.outcome !== "synced") throw error(409, "OP_STILL_BLOCKING", "Fork response is awaiting durable settlement", result);
      return data;
    });
  }

  function reconcile(opId, context, authorizePanel, { signal } = {}) {
    const op = management?.getOperation(opId);
    if (!op) throw error(404, "OP_NOT_FOUND", "Operation not found");
    return lock(op.threadId, async () => {
      const options = { opId, signal, deadlineMs: Date.now() + 2000 };
      assertDeadline(options);
      const actorKey = context.mode === "panel" ? `panel:${authorizePanel(context.ticket, op.threadId).owner}` :
        context.mode === "shared" && op.actorKey === "history:local" ? op.actorKey : localActor(context.mode);
      if (context.mode !== "cli" && actorKey !== op.actorKey) throw error(403, "OP_ACTOR", "Operation belongs to another actor");
      const reply = replies.get(opId) ?? op.observedState?.rpcReply;
      if (reply && getStore()?.getStatus().appServerConnId === op.appServerConnId && ["dispatched", "unknown"].includes(op.phase)) {
        const retried = await finish(op, reply, options);
        if (retried && !retried.stillBlocking) return retried;
      }
      assertDeadline(options);
      return management.reconcileOperation(opId, { actorKey, cli: context.mode === "cli", readThread: id => getStore()?.readThread(id, options),
        unloadRuntimeIfMatch: runtime.unloadIfMatch }, options);
    }, { deadlineMs: Date.now() + 3000, opId, signal });
  }

  return { manage, forkSource, reconcile, assertNotArchived, getAuthority, loadedThreads };
}
