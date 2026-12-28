function panelControls(invoke, selectThread, refresh, sessionActions = {}) {
  const $ = id => document.getElementById(id);
  const sessionBox = $("session-config");
  const globalBox = $("global-config");
  const sessionModel = $("session-model");
  const sessionEffort = $("session-effort");
  const modelSelect = $("model-select");
  const effortSelect = $("effort-select");
  const sessionTier = $("session-service-tier");
  const globalTier = $("service-tier-select");
  const bindings = new Map([
    [sessionModel, { scope: "session", field: "model" }], [modelSelect, { scope: "global", field: "model" }],
    [sessionEffort, { scope: "session", field: "effort" }], [effortSelect, { scope: "global", field: "effort" }],
    [sessionTier, { scope: "session", field: "serviceTier" }], [globalTier, { scope: "global", field: "serviceTier" }],
  ]);
  const sessionSelects = [sessionModel, sessionEffort, sessionTier];
  const globalSelects = [modelSelect, effortSelect, globalTier];
  const modelControls = [...bindings.keys()];
  const speed = globalThis.codexServiceTier;
  const desktop = $("open-desktop");
  const card = $("current-card");
  const unbind = $("unbind-session");
  const history = $("session-history");
  const recent = $("recent");
  const unbound = $("unbound");
  const unboundText = unbound.textContent;
  const sessionHintEl = $("session-hint");
  const defaultSessionHint = sessionHintEl.textContent;
  const workspace = thread => thread.projectName || "";
  let home, draftState = null, catalog, loading, saving = false, generation = 0, recentKey, pendingForce = false;
  let beamTimer, pendingTargetInstanceId, inFlightTargetInstanceId, targetInstanceId;
  let settingsContext = 0;
  const retryAt = new Map();

  function beam(box) {
    clearTimeout(beamTimer);
    sessionBox.classList.remove("beam");
    globalBox.classList.remove("beam");
    void box.offsetWidth;
    box.classList.add("beam");
    beamTimer = setTimeout(() => box.classList.remove("beam"), 550);
  }

  function options(select, choices, value, follow, unknownLabel = value) {
    const key = JSON.stringify([choices, value, follow, unknownLabel]);
    if (select.dataset.options === key && select.value === value) return;
    select.dataset.options = key;
    const option = (label, id, description) => Object.assign(new Option(label, id), { title: description || label });
    select.replaceChildren(option(follow, ""), ...choices.map(([id, label, description]) => option(label, id, description)));
    if (value && !choices.some(([id]) => id === value)) select.add(option(unknownLabel, value));
    select.value = value;
  }

  function definition(model) {
    return catalog.models.find(item => model ? item.id === model : item.isDefault);
  }

  function efforts(model) {
    return definition(model)?.supportedReasoningEfforts || [];
  }

  function awaitingLiveCatalog() {
    return Boolean(targetInstanceId && !catalog?.legacyBridge && (catalog?.fromCache || catalog?.daemonInstanceId !== targetInstanceId));
  }

  function computeTierUnavailable() {
    if (awaitingLiveCatalog()) {
      return Date.now() < (retryAt.get(targetInstanceId) || 0)
        ? "当前 Bridge 目录加载失败，稍后自动重试" : "正在加载当前 Bridge 的速度档位…";
    }
    if (catalog?.legacyBridge && catalog.bridgeSupportsServiceTier === false) {
      return "请重启 Bridge 升级后选择速度档位";
    }
    if (catalog?.fromCache && !catalog.serviceTiersKnown) {
      return "连接 Bridge 后加载速度档位";
    }
    if (!catalog?.fromCache && catalog?.bridgeSupportsServiceTier === false) {
      return "请重启 Bridge 升级后选择速度档位";
    }
    return "";
  }

  function tierOptions(select, model, raw, follow, unavailable) {
    const value = speed.canonical(raw, model);
    select.title = unavailable || "";
    select.disabled = Boolean(unavailable);
    const choices = [["default", "标准"], ...(model?.serviceTiers || []).map(t => [t.id, t.name, t.description])];
    const unknown = `未知档位（${value}）`;
    if (unavailable) {
      const selected = choices.find(([id]) => id === value)?.[1] || unknown;
      options(select, [], value, unavailable, selected + " · " + unavailable);
    } else {
      options(select, choices, value, follow, unknown);
    }
  }

  function draw() {
    const hasModels = Array.isArray(catalog?.models) && catalog.models.length > 0;
    const defaults = home?.defaults ?? draftState?.defaults ?? null;
    const isDraft = Boolean(!home && draftState);
    const draftMinimal = Boolean(isDraft && draftState.minimalFallback);
    const globalEnabled = Boolean((home || (draftState && defaults)) && hasModels && !saving);
    const sessionEnabled = Boolean(hasModels && !saving && (home || (draftState && draftState.supported)));
    for (const select of globalSelects) {
      select.disabled = !globalEnabled;
      select.title = "";
    }
    for (const select of sessionSelects) {
      select.disabled = !sessionEnabled;
      select.title = "";
    }
    desktop.disabled = !(home || (draftState && defaults)) || saving;
    if (defaults) desktop.checked = Boolean(defaults.openDesktop);
    if (!home && !draftState) return;

    const models = hasModels ? catalog.models.map(item => [item.id, item.displayName || item.id]) : [];
    const follow = value => value ? "跟随默认（" + value + "）" : "跟随默认";
    const levels = value => efforts(value).map(level => [level, level]);
    const codexTier = def => catalog.configuredServiceTier || def?.defaultServiceTier || "default";

    if (isDraft) {
      $("binding-badge").textContent = "草稿";
      unbound.hidden = false;
      unbound.textContent = "发送第一条消息后，面板会自动连接到这个对话。";
      if (draftMinimal) {
        $("sync-badge").textContent = "待开始";
        sessionHintEl.hidden = true;
        for (const select of modelControls) {
          select.disabled = true;
          options(select, [], "", "对话开始后可选");
        }
        return;
      }
      const sel = draftState.selection || {};
      const pending = Boolean(sel.model || sel.effort || sel.serviceTier);
      if (!draftState.supported) {
        $("sync-badge").textContent = "待开始";
        sessionHintEl.hidden = false;
        sessionHintEl.textContent = "无工作区对话请发送首条消息后再选，全局默认可在右上角设置。";
        for (const select of sessionSelects) {
          select.disabled = true;
          options(select, [], "", "无工作区，对话开始后可选");
        }
      } else {
        $("sync-badge").textContent = pending ? "待自动应用" : "跟随默认";
        sessionHintEl.hidden = false;
        sessionHintEl.textContent = "仅对当前工作区接下来新建的对话生效（5 分钟内），全局默认可在右上角设置。";
        if (!hasModels && !saving) {
          const message = loading || catalog?.loading ? "正在加载模型列表…" : "首次启动 Codex 后加载模型列表";
          for (const select of sessionSelects) options(select, [], "", message);
        }
      }
      if (!hasModels) {
        if (defaults && !saving) {
          const message = loading || catalog?.loading ? "正在加载模型列表…" : "首次启动 Codex 后加载模型列表";
          for (const select of globalSelects) options(select, [], "", message);
        }
        return;
      }
      const fallbackModel = defaults?.model || catalog.configuredModel;
      const fallbackEffort = defaults?.effort || catalog.configuredEffort;
      const unavailable = computeTierUnavailable();
      if (awaitingLiveCatalog()) {
        const tip = "显示上次加载的目录，保存时由当前 Bridge 校验";
        const tipTargets = draftState.supported ? [sessionModel, sessionEffort, modelSelect, effortSelect] : [modelSelect, effortSelect];
        for (const select of tipTargets) select.title = tip;
      }
      if (defaults && !saving) {
        const globalDef = definition(fallbackModel);
        options(modelSelect, models, defaults.model || "", "跟随 Codex");
        options(effortSelect, levels(fallbackModel), defaults.effort || "", "跟随 Codex");
        tierOptions(globalTier, globalDef, defaults.serviceTier || "", "跟随 Codex（" + speed.label(codexTier(globalDef), globalDef) + "）", unavailable);
      }
      if (draftState.supported && !saving) {
        const model = sel.model || "";
        const effort = sel.effort || "";
        const sessionDef = definition(model || fallbackModel);
        const globalTierId = speed.canonical(defaults?.serviceTier, sessionDef);
        let followTier = follow(speed.label(globalTierId || codexTier(sessionDef), sessionDef));
        if (model && globalTierId && globalTierId !== "default" &&
            !sessionDef?.serviceTiers?.some(tier => tier.id === globalTierId)) {
          followTier = "跟随 Codex（所选模型未声明全局档位）";
        }
        options(sessionModel, models, model, follow(fallbackModel));
        options(sessionEffort, levels(model || fallbackModel), effort, follow(fallbackEffort));
        tierOptions(sessionTier, sessionDef, sel.serviceTier || "", followTier, unavailable);
      }
      return;
    }

    const { current, currentThreadId, currentModel, currentEffort, selection } = home;
    const hasAuthoritativeBound = currentModel !== undefined;
    const boundModel = hasAuthoritativeBound ? (currentModel || "") : (current?.model || "");
    const boundEffort = hasAuthoritativeBound ? (currentEffort || "") : (current?.effort || "");
    const pending = Boolean(selection.model || selection.effort || selection.serviceTier);
    $("sync-badge").textContent = pending ? "已切换同步" : currentThreadId ? "同步自 Codex" : "跟随默认";
    if (!hasModels) {
      const message = loading || catalog?.loading ? "正在加载模型列表…" : "模型列表暂不可用，将自动重试";
      for (const select of modelControls) options(select, [], "", message);
      return;
    }
    if (saving) return;
    const fallbackModel = defaults.model || catalog.configuredModel;
    const fallbackEffort = defaults.effort || catalog.configuredEffort;
    const model = selection.model || boundModel || "";
    const effort = selection.effort || ((!selection.model || selection.model === boundModel) && boundEffort) || "";
    const missingBoundModel = Boolean(currentThreadId && !boundModel && !selection.model);
    const unavailable = computeTierUnavailable();
    if (awaitingLiveCatalog()) {
      for (const select of [sessionModel, sessionEffort, modelSelect, effortSelect]) {
        select.title = "显示上次加载的目录，保存时由当前 Bridge 校验";
      }
    }
    const sessionDef = definition(model || fallbackModel);
    const currentTier = Object.hasOwn(home, "currentServiceTier") ? home.currentServiceTier : current?.serviceTier;
    const globalTierId = speed.canonical(defaults.serviceTier, sessionDef);
    let followTier = follow(speed.label(globalTierId || codexTier(sessionDef), sessionDef));
    if (currentThreadId) {
      const confirmedName = currentTier && currentTier !== "default" && current?.serviceTier === currentTier && current.serviceTierName;
      const currentName = confirmedName || speed.label(currentTier, definition(boundModel));
      followTier = selection.model && selection.model !== boundModel && speed.unsupported(currentTier, sessionDef)
        ? "跟随切换（将自动降为标准）"
        : "跟随当前（" + currentName + "）";
    } else if (selection.model && globalTierId && globalTierId !== "default" &&
        !sessionDef?.serviceTiers?.some(tier => tier.id === globalTierId)) {
      followTier = "跟随 Codex（所选模型未声明全局档位）";
    }
    options(sessionModel, models, model, follow(boundModel || fallbackModel));
    options(sessionEffort, levels(model || fallbackModel), effort, follow(boundEffort || fallbackEffort));
    sessionEffort.disabled = missingBoundModel;
    tierOptions(sessionTier, sessionDef, selection.serviceTier, followTier,
      unavailable || (missingBoundModel ? "等待读取当前线程模型" : ""));
    const globalDef = definition(fallbackModel);
    options(modelSelect, models, defaults.model, "跟随 Codex");
    options(effortSelect, levels(fallbackModel), defaults.effort, "跟随 Codex");
    tierOptions(globalTier, globalDef, defaults.serviceTier, "跟随 Codex（" + speed.label(codexTier(globalDef), globalDef) + "）", unavailable);
  }

  async function loadModels(force = false, target) {
    if (target !== undefined && target !== targetInstanceId) {
      targetInstanceId = target;
      settingsContext++;
      draw();
    }
    const wanted = targetInstanceId;
    if (loading) {
      if (force) {
        pendingForce = true;
        pendingTargetInstanceId = wanted;
      }
      return;
    }
    if (catalog && !(force && ((catalog.fromCache && !(catalog.legacyBridge && wanted === catalog.daemonInstanceId)) || catalog.offline || wanted !== catalog.daemonInstanceId))) return;
    if (Date.now() < (retryAt.get(wanted) || 0)) return;
    const since = generation;
    loading = true;
    inFlightTargetInstanceId = wanted;
    draw();
    try {
      const next = await invoke("model_catalog", {});
      if (since !== generation || wanted !== targetInstanceId) return;
      if (wanted && (next.daemonInstanceId !== wanted || (next.fromCache && !next.legacyBridge))) {
        if (!next.loading) retryAt.set(wanted, Date.now() + 30000);
        return;
      }
      catalog = next;
      retryAt.delete(wanted);
    } catch (err) {
      if (since === generation && wanted === targetInstanceId && err.code !== "PANEL_RETRYABLE") {
        retryAt.set(wanted, Date.now() + 30000);
      }
    } finally {
      if (since === generation) {
        loading = false;
        inFlightTargetInstanceId = undefined;
        draw();
        if (pendingForce) {
          const queued = pendingTargetInstanceId;
          pendingForce = false;
          pendingTargetInstanceId = undefined;
          loadModels(true, queued);
        }
      }
    }
  }
  function needsOnlineRefresh(target) {
    if (target !== undefined && target !== targetInstanceId) return true;
    if (loading && target !== undefined) return target !== (pendingForce ? pendingTargetInstanceId : inFlightTargetInstanceId);
    if (Date.now() < (retryAt.get(target) || 0)) return false;
    if (catalog?.legacyBridge && target === catalog.daemonInstanceId) return false;
    return !catalog || Boolean(catalog.fromCache || catalog.offline || (target && target !== catalog.daemonInstanceId));
  }
  function needsOfflineRefresh() {
    return !catalog || Boolean(catalog.offline && !catalog.models?.length) ||
      (targetInstanceId === null && !catalog.fromCache);
  }

  function update(next, capabilities) {
    const { current, currentThreadId } = next;
    const boundId = Object.hasOwn(next, "currentThreadId") ? currentThreadId : current?.threadId ?? null;
    if (draftState) {
      draftState = null;
      settingsContext++;
      $("session-feedback").textContent = "";
    }
    if (boundId !== home?.currentThreadId || next.bindingGen !== home?.bindingGen) settingsContext++;
    if (current && home?.current?.threadId === current.threadId && (home.current.model !== current.model || home.current.serviceTier !== current.serviceTier)) beam(sessionBox);
    home = { ...next, currentThreadId: boundId };
    card.hidden = !current;
    if (unbind) unbind.hidden = !((capabilities?.owned || capabilities?.canUnbind) &&
      current?.sessionActions?.owned && Number.isInteger(home.bindingGen) && home.bindingGen > 0);
    if (history) history.hidden = !capabilities;
    unbound.hidden = Boolean(current);
    unbound.textContent = boundId && !current ? "当前会话记录暂不可用" : unboundText;
    sessionHintEl.hidden = false;
    sessionHintEl.textContent = defaultSessionHint;
    $("binding-badge").textContent = boundId ? "已绑定" : "待派单";
    $("current-dot").className = "dot dot-" + (current?.status || "idle");
    $("current-name").textContent = current?.name || "";
    $("current-meta").textContent = current ? [workspace(current), current.model, current.effort, speed.confirmed(current)].filter(Boolean).join(" · ") : "";

    const key = JSON.stringify(next.recent.map(({ threadId, status, name, cwd }) => [threadId, status, name, cwd]));
    if (key !== recentKey) {
      recentKey = key;
      recent.replaceChildren(...next.recent.map(item => {
        const button = document.createElement("button");
        const dot = document.createElement("i");
        const label = document.createElement("span");
        const title = document.createElement("span");
        const project = document.createElement("small");
        button.type = "button";
        dot.className = "dot dot-" + item.status;
        label.className = "session-label";
        title.textContent = item.name;
        project.textContent = workspace(item);
        label.append(title, project);
        button.append(dot, label);
        button.onclick = () => selectThread(item.threadId);
        return button;
      }));
      if (next.recent.length === 0) recent.textContent = "暂无监管会话";
    }
    draw();
  }

  function draft(input) {
    const minimalFallback = input === undefined;
    const next = input && typeof input === "object" ? input : {};
    const workspaceUris = Array.isArray(next.workspaceUris) ? next.workspaceUris : [];
    const workspaceSig = JSON.stringify(workspaceUris);
    if (draftState && draftState.workspaceSig !== workspaceSig) {
      settingsContext++;
      $("session-feedback").textContent = "";
    }
    home = undefined;
    card.hidden = true;
    if (unbind) { unbind.hidden = true; unbind.disabled = false; }
    if (history) history.hidden = true;
    draftState = {
      defaults: next.defaults && typeof next.defaults === "object" ? next.defaults : null,
      selection: next.selection && typeof next.selection === "object" ? { ...next.selection } : {},
      supported: Boolean(next.supported),
      workspaceUris,
      workspaceSig,
      expiresAt: next.expiresAt ?? null,
      minimalFallback,
    };
    recentKey = undefined;
    recent.textContent = "暂无监管会话";
    draw();
  }

  async function save(event) {
    const input = event.target;
    if ((!home && !draftState) || saving || input.disabled) return;
    const binding = bindings.get(input);
    const session = binding?.scope === "session";
    const wasDraft = Boolean(!home && draftState);
    if (wasDraft && session && !draftState.supported) return;
    if (wasDraft && !session && !draftState.defaults) return;
    const changingModel = binding?.field === "model";
    const status = $(session ? "session-feedback" : "settings-feedback");
    const patch = input === desktop ? { openDesktop: input.checked } :
      { [binding.field]: input.value };
    if (changingModel && !awaitingLiveCatalog()) {
      const selection = wasDraft
        ? (session ? draftState.selection : draftState.defaults)
        : (session ? home.selection : home.defaults);
      const boundModel = wasDraft ? "" : (home.currentModel !== undefined ? (home.currentModel || "") : (home.current?.model || ""));
      const fallback = session
        ? (boundModel || (wasDraft ? draftState.defaults?.model : home.defaults.model) || catalog.configuredModel)
        : catalog.configuredModel;
      if (speed.unsupported(selection.serviceTier, definition(input.value || fallback))) patch.serviceTier = "";
      if (selection.effort && !efforts(input.value || fallback).includes(selection.effort)) patch.effort = "";
    }
    const threadId = wasDraft ? null : (home.currentThreadId ?? null);
    const since = generation;
    const context = settingsContext;
    const savedHome = home;
    const savedWorkspaceSig = wasDraft ? draftState.workspaceSig : undefined;
    saving = true;
    draw();
    try {
      let result;
      if (wasDraft) {
        result = session
          ? await invoke("save_draft", { workspaceUris: draftState.workspaceUris, patch })
          : await invoke("save_settings", { patch });
        if (since !== generation || !draftState || context !== settingsContext) return;
        if (session && draftState.workspaceSig !== savedWorkspaceSig) return;
        if (session) {
          draftState.selection = result.selection || {};
          status.textContent = Object.keys(draftState.selection).length ? "已暂存，发送首条消息后自动生效" : "已恢复跟随默认";
        } else {
          draftState.defaults = result;
          status.textContent = "已保存";
        }
        if (binding) beam(session ? sessionBox : globalBox);
        refresh();
        return;
      }
      result = await invoke(session ? "save_session" : "save_settings", session ? { threadId, patch } : { patch });
      if (since !== generation || !home || context !== settingsContext || (home.currentThreadId ?? null) !== threadId) return;
      if (home !== savedHome) {
        // A newer poll already rendered Home. Let the next read reconcile this acknowledgement.
        refresh();
        return;
      }
      if (session) home.selection = result.selection;
      else home.defaults = result;
      status.textContent = session ? "已保存，下一轮生效" : "已保存";
      if (binding) beam(session ? sessionBox : globalBox);
      refresh();
    } catch (err) {
      if (since === generation && context === settingsContext) {
        if (wasDraft ? (draftState && (!session || draftState.workspaceSig === savedWorkspaceSig)) : (home && (home.currentThreadId ?? null) === threadId)) {
          status.textContent = err.message;
        }
      }
    } finally {
      if (since === generation) {
        saving = false;
        draw();
      }
    }
  }

  card.onclick = () => { if (home?.current) selectThread(home.current.threadId); };
  for (const input of [...modelControls, desktop]) input.onchange = save;
  if (history) history.onclick = () => sessionActions.onHistory?.();
  if (unbind) unbind.onclick = async () => {
    const target = home;
    if (!target?.currentThreadId || unbind.disabled || unbind.hidden) return;
    unbind.disabled = true;
    const since = generation;
    try { await sessionActions.onUnbind?.(target.currentThreadId, target.bindingGen); }
    finally { if (since === generation) unbind.disabled = false; }
  };
  function reset() {
    generation++;
    home = catalog = recentKey = undefined;
    draftState = null;
    targetInstanceId = pendingTargetInstanceId = inFlightTargetInstanceId = undefined;
    retryAt.clear();
    loading = saving = pendingForce = false;
    clearTimeout(beamTimer);
    for (const box of [sessionBox, globalBox]) box.classList.remove("beam");
    card.hidden = true;
    if (unbind) { unbind.hidden = true; unbind.disabled = false; }
    if (history) history.hidden = true;
    sessionHintEl.textContent = defaultSessionHint;
    recent.replaceChildren();
    for (const id of ["current-name", "current-meta"]) $(id).textContent = "";
    for (const select of modelControls) {
      select.replaceChildren();
      delete select.dataset.options;
    }
    desktop.checked = false;
    for (const id of ["session-feedback", "settings-feedback"]) $(id).textContent = "";
    draw();
  }
  return { update, loadModels, needsOnlineRefresh, needsOfflineRefresh, reset, draft };
}

