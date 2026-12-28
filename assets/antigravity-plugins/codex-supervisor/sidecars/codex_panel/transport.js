// Local Sidecar transport: communicates directly with 127.0.0.1 SidecarApp
// with zero external sandbox shim latency and native theme/fileView sync.
(() => {
  const READ_ONLY_TOOLS = new Set([
    "connect_panel",
    "read_panel",
    "read_usage",
    "read_settings",
    "read_draft",
    "model_catalog",
    "check_updates",
  ]);
  const SESSION_OPERATIONS = new Set(["archive_session", "unarchive_session", "rename_session", "reconcile_session"]);
  const params = new URLSearchParams(window.location.search);
  const conversationId = window.sidecar?.conversationId || params.get("conversationId") || "";
  const convToken = document.querySelector?.('meta[name="cs-conv-token"]')?.getAttribute?.("content") || "";

  function syncScheme() {
    const hostBg = getComputedStyle(document.documentElement).getPropertyValue?.("--background")?.trim?.() || "";
    if (hostBg) {
      const probe = document.createElement("span");
      probe.style.cssText = "position:absolute;visibility:hidden;color:var(--background)";
      document.documentElement.appendChild(probe);
      const c = getComputedStyle(probe).color;
      probe.remove();
      const nums = (c.match(/[\d.]+/g) || []).map(Number);
      if (nums.length >= 3) {
        const scale = c.startsWith("color(") ? 1 : 255;
        const [r, g, b] = nums.slice(0, 3).map(v => v / scale);
        const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        const theme = lum < 0.5 ? "dark" : "light";
        if (document.documentElement.dataset.theme !== theme) {
          document.documentElement.dataset.theme = theme;
        }
        return;
      }
    }
    const fallback = window.matchMedia?.("(prefers-color-scheme: dark)")?.matches ? "dark" : "light";
    if (document.documentElement.dataset.theme !== fallback) {
      document.documentElement.dataset.theme = fallback;
    }
  }

  syncScheme();
  if (typeof MutationObserver === "function") {
    new MutationObserver(syncScheme).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["style"],
    });
  }
  window.matchMedia?.("(prefers-color-scheme: dark)")?.addEventListener?.("change", syncScheme);

  async function callPanelTool(name, args, signal) {
    const fetcher = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const maxAttempts = READ_ONLY_TOOLS.has(name) ? 2 : 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      let response;
      try {
        response = await fetcher("/api/tool", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, args: args || {}, conversationId, ...(convToken ? { convToken } : {}) }),
          signal,
        });
      } catch (err) {
        if (err?.name === "AbortError" || signal?.aborted) throw err;
        if (attempt === maxAttempts) {
          const msg = READ_ONLY_TOOLS.has(name)
            ? "正在重新连接本地面板服务…"
            : name === "verify_usage"
              ? "本地面板服务连接中断，请重试核实用量。"
              : "本地面板服务连接中断，请刷新确认是否已保存。";
          throw Object.assign(new Error(msg), READ_ONLY_TOOLS.has(name) ? { code: "PANEL_RETRYABLE" } : {});
        }
        await new Promise(resolve => setTimeout(resolve, 500));
        signal?.throwIfAborted?.();
        continue;
      }
      if ((response.status === 502 || response.status === 503) && attempt < maxAttempts) {
        await new Promise(resolve => setTimeout(resolve, 500));
        signal?.throwIfAborted?.();
        continue;
      }
      let payload;
      try {
        payload = await response.json();
      } catch {
        const err = new Error(`本地面板响应异常（HTTP ${response.status}）。`);
        if (READ_ONLY_TOOLS.has(name) && (response.status === 502 || response.status === 503)) err.code = "PANEL_RETRYABLE";
        if (SESSION_OPERATIONS.has(name)) Object.assign(err, { outcome: "unknown", opId: args?.opId });
        throw err;
      }
      if (!response.ok || payload?.isError) {
        const err = new Error(payload?.error || `面板请求失败（HTTP ${response.status}）。`);
        err.status = response.status;
        for (const key of ["opId", "outcome", "descendants", "observedState", "stillBlocking", "reason", "canAutoStartBridge"]) {
          if (payload?.[key] !== undefined) err[key] = payload[key];
        }
        if (payload?.code) err.code = payload.code;
        else if (READ_ONLY_TOOLS.has(name) && (response.status === 502 || response.status === 503)) err.code = "PANEL_RETRYABLE";
        if (SESSION_OPERATIONS.has(name) && !err.outcome && (!payload?.isError || [502, 504].includes(response.status))) {
          Object.assign(err, { outcome: "unknown", opId: args?.opId });
        }
        throw err;
      }
      return payload?.result;
    }
  }

  function openExternalLink(url) {
    if (!/^https?:\/\//i.test(String(url || ""))) return Promise.resolve({ isError: true });
    window.open(url, "_blank", "noopener,noreferrer");
    return Promise.resolve({ isError: false });
  }

  async function openPanelFile(uri) {
    if (window.parent && window.parent !== window && typeof window.sidecar?.ui?.toggleAuxPane === "function") {
      window.sidecar.ui.toggleAuxPane({ tabType: "fileView", uri });
      return true;
    }
    return false;
  }

  function getWorkspaceUris(timeoutMs = 1500) {
    const getter = window.sidecar?.getWorkspaceUris;
    if (typeof getter !== "function") {
      return Promise.resolve({ ok: true, uris: [] });
    }
    let timeoutId;
    return Promise.race([
      Promise.resolve()
        .then(() => getter.call(window.sidecar))
        .then(uris => ({ ok: true, uris: Array.isArray(uris) ? uris : [] }))
        .catch(() => ({ ok: false, uris: [] })),
      new Promise(resolve => {
        timeoutId = setTimeout(() => resolve({ ok: false, timedOut: true, uris: [] }), timeoutMs);
      }),
    ]).finally(() => clearTimeout(timeoutId));
  }

  function onWorkspaceChange(listener) {
    const sub = window.sidecar?.onWorkspaceChange;
    if (typeof sub !== "function" || typeof listener !== "function") return () => {};
    try {
      const dispose = sub.call(window.sidecar, listener);
      if (typeof dispose === "function") return dispose;
      if (typeof dispose?.dispose === "function") return () => dispose.dispose();
      return () => {};
    } catch {
      return () => {};
    }
  }

  const panel = startPanel(callPanelTool, openExternalLink, openPanelFile, { getWorkspaceUris, onWorkspaceChange });
  panel.reset();
})();
