/**
 * Pure shared helpers for Codex session source classification,
 * workspace project key normalization, and subagent naming.
 * Used by both bridge-daemon.mjs and sidecars/codex_panel/main.mjs.
 */

const TOP_LEVEL_STRINGS = new Set(["cli", "vscode", "exec", "appserver", "app_server", "mcp"]);
const INTERNAL_SUBAGENT_STRINGS = new Set(["review", "compact", "memory_consolidation", "guardian"]);

/**
 * Normalize a raw SessionSource (object, JSON string, or bare string) into a structured record:
 *   kind: "top_level" | "subagent_spawn" | "internal_ignored" | "unknown"
 */
export function parseSessionSource(rawSource) {
  const empty = {
    kind: "unknown",
    rawKind: null,
    subagentKind: null,
    parentThreadId: null,
    depth: null,
    agentPath: null,
    agentNickname: null,
    agentRole: null,
  };
  if (rawSource === null || rawSource === undefined) return empty;

  let val = rawSource;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return empty;
    if (trimmed.startsWith("{") || trimmed.startsWith('"')) {
      try {
        val = JSON.parse(trimmed);
      } catch {
        // Fall through and treat as bare string
        val = trimmed;
      }
    } else {
      val = trimmed;
    }
  }

  if (typeof val === "string") {
    const lower = val.trim().toLowerCase();
    if (!lower || lower === "unknown") return empty;
    if (TOP_LEVEL_STRINGS.has(lower)) {
      return { ...empty, kind: "top_level", rawKind: val.trim() };
    }
    if (INTERNAL_SUBAGENT_STRINGS.has(lower)) {
      return { ...empty, kind: "internal_ignored", rawKind: val.trim(), subagentKind: lower };
    }
    return { ...empty, kind: "unknown", rawKind: val.trim() };
  }

  if (!val || typeof val !== "object" || Array.isArray(val)) return empty;

  // Custom top-level source: { custom: "..." }
  if (typeof val.custom === "string" && val.custom.trim()) {
    return { ...empty, kind: "top_level", rawKind: `custom:${val.custom.trim()}` };
  }

  // Upstream internal source: { internal: "guardian" | "memory_consolidation" | ... }
  if ("internal" in val && val.internal !== undefined && val.internal !== null) {
    const internalName =
      typeof val.internal === "string"
        ? val.internal.trim()
        : typeof val.internal === "object"
        ? Object.keys(val.internal)[0] || "internal"
        : String(val.internal);
    return {
      ...empty,
      kind: "internal_ignored",
      rawKind: `internal:${internalName}`,
      subagentKind: internalName || "internal",
    };
  }

  // Subagent source: JSON-RPC v2 uses camelCase `subAgent`, SQLite uses lowercase `subagent`
  const sub = "subAgent" in val ? val.subAgent : "subagent" in val ? val.subagent : undefined;
  if (sub !== undefined && sub !== null) {
    if (typeof sub === "string") {
      const s = sub.trim();
      return {
        ...empty,
        kind: "internal_ignored",
        rawKind: `subagent:${s}`,
        subagentKind: s || "subagent",
      };
    }
    if (typeof sub === "object" && !Array.isArray(sub)) {
      const spawn = sub.thread_spawn || sub.threadSpawn || null;
      if (spawn && typeof spawn === "object" && !Array.isArray(spawn)) {
        const parentThreadId =
          typeof spawn.parent_thread_id === "string" && spawn.parent_thread_id.trim()
            ? spawn.parent_thread_id.trim()
            : typeof spawn.parentThreadId === "string" && spawn.parentThreadId.trim()
            ? spawn.parentThreadId.trim()
            : null;
        const depthRaw = spawn.depth;
        const depth = Number.isInteger(depthRaw) && depthRaw >= 0 ? depthRaw : null;
        const agentPath =
          typeof spawn.agent_path === "string" && spawn.agent_path.trim()
            ? spawn.agent_path.trim()
            : typeof spawn.agentPath === "string" && spawn.agentPath.trim()
            ? spawn.agentPath.trim()
            : null;
        const agentNickname =
          typeof spawn.agent_nickname === "string" && spawn.agent_nickname.trim()
            ? spawn.agent_nickname.trim()
            : typeof spawn.agentNickname === "string" && spawn.agentNickname.trim()
            ? spawn.agentNickname.trim()
            : null;
        const agentRole =
          typeof spawn.agent_role === "string" && spawn.agent_role.trim()
            ? spawn.agent_role.trim()
            : typeof spawn.agentRole === "string" && spawn.agentRole.trim()
            ? spawn.agentRole.trim()
            : null;
        return {
          kind: "subagent_spawn",
          rawKind: "subagent:thread_spawn",
          subagentKind: "thread_spawn",
          parentThreadId,
          depth,
          agentPath,
          agentNickname,
          agentRole,
        };
      }
      if ("other" in sub) {
        const otherName = typeof sub.other === "string" && sub.other.trim() ? sub.other.trim() : "other";
        return {
          ...empty,
          kind: "internal_ignored",
          rawKind: `subagent:other:${otherName}`,
          subagentKind: otherName,
        };
      }
      const key = Object.keys(sub)[0] || "subagent";
      return {
        ...empty,
        kind: "internal_ignored",
        rawKind: `subagent:${key}`,
        subagentKind: key,
      };
    }
  }

  return empty;
}

