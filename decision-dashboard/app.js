import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const app = new App(
  {
    name: 'opl-flow-decision-dashboard',
    version: typeof __OPL_FLOW_VERSION__ === 'string' ? __OPL_FLOW_VERSION__ : '0.1.104',
  },
  { tools: { listChanged: false } },
  { strict: true },
);

const root = document.getElementById('app');

const ICONS = {
  chevron:
    '<svg class="disclosure-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>',
  plus:
    '<svg class="btn-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" aria-hidden="true"><path d="M8 3.25v9.5M3.25 8h9.5"/></svg>',
  step:
    '<svg class="btn-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 3.5l6 4.5-6 4.5V3.5z"/><path d="M12.25 4v8"/></svg>',
  play:
    '<svg class="btn-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="5.75"/><path d="M6.75 5.75L10.5 8l-3.75 2.25V5.75z"/></svg>',
  stop:
    '<svg class="btn-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="5.75"/><rect x="6" y="6" width="4" height="4" rx="0.6" fill="currentColor"/></svg>',
  refresh:
    '<svg class="btn-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.25 8a5.25 5.25 0 1 1-1.3-3.46"/><path d="M13.25 2.75v2.5h-2.5"/></svg>',
  expand:
    '<svg class="btn-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.75 2.75h3.5v3.5M13.25 2.75L9.25 6.75M6.25 13.25h-3.5v-3.5M2.75 13.25l4-4"/></svg>',
  collapse:
    '<svg class="btn-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.25 6.25h-3.5v-3.5M9.75 6.25l4-4M2.75 9.75h3.5v3.5M6.25 9.75l-4 4"/></svg>',
};

const VIEW_TABS = [
  { id: 'attention', label: '待我处理' },
  { id: 'objectives', label: '长期目标' },
  { id: 'sessions', label: '本机对话' },
  { id: 'fleet', label: '算力池' },
  { id: 'events', label: '事件队列' },
];

const LEGACY_TAB_MAP = {
  needs_action: 'attention',
  safe_to_archive: 'attention',
  active_objectives: 'objectives',
  blocked: 'objectives',
  backlog: 'objectives',
  active_sessions: 'sessions',
  fleet_nodes: 'fleet',
  pending_events: 'events',
};

const state = {
  payload: null,
  focus: {},
  activeTab: '',
  selectedId: '',
  busy: false,
  bannerText: '',
  bannerError: false,
  composeOpen: false,
  objectiveId: '',
  sessionRef: '',
  newTitle: '',
  newMessage: '',
  newMode: 'active',
  newExecutor: '',
  newNow: false,
  serviceBridge: 'auto',
  approverName: 'owner',
  sessionScope: 'running',
  sessionScopeInitialized: false,
  sessionCarrier: 'all',
  showSubagents: false,
  sessionSearch: '',
  fleetScope: 'all',
  fleetSearch: '',
  dialogMode: null,
  dialogTarget: null,
};

let readGeneration = 0;

function record(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function listOf(value) {
  return Array.isArray(value) ? value.filter((item) => item && typeof item === 'object') : [];
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[ch]);
}

function instanceArg() {
  return state.focus.instance_path ? { instance_path: state.focus.instance_path } : {};
}

function dashboardArg() {
  return {
    ...instanceArg(),
    ...(state.focus.host_carrier ? { host_carrier: state.focus.host_carrier } : {}),
  };
}

function hostNavigationButton(entry, { isSession = false } = {}) {
  const mode = entry.jump_mode;
  const payload = {
    schema: 'opl_flow_host_navigation_intent.v1',
    jump_mode: mode || 'external_focus_only',
    execution_carrier: isSession ? entry.carrier || null : entry.execution_carrier || null,
    bead_id: isSession ? entry.bound_bead_id || null : entry.bead_id || null,
    session_ref: isSession ? entry.session_ref || null : entry.bound_session_ref || null,
    session_id: entry.session_id || null,
    thread_id: entry.thread_id || null,
    workspace_path: entry.workspace_path || null,
  };
  const encoded = escapeHtml(JSON.stringify(payload));
  if (mode === 'native_switch' && (entry.thread_id || entry.session_id)) {
    return `<button class="dsh-button" type="button" data-host-navigate="${encoded}" ${state.busy ? 'disabled' : ''}>切换原生会话</button>`;
  }
  if (mode === 'launch_new' && entry.workspace_path) {
    return `<button class="dsh-button" type="button" data-host-navigate="${encoded}" ${state.busy ? 'disabled' : ''}>新建工作区会话</button>`;
  }
  return '';
}

function emitHostNavigationIntent(intent) {
  try {
    window.parent?.postMessage(
      {
        type: 'opl_flow.host_navigate',
        ...intent,
      },
      '*',
    );
  } catch {
    // standalone browser preview without parent frame
  }
  if (app.getHostCapabilities?.()?.updateModelContext) {
    const targetDesc =
      intent.jump_mode === 'native_switch'
        ? `切换至原生会话 ${intent.thread_id || intent.session_id || ''}`
        : `在工作区 ${intent.workspace_path || ''} 新建会话`;
    app
      .updateModelContext({
        content: [{ type: 'text', text: `请求宿主执行跳转：${targetDesc}` }],
        structuredContent: { host_navigation_intent: intent },
      })
      .catch(() => {});
  }
  setBanner(
    intent.jump_mode === 'native_switch'
      ? `已向宿主请求切换原生会话（${intent.thread_id || intent.session_id || intent.bead_id || ''}）。`
      : `已向宿主请求新建会话（${intent.workspace_path || intent.bead_id || ''}）。`,
    false,
  );
  render();
}

function applyHostContext(context) {
  if (context?.theme) applyDocumentTheme(context.theme);
  document.body.toggleAttribute(
    'data-ds-dark-theme',
    document.documentElement.dataset.theme === 'dark',
  );
  if (context?.styles?.variables) applyHostStyleVariables(context.styles.variables);
  if (context?.styles?.css?.fonts) applyHostFonts(context.styles.css.fonts);
  if (context?.locale) document.documentElement.lang = context.locale;
  if (context?.displayMode) document.documentElement.dataset.displayMode = context.displayMode;
}

function setBanner(text, isError = false) {
  state.bannerText = text;
  state.bannerError = isError;
}

function dashboardData() {
  const envelope = record(state.payload);
  const result = record(envelope.data);
  const data = record(result.data);
  return { result, data };
}

function carrierLabel(carrier) {
  if (carrier === 'codex') return 'Codex';
  if (carrier === 'antigravity') return 'AntiGravity';
  if (carrier === 'dsh') return 'OPL DSH';
  return '自动分配';
}

function bridgeLabel(bridge) {
  if (bridge === 'auto') return '全载体';
  if (bridge === 'codex') return 'Codex';
  if (bridge === 'antigravity') return 'AntiGravity';
  if (bridge === 'dsh') return 'OPL DSH';
  if (bridge === 'custom') return '自定义';
  return '全载体';
}

function formatStatusLabel(status) {
  const s = String(status || '').toLowerCase();
  if (s === 'active' || s === 'busy' || s === 'running') return '运行中';
  if (s === 'admitted') return '已准入';
  if (s === 'checkpointed') return '已存检查点';
  if (s === 'idle') return '空闲';
  if (s === 'error' || s === 'failed') return '异常';
  if (s === 'deferred') return '已冻结';
  if (s === 'in_progress') return '推进中';
  if (s === 'open') return '待处理';
  if (s === 'blocked') return '已阻塞';
  if (s === 'closed') return '待归档';
  if (s === 'pending') return '待调度';
  if (s === 'claimed') return '调度中';
  if (s === 'acked') return '已确认';
  if (s === 'failed_retryable') return '待重试';
  if (s === 'dead_letter') return '已搁置';
  return String(status || '—');
}

function formatEventTypeLabel(eventType) {
  const t = String(eventType || '').toLowerCase();
  const map = {
    human_intake: '新任务投递',
    human_comment: '人工拍板回复',
    worker_callback: '执行体回调',
    review_due: '到期巡检',
    external_unblocked: '外部阻塞解除',
    owner_drift: '归属状态漂移',
    executor_lost: '执行体失联',
    write_set_conflict: '写集并发冲突',
  };
  return map[t] || '控制事件';
}

function formatWorkloadLabel(workload) {
  const w = String(workload || '').toLowerCase();
  if (w === 'job') return '批处理任务';
  if (w === 'interactive') return '交互式会话';
  if (w === 'service') return '常驻服务';
  return workload || '批处理任务';
}

function formatAdapterLabel(adapter) {
  const a = String(adapter || '').toLowerCase();
  if (a === 'ssh-session' || a === 'ssh') return 'SSH 远程调度';
  if (a === 'lease-only') return '仅锁定租约';
  if (a === 'local-codex') return '本机 Codex';
  if (a === 'remote-codex') return '远端 Codex';
  if (a === 'local-antigravity') return '本机 AntiGravity';
  if (a === 'local-dsh') return '本机 OPL DSH';
  return adapter || '远程调度';
}

function formatPhaseLabel(phase) {
  const p = String(phase || '').toLowerCase();
  if (p === 'executing' || p === 'running') return '执行中';
  if (p === 'interruptible') return '可抢占阶段';
  if (p === 'critical') return '关键临界区';
  if (p === 'preparing' || p === 'admitted') return '准备中';
  return phase || '执行中';
}

function formatBlockerText(blocker) {
  if (!blocker) return '';
  if (blocker === 'user_directed_freeze') return '用户已冻结，等待手动恢复';
  return String(blocker);
}

function formatRelativeTime(iso) {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return String(iso);
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return `${Math.floor(diffSec / 86400)} 天前`;
}

