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
  const modelControls = [...bindings.keys()];
  const speed = globalThis.codexServiceTier;
  const desktop = $("open-desktop");
  const card = $("current-card");
  const unbind = $("unbind-session");
  const history = $("session-history");
  const recent = $("recent");
  const unbound = $("unbound");
  const unboundText = unbound.textContent;
  const workspace = thread => thread.projectName || "";
  let home, catalog, loading, saving, generation = 0, recentKey, pendingForce = false;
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
    return Boolean(targetInstanceId && (catalog?.fromCache || catalog?.daemonInstanceId !== targetInstanceId));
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
    for (const select of modelControls) {
      select.disabled = !home || !hasModels || saving;
      select.title = "";
    }
    desktop.disabled = !home || saving;
    if (!home) return;
    const { current, currentThreadId, currentModel, currentEffort, defaults, selection } = home;
    const hasAuthoritativeBound = currentModel !== undefined;
    const boundModel = hasAuthoritativeBound ? (currentModel || "") : (current?.model || "");
    const boundEffort = hasAuthoritativeBound ? (currentEffort || "") : (current?.effort || "");
    desktop.checked = defaults.openDesktop;
    const pending = Boolean(selection.model || selection.effort || selection.serviceTier);
    $("sync-badge").textContent = pending ? "已切换同步" : currentThreadId ? "同步自 Codex" : "跟随默认";
    if (!hasModels) {
      const message = loading || catalog?.loading ? "正在加载模型列表…" : "模型列表暂不可用，将自动重试";
      for (const select of modelControls) options(select, [], "", message);
      return;
    }
    if (saving) return;
    const models = catalog.models.map(item => [item.id, item.displayName || item.id]);
    const fallbackModel = defaults.model || catalog.configuredModel;
    const fallbackEffort = defaults.effort || catalog.configuredEffort;
    const model = selection.model || boundModel || "";
    const effort = selection.effort || ((!selection.model || selection.model === boundModel) && boundEffort) || "";
    const follow = value => value ? "跟随默认（" + value + "）" : "跟随默认";
    const levels = value => efforts(value).map(level => [level, level]);
    const missingBoundModel = Boolean(currentThreadId && !boundModel && !selection.model);
    options(sessionModel, models, model, follow(boundModel || fallbackModel));
    options(sessionEffort, levels(model || fallbackModel), effort, follow(boundEffort || fallbackEffort));
    sessionEffort.disabled = missingBoundModel;
    options(modelSelect, models, defaults.model, "跟随 Codex");
    options(effortSelect, levels(fallbackModel), defaults.effort, "跟随 Codex");
    const globalDef = definition(fallbackModel);
    const sessionDef = definition(model || fallbackModel);
    const currentTier = Object.hasOwn(home, "currentServiceTier") ? home.currentServiceTier : current?.serviceTier;
    const codexTier = def => catalog.configuredServiceTier || def?.defaultServiceTier || "default";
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
    let unavailable = "";
    if (awaitingLiveCatalog()) {
      unavailable = Date.now() < (retryAt.get(targetInstanceId) || 0)
        ? "当前 Bridge 目录加载失败，稍后自动重试" : "正在加载当前 Bridge 的速度档位…";
      for (const select of [sessionModel, sessionEffort, modelSelect, effortSelect]) {
        select.title = "显示上次加载的目录，保存时由当前 Bridge 校验";
      }
    } else if (catalog.fromCache && !catalog.serviceTiersKnown) {
      unavailable = "连接 Bridge 后加载速度档位";
    } else if (!catalog.fromCache && catalog.bridgeSupportsServiceTier === false) {
      unavailable = "请重启 Bridge 升级后选择速度档位";
    }
    tierOptions(sessionTier, sessionDef, selection.serviceTier, followTier,
      unavailable || (missingBoundModel ? "等待读取当前线程模型" : ""));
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
    if (catalog && !(force && (catalog.fromCache || catalog.offline || wanted !== catalog.daemonInstanceId))) return;
    if (Date.now() < (retryAt.get(wanted) || 0)) return;
    const since = generation;
    loading = true;
    inFlightTargetInstanceId = wanted;
    draw();
    try {
      const next = await invoke("model_catalog", {});
      if (since !== generation || wanted !== targetInstanceId) return;
      if (wanted && (next.daemonInstanceId !== wanted || next.fromCache)) {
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
    return !catalog || Boolean(catalog.fromCache || catalog.offline || (target && target !== catalog.daemonInstanceId));
  }
  function needsOfflineRefresh() {
    return !catalog || Boolean(catalog.offline && !catalog.models?.length) ||
      (targetInstanceId === null && !catalog.fromCache);
  }

  function update(next, capabilities) {
    const { current, currentThreadId } = next;
    const boundId = Object.hasOwn(next, "currentThreadId") ? currentThreadId : current?.threadId ?? null;
    if (boundId !== home?.currentThreadId || next.bindingGen !== home?.bindingGen) settingsContext++;
    if (current && home?.current?.threadId === current.threadId && (home.current.model !== current.model || home.current.serviceTier !== current.serviceTier)) beam(sessionBox);
    home = { ...next, currentThreadId: boundId };
    card.hidden = !current;
    if (unbind) unbind.hidden = !((capabilities?.owned || capabilities?.canUnbind) &&
      current?.sessionActions?.owned && Number.isInteger(home.bindingGen) && home.bindingGen > 0);
    if (history) history.hidden = !capabilities;
    unbound.hidden = Boolean(current);
    unbound.textContent = boundId && !current ? "当前会话记录暂不可用" : unboundText;
    $("session-hint").hidden = false;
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

  function draft() {
    $("binding-badge").textContent = "草稿";
    $("sync-badge").textContent = "待开始";
    unbound.hidden = false;
    unbound.textContent = "发送第一条消息后，面板会自动连接到这个对话。";
    $("session-hint").hidden = true;
    for (const select of modelControls) {
      select.disabled = true;
      options(select, [], "", "对话开始后可选");
    }
    recent.textContent = "暂无监管会话";
  }

  async function save(event) {
    const input = event.target;
    if (!home || saving || input.disabled) return;
    const binding = bindings.get(input);
    const session = binding?.scope === "session";
    const changingModel = binding?.field === "model";
    const status = $(session ? "session-feedback" : "settings-feedback");
    const patch = input === desktop ? { openDesktop: input.checked } :
      { [binding.field]: input.value };
    if (changingModel && !awaitingLiveCatalog()) {
      const selection = session ? home.selection : home.defaults;
      const boundModel = home.currentModel !== undefined ? (home.currentModel || "") : (home.current?.model || "");
      const fallback = session ? boundModel || home.defaults.model || catalog.configuredModel : catalog.configuredModel;
      if (speed.unsupported(selection.serviceTier, definition(input.value || fallback))) patch.serviceTier = "";
      if (selection.effort && !efforts(input.value || fallback).includes(selection.effort)) patch.effort = "";
    }
    const threadId = home.currentThreadId ?? null;
    const since = generation;
    const context = settingsContext;
    const savedHome = home;
    saving = true;
    draw();
    try {
      const result = await invoke(session ? "save_session" : "save_settings", session ? { threadId, patch } : { patch });
      if (since !== generation || context !== settingsContext || (home.currentThreadId ?? null) !== threadId) return;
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
      if (since === generation && context === settingsContext && (home.currentThreadId ?? null) === threadId) status.textContent = err.message;
    } finally {
      if (since === generation) {
        saving = false;
        draw();
      }
    }
  }

  card.onclick = () => selectThread(home.current.threadId);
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
    targetInstanceId = pendingTargetInstanceId = inFlightTargetInstanceId = undefined;
    retryAt.clear();
    loading = saving = pendingForce = false;
    clearTimeout(beamTimer);
    for (const box of [sessionBox, globalBox]) box.classList.remove("beam");
    card.hidden = true;
    if (unbind) { unbind.hidden = true; unbind.disabled = false; }
    if (history) history.hidden = true;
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
  const days = document.createDocumentFragment();
  const peak = Math.max(1, ...Object.values(data.days).map(day => day.totalTokens));
  const date = new Date(data.start + "T12:00:00");
  for (let i = 0; i < (date.getDay() + 6) % 7; i++) days.append(document.createElement("span"));
  for (let i = 0; i < 365; i++, date.setDate(date.getDate() + 1)) {
    const key = [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
    const day = data.days[key];
    const cell = document.createElement("button");
    cell.type = "button";
    cell.dataset.level = day?.totalTokens ? Math.min(4, Math.ceil(4 * Math.sqrt(day.totalTokens / peak))) : 0;
    const detail = key + (day ? " · 共 " + millions(day.totalTokens) + " · 输入 " + millions(day.inputTokens) +
      " · 缓存读取 " + (day.cacheSamples ? millions(day.cachedInputTokens) : "—") + " · 输出 " + millions(day.outputTokens) +
      " · 推理 " + (day.reasoningSamples ? millions(day.reasoningOutputTokens) : "—") : " · 无用量记录");
    cell.title = detail;
    cell.setAttribute("aria-label", detail);
    for (const event of ["mouseenter", "focus", "click"]) cell.addEventListener(event, () => { $("day-detail").textContent = detail; });
    days.append(cell);
  }
  $("heatmap").replaceChildren(days);
  $("day-detail").textContent = "";
}
