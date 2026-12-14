// Render the chat and its right-side session tree.
function chatRenderer(selectThread, refresh, replyActions, treeActions = {}) {
  const WIDE_BREAKPOINT_PX = 720;
  const COLLAPSE_MAX_PX = 260;
  const COLLAPSE_TRIGGER_PX = COLLAPSE_MAX_PX + 56; // Avoid folding bubbles that only overflow by 1-2 lines
  const FOLDER_SVG = `<svg class="tree-proj-ico" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.3 1.5h4.7A1.5 1.5 0 0 1 14 6v5.5A1.5 1.5 0 0 1 12.5 13h-9A1.5 1.5 0 0 1 2 11.5v-7z"/></svg>`;
  const SUBAGENT_SVG = `<svg class="tree-sub-ico" width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 3v5a2 2 0 0 0 2 2h6"/><path d="M9.5 7.5L12 10l-2.5 2.5"/></svg>`;
  const $ = (id) => document.getElementById(id);
  const actions = { rename: "重命名", archive: "归档", unarchive: "取消归档" };

  const reducedMotionQuery = typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-reduced-motion: reduce)")
    : null;
  const prefersReducedMotion = () => Boolean(reducedMotionQuery?.matches);
  const isWideViewport = () => window.innerWidth >= WIDE_BREAKPOINT_PX;

  const VALID_MODES = new Set(["minimal", "default", "detailed"]);
  let initialMode = "default";
  let initialPinned = false;
  try {
    const saved = localStorage.getItem("codex_panel_detail_mode");
    if (saved && VALID_MODES.has(saved)) initialMode = saved;
    if (localStorage.getItem("codex_panel_drawer_pinned") === "1") initialPinned = true;
  } catch {}

  const state = {
    selectedThreadId: "",
    selectedActionRootId: "",
    detailMode: initialMode, // "minimal" | "default" | "detailed"
    data: null,
    stickToBottom: true,
    autoScrolling: false,
    autoScrollRaf: 0,
    pendingScrollRaf: 0,
    userScrollGen: 0,
    lastListKey: "",
    renderedThreadId: "",
    renderedMode: "",
    renderedMetaSig: "",
    renderedMsgs: [],
    liveVisible: false,
    lastLiveDraft: "",
    lastLiveDraftItemIds: [],
    openDetails: new Set(),
    expandedBubbles: new Set(),
    sessions: [],
    treeSig: "",
    drawerOpen: false,
    drawerPinned: initialPinned,
    lastWide: isWideViewport(),
    lastDrawerOpener: null,
    searchOpen: false,
    searchQuery: "",
    collapsedProjects: new Set(),
    userExpandedProjects: new Set(),
    userExpandedBranches: new Set(),
    userCollapsedBranches: new Set(),
    focusedTreeNodeId: "",
    visibleTreeNodes: [], // [{ nodeId, kind: "project"|"root"|"subagent", projectKey, threadId, parentNodeId, hasChildren, expanded }]
    activeParentThreadId: "",
  };

  const bubbleAnimCleanups = new WeakMap();
  let bubbleMeasurePending = false;
  const SANDBOX_SHORT_LABELS = new Map([
    ["danger-full-access", "full-access"],
    ["workspace-write", "workspace"],
    ["read-only", "read-only"],
  ]);

  const esc = (s) =>
    String(s ?? "").replace(/[&<>"']/g, (c) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    }[c]));

  function fmtTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }

  function fmtRelTime(iso) {
    if (!iso) return "";
    const ms = Date.parse(iso);
    if (Number.isNaN(ms)) return "";
    const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (diffSec < 60) return "刚刚";
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}分前`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}小时前`;
    const diffDay = Math.floor(diffHr / 24);
    if (diffDay < 7) return `${diffDay}天前`;
    const d = new Date(ms);
    return `${d.getMonth() + 1}/${d.getDate()}`;
  }

  function statusLabel(st) {
    return {
      running: "运行中",
      waiting_input: "等待回复",
      error: "出错",
      idle: "空闲",
    }[st] || "空闲";
  }

  function basename(p) {
    if (!p) return "";
    const parts = String(p).replace(/[\\/]+$/, "").split(/[\\/]/);
    return parts[parts.length - 1] || p;
  }

  function isStatusActive(st) {
    return st === "running" || st === "waiting_input";
  }

  function isDrawerPinnedActive() {
    return Boolean(state.data) && isWideViewport() && state.drawerPinned;
  }

  function isDrawerVisible() {
    return isDrawerPinnedActive() || state.drawerOpen;
  }

  function actionRoot(id) {
    return state.sessions.find(row => row.threadId === id && !row.isSubagent);
  }

  function rootLabel(root) {
    return root.name || `会话 ${root.threadId.slice(0, 8)}`;
  }

  function actionAvailability(root, action) {
    const access = state.data?.sessionManagement;
    const info = root?.sessionActions;
    if (!root) return { reason: "请先选中一个主会话。" };
    if (!info) return { reason: "此会话的管理资格尚未核实。" };
    if (action === "rename" && info.archived) return { reason: "已归档会话无法重命名。" };
    if (action !== "rename" && info.archived !== (action === "unarchive")) return { reason: "会话状态已更新，请重新选择操作。" };
    if (access?.owned && info.owned) {
      return action === "archive" && !info.idle ? { reason: "归档需要会话及其子代理处于空闲状态。" } : { history: false };
    }
    if (access?.canManageBound) {
      if (!info.sharedEligible) return { reason: "有效绑定或宿主租约正在保护此会话。" };
      if (!info.idle) return { reason: "会话及其子代理空闲后才可管理。" };
      return { history: true };
    }
    if (access?.history) {
      if (!info.historyEligible) return { reason: "当前绑定或租约仍有效，请在所属对话或 CLI 中管理。" };
      if (!info.idle) return { reason: "历史会话及其子代理空闲后才可管理。" };
      return { history: true };
    }
    return { reason: access?.owned ? "此会话不属于当前对话。" : "当前面板只有查看权限。" };
  }

  function drawSessionActions() {
    const bar = $("session-action-bar");
    if (!bar) return;
    const enabled = Boolean(state.data?.sessionManagement);
    bar.hidden = $("session-view-mode").hidden = !enabled;
    const archived = state.data?.archivedView === true;
    $("tree-active-view").setAttribute("aria-pressed", String(!archived));
    $("tree-archive-view").setAttribute("aria-pressed", String(archived));
    if (!enabled) return;
    const root = actionRoot(state.selectedActionRootId);
    $("session-action-target").textContent = root ? rootLabel(root) : "会话操作";
    const reasons = {};
    for (const [name, action] of [["rename", "rename"], ["archive", (root ? root.archived : archived) ? "unarchive" : "archive"]]) {
      const button = $(`tree-${name}-action`);
      button.dataset.action = action;
      button.textContent = actions[action];
      button.setAttribute("aria-label", root ? `${actions[action]} ${rootLabel(root)}` : actions[action]);
      const { reason } = actionAvailability(root, action);
      reasons[name] = reason || "";
      button.setAttribute("aria-disabled", String(Boolean(reason)));
      $(button.getAttribute("aria-describedby")).textContent = reasons[name];
    }
    $("tree-archive-reason")?.classList.toggle("is-dup", Boolean(reasons.archive && reasons.archive === reasons.rename));
  }

  const ROW_ACTION_ICONS = {
    rename: '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11.3 2.7a1.5 1.5 0 0 1 2.1 2.1L5.8 12.4 2.5 13.5l1.1-3.3 7.7-7.5z"/></svg>',
    archive: '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="2.5" width="12" height="3" rx="0.8"/><path d="M3.2 5.5v7a1 1 0 0 0 1 1h7.6a1 1 0 0 0 1-1v-7M6.5 8.8h3"/></svg>',
    unarchive: '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="2.5" width="12" height="3" rx="0.8"/><path d="M3.2 5.5v7a1 1 0 0 0 1 1h7.6a1 1 0 0 0 1-1v-7M8 11.4V7.6M6.3 9.2 8 7.5l1.7 1.7"/></svg>',
  };

  function selectActionRoot(id) {
    if (!actionRoot(id) || state.selectedActionRootId === id) return;
    state.selectedActionRootId = id;
    drawSessionActions();
  }

  function runSessionAction(threadId, action, surface) {
    if (!Object.hasOwn(actions, action)) return;
    const root = actionRoot(threadId);
    const { reason, history } = actionAvailability(root, action);
    if (reason) return;
    selectActionRoot(threadId);
    treeActions.onAction?.({ root, history, anchor: { threadId, action, surface } });
  }

  function rowManagementButtons(root) {
    if (!state.data?.sessionManagement || !root.sessionActions) return "";
    const buttons = ["rename", root.archived ? "unarchive" : "archive"].map(action => {
      const { reason } = actionAvailability(root, action);
      if (reason) return "";
      const label = `${actions[action]} ${rootLabel(root)}`;
      const tip = action === "rename" ? `${actions[action]} (F2)` : actions[action];
      return `<button type="button" class="tree-row-action" tabindex="-1" data-row-action="${action}" data-action-root="${esc(root.threadId)}" aria-label="${esc(label)}" aria-disabled="false" title="${esc(tip)}">${ROW_ACTION_ICONS[action]}</button>`;
    }).filter(Boolean);
    return buttons.length ? `<span class="tree-row-actions">${buttons.join("")}</span>` : "";
  }

  // ---------- Right-Side Slide-Out Drawer Layout & Focus Management ----------
  function getDrawerFocusableEls() {
    const drawer = $("session-drawer");
    if (!drawer) return [];
    // Compute strictly tabbable elements (exclude tabindex="-1" so Tab trap matches real browser Tab order)
    const selector = 'button:not([disabled]):not(.hidden):not([tabindex="-1"]), input:not([disabled]):not(.hidden):not([tabindex="-1"]), [tabindex="0"]';
    return Array.from(drawer.querySelectorAll(selector)).filter((el) => {
      if (el.closest(".hidden")) return false;
      const ti = el.getAttribute("tabindex");
      if (ti === "-1") return false;
      return el.offsetParent !== null || el === document.activeElement;
    });
  }

  function setModalBackgroundInert(modal) {
    const panelHeader = $("panel-header");
    const panelFooter = $("panel-footer");
    const chatCol = $("chat-column");
    if (panelHeader) {
      panelHeader.inert = modal;
      if (modal) panelHeader.setAttribute("aria-hidden", "true");
      else panelHeader.removeAttribute("aria-hidden");
    }
    if (chatCol) {
      chatCol.inert = modal;
      if (modal) chatCol.setAttribute("aria-hidden", "true");
      else chatCol.removeAttribute("aria-hidden");
    }
    if (panelFooter) {
      panelFooter.inert = modal;
      if (modal) panelFooter.setAttribute("aria-hidden", "true");
      else panelFooter.removeAttribute("aria-hidden");
    }
    const toastClose = $("panel-toast-close");
    if (toastClose) toastClose.tabIndex = modal ? -1 : 0;
  }

  function syncDrawerChrome() {
    const panelShell = $("panel-shell");
    const drawer = $("session-drawer");
    const backdrop = $("drawer-backdrop");
    const trig = $("session-trigger");
    const toggleBtn = $("drawer-toggle-btn");
    const pinBtn = $("drawer-pin-btn");
    const searchWrap = $("drawer-search-wrap");
    const searchBtn = $("drawer-search-btn");
    const searchClear = $("tree-search-clear");

    const wide = isWideViewport();
    const pinned = isDrawerPinnedActive();
    const open = isDrawerVisible();
    const modal = open && !pinned;

    if (panelShell) panelShell.classList.toggle("is-pinned", pinned);
    if (drawer) {
      drawer.classList.toggle("is-open", open);
      // Immediately disable drawer interaction on close (even during 230ms slide-out animation)
      drawer.inert = !open;
      drawer.setAttribute("aria-hidden", open ? "false" : "true");
      drawer.setAttribute("role", modal ? "dialog" : "region");
      drawer.setAttribute("aria-modal", modal ? "true" : "false");
    }
    if (backdrop) {
      backdrop.classList.toggle("is-open", modal);
      backdrop.setAttribute("aria-hidden", modal ? "false" : "true");
    }
    setModalBackgroundInert(modal);
    if (trig) trig.setAttribute("aria-expanded", open ? "true" : "false");
    if (toggleBtn) {
      toggleBtn.setAttribute("aria-expanded", open ? "true" : "false");
      toggleBtn.classList.toggle("is-active", open);
      toggleBtn.title = open ? "收起会话树" : "打开会话树";
    }
    if (pinBtn) {
      pinBtn.classList.toggle("hidden", !wide);
      pinBtn.classList.toggle("is-active", pinned);
      pinBtn.setAttribute("aria-pressed", pinned ? "true" : "false");
      pinBtn.title = pinned ? "取消钉住" : "钉住到右侧";
    }
    if (searchWrap) searchWrap.classList.toggle("hidden", !state.searchOpen);
    if (searchBtn) {
      searchBtn.classList.toggle("is-active", state.searchOpen);
      searchBtn.setAttribute("aria-expanded", state.searchOpen ? "true" : "false");
    }
    if (searchClear) searchClear.classList.toggle("hidden", !state.searchQuery);
  }

  function scrollNodeIntoTreeView(treeEl, targetEl) {
    if (!treeEl || !targetEl) return;
    // Scroll ONLY #session-tree vertically; never use scrollIntoView() which can horizontally scroll ancestor containers during drawer slide-in
    const tRect = treeEl.getBoundingClientRect();
    const eRect = targetEl.getBoundingClientRect();
    const pad = 6;
    if (eRect.top < tRect.top + pad) {
      treeEl.scrollTop -= (tRect.top + pad) - eRect.top;
    } else if (eRect.bottom > tRect.bottom - pad) {
      treeEl.scrollTop += eRect.bottom - (tRect.bottom - pad);
    }
  }

  function focusTreeNodeById(nodeId, scrollIntoView = true) {
    const treeEl = $("session-tree");
    if (!treeEl || !nodeId) return false;
    state.focusedTreeNodeId = nodeId;
    let targetEl = null;
    for (const el of treeEl.querySelectorAll("[data-node-id]")) {
      const hit = el.dataset.nodeId === nodeId;
      el.setAttribute("tabindex", hit ? "0" : "-1");
      if (hit) targetEl = el;
    }
    if (targetEl) {
      if (scrollIntoView) scrollNodeIntoTreeView(treeEl, targetEl);
      targetEl.focus({ preventScroll: true });
      return true;
    }
    return false;
  }

  function resolveInitialTreeFocusNodeId() {
    const activeId = state.selectedThreadId || state.data?.activeThreadId || "";
    if (activeId) {
      const hit = state.visibleTreeNodes.find((n) => n.threadId === activeId);
      if (hit) return hit.nodeId;
      const activeSession = state.sessions.find((s) => s.threadId === activeId);
      if (activeSession?.projectKey) {
        const projHit = state.visibleTreeNodes.find((n) => n.kind === "project" && n.projectKey === activeSession.projectKey);
        if (projHit) return projHit.nodeId;
      }
    }
    return state.visibleTreeNodes[0]?.nodeId || "";
  }

  function refreshTreeRelativeTimes() {
    const treeEl = $("session-tree");
    if (!treeEl) return;
    for (const el of treeEl.querySelectorAll("[data-rel-ts]")) {
      const ts = el.dataset.relTs;
      if (ts) el.textContent = fmtRelTime(ts);
    }
  }

  function openDrawer(openerEl = null) {
    if (isDrawerPinnedActive()) {
      const targetId = resolveInitialTreeFocusNodeId();
      if (targetId) focusTreeNodeById(targetId, true);
      return;
    }
    state.lastDrawerOpener = openerEl || document.activeElement || $("drawer-toggle-btn");
    state.drawerOpen = true;
    refreshTreeRelativeTimes();
    // Reveal drawer and move focus into it BEFORE marking background header/chat inert + aria-hidden.
    const drawer = $("session-drawer");
    if (drawer) {
      drawer.classList.add("is-open");
      drawer.inert = false;
      drawer.setAttribute("aria-hidden", "false");
    }
    const targetId = resolveInitialTreeFocusNodeId();
    if (!targetId || !focusTreeNodeById(targetId, true)) {
      $("drawer-close-btn")?.focus({ preventScroll: true });
    }
    if ($("panel-header")?.contains?.(document.activeElement)
      || $("chat-column")?.contains?.(document.activeElement)
      || $("panel-footer")?.contains?.(document.activeElement)) {
      document.activeElement?.blur?.();
    }
    syncDrawerChrome();
  }

  function isRestoreTargetUsable(el) {
    if (!el || typeof el.focus !== "function") return false;
    if (typeof HTMLElement === "function" && !(el instanceof HTMLElement)) return false;
    if (el.isConnected === false || el.disabled || el.hidden) return false;
    if (typeof el.closest === "function" && el.closest(".hidden, [hidden], [inert]")) return false;
    if (typeof getComputedStyle === "function") {
      try {
        for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
          const style = getComputedStyle(cur);
          if (style && (style.display === "none" || style.visibility === "hidden")) return false;
        }
      } catch {}
    }
    return true;
  }

  function restoreFocusAfterDrawerClose() {
    const opener = state.lastDrawerOpener;
    const toggleBtn = $("drawer-toggle-btn");
    if (isRestoreTargetUsable(opener)) {
      opener.focus({ preventScroll: true });
    } else if (isRestoreTargetUsable(toggleBtn)) {
      toggleBtn.focus({ preventScroll: true });
    }
  }

  function closeDrawer(restoreFocus = false) {
    if (isDrawerPinnedActive()) {
      state.drawerPinned = false;
      try { localStorage.setItem("codex_panel_drawer_pinned", "0"); } catch {}
    }
    const drawer = $("session-drawer");
    const wasOpen = state.drawerOpen || drawer?.classList.contains("is-open");
    state.drawerOpen = false;
    // Release background isolation first so opener is usable, then move focus out of drawer before hiding it.
    setModalBackgroundInert(false);
    if (restoreFocus && wasOpen) {
      restoreFocusAfterDrawerClose();
    } else if (drawer?.contains?.(document.activeElement)) {
      document.activeElement?.blur?.();
    }
    syncDrawerChrome();
  }

  function selectSession(threadId, closeOverlay = true) {
    if (!threadId) return;
    const prevId = state.selectedThreadId || state.data?.activeThreadId || "";
    const target = state.sessions.find((s) => s.threadId === threadId);
    if (target) {
      selectActionRoot(target.isSubagent ? (target.rootParentThreadId || target.parentThreadId) : threadId);
      state.collapsedProjects.delete(target.projectKey);
      state.userExpandedProjects.add(target.projectKey);
      const parentId = target.rootParentThreadId || target.parentThreadId;
      if (target.isSubagent && parentId) {
        state.userCollapsedBranches.delete(parentId);
        state.userExpandedBranches.add(parentId);
      }
    }
    if (closeOverlay && !isDrawerPinnedActive()) {
      closeDrawer(true);
    }
    if (threadId === prevId) {
      renderSessions(state.sessions, threadId);
      return;
    }
    cancelAutoScroll();
    state.selectedThreadId = threadId;
    state.stickToBottom = true;
    selectThread(threadId);
  }

  // ---------- Build & Render V3 3-Level Session Tree ----------
  function isBranchExpanded(root, subs, activeId, hasSearch) {
    if (!subs.length) return false;
    if (hasSearch) return true;
    if (state.userCollapsedBranches.has(root.threadId)) return false;
    if (state.userExpandedBranches.has(root.threadId)) return true;
    if (subs.some((c) => c.threadId === activeId)) return true;
    return (root.activeSubagentCount || 0) > 0;
  }

  function isProjectCollapsed(proj, activeId, hasSearch) {
    if (hasSearch) return false;
    if (state.collapsedProjects.has(proj.projectKey)) return true;
    if (state.userExpandedProjects.has(proj.projectKey)) return false;
    return false;
  }

  function buildSessionTree(sessions, query) {
    const q = String(query || "").trim().toLowerCase();
    const roots = [];
    const subsByRoot = new Map();
    for (const s of sessions) {
      if (s.isSubagent) {
        const rid = s.rootParentThreadId || s.parentThreadId;
        if (!rid) continue;
        if (!subsByRoot.has(rid)) subsByRoot.set(rid, []);
        subsByRoot.get(rid).push(s);
      } else {
        roots.push(s);
      }
    }

    const projectsMap = new Map();
    for (const root of roots) {
      const subs = subsByRoot.get(root.threadId) || [];
      const projName = root.projectName || (root.cwd ? basename(root.cwd) : "未分组会话");
      const projKey = root.projectKey || "__ungrouped__";
      const fieldHit = (val) => Boolean(val) && String(val).toLowerCase().includes(q);
      const projHit = !q || fieldHit(projName);
      const rootHit = !q ||
        fieldHit(root.name) ||
        fieldHit(root.shortName) ||
        fieldHit(root.threadId);
      const matchingSubs = q
        ? subs.filter((c) =>
            fieldHit(c.shortName) ||
            fieldHit(c.name) ||
            fieldHit(c.agentNickname) ||
            fieldHit(c.agentPath) ||
            fieldHit(c.threadId)
          )
        : subs;
      if (q && !projHit && !rootHit && matchingSubs.length === 0) continue;

      if (!projectsMap.has(projKey)) {
        projectsMap.set(projKey, {
          projectKey: projKey,
          projectName: projName,
          roots: [],
          hasActive: false,
          latestMtime: 0,
        });
      }
      const proj = projectsMap.get(projKey);
      const shownSubs = projHit || rootHit ? subs : matchingSubs;
      const activeSubs = shownSubs.filter((c) => isStatusActive(c.status)).length;
      const groupActive = isStatusActive(root.status) || activeSubs > 0;
      const groupMtime = Math.max(root.mtimeMs || 0, ...shownSubs.map((c) => c.mtimeMs || 0));
      if (groupActive) proj.hasActive = true;
      if (groupMtime > proj.latestMtime) proj.latestMtime = groupMtime;
      proj.roots.push({ root, subs: shownSubs, activeSubs });
    }

    return Array.from(projectsMap.values()).sort((a, b) => {
      const aAct = a.hasActive ? 1 : 0;
      const bAct = b.hasActive ? 1 : 0;
      if (aAct !== bAct) return bAct - aAct;
      if (b.latestMtime !== a.latestMtime) return b.latestMtime - a.latestMtime;
      return a.projectKey.localeCompare(b.projectKey);
    });
  }

  function countForSessionInTrigger(session) {
    if (!session) return 0;
    if (session.isSubagent) {
      const counts = session.counts || {};
      if (state.detailMode === "minimal") return counts.core ?? session.visibleCount ?? 0;
      if (state.detailMode === "detailed") return (counts.core || 0) + (counts.narration || 0) + (counts.tool || 0);
      return session.displayCount ?? ((counts.core || 0) + (counts.narration || 0));
    }
    return session.visibleCount || 0;
  }

  function renderSessions(sessions, activeId) {
    state.sessions = sessions;
    if (!actionRoot(state.selectedActionRootId)) {
      const active = sessions.find(row => row.threadId === activeId);
      state.selectedActionRootId = actionRoot(active?.rootParentThreadId || active?.threadId)?.threadId || "";
    }
    drawSessionActions();
    const trigger = $("session-trigger");
    const trigTitle = $("session-trigger-title");
    const trigCount = $("session-trigger-count");
    const subBadge = $("session-sub-badge");
    const activeDot = $("drawer-active-dot");
    const parentBackWrap = $("parent-back-wrap");
    const parentBackBtn = $("parent-back-btn");
    const treeEl = $("session-tree");
    if (!trigger || !trigTitle || !treeEl) return;

    const hasAnyActive = sessions.some((s) => isStatusActive(s.status));
    if (activeDot) activeDot.classList.toggle("hidden", !hasAnyActive);

    const hadTreeFocusBeforeEmpty =
      document.activeElement instanceof HTMLElement && treeEl.contains(document.activeElement);
    if (!sessions.length) {
      const detail = state.data?.active?.meta;
      trigTitle.textContent = detail?.threadId ? rootLabel(detail) : "暂无会话";
      trigTitle.title = detail?.name || "";
      if (trigCount) {
        const count = countForSessionInTrigger(detail);
        if (detail?.threadId && Number.isFinite(count) && count > 0) {
          trigCount.textContent = `${count}条`;
          trigCount.classList.remove("hidden");
        } else {
          trigCount.textContent = "";
          trigCount.classList.add("hidden");
        }
      }
      if (parentBackBtn) parentBackBtn.title = "";
      if (subBadge) subBadge.classList.toggle("hidden", !detail?.isSubagent);
      if (parentBackWrap) parentBackWrap.classList.add("hidden");
      state.activeParentThreadId = "";
      trigger.disabled = !state.data?.sessionManagement;
      const emptySig = state.data?.archivedView ? "__archived_empty__" : "__empty__";
      if (state.treeSig !== emptySig) {
        treeEl.innerHTML = `<div class="tree-empty">${state.data?.archivedView ? "暂无已归档会话" : "暂无会话记录"}</div>`;
        state.visibleTreeNodes = [];
        state.focusedTreeNodeId = "";
        state.treeSig = emptySig;
        if (hadTreeFocusBeforeEmpty && isDrawerVisible()) {
          ($("drawer-close-btn") || $("drawer-search-btn"))?.focus({ preventScroll: true });
        }
      }
      return;
    }

    trigger.disabled = false;
    const current = sessions.find((s) => s.threadId === activeId) || state.data?.active?.meta || sessions[0];
    const currentParentId = current.isSubagent ? (current.rootParentThreadId || current.parentThreadId || "") : "";
    const parentSession = currentParentId ? sessions.find((s) => s.threadId === currentParentId) : null;
    state.activeParentThreadId = parentSession ? parentSession.threadId : "";

    trigTitle.textContent = current.name || `会话 ${current.threadId.slice(0, 8)}`;
    trigTitle.title = current.name || "";
    if (subBadge) subBadge.classList.toggle("hidden", !current.isSubagent);
    if (trigCount) {
      trigCount.textContent = `${countForSessionInTrigger(current)}条`;
      trigCount.classList.remove("hidden");
    }
    if (parentBackWrap && parentBackBtn) {
      if (parentSession) {
        parentBackWrap.classList.remove("hidden");
        parentBackBtn.title = `返回主会话：${parentSession.name || parentSession.threadId}`;
      } else {
        parentBackWrap.classList.add("hidden");
      }
    }

    const q = state.searchQuery.trim();
    const tree = buildSessionTree(sessions, q);
    const hasSearch = q.length > 0;

    // Snapshot previous visible tree nodes BEFORE redraw so vanishing focused nodes walk their real previous ancestor chain
    const prevNodeMap = new Map(state.visibleTreeNodes.map((n) => [n.nodeId, n]));
    const prevScrollTop = treeEl.scrollTop;
    const activeEl = document.activeElement;
    const hadTreeFocus = activeEl instanceof HTMLElement && treeEl.contains(activeEl);
    const prevFocusedNodeId = hadTreeFocus
      ? (activeEl.closest("[data-node-id]")?.dataset.nodeId || state.focusedTreeNodeId)
      : state.focusedTreeNodeId;

    const stateSig = JSON.stringify([
      q,
      activeId || "",
      state.data?.archivedView, state.data?.sessionManagement,
      [...state.collapsedProjects].sort(), [...state.userExpandedProjects].sort(),
      [...state.userExpandedBranches].sort(), [...state.userCollapsedBranches].sort(), sessions,
    ]);

    if (stateSig === state.treeSig) {
      return;
    }
    state.treeSig = stateSig;

    if (!tree.length) {
      treeEl.innerHTML = `<div class="tree-empty">没有匹配的会话</div>`;
      state.visibleTreeNodes = [];
      state.focusedTreeNodeId = "";
      if (hadTreeFocus && isDrawerVisible()) {
        const fallbackCtrl = state.searchOpen ? $("tree-search") : ($("drawer-search-btn") || $("drawer-close-btn"));
        fallbackCtrl?.focus({ preventScroll: true });
      }
      return;
    }

    const visibleNodes = [];
    let groupSeq = 0;
    const html = tree
      .map((proj) => {
        const projNodeId = `proj:${proj.projectKey}`;
        const projGroupId = `tree-grp-${++groupSeq}`;
        const collapsed = isProjectCollapsed(proj, activeId, hasSearch);
        visibleNodes.push({
          nodeId: projNodeId,
          kind: "project",
          projectKey: proj.projectKey,
          threadId: null,
          parentNodeId: null,
          hasChildren: proj.roots.length > 0,
          expanded: !collapsed,
        });

        const rootsHtml = collapsed
          ? ""
          : proj.roots
              .map(({ root, subs, activeSubs }) => {
                const rootNodeId = `root:${root.threadId}`;
                const rootGroupId = `tree-grp-${++groupSeq}`;
                const selected = root.threadId === activeId;
                const hasSubs = subs.length > 0;
                const expanded = isBranchExpanded(root, subs, activeId, hasSearch);
                const rootStatus = root.status || "idle";
                const showRootDot = rootStatus === "running" || rootStatus === "waiting_input" || rootStatus === "error";
                const relTime = fmtRelTime(root.updatedAt);

                visibleNodes.push({
                  nodeId: rootNodeId,
                  kind: "root",
                  projectKey: proj.projectKey,
                  threadId: root.threadId,
                  parentNodeId: projNodeId,
                  hasChildren: hasSubs,
                  expanded,
                });

                const subsHtml = expanded
                  ? `<div id="${rootGroupId}" class="tree-sub-branch" role="group">
                      ${subs
                        .map((sub) => {
                          const subNodeId = `sub:${sub.threadId}`;
                          const subSel = sub.threadId === activeId;
                          const subSt = sub.status || "idle";
                          const rightText =
                            subSt === "running"
                              ? "运行中"
                              : subSt === "waiting_input"
                              ? "等待回复"
                              : subSt === "error"
                              ? "出错"
                              : fmtRelTime(sub.updatedAt);
                          const rightTsAttr = subSt === "idle" && sub.updatedAt ? ` data-rel-ts="${esc(sub.updatedAt)}"` : "";
                          const tipParts = [sub.name || sub.shortName];
                          if (globalThis.codexServiceTier.confirmed(sub)) tipParts.push(globalThis.codexServiceTier.confirmed(sub));
                          if (sub.model) tipParts.push(sub.model);
                          if (sub.parentThreadId && sub.parentThreadId !== root.threadId) {
                            tipParts.push(`直属父代理 ${sub.parentThreadId.slice(0, 8)}`);
                          }
                          visibleNodes.push({
                            nodeId: subNodeId,
                            kind: "subagent",
                            projectKey: proj.projectKey,
                            threadId: sub.threadId,
                            parentNodeId: rootNodeId,
                            hasChildren: false,
                            expanded: false,
                          });
                          return `
                            <button
                              type="button"
                              class="tree-sub-row${subSel ? " is-selected" : ""}"
                              role="treeitem"
                              aria-level="3"
                              aria-selected="${subSel ? "true" : "false"}"
                              tabindex="-1"
                              data-node-id="${esc(subNodeId)}"
                              data-thread-id="${esc(sub.threadId)}"
                              title="${esc(tipParts.join(" · "))}"
                            >
                              ${SUBAGENT_SVG}
                              <span class="tree-sub-name">${esc(sub.shortName || sub.name || `子代理 ${sub.threadId.slice(0, 8)}`)}</span>
                              <span class="tree-sub-status st-${esc(subSt)}"${rightTsAttr}>${esc(rightText)}</span>
                            </button>`;
                        })
                        .join("")}
                    </div>`
                  : "";

                const mainTipParts = [root.name || `会话 ${root.threadId.slice(0, 8)}`];
                if (root.model) mainTipParts.push(root.model);
                if (globalThis.codexServiceTier.confirmed(root)) mainTipParts.push(globalThis.codexServiceTier.confirmed(root));
                mainTipParts.push(`${root.visibleCount || 0}条`);

                return `
                  <div class="tree-root-wrap" role="none">
                    <div class="tree-root-row${selected ? " is-selected" : ""}" title="${esc(mainTipParts.join(" · "))}">
                      <button
                        type="button"
                        class="tree-root-select"
                        role="treeitem"
                        aria-level="2"
                        aria-selected="${selected ? "true" : "false"}"
                        ${hasSubs ? `aria-expanded="${expanded ? "true" : "false"}"` : ""}
                        ${expanded ? `aria-owns="${rootGroupId}"` : ""}
                        tabindex="-1"
                        data-node-id="${esc(rootNodeId)}"
                        data-thread-id="${esc(root.threadId)}"
                      >
                        ${showRootDot ? `<span class="tree-live-dot dot-${esc(rootStatus)}" aria-hidden="true"></span>` : ""}
                        <span class="tree-root-name">${esc(root.name || `会话 ${root.threadId.slice(0, 8)}`)}</span>
                      </button>
                      ${
                        hasSubs
                          ? `<button
                              type="button"
                              class="tree-branch-pill${activeSubs > 0 ? " has-active" : ""}"
                              data-toggle-branch="${esc(root.threadId)}"
                              tabindex="-1"
                              aria-label="${expanded ? "收起" : "展开"} ${subs.length} 个子代理"
                              title="${expanded ? "收起子代理" : `展开 ${subs.length} 个子代理`}"
                            >
                              <span>${subs.length}</span>
                              <svg class="tree-chev${expanded ? "" : " is-collapsed"}" width="9" height="9" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>
                            </button>`
                          : ""
                      }
                      ${relTime ? `<span class="tree-time" data-rel-ts="${esc(root.updatedAt || "")}">${esc(relTime)}</span>` : ""}
                      ${rowManagementButtons(root)}
                    </div>
                    ${subsHtml}
                  </div>`;
              })
              .join("");

        return `
          <section class="tree-proj-section" role="none">
            <button
              type="button"
              class="tree-proj-btn"
              role="treeitem"
              aria-level="1"
              aria-expanded="${collapsed ? "false" : "true"}"
              aria-selected="false"
              ${collapsed ? "" : `aria-owns="${projGroupId}"`}
              tabindex="-1"
              data-node-id="${esc(projNodeId)}"
              data-toggle-project="${esc(proj.projectKey)}"
              title="${esc(proj.projectName)}"
            >
              ${FOLDER_SVG}
              <span class="tree-proj-name">${esc(proj.projectName)}</span>
              ${collapsed ? `<span class="tree-proj-count">${proj.roots.length}</span>` : ""}
              <svg class="tree-chev${collapsed ? " is-collapsed" : ""}" width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>
            </button>
            ${collapsed ? "" : `<div id="${projGroupId}" class="tree-proj-children" role="group">${rootsHtml}</div>`}
          </section>`;
      })
      .join("");

    state.visibleTreeNodes = visibleNodes;
    treeEl.innerHTML = html;
    treeEl.scrollTop = prevScrollTop;

    // Resolve roving tabindex & restore focus to same node or nearest surviving previous ancestor
    const visibleIdSet = new Set(visibleNodes.map((n) => n.nodeId));
    let nextFocusId = prevFocusedNodeId;
    if (!nextFocusId || !visibleIdSet.has(nextFocusId)) {
      let anc = prevNodeMap.get(prevFocusedNodeId)?.parentNodeId || null;
      let resolvedAnc = "";
      let hops = 0;
      while (anc && hops < 8) {
        if (visibleIdSet.has(anc)) {
          resolvedAnc = anc;
          break;
        }
        anc = prevNodeMap.get(anc)?.parentNodeId || null;
        hops += 1;
      }
      nextFocusId = resolvedAnc || resolveInitialTreeFocusNodeId();
    }
    state.focusedTreeNodeId = nextFocusId;
    for (const el of treeEl.querySelectorAll("[data-node-id]")) {
      el.setAttribute("tabindex", el.dataset.nodeId === nextFocusId ? "0" : "-1");
    }
    if (hadTreeFocus && isDrawerVisible() && nextFocusId) {
      focusTreeNodeById(nextFocusId, false);
    }
  }

  // ---------- Chat Bubble Rendering (100% preserving v1.4.1 incremental append, settle & hysteresis) ----------
  function messageVisibleInMode(m, mode) {
    const tier = m.tier || "core";
    if (mode === "detailed") return true;
    if (mode === "default") return tier === "core" || tier === "narration";
    return tier === "core";
  }

  function setExpandButtonState(btn, expanded) {
    btn.setAttribute("aria-expanded", expanded ? "true" : "false");
    const label = btn.querySelector(".expand-label");
    if (label) label.textContent = expanded ? "收起" : "显示更多";
  }

  function buildMessage(m, threadId, activeMeta) {
    const row = replyElement("div", "msg-row side-" + m.side);
    row.dataset.rowId = m.id;
    if (m.side === "system") {
      row.append(replyElement("span", "system-divider", m.text));
      return row;
    }
    const isSup = m.side === "supervisor";
    const role = m.roleLabel || (isSup ? (activeMeta?.isSubagent ? "父 Codex" : "Antigravity") : (activeMeta?.isSubagent ? (activeMeta.agentNickname || "子代理") : "Codex"));
    const isCollapsible = (m.tier || "core") !== "tool";
    const cls = [
      "bubble",
      isSup ? "bubble-supervisor" : "bubble-codex",
      m.tier && m.tier !== "core" ? "bubble-process" : "",
    ].join(" ");
    const bubble = replyElement("div", cls);
    bubble.dataset.bubbleId = m.id;
    const head = replyElement("div", "bubble-head");
    head.append(replyElement("span", "role-name", role));
    if (m.badge) head.append(replyElement("span", "badge tone-" + (m.tone || "muted"), m.badge));
    if (m.sub) head.append(replyElement("span", "meta-sub", m.sub));
    head.append(replyElement("span", "msg-time", fmtTime(m.ts)));
    bubble.append(head);

    const body = replyElement("div", "bubble-body");
    body.append(renderReply(m.text, replyActions));
    if (isCollapsible) {
      bubble.dataset.collapsible = "1";
      const wrap = replyElement("div", "bubble-body-wrap");
      wrap.id = "bubble-body-" + m.id;
      const fade = replyElement("div", "bubble-fade");
      fade.setAttribute("aria-hidden", "true");
      wrap.append(body, fade);
      const expand = replyElement("button", "bubble-expand-btn hidden");
      expand.type = "button";
      expand.dataset.expandId = m.id;
      expand.setAttribute("aria-controls", wrap.id);
      expand.setAttribute("aria-expanded", "false");
      const chevron = replyElement("span", "expand-chevron");
      chevron.setAttribute("aria-hidden", "true");
      expand.append(replyElement("span", "expand-label", "显示更多"), chevron);
      bubble.append(wrap, expand);
    } else {
      bubble.append(body);
    }
    if (m.detail) {
      const details = replyElement("details", "cmd-details");
      details.dataset.msgId = m.id;
      details.open = state.openDetails.has(`${threadId}:${m.id}`);
      details.append(replyElement("summary", "", "查看输出详情"), replyElement("pre", "", m.detail));
      bubble.append(details);
    }
    row.append(bubble);
    return row;
  }

  function chatLayoutHidden(forBubbleMeasurement = false) {
    if (document.hidden || $("thread").hidden) return true;
    if (scroller.clientWidth !== 0 && scroller.clientHeight !== 0 && chatList.clientWidth !== 0) return false;
    // A hidden iframe has no viewport, even when its document reports visible.
    // Only bubble measurement can use a supplied scrollHeight in a layout-less DOM.
    return !forBubbleMeasurement || scroller.checkVisibility?.() === false ||
      Boolean(document.documentElement?.getClientRects?.().length);
  }

  function applyBubbleCollapse(scopeEl, threadId) {
    if (!scopeEl || !threadId) return;
    if (chatLayoutHidden(true)) {
      bubbleMeasurePending = true;
      return;
    }
    if (scopeEl === chatList) bubbleMeasurePending = false;
    const bubbles = Array.isArray(scopeEl)
      ? scopeEl
      : scopeEl.querySelectorAll('.bubble[data-collapsible="1"]');
    for (const bubble of bubbles) {
      const wrap = bubble.querySelector(".bubble-body-wrap");
      const body = wrap?.querySelector(".bubble-body");
      const btn = bubble.querySelector(".bubble-expand-btn");
      if (!wrap || !body || !btn) continue;
      const fullHeight = body.scrollHeight;
      if (fullHeight === 0 && !body.clientWidth) {
        bubbleMeasurePending = true;
        continue;
      }
      const cancelAnim = bubbleAnimCleanups.get(wrap);
      if (cancelAnim) cancelAnim();
      const needsCollapse = fullHeight > COLLAPSE_TRIGGER_PX;
      if (!needsCollapse) {
        const wasFocused = document.activeElement === btn;
        wrap.classList.remove("is-collapsed");
        btn.classList.add("hidden");
        // P2: if re-measure hides a focused expand button, move focus safely to the same message bubble
        if (wasFocused) {
          if (!bubble.hasAttribute("tabindex")) bubble.setAttribute("tabindex", "-1");
          bubble.focus({ preventScroll: true });
        }
        continue;
      }
      const key = `${threadId}:${bubble.dataset.bubbleId}`;
      const expanded = state.expandedBubbles.has(key);
      wrap.classList.toggle("is-collapsed", !expanded);
      btn.classList.remove("hidden");
      setExpandButtonState(btn, expanded);
    }
  }

  function markRowEntering(rowEl, delayMs = 0) {
    if (!rowEl || prefersReducedMotion()) return;
    if (delayMs > 0) rowEl.style.animationDelay = `${delayMs}ms`;
    rowEl.classList.add("is-entering");
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      rowEl.classList.remove("is-entering");
      rowEl.style.animationDelay = "";
      rowEl.removeEventListener("animationend", cleanup);
    };
    rowEl.addEventListener("animationend", cleanup);
    setTimeout(cleanup, 460 + delayMs);
  }

  function markRowSettling(rowEl) {
    if (!rowEl || prefersReducedMotion()) return;
    rowEl.classList.add("is-settling");
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      rowEl.classList.remove("is-settling");
      rowEl.removeEventListener("animationend", cleanup);
    };
    rowEl.addEventListener("animationend", cleanup);
    setTimeout(cleanup, 340);
  }

  function draftMatchesMessage(draft, draftItemIds, msg) {
    if (!msg || msg.side !== "codex") return false;
    if (Array.isArray(draftItemIds) && draftItemIds.length > 0 && msg.itemId) {
      return draftItemIds.includes(msg.itemId);
    }
    if (!draft) return false;
    const cleanDraft = String(draft)
      .replace(/\n?\.\.\.\[truncated \d+ chars;[^\]]*\]$/, "")
      .trim();
    if (!cleanDraft) return false;
    return String(msg.text || "").trim().startsWith(cleanDraft);
  }

  function sameRenderedMessage(a, b) {
    if (!a || !b) return false;
    return (
      String(a.id) === String(b.id) &&
      (a.side || "") === (b.side || "") &&
      (a.roleLabel || "") === (b.roleLabel || "") &&
      (a.tier || "") === (b.tier || "") &&
      (a.badge || "") === (b.badge || "") &&
      (a.tone || "") === (b.tone || "") &&
      (a.sub || "") === (b.sub || "") &&
      (a.ts || "") === (b.ts || "") &&
      String(a.text || "") === String(b.text || "") &&
      String(a.detail || "") === String(b.detail || "")
    );
  }

  function renderActive(data) {
    const dot = $("status-dot");
    const chips = $("meta-chips");
    const list = $("chat-list");
    const empty = $("empty-state");
    const liveBox = $("live-indicator");
    const liveRole = $("live-role-name");
    const liveDraft = $("live-draft");

    const active = data.active;
    if (!active) {
      cancelAutoScroll();
      dot.className = "dot dot-idle";
      chips.innerHTML = "";
      list.replaceChildren();
      empty.classList.remove("hidden");
      liveBox.classList.add("hidden");
      liveRole.textContent = "Codex";
      liveDraft.replaceChildren();
      $("live-model-sub").textContent = "";
      state.lastListKey = "";
      state.renderedThreadId = "";
      bubbleMeasurePending = false;
      state.renderedMode = "";
      state.renderedMetaSig = "";
      state.renderedMsgs = [];
      state.liveVisible = false;
      state.lastLiveDraft = "";
      state.lastLiveDraftItemIds = [];
      return;
    }

    empty.classList.add("hidden");
    const meta = active.meta || {};
    const status = meta.status || "idle";
    dot.className = `dot dot-${status}`;
    dot.title = statusLabel(status);

    const chipItems = [];
    if (meta.archived) chipItems.push('<span class="chip">已归档</span>');
    if (status === "running" || status === "waiting_input") {
      chipItems.push(`<span class="chip chip-live"><span class="chip-text">${esc(statusLabel(status))}</span></span>`);
    }
    if (meta.cwd) {
      chipItems.push(
        `<span class="chip chip-ws" title="工作区：${esc(meta.cwd)}"><svg class="chip-ico" width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 4.5A1.5 1.5 0 0 1 3.5 3H6l1.5 1.8h5A1.5 1.5 0 0 1 14 6.3v5.2a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z"/></svg><span class="chip-text">${esc(basename(meta.cwd))}</span></span>`
      );
    }
    if (meta.model) chipItems.push(`<span class="chip" title="模型"><span class="chip-text">${esc(meta.model)}</span></span>`);
    const speed = globalThis.codexServiceTier.confirmed(meta);
    if (speed) chipItems.push(`<span class="chip chip-speed" title="线程速度档位：${esc(speed)}">${esc(speed)}</span>`);
    if (meta.sandbox) {
      const rawSandbox = String(meta.sandbox);
      const shortSandbox = SANDBOX_SHORT_LABELS.get(rawSandbox) ?? rawSandbox;
      chipItems.push(`<span class="chip chip-sandbox" title="沙箱：${esc(rawSandbox)}"><span class="chip-text">${esc(shortSandbox)}</span></span>`);
    }
    chips.innerHTML = chipItems.join("");

    const filtered = (active.messages || []).filter((m) => messageVisibleInMode(m, state.detailMode));
    const nextMetaSig = `${meta.isSubagent ? 1 : 0}|${meta.agentNickname || ""}`;
    const listKey = `${meta.threadId}|${state.detailMode}|${nextMetaSig}|${active.contentVersion || `${meta.mtimeMs || 0}:${meta.size || 0}`}|${filtered.length}`;
    const wasSameThread = Boolean(state.renderedThreadId) && state.renderedThreadId === meta.threadId;
    const prevLiveVisible = wasSameThread && state.liveVisible;
    const prevLiveDraft = wasSameThread ? state.lastLiveDraft : "";
    const prevLiveDraftItemIds = wasSameThread ? state.lastLiveDraftItemIds : [];
    let appendedNew = false;

    if (listKey !== state.lastListKey) {
      const sameVisibleList =
        wasSameThread &&
        state.renderedMode === state.detailMode &&
        state.renderedMetaSig === nextMetaSig &&
        filtered.length > 0 &&
        filtered.length === state.renderedMsgs.length &&
        list.children.length === state.renderedMsgs.length &&
        state.renderedMsgs.every((prevMsg, i) => sameRenderedMessage(prevMsg, filtered[i]));

      const canAppend =
        !sameVisibleList &&
        wasSameThread &&
        state.renderedMode === state.detailMode &&
        state.renderedMetaSig === nextMetaSig &&
        state.renderedMsgs.length > 0 &&
        filtered.length > state.renderedMsgs.length &&
        list.children.length === state.renderedMsgs.length &&
        state.renderedMsgs.every((prevMsg, i) => sameRenderedMessage(prevMsg, filtered[i]));

      if (sameVisibleList) {
        // Hidden tool/meta log writes changed file version without altering visible bubbles; skip DOM rebuild
      } else if (canAppend) {
        const added = filtered.slice(state.renderedMsgs.length);
        const addedRows = added.map(m => buildMessage(m, meta.threadId, meta));
        const animateStart = addedRows.length > 4 ? addedRows.length - 3 : 0;
        const addedBubbles = [];
        const hasUntrackedDraft =
          prevLiveDraftItemIds.length === 0 || prevLiveDraftItemIds.includes("_default");
        let settledFallbackUsed = false;
        let enterOrder = 0;
        for (let i = 0; i < addedRows.length; i++) {
          const row = addedRows[i];
          const msg = added[i];
          const isExactDraftMatch =
            prevLiveVisible &&
            Boolean(msg.itemId && msg.itemId !== "_default" && prevLiveDraftItemIds.includes(msg.itemId));
          const isFallbackDraftMatch =
            prevLiveVisible &&
            !isExactDraftMatch &&
            !settledFallbackUsed &&
            (hasUntrackedDraft || !msg.itemId) &&
            draftMatchesMessage(prevLiveDraft, [], msg);
          if (isExactDraftMatch || isFallbackDraftMatch) {
            if (isFallbackDraftMatch) settledFallbackUsed = true;
            markRowSettling(row);
          } else if (i >= animateStart) {
            markRowEntering(row, enterOrder * 38);
            enterOrder++;
          }
          const b = row.querySelector('.bubble[data-collapsible="1"]');
          if (b) addedBubbles.push(b);
        }
        list.append(...addedRows);
        if (addedBubbles.length) applyBubbleCollapse(addedBubbles, meta.threadId);
        state.renderedMsgs = filtered;
        appendedNew = true;
      } else {
        const prevTid = state.renderedThreadId || meta.threadId;
        for (const det of list.querySelectorAll("details[data-msg-id]")) {
          const key = `${prevTid}:${det.dataset.msgId}`;
          if (det.open) state.openDetails.add(key);
          else state.openDetails.delete(key);
        }
        const activeEl = document.activeElement;
        const focusedExpandId =
          wasSameThread &&
          activeEl instanceof HTMLElement &&
          activeEl.classList.contains("bubble-expand-btn") &&
          list.contains(activeEl)
            ? activeEl.dataset.expandId || null
            : null;

        for (const w of list.querySelectorAll(".bubble-body-wrap")) {
          const cancelAnim = bubbleAnimCleanups.get(w);
          if (cancelAnim) cancelAnim();
        }
        if (!filtered.length) {
          const message = replyElement("div", "empty-state");
          message.append(replyElement("div", "empty-desc", "当前档位暂无可显示的对话消息" +
            (meta.processCount ? "（可切换右上角「默认 / 详细」查看过程说明与工具调用）" : "") + "。"));
          list.replaceChildren(message);
        } else {
          list.replaceChildren(...filtered.map(m => buildMessage(m, meta.threadId, meta)));
          applyBubbleCollapse(list, meta.threadId);
          if (focusedExpandId) {
            for (const btn of list.querySelectorAll(".bubble-expand-btn")) {
              if (btn.dataset.expandId === focusedExpandId && !btn.classList.contains("hidden")) {
                btn.focus({ preventScroll: true });
                break;
              }
            }
          }
        }
        state.renderedMsgs = filtered;
      }
      state.lastListKey = listKey;
      state.renderedThreadId = meta.threadId;
      state.renderedMode = state.detailMode;
      state.renderedMetaSig = nextMetaSig;
    }

    const liveModelSub = $("live-model-sub");
    const nextDraft = String(active.inFlightDraft || "");
    const showLiveBox = status === "running" && (Boolean(nextDraft) || !meta.activeTurnFinalized);
    let liveJustAppeared = false;
    let liveDraftUpdated = false;
    if (showLiveBox) {
      const wasHidden = liveBox.classList.contains("hidden");
      liveBox.classList.remove("hidden");
      if (liveRole) liveRole.textContent = meta.isSubagent ? (meta.agentNickname || "子代理") : "Codex";
      if (wasHidden && wasSameThread) {
        liveJustAppeared = true;
        markRowEntering(liveBox, 0);
      }
      const mSub = "lastModelSub" in meta ? (meta.lastModelSub || "") : (meta.model || "");
      if (liveModelSub) {
        liveModelSub.textContent = mSub;
        liveModelSub.classList.toggle("hidden", !mSub);
      }
      if (!wasHidden && wasSameThread && nextDraft && nextDraft !== prevLiveDraft) {
        liveDraftUpdated = true;
      }
      if (wasHidden || !wasSameThread || nextDraft !== prevLiveDraft) {
        liveDraft.replaceChildren(nextDraft
          ? renderReply(nextDraft, replyActions, true)
          : replyElement("p", "live-placeholder", meta.isSubagent ? "子代理正在执行任务…" : "Codex 正在执行任务…"));
      }
      state.liveVisible = true;
      state.lastLiveDraft = nextDraft;
      state.lastLiveDraftItemIds = Array.isArray(active.inFlightDraftItemIds) ? active.inFlightDraftItemIds : [];
    } else {
      liveBox.classList.add("hidden");
      state.liveVisible = false;
      state.lastLiveDraft = "";
      state.lastLiveDraftItemIds = [];
    }

    if (chatLayoutHidden()) return;
    if (state.stickToBottom) {
      if ((appendedNew || liveJustAppeared || liveDraftUpdated) && !prefersReducedMotion()) {
        scheduleScrollToBottom(true);
      } else if (!state.autoScrolling) {
        scheduleScrollToBottom(false);
      }
    } else if (appendedNew || liveJustAppeared || liveDraftUpdated) {
      syncScrollBtn();
    }
  }

  // ---------- Events ----------
  function syncModeButtons() {
    for (const btn of $("detail-mode").querySelectorAll(".seg-btn")) {
      const on = btn.dataset.mode === state.detailMode;
      btn.classList.toggle("on", on);
      btn.setAttribute("aria-pressed", on ? "true" : "false");
    }
  }
  syncModeButtons();

  $("detail-mode").addEventListener("click", (e) => {
    const btn = e.target.closest(".seg-btn");
    if (!btn || !VALID_MODES.has(btn.dataset.mode)) return;
    cancelAutoScroll();
    state.detailMode = btn.dataset.mode;
    syncModeButtons();
    try {
      localStorage.setItem("codex_panel_detail_mode", state.detailMode);
    } catch {}
    if (state.data) {
      renderSessions(state.sessions, state.data.activeThreadId);
      renderActive(state.data);
    }
  });

  // Topbar drawer triggers (both title button and right-edge tree icon open the same right drawer)
  $("session-trigger").addEventListener("click", () => {
    if (isDrawerPinnedActive()) {
      const id = resolveInitialTreeFocusNodeId();
      if (id) focusTreeNodeById(id, true);
      return;
    }
    if (state.drawerOpen) closeDrawer(false);
    else openDrawer($("session-trigger"));
  });

  $("drawer-toggle-btn").addEventListener("click", () => {
    if (isDrawerPinnedActive()) {
      closeDrawer(true);
    } else if (state.drawerOpen) {
      closeDrawer(true);
    } else {
      openDrawer($("drawer-toggle-btn"));
    }
  });

  $("parent-back-btn").addEventListener("click", () => {
    if (state.activeParentThreadId) {
      selectSession(state.activeParentThreadId, false);
    }
  });

  $("drawer-backdrop").addEventListener("click", () => closeDrawer(true));
  $("drawer-close-btn").addEventListener("click", () => closeDrawer(true));

  $("drawer-pin-btn").addEventListener("click", () => {
    if (!isWideViewport()) return;
    state.drawerPinned = !state.drawerPinned;
    state.drawerOpen = true;
    try {
      localStorage.setItem("codex_panel_drawer_pinned", state.drawerPinned ? "1" : "0");
    } catch {}
    syncDrawerChrome();
  });

  let searchDebounce = 0;
  function notifyQuery(query, immediate = false) {
    if (typeof treeActions.onQueryChange !== "function") return;
    clearTimeout(searchDebounce);
    if (immediate) {
      treeActions.onQueryChange(query);
    } else {
      searchDebounce = setTimeout(() => treeActions.onQueryChange(query), 200);
    }
  }

  $("drawer-search-btn").addEventListener("click", () => {
    state.searchOpen = !state.searchOpen;
    if (!state.searchOpen && state.searchQuery) {
      state.searchQuery = "";
      $("tree-search").value = "";
      renderSessions(state.sessions, state.data?.activeThreadId || "");
      notifyQuery("", true);
    }
    syncDrawerChrome();
    if (state.searchOpen) $("tree-search").focus();
  });

  $("tree-search").addEventListener("input", (e) => {
    state.searchQuery = e.target.value;
    $("tree-search-clear").classList.toggle("hidden", !state.searchQuery);
    renderSessions(state.sessions, state.data?.activeThreadId || "");
    notifyQuery(state.searchQuery, false);
  });

  $("tree-search-clear").addEventListener("click", () => {
    state.searchQuery = "";
    $("tree-search").value = "";
    $("tree-search-clear").classList.add("hidden");
    renderSessions(state.sessions, state.data?.activeThreadId || "");
    notifyQuery("", true);
    $("tree-search").focus();
  });

  $("tree-prev-btn")?.addEventListener("click", () => treeActions.onPrevPage?.());
  $("tree-next-btn")?.addEventListener("click", () => treeActions.onNextPage?.());
  $("tree-active-view")?.addEventListener("click", () => treeActions.onViewChange?.(false));
  $("tree-archive-view")?.addEventListener("click", () => treeActions.onViewChange?.(true));
  for (const id of ["tree-rename-action", "tree-archive-action"]) {
    $(id)?.addEventListener("click", event => runSessionAction(state.selectedActionRootId, event.currentTarget.dataset.action, "toolbar"));
  }
  $("session-action-bar")?.addEventListener("keydown", event => {
    if (event.key !== "F2" || !state.selectedActionRootId) return;
    event.preventDefault();
    runSessionAction(state.selectedActionRootId, "rename", "toolbar");
  });

  function toggleProjectCollapse(projectKey) {
    if (!projectKey) return;
    const isCollapsed = state.collapsedProjects.has(projectKey);
    if (isCollapsed) {
      state.collapsedProjects.delete(projectKey);
      state.userExpandedProjects.add(projectKey);
    } else {
      state.userExpandedProjects.delete(projectKey);
      state.collapsedProjects.add(projectKey);
    }
    renderSessions(state.sessions, state.data?.activeThreadId || "");
  }

  function toggleBranchExpand(rootThreadId) {
    if (!rootThreadId) return;
    const root = state.sessions.find((s) => s.threadId === rootThreadId);
    const subs = state.sessions.filter((s) => s.isSubagent && (s.rootParentThreadId || s.parentThreadId) === rootThreadId);
    const activeId = state.data?.activeThreadId || "";
    const currentlyExpanded = root ? isBranchExpanded(root, subs, activeId, false) : false;
    if (currentlyExpanded) {
      state.userExpandedBranches.delete(rootThreadId);
      state.userCollapsedBranches.add(rootThreadId);
    } else {
      state.userCollapsedBranches.delete(rootThreadId);
      state.userExpandedBranches.add(rootThreadId);
    }
    renderSessions(state.sessions, activeId);
  }

  const sessionTreeEl = $("session-tree");
  sessionTreeEl.addEventListener("focusin", event => {
    const row = event.target.closest?.("[data-thread-id]");
    if (row) selectActionRoot(row.dataset.threadId);
  });
  sessionTreeEl.addEventListener("click", (e) => {
    const shortcut = e.target.closest("[data-row-action]");
    if (shortcut) {
      runSessionAction(shortcut.dataset.actionRoot, shortcut.dataset.rowAction, "shortcut");
      return;
    }
    const branchBtn = e.target.closest("[data-toggle-branch]");
    if (branchBtn) {
      e.stopPropagation();
      toggleBranchExpand(branchBtn.dataset.toggleBranch);
      return;
    }
    const projBtn = e.target.closest("[data-toggle-project]");
    if (projBtn) {
      state.focusedTreeNodeId = projBtn.dataset.nodeId || "";
      toggleProjectCollapse(projBtn.dataset.toggleProject);
      return;
    }
    const selBtn = e.target.closest("[data-thread-id]");
    if (selBtn) {
      state.focusedTreeNodeId = selBtn.dataset.nodeId || "";
      selectSession(selBtn.dataset.threadId, true);
    }
  });

  // WAI-ARIA tree keyboard navigation
  sessionTreeEl.addEventListener("keydown", (e) => {
    if (e.target.closest?.("[data-row-action]")) return;
    const nodes = state.visibleTreeNodes;
    if (!nodes.length) return;
    const curNodeId = document.activeElement?.closest?.("[data-node-id]")?.dataset.nodeId || state.focusedTreeNodeId;
    const idx = Math.max(0, nodes.findIndex((n) => n.nodeId === curNodeId));
    const node = nodes[idx];
    if (!node) return;

    if (e.key === "F2" && node.kind === "root") {
      e.preventDefault();
      runSessionAction(node.threadId, "rename", "tree");
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      focusTreeNodeById(nodes[Math.min(nodes.length - 1, idx + 1)].nodeId, true);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      focusTreeNodeById(nodes[Math.max(0, idx - 1)].nodeId, true);
    } else if (e.key === "Home") {
      e.preventDefault();
      focusTreeNodeById(nodes[0].nodeId, true);
    } else if (e.key === "End") {
      e.preventDefault();
      focusTreeNodeById(nodes[nodes.length - 1].nodeId, true);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (node.kind === "project") {
        toggleProjectCollapse(node.projectKey);
        focusTreeNodeById(node.nodeId, false);
      } else if (node.threadId) {
        selectSession(node.threadId, true);
      }
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      if (node.kind === "project") {
        if (!node.expanded) {
          toggleProjectCollapse(node.projectKey);
          focusTreeNodeById(node.nodeId, false);
        } else if (idx + 1 < nodes.length && nodes[idx + 1].parentNodeId === node.nodeId) {
          focusTreeNodeById(nodes[idx + 1].nodeId, true);
        }
      } else if (node.kind === "root" && node.hasChildren) {
        if (!node.expanded) {
          toggleBranchExpand(node.threadId);
          focusTreeNodeById(node.nodeId, false);
        } else if (idx + 1 < nodes.length && nodes[idx + 1].parentNodeId === node.nodeId) {
          focusTreeNodeById(nodes[idx + 1].nodeId, true);
        }
      }
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      if (node.kind === "project" && node.expanded) {
        toggleProjectCollapse(node.projectKey);
        focusTreeNodeById(node.nodeId, false);
      } else if (node.kind === "root" && node.hasChildren && node.expanded) {
        toggleBranchExpand(node.threadId);
        focusTreeNodeById(node.nodeId, false);
      } else if (node.parentNodeId) {
        focusTreeNodeById(node.parentNodeId, true);
      }
    }
  });

  // Modal focus trap & Esc close inside right drawer
  const sessionDrawerEl = $("session-drawer");
  sessionDrawerEl.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (state.searchOpen && document.activeElement === $("tree-search") && state.searchQuery) {
        e.preventDefault();
        state.searchQuery = "";
        $("tree-search").value = "";
        $("tree-search-clear").classList.add("hidden");
        renderSessions(state.sessions, state.data?.activeThreadId || "");
        notifyQuery("", true);
        return;
      }
      if (!isDrawerPinnedActive() && state.drawerOpen) {
        e.preventDefault();
        closeDrawer(true);
      }
      return;
    }
    if (e.key === "Tab" && state.drawerOpen && !isDrawerPinnedActive()) {
      const focusables = getDrawerFocusableEls();
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && (document.activeElement === first || !sessionDrawerEl.contains(document.activeElement))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (document.activeElement === last || !sessionDrawerEl.contains(document.activeElement))) {
        e.preventDefault();
        first.focus();
      }
    }
  });

  // Handle viewport crossing 720px threshold smoothly with focus safety
  window.addEventListener("resize", () => {
    const nowWide = isWideViewport();
    if (nowWide === state.lastWide) return;
    const hadDrawerFocus = sessionDrawerEl.contains(document.activeElement);
    const wasPinned = state.lastWide && state.drawerPinned;
    state.lastWide = nowWide;
    if (!nowWide && wasPinned) {
      // Shrank below 720px while pinned -> close overlay gracefully instead of trapping screen
      state.drawerOpen = false;
      setModalBackgroundInert(false);
      if (hadDrawerFocus) {
        const toggleBtn = $("drawer-toggle-btn");
        if (isRestoreTargetUsable(toggleBtn)) toggleBtn.focus({ preventScroll: true });
        else document.activeElement?.blur?.();
      }
      syncDrawerChrome();
      return;
    }
    syncDrawerChrome();
    if (hadDrawerFocus && isDrawerVisible() && state.focusedTreeNodeId) {
      focusTreeNodeById(state.focusedTreeNodeId, false);
    }
  });

  $("refresh-btn").addEventListener("click", refresh);

  const scroller = $("chat-scroll");
  const scrollBtn = $("scroll-bottom-btn");
  const chatList = $("chat-list");

  function cancelAutoScroll() {
    if (state.pendingScrollRaf) {
      cancelAnimationFrame(state.pendingScrollRaf);
      state.pendingScrollRaf = 0;
    }
    if (state.autoScrollRaf) {
      cancelAnimationFrame(state.autoScrollRaf);
      state.autoScrollRaf = 0;
    }
    state.autoScrolling = false;
  }

  function scheduleScrollToBottom(smooth) {
    if (state.pendingScrollRaf) {
      cancelAnimationFrame(state.pendingScrollRaf);
      state.pendingScrollRaf = 0;
    }
    state.pendingScrollRaf = requestAnimationFrame(() => {
      state.pendingScrollRaf = 0;
      if (!state.stickToBottom || chatLayoutHidden()) return;
      if (smooth) {
        smoothScrollToBottom();
      } else if (!state.autoScrolling) {
        scroller.scrollTop = scroller.scrollHeight;
        syncScrollBtn();
      }
    });
  }

  function syncScrollBtn() {
    if (state.autoScrolling || chatLayoutHidden()) return;
    const dist = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    state.stickToBottom = dist < 48;
    scrollBtn.classList.toggle("hidden", state.stickToBottom);
  }

  function smoothScrollToBottom(durationMs = 320) {
    cancelAutoScroll();
    if (chatLayoutHidden()) return;
    const startTop = scroller.scrollTop;
    const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    if (prefersReducedMotion() || Math.abs(maxTop - startTop) < 2) {
      scroller.scrollTop = maxTop;
      syncScrollBtn();
      return;
    }
    state.autoScrolling = true;
    state.stickToBottom = true;
    scrollBtn.classList.add("hidden");
    const t0 = performance.now();
    const step = (now) => {
      if (!state.autoScrolling) return;
      if (chatLayoutHidden()) {
        cancelAutoScroll();
        return;
      }
      const target = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      const t = Math.min(1, (now - t0) / durationMs);
      const eased = 1 - Math.pow(1 - t, 4);
      scroller.scrollTop = startTop + (target - startTop) * eased;
      if (t < 1) {
        state.autoScrollRaf = requestAnimationFrame(step);
      } else {
        state.autoScrollRaf = 0;
        state.autoScrolling = false;
        scroller.scrollTop = scroller.scrollHeight;
        syncScrollBtn();
      }
    };
    state.autoScrollRaf = requestAnimationFrame(step);
  }

  const onUserScrollInterrupt = () => {
    state.userScrollGen += 1;
    if (state.autoScrolling || state.pendingScrollRaf) {
      cancelAutoScroll();
      syncScrollBtn();
    }
  };
  scroller.addEventListener("wheel", onUserScrollInterrupt, { passive: true });
  scroller.addEventListener("touchstart", onUserScrollInterrupt, { passive: true });
  scroller.addEventListener("pointerdown", onUserScrollInterrupt, { passive: true });
  document.addEventListener("keydown", (e) => {
    if ($("thread").hidden) return;
    if (state.drawerOpen && !isDrawerPinnedActive()) return;
    if (sessionDrawerEl.contains(e.target)) return;
    if (e.key === " " && e.target instanceof HTMLElement && e.target.closest("button, summary, select, input, textarea")) {
      return;
    }
    if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(e.key)) {
      onUserScrollInterrupt();
    }
  });

  scroller.addEventListener("scroll", syncScrollBtn);
  scrollBtn.addEventListener("click", () => {
    smoothScrollToBottom(280);
  });

  function anchorAfterCollapse(bubble, btn) {
    if (chatLayoutHidden()) return;
    const bRect = bubble.getBoundingClientRect();
    const sRect = scroller.getBoundingClientRect();
    if (bRect.top < sRect.top) {
      scroller.scrollTop += bRect.top - sRect.top - 12;
    }
    const btnRect = btn.getBoundingClientRect();
    if (btnRect.bottom > sRect.bottom) {
      scroller.scrollTop += btnRect.bottom - sRect.bottom + 12;
    }
  }

  function animateBubbleToggle(bubble, wrap, body, btn, nextExpanded) {
    const startH = Math.round(wrap.getBoundingClientRect().height);
    const prevCancel = bubbleAnimCleanups.get(wrap);
    if (prevCancel) prevCancel();

    if (prefersReducedMotion()) {
      wrap.classList.toggle("is-collapsed", !nextExpanded);
      if (!nextExpanded) anchorAfterCollapse(bubble, btn);
      syncScrollBtn();
      return;
    }

    const scrollGenAtStart = state.userScrollGen;
    const targetH = nextExpanded ? body.scrollHeight : COLLAPSE_MAX_PX;
    const dur = Math.min(320, Math.max(190, Math.round(175 + Math.abs(targetH - startH) / 14)));

    wrap.style.maxHeight = `${startH}px`;
    wrap.classList.add("is-animating");
    wrap.classList.toggle("is-collapsed", !nextExpanded);
    wrap.style.transitionDuration = `${dur}ms`;
    void wrap.offsetHeight;
    wrap.style.maxHeight = `${targetH}px`;

    let done = false;
    let fallbackTimer = 0;
    const cleanup = (isComplete = false) => {
      if (done) return;
      done = true;
      clearTimeout(fallbackTimer);
      wrap.removeEventListener("transitionend", onEnd);
      bubbleAnimCleanups.delete(wrap);
      wrap.classList.remove("is-animating");
      wrap.style.maxHeight = "";
      wrap.style.transitionDuration = "";
      if (isComplete && bubble.isConnected && chatList.contains(bubble)) {
        if (!nextExpanded && state.userScrollGen === scrollGenAtStart) {
          anchorAfterCollapse(bubble, btn);
        }
        syncScrollBtn();
      }
    };
    const onEnd = (ev) => {
      if (ev.target === wrap && ev.propertyName === "max-height") cleanup(true);
    };
    wrap.addEventListener("transitionend", onEnd);
    fallbackTimer = setTimeout(() => cleanup(true), dur + 80);
    bubbleAnimCleanups.set(wrap, () => cleanup(false));
  }

  chatList.addEventListener("focusin", event => {
    const wrap = event.target.closest(".bubble-body-wrap.is-collapsed");
    if (wrap && event.target.getBoundingClientRect().bottom > wrap.getBoundingClientRect().top + COLLAPSE_MAX_PX) {
      wrap.nextElementSibling.click();
    }
  });

  chatList.addEventListener("click", (e) => {
    const btn = e.target.closest(".bubble-expand-btn");
    if (!btn) return;
    const bubble = btn.closest('.bubble[data-collapsible="1"]');
    const wrap = bubble?.querySelector(".bubble-body-wrap");
    const body = wrap?.querySelector(".bubble-body");
    const tid = state.renderedThreadId;
    if (!bubble || !wrap || !body || !tid) return;

    const key = `${tid}:${bubble.dataset.bubbleId}`;
    const nextExpanded = !state.expandedBubbles.has(key);
    if (nextExpanded) {
      state.expandedBubbles.add(key);
      if (state.expandedBubbles.size > 500) {
        const oldest = state.expandedBubbles.keys().next().value;
        state.expandedBubbles.delete(oldest);
      }
    } else {
      state.expandedBubbles.delete(key);
    }

    cancelAutoScroll();
    setExpandButtonState(btn, nextExpanded);
    animateBubbleToggle(bubble, wrap, body, btn, nextExpanded);
  });

  function syncChatLayout() {
    if (!state.renderedThreadId) return;
    const wasSticking = state.stickToBottom;
    if (bubbleMeasurePending) applyBubbleCollapse(chatList, state.renderedThreadId);
    if (chatLayoutHidden()) return;
    if (wasSticking) {
      cancelAutoScroll();
      scroller.scrollTop = scroller.scrollHeight;
    }
    syncScrollBtn();
  }

  let lastW = 0;
  let lastH = 0;
  let resizeRaf = 0;
  if (typeof ResizeObserver === "function") {
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      const w = Math.round(rect?.width || 0);
      const h = Math.round(rect?.height || 0);
      if (!w || !h) {
        bubbleMeasurePending = true;
        lastW = lastH = 0;
        if (resizeRaf) cancelAnimationFrame(resizeRaf);
        resizeRaf = 0;
        return;
      }
      if (w === lastW && h === lastH && !bubbleMeasurePending) return;
      if (w !== lastW) bubbleMeasurePending = true;
      lastW = w;
      lastH = h;
      if (resizeRaf) return;
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = 0;
        syncChatLayout();
      });
    });
    ro.observe(scroller);
  }

  syncDrawerChrome();

  function renderPager(payload) {
    const pager = $("tree-pager");
    if (!pager) return;
    const show = Boolean(payload && (payload.hasPrevRoots || payload.hasMoreRoots));
    pager.classList.toggle("hidden", !show);
    if (!show) return;
    const prevBtn = $("tree-prev-btn");
    const nextBtn = $("tree-next-btn");
    const info = $("tree-page-info");
    if (prevBtn) prevBtn.disabled = !payload.hasPrevRoots;
    if (nextBtn) nextBtn.disabled = !payload.hasMoreRoots;
    if (info) info.textContent = `第 ${payload.currentPage || 1}/${payload.totalPages || 1} 页`;
  }

  function render(payload, reset = false, { closeDrawerOnHome = false } = {}) {
    state.data = reset ? null : payload;
    state.selectedThreadId = payload.activeThreadId || "";
    if (reset) {
      state.selectedActionRootId = "";
      if (resizeRaf) cancelAnimationFrame(resizeRaf);
      resizeRaf = lastW = lastH = 0;
      bubbleMeasurePending = false;
      state.stickToBottom = true;
      clearTimeout(searchDebounce);
      state.drawerOpen = state.searchOpen = false;
      state.lastDrawerOpener = null;
      state.searchQuery = $("tree-search").value = "";
      $("tree-search-clear")?.classList.add("hidden");
      for (const keys of [state.collapsedProjects, state.userExpandedProjects, state.userExpandedBranches,
        state.userCollapsedBranches, state.openDetails, state.expandedBubbles]) keys.clear();
    } else if (closeDrawerOnHome && state.drawerOpen && !state.drawerPinned) {
      state.drawerOpen = false;
      state.lastDrawerOpener = null;
    }
    if (!isDrawerVisible()) {
      setModalBackgroundInert(false);
      if (sessionDrawerEl?.contains?.(document.activeElement)) {
        const noticeEl = $("panel-notice");
        if (noticeEl && !noticeEl.hidden && typeof noticeEl.focus === "function") {
          noticeEl.focus({ preventScroll: true });
        } else {
          document.activeElement?.blur?.();
        }
      }
    }
    syncDrawerChrome();
    renderSessions(payload.sessions, payload.activeThreadId);
    renderPager(reset ? null : payload);
    renderActive(payload);
  }

  render.refreshLayout = (force = false) => {
    if (force) bubbleMeasurePending = true;
    if (bubbleMeasurePending) syncChatLayout();
  };
  render.openSessions = () => openDrawer($("drawer-toggle-btn"));
  render.restoreSessionActionFocus = ({ threadId, action, surface }) => {
    syncDrawerChrome();
    if (!isDrawerVisible() || $("thread")?.hidden) {
      const opener = [$("session-history"), $("drawer-toggle-btn"), $("back")].find(isRestoreTargetUsable);
      opener?.focus({ preventScroll: true });
      return;
    }
    const root = actionRoot(threadId);
    if (root) {
      selectActionRoot(threadId);
      if (surface === "toolbar") {
        $(action === "rename" ? "tree-rename-action" : "tree-archive-action")?.focus({ preventScroll: true });
        return;
      }
      if (surface === "shortcut") {
        const shortcut = [...sessionTreeEl.querySelectorAll("[data-row-action]")].find(node =>
          node.dataset.actionRoot === threadId && node.dataset.rowAction === action);
        if (isRestoreTargetUsable(shortcut)) {
          shortcut.focus({ preventScroll: true });
          if (document.activeElement === shortcut) return;
        }
      }
      const node = state.visibleTreeNodes.find(row => row.kind === "root" && row.threadId === threadId);
      if (node && focusTreeNodeById(node.nodeId, false)) return;
    }
    $(state.data?.archivedView ? "tree-archive-view" : "tree-active-view")?.focus({ preventScroll: true });
  };
  render.closeTransientDrawer = () => {
    if (!state.drawerOpen) return;
    state.drawerOpen = false;
    state.lastDrawerOpener = null;
    setModalBackgroundInert(false);
    if (sessionDrawerEl?.contains?.(document.activeElement)) {
      document.activeElement?.blur?.();
    }
    syncDrawerChrome();
  };
  return render;
}