function formatBalancedSeconds(totalSeconds) {
  const sec = Math.max(0, Math.round(Number(totalSeconds) || 0));
  const hours = Math.floor(sec / 3600);
  const minutes = Math.floor((sec % 3600) / 60);
  const seconds = sec % 60;
  const parts = {};
  if (hours > 0) parts.hours = hours;
  if (minutes > 0) parts.minutes = minutes;
  if (seconds > 0 || (!hours && !minutes)) parts.seconds = seconds;
  if (typeof Intl !== 'undefined' && typeof Intl.DurationFormat === 'function') {
    try {
      return new Intl.DurationFormat('zh-CN', { style: 'narrow' }).format(parts);
    } catch {
      // Fallback below
    }
  }
  const chunks = [];
  if (parts.hours) chunks.push(`${parts.hours}小时`);
  if (parts.minutes) chunks.push(`${parts.minutes}分钟`);
  if (parts.seconds !== undefined) chunks.push(`${parts.seconds}秒`);
  return chunks.join('') || '0秒';
}

function formatDurationMs(ms) {
  const num = Number(ms);
  if (!Number.isFinite(num) || num < 0) return '—';
  if (num < 1000) return `${Math.round(num)}ms`;
  return formatBalancedSeconds(Math.round(num / 1000));
}

function isSubagentSession(sess) {
  return Boolean(sess?.is_subagent) || sess?.surface === 'subagent';
}

function extractSessions(data, inbox) {
  const inInbox = listOf(inbox.active_sessions);
  if (inInbox.length) return inInbox;
  return listOf(record(data.active_sessions).sessions);
}

function extractOccupants(data, inbox) {
  const inInbox = listOf(inbox.active_workspace_occupants);
  if (inInbox.length) return inInbox;
  return listOf(record(data.active_sessions).active_workspace_occupants);
}

