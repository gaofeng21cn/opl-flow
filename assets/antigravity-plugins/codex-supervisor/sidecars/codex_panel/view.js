
function startPanel(call, openLink, openFile) {
  const $ = id => document.getElementById(id);
  const notice = $("panel-notice");
  const pages = ["home", "thread", "prefs", "usage"];
  const nav = $("panel-nav");
  const empty = { sessions: [], active: null, activeThreadId: null };
  let launchTicket, ticket, selectedThreadId = null, initialTarget = null, etag, timer, request, scope, page, opening, lastBinding, passiveReconnect, wasDaemonOnline = false;
  let treeQuery = "", treeOffset = 0, treePageToken, offsetHistory = [], lastNextOffset = 0;
  let archivedView = false, browsingSessions = false;
  let usageRequest, usageTimer;
  const renameDialog = $("rename-dialog");
  const renameInput = $("rename-name");
  const actionLabels = { archive: "归档", unarchive: "取消归档", rename: "重命名" };
  const pendingSessionActions = new Set();
  let renameState, toastTimer, toastSeq = 0, bridgeOffline = false;
  const activeSyncToasts = new Map();
  const invoke = (name, args = {}) => call(name, { ...args, ticket }, scope.signal);
  const render = chatRenderer(selectThread, refresh, { openLink, openFile }, {
    onQueryChange(nextQuery) {
      const normalized = String(nextQuery || "").trim();
      if (normalized === treeQuery) return;
      treeQuery = normalized;
      treeOffset = 0;
      treePageToken = undefined;
      offsetHistory = [];
      etag = undefined;
      refresh();
    },
    onPrevPage() {
      if (offsetHistory.length === 0 && treeOffset === 0) return;
      treeOffset = offsetHistory.length > 0 ? offsetHistory.pop() : 0;
      if (treeOffset === 0 && offsetHistory.length === 0) treePageToken = undefined;
      etag = undefined;
      refresh();
    },
    onNextPage() {
      if (lastNextOffset <= treeOffset) return;
      offsetHistory.push(treeOffset);
      treeOffset = lastNextOffset;
      etag = undefined;
      refresh();
    },
    onViewChange(next) {
      if (setArchivedView(next)) refresh();
    },
    onAction: requestSessionAction,
  });
  const controls = panelControls(invoke, selectThread, refresh, { onUnbind: unbindSession, onHistory: openSessionHistory });
  const updateButton = $("update-button");
  const openUpdateButton = $("open-update");
  const updateStatus = $("update-status");
  const dialog = $("update-dialog");
  const checkButton = $("check-update");
  const ignoreButton = $("ignore-update");
  let latestUpdate = null, lastCheckIgnored = false, hasCheckedUpdates = false;
  let ignoredVersion, dialogVersion, savingIgnoreVersion = null;
  let dialogReturnTarget = null, dialogReturnVisitToken = 0;
  let manualCheckInFlight = false, updateCheckSeq = 0, ignoredSeq = 0, prefsVisitToken = 0, dialogOpenToken = 0;
  let authoritativePrefsEpoch = 0;
  let prefsWaiters = [];

  function setArchivedView(next) {
    if (archivedView === next) return false;
    archivedView = next;
    treeOffset = lastNextOffset = 0;
    treePageToken = etag = undefined;
    offsetHistory = [];
    return true;
  }

  async function openSessionHistory() {
    selectedThreadId = null;
    browsingSessions = true;
    setArchivedView(true);
    etag = undefined;
    show("thread");
    await refresh();
    if (page === "thread" && browsingSessions) render.openSessions?.();
  }

  function restoreFocusFromToast() {
    const drawer = $("session-drawer");
    const drawerOpen = drawer?.classList?.contains?.("is-open") || $("panel-shell")?.classList?.contains?.("is-pinned");
    const candidates = drawerOpen && !$("thread")?.hidden
      ? [$("drawer-close-btn"), $("tree-active-view"), $("drawer-toggle-btn"), $("back"), $("panel-notice")]
      : page === "thread"
        ? [$("drawer-toggle-btn"), $("session-trigger"), $("back"), $("panel-notice")]
        : [$("current-card"), $("session-history"), $("session-model"), $("back"), $("usage-nav"), $("prefs-nav"), $("panel-notice")];
    const target = candidates.find(el => el && !el.hidden && !el.disabled && typeof el.focus === "function" && !el.closest?.("[hidden], .hidden, [inert]"));
    target?.focus({ preventScroll: true });
  }

  function toast(message, persistent = false, tone = "", { preserveActiveSync = false } = {}) {
    const host = $("panel-toast");
    if (!host) return;
    clearTimeout(toastTimer);
    const token = ++toastSeq;
    const textEl = $("panel-toast-text");
    const closeBtn = $("panel-toast-close");
    const hideClose = !message || tone === "syncing";
    const toastHadFocus = Boolean(hideClose && closeBtn && document.activeElement === closeBtn);
    if (textEl) textEl.textContent = message;
    else host.textContent = message;
    host.classList?.toggle?.("is-empty", !message);
    if (host.dataset) host.dataset.tone = message ? tone : "";
    if (closeBtn) closeBtn.hidden = hideClose;
    if (toastHadFocus) restoreFocusFromToast();
    if (!message || tone === "syncing") return;
    const duration = typeof persistent === "number" ? persistent : persistent ? 6500 : 4000;
    toastTimer = setTimeout(() => {
      if (toastSeq !== token) return;
      if (preserveActiveSync && activeSyncToasts.size > 0) {
        const latestSync = [...activeSyncToasts.values()].at(-1);
        toast(latestSync, true, "syncing");
      } else {
        toast("");
      }
    }, duration);
  }
  $("panel-toast-close")?.addEventListener?.("click", () => {
    if (activeSyncToasts.size > 0) {
      toast([...activeSyncToasts.values()].at(-1), true, "syncing");
    } else {
      toast("");
    }
  });

  function setRenameAlert(message, tone = "error") {
    const alert = $("rename-alert");
    if (!alert) return;
    if (alert.dataset) alert.dataset.tone = message ? tone : "";
    alert.textContent = message;
  }

  function validateSessionName(raw) {
    if (typeof globalThis.codexSessionName?.validateAndNormalizeSessionName === "function") {
      return globalThis.codexSessionName.validateAndNormalizeSessionName(raw);
    }
    if (typeof raw !== "string" || /[\x00-\x1F\x7F]/.test(raw) || raw.length > 120 || !raw.trim()) {
      throw Object.assign(new Error("Invalid session name"), { statusCode: 400, code: "INVALID_SESSION_NAME" });
    }
    return raw.trim();
  }

  const syncMessage = (action, onlineMessage) =>
    bridgeOffline ? `正在连接本地 Bridge，准备${action}…` : onlineMessage;

  function actionMessage(action, result, label) {
    const verb = actionLabels[action];
    const observed = result.observedState ?? {};
    if (result.outcome === "unknown" || result.stillBlocking) return `${verb}结果待核对。${result.opId ? ` 操作编号 ${result.opId}` : ""}`;
    if (result.outcome === "not_dispatched") return `${verb}请求未执行。${result.message || result.error || ""}`;
    if (result.outcome === "failed" || !result.outcome) return `${verb}失败。${result.message || result.error || "请稍后重试。"}`;
    if (result.outcome === "settled_unproven") {
      const detail = typeof observed.name === "string" ? `当前名称为「${observed.name}」。` : "";
      return `原${verb}结果无法证明。${detail}`;
    }
    if (action === "rename" && typeof observed.name === "string") {
      const prefix = result.outcome === "partial" ? "改名只确认了部分结果。" : result.outcome === "local_only" ? "已更新本地名称。" : "";
      return `${prefix}当前名称为「${observed.name}」。`;
    }
    const confirmed = action !== "rename" && observed.archived === (action === "archive");
    const descendants = observed.unverifiedDescendants?.length || 0;
    if (result.outcome === "partial") {
      let detail = confirmed ? `「${label}」已${verb}。` : `${verb}仅确认了部分结果。`;
      if (action === "archive" && observed.archived === false) {
        detail = observed.runtimeUnloaded ? `「${label}」已卸载运行态，持久状态仍未归档。` : `「${label}」的持久状态仍未归档。`;
      }
      return detail + (descendants ? `还有 ${descendants} 个子代理待核对。` : "");
    }
    if (confirmed) return `「${label}」已${verb}${result.outcome === "local_only" ? "（仅本地）" : ""}。`;
    return `${verb}已处理，结果暂待确认。`;
  }

  const sessionLabel = root => root.name || `会话 ${root.threadId.slice(0, 8)}`;
  const confirmedAction = result => ["synced", "local_only"].includes(result.outcome);

  async function changeSession(action, threadId, history, extras) {
    const opId = extras?.opId || crypto.randomUUID();
    try {
      const result = await invoke(`${action}_session`, { threadId, ...(history ? { history: true } : {}), ...extras, opId });
      return result?.outcome && result.opId === opId ? result : { outcome: "unknown", opId };
    }
    catch (error) {
      const matchedReply = Boolean(error.outcome && error.opId === opId);
      let outcome = error.status && !error.outcome ? "failed" : "unknown";
      if (matchedReply) outcome = error.outcome;
      return { ...error, message: error.message, opId, outcome, matchedReply };
    }
  }

  function requestSessionAction(target) {
    const { root, history, anchor } = target;
    if (pendingSessionActions.has(root.threadId)) return;
    if (anchor.action === "rename") {
      if (!renameDialog || renameDialog.open) return;
      renameState = target;
      $("rename-target").textContent = sessionLabel(root);
      renameInput.value = root.sessionActions?.name ?? "";
      setRenameAlert("");
      syncRenameControls();
      renameDialog.showModal();
      renameInput.select();
      return;
    }
    void manageArchive(root, history, anchor.action);
  }

  async function manageArchive(root, history, action) {
    const parent = scope;
    const submittedBinding = lastBinding?.threadId === root.threadId ? lastBinding.key : null;
    pendingSessionActions.add(root.threadId);
    const syncKey = Symbol(`archive:${root.threadId}`);
    const syncText = syncMessage(actionLabels[action], `正在将${actionLabels[action]}同步到 Codex…`);
    activeSyncToasts.set(syncKey, syncText);
    toast(syncText, true, "syncing");
    try {
      const result = await changeSession(action, root.threadId, history);
      if (scope !== parent || parent.signal.aborted) return;
      const archived = action === "archive";
      const observedChange = result.observedState?.archived === archived && (confirmedAction(result) || result.outcome === "partial");
      if (observedChange && !archived) {
        const followingTarget = selectedThreadId === root.threadId && lastBinding?.threadId === root.threadId;
        if (page === "thread" && !followingTarget) setArchivedView(false);
      }
      etag = undefined;
      await refresh();
      if (scope === parent) {
        activeSyncToasts.delete(syncKey);
        const rebound = archived && observedChange && submittedBinding &&
          lastBinding?.threadId === root.threadId && lastBinding.key !== submittedBinding;
        const duration = result.outcome === "unknown" || result.stillBlocking ? 10000 : !confirmedAction(result) ? 6500 : 4000;
        const tone = confirmedAction(result) ? "" : "error";
        toast(rebound ? `归档结果已返回，「${sessionLabel(root)}」现已重新绑定。` : actionMessage(action, result, sessionLabel(root)), duration, tone, { preserveActiveSync: true });
      }
    } finally {
      if (scope === parent) {
        activeSyncToasts.delete(syncKey);
        pendingSessionActions.delete(root.threadId);
      }
    }
  }

  async function unbindSession(threadId, bindingGen) {
    if (pendingSessionActions.has(threadId)) return;
    const parent = scope;
    pendingSessionActions.add(threadId);
    const syncKey = Symbol(`unbind:${threadId}`);
    const syncText = syncMessage("解除绑定", "正在解除绑定…");
    activeSyncToasts.set(syncKey, syncText);
    toast(syncText, true, "syncing");
    try {
      let message, changed;
      try {
        changed = (await invoke("unbind_session", { threadId, bindingGen })).changed;
        message = changed ? "已解除当前对话的会话绑定。" : "绑定已变更，已刷新当前对话。";
      } catch (error) { message = `解除绑定未确认。${error.message}`; }
      if (scope !== parent) return;
      etag = undefined;
      await refresh();
      if (scope === parent) {
        activeSyncToasts.delete(syncKey);
        toast(message, changed ? 4000 : 6500, changed ? "" : "error", { preserveActiveSync: true });
      }
    } finally {
      if (scope === parent) {
        activeSyncToasts.delete(syncKey);
        pendingSessionActions.delete(threadId);
      }
    }
  }

  function syncRenameControls() {
    const busy = Boolean(renameState?.busy);
    const reconcile = Boolean(renameState?.opId);
    renameInput.disabled = $("rename-submit").disabled = busy || reconcile;
    $("rename-cancel").disabled = busy;
    $("rename-reconcile").hidden = !reconcile;
    $("rename-reconcile").disabled = busy;
  }

  async function finishRename(target, result, reconciling = false) {
    if (renameState !== target || !renameDialog.open) return;
    const confirmed = confirmedAction(result);
    const reconcileFailed = reconciling && (result.outcome === "not_dispatched" || (result.status && !result.matchedReply));
    const message = reconcileFailed ? `核对未完成。操作编号 ${target.opId}。${result.message || ""}` :
      actionMessage("rename", result, sessionLabel(target.root));
    if (!confirmed) {
      if (!reconcileFailed) target.opId = result.outcome === "unknown" || result.stillBlocking ? result.opId : null;
      setRenameAlert(message, "error");
      target.busy = false;
      syncRenameControls();
      if (target.opId) $("rename-reconcile").focus();
      else renameInput.focus();
    }
    etag = undefined;
    await refresh();
    if (confirmed && renameState === target && renameDialog.open) {
      renameDialog.close();
      toast(message, 4000, "", { preserveActiveSync: true });
    }
  }

  if (typeof renameDialog?.showModal === "function" && typeof renameInput?.addEventListener === "function") {
    renameInput.addEventListener("keydown", event => {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();
      $("rename-form").requestSubmit();
    });
    $("rename-form").addEventListener("submit", async event => {
      event.preventDefault();
      const target = renameState;
      if (!target || target.busy || target.opId) return;
      const raw = renameInput.value;
      target.busy = true;
      syncRenameControls();
      let name;
      try {
        name = validateSessionName(raw);
      } catch {
        if (renameState !== target) return;
        setRenameAlert("请输入非空名称，最多 120 个字符，且不能包含控制字符。", "error");
        target.busy = false;
        syncRenameControls();
        renameInput.focus();
        return;
      }
      if (renameState !== target) return;
      setRenameAlert(syncMessage("保存名称", "正在将重命名同步到 Codex…"), "info");
      await finishRename(target, await changeSession("rename", target.root.threadId, target.history, { name }));
    });
    $("rename-reconcile").addEventListener("click", async () => {
      const target = renameState;
      if (!target?.opId || target.busy) return;
      target.busy = true;
      syncRenameControls();
      setRenameAlert(syncMessage("核对改名结果", "正在核对改名结果…"), "info");
      await finishRename(target, await changeSession("reconcile", target.root.threadId, target.history, { opId: target.opId }), true);
    });
    $("rename-cancel").addEventListener("click", () => renameDialog.close());
    renameDialog.addEventListener("cancel", event => { if (renameState?.busy) event.preventDefault(); });
    renameDialog.addEventListener("close", () => {
      if (renameDialog.open) return;
      const anchor = renameState?.anchor;
      renameState = null;
      if (anchor) requestAnimationFrame(() => render.restoreSessionActionFocus?.(anchor));
    });
  }

  function resolvePrefsWaiters(ok) {
    const remaining = [];
    for (const w of prefsWaiters) {
      if (!ok || w.parent !== scope || w.parent.signal.aborted) {
        w.resolve(false);
      } else if (authoritativePrefsEpoch > w.targetEpoch) {
        w.resolve(true);
      } else {
        remaining.push(w);
      }
    }
    prefsWaiters = remaining;
  }

  function waitForAuthoritativePrefs(parent, targetEpoch) {
    if (authoritativePrefsEpoch > targetEpoch) return Promise.resolve(true);
    if (scope !== parent || parent.signal.aborted) return Promise.resolve(false);
    return new Promise(resolve => {
      const done = ok => {
        prefsWaiters = prefsWaiters.filter(w => w !== entry);
        resolve(ok);
      };
      const entry = { parent, targetEpoch, resolve: done };
      prefsWaiters.push(entry);
      parent.signal.addEventListener("abort", () => done(false), { once: true });
    });
  }

  function isUpdateIgnored(version = latestUpdate?.version) {
    return Boolean(version && version === ignoredVersion);
  }

  function syncUpdateUi() {
    const hasUpdate = Boolean(latestUpdate);
    const ignored = hasUpdate ? isUpdateIgnored(latestUpdate.version) : lastCheckIgnored;
    const available = hasUpdate && !ignored;
    updateButton.hidden = !available;
    if (openUpdateButton) openUpdateButton.hidden = !hasUpdate;
    if (hasCheckedUpdates) {
      updateStatus.textContent = available ? "发现 v" + latestUpdate.version :
        ignored ? (hasUpdate ? "已忽略 v" + latestUpdate.version : "已忽略当前可用版本") : "当前已是最新版本";
    }
    if (dialog.open) syncIgnoreButton();
  }

  function syncIgnoreButton() {
    const alreadyIgnored = isUpdateIgnored(dialogVersion);
    const savingThis = Boolean(dialogVersion && dialogVersion === savingIgnoreVersion);
    ignoreButton.disabled = alreadyIgnored || savingThis;
    ignoreButton.textContent = alreadyIgnored ? "已忽略本版本" : savingThis ? "正在保存…" : "忽略本版本";
  }

  function openUpdateDialog(release = latestUpdate, returnTarget = null, returnVisitToken = 0) {
    if (!release) return;
    if (!dialog.open || dialogVersion !== release.version) dialogOpenToken++;
    dialogVersion = release.version;
    if (returnTarget) {
      dialogReturnTarget = returnTarget;
      dialogReturnVisitToken = returnVisitToken;
    }
    $("current-version").textContent = $("version").textContent;
    $("latest-version").textContent = "v" + dialogVersion;
    $("release-notes").href = release.notesUrl;
    const download = $("download-zip");
    download.hidden = !release.zipUrl;
    if (release.zipUrl) download.href = release.zipUrl;
    syncIgnoreButton();
    $("ignore-status").textContent = "";
    if (!dialog.open) dialog.showModal();
  }

  function refreshPreferences(parent = scope) {
    const beforeEpoch = authoritativePrefsEpoch;
    const settled = waitForAuthoritativePrefs(parent, beforeEpoch);
    etag = undefined;
    refresh();
    return settled;
  }

  async function checkUpdates(force = false) {
    const parent = scope;
    if (force && manualCheckInFlight) return;
    if (!force && manualCheckInFlight) return;
    const seq = ++updateCheckSeq;
    const startVisitToken = prefsVisitToken;
    const startIgnoredSeq = ignoredSeq;
    if (force) {
      manualCheckInFlight = true;
      checkButton.disabled = true;
      updateStatus.textContent = "正在检查…";
    }
    try {
      const result = await invoke("check_updates", { force });
      if (scope !== parent || parent.signal.aborted || seq !== updateCheckSeq) return;
      const release = result.release !== undefined ? (result.release || null) : (result.next || null);
      const needsReconcile = ignoredSeq !== startIgnoredSeq
        || Boolean(release && Boolean(result.ignored) !== isUpdateIgnored(release.version));
      latestUpdate = release;
      lastCheckIgnored = Boolean(result.ignored);
      hasCheckedUpdates = true;
      if (needsReconcile) {
        // Keep last confirmed ignoredVersion until an authoritative read_panel snapshot lands.
        syncUpdateUi();
        const reconciled = await refreshPreferences(parent);
        if (!reconciled || scope !== parent || parent.signal.aborted || seq !== updateCheckSeq) return;
      }
      syncUpdateUi();
      if (force) {
        manualCheckInFlight = false;
        checkButton.disabled = false;
      }
      if (force && page === "prefs" && prefsVisitToken === startVisitToken && latestUpdate) {
        openUpdateDialog(latestUpdate, checkButton, startVisitToken);
      }
    } catch (error) {
      if (scope === parent && !parent.signal.aborted && seq === updateCheckSeq) {
        updateStatus.textContent = "检查更新失败。 " + error.message;
      }
    } finally {
      if (scope === parent && force) {
        manualCheckInFlight = false;
        checkButton.disabled = false;
      }
    }
  }

  updateButton.onclick = () => openUpdateDialog(latestUpdate, updateButton, 0);
  if (openUpdateButton) openUpdateButton.onclick = () => openUpdateDialog(latestUpdate, openUpdateButton, prefsVisitToken);

  ignoreButton.onclick = async () => {
    const parent = scope;
    const version = dialogVersion;
    const openToken = dialogOpenToken;
    const startIgnoredSeq = ignoredSeq;
    if (!version || isUpdateIgnored(version) || savingIgnoreVersion === version) return;
    savingIgnoreVersion = version;
    syncIgnoreButton();
    try {
      await invoke("save_settings", { patch: { ignoredUpdateVersion: version } });
      if (scope !== parent || parent.signal.aborted) return;
      if (ignoredSeq === startIgnoredSeq) {
        ignoredVersion = version;
        ignoredSeq++;
      }
      syncUpdateUi();
      if (dialog.open && dialogOpenToken === openToken && dialogVersion === version) {
        dialog.close();
      }
      refreshPreferences();
    } catch (error) {
      if (scope === parent && !parent.signal.aborted && dialog.open && dialogOpenToken === openToken && dialogVersion === version) {
        $("ignore-status").textContent = error.message;
      }
    } finally {
      if (scope === parent) {
        if (savingIgnoreVersion === version) savingIgnoreVersion = null;
        syncIgnoreButton();
      }
    }
  };
  dialog.onclick = event => { if (event.target === dialog) dialog.close(); };
  dialog.addEventListener?.("close", () => {
    if (dialog.open) return;
    const target = dialogReturnTarget;
    const visitToken = dialogReturnVisitToken;
    dialogReturnTarget = null;
    dialogReturnVisitToken = 0;
    if (!target || typeof target.focus !== "function") return;
    if (visitToken && (page !== "prefs" || prefsVisitToken !== visitToken)) return;
    if (target.disabled || target.hidden) return;
    if (typeof target.closest === "function" && target.closest("[hidden], .hidden")) return;
    target.focus({ preventScroll: true });
  });
  checkButton.onclick = () => checkUpdates(true);
  for (const id of ["release-notes", "download-zip"]) $(id).onclick = event => {
    const parent = scope;
    const opened = openLink(event.currentTarget.href);
    if (!opened) return;
    event.preventDefault();
    opened.catch(error => {
      if (scope === parent) $("ignore-status").textContent = error.message;
    });
  };

  function show(next) {
    if (next !== "usage") clearTimeout(usageTimer);
    if (next !== page) prefsVisitToken++;
    const enteringThread = next === "thread" && page !== next;
    page = next;
    const panel = $("panel");
    if (panel?.dataset) panel.dataset.page = next || "";
    if (next !== "thread") render.closeTransientDrawer?.();
    for (const id of pages) $(id).hidden = id !== next;
    $("back").hidden = next === undefined || next === "home";
    if (enteringThread) render.refreshLayout?.(true);
  }

  function selectThread(id) {
    selectedThreadId = id;
    browsingSessions = false;
    etag = undefined;
    show("thread");
    return refresh();
  }

  function cancelRequest() {
    clearTimeout(timer);
    request?.abort();
    request = undefined;
  }

  async function refresh() {
    cancelRequest();
    if (!scope || document.hidden) return;
    const pending = new AbortController();
    request = pending;
    let retryDelay;
    try {
      if (!ticket) {
        const connectArgs = launchTicket ? { ticket: launchTicket } : {};
        if (passiveReconnect) connectArgs.passive = true;
        const grant = await call("connect_panel", connectArgs, pending.signal);
        if (request !== pending) return;
        if (!grant.ticket) {
          controls.draft();
          notice.hidden = true;
          show("home");
          return;
        }
        ticket = grant.ticket;
        initialTarget = grant.threadId ?? null;
        if (opening && initialTarget) selectedThreadId = initialTarget;
        passiveReconnect = false;
      }
      const wantThread = page === "thread" || (opening && selectedThreadId !== null);
      const readArgs = { ticket, threadId: wantThread ? selectedThreadId : null, etag };
      if (archivedView) readArgs.archived = true;
      if (treeQuery) readArgs.query = treeQuery;
      if (treeOffset > 0) readArgs.offset = treeOffset;
      if (treeOffset > 0 && treePageToken) readArgs.pageToken = treePageToken;
      const state = await call("read_panel", readArgs, pending.signal);
      if (request !== pending) return;
      if (state.pageToken) treePageToken = state.pageToken;
      const nowDaemonOnline = state.unchanged ? wasDaemonOnline : Boolean(state.daemonOnline);
      if (state.daemonInstanceId && controls.needsOnlineRefresh?.(state.daemonInstanceId)) {
        controls.loadModels(true, state.daemonInstanceId);
      } else if (!opening && (nowDaemonOnline
        ? !state.daemonInstanceId && (!wasDaemonOnline || controls.needsOnlineRefresh?.())
        : wasDaemonOnline || controls.needsOfflineRefresh?.())) {
        controls.loadModels(true, state.daemonInstanceId);
      }
      wasDaemonOnline = nowDaemonOnline;
      if (!state.unchanged) {
        etag = state.etag;
        if (state.pageReset || (!state.hasPrevRoots && treeOffset > 0)) {
          treeOffset = 0;
          offsetHistory = [];
        }
        lastNextOffset = state.nextOffset ?? 0;
        notice.hidden = true;
        nav.hidden = false;
        bridgeOffline = state.sessionManagement?.bridgeOffline === true;
        controls.update(state.home, state.sessionManagement);
        const nextIgnored = state.home.defaults?.ignoredUpdateVersion ?? "";
        const prevIgnored = ignoredVersion;
        const ignoredChanged = prevIgnored !== undefined && nextIgnored !== prevIgnored;
        if (nextIgnored !== prevIgnored) {
          ignoredVersion = nextIgnored;
          ignoredSeq++;
        }
        authoritativePrefsEpoch++;
        resolvePrefsWaiters(true);
        if (ignoredChanged) {
          if (!latestUpdate && lastCheckIgnored && !nextIgnored) lastCheckIgnored = false;
          syncUpdateUi();
          if (dialog.open) {
            if (dialogVersion && dialogVersion === ignoredVersion && prevIgnored !== dialogVersion) {
              dialog.close();
            } else {
              syncIgnoreButton();
            }
          }
        }
        const bound = state.home.currentThreadId ?? state.home.current?.threadId ?? null;
        const binding = { threadId: bound, key: `${bound ?? ""}:${state.home.bindingGen ?? 0}` };
        const bindingChanged = lastBinding && binding.key !== lastBinding.key;
        const followingBinding = page === "thread" && !browsingSessions && selectedThreadId === lastBinding?.threadId;
        lastBinding = binding;
        if (opening) {
          const resolvedId = state.activeThreadId ?? null;
          selectedThreadId = resolvedId;
          initialTarget = null;
          show(resolvedId ? "thread" : "home");
          opening = false;
          controls.loadModels();
          checkUpdates();
        } else if (bindingChanged && bound && bound !== selectedThreadId && ((page === "home" && !selectedThreadId) || followingBinding)) {
          selectThread(bound);
          return;
        } else if (page === "thread" && ((!state.activeThreadId && !browsingSessions) || (followingBinding && bindingChanged && !bound))) {
          selectedThreadId = null;
          etag = undefined;
          show("home");
          render(state, false, { closeDrawerOnHome: true });
          return;
        }
        render(state);
      }
      if (page === "thread") render.refreshLayout?.();
    } catch (err) {
      if (request !== pending) return;
      if (err.code === "PANEL_RETRYABLE" || renameDialog?.open || pendingSessionActions.size) {
        retryDelay = 1000;
        return;
      }
      passiveReconnect = true;
      launchTicket = undefined;
      clear({ preserveToast: true });
      notice.textContent = err.message;
      // clear() resets `request`, so schedule the single reconnect timer explicitly here
      timer = setTimeout(refresh, 5000);
    } finally {
      if (request === pending) timer = setTimeout(refresh, retryDelay ?? (ticket ? 1400 : 3000));
    }
  }

  function clear({ preserveToast = false } = {}) {
    cancelRequest();
    scope?.abort();
    resolvePrefsWaiters(false);
    scope = new AbortController();
    usageRequest = undefined;
    clearTimeout(usageTimer);
    $("usage-data").hidden = true;
    for (const id of ["usage-status", "usage-periods", "usage-coverage", "heatmap", "day-detail"]) $(id).textContent = "";
    latestUpdate = null;
    lastCheckIgnored = false;
    hasCheckedUpdates = false;
    ignoredVersion = dialogVersion = undefined;
    savingIgnoreVersion = null;
    dialogReturnTarget = null;
    dialogReturnVisitToken = 0;
    manualCheckInFlight = false;
    updateCheckSeq++;
    ignoredSeq++;
    prefsVisitToken++;
    dialogOpenToken++;
    syncUpdateUi();
    updateStatus.textContent = "";
    checkButton.disabled = ignoreButton.disabled = false;
    ignoreButton.textContent = "忽略本版本";
    if (dialog.open) dialog.close();
    renameState = null;
    if (renameDialog?.open) renameDialog.close();
    pendingSessionActions.clear();
    activeSyncToasts.clear();
    if (!preserveToast) toast("");
    ticket = undefined;
    selectedThreadId = initialTarget = null;
    etag = lastBinding = undefined;
    wasDaemonOnline = false;
    bridgeOffline = false;
    treeQuery = "";
    treeOffset = 0;
    treePageToken = undefined;
    offsetHistory = [];
    lastNextOffset = 0;
    archivedView = browsingSessions = false;
    opening = true;
    notice.hidden = false;
    notice.textContent = "正在连接当前对话…";
    if ($("session-drawer")?.contains?.(document.activeElement)) {
      notice.focus?.({ preventScroll: true });
    }
    render(empty, true);
    controls.reset();
    show();
    nav.hidden = true;
  }

  function reset(nextTicket) {
    passiveReconnect = false;
    clear();
    launchTicket = nextTicket;
    refresh();
  }

  function showError(message) {
    passiveReconnect = true;
    launchTicket = undefined;
    clear();
    notice.textContent = message;
  }

  $("back").onclick = () => {
    selectedThreadId = null;
    browsingSessions = false;
    etag = undefined;
    show("home");
    refresh();
  };
  $("prefs-nav").onclick = () => {
    show("prefs");
    controls.loadModels();
  };
  async function loadUsage(parent, reqToken) {
    clearTimeout(usageTimer);
    const status = $("usage-status");
    try {
      const data = await invoke("read_usage");
      if (scope !== parent || parent.signal.aborted || page !== "usage" || usageRequest !== reqToken) return;
      renderUsage(data);
      $("usage-data").hidden = false;
      status.textContent = "";
    } catch (err) {
      if (scope !== parent || parent.signal.aborted || page !== "usage" || usageRequest !== reqToken) return;
      if (err.code === "PANEL_RETRYABLE") {
        usageTimer = setTimeout(() => loadUsage(parent, reqToken), 1000);
        return;
      }
      status.textContent = err.message;
    }
  }
  $("usage-nav").onclick = () => {
    show("usage");
    const parent = scope;
    const reqToken = usageRequest = Symbol();
    $("usage-data").hidden = true;
    $("usage-status").textContent = "正在读取用量…";
    loadUsage(parent, reqToken);
  };
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && page === "thread") render.refreshLayout?.(true);
    return refresh();
  });
  window.addEventListener("pagehide", () => {
    cancelRequest();
    clearTimeout(usageTimer);
    scope?.abort();
  });
  return { reset, showError };
}