function renderUsage(data) {
  const $ = id => document.getElementById(id);
  const millions = n => n === 0 ? "0M" : n < 10000 ? "<0.01M" : (n / 1000000).toFixed(2) + "M";
  const titles = ["今天", "本周", "本月", "近一年"];
  $("usage-coverage").textContent = data.periods[3].partial ? "部分会话接管时没有累计用量，只统计已知的增量。" : "";
  $("usage-periods").replaceChildren(...data.periods.map((period, index) => {
    const card = document.createElement("article");
    const title = document.createElement("span");
    const value = document.createElement("strong");
    const cache = document.createElement("small");
    title.textContent = titles[index];
    value.textContent = millions(period.totalTokens);
    cache.textContent = "缓存命中 " + (period.hitRate === null ? "—" : (100 * period.hitRate).toFixed(1) + "%");
    card.append(title, value, cache);
    return card;
  }));

  const heatmap = $("heatmap");
  heatmap._usageCleanup?.();
  heatmap._usageCleanup = null;
  const monthsEl = $("heatmap-months");
  const detailEl = $("day-detail");
  const days = document.createDocumentFragment();
  const peak = Math.max(1, ...Object.values(data.days).map(day => day.totalTokens));
  const date = new Date(data.start + "T12:00:00");
  const startMonth = date.getMonth() + 1;
  const lead = (date.getDay() + 6) % 7;
  const totalCols = Math.ceil((lead + 365) / 7);
  for (let i = 0; i < lead; i++) days.append(document.createElement("span"));

  const monthMarks = [];
  const cellDetails = new Map();
  let selectedCell = null;
  let selectedDetail = "";
  let lastCell = null;
  let lastDetail = "";

  const selectCell = (cell, detail) => {
    if (selectedCell && selectedCell !== cell) {
      selectedCell.classList?.remove?.("is-selected");
      selectedCell.setAttribute?.("aria-pressed", "false");
    }
    selectedCell = cell;
    selectedDetail = detail;
    if (cell) {
      cell.classList?.add?.("is-selected");
      cell.setAttribute?.("aria-pressed", "true");
    }
    detailEl.textContent = detail;
  };

  for (let i = 0; i < 365; i++, date.setDate(date.getDate() + 1)) {
    const col = Math.floor((lead + i) / 7);
    if (date.getDate() === 1) {
      monthMarks.push({ col, label: (date.getMonth() + 1) + "月" });
    }
    const key = [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
    const day = data.days[key];
    const cell = document.createElement("button");
    cell.type = "button";
    cell.dataset.date = key;
    cell.dataset.level = day?.totalTokens ? Math.min(4, Math.ceil(4 * Math.sqrt(day.totalTokens / peak))) : 0;
    const detail = key + (day ? " · 共 " + millions(day.totalTokens) + " · 输入 " + millions(day.inputTokens) +
      " · 缓存读取 " + (day.cacheSamples ? millions(day.cachedInputTokens) : "—") + " · 输出 " + millions(day.outputTokens) +
      " · 推理 " + (day.reasoningSamples ? millions(day.reasoningOutputTokens) : "—") : " · 无用量记录");
    cell.title = detail;
    cell.setAttribute("aria-label", detail);
    cell.setAttribute("aria-pressed", "false");
    cellDetails.set(cell, detail);
    cell.addEventListener("mouseenter", () => { detailEl.textContent = detail; });
    cell.addEventListener("focus", () => { detailEl.textContent = detail; });
    cell.addEventListener("click", () => { selectCell(cell, detail); });
    days.append(cell);
    lastCell = cell;
    lastDetail = detail;
    if (key === data.today) {
      selectedCell = cell;
      selectedDetail = detail;
    }
  }

  heatmap.replaceChildren(days);
  const onMouseLeave = () => {
    const focused = document.activeElement;
    detailEl.textContent = (focused && cellDetails.has(focused)) ? cellDetails.get(focused) : selectedDetail;
  };
  const onFocusOut = event => {
    if (!heatmap.contains?.(event?.relatedTarget)) detailEl.textContent = selectedDetail;
  };
  heatmap.addEventListener?.("mouseleave", onMouseLeave);
  heatmap.addEventListener?.("focusout", onFocusOut);

  if (monthsEl) {
    if (!monthMarks.length || monthMarks[0].col >= 3) {
      monthMarks.unshift({ col: 0, label: startMonth + "月" });
    }
    const monthsFrag = document.createDocumentFragment();
    if (monthsEl.style) monthsEl.style.gridTemplateColumns = `repeat(${totalCols}, var(--hm-cell))`;
    let prevCol = -Infinity;
    for (const mark of monthMarks) {
      if (mark.col - prevCol < 3) continue;
      prevCol = mark.col;
      const span = document.createElement("span");
      span.textContent = mark.label;
      if (span.style) span.style.gridColumn = String(mark.col + 1);
      if (mark.col >= totalCols - 1) span.className = "is-end";
      monthsFrag.append(span);
    }
    monthsEl.replaceChildren(monthsFrag);
  }

  selectCell(selectedCell || lastCell, selectedCell ? selectedDetail : lastDetail);

  let rafId = null;
  const scrollLatest = () => {
    rafId = null;
    if ($("usage-data")?.hidden) return;
    const scroller = $("heatmap-scroll");
    if (scroller && typeof scroller.scrollWidth === "number") {
      scroller.scrollLeft = scroller.scrollWidth;
    }
  };
  scrollLatest();
  if (typeof requestAnimationFrame === "function") rafId = requestAnimationFrame(scrollLatest);
  heatmap._usageCleanup = () => {
    heatmap.removeEventListener?.("mouseleave", onMouseLeave);
    heatmap.removeEventListener?.("focusout", onFocusOut);
    if (rafId !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
    rafId = null;
  };
}