function summarizeWorkspaces(occupants) {
  const counts = new Map();
  for (const occ of occupants) {
    const label = String(occ.workspace_label || '').trim();
    if (!label) continue;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const collisions = [];
  for (const [workspace, count] of counts.entries()) {
    if (count >= 2) collisions.push({ workspace, count });
  }
  return { uniqueCount: counts.size, collisions };
}

function normalizeFocusTab(tab) {
  if (!tab) return '';
  if (VIEW_TABS.some((t) => t.id === tab)) return tab;
  return LEGACY_TAB_MAP[tab] || '';
}

function chooseDefaultTab(counts) {
  const requested = normalizeFocusTab(state.focus.tab);
  if (requested) return requested;
  if (Number(counts.needs_action || 0) + Number(counts.safe_to_archive || 0) > 0) return 'attention';
  if (Number(counts.active_objectives || 0) + Number(counts.blocked || 0) > 0) return 'objectives';
  if (Number(counts.pending_events || 0) > 0) return 'events';
  if (Number(counts.active_sessions || 0) > 0) return 'sessions';
  return Number(counts.backlog || 0) > 0 ? 'objectives' : 'attention';
}

function filterSessions(sessions) {
  const q = String(state.sessionSearch || '').trim().toLowerCase();
  return sessions.filter((sess) => {
    if (!state.showSubagents && isSubagentSession(sess)) return false;
    if (state.sessionCarrier !== 'all' && sess.carrier !== state.sessionCarrier) return false;
    if (state.sessionScope === 'running' && sess.status !== 'active' && sess.status !== 'busy') return false;
    if (!q) return true;
    const hay = [
      sess.title,
      sess.model_label,
      sess.workspace_label,
      sess.carrier,
      sess.session_ref,
      sess.bound_bead_id,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return hay.includes(q);
  });
}

function findEntryById(inbox, sessions, activeTab, selectedId) {
  if (!selectedId) return null;
  if (activeTab === 'sessions') return sessions.find((s) => s.session_ref === selectedId) || null;
  if (activeTab === 'events') return listOf(inbox.pending_events).find((e) => e.event_id === selectedId) || null;
  const allBeads = [
    ...listOf(inbox.needs_action),
    ...listOf(inbox.safe_to_archive),
    ...listOf(inbox.active_objectives),
    ...listOf(inbox.blocked),
    ...listOf(inbox.backlog),
  ];
  return allBeads.find((b) => b.bead_id === selectedId) || null;
}

function syncModelContext(data, inbox, sessions, activeTab) {
  if (!app.getHostCapabilities?.()?.updateModelContext) return;
  const selectedEntry = findEntryById(inbox, sessions, activeTab, state.selectedId);
  const isBeadTab = activeTab === 'attention' || activeTab === 'objectives';
  const fleet = record(data.fleet);
  const fleetCounts = record(fleet.counts);
  const navigation = {
    ...instanceArg(),
    tab: activeTab,
    ...(selectedEntry && isBeadTab && selectedEntry.bead_id ? { bead_id: selectedEntry.bead_id } : {}),
  };
  const label =
    activeTab === 'fleet'
      ? `正在查看 OPL Flow 算力池（${Number(fleetCounts.total_nodes || 0)} 节点，执行中 ${Number(fleetCounts.active_leases || 0)}）`
      : selectedEntry
        ? activeTab === 'events'
          ? `正在查看待处理事件 ${selectedEntry.event_id}`
          : activeTab === 'sessions'
            ? `正在查看本机对话 ${selectedEntry.title || selectedEntry.session_ref}（${selectedEntry.model_label || selectedEntry.carrier || ''}）`
            : `正在查看 OPL Flow 目标 ${selectedEntry.bead_id}（${selectedEntry.title || ''}）`
        : `正在查看 OPL Flow 总控（${VIEW_TABS.find((t) => t.id === activeTab)?.label || activeTab}）`;
  app
    .updateModelContext({
      content: [{ type: 'text', text: label }],
      structuredContent: {
        navigation,
        instance_name: data.instance_name || null,
        active_tab: activeTab,
        selected_bead_id: isBeadTab ? selectedEntry?.bead_id || null : null,
      },
    })
    .catch(() => {});
}

async function callServer(name, args) {
  const result = await app.callServerTool({ name, arguments: args });
  if (result.isError) {
    throw new Error(
      record(result.structuredContent?.error).message ||
        result.content?.find((part) => part.type === 'text')?.text ||
        '操作未完成，请刷新后重试。',
    );
  }
  return result.structuredContent || {};
}

async function refresh(bannerOnSuccess = '') {
  const generation = ++readGeneration;
  setBanner('正在同步总账与本机状态…', false);
  render();
  try {
    const isBeadTab = state.activeTab === 'attention' || state.activeTab === 'objectives';
    const payload = await callServer('open_opl_flow_dashboard', {
      ...dashboardArg(),
      ...(state.activeTab ? { tab: state.activeTab } : {}),
      ...(state.selectedId && isBeadTab ? { bead_id: state.selectedId } : {}),
    });
    if (generation !== readGeneration) return;
    applyPayload(payload);
    setBanner(bannerOnSuccess, false);
    render();
  } catch (error) {
    if (generation !== readGeneration) return;
    setBanner(error?.message || '读取 OPL Flow 状态失败。', true);
    render();
  }
}

function applyPayload(payload) {
  const next = record(payload);
  state.payload = next;
  state.focus = record(next.focus);
  const { data } = dashboardData();
  const counts = record(data.counts);
  const inbox = record(data.inbox);
  const sessions = extractSessions(data, inbox);

  if (!state.activeTab || !VIEW_TABS.some((t) => t.id === state.activeTab)) {
    state.activeTab = chooseDefaultTab(counts);
  }
  if (!state.sessionScopeInitialized) {
    state.sessionScopeInitialized = true;
    const hasRunningPrimary = sessions.some(
      (s) => (s.status === 'active' || s.status === 'busy') && !isSubagentSession(s),
    );
    if (!hasRunningPrimary) state.sessionScope = 'all';
  }
  if (state.focus.bead_id) {
    const bid = String(state.focus.bead_id);
    if ([...listOf(inbox.needs_action), ...listOf(inbox.safe_to_archive)].some((i) => i.bead_id === bid)) {
      state.activeTab = 'attention';
      state.selectedId = bid;
    } else if ([...listOf(inbox.active_objectives), ...listOf(inbox.blocked), ...listOf(inbox.backlog)].some((i) => i.bead_id === bid)) {
      state.activeTab = 'objectives';
      state.selectedId = bid;
    }
  }
}

function renderObjectiveRow(entry, isArchiveCandidate) {
  const remaining = Array.isArray(entry.remaining) ? entry.remaining : [];
  const blockerText = formatBlockerText(entry.first_blocker);
  const statusText = formatStatusLabel(entry.status || entry.category);
  const statusTone =
    entry.category === 'needs_action' || entry.category === 'blocked'
      ? 'warn'
      : entry.status === 'in_progress'
        ? 'running'
        : isArchiveCandidate
          ? 'accent'
          : '';
  const carrier = entry.execution_carrier ? carrierLabel(entry.execution_carrier) : '';
  const selected = state.selectedId === entry.bead_id;
  return `<div class="row" data-row-id="${escapeHtml(entry.bead_id)}" data-selected="${selected ? 'true' : 'false'}">
    <div class="row-main">
      <div class="row-title">
        <span class="pill" ${statusTone ? `data-tone="${statusTone}"` : ''}>${statusTone === 'running' ? '<span class="dot" aria-hidden="true"></span>' : ''}<span>${escapeHtml(statusText)}</span></span>
        <strong>${escapeHtml(entry.title || entry.bead_id)}</strong>
        <code class="inline-code">${escapeHtml(entry.bead_id)}</code>
        ${carrier ? `<span class="pill">${escapeHtml(carrier)}</span>` : ''}
      </div>
      ${
        blockerText || entry.next_action
          ? `<div class="row-meta">${blockerText ? `<span>阻塞原因：${escapeHtml(blockerText)}</span>` : ''}${blockerText && entry.next_action ? ' · ' : ''}${entry.next_action ? `<span>下一步：${escapeHtml(entry.next_action)}</span>` : ''}</div>`
          : ''
      }
      ${
        remaining.length > 0
          ? `<details class="row-details"><summary>${ICONS.chevron}<span>剩余步骤（${remaining.length} 项）</span></summary><ul>${remaining.map((r) => `<li>${escapeHtml(r)}</li>`).join('')}</ul></details>`
          : ''
      }
    </div>
    <div class="row-actions">
      ${hostNavigationButton(entry, { isSession: false })}
      ${
        isArchiveCandidate
          ? `<button class="dsh-button primary" type="button" data-open-approve="${escapeHtml(entry.bead_id)}" ${state.busy ? 'disabled' : ''}>批准归档</button>`
          : `<button class="dsh-button" type="button" data-reply-bead="${escapeHtml(entry.bead_id)}" ${state.busy ? 'disabled' : ''}>追加指令</button>`
      }
    </div>
  </div>`;
}

function renderSessionRow(sess) {
  const carrierName = carrierLabel(sess.carrier);
  const displayTitle =
    sess.title ||
    (sess.workspace_label
      ? `${sess.workspace_label} · ${sess.model_label || carrierName}`
      : sess.model_label || sess.session_ref);
  const statusTone = sess.status === 'active' || sess.status === 'busy' ? 'running' : sess.status === 'error' ? 'danger' : '';
  const modelPart = sess.model_label && sess.model_label !== carrierName ? ` · ${sess.model_label}` : '';
  const boundText = sess.bound_bead_id ? '已绑定长期目标' : '自由对话 · 防撞车保护中';
  const selected = state.selectedId === sess.session_ref;
  return `<div class="row" data-row-id="${escapeHtml(sess.session_ref)}" data-selected="${selected ? 'true' : 'false'}">
    <div class="row-main">
      <div class="row-title">
        <span class="pill" ${statusTone ? `data-tone="${statusTone}"` : ''}><span class="dot" aria-hidden="true"></span><span>${escapeHtml(formatStatusLabel(sess.status || 'idle'))}</span></span>
        <strong>${escapeHtml(displayTitle)}</strong>
        ${sess.workspace_label ? `<code class="inline-code">${escapeHtml(sess.workspace_label)}</code>` : ''}
        ${sess.bound_bead_id ? `<span class="pill" data-tone="accent">目标 ${escapeHtml(sess.bound_bead_id)}</span>` : ''}
        ${isSubagentSession(sess) ? '<span class="pill">子代理</span>' : ''}
      </div>
      <div class="row-meta" title="${escapeHtml(sess.updated_at || '')}">${escapeHtml(`${carrierName}${modelPart} · ${formatRelativeTime(sess.updated_at)} · ${boundText}`)}</div>
      <details class="row-details">
        <summary>${ICONS.chevron}<span>会话标识与接管说明</span></summary>
        <div class="row-details-body">
          <div>会话标识：<code>${escapeHtml(sess.session_ref)}</code></div>
          ${sess.workspace_path ? `<div>工作目录：<code>${escapeHtml(sess.workspace_path)}</code></div>` : ''}
          ${
            sess.bound_bead_id
              ? `<div>关联目标：<code>${escapeHtml(sess.bound_bead_id)}</code></div>`
              : `<div>命令行绑定投递：<code>opl-flow send "目标描述" --session "${escapeHtml(sess.session_ref)}"</code></div>`
          }
        </div>
      </details>
    </div>
    <div class="row-actions">
      ${hostNavigationButton(sess, { isSession: true })}
      <button class="dsh-button" type="button" data-bind-session="${escapeHtml(sess.session_ref)}" ${state.busy ? 'disabled' : ''}>投递任务到此会话</button>
    </div>
  </div>`;
}

function renderDialog() {
  if (!state.dialogMode) return '';
  if (state.dialogMode === 'approve' && state.dialogTarget) {
    return `<dialog id="confirm-dialog" class="confirm-dialog" aria-labelledby="confirm-dialog-title">
      <div class="dialog-body">
        <h1 id="confirm-dialog-title">确认批准归档</h1>
        <p class="dialog-summary"><strong>目标编号：</strong>${escapeHtml(state.dialogTarget.bead_id)}<br><strong>目标标题：</strong>${escapeHtml(state.dialogTarget.title)}</p>
        <div class="field">
          <label for="approver-input">批准人标识 <span aria-hidden="true">*</span></label>
          <input id="approver-input" name="approved_by" type="text" class="dsh-input" required maxlength="120" autocorrect="off" autocapitalize="none" spellcheck="false" enterkeyhint="done" value="${escapeHtml(state.approverName)}" aria-describedby="approver-error">
          <span id="approver-error" class="field-error" role="alert"></span>
        </div>
        <div class="dialog-actions">
          <button class="dsh-button quiet" type="button" data-dialog-cancel autofocus>取消</button>
          <button class="dsh-button primary" type="button" data-dialog-confirm ${state.busy ? 'disabled' : ''}>${state.busy ? '提交中…' : '确认批准归档'}</button>
        </div>
      </div>
    </dialog>`;
  }
  if (state.dialogMode === 'service') {
    const starting = state.dialogTarget?.action === 'up';
    return `<dialog id="confirm-dialog" class="confirm-dialog" aria-labelledby="confirm-dialog-title">
      <div class="dialog-body">
        <h1 id="confirm-dialog-title">${starting ? '开启后台自动路由' : '停止后台自动路由'}</h1>
        <p class="dialog-summary">${
          starting
            ? '将在本机注册后台守护服务，每 15 秒增量检测一次总账与事件队列。无待处理事件时不调用模型、零 Token 消耗；仅在产生新事件时唤醒对应载体接力推进。'
            : '将停止并卸载本机后台自动路由守护服务。已有长期目标总账、活跃对话与未处理事件均会完整保留，你仍可随时点击「单次调度」手动推进。'
        }</p>
        ${
          starting
            ? `<div class="field">
                <label for="service-bridge-select">默认调度范围</label>
                <select id="service-bridge-select" name="bridge" class="dsh-input">
                  <option value="auto" ${state.serviceBridge === 'auto' ? 'selected' : ''}>全载体自动分配（按目标归属调度 Codex / AntiGravity）</option>
                  <option value="codex" ${state.serviceBridge === 'codex' ? 'selected' : ''}>仅调度至 Codex</option>
                  <option value="antigravity" ${state.serviceBridge === 'antigravity' ? 'selected' : ''}>仅调度至 AntiGravity</option>
                  <option value="dsh" ${state.serviceBridge === 'dsh' ? 'selected' : ''}>仅调度至 OPL DSH（兼容保留）</option>
                </select>
              </div>`
            : ''
        }
        <div class="dialog-actions">
          <button class="dsh-button quiet" type="button" data-dialog-cancel autofocus>取消</button>
          <button class="dsh-button primary" type="button" data-dialog-confirm ${state.busy ? 'disabled' : ''}>${state.busy ? '执行中…' : starting ? '确认开启' : '确认停止'}</button>
        </div>
      </div>
    </dialog>`;
  }
  return '';
}

function networkTierLabel(tier) {
  if (tier === 'lan') return { text: '局域网直连', tone: 'running' };
  if (tier === 'remote_unreliable') return { text: '弱网备用', tone: 'warn' };
  return { text: '异地组网', tone: '' };
}

function siteLabel(site) {
  if (site === 'home') return '家庭网';
  if (site === 'lab') return '实验室';
  if (site === 'hospital') return '医院网';
  if (site === 'portable') return '移动设备';
  return site || '';
}

function fleetRunnerBadge(status) {
  if (status === 'running') return { text: '执行中', tone: 'running' };
  if (status === 'ready') return { text: '就绪', tone: 'running' };
  if (status === 'on_demand') return { text: '按需休眠', tone: '' };
  if (status === 'drift') return { text: '需同步', tone: 'warn' };
  return { text: '离线未回报', tone: 'danger' };
}

function fleetRunBadge(status) {
  if (status === 'completed') return { text: '已完成', tone: 'running' };
  if (status === 'started') return { text: '执行中', tone: 'accent' };
  if (status === 'failed') return { text: '失败', tone: 'danger' };
  if (status === 'timed-out' || status === 'timed_out') return { text: '超时', tone: 'warn' };
  if (status === 'unknown') return { text: '状态未知', tone: 'warn' };
  return { text: '无可用节点', tone: '' };
}

function filterFleetNodes(nodes) {
  const q = String(state.fleetSearch || '').trim().toLowerCase();
  return nodes.filter((node) => {
    if (state.fleetScope === 'running' && node.runner_status !== 'running') return false;
    if (state.fleetScope === 'lan' && node.network_tier !== 'lan') return false;
    if (
      state.fleetScope === 'standby' &&
      node.availability_policy !== 'on_demand' &&
      node.network_tier !== 'remote_unreliable'
    ) {
      return false;
    }
    if (!q) return true;
    const hay = [
      node.node_id,
      node.display_name,
      node.hardware_summary,
      node.platform,
      node.site,
      siteLabel(node.site),
      node.network_tier,
      ...(Array.isArray(node.preferred_for) ? node.preferred_for : []),
      ...(Array.isArray(node.capabilities) ? node.capabilities : []),
      ...(Array.isArray(node.runner_roles) ? node.runner_roles : []),
      ...(Array.isArray(node.labels) ? node.labels : []),
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return hay.includes(q);
  });
}

function renderFleetNodeRow(node) {
  const badge = fleetRunnerBadge(node.runner_status);
  const tier = networkTierLabel(node.network_tier);
  const site = siteLabel(node.site);
  const siteTierText = site ? `${site} · ${tier.text}` : tier.text;
  const availText = node.availability_policy === 'on_demand' ? '按需休眠' : '常驻在线';
  const preferredList = Array.isArray(node.preferred_for) ? node.preferred_for : [];
  const capList = Array.isArray(node.capabilities) ? node.capabilities : [];
  const driftList = Array.isArray(node.drift) ? node.drift : [];
  const roleList = Array.isArray(node.runner_roles) ? node.runner_roles : [];
  const activeLease = record(node.active_lease);
  const metaParts = [
    node.hardware_summary || '未采集硬件摘要',
    node.platform || '',
    availText,
    `最近回报 ${formatRelativeTime(node.last_seen_at)}`,
  ].filter(Boolean);

  return `<div class="row" data-row-id="${escapeHtml(node.node_id)}">
    <div class="row-main">
      <div class="row-title">
        <span class="pill" ${badge.tone ? `data-tone="${badge.tone}"` : ''}><span class="dot" aria-hidden="true"></span><span>${escapeHtml(badge.text)}</span></span>
        <strong>${escapeHtml(node.display_name || node.node_id)}</strong>
        <code class="inline-code">${escapeHtml(node.node_id)}</code>
        <span class="pill" data-tone="accent">优先级 ${escapeHtml(String(node.priority ?? 500))}</span>
        <span class="pill" ${tier.tone ? `data-tone="${tier.tone}"` : ''}>${escapeHtml(siteTierText)}</span>
        ${node.wake_capable ? '<span class="pill">支持远程唤醒</span>' : ''}
        ${node.is_controller ? '<span class="pill">主控节点</span>' : ''}
        ${node.is_flagship ? '<span class="pill">主力旗舰</span>' : ''}
      </div>
      <div class="row-meta" title="${escapeHtml(node.last_seen_at || '')}">${escapeHtml(metaParts.join(' · '))}</div>
      ${
        preferredList.length || capList.length
          ? `<div class="tag-row">
              ${preferredList.map((tag) => `<span class="tag-pill" data-kind="prefer">专长 · ${escapeHtml(tag)}</span>`).join('')}
              ${capList
                .filter((c) => !preferredList.includes(c))
                .slice(0, 10)
                .map((cap) => `<span class="tag-pill">${escapeHtml(cap)}</span>`)
                .join('')}
            </div>`
          : ''
      }
      <details class="row-details">
        <summary>${ICONS.chevron}<span>能力特征、活跃租约与体检命令</span></summary>
        <div class="row-details-body">
          ${capList.length ? `<div>完整能力标签：<code>${escapeHtml(capList.join(', '))}</code></div>` : ''}
          ${roleList.length ? `<div>GitHub Runner 角色：<code>${escapeHtml(roleList.join(', '))}</code></div>` : ''}
          ${
            activeLease.lease_id
              ? `<div>活跃租约：<code>${escapeHtml(activeLease.owner_task || '')}</code> · ${escapeHtml(formatWorkloadLabel(activeLease.workload_class))} · 剩余 ${escapeHtml(formatBalancedSeconds(activeLease.ttl_remaining_seconds))}</div>`
              : ''
          }
          ${driftList.length ? `<div>待同步项：<code>${escapeHtml(driftList.join(', '))}</code></div>` : ''}
          <div>只读准入体检：<code>opl-fleet doctor ${escapeHtml(node.node_id)}</code></div>
        </div>
      </details>
    </div>
  </div>`;
}

function renderFleetPanel(fleetData) {
  const fleet = record(fleetData);
  if (!fleet.available) {
    return `<div class="surface"><div class="empty-state"><strong>当前实例未启用算力池</strong><p>${escapeHtml(fleet.reason || '实例目录下未找到算力池节点清单 fleet/nodes.json。')}</p></div></div>`;
  }

  const allNodes = listOf(fleet.nodes);
  const activeLeases = listOf(fleet.active_leases);
  const activeAttempts = listOf(fleet.active_attempts);
  const recentRuns = listOf(fleet.recent_runs);
  const nodeNameById = new Map(allNodes.map((n) => [n.node_id, n.display_name || n.node_id]));

  const runningCount = allNodes.filter((n) => n.runner_status === 'running').length;
  const lanCount = allNodes.filter((n) => n.network_tier === 'lan').length;
  const standbyCount = allNodes.filter(
    (n) => n.availability_policy === 'on_demand' || n.network_tier === 'remote_unreliable',
  ).length;
  const visibleNodes = filterFleetNodes(allNodes);

  const leaseNodes = new Set(activeLeases.map((l) => l.node_id));
  const unmatchedAttempts = activeAttempts.filter((a) => !leaseNodes.has(a.node_id));

  const activeSection =
    activeLeases.length > 0 || unmatchedAttempts.length > 0
      ? `<div class="surface">
          <div class="section-header"><span>正在执行（活跃租约与运行尝试）</span><span>${activeLeases.length + unmatchedAttempts.length}</span></div>
          ${activeLeases
            .map(
              (lease) => `<div class="row" data-row-id="${escapeHtml(lease.lease_id)}">
                <div class="row-main">
                  <div class="row-title">
                    <span class="pill" data-tone="running"><span class="dot" aria-hidden="true"></span><span>租约执行中</span></span>
                    <strong>${escapeHtml(nodeNameById.get(lease.node_id) || lease.node_id)}</strong>
                    <code class="inline-code">${escapeHtml(lease.node_id)}</code>
                    <span class="pill">${escapeHtml(formatWorkloadLabel(lease.workload_class))}</span>
                    <span class="pill">${escapeHtml(formatAdapterLabel(lease.dispatch_adapter))}</span>
                  </div>
                  <div class="row-meta">${escapeHtml(`所属任务：${lease.owner_task || '—'} · 优先级 ${lease.priority ?? 300} · 租约剩余 ${formatBalancedSeconds(lease.ttl_remaining_seconds)}`)}</div>
                </div>
              </div>`,
            )
            .join('')}
          ${unmatchedAttempts
            .map(
              (att) => `<div class="row" data-row-id="${escapeHtml(att.attempt_id)}">
                <div class="row-main">
                  <div class="row-title">
                    <span class="pill" data-tone="running"><span class="dot" aria-hidden="true"></span><span>${escapeHtml(formatStatusLabel(att.state || 'running'))}</span></span>
                    <strong>${escapeHtml(nodeNameById.get(att.node_id) || att.node_id)}</strong>
                    <code class="inline-code">${escapeHtml(att.objective_id || att.attempt_id)}</code>
                    ${att.adapter ? `<span class="pill">${escapeHtml(formatAdapterLabel(att.adapter))}</span>` : ''}
                  </div>
                  <div class="row-meta">${escapeHtml(`执行尝试 ${att.attempt_id} · ${formatPhaseLabel(att.phase)} · 更新于 ${formatRelativeTime(att.updated_at)}`)}</div>
                </div>
              </div>`,
            )
            .join('')}
        </div>`
      : `<div class="surface"><div class="row"><div class="row-main"><div class="row-title"><span class="pill">空闲待命</span><strong>全部算力节点当前空闲，无活跃租约</strong></div></div></div></div>`;

  const nodesSection = `<div class="surface fleet-section-gap">
    <div class="section-header"><span>已注册算力节点（按调度优先级排序）</span><span>${visibleNodes.length} / ${allNodes.length}</span></div>
    ${
      visibleNodes.length === 0
        ? '<div class="empty-state"><strong>当前筛选条件下无匹配节点</strong></div>'
        : visibleNodes.map((node) => renderFleetNodeRow(node)).join('')
    }
  </div>`;

  const runsSection = `<div class="surface fleet-section-gap">
    <div class="section-header"><span>近期算力投递记录</span><span>${recentRuns.length}</span></div>
    ${
      recentRuns.length === 0
        ? '<div class="empty-state"><strong>暂无算力投递记录</strong><p>通过 <code class="inline-code">opl-fleet run</code> 投递远程执行后，脱敏运行记录会展示在此处。</p></div>'
        : recentRuns
            .map((run) => {
              const rBadge = fleetRunBadge(run.status);
              const reqs = Array.isArray(run.requires) && run.requires.length ? `必需能力：${run.requires.join('、')}` : '';
              const prefs = Array.isArray(run.prefer) && run.prefer.length ? `偏好标签：${run.prefer.join('、')}` : '';
              const exitPart = run.exit_code !== null && run.exit_code !== undefined ? `退出码 ${run.exit_code}` : '';
              const scorePart = run.score !== null && run.score !== undefined ? `匹配分 ${run.score}` : '';
              const meta = [
                formatRelativeTime(run.started_at),
                `耗时 ${formatDurationMs(run.duration_ms)}`,
                exitPart,
                reqs,
                prefs,
                scorePart,
              ]
                .filter(Boolean)
                .join(' · ');
              return `<div class="row" data-row-id="${escapeHtml(run.run_id)}">
                <div class="row-main">
                  <div class="row-title">
                    <span class="pill" ${rBadge.tone ? `data-tone="${rBadge.tone}"` : ''}><span class="dot" aria-hidden="true"></span><span>${escapeHtml(rBadge.text)}</span></span>
                    <span class="pill">${escapeHtml(run.executed_on || '未分配节点')}</span>
                    ${run.fallback ? '<span class="pill" data-tone="warn">已回退本机</span>' : ''}
                    ${run.cwd_label ? `<code class="inline-code">${escapeHtml(run.cwd_label)}</code>` : ''}
                    <code class="inline-code">${escapeHtml(run.command_summary || run.run_id)}</code>
                  </div>
                  <div class="row-meta" title="${escapeHtml(run.started_at || '')}">${escapeHtml(meta)}</div>
                </div>
              </div>`;
            })
            .join('')
    }
  </div>`;

  return `<div class="toolbar">
      <div class="segmented" role="group" aria-label="节点筛选">
        <button type="button" class="seg-button" data-fleet-scope="all" aria-pressed="${state.fleetScope === 'all' ? 'true' : 'false'}">全部 (${allNodes.length})</button>
        <button type="button" class="seg-button" data-fleet-scope="running" aria-pressed="${state.fleetScope === 'running' ? 'true' : 'false'}">执行中 (${runningCount})</button>
        <button type="button" class="seg-button" data-fleet-scope="lan" aria-pressed="${state.fleetScope === 'lan' ? 'true' : 'false'}">局域网直连 (${lanCount})</button>
        <button type="button" class="seg-button" data-fleet-scope="standby" aria-pressed="${state.fleetScope === 'standby' ? 'true' : 'false'}">按需与备用 (${standbyCount})</button>
      </div>
      <input type="search" class="dsh-input session-search" id="fleet-search-input" aria-label="搜索算力节点、专长或能力" placeholder="搜索节点名称、硬件、专长或能力标签…" value="${escapeHtml(state.fleetSearch)}">
      <span class="pill">只读快照 · 不触发唤醒</span>
    </div>
    ${activeSection}
    ${nodesSection}
    ${runsSection}`;
}

function renderPanelBody(activeTab, inbox, allSessions, visibleSessions, attentionCount, objectivesCount, runningPrimaryCount, primaryTotalCount, subagentCount, fleetData) {
  const needsActionList = listOf(inbox.needs_action);
  const archiveList = listOf(inbox.safe_to_archive);
  const activeObjectivesList = listOf(inbox.active_objectives);
  const blockedList = listOf(inbox.blocked);
  const backlogList = listOf(inbox.backlog);
  const pendingEvents = listOf(inbox.pending_events);

  if (activeTab === 'attention') {
    if (attentionCount === 0) {
      return `<div class="surface"><div class="empty-state"><strong>当前没有待拍板或待批准归档事项</strong><p>当纳管任务遇到关键分叉需要人工决策，或已完成全部工作等待验收归档时，会自动汇总到这里。</p></div></div>`;
    }
    return `<div class="surface">
      ${needsActionList.length ? `<div class="section-header"><span>等待人工拍板</span><span>${needsActionList.length}</span></div>${needsActionList.map((e) => renderObjectiveRow(e, false)).join('')}` : ''}
      ${archiveList.length ? `<div class="section-header"><span>已完成 · 待批准归档</span><span>${archiveList.length}</span></div>${archiveList.map((e) => renderObjectiveRow(e, true)).join('')}` : ''}
    </div>`;
  }

  if (activeTab === 'objectives') {
    if (objectivesCount === 0) {
      return `<div class="surface"><div class="empty-state"><strong>暂无纳入总账的长期目标</strong><p>点击右上角「投递任务」即可创建跨会话、跨机器接力的持久目标。</p></div></div>`;
    }
    return `<div class="surface">
      ${activeObjectivesList.length ? `<div class="section-header"><span>正在推进</span><span>${activeObjectivesList.length}</span></div>${activeObjectivesList.map((e) => renderObjectiveRow(e, false)).join('')}` : ''}
      ${blockedList.length ? `<div class="section-header"><span>外部阻塞</span><span>${blockedList.length}</span></div>${blockedList.map((e) => renderObjectiveRow(e, false)).join('')}` : ''}
      ${backlogList.length ? `<div class="section-header"><span>待排期与冻结保留</span><span>${backlogList.length}</span></div>${backlogList.map((e) => renderObjectiveRow(e, false)).join('')}` : ''}
    </div>`;
  }

  if (activeTab === 'sessions') {
    return `<div class="toolbar">
        <div class="segmented" role="group" aria-label="活跃范围">
          <button type="button" class="seg-button" data-sess-scope="running" aria-pressed="${state.sessionScope === 'running' ? 'true' : 'false'}">运行中 (${runningPrimaryCount})</button>
          <button type="button" class="seg-button" data-sess-scope="all" aria-pressed="${state.sessionScope === 'all' ? 'true' : 'false'}">全部近期 (${primaryTotalCount})</button>
        </div>
        <select class="dsh-input session-select" id="session-carrier-filter" aria-label="载体筛选">
          <option value="all" ${state.sessionCarrier === 'all' ? 'selected' : ''}>全部载体</option>
          <option value="antigravity" ${state.sessionCarrier === 'antigravity' ? 'selected' : ''}>AntiGravity</option>
          <option value="codex" ${state.sessionCarrier === 'codex' ? 'selected' : ''}>Codex</option>
          <option value="dsh" ${state.sessionCarrier === 'dsh' ? 'selected' : ''}>OPL DSH</option>
        </select>
        ${
          subagentCount > 0
            ? `<label class="check-inline"><input type="checkbox" id="session-subagents-toggle" ${state.showSubagents ? 'checked' : ''}><span>包含子代理 (${subagentCount})</span></label>`
            : ''
        }
        <input type="search" class="dsh-input session-search" id="session-search-input" aria-label="搜索对话标题或工作区" placeholder="搜索对话标题、工作区目录或模型…" value="${escapeHtml(state.sessionSearch)}">
      </div>
      <div class="surface">
        ${
          visibleSessions.length === 0
            ? '<div class="empty-state"><strong>当前筛选条件下无匹配对话</strong><p>可切换至「全部近期」查看本机最近活跃过的会话记录。</p></div>'
            : visibleSessions.map((sess) => renderSessionRow(sess)).join('')
        }
      </div>`;
  }

  if (activeTab === 'fleet') {
    return renderFleetPanel(fleetData);
  }

  return `<div class="surface">
    ${
      pendingEvents.length === 0
        ? '<div class="empty-state"><strong>事件队列已清空</strong><p>当前没有待派发的增量事件；后台自动路由在队列为空时不调用模型、零 Token 消耗。</p></div>'
        : pendingEvents
            .map(
              (ev) => `<div class="row" data-row-id="${escapeHtml(ev.event_id)}">
                <div class="row-main">
                  <div class="row-title">
                    <span class="pill" data-tone="accent">${escapeHtml(formatEventTypeLabel(ev.event_type))}</span>
                    <strong>${escapeHtml(ev.objective_id || '全局控制流')}</strong>
                    <span class="pill">${escapeHtml(formatStatusLabel(ev.status || 'pending'))}</span>
                    ${ev.event_id ? `<code class="inline-code">${escapeHtml(ev.event_id)}</code>` : ''}
                  </div>
                  <div class="row-meta" title="${escapeHtml(ev.created_at || '')}">${escapeHtml(ev.summary || ev.source || '等待调度器评估派发')} · ${escapeHtml(formatRelativeTime(ev.created_at))}</div>
                </div>
                <div class="row-actions">
                  <button class="dsh-button primary" type="button" data-action="tick" ${state.busy ? 'disabled' : ''}>${ICONS.step}<span>单次调度</span></button>
                </div>
              </div>`,
            )
            .join('')
    }
  </div>`;
}

function render() {
  const { result, data } = dashboardData();
  const svc = record(data.service);
  const counts = record(data.counts);
  const inbox = record(data.inbox);

  if (!state.payload) {
    root.innerHTML = `<header class="topbar opl-wb-topbar">
      <div class="topbar-copy">
        <span class="opl-wb-brand"><svg class="opl-wb-mark" viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="1" y="1" width="22" height="22" rx="6" fill="var(--opl-bg-surface,#ffffff)" stroke="var(--opl-border,#e5e5e5)"/><path d="M5.4 11.4A6.8 6.8 0 0 1 11.2 5.3" stroke="#3b5998" stroke-width="2.1" stroke-linecap="round"/><path d="M13.6 5.4A6.8 6.8 0 0 1 18.5 10.1" stroke="#10b981" stroke-width="2.1" stroke-linecap="round"/><path d="M18.3 14.3A6.8 6.8 0 0 1 5.7 14.2" stroke="var(--opl-accent,#0369a1)" stroke-width="2.1" stroke-linecap="round"/><circle cx="18.7" cy="12.1" r="1.7" fill="#f59e0b"/><rect x="8.3" y="7.8" width="7.4" height="8.6" rx="1.7" fill="var(--opl-bg-subtle,#f5f5f7)" stroke="var(--opl-border-strong,#d1d5db)" stroke-width="0.9"/><rect x="9.6" y="9.3" width="2.6" height="1.8" rx="0.5" fill="var(--opl-accent,#0369a1)"/><path d="M9.6 12.6h4.6M9.6 14.3h3.4" stroke="#10b981" stroke-width="1.1" stroke-linecap="round"/></svg><span class="opl-wb-wordmark"><span class="opl-wb-parent">OPL</span><span class="opl-wb-sep">/</span><span class="opl-wb-product">Flow</span></span></span>
        <div class="family-heading"><h1>OPL Flow 总控</h1></div>
      </div>
      <div class="topbar-actions"><button class="dsh-button" type="button" data-refresh>${ICONS.refresh}<span>读取看板</span></button></div>
    </header>
    <div class="live-region" aria-live="polite"></div>
    <div class="loading-state" role="status" aria-live="polite">正在等待宿主提供 OPL Flow 决策看板数据…</div>`;
    root.querySelector('[data-refresh]')?.addEventListener('click', () => void refresh());
    return;
  }

  if (result.state === 'unavailable') {
    root.innerHTML = `<header class="topbar opl-wb-topbar">
      <div class="topbar-copy">
        <span class="opl-wb-brand"><svg class="opl-wb-mark" viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="1" y="1" width="22" height="22" rx="6" fill="var(--opl-bg-surface,#ffffff)" stroke="var(--opl-border,#e5e5e5)"/><path d="M5.4 11.4A6.8 6.8 0 0 1 11.2 5.3" stroke="#3b5998" stroke-width="2.1" stroke-linecap="round"/><path d="M13.6 5.4A6.8 6.8 0 0 1 18.5 10.1" stroke="#10b981" stroke-width="2.1" stroke-linecap="round"/><path d="M18.3 14.3A6.8 6.8 0 0 1 5.7 14.2" stroke="var(--opl-accent,#0369a1)" stroke-width="2.1" stroke-linecap="round"/><circle cx="18.7" cy="12.1" r="1.7" fill="#f59e0b"/><rect x="8.3" y="7.8" width="7.4" height="8.6" rx="1.7" fill="var(--opl-bg-subtle,#f5f5f7)" stroke="var(--opl-border-strong,#d1d5db)" stroke-width="0.9"/><rect x="9.6" y="9.3" width="2.6" height="1.8" rx="0.5" fill="var(--opl-accent,#0369a1)"/><path d="M9.6 12.6h4.6M9.6 14.3h3.4" stroke="#10b981" stroke-width="1.1" stroke-linecap="round"/></svg><span class="opl-wb-wordmark"><span class="opl-wb-parent">OPL</span><span class="opl-wb-sep">/</span><span class="opl-wb-product">Flow</span></span></span>
        <div class="family-heading"><h1>OPL Flow 总控</h1></div>
      </div>
      <div class="topbar-actions"><button class="dsh-button" type="button" data-refresh>${ICONS.refresh}<span>重新读取</span></button></div>
    </header>
    <div class="live-region" aria-live="polite"></div>
    <div class="error-state" role="alert"><strong>暂无法读取 OPL Flow 实例</strong><p>${escapeHtml(result.reason || '请先完成 OPL Flow 实例绑定。')}</p><button class="dsh-button primary" type="button" data-refresh>重试连接</button></div>`;
    root.querySelectorAll('[data-refresh]').forEach((btn) => btn.addEventListener('click', () => void refresh()));
    return;
  }

  const activeTab = VIEW_TABS.some((t) => t.id === state.activeTab) ? state.activeTab : chooseDefaultTab(counts);
  state.activeTab = activeTab;

  const allSessions = extractSessions(data, inbox);
  const occupants = extractOccupants(data, inbox);
  const wsSummary = summarizeWorkspaces(occupants);
  const attentionCount = Number(counts.needs_action || 0) + Number(counts.safe_to_archive || 0);
  const objectivesCount = Number(counts.active_objectives || 0) + Number(counts.blocked || 0) + Number(counts.backlog || 0);
  const subagentCount = Number(
    counts.subagent_sessions ?? allSessions.filter((s) => isSubagentSession(s)).length,
  );
  const runningPrimaryCount = Number(
    counts.running_sessions ??
      allSessions.filter((s) => (s.status === 'active' || s.status === 'busy') && !isSubagentSession(s)).length,
  );
  const primaryTotalCount = Number(
    counts.primary_sessions ?? allSessions.filter((s) => !isSubagentSession(s)).length,
  );
  const visibleSessions = filterSessions(allSessions);

  const running = allSessions.filter((s) => (s.status === 'active' || s.status === 'busy') && !isSubagentSession(s));
  const codexN = running.filter((s) => s.carrier === 'codex').length;
  const agyN = running.filter((s) => s.carrier === 'antigravity').length;
  const dshN = running.filter((s) => s.carrier === 'dsh').length;
  const breakdownParts = [];
  if (agyN) breakdownParts.push(`AntiGravity ${agyN}`);
  if (codexN) breakdownParts.push(`Codex ${codexN}`);
  if (dshN) breakdownParts.push(`OPL DSH ${dshN}`);
  const carrierBreakdown =
    breakdownParts.join(' · ') ||
    (primaryTotalCount > 0 ? `当前空闲 · 近期 ${primaryTotalCount} 个对话` : '暂无活跃对话');

  const uniqueWsCount = Number(counts.unique_occupied_workspaces ?? wsSummary.uniqueCount);
  const collisionCount = Number(counts.collision_workspaces ?? wsSummary.collisions.length);
  const wsHint = wsSummary.collisions.length
    ? `并发冲突：${wsSummary.collisions.map((c) => `${c.workspace}(${c.count})`).join('、')}`
    : uniqueWsCount > 0
      ? `已保护 ${uniqueWsCount} 个活跃目录 · 无冲突`
      : '各工作区无并发冲突';

  const serviceRunning = Boolean(svc.running);
  const serviceBridge = svc.bridge || 'auto';
  const serviceAction = serviceRunning ? 'down' : 'up';
  const serviceTone = serviceRunning ? 'running' : svc.installed ? 'warn' : '';
  const serviceLabel = serviceRunning
    ? `自动路由运行中 · ${bridgeLabel(serviceBridge)}`
    : svc.installed
      ? `自动路由未启动 · ${bridgeLabel(serviceBridge)}`
      : '手动调度模式';

  const fleet = record(data.fleet);
  const fleetCounts = record(fleet.counts);
  const fleetTotalNodes = Number(fleetCounts.total_nodes ?? counts.fleet_nodes ?? 0);
  const fleetActiveLeases = Number(fleetCounts.active_leases ?? counts.fleet_active_leases ?? 0);
  const fleetRecentRuns = Number(fleetCounts.recent_runs ?? counts.fleet_recent_runs ?? 0);
  const fleetSummaryHint = !fleet.available
    ? '未配置节点池'
    : fleetActiveLeases > 0
      ? `执行中 ${fleetActiveLeases} · 近期投递 ${fleetRecentRuns} 次`
      : `空闲待命 · 近期投递 ${fleetRecentRuns} 次`;

  const isFullscreen = app.getHostContext?.()?.displayMode === 'fullscreen';
  const tabCountFor = (tabId) => {
    if (tabId === 'attention') return attentionCount;
    if (tabId === 'objectives') return objectivesCount;
    if (tabId === 'sessions') return runningPrimaryCount || primaryTotalCount;
    if (tabId === 'fleet') return fleetActiveLeases > 0 ? `${fleetActiveLeases}/${fleetTotalNodes}` : fleetTotalNodes;
    return Number(counts.pending_events || 0);
  };

  root.innerHTML = `<header class="topbar opl-wb-topbar">
      <div class="topbar-copy">
        <span class="opl-wb-brand"><svg class="opl-wb-mark" viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="1" y="1" width="22" height="22" rx="6" fill="var(--opl-bg-surface,#ffffff)" stroke="var(--opl-border,#e5e5e5)"/><path d="M5.4 11.4A6.8 6.8 0 0 1 11.2 5.3" stroke="#3b5998" stroke-width="2.1" stroke-linecap="round"/><path d="M13.6 5.4A6.8 6.8 0 0 1 18.5 10.1" stroke="#10b981" stroke-width="2.1" stroke-linecap="round"/><path d="M18.3 14.3A6.8 6.8 0 0 1 5.7 14.2" stroke="var(--opl-accent,#0369a1)" stroke-width="2.1" stroke-linecap="round"/><circle cx="18.7" cy="12.1" r="1.7" fill="#f59e0b"/><rect x="8.3" y="7.8" width="7.4" height="8.6" rx="1.7" fill="var(--opl-bg-subtle,#f5f5f7)" stroke="var(--opl-border-strong,#d1d5db)" stroke-width="0.9"/><rect x="9.6" y="9.3" width="2.6" height="1.8" rx="0.5" fill="var(--opl-accent,#0369a1)"/><path d="M9.6 12.6h4.6M9.6 14.3h3.4" stroke="#10b981" stroke-width="1.1" stroke-linecap="round"/></svg><span class="opl-wb-wordmark"><span class="opl-wb-parent">OPL</span><span class="opl-wb-sep">/</span><span class="opl-wb-product">Flow</span></span></span>
        <div class="family-heading">
          <h1>OPL Flow 总控</h1>
          <span class="pill" ${serviceTone ? `data-tone="${serviceTone}"` : ''}><span class="dot" aria-hidden="true"></span><span>${escapeHtml(serviceLabel)}</span></span>
          ${data.instance_name ? `<span class="pill mono">${escapeHtml(data.instance_name)}</span>` : ''}
        </div>
        <details class="boundary-details">
          <summary>${ICONS.chevron}<span>运行机制与分工说明</span></summary>
          <div class="guide-card">
            <div class="guide-item">
              <strong>跨载体长期目标总账</strong>
              <span>基于 Beads/Dolt 记录长期目标、依赖与人工拍板项，衔接本机原生对话而不另建聊天框。</span>
            </div>
            <div class="guide-item">
              <strong>单次调度与自动路由</strong>
              <span>「单次调度」手动对账并派发一轮事件；「开启自动路由」每 15 秒后台增量巡检，无事件时零 Token 消耗。</span>
            </div>
            <div class="guide-item">
              <strong>自由对话防撞车保护</strong>
              <span>未绑定目标的本机日常对话自动纳入目录占用监测，避免多个智能体并发覆盖同一工作区代码。</span>
            </div>
          </div>
        </details>
      </div>
      <div class="topbar-actions">
        <button class="dsh-button primary" type="button" data-toggle-compose ${state.busy ? 'disabled' : ''}>${ICONS.plus}<span>${state.composeOpen ? '收起面板' : '投递任务'}</span></button>
        <div class="action-group" role="group" aria-label="路由调度控制">
          <button class="dsh-button" type="button" data-action="tick" title="立即执行一次状态对齐与事件派发，不常驻后台" ${state.busy ? 'disabled' : ''}>${ICONS.step}<span>单次调度</span></button>
          <button class="dsh-button" type="button" data-open-service="${serviceAction}" title="${serviceRunning ? '停止本机后台自动路由守护服务' : '开启本机后台自动路由守护服务（空闲零 Token）'}" ${state.busy ? 'disabled' : ''}>${serviceRunning ? ICONS.stop : ICONS.play}<span>${serviceRunning ? '停止自动路由' : '开启自动路由'}</span></button>
        </div>
        <span class="topbar-divider" aria-hidden="true"></span>
        <div class="action-group" role="group" aria-label="视图操作">
          <button class="dsh-button quiet" type="button" data-refresh title="重新同步总账与本机活跃状态" ${state.busy ? 'disabled' : ''}>${ICONS.refresh}<span>刷新</span></button>
          <button class="dsh-button quiet hide-narrow" type="button" data-fullscreen title="${isFullscreen ? '退出全屏视图' : '展开为全屏视图'}">${isFullscreen ? ICONS.collapse : ICONS.expand}<span>${isFullscreen ? '还原' : '全屏'}</span></button>
        </div>
      </div>
    </header>

    <div class="live-region" aria-live="polite">${
      state.bannerText
        ? `<div class="status-banner ${state.bannerError ? 'error' : ''}" role="${state.bannerError ? 'alert' : 'status'}"><div class="status-banner-main"><span class="status-banner-dot" aria-hidden="true"></span><span>${escapeHtml(state.bannerText)}</span></div><button class="dsh-button small quiet" type="button" data-dismiss-banner>关闭</button></div>`
        : ''
    }</div>

    <div class="summary-strip" role="region" aria-label="总控关键指标">
      <button type="button" class="summary-tile" data-jump-tab="attention" data-active="${activeTab === 'attention' ? 'true' : 'false'}" ${attentionCount > 0 ? 'data-alert="warn"' : ''}>
        <div class="summary-header"><span class="summary-label">待我处理</span></div>
        <span class="summary-value">${attentionCount}</span>
        <span class="summary-hint">${attentionCount > 0 ? `需拍板 ${Number(counts.needs_action || 0)} · 待归档 ${Number(counts.safe_to_archive || 0)}` : '当前无待办审批'}</span>
      </button>
      <button type="button" class="summary-tile" data-jump-tab="objectives" data-active="${activeTab === 'objectives' ? 'true' : 'false'}">
        <div class="summary-header"><span class="summary-label">长期目标</span></div>
        <span class="summary-value">${objectivesCount}</span>
        <span class="summary-hint">${objectivesCount > 0 ? `进行中 ${Number(counts.active_objectives || 0)} · 阻塞 ${Number(counts.blocked || 0)} · 待排期 ${Number(counts.backlog || 0)}` : '暂无纳管目标'}</span>
      </button>
      <button type="button" class="summary-tile" data-jump-tab="sessions" data-jump-scope="running" data-active="${activeTab === 'sessions' ? 'true' : 'false'}">
        <div class="summary-header"><span class="summary-label">运行中对话</span></div>
        <span class="summary-value">${runningPrimaryCount}</span>
        <span class="summary-hint">${escapeHtml(carrierBreakdown)}</span>
      </button>
      <button type="button" class="summary-tile" data-jump-tab="sessions" data-jump-scope="running" ${collisionCount > 0 ? 'data-alert="warn"' : ''}>
        <div class="summary-header"><span class="summary-label">工作区冲突</span></div>
        <span class="summary-value">${collisionCount}</span>
        <span class="summary-hint">${escapeHtml(wsHint)}</span>
      </button>
      <button type="button" class="summary-tile" data-jump-tab="fleet" data-active="${activeTab === 'fleet' ? 'true' : 'false'}">
        <div class="summary-header"><span class="summary-label">算力池</span></div>
        <span class="summary-value">${escapeHtml(fleetActiveLeases > 0 ? `${fleetActiveLeases}/${fleetTotalNodes}` : String(fleetTotalNodes))}</span>
        <span class="summary-hint">${escapeHtml(fleetSummaryHint)}</span>
      </button>
    </div>

    ${
      state.composeOpen
        ? `<form class="compose-card" id="new-task-form" aria-label="投递任务或追加拍板指令" novalidate>
            <div class="compose-header">
              <strong>${state.objectiveId.trim() ? `向目标 ${escapeHtml(state.objectiveId.trim())} 追加指令` : '新建并投递长期目标'}</strong>
              ${
                state.sessionRef
                  ? `<span class="pill" data-tone="accent"><span>已指定会话：${escapeHtml(state.sessionRef)}</span><button class="dsh-button small quiet" type="button" data-clear-session-ref>清除</button></span>`
                  : ''
              }
            </div>
            <div class="form-grid">
              <div class="field">
                <label for="new-obj">关联目标编号（留空则新建）</label>
                <input id="new-obj" name="objective_id" type="text" class="dsh-input" maxlength="128" placeholder="例如 opl-123" value="${escapeHtml(state.objectiveId)}">
              </div>
              ${
                !state.objectiveId.trim()
                  ? `<div class="field">
                      <label for="new-title">目标标题（选填）</label>
                      <input id="new-title" name="title" type="text" class="dsh-input" maxlength="120" enterkeyhint="next" placeholder="留空将自动提取正文首行" value="${escapeHtml(state.newTitle)}">
                    </div>`
                  : ''
              }
              <div class="field">
                <label for="new-executor">执行载体</label>
                <select id="new-executor" name="executor" class="dsh-input">
                  <option value="" ${state.newExecutor === '' ? 'selected' : ''}>自动分配载体</option>
                  <option value="antigravity" ${state.newExecutor === 'antigravity' ? 'selected' : ''}>AntiGravity</option>
                  <option value="codex" ${state.newExecutor === 'codex' ? 'selected' : ''}>Codex</option>
                  <option value="dsh" ${state.newExecutor === 'dsh' ? 'selected' : ''}>OPL DSH</option>
                </select>
              </div>
              <div class="field">
                <label for="new-mode">排期方式</label>
                <select id="new-mode" name="execution_mode" class="dsh-input">
                  <option value="active" ${state.newMode === 'active' ? 'selected' : ''}>立即排入进行中</option>
                  <option value="backlog" ${state.newMode === 'backlog' ? 'selected' : ''}>暂存至待排期</option>
                </select>
              </div>
            </div>
            <div class="field">
              <label for="new-message">任务需求或拍板指令 <span aria-hidden="true">*</span></label>
              <textarea id="new-message" name="message" class="dsh-input" required maxlength="4000" enterkeyhint="send" aria-describedby="new-message-help new-message-error" placeholder="描述任务范围、验收标准或对阻塞问题的拍板结论（支持 ⌘/Ctrl + Enter 快捷提交）…">${escapeHtml(state.newMessage)}</textarea>
              <span id="new-message-help" class="field-hint">提交后直接写入总账与幂等事件队列，空闲巡检不消耗额外扫描 Token。</span>
              <span id="new-message-error" class="field-error" role="alert"></span>
            </div>
            <div class="compose-footer">
              <label class="check-inline" for="new-now"><input id="new-now" name="now" type="checkbox" ${state.newNow ? 'checked' : ''}><span>投递后立即执行一次单次调度</span></label>
              <div class="compose-footer-actions">
                <button class="dsh-button quiet" type="button" data-cancel-compose>取消</button>
                <button class="dsh-button primary" type="submit" ${state.busy ? 'disabled' : ''}>${state.busy ? '投递中…' : '确认投递'}</button>
              </div>
            </div>
          </form>`
        : ''
    }

    <div class="tablist" role="tablist" aria-label="OPL Flow 视图切换">
      ${VIEW_TABS.map(
        (tab) => `<button id="tab-${tab.id}" type="button" role="tab" class="tab" data-tab="${tab.id}" aria-selected="${tab.id === activeTab ? 'true' : 'false'}">
          <span>${escapeHtml(tab.label)}</span>
          <span class="tab-count">${tabCountFor(tab.id)}</span>
        </button>`,
      ).join('')}
    </div>

    <div role="tabpanel" aria-labelledby="tab-${activeTab}">
      ${renderPanelBody(activeTab, inbox, allSessions, visibleSessions, attentionCount, objectivesCount, runningPrimaryCount, primaryTotalCount, subagentCount, fleet)}
    </div>
    ${renderDialog()}`;

  bindEvents(data, inbox, allSessions, activeTab);
  syncModelContext(data, inbox, allSessions, activeTab);
}

function attachFieldValidation(inputEl, errorEl, emptyMsg) {
  if (!inputEl || !errorEl) return;
  let edited = false;
  const validate = () => {
    const valid = Boolean(inputEl.value.trim());
    if (!valid) {
      inputEl.setAttribute('aria-invalid', 'true');
      errorEl.textContent = emptyMsg;
      return false;
    }
    inputEl.removeAttribute('aria-invalid');
    errorEl.textContent = '';
    return true;
  };
  inputEl.addEventListener('input', () => {
    edited = true;
    if (inputEl.value.trim()) {
      inputEl.removeAttribute('aria-invalid');
      errorEl.textContent = '';
    }
  });
  inputEl.addEventListener('blur', () => {
    if (edited) validate();
  });
  return validate;
}

function bindEvents(data, inbox, allSessions, activeTab) {
  root.querySelector('[data-refresh]')?.addEventListener('click', () => void refresh('已同步最新总账与本机状态。'));
  root.querySelector('[data-dismiss-banner]')?.addEventListener('click', () => {
    setBanner('', false);
    render();
  });
  root.querySelector('[data-fullscreen]')?.addEventListener('click', () => {
    const nextMode = app.getHostContext?.()?.displayMode === 'fullscreen' ? 'inline' : 'fullscreen';
    void app.requestDisplayMode({ mode: nextMode }).catch(() => {});
  });
  root.querySelector('[data-toggle-compose]')?.addEventListener('click', () => {
    state.composeOpen = !state.composeOpen;
    if (!state.composeOpen) state.sessionRef = '';
    render();
  });
  root.querySelector('[data-cancel-compose]')?.addEventListener('click', () => {
    state.composeOpen = false;
    state.sessionRef = '';
    render();
  });
  root.querySelector('[data-clear-session-ref]')?.addEventListener('click', () => {
    state.sessionRef = '';
    render();
  });

  root.querySelectorAll('[data-jump-tab]').forEach((btn) =>
    btn.addEventListener('click', () => {
      state.activeTab = btn.dataset.jumpTab;
      if (btn.dataset.jumpScope) state.sessionScope = btn.dataset.jumpScope;
      render();
    }),
  );

  const tabEls = Array.from(root.querySelectorAll('[role="tab"]'));
  tabEls.forEach((btn, idx) => {
    btn.addEventListener('click', () => {
      state.activeTab = btn.dataset.tab;
      state.selectedId = '';
      render();
      root.querySelector(`#tab-${btn.dataset.tab}`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
    btn.addEventListener('keydown', (e) => {
      let next = -1;
      if (e.key === 'ArrowRight') next = (idx + 1) % VIEW_TABS.length;
      else if (e.key === 'ArrowLeft') next = (idx - 1 + VIEW_TABS.length) % VIEW_TABS.length;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = VIEW_TABS.length - 1;
      if (next < 0) return;
      e.preventDefault();
      state.activeTab = VIEW_TABS[next].id;
      state.selectedId = '';
      render();
      const targetTab = root.querySelector(`#tab-${VIEW_TABS[next].id}`);
      targetTab?.focus();
      targetTab?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
  });

  root.querySelectorAll('[data-fleet-scope]').forEach((btn) =>
    btn.addEventListener('click', () => {
      state.fleetScope = btn.dataset.fleetScope;
      render();
    }),
  );
  root.querySelector('#fleet-search-input')?.addEventListener('input', (e) => {
    state.fleetSearch = e.target.value;
    render();
    const el = root.querySelector('#fleet-search-input');
    if (el) {
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }
  });

  root.querySelectorAll('[data-sess-scope]').forEach((btn) =>
    btn.addEventListener('click', () => {
      state.sessionScope = btn.dataset.sessScope;
      render();
    }),
  );
  root.querySelector('#session-carrier-filter')?.addEventListener('change', (e) => {
    state.sessionCarrier = e.target.value;
    render();
  });
  root.querySelector('#session-subagents-toggle')?.addEventListener('change', (e) => {
    state.showSubagents = e.target.checked;
    render();
  });
  root.querySelector('#session-search-input')?.addEventListener('input', (e) => {
    state.sessionSearch = e.target.value;
    render();
    const el = root.querySelector('#session-search-input');
    if (el) {
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }
  });

  root.querySelectorAll('[data-action="tick"]').forEach((btn) =>
    btn.addEventListener('click', () => void runTick()),
  );
  root.querySelector('[data-open-service]')?.addEventListener('click', (event) => {
    const action = event.currentTarget.dataset.openService;
    state.dialogMode = 'service';
    state.dialogTarget = { action };
    render();
  });
  root.querySelectorAll('[data-open-approve]').forEach((btn) =>
    btn.addEventListener('click', () => {
      const bid = btn.dataset.openApprove;
      const entry = findEntryById(inbox, allSessions, activeTab, bid);
      state.selectedId = bid;
      state.dialogMode = 'approve';
      state.dialogTarget = { bead_id: bid, title: entry?.title || bid };
      render();
    }),
  );
  root.querySelectorAll('[data-reply-bead]').forEach((btn) =>
    btn.addEventListener('click', () => {
      state.objectiveId = btn.dataset.replyBead || '';
      state.sessionRef = '';
      state.selectedId = state.objectiveId;
      state.composeOpen = true;
      render();
      root.querySelector('#new-message')?.focus();
    }),
  );
  root.querySelectorAll('[data-bind-session]').forEach((btn) =>
    btn.addEventListener('click', () => {
      const ref = btn.dataset.bindSession || '';
      state.selectedId = ref;
      state.sessionRef = ref;
      state.objectiveId = '';
      state.composeOpen = true;
      state.newExecutor = ref.startsWith('antigravity:') ? 'antigravity' : ref.startsWith('codex:') ? 'codex' : ref.startsWith('dsh:') ? 'dsh' : '';
      render();
      root.querySelector('#new-message')?.focus();
    }),
  );
  root.querySelectorAll('[data-host-navigate]').forEach((btn) =>
    btn.addEventListener('click', () => {
      try {
        const intent = JSON.parse(btn.dataset.hostNavigate || '{}');
        emitHostNavigationIntent(intent);
      } catch {
        setBanner('无法解析宿主会话跳转参数。', true);
        render();
      }
    }),
  );

  // Composer form
  const newForm = root.querySelector('#new-task-form');
  const objEl = root.querySelector('#new-obj');
  const newTitleEl = root.querySelector('#new-title');
  const newMsgEl = root.querySelector('#new-message');
  const newMsgErr = root.querySelector('#new-message-error');
  const newModeEl = root.querySelector('#new-mode');
  const newExecutorEl = root.querySelector('#new-executor');
  const newNowEl = root.querySelector('#new-now');
  const validateNewMsg = attachFieldValidation(newMsgEl, newMsgErr, '请输入任务需求或拍板指令。');

  objEl?.addEventListener('input', (e) => {
    const prevEmpty = !state.objectiveId.trim();
    state.objectiveId = e.target.value;
    if (prevEmpty !== !state.objectiveId.trim()) {
      render();
      const restored = root.querySelector('#new-obj');
      if (restored) {
        restored.focus();
        restored.setSelectionRange(restored.value.length, restored.value.length);
      }
    }
  });
  newTitleEl?.addEventListener('input', (e) => { state.newTitle = e.target.value; });
  newMsgEl?.addEventListener('input', (e) => { state.newMessage = e.target.value; });
  newModeEl?.addEventListener('change', (e) => { state.newMode = e.target.value; });
  newExecutorEl?.addEventListener('change', (e) => { state.newExecutor = e.target.value; });
  newNowEl?.addEventListener('change', (e) => { state.newNow = e.target.checked; });
  newMsgEl?.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      newForm?.requestSubmit();
    }
  });
  newForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    if (state.busy) return;
    if (validateNewMsg && !validateNewMsg()) {
      newMsgEl?.focus();
      return;
    }
    void submitNewTask();
  });

  // Native modal dialog wiring
  const dialog = root.querySelector('#confirm-dialog');
  if (dialog && typeof dialog.showModal === 'function') {
    if (!dialog.open) dialog.showModal();
    const approverInput = dialog.querySelector('#approver-input');
    const approverErr = dialog.querySelector('#approver-error');
    const bridgeSelect = dialog.querySelector('#service-bridge-select');
    const validateApprover = attachFieldValidation(approverInput, approverErr, '请输入批准人标识。');
    approverInput?.addEventListener('input', (e) => { state.approverName = e.target.value; });
    bridgeSelect?.addEventListener('change', (e) => { state.serviceBridge = e.target.value; });
    dialog.querySelector('[data-dialog-cancel]')?.addEventListener('click', () => {
      dialog.close('cancel');
    });
    dialog.querySelector('[data-dialog-confirm]')?.addEventListener('click', () => {
      if (state.busy) return;
      if (state.dialogMode === 'approve') {
        if (validateApprover && !validateApprover()) {
          approverInput?.focus();
          return;
        }
        const beadId = state.dialogTarget?.bead_id;
        dialog.close('confirm');
        if (beadId) void confirmApproveArchive(beadId);
      } else if (state.dialogMode === 'service') {
        const action = state.dialogTarget?.action;
        dialog.close('confirm');
        if (action) void confirmServiceAction(action);
      }
    });
    dialog.addEventListener('close', () => {
      dialog.returnValue = '';
      if (state.dialogMode) {
        state.dialogMode = null;
        state.dialogTarget = null;
        render();
      }
    });
  }
}

async function submitNewTask() {
  state.busy = true;
  setBanner('正在投递至 OPL Flow 队列…', false);
  render();
  try {
    const cleanObj = state.objectiveId.trim();
    const res = await callServer('opl_flow_send', {
      ...instanceArg(),
      ...(cleanObj ? { objective_id: cleanObj } : state.newTitle.trim() ? { title: state.newTitle.trim() } : {}),
      message: state.newMessage.trim(),
      execution_mode: state.newMode,
      ...(state.newExecutor ? { executor: state.newExecutor } : {}),
      ...(!cleanObj && state.sessionRef ? { session_ref: state.sessionRef } : {}),
      now: state.newNow,
      request_id: crypto.randomUUID(),
    });
    state.objectiveId = '';
    state.sessionRef = '';
    state.newTitle = '';
    state.newMessage = '';
    state.composeOpen = false;
    state.busy = false;
    state.activeTab = 'objectives';
    if (res.result?.bead_id) state.selectedId = res.result.bead_id;
    await refresh(res.result?.message || '已投递至 OPL Flow 队列。');
  } catch (error) {
    state.busy = false;
    setBanner(error?.message || '投递任务失败。', true);
    render();
  }
}

async function confirmApproveArchive(beadId) {
  state.busy = true;
  setBanner(`正在记录归档批准：${beadId}…`, false);
  render();
  try {
    const res = await callServer('opl_flow_approve_archive', {
      ...instanceArg(),
      bead_id: beadId,
      approved_by: state.approverName.trim() || 'owner',
      confirmed: true,
    });
    state.busy = false;
    await refresh(res.result?.message || `已记录归档批准：${beadId}。`);
  } catch (error) {
    state.busy = false;
    setBanner(error?.message || '归档批准失败。', true);
    render();
  }
}

async function runTick() {
  state.busy = true;
  setBanner('正在执行单次调度与状态对齐…', false);
  render();
  try {
    const res = await callServer('opl_flow_router_tick', { ...instanceArg() });
    state.busy = false;
    await refresh(res.result?.message || '已完成单次调度。');
  } catch (error) {
    state.busy = false;
    setBanner(error?.message || '单次调度执行失败。', true);
    render();
  }
}

async function confirmServiceAction(action) {
  state.busy = true;
  setBanner(action === 'up' ? '正在开启后台自动路由…' : '正在停止后台自动路由…', false);
  render();
  try {
    const res = await callServer('opl_flow_router_service', {
      ...instanceArg(),
      action,
      confirmed: true,
      ...(action === 'up' && state.serviceBridge ? { bridge: state.serviceBridge } : {}),
    });
    state.busy = false;
    await refresh(res.result?.message || '后台自动路由状态已更新。');
  } catch (error) {
    state.busy = false;
    setBanner(error?.message || '后台自动路由启停失败。', true);
    render();
  }
}

app.ontoolinput = (params) => {
  const args = record(params?.arguments);
  if (Object.keys(args).length > 0) {
    state.focus = { ...state.focus, ...args };
  }
};

app.ontoolresult = (params) => {
  if (params?.isError) {
    setBanner(record(params.structuredContent?.error).message || '读取失败。', true);
    render();
    return;
  }
  const payload = record(params?.structuredContent);
  if (payload.data || payload.focus || payload.presentation) {
    applyPayload(payload);
    setBanner('', false);
    render();
  }
};

app.onhostcontextchanged = applyHostContext;

await app.connect();
applyHostContext(app.getHostContext?.() || {});