/**
 * Clean extended Windows path prefixes while preserving UNC semantics:
 *   \\?\UNC\server\share\dir -> \\server\share\dir
 *   \\?\D:\foo\bar           -> D:\foo\bar
 */
export function cleanPathPrefix(rawPath) {
  if (!rawPath || typeof rawPath !== "string") return null;
  let s = rawPath.trim();
  if (!s) return null;
  if (/^\\\\\?\\UNC\\/i.test(s)) {
    return "\\\\" + s.slice(8);
  }
  if (/^\\\\\?\\/.test(s)) {
    return s.slice(4);
  }
  return s;
}

/**
 * Compute a stable project grouping key and display name from a workspace cwd.
 * - Preserves UNC share roots and Windows drive roots (`C:/`).
 * - Lowercases only Windows drive/UNC paths; preserves case on POSIX paths.
 */
export function normalizeProjectInfo(rawCwd) {
  const cleaned = cleanPathPrefix(rawCwd);
  if (!cleaned) {
    return { projectKey: "__ungrouped__", projectName: "未分组会话", cwd: null };
  }

  // UNC path: \\server\share\sub... or //server/share/sub...
  const isUnc = cleaned.startsWith("\\\\") || cleaned.startsWith("//");
  if (isUnc) {
    const body = cleaned.replace(/^[/\\]+/, "").replace(/\\/g, "/");
    const segs = body.split("/").filter(Boolean);
    if (segs.length === 0) {
      return { projectKey: "__ungrouped__", projectName: "未分组会话", cwd: cleaned };
    }
    const norm = "//" + segs.join("/");
    const projectKey = norm.toLowerCase();
    const projectName = segs.length >= 2 ? segs[segs.length - 1] : norm;
    return { projectKey, projectName, cwd: cleaned };
  }

  // Windows drive path: C:\foo\bar or C:/foo/bar or C:\
  const winDrive = cleaned.match(/^([a-zA-Z]):(?:[\\/]+(.*))?$/);
  if (winDrive) {
    const drive = winDrive[1].toLowerCase();
    const rest = (winDrive[2] || "").replace(/\\/g, "/").replace(/\/+$/, "");
    const projectKey = rest ? `${drive}:/${rest.toLowerCase()}` : `${drive}:/`;
    const parts = rest ? rest.split("/").filter(Boolean) : [];
    const projectName = parts.length > 0 ? parts[parts.length - 1] : `${winDrive[1].toUpperCase()}:\\`;
    return { projectKey, projectName, cwd: cleaned };
  }

  // POSIX path: /home/user/proj or /
  const posix = cleaned.replace(/\/+$/, "");
  if (!posix && cleaned.startsWith("/")) {
    return { projectKey: "/", projectName: "/", cwd: "/" };
  }
  const parts = posix.split("/").filter(Boolean);
  const projectName = parts.length > 0 ? parts[parts.length - 1] : posix || "未分组会话";
  return { projectKey: posix || "__ungrouped__", projectName, cwd: cleaned };
}

/**
 * Produce a concise tree label + full header label for a subagent thread.
 */
export function formatSubagentLabels({ agentPath, agentNickname, agentRole, subagentKind, threadId }) {
  let pathLeaf = null;
  if (typeof agentPath === "string" && agentPath.trim()) {
    const parts = agentPath.trim().split("/").filter(Boolean);
    pathLeaf = parts.length > 0 ? parts[parts.length - 1] : agentPath.trim();
  }
  const nick = typeof agentNickname === "string" && agentNickname.trim() ? agentNickname.trim() : null;
  const role = typeof agentRole === "string" && agentRole.trim() ? agentRole.trim() : null;
  const shortId = typeof threadId === "string" ? threadId.slice(0, 8) : "unknown";

  const shortName = pathLeaf || nick || role || (subagentKind && subagentKind !== "thread_spawn" ? `${subagentKind} ${shortId}` : `子代理 ${shortId}`);
  const fullName =
    pathLeaf && nick && pathLeaf.toLowerCase() !== nick.toLowerCase()
      ? `${pathLeaf} · ${nick}`
      : pathLeaf && role && pathLeaf.toLowerCase() !== role.toLowerCase()
      ? `${pathLeaf} · ${role}`
      : shortName;

  return { shortName, fullName };
}
