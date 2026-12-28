// agy-fast SessionStart Hook (bundled zero-dependency ESM)


// src/session-start.ts
import { promises as fs6 } from "node:fs";
import path8 from "node:path";
import { fileURLToPath } from "node:url";

// src/utils/output-filter.ts
var DEFAULT_INLINE_MAX_BYTES = 8800;
function sliceUtf8Bytes(text, maxBytes) {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return "";
  const limit = Math.trunc(maxBytes);
  if (limit <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= limit) return text;
  let bytes = 0;
  let endIndex = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i);
    const unitLen = cp > 65535 ? 2 : 1;
    const chBytes = cp <= 127 ? 1 : cp <= 2047 ? 2 : cp <= 65535 ? 3 : 4;
    if (bytes + chBytes > limit) break;
    bytes += chBytes;
    i += unitLen;
    endIndex = i;
  }
  return text.slice(0, endIndex);
}
function truncateWithByteNotice(text, maxBytes) {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return "";
  const limit = Math.trunc(maxBytes);
  if (limit <= 0) return "";
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes <= limit) return text;
  if (limit < 56) {
    if (limit <= 3) return sliceUtf8Bytes(text, limit);
    return `${sliceUtf8Bytes(text, limit - 3)}...`;
  }
  const maxNoticeBytes = Buffer.byteLength(
    `
... [truncated: showed ${totalBytes} of ${totalBytes} bytes]`,
    "utf8"
  );
  const cutoffBytes = Math.max(0, limit - maxNoticeBytes);
  if (cutoffBytes < 8) {
    return `${sliceUtf8Bytes(text, limit - 3)}...`;
  }
  let slice = sliceUtf8Bytes(text, cutoffBytes);
  const lastNewline = slice.lastIndexOf("\n");
  if (lastNewline > 0 && Buffer.byteLength(slice.slice(0, lastNewline), "utf8") > cutoffBytes * 0.6) {
    slice = slice.slice(0, lastNewline);
  }
  const shownBytes = Buffer.byteLength(slice, "utf8");
  const result = `${slice}
... [truncated: showed ${shownBytes} of ${totalBytes} bytes]`;
  return Buffer.byteLength(result, "utf8") <= limit ? result : sliceUtf8Bytes(result, limit);
}
function sliceSafeChars(text, maxChars) {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return "";
  const limit = Math.trunc(maxChars);
  if (limit <= 0) return "";
  if (text.length <= limit) return text;
  let end = limit;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 55296 && lastCode <= 56319) {
    end -= 1;
  }
  return text.slice(0, end);
}

// src/utils/host-compat.ts
import { promises as fsp } from "node:fs";
import os2 from "node:os";
import path2 from "node:path";

// src/utils/exec-utils.ts
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
var DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
var WINDOWS_CODEPAGE_LABELS = {
  866: "ibm866",
  874: "windows-874",
  936: "gb18030",
  54936: "gb18030",
  950: "big5",
  932: "shift_jis",
  949: "euc-kr",
  1250: "windows-1250",
  1251: "windows-1251",
  1252: "windows-1252",
  1253: "windows-1253",
  1254: "windows-1254",
  1255: "windows-1255",
  1256: "windows-1256",
  1257: "windows-1257",
  1258: "windows-1258",
  65001: "utf-8"
};
var strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true });
var cachedWindowsFallbackEncoding;
var fallbackDecoderCache = /* @__PURE__ */ new Map();
function parseWindowsCodePage(output) {
  const match = /\b(\d{3,5})\b/.exec(output);
  if (!match) return null;
  const cp = Number.parseInt(match[1], 10);
  const mapped = WINDOWS_CODEPAGE_LABELS[cp];
  return mapped && mapped !== "utf-8" ? mapped : null;
}
function stripTrailingIncompleteUtf8(buf) {
  if (buf.length === 0) return buf;
  let i = buf.length - 1;
  const minIdx = Math.max(0, buf.length - 4);
  while (i >= minIdx && (buf[i] & 192) === 128) {
    i--;
  }
  if (i < minIdx) return buf;
  const lead = buf[i];
  if ((lead & 128) === 0) return buf;
  let expectedLen = 0;
  if ((lead & 224) === 192) expectedLen = 2;
  else if ((lead & 240) === 224) expectedLen = 3;
  else if ((lead & 248) === 240) expectedLen = 4;
  else return buf;
  return buf.length - i < expectedLen ? buf.subarray(0, i) : buf;
}
function getWindowsSystem32Binary(name) {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || "";
  if (systemRoot) {
    return {
      bin: path.join(systemRoot, "System32", name),
      cwd: systemRoot
    };
  }
  return { bin: name, cwd: process.cwd() };
}
function getWindowsFallbackEncoding() {
  if (cachedWindowsFallbackEncoding !== void 0) {
    return cachedWindowsFallbackEncoding;
  }
  try {
    const { bin: chcpBin, cwd } = getWindowsSystem32Binary("chcp.com");
    const res = spawnSync(chcpBin, [], {
      cwd,
      encoding: "latin1",
      timeout: 1500,
      windowsHide: true
    });
    if (!res.error && res.status === 0) {
      const mapped = parseWindowsCodePage(res.stdout || "");
      if (mapped) {
        cachedWindowsFallbackEncoding = mapped;
        return cachedWindowsFallbackEncoding;
      }
    }
  } catch {
  }
  cachedWindowsFallbackEncoding = null;
  return null;
}
function decodeProcessOutput(buf, truncated = false, fallbackEncoding) {
  if (buf.length === 0) return "";
  const candidate = truncated ? stripTrailingIncompleteUtf8(buf) : buf;
  try {
    return strictUtf8Decoder.decode(candidate);
  } catch {
    const label = fallbackEncoding ?? (process.platform === "win32" ? getWindowsFallbackEncoding() : null);
    if (!label || label === "utf-8") {
      return buf.toString("utf8");
    }
    let decoder;
    try {
      const cached = fallbackDecoderCache.get(label);
      if (cached) {
        decoder = cached;
      } else {
        decoder = new TextDecoder(label);
        fallbackDecoderCache.set(label, decoder);
      }
    } catch {
      return buf.toString("utf8");
    }
    if (buf.indexOf(10) === -1) {
      return decoder.decode(buf);
    }
    const parts = [];
    let offset = 0;
    while (offset < buf.length) {
      const nl = buf.indexOf(10, offset);
      const end = nl === -1 ? buf.length : nl + 1;
      const line = buf.subarray(offset, end);
      const lineCandidate = truncated && end === buf.length ? stripTrailingIncompleteUtf8(line) : line;
      try {
        parts.push(strictUtf8Decoder.decode(lineCandidate));
      } catch {
        parts.push(decoder.decode(line));
      }
      offset = end;
    }
    return parts.join("");
  }
}
var MCP_CALL_BUDGET_SEC = 150;
var activeChildTrees = /* @__PURE__ */ new Map();
function killChildTree(pid, detached) {
  if (!pid) return null;
  if (process.platform === "win32") {
    const fallbackKill = () => {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
      }
    };
    try {
      const { bin: taskkillBin, cwd } = getWindowsSystem32Binary("taskkill.exe");
      const killer = spawn(taskkillBin, ["/PID", String(pid), "/T", "/F"], {
        cwd,
        stdio: "ignore",
        windowsHide: true
      });
      killer.on("error", fallbackKill);
      killer.unref();
    } catch {
      fallbackKill();
    }
    return null;
  }
  try {
    if (detached) {
      process.kill(-pid, "SIGTERM");
    } else {
      process.kill(pid, "SIGTERM");
    }
  } catch {
  }
  const sigkillTimer = setTimeout(() => {
    try {
      if (detached) {
        process.kill(-pid, "SIGKILL");
      } else {
        process.kill(pid, "SIGKILL");
      }
    } catch {
    }
  }, 400);
  sigkillTimer.unref();
  return sigkillTimer;
}
function execBinaryAsync(bin, args, options) {
  return spawnAndCollect(bin, args, false, options);
}
function hasDefinedEnvKey(env, key, platform) {
  if (env[key] !== void 0) return true;
  if (platform !== "win32") return false;
  const upper = key.toUpperCase();
  for (const existing of Object.keys(env)) {
    if (existing.toUpperCase() === upper && env[existing] !== void 0) {
      return true;
    }
  }
  return false;
}
function withNonInteractiveGitEnv(baseEnv, platform = process.platform) {
  const effectiveBase = baseEnv === void 0 || baseEnv === process.env ? buildSpawnEnv(process.env, platform) : baseEnv;
  const result = { ...effectiveBase };
  if (!hasDefinedEnvKey(effectiveBase, "GIT_TERMINAL_PROMPT", platform)) {
    result.GIT_TERMINAL_PROMPT = "0";
  }
  if (!hasDefinedEnvKey(effectiveBase, "GCM_INTERACTIVE", platform)) {
    result.GCM_INTERACTIVE = "never";
  }
  return result;
}
function getHomeDirSafe(env = process.env, platform = process.platform) {
  try {
    if (platform === "win32") {
      const driveHome = env.HOMEDRIVE && env.HOMEPATH ? `${env.HOMEDRIVE}${env.HOMEPATH}` : "";
      return env.USERPROFILE || driveHome || env.HOME || os.homedir();
    }
    return env.HOME || env.USERPROFILE || os.homedir();
  } catch {
    return "";
  }
}
function isExecutableFileSync(filePath, platform = process.platform) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (platform !== "win32") {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}
function getEnvPathKeyAndValue(env, platform = process.platform) {
  if (platform !== "win32") {
    return { key: "PATH", value: env.PATH ?? "" };
  }
  const keys = Object.keys(env);
  let matchedKey;
  for (let i = keys.length - 1; i >= 0; i--) {
    const k = keys[i];
    if (k.toUpperCase() === "PATH") {
      if (env[k] !== void 0) {
        return { key: k, value: env[k] };
      }
      if (matchedKey === void 0) {
        matchedKey = k;
      }
    }
  }
  return { key: matchedKey ?? "PATH", value: "" };
}
var cachedEnrichedPathKey = null;
var cachedEnrichedPathValue = null;
function buildEnrichedPath(env = process.env, platform = process.platform) {
  const { value: rawPath } = getEnvPathKeyAndValue(env, platform);
  if (rawPath.trim() === "") return rawPath;
  const home = getHomeDirSafe(env, platform);
  const cacheKey = `${platform}|${rawPath}|${home}|${process.execPath}`;
  if (cachedEnrichedPathKey === cacheKey && cachedEnrichedPathValue !== null) {
    return cachedEnrichedPathValue;
  }
  const delim = platform === "win32" ? ";" : ":";
  const existing = rawPath.split(delim).filter(Boolean);
  const compareNorm = (p) => {
    const cleaned = p.trim().replace(/^"+|"+$/g, "").trim();
    if (!cleaned) return "";
    return platform === "win32" || platform === "darwin" ? path.resolve(cleaned).toLowerCase() : path.resolve(cleaned);
  };
  const seen = new Set(existing.map(compareNorm).filter(Boolean));
  const result = [...existing];
  const addDir = (dir) => {
    if (!dir) return;
    const norm = compareNorm(dir);
    if (!norm || seen.has(norm)) return;
    try {
      if (!fs.statSync(dir).isDirectory()) return;
    } catch {
      return;
    }
    seen.add(norm);
    result.push(dir);
  };
  addDir(path.dirname(process.execPath));
  if (platform !== "win32") {
    for (const stdDir of [
      home ? path.join(home, ".local", "bin") : "",
      home ? path.join(home, ".cargo", "bin") : "",
      home ? path.join(home, ".volta", "bin") : "",
      home ? path.join(home, ".bun", "bin") : "",
      "/opt/homebrew/bin",
      "/opt/homebrew/sbin",
      "/usr/local/bin"
    ]) {
      addDir(stdDir);
    }
  }
  cachedEnrichedPathKey = cacheKey;
  cachedEnrichedPathValue = result.join(delim);
  return cachedEnrichedPathValue;
}
function buildSpawnEnv(env, platform = process.platform) {
  const { key: pathKey, value: current } = getEnvPathKeyAndValue(env, platform);
  const pathKeys = platform === "win32" ? Object.keys(env).filter((k) => k.toUpperCase() === "PATH") : [];
  const hasDuplicatePathKeys = pathKeys.length > 1;
  const enriched = current.trim() === "" ? current : buildEnrichedPath(env, platform);
  if (!hasDuplicatePathKeys && enriched === current) {
    return env;
  }
  const next = { ...env };
  if (platform === "win32") {
    for (const k of pathKeys) {
      if (k !== pathKey) {
        delete next[k];
      }
    }
  }
  next[pathKey] = enriched;
  return next;
}
var TERMUX_DEFAULT_PREFIX = "/data/data/com.termux/files/usr";
var TERMUX_DEFAULT_SH = `${TERMUX_DEFAULT_PREFIX}/bin/sh`;
var NON_POSIX_SHELL_RE = /(?:^|\/)(?:fish|nu|nushell|csh|tcsh|pwsh)$/i;
function resolvePosixShellOption(env = process.env, platform = process.platform, checkExecutable = (p) => isExecutableFileSync(p, platform)) {
  if (platform === "win32") return true;
  const isAndroid = platform === "android";
  const rawPrefix = env.PREFIX?.trim() ?? "";
  const prefix = rawPrefix && path.posix.isAbsolute(rawPrefix) ? path.posix.normalize(rawPrefix).replace(/\/+$/, "") : "";
  const hasAndroidPrefix = Boolean(
    prefix && (isAndroid || Boolean(env.TERMUX_VERSION) || /^\/data\/(?:data|user\/\d+)\//.test(prefix))
  );
  if (!isAndroid && !hasAndroidPrefix) {
    if (checkExecutable("/bin/sh")) {
      return true;
    }
  } else if (!prefix || prefix === TERMUX_DEFAULT_PREFIX) {
    if (checkExecutable(TERMUX_DEFAULT_SH)) {
      return true;
    }
  }
  const candidates = [];
  if (prefix) {
    candidates.push(path.posix.join(prefix, "bin", "sh"));
  }
  const { value: rawPath } = getEnvPathKeyAndValue(env, platform);
  if (rawPath) {
    for (const rawDir of rawPath.split(":")) {
      const dir = rawDir.trim();
      if (dir && path.posix.isAbsolute(dir)) {
        candidates.push(path.posix.join(dir, "sh"));
      }
    }
  }
  candidates.push("/bin/sh", "/system/bin/sh", TERMUX_DEFAULT_SH);
  const seen = /* @__PURE__ */ new Set();
  for (const cand of candidates) {
    if (seen.has(cand)) continue;
    seen.add(cand);
    if (checkExecutable(cand)) {
      return cand;
    }
  }
  const envShell = env.SHELL?.trim() ?? "";
  if (envShell && path.posix.isAbsolute(envShell) && !NON_POSIX_SHELL_RE.test(envShell) && checkExecutable(envShell)) {
    return envShell;
  }
  return true;
}
function spawnAndCollect(commandOrBin, args, shell, options) {
  if (options.signal?.aborted) {
    return Promise.resolve({
      exitCode: null,
      signal: null,
      timedOut: false,
      aborted: true,
      durationMs: 0,
      stdout: "",
      stderr: "",
      truncated: false
    });
  }
  const startMs = Date.now();
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const detached = process.platform !== "win32";
  return new Promise((resolve) => {
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    const stdoutChunks = [];
    const stderrChunks = [];
    const spawnEnv = options.env !== void 0 ? options.env : buildSpawnEnv(process.env);
    const effectiveShell = shell === true && process.platform !== "win32" ? resolvePosixShellOption(spawnEnv, process.platform) : shell;
    let child;
    try {
      child = spawn(commandOrBin, args, {
        cwd: options.cwd,
        shell: effectiveShell,
        detached,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: spawnEnv
      });
    } catch (err) {
      resolve({
        exitCode: null,
        signal: null,
        timedOut: false,
        durationMs: Date.now() - startMs,
        stdout: "",
        stderr: "",
        truncated: false,
        error: err instanceof Error ? err.message : String(err)
      });
      return;
    }
    if (child.pid) {
      activeChildTrees.set(child.pid, detached);
    }
    let settleFallbackTimer = null;
    let onAbort = null;
    const timer = setTimeout(() => {
      if (settled || aborted || timedOut) return;
      timedOut = true;
      killChildTree(child.pid, detached);
      settleFallbackTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(null, "SIGKILL");
      }, 1500);
      settleFallbackTimer.unref();
    }, Math.max(100, options.timeoutMs));
    timer.unref();
    const finish = (exitCode, signal, error) => {
      if (settled) return;
      settled = true;
      if (child.pid) {
        activeChildTrees.delete(child.pid);
      }
      clearTimeout(timer);
      if (settleFallbackTimer) clearTimeout(settleFallbackTimer);
      if (onAbort) {
        options.signal?.removeEventListener("abort", onAbort);
      }
      resolve({
        exitCode,
        signal,
        timedOut,
        ...aborted ? { aborted: true } : {},
        durationMs: Date.now() - startMs,
        stdout: decodeProcessOutput(Buffer.concat(stdoutChunks), stdoutTruncated),
        stderr: decodeProcessOutput(Buffer.concat(stderrChunks), stderrTruncated),
        truncated: stdoutTruncated || stderrTruncated,
        error
      });
    };
    child.stdout?.on("data", (chunk) => {
      if (stdoutBytes >= maxOutputBytes) {
        stdoutTruncated = true;
        return;
      }
      const remaining = maxOutputBytes - stdoutBytes;
      if (chunk.length > remaining) {
        stdoutChunks.push(chunk.subarray(0, remaining));
        stdoutBytes += remaining;
        stdoutTruncated = true;
      } else {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      }
    });
    child.stderr?.on("data", (chunk) => {
      if (stderrBytes >= maxOutputBytes) {
        stderrTruncated = true;
        return;
      }
      const remaining = maxOutputBytes - stderrBytes;
      if (chunk.length > remaining) {
        stderrChunks.push(chunk.subarray(0, remaining));
        stderrBytes += remaining;
        stderrTruncated = true;
      } else {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      }
    });
    child.on("error", (err) => {
      finish(null, null, err.message);
    });
    child.on("close", (code, signal) => {
      finish(code, signal);
    });
    if (options.signal) {
      onAbort = () => {
        if (settled || timedOut || aborted) return;
        aborted = true;
        clearTimeout(timer);
        killChildTree(child.pid, detached);
        settleFallbackTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(null, "SIGKILL");
        }, 1500);
        settleFallbackTimer.unref();
      };
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

// src/utils/host-compat.ts
var HOST_COMPAT_RULES = [
  {
    id: "agy-cli-1.5-call-mcp-tool-empty-edits",
    surface: "cli",
    minVersion: "1.5.0",
    // Antigravity CLI >= 1.5.8 supports `"eager": true` in mcp_config.json,
    // which registers typed native mcp_agy-fast_fast_* tools and bypasses
    // lazy call_mcp_tool altogether (keeping token-saving native array edits).
    // Pre-eager CLI 1.5.0-1.5.7 keeps the JSON-string workaround automatically;
    // any lazy/custom setup can still opt in via AGY_FAST_EDITS_FORMAT=string.
    maxVersionExclusive: "1.5.8",
    editsFormat: "string",
    reason: "Pre-eager Antigravity CLI 1.5.0-1.5.7 loads tools lazily via call_mcp_tool where long native edits arrays can drop to []; JSON array string avoids payload loss"
  }
];
function parseHostSemverParts(raw) {
  const m = /(?:^|[^0-9.])v?(\d+)\.(\d+)\.(\d+)(?:\.\d+)?(?:-([0-9A-Za-z.-]+))?(?:$|[^0-9.])/.exec(
    raw.trim()
  );
  if (!m) return null;
  const major = Number.parseInt(m[1], 10);
  const minor = Number.parseInt(m[2], 10);
  const patch = Number.parseInt(m[3], 10);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch) || major > 999999 || minor > 999999 || patch > 999999) {
    return null;
  }
  return { major, minor, patch, prerelease: m[4] ?? null };
}
function formatHostSemverParts(parts) {
  const base = `${parts.major}.${parts.minor}.${parts.patch}`;
  return parts.prerelease ? `${base}-${parts.prerelease}` : base;
}
function comparePrerelease(a, b) {
  const aParts = a.split(".");
  const bParts = b.split(".");
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i++) {
    const ai = aParts[i];
    const bi = bParts[i];
    if (ai === void 0) return -1;
    if (bi === void 0) return 1;
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const diff = Number.parseInt(ai, 10) - Number.parseInt(bi, 10);
      if (diff !== 0) return diff > 0 ? 1 : -1;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else {
      return ai < bi ? -1 : 1;
    }
  }
  return 0;
}
function compareHostSemver(a, b) {
  const pa = parseHostSemverParts(a);
  const pb = parseHostSemverParts(b);
  if (!pa || !pb) return a.localeCompare(b);
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (pa.prerelease === pb.prerelease) return 0;
  if (pa.prerelease === null) return 1;
  if (pb.prerelease === null) return -1;
  return comparePrerelease(pa.prerelease, pb.prerelease);
}
function parseEditsFormatMode(raw) {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (v === "auto" || v === "array" || v === "string") return v;
  return null;
}
function parseHostOverride(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  const m = /^(cli|desktop|app|antigravity|ide|unknown)(?:[@\-/\s](.+))?$/.exec(trimmed);
  if (!m) return null;
  const surface = m[1] === "app" || m[1] === "antigravity" ? "desktop" : m[1];
  if (m[2] !== void 0) {
    const parts = parseHostSemverParts(m[2]);
    if (!parts) return null;
    return { surface, version: formatHostSemverParts(parts) };
  }
  return { surface, version: null };
}
var EXPLICIT_THIRD_PARTY_CLIENT_RE = /^(?:claude(?:[-_\s]|$)|cursor(?:[-_\s]|$)|windsurf(?:[-_\s]|$)|vscode(?:[-_\s]|$)|visual[\s_-]+studio[\s_-]+code|codex(?:[-_\s]|$)|zed(?:[-_\s]|$)|cline(?:[-_\s]|$)|roo[-_\s]?code|continue(?:[-_\s]|$)|opencode(?:[-_\s]|$)|aider(?:[-_\s]|$)|goose(?:[-_\s]|$)|jetbrains(?:[-_\s]|$)|neovim(?:[-_\s]|$)|nvim(?:[-_\s]|$)|emacs(?:[-_\s]|$)|mcp[-_\s]?inspector(?:[-_\s]|$))/i;
function isExplicitThirdPartyClient(rawName) {
  if (typeof rawName !== "string") return false;
  return EXPLICIT_THIRD_PARTY_CLIENT_RE.test(rawName.trim());
}
function parseSurfaceFromClientName(rawName) {
  if (typeof rawName !== "string") return null;
  const s = rawName.trim().toLowerCase();
  if (!s || s.startsWith("agy-fast")) return null;
  if (/^(?:google[-_\s]?)?antigravity[-_\s]?cli$/.test(s) || /^agy(?:[-_\s]?cli)?$/.test(s)) {
    return "cli";
  }
  if (/^(?:google[-_\s]?)?antigravity[-_\s]?ide$/.test(s)) {
    return "ide";
  }
  if (/^(?:google[-_\s]?)?antigravity(?:[-_\s]?(?:2\.0|app|desktop|hub))?$/.test(s) || /^hub$/.test(s)) {
    return "desktop";
  }
  return null;
}
function parseLsVersion(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parts = parseHostSemverParts(trimmed);
  const version = parts ? formatHostSemverParts(parts) : null;
  if (/^(?:antigravity[-_\s]?)?cli(?:[-_/@\s]|$)/i.test(trimmed)) {
    return { surface: "cli", version };
  }
  if (/^(?:antigravity[-_\s]?)?ide(?:[-_/@\s]|$)/i.test(trimmed)) {
    return { surface: "ide", version };
  }
  if (/^(?:antigravity[-_\s]?)?(?:desktop|app)(?:[-_/@\s]|$)/i.test(trimmed)) {
    return { surface: "desktop", version };
  }
  if (/^antigravity(?:[-_/@\s]|$)/i.test(trimmed)) {
    return { surface: "desktop", version };
  }
  if (version) {
    return { surface: null, version };
  }
  return null;
}
function parseSurfaceFromPath(rawPath, allowTrailingAppDir = false) {
  if (typeof rawPath !== "string" || !rawPath.trim()) return null;
  const segs = rawPath.trim().replace(/\\/g, "/").split("/").filter(Boolean).map((s) => s.toLowerCase());
  for (let i = 0; i < segs.length - 1; i++) {
    if (segs[i] !== ".gemini") continue;
    const next = segs[i + 1];
    if (next === "antigravity-cli") return "cli";
    if (next === "antigravity-ide") return "ide";
    if (next === "antigravity") return "desktop";
  }
  if (allowTrailingAppDir && segs.length > 0) {
    const tail = segs[segs.length - 1];
    if (tail === "antigravity-cli") return "cli";
    if (tail === "antigravity-ide") return "ide";
    if (tail === "antigravity") return "desktop";
  }
  return null;
}
function detectHostIdentity(signals = {}) {
  const env = signals.env ?? process.env;
  const rawClientName = typeof signals.clientInfo?.name === "string" && signals.clientInfo.name.trim() ? signals.clientInfo.name.trim() : void 0;
  const rawClientVersion = typeof signals.clientInfo?.version === "string" && signals.clientInfo.version.trim() ? signals.clientInfo.version.trim() : void 0;
  const modelName = typeof signals.modelName === "string" && signals.modelName.trim() ? signals.modelName.trim() : void 0;
  const override = parseHostOverride(env.AGY_FAST_HOST);
  if (override) {
    return {
      surface: override.surface,
      version: override.version,
      source: "override",
      rawClientName,
      rawClientVersion,
      modelName
    };
  }
  if (isExplicitThirdPartyClient(rawClientName)) {
    return {
      surface: "unknown",
      version: null,
      source: "mcp:client-info",
      rawClientName,
      rawClientVersion,
      modelName
    };
  }
  const clientSurface = parseSurfaceFromClientName(rawClientName);
  const clientVerParts = clientSurface && rawClientVersion ? parseHostSemverParts(rawClientVersion) : null;
  const clientVersion = clientVerParts ? formatHostSemverParts(clientVerParts) : null;
  const hookSurface = parseSurfaceFromPath(signals.transcriptPath) ?? parseSurfaceFromPath(signals.artifactDirectoryPath);
  const lsInfo = parseLsVersion(env.ANTIGRAVITY_LS_VERSION);
  const appDataSurface = parseSurfaceFromPath(env.ANTIGRAVITY_APP_DATA_DIR, true);
  let surface = "unknown";
  let source = "unknown";
  if (clientSurface) {
    surface = clientSurface;
    source = "mcp:client-info";
  } else if (hookSurface) {
    surface = hookSurface;
    source = "hook:path";
  } else if (lsInfo?.surface) {
    surface = lsInfo.surface;
    source = "env:ls-version";
  } else if (appDataSurface) {
    surface = appDataSurface;
    source = "env:app-data-dir";
  }
  let version = null;
  if (clientSurface === surface && clientVersion) {
    version = clientVersion;
  } else if (surface !== "unknown" && lsInfo?.version && (lsInfo.surface === null || lsInfo.surface === surface)) {
    version = lsInfo.version;
  }
  return {
    surface,
    version,
    source,
    rawClientName,
    rawClientVersion,
    modelName
  };
}
function ruleMatchesIdentity(rule, identity) {
  if (rule.surface !== identity.surface) return false;
  if (rule.minVersion !== void 0 || rule.maxVersionExclusive !== void 0) {
    if (!identity.version) return false;
    if (rule.minVersion !== void 0 && compareHostSemver(identity.version, rule.minVersion) < 0) {
      return false;
    }
    if (rule.maxVersionExclusive !== void 0 && compareHostSemver(identity.version, rule.maxVersionExclusive) >= 0) {
      return false;
    }
  }
  return true;
}
function resolveHostCompat(signals = {}, rules = HOST_COMPAT_RULES) {
  const env = signals.env ?? process.env;
  const identity = detectHostIdentity(signals);
  let ruleEditsFormat;
  let callBudgetSec = MCP_CALL_BUDGET_SEC;
  let inlineMaxBytes = DEFAULT_INLINE_MAX_BYTES;
  const matchedRuleIds = [];
  const reasons = [];
  for (const rule of rules) {
    if (!ruleMatchesIdentity(rule, identity)) continue;
    matchedRuleIds.push(rule.id);
    if (rule.editsFormat !== void 0) ruleEditsFormat = rule.editsFormat;
    if (rule.callBudgetSec !== void 0) callBudgetSec = rule.callBudgetSec;
    if (rule.inlineMaxBytes !== void 0) inlineMaxBytes = rule.inlineMaxBytes;
    if (rule.reason) reasons.push(rule.reason);
  }
  const envMode = parseEditsFormatMode(env.AGY_FAST_EDITS_FORMAT);
  const cfgMode = parseEditsFormatMode(signals.configEditsFormat);
  let editsFormat = "array";
  let editsFormatSource = "token-saving-default";
  let reason = reasons[0] ?? "Defaulting to native array edits for lower output token usage (~2.6-3.3x cheaper than double-escaped JSON strings)";
  if (envMode === "array" || envMode === "string") {
    editsFormat = envMode;
    editsFormatSource = "env-override";
    reason = `Forced by AGY_FAST_EDITS_FORMAT=${envMode}`;
  } else if (envMode !== "auto" && (cfgMode === "array" || cfgMode === "string")) {
    editsFormat = cfgMode;
    editsFormatSource = "config-override";
    reason = `Configured in agy-fast config.json (editsFormat=${cfgMode})`;
  } else if (ruleEditsFormat !== void 0) {
    editsFormat = ruleEditsFormat;
    editsFormatSource = "compat-rule";
  }
  return {
    identity,
    editsFormat,
    editsFormatSource,
    callBudgetSec,
    inlineMaxBytes,
    matchedRuleIds,
    reason
  };
}
function formatHostLabel(identity) {
  return identity.version ? `${identity.surface}@${identity.version}` : identity.surface;
}
function formatSessionStartCompatNotice(compat) {
  if (compat.editsFormat !== "string") return null;
  const hostLabel = formatHostLabel(compat.identity);
  return `[agy-fast compat] host=${hostLabel} | apply_edits.edits (lazy call_mcp_tool mode): pass as JSON array string (not native array) to avoid call_mcp_tool [] drops.`;
}
function getConfigPath(env = process.env) {
  const custom = env.AGY_FAST_CACHE_DIR?.trim();
  const home = process.platform === "win32" ? env.USERPROFILE || env.HOME || os2.homedir() : env.HOME || env.USERPROFILE || os2.homedir();
  const cacheDir = custom ? path2.resolve(custom) : path2.join(home, ".gemini", "cache", "agy-fast");
  return path2.join(cacheDir, "config.json");
}
async function readSavedEditsFormat(env = process.env) {
  try {
    const raw = await fsp.readFile(getConfigPath(env), "utf8");
    const parsed = JSON.parse(raw);
    return parseEditsFormatMode(parsed?.editsFormat) ?? void 0;
  } catch {
    return void 0;
  }
}

// src/utils/snapshot.ts
import { promises as fs2 } from "node:fs";
import os3 from "node:os";
import path3 from "node:path";
import { performance } from "node:perf_hooks";

// src/utils/gitignore.ts
var MAX_IGNORE_FILE_BYTES = 256 * 1024;
var MAX_IGNORE_PATTERN_LENGTH = 1024;
var MAX_IGNORE_RULES_PER_FILE = 4096;
function stripUnescapedTrailingSpaces(line) {
  let end = line.length;
  while (end > 0 && line[end - 1] === " ") {
    let bs = 0;
    for (let k = end - 2; k >= 0 && line[k] === "\\"; k--) bs++;
    if (bs % 2 === 1) break;
    end--;
  }
  return line.slice(0, end);
}
function stripUnescapedTrailingSlashes(pat) {
  let end = pat.length;
  let dirOnly = false;
  while (end > 0 && pat[end - 1] === "/") {
    let bs = 0;
    for (let k = end - 2; k >= 0 && pat[k] === "\\"; k--) bs++;
    if (bs % 2 === 1) break;
    dirOnly = true;
    end--;
  }
  return { pat: pat.slice(0, end), dirOnly };
}
function splitPatternSegments(pat) {
  const segs = [];
  let start = 0;
  let i = 0;
  while (i < pat.length) {
    const ch = pat[i];
    if (ch === "\\" && i + 1 < pat.length) {
      i += 2;
      continue;
    }
    if (ch === "[") {
      const close = findClosingBracket(pat, i);
      if (close !== -1) {
        i = close + 1;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === "/") {
      segs.push(pat.slice(start, i));
      start = i + 1;
      i += 1;
      continue;
    }
    i += 1;
  }
  segs.push(pat.slice(start));
  return segs;
}
function findClosingBracket(str, openIdx) {
  let i = openIdx + 1;
  if (i < str.length && (str[i] === "!" || str[i] === "^")) i++;
  if (i < str.length && str[i] === "]") i++;
  while (i < str.length) {
    const ch = str[i];
    if (ch === "\\" && i + 1 < str.length) {
      i += 2;
      continue;
    }
    if (ch === "]") return i;
    i++;
  }
  return -1;
}
function parseCharClass(seg, openIdx, closeIdx) {
  let i = openIdx + 1;
  let negated = false;
  if (i < closeIdx && (seg[i] === "!" || seg[i] === "^")) {
    negated = true;
    i++;
  }
  const singles = /* @__PURE__ */ new Set();
  const ranges = [];
  const readUnit = () => {
    if (seg[i] === "\\" && i + 1 < closeIdx) {
      const code2 = seg.charCodeAt(i + 1);
      i += 2;
      return { code: code2, escaped: true };
    }
    const code = seg.charCodeAt(i);
    i += 1;
    return { code, escaped: false };
  };
  while (i < closeIdx) {
    const first = readUnit();
    if (i + 1 < closeIdx && seg[i] === "-") {
      i += 1;
      const second = readUnit();
      const lo = Math.min(first.code, second.code);
      const hi = Math.max(first.code, second.code);
      ranges.push([lo, hi]);
    } else {
      singles.add(first.code);
    }
  }
  return { kind: "class", negated, singles, ranges };
}
function tokenizeSegment(seg) {
  const tokens = [];
  let i = 0;
  while (i < seg.length) {
    const ch = seg[i];
    if (ch === "\\" && i + 1 < seg.length) {
      tokens.push({ kind: "lit", code: seg.charCodeAt(i + 1) });
      i += 2;
      continue;
    }
    if (ch === "*") {
      if (tokens.length === 0 || tokens[tokens.length - 1].kind !== "star") {
        tokens.push({ kind: "star" });
      }
      i += 1;
      continue;
    }
    if (ch === "?") {
      tokens.push({ kind: "qmark" });
      i += 1;
      continue;
    }
    if (ch === "[") {
      const close = findClosingBracket(seg, i);
      if (close !== -1) {
        tokens.push(parseCharClass(seg, i, close));
        i = close + 1;
        continue;
      }
      tokens.push({
        kind: "lit",
        code: 91
        /* '[' */
      });
      i += 1;
      continue;
    }
    tokens.push({ kind: "lit", code: seg.charCodeAt(i) });
    i += 1;
  }
  return tokens;
}
function matchSingleCharToken(tok, code) {
  if (tok.kind === "lit") return tok.code === code;
  if (tok.kind === "qmark") return code !== 47;
  if (tok.kind === "class") {
    if (code === 47) return false;
    let hit = tok.singles.has(code);
    if (!hit) {
      for (let r = 0; r < tok.ranges.length; r++) {
        const range = tok.ranges[r];
        if (code >= range[0] && code <= range[1]) {
          hit = true;
          break;
        }
      }
    }
    return tok.negated ? !hit : hit;
  }
  return false;
}
function matchSegment(tokens, str) {
  let ti = 0;
  let si = 0;
  let starTi = -1;
  let starSi = -1;
  while (si < str.length) {
    const tok = ti < tokens.length ? tokens[ti] : void 0;
    if (tok && tok.kind === "star") {
      starTi = ti++;
      starSi = si;
    } else if (tok && matchSingleCharToken(tok, str.charCodeAt(si))) {
      ti++;
      si++;
    } else if (starTi !== -1) {
      ti = starTi + 1;
      si = ++starSi;
    } else {
      return false;
    }
  }
  while (ti < tokens.length && tokens[ti].kind === "star") {
    ti++;
  }
  return ti === tokens.length;
}
function matchSegments(patSegs, pathSegs) {
  let pi = 0;
  let si = 0;
  let starPi = -1;
  let starSi = -1;
  while (si < pathSegs.length) {
    const pseg = pi < patSegs.length ? patSegs[pi] : void 0;
    if (pseg && pseg.kind === "globstar") {
      if (pseg.requireOne) {
        return true;
      }
      starPi = pi++;
      starSi = si;
    } else if (pseg && matchSegment(pseg.tokens, pathSegs[si])) {
      pi++;
      si++;
    } else if (starPi !== -1) {
      pi = starPi + 1;
      si = ++starSi;
    } else {
      return false;
    }
  }
  while (pi < patSegs.length) {
    const tail = patSegs[pi];
    if (tail.kind !== "globstar" || tail.requireOne) break;
    pi++;
  }
  return pi === patSegs.length;
}
function compilePatternSegments(pat, anchored) {
  const rawSegs = splitPatternSegments(pat).filter((s, _idx, arr) => {
    return s.length > 0 || arr.length === 1;
  });
  if (rawSegs.length === 0 || rawSegs.length === 1 && rawSegs[0] === "") {
    return null;
  }
  const compiled = [];
  if (!anchored && rawSegs.length > 1) {
    compiled.push({ kind: "globstar", requireOne: false });
  }
  for (let i = 0; i < rawSegs.length; i++) {
    const seg = rawSegs[i];
    if (seg === "**") {
      const isTrailing = i === rawSegs.length - 1 && rawSegs.length > 1;
      const prev = compiled[compiled.length - 1];
      if (prev && prev.kind === "globstar") {
        if (isTrailing) prev.requireOne = true;
      } else {
        compiled.push({ kind: "globstar", requireOne: isTrailing });
      }
    } else {
      compiled.push({ kind: "seg", tokens: tokenizeSegment(seg) });
    }
  }
  return compiled.length > 0 ? compiled : null;
}
function parseGitignoreRules(content, baseDir, priority = 0) {
  const rules = [];
  const normBase = baseDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const stripped = content.charCodeAt(0) === 65279 ? content.slice(1) : content;
  const lines = stripped.split(/\r?\n/);
  for (const rawLine of lines) {
    if (rules.length >= MAX_IGNORE_RULES_PER_FILE) break;
    const trimmed = stripUnescapedTrailingSpaces(rawLine);
    if (!trimmed) continue;
    if (trimmed.length > MAX_IGNORE_PATTERN_LENGTH) continue;
    if (trimmed.startsWith("#")) continue;
    let pat = trimmed;
    let negated = false;
    if (pat.startsWith("!")) {
      negated = true;
      pat = pat.slice(1);
    }
    if (!pat) continue;
    const trailing = stripUnescapedTrailingSlashes(pat);
    const dirOnly = trailing.dirOnly;
    pat = trailing.pat;
    if (!pat) continue;
    let anchored = false;
    if (pat.startsWith("/")) {
      anchored = true;
      pat = pat.slice(1);
      if (!pat) continue;
    } else {
      const segs = splitPatternSegments(pat);
      if (segs.length > 1) {
        anchored = true;
      }
    }
    while (pat.startsWith("**/")) {
      anchored = false;
      pat = pat.slice(3);
    }
    if (!pat) continue;
    const segments = compilePatternSegments(pat, anchored);
    if (!segments) continue;
    rules.push({
      baseDir: normBase,
      negated,
      dirOnly,
      anchored,
      priority,
      segments,
      raw: trimmed
    });
  }
  return rules;
}
function testRule(rule, targetPath, isDir) {
  if (rule.dirOnly && !isDir) return false;
  let rel = targetPath;
  if (rule.baseDir) {
    const prefix = `${rule.baseDir}/`;
    if (!rel.startsWith(prefix)) return false;
    rel = rel.slice(prefix.length);
  }
  if (!rel) return false;
  if (!rule.anchored && rule.segments.length === 1) {
    const only = rule.segments[0];
    if (only.kind === "globstar") return true;
    const lastSlash = rel.lastIndexOf("/");
    const base = lastSlash === -1 ? rel : rel.slice(lastSlash + 1);
    return matchSegment(only.tokens, base);
  }
  return matchSegments(rule.segments, rel.split("/"));
}
function isGitignored(relPosix, isDir, rules, rootPrefix = "") {
  if (rules.length === 0) return false;
  const fullRel = rootPrefix ? `${rootPrefix}/${relPosix}` : relPosix;
  let ignored = false;
  let matchedPriority = -1;
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    if (rule.priority < matchedPriority) continue;
    if (testRule(rule, fullRel, isDir)) {
      matchedPriority = rule.priority;
      ignored = !rule.negated;
    }
  }
  return ignored;
}

// src/utils/fs-utils.ts
var DEFAULT_IGNORE_DIRS = /* @__PURE__ */ new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".cache",
  ".turbo",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
  ".tox",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".gradle",
  ".idea",
  "vendor"
]);
function detectUtf16Bom(buf) {
  if (buf.length < 2) return null;
  if (buf[0] === 255 && buf[1] === 254) {
    if (buf.length >= 4 && buf[2] === 0 && buf[3] === 0) {
      return null;
    }
    return "UTF-16 LE";
  }
  if (buf[0] === 254 && buf[1] === 255) {
    return "UTF-16 BE";
  }
  return null;
}

// src/utils/snapshot.ts
function parseSnapshotJsonc(raw) {
  let out = "";
  const s = raw.charCodeAt(0) === 65279 ? raw.slice(1) : raw;
  const skipWsAndComments = (pos) => {
    let j = pos;
    while (j < s.length) {
      const c = s[j];
      if (c === " " || c === "	" || c === "\r" || c === "\n") {
        j += 1;
        continue;
      }
      if (c === "/" && s[j + 1] === "/") {
        j += 2;
        while (j < s.length && s[j] !== "\n") j += 1;
        continue;
      }
      if (c === "/" && s[j + 1] === "*") {
        j += 2;
        while (j < s.length) {
          if (s[j] === "*" && s[j + 1] === "/") {
            j += 2;
            break;
          }
          j += 1;
        }
        continue;
      }
      break;
    }
    return j;
  };
  for (let i = 0; i < s.length; ) {
    const ch = s[i];
    if (ch === '"') {
      out += ch;
      i += 1;
      while (i < s.length) {
        const c = s[i];
        if (c === "\\" && i + 1 < s.length) {
          out += c + s[i + 1];
          i += 2;
          continue;
        }
        out += c;
        i += 1;
        if (c === '"' || c === "\n") break;
      }
      continue;
    }
    if (ch === "/" && s[i + 1] === "/") {
      i += 2;
      while (i < s.length && s[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && s[i + 1] === "*") {
      i += 2;
      while (i < s.length) {
        if (s[i] === "*" && s[i + 1] === "/") {
          i += 2;
          break;
        }
        if (s[i] === "\n") out += "\n";
        i += 1;
      }
      continue;
    }
    if (ch === ",") {
      const nextIdx = skipWsAndComments(i + 1);
      const nextCh = nextIdx < s.length ? s[nextIdx] : "";
      if (nextCh === "}" || nextCh === "]") {
        i += 1;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  try {
    const parsed = JSON.parse(out);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
function unquoteYamlScalar(raw) {
  const t = raw.trim();
  if (t.length >= 2 && (t.startsWith('"') && t.endsWith('"') || t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1).trim();
  }
  return t;
}
function stripYamlInlineComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < line.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}
function parsePnpmWorkspacePackages(raw) {
  const s = raw.charCodeAt(0) === 65279 ? raw.slice(1) : raw;
  const found = [];
  let inPkgs = false;
  for (const rawLine of s.split(/\r?\n/)) {
    const line = stripYamlInlineComment(rawLine);
    if (!inPkgs) {
      const topMatch = /^packages\s*:(.*)$/.exec(line);
      if (!topMatch) continue;
      const inline = (topMatch[1] ?? "").trim();
      if (inline.startsWith("[")) {
        const closeIdx = inline.indexOf("]");
        const inner = closeIdx === -1 ? inline.slice(1) : inline.slice(1, closeIdx);
        for (const item of inner.split(",")) {
          const val = unquoteYamlScalar(item);
          if (val) found.push(val);
        }
        break;
      }
      inPkgs = true;
      continue;
    }
    if (!line.trim()) continue;
    const itemMatch = /^\s*-\s+(.+)$/.exec(line);
    if (itemMatch?.[1]) {
      const val = unquoteYamlScalar(itemMatch[1]);
      if (val) found.push(val);
      continue;
    }
    if (/^\S/.test(line)) break;
  }
  return found;
}
function sanitizeWorkspacePattern(rawPat) {
  const trimmed = rawPat.trim().replace(/\\/g, "/");
  if (!trimmed || /[\0\r\n]/.test(trimmed) || trimmed.startsWith("!") || trimmed.startsWith("/") || /^[A-Za-z]:/.test(trimmed)) {
    return null;
  }
  let clean = trimmed;
  while (clean.startsWith("./")) clean = clean.slice(2);
  clean = clean.replace(/\/+$/, "");
  if (!clean || clean === "." || clean === "..") return null;
  const segments = clean.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") return null;
  }
  return clean;
}
function isStrictlyInsideDir(candidateAbs, rootAbs) {
  const rel = path3.relative(rootAbs, path3.resolve(candidateAbs));
  return Boolean(rel && rel !== "." && rel !== ".." && !rel.startsWith(`..${path3.sep}`) && !path3.isAbsolute(rel));
}
var DEFAULT_SCAN_TIMEOUT_MS = 250;
var ANTIGRAVITY_RULE_FILE_MAX_BYTES = 24e3;
var WORKSPACE_RULE_FILES = ["AGENTS.md", "GEMINI.md", "CLAUDE.md"];
var WORKSPACE_RULE_DIRS = [
  ".agent/rules",
  ".agents/rules",
  ".gemini/rules"
];
function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}
async function detectOversizedWorkspaceRuleFiles(workspaceDir, options = {}) {
  const limitBytes = typeof options.limitBytes === "number" && Number.isFinite(options.limitBytes) && options.limitBytes > 0 ? Math.trunc(options.limitBytes) : ANTIGRAVITY_RULE_FILE_MAX_BYTES;
  const scanTimeoutMs = typeof options.scanTimeoutMs === "number" && Number.isFinite(options.scanTimeoutMs) ? Math.max(1, Math.trunc(options.scanTimeoutMs)) : DEFAULT_SCAN_TIMEOUT_MS;
  const deadlineMs = performance.now() + scanTimeoutMs;
  if (await isHomeOrSystemRoot(workspaceDir, deadlineMs)) {
    return [];
  }
  const candidateRelPaths = [...WORKSPACE_RULE_FILES];
  const dirResults = await Promise.all(
    WORKSPACE_RULE_DIRS.map(async (relDir) => {
      const res = await raceWithDeadline(
        fs2.readdir(path3.join(workspaceDir, relDir), { withFileTypes: true }),
        deadlineMs
      );
      if (!res.ok) return [];
      return res.value.filter((e) => e.isFile() && /\.md$/i.test(e.name)).sort((a, b) => compareCodeUnits(a.name, b.name)).slice(0, 16).map((e) => `${relDir.replace(/\\/g, "/")}/${e.name}`);
    })
  );
  for (const list of dirResults) {
    candidateRelPaths.push(...list);
  }
  const statResults = await Promise.all(
    candidateRelPaths.map(async (relPath) => {
      if (performance.now() >= deadlineMs) return null;
      const res = await raceWithDeadline(
        fs2.stat(path3.join(workspaceDir, relPath)),
        deadlineMs
      );
      if (!res.ok || !res.value.isFile() || res.value.size <= limitBytes) {
        return null;
      }
      return {
        relPath,
        bytes: res.value.size,
        truncatedBytes: res.value.size - limitBytes
      };
    })
  );
  return statResults.filter((item) => item !== null).sort((a, b) => b.bytes - a.bytes || compareCodeUnits(a.relPath, b.relPath));
}
function formatRuleLimitNotice(oversized, limitBytes = ANTIGRAVITY_RULE_FILE_MAX_BYTES) {
  if (oversized.length === 0) return null;
  const top = oversized[0];
  const sizeKb = (top.bytes / 1024).toFixed(1);
  const truncKb = (top.truncatedBytes / 1024).toFixed(1);
  const extra = oversized.length > 1 ? ` (+${oversized.length - 1} more)` : "";
  return `[agy-fast rule-limit] ${top.relPath} is ${sizeKb}KB (>${limitBytes}B cap on Antigravity Desktop v2.34-v2.36 / CLI v1.5.x; tail ~${truncKb}KB silently truncated${extra} \u2014 read tail via read_file if needed & advise splitting).`;
}
var HARDENED_GIT_BASE_ARGS = [
  "--no-optional-locks",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.quotePath=false",
  "-c",
  "diff.external=",
  "-c",
  "gpg.program=false",
  "-c",
  "gpg.openpgp.program=false",
  "-c",
  "gpg.ssh.program=false",
  "-c",
  "gpg.x509.program=false",
  "--no-pager"
];
async function findGitEntry(workspaceDir) {
  let cur = path3.resolve(workspaceDir);
  while (true) {
    const candidate = path3.join(cur, ".git");
    try {
      await fs2.lstat(candidate);
      return candidate;
    } catch {
    }
    const parent = path3.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}
async function readBranchFromGitEntry(gitEntry) {
  if (!gitEntry) return null;
  try {
    const st = await fs2.stat(gitEntry);
    let gitDir = gitEntry;
    if (st.isFile()) {
      const ptr = await fs2.readFile(gitEntry, "utf8");
      const m = /^gitdir:\s*(.+)$/im.exec(ptr.trim());
      if (!m?.[1]) return null;
      gitDir = path3.resolve(path3.dirname(gitEntry), m[1].trim());
    }
    const headRaw = (await fs2.readFile(path3.join(gitDir, "HEAD"), "utf8")).trim();
    const refMatch = /^ref:\s*refs\/heads\/(.+)$/.exec(headRaw);
    return refMatch?.[1]?.trim() || "HEAD";
  } catch {
    return null;
  }
}
function parsePorcelainBranchHeader(headerLine) {
  const body = headerLine.slice(3).trim();
  const unbornMatch = /^(?:No commits yet|Initial commit) on (.+)$/.exec(body);
  if (unbornMatch?.[1]) {
    const branchOnly2 = unbornMatch[1].split("...")[0]?.trim() || "HEAD";
    return { branch: branchOnly2, isUnborn: true };
  }
  if (/^HEAD\s*\(no branch\)$/i.test(body)) {
    return { branch: "HEAD", isUnborn: false };
  }
  const branchOnly = body.split("...")[0]?.trim() || "HEAD";
  return { branch: branchOnly, isUnborn: false };
}
async function resolveNestedRepoInfo(workspaceDir, gitEntry) {
  if (path3.dirname(gitEntry) === path3.resolve(workspaceDir)) {
    return { nestingDepth: 0, effectiveGitEntry: gitEntry };
  }
  const realWorkspace = await fs2.realpath(workspaceDir).catch(() => path3.resolve(workspaceDir));
  const realEntry = await findGitEntry(realWorkspace);
  if (!realEntry) {
    return { nestingDepth: 0, effectiveGitEntry: gitEntry };
  }
  const rel = path3.relative(path3.dirname(realEntry), realWorkspace);
  if (!rel || rel.startsWith("..") || path3.isAbsolute(rel)) {
    return { nestingDepth: 0, effectiveGitEntry: realEntry };
  }
  return {
    nestingDepth: rel.split(path3.sep).filter(Boolean).length,
    effectiveGitEntry: realEntry
  };
}
function toWorkspaceRelativeStatusLine(line, nestingDepth) {
  if (nestingDepth <= 0 || line.length < 4) return line;
  let containsWorkspace = false;
  const strip = (p) => {
    const quoted = p.startsWith('"');
    const segs = (quoted ? p.slice(1) : p).split("/");
    const last = segs[segs.length - 1] ?? "";
    const isDirEntry = last === "" || last === '"';
    const nameCount = isDirEntry ? segs.length - 1 : segs.length;
    if (nameCount <= nestingDepth) {
      containsWorkspace = isDirEntry;
      return p;
    }
    return `${quoted ? '"' : ""}${segs.slice(nestingDepth).join("/")}`;
  };
  const code = line.slice(0, 2);
  const rawBody = line.slice(3);
  const isRenameOrCopy = code[0] === "R" || code[0] === "C";
  const rest = isRenameOrCopy ? rawBody.split(" -> ").map(strip).join(" -> ") : strip(rawBody);
  if (containsWorkspace && (code === "??" || code === "!!")) return null;
  return `${line.slice(0, 3)}${rest}`;
}
var GIT_STATUS_TRACKED_FALLBACK_MAX_MS = 350;
async function getGitSummary(workspaceDir, timeoutMs, gitExec = execBinaryAsync) {
  const hasExplicitGitEnv = Boolean(process.env.GIT_DIR || process.env.GIT_WORK_TREE);
  const gitEntry = hasExplicitGitEnv ? null : await findGitEntry(workspaceDir);
  if (!hasExplicitGitEnv && !gitEntry) {
    return null;
  }
  const { nestingDepth, effectiveGitEntry } = gitEntry ? await resolveNestedRepoInfo(workspaceDir, gitEntry) : { nestingDepth: 0, effectiveGitEntry: null };
  const isNested = nestingDepth > 0;
  const gitEnv = withNonInteractiveGitEnv();
  const [statusRes, logRes, headTreeRes] = await Promise.all([
    gitExec(
      "git",
      [
        ...HARDENED_GIT_BASE_ARGS,
        "status",
        "--porcelain=v1",
        "--branch",
        ...isNested ? ["--", "."] : []
      ],
      {
        cwd: workspaceDir,
        timeoutMs,
        maxOutputBytes: 32768,
        env: gitEnv
      }
    ),
    gitExec("git", [...HARDENED_GIT_BASE_ARGS, "log", "-n", "3", "--format=%h %s"], {
      cwd: workspaceDir,
      timeoutMs,
      maxOutputBytes: 8192,
      env: gitEnv
    }),
    // Nested only: does HEAD contain the workspace directory at all? (single tree lookup)
    isNested ? gitExec(
      "git",
      [...HARDENED_GIT_BASE_ARGS, "rev-parse", "--verify", "--quiet", "HEAD:./"],
      { cwd: workspaceDir, timeoutMs, maxOutputBytes: 256, env: gitEnv }
    ) : null
  ]);
  let activeStatusRes = statusRes;
  let statusOk = !statusRes.error && !statusRes.timedOut && statusRes.exitCode === 0;
  let usedTrackedOnlyFallback = false;
  const logOk = !logRes.error && !logRes.timedOut && logRes.exitCode === 0;
  const headConfirmedMissing = Boolean(
    headTreeRes && !headTreeRes.error && !headTreeRes.timedOut && headTreeRes.exitCode !== 0
  );
  const fallbackBranch = !statusOk && effectiveGitEntry ? await readBranchFromGitEntry(effectiveGitEntry) : null;
  if (isNested && !statusOk && headConfirmedMissing) {
    return null;
  }
  if (!statusOk && statusRes.timedOut && (hasExplicitGitEnv || logOk || fallbackBranch !== null)) {
    const fallbackTimeoutMs = Number.isFinite(timeoutMs) ? Math.max(1, Math.min(GIT_STATUS_TRACKED_FALLBACK_MAX_MS, Math.trunc(timeoutMs))) : GIT_STATUS_TRACKED_FALLBACK_MAX_MS;
    const trackedOnlyRes = await gitExec(
      "git",
      [
        ...HARDENED_GIT_BASE_ARGS,
        "status",
        "--porcelain=v1",
        "--branch",
        "-uno",
        ...isNested ? ["--", "."] : []
      ],
      {
        cwd: workspaceDir,
        timeoutMs: fallbackTimeoutMs,
        maxOutputBytes: 32768,
        env: gitEnv
      }
    );
    if (!trackedOnlyRes.error && !trackedOnlyRes.timedOut && trackedOnlyRes.exitCode === 0) {
      activeStatusRes = trackedOnlyRes;
      statusOk = true;
      usedTrackedOnlyFallback = true;
    }
  }
  if (!statusOk && !logOk && !(statusRes.timedOut && fallbackBranch)) {
    return null;
  }
  let branch = "HEAD";
  let isUnborn = false;
  let statusLines = [];
  if (statusOk) {
    let rawLines = activeStatusRes.stdout.split(/\r?\n/);
    if (activeStatusRes.truncated && rawLines.length > 1) {
      rawLines.pop();
    }
    const headerIdx = rawLines.findIndex((l) => l.startsWith("## "));
    if (headerIdx !== -1) {
      const parsed = parsePorcelainBranchHeader(rawLines[headerIdx]);
      branch = parsed.branch;
      isUnborn = parsed.isUnborn;
      rawLines.splice(headerIdx, 1);
    } else {
      branch = await readBranchFromGitEntry(effectiveGitEntry) ?? "HEAD";
    }
    if (isNested) {
      const relLines = rawLines.map((l) => toWorkspaceRelativeStatusLine(l, nestingDepth));
      const workspaceReportedUntracked = relLines.some((l) => l === null);
      const hasTrackedChange = relLines.some(
        (l) => l !== null && l.trim() !== "" && !/^(?:\?\?|!!) /.test(l)
      );
      if ((headConfirmedMissing || workspaceReportedUntracked) && !hasTrackedChange) return null;
      rawLines = relLines.filter((l) => l !== null);
    }
    statusLines = rawLines.filter((l) => {
      const trimmed = l.trim();
      if (!trimmed) return false;
      if (trimmed.startsWith("?? ")) {
        const rawPath = trimmed.slice(3).replace(/^"/, "");
        const topSeg = rawPath.split("/")[0]?.replace(/\/$/, "");
        if (topSeg && DEFAULT_IGNORE_DIRS.has(topSeg)) return false;
      }
      return true;
    });
  } else {
    branch = fallbackBranch ?? "HEAD";
  }
  const logLines = logOk ? logRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
  const branchNotes = [];
  if (isUnborn) branchNotes.push("unborn, no commits yet");
  if (isNested) {
    branchNotes.push(`repo root: ${Array.from({ length: nestingDepth }, () => "..").join("/")}`);
  }
  const parts = [
    `Git: branch \`${branch}\`${branchNotes.length > 0 ? ` (${branchNotes.join("; ")})` : ""}`
  ];
  if (!statusOk) {
    parts.push(
      statusRes.timedOut ? "Working tree: unknown (git status timed out)" : "Working tree: unknown (git status failed)"
    );
  } else if (statusLines.length === 0) {
    parts.push(
      usedTrackedOnlyFallback ? "Working tree: clean (untracked omitted on timeout)" : "Working tree: clean"
    );
  } else {
    const countLabel = activeStatusRes.truncated ? `${statusLines.length}+` : `${statusLines.length}`;
    const prefix = usedTrackedOnlyFallback ? `Modified (${countLabel}, untracked omitted on timeout): ` : `Modified (${countLabel}): `;
    const maxModifiedChars = 260;
    const maxItems = 8;
    const shown = [];
    let currentLen = prefix.length;
    for (let i = 0; i < Math.min(statusLines.length, maxItems); i++) {
      const raw = statusLines[i].trim();
      const item = raw.length > 100 ? `${sliceSafeChars(raw, 97)}...` : raw;
      const sepLen = shown.length > 0 ? 2 : 0;
      const remainingAfter = statusLines.length - (i + 1);
      const moreReserve = remainingAfter > 0 || activeStatusRes.truncated ? ` (+${remainingAfter} more)`.length : 0;
      if (shown.length > 0 && currentLen + sepLen + item.length + moreReserve > maxModifiedChars) {
        break;
      }
      shown.push(item);
      currentLen += sepLen + item.length;
    }
    const more = shown.length < statusLines.length ? ` (+${statusLines.length - shown.length}${activeStatusRes.truncated ? "+" : ""} more)` : activeStatusRes.truncated ? " (+more)" : "";
    parts.push(`${prefix}${shown.join(", ")}${more}`);
  }
  if (logLines.length > 0) {
    parts.push(
      `Recent commits:
${logLines.map((l) => `  - ${sliceSafeChars(l, 72)}`).join("\n")}`
    );
  }
  return parts.join("\n");
}
var SNAPSHOT_COLLAPSE_DIRS = /* @__PURE__ */ new Set([
  "tmp",
  "temp",
  "output",
  "outputs",
  "artifacts",
  "ssl",
  "SSL",
  "playwright-report",
  "test-results",
  "coverage",
  "logs"
]);
var SNAPSHOT_PRIORITY_SUBDIRS = /* @__PURE__ */ new Set([
  "src",
  "app",
  "lib",
  "packages",
  "server",
  "web",
  "client",
  "api",
  "tests",
  "test",
  "scripts"
]);
var SNAPSHOT_ALWAYS_SKIP_DIRS = /* @__PURE__ */ new Set([
  "appdata",
  "application data",
  "application support",
  "local settings",
  "program files",
  "program files (x86)",
  "programdata",
  "$recycle.bin",
  "system volume information",
  "onedrive",
  "icloud drive",
  "mobile documents",
  "creative cloud files",
  "msocache",
  "perflogs",
  "system32",
  "syswow64",
  "winsxs"
]);
var SNAPSHOT_HOME_ROOT_SKIP_DIRS = /* @__PURE__ */ new Set([
  "desktop",
  "documents",
  "downloads",
  "pictures",
  "photos",
  "movies",
  "videos",
  "music",
  "library",
  "applications",
  "public",
  "favorites",
  "contacts",
  "links",
  "saved games",
  "searches",
  "3d objects",
  "my documents",
  "my music",
  "my pictures",
  "my videos",
  "nethood",
  "printhood",
  "recent",
  "sendto",
  "start menu",
  "templates",
  "cookies",
  "documents and settings",
  "all users",
  "default user",
  "recovery",
  "windows",
  "users",
  "intel",
  "dropbox",
  "google drive",
  "parallels",
  "virtualbox vms",
  "trash",
  "proc",
  "sys",
  "dev",
  "mnt",
  "media",
  "run",
  "volumes",
  "private",
  "system"
]);
var DEFAULT_IGNORE_DIRS_LOWER = new Set(
  [...DEFAULT_IGNORE_DIRS].map((d) => d.toLowerCase())
);
var SNAPSHOT_COLLAPSE_DIRS_LOWER = new Set(
  [...SNAPSHOT_COLLAPSE_DIRS].map((d) => d.toLowerCase())
);
var SNAPSHOT_SKIP_FILES = /* @__PURE__ */ new Set([
  ".ds_store",
  "thumbs.db",
  "desktop.ini",
  "ntuser.dat",
  "ntuser.ini"
]);
function isSystemUserParentPath(p) {
  const lowerPosix = p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return lowerPosix === "/users" || lowerPosix === "/home" || /^[a-z]:\/users$/i.test(lowerPosix) || /^[a-z]:\/documents and settings$/i.test(lowerPosix);
}
function normalizePathForCompare(p) {
  const resolved = path3.resolve(p);
  const root = path3.parse(resolved).root;
  const trimmed = resolved.length > root.length ? resolved.replace(/[\\/]+$/, "") : resolved;
  return process.platform === "win32" || process.platform === "darwin" ? trimmed.toLowerCase() : trimmed;
}
async function boundedRealpath(p, deadlineMs) {
  if (deadlineMs === void 0) {
    return fs2.realpath(p).catch(() => p);
  }
  const res = await raceWithDeadline(fs2.realpath(p), deadlineMs);
  return res.ok ? res.value : p;
}
async function isHomeOrSystemRoot(workspaceDir, deadlineMs, env = process.env) {
  const resolved = path3.resolve(workspaceDir);
  if (path3.parse(resolved).root === resolved) return true;
  if (isSystemUserParentPath(resolved)) return true;
  const isFullAbsPath = (p) => process.platform === "win32" ? /^(?:[A-Za-z]:[\\/]|\\\\[^\\])/.test(p) : path3.isAbsolute(p);
  const driveHome = process.platform === "win32" && typeof env.HOMEDRIVE === "string" && typeof env.HOMEPATH === "string" && env.HOMEDRIVE.trim() && env.HOMEPATH.trim() ? `${env.HOMEDRIVE.trim()}${env.HOMEPATH.trim()}` : "";
  const homeCandidates = /* @__PURE__ */ new Set();
  for (const cand of [env.HOME, env.USERPROFILE, driveHome]) {
    if (typeof cand === "string" && cand.trim() && isFullAbsPath(cand.trim())) {
      homeCandidates.add(path3.resolve(cand.trim()));
    }
  }
  if (homeCandidates.size === 0 || env === process.env) {
    try {
      const osHome = os3.homedir();
      if (osHome && isFullAbsPath(osHome)) {
        homeCandidates.add(path3.resolve(osHome));
      }
    } catch {
    }
  }
  const resolvedKey = normalizePathForCompare(resolved);
  for (const cand of homeCandidates) {
    if (normalizePathForCompare(cand) === resolvedKey) return true;
  }
  const candList = [...homeCandidates];
  const [realWorkspace, ...realCands] = await Promise.all([
    boundedRealpath(resolved, deadlineMs),
    ...candList.map((cand) => boundedRealpath(cand, deadlineMs))
  ]);
  if (path3.parse(realWorkspace).root === realWorkspace) return true;
  if (isSystemUserParentPath(realWorkspace)) return true;
  const wsKeys = /* @__PURE__ */ new Set([resolvedKey, normalizePathForCompare(realWorkspace)]);
  for (const realCand of realCands) {
    if (wsKeys.has(normalizePathForCompare(realCand))) return true;
  }
  return false;
}
function isAlwaysSkippedDirName(name) {
  const lower = name.toLowerCase();
  return SNAPSHOT_ALWAYS_SKIP_DIRS.has(lower) || lower.startsWith("onedrive - ") || lower.startsWith("$recycle");
}
function isSkippedMetadataFile(name) {
  const lower = name.toLowerCase();
  return SNAPSHOT_SKIP_FILES.has(lower) || lower.startsWith("ntuser.dat");
}
function shouldSkipSnapshotEntry(name, isDir, isSymlink, isHomeRoot) {
  const lower = name.toLowerCase();
  if (isSkippedMetadataFile(name)) {
    return true;
  }
  if (isDir || isSymlink) {
    if (isAlwaysSkippedDirName(name)) return true;
    if (isHomeRoot && SNAPSHOT_HOME_ROOT_SKIP_DIRS.has(lower)) return true;
  }
  if (isDir) {
    if (name.startsWith(".")) return true;
    if (DEFAULT_IGNORE_DIRS_LOWER.has(lower)) return true;
  }
  return false;
}
var TIMEOUT_SENTINEL = Symbol("snapshot-timeout");
async function raceWithDeadline(promise, deadlineMs) {
  const remaining = deadlineMs - performance.now();
  if (remaining <= 0) {
    void promise.catch(() => {
    });
    return { ok: false, timedOut: true };
  }
  let timer;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(TIMEOUT_SENTINEL), remaining);
  });
  try {
    const res = await Promise.race([promise, timeoutPromise]);
    if (res === TIMEOUT_SENTINEL) {
      void promise.catch(() => {
      });
      return { ok: false, timedOut: true };
    }
    return { ok: true, value: res };
  } catch (err) {
    const errorCode = err && typeof err === "object" && "code" in err && typeof err.code === "string" ? err.code : void 0;
    return { ok: false, timedOut: false, errorCode };
  } finally {
    if (timer !== void 0) clearTimeout(timer);
  }
}
function isIgnoredSnapshotSubdir(name) {
  const lower = name.toLowerCase();
  if (name.startsWith(".") || DEFAULT_IGNORE_DIRS_LOWER.has(lower)) return true;
  if (isAlwaysSkippedDirName(name)) return true;
  if (lower === "playwright-report" || lower === "test-results" || lower.startsWith("dist-") || lower.startsWith("build-")) {
    return true;
  }
  return false;
}
var MANIFEST_SKIP_SUBDIRS_LOWER = new Set(
  [
    "docs",
    "doc",
    "assets",
    "scripts",
    "test",
    "tests",
    "fixtures",
    "examples",
    ...SNAPSHOT_COLLAPSE_DIRS
  ].map((d) => d.toLowerCase())
);
function shortEntryName(name, maxLen = 28) {
  return name.length > maxLen ? `${sliceSafeChars(name, maxLen - 3)}...` : name;
}
var MAX_NESTED_RULE_ANCHOR_CHARS = 120;
var MAX_NESTED_RULE_ITEMS = 4;
var NESTED_RULE_FILE_PRIORITY = /* @__PURE__ */ new Map([
  ["agents.md", 0],
  ["claude.md", 1],
  ["gemini.md", 2]
]);
function formatNestedRulesSummary(rulePaths) {
  if (rulePaths.length === 0) return null;
  const sorted = [...new Set(rulePaths)].sort((a, b) => {
    const aBase = (a.split("/").pop() ?? a).toLowerCase();
    const bBase = (b.split("/").pop() ?? b).toLowerCase();
    const aPrio = NESTED_RULE_FILE_PRIORITY.get(aBase) ?? 9;
    const bPrio = NESTED_RULE_FILE_PRIORITY.get(bBase) ?? 9;
    if (aPrio !== bPrio) return aPrio - bPrio;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  const prefix = "Rules: ";
  const shown = [];
  let line = prefix;
  for (let i = 0; i < Math.min(sorted.length, MAX_NESTED_RULE_ITEMS); i++) {
    const item = sorted[i];
    const sep = shown.length > 0 ? ", " : "";
    const remainingAfter = sorted.length - (i + 1);
    const moreReserve = remainingAfter > 0 ? ` (+${remainingAfter} more)` : "";
    const candidate = `${line}${sep}${item}`;
    const candidateWithReserve = `${candidate}${moreReserve}`;
    if (shown.length > 0 && (candidateWithReserve.length > MAX_NESTED_RULE_ANCHOR_CHARS || Buffer.byteLength(candidateWithReserve, "utf8") > MAX_NESTED_RULE_ANCHOR_CHARS)) {
      break;
    }
    if (shown.length === 0 && (candidateWithReserve.length > MAX_NESTED_RULE_ANCHOR_CHARS || Buffer.byteLength(candidateWithReserve, "utf8") > MAX_NESTED_RULE_ANCHOR_CHARS)) {
      const availBytes = MAX_NESTED_RULE_ANCHOR_CHARS - Buffer.byteLength(prefix, "utf8") - Buffer.byteLength(moreReserve, "utf8");
      if (availBytes < 8) return null;
      const truncatedItem = `${sliceUtf8Bytes(item, availBytes - 3)}...`;
      shown.push(truncatedItem);
      line = `${prefix}${truncatedItem}`;
      break;
    }
    shown.push(item);
    line = candidate;
  }
  if (shown.length === 0) return null;
  const omitted = sorted.length - shown.length;
  const finalLine = omitted > 0 ? `${line} (+${omitted} more)` : line;
  return Buffer.byteLength(finalLine, "utf8") <= MAX_NESTED_RULE_ANCHOR_CHARS ? finalLine : sliceUtf8Bytes(finalLine, MAX_NESTED_RULE_ANCHOR_CHARS);
}
var SNAPSHOT_IGNORE_MAX_BYTES = 64 * 1024;
var MAX_WORKSPACE_ANCHOR_BYTES = 120;
async function readBoundedTextFile(absPath, deadlineMs, maxBytes = SNAPSHOT_IGNORE_MAX_BYTES) {
  if (performance.now() >= deadlineMs) return null;
  const stRes = await raceWithDeadline(fs2.stat(absPath), deadlineMs);
  if (!stRes.ok || !stRes.value.isFile() || stRes.value.size > maxBytes) return null;
  if (performance.now() >= deadlineMs) return null;
  const readRes = await raceWithDeadline(fs2.readFile(absPath, "utf8"), deadlineMs);
  return readRes.ok ? readRes.value : null;
}
async function getTwoLevelTree(workspaceDir, topRes, isHomeRoot, readSubdir, deadlineMs, rootIgnoreRules) {
  if (!topRes.ok) {
    return {
      treeSummary: topRes.timedOut ? "Layout (2 levels):\n  ... (scan timed out)" : null,
      rulesSummary: null
    };
  }
  const topEntries = topRes.value;
  const filteredTop = topEntries.filter(
    (e) => !shouldSkipSnapshotEntry(
      e.name,
      e.isDirectory(),
      e.isSymbolicLink(),
      isHomeRoot
    ) && !(rootIgnoreRules.length > 0 && e.name !== ".gitignore" && e.name !== ".gitattributes" && !NESTED_RULE_FILE_PRIORITY.has(e.name.toLowerCase()) && isGitignored(e.name, e.isDirectory(), rootIgnoreRules))
  ).sort((a, b) => {
    if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
    const aCollapse = a.isDirectory() && SNAPSHOT_COLLAPSE_DIRS_LOWER.has(a.name.toLowerCase());
    const bCollapse = b.isDirectory() && SNAPSHOT_COLLAPSE_DIRS_LOWER.has(b.name.toLowerCase());
    if (aCollapse !== bCollapse) return aCollapse ? 1 : -1;
    return compareCodeUnits(a.name, b.name);
  });
  if (filteredTop.length === 0) return { treeSummary: null, rulesSummary: null };
  const lines = [];
  const maxTop = 20;
  const shownTop = filteredTop.slice(0, maxTop);
  if (isHomeRoot) {
    for (const entry of shownTop) {
      lines.push(
        entry.isDirectory() ? `  ${entry.name}/` : `  ${shortEntryName(entry.name)}`
      );
    }
    if (filteredTop.length > maxTop) {
      lines.push(`  ... (+${filteredTop.length - maxTop} more top-level entries)`);
    }
    return { treeSummary: `Layout (1 level):
${lines.join("\n")}`, rulesSummary: null };
  }
  const subResults = new Array(shownTop.length);
  let nextIdx = 0;
  const workerCount = Math.min(4, shownTop.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= shownTop.length) break;
        const entry = shownTop[idx];
        if (!entry.isDirectory()) {
          subResults[idx] = {
            name: shortEntryName(entry.name),
            isDir: false,
            collapsedCount: null,
            children: [],
            more: 0,
            timedOut: false,
            nestedRules: []
          };
          continue;
        }
        const subRes = await readSubdir(entry.name);
        if (!subRes.ok) {
          subResults[idx] = {
            name: `${entry.name}/`,
            isDir: true,
            collapsedCount: null,
            children: [],
            more: 0,
            timedOut: subRes.timedOut,
            nestedRules: []
          };
          continue;
        }
        let effectiveRules = rootIgnoreRules;
        if (subRes.value.some((s) => !s.isDirectory() && s.name === ".gitignore")) {
          const subRaw = await readBoundedTextFile(
            path3.join(workspaceDir, entry.name, ".gitignore"),
            deadlineMs
          );
          if (subRaw) {
            const subRules = parseGitignoreRules(subRaw, entry.name);
            if (subRules.length > 0) {
              effectiveRules = rootIgnoreRules.length > 0 ? [...rootIgnoreRules, ...subRules] : subRules;
            }
          }
        }
        const valid = subRes.value.filter(
          (s) => !isSkippedMetadataFile(s.name) && !(s.isDirectory() && isIgnoredSnapshotSubdir(s.name)) && !(s.isSymbolicLink() && isAlwaysSkippedDirName(s.name)) && !(effectiveRules.length > 0 && !NESTED_RULE_FILE_PRIORITY.has(s.name.toLowerCase()) && isGitignored(`${entry.name}/${s.name}`, s.isDirectory(), effectiveRules))
        ).sort((a, b) => {
          if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
          if (a.isDirectory() && b.isDirectory()) {
            const aPrio = SNAPSHOT_PRIORITY_SUBDIRS.has(a.name);
            const bPrio = SNAPSHOT_PRIORITY_SUBDIRS.has(b.name);
            if (aPrio !== bPrio) return aPrio ? -1 : 1;
          }
          return compareCodeUnits(a.name, b.name);
        });
        if (SNAPSHOT_COLLAPSE_DIRS_LOWER.has(entry.name.toLowerCase())) {
          subResults[idx] = {
            name: `${entry.name}/`,
            isDir: true,
            collapsedCount: valid.length,
            children: [],
            more: 0,
            timedOut: false,
            nestedRules: []
          };
          continue;
        }
        const nestedRules = [];
        for (const child of valid) {
          if (child.isFile() && NESTED_RULE_FILE_PRIORITY.has(child.name.toLowerCase())) {
            nestedRules.push(`${entry.name}/${child.name}`);
          }
        }
        const maxSub = 6;
        const children = valid.slice(0, maxSub).map((s) => {
          const base = shortEntryName(s.name);
          return s.isDirectory() ? `${base}/` : base;
        });
        subResults[idx] = {
          name: `${entry.name}/`,
          isDir: true,
          collapsedCount: null,
          children,
          more: Math.max(0, valid.length - maxSub),
          timedOut: false,
          nestedRules
        };
      }
    })
  );
  let timedOutDirs = 0;
  const allNestedRules = [];
  for (const item of subResults) {
    if (item.timedOut) timedOutDirs++;
    if (item.nestedRules.length > 0) allNestedRules.push(...item.nestedRules);
    if (!item.isDir) {
      lines.push(`  ${item.name}`);
    } else if (item.collapsedCount !== null) {
      lines.push(`  ${item.name} (${item.collapsedCount} entries)`);
    } else if (item.children.length === 0) {
      lines.push(`  ${item.name}`);
    } else {
      const more = item.more > 0 ? `, +${item.more}` : "";
      lines.push(`  ${item.name} (${item.children.join(", ")}${more})`);
    }
  }
  if (filteredTop.length > maxTop) {
    lines.push(`  ... (+${filteredTop.length - maxTop} more top-level entries)`);
  }
  if (timedOutDirs > 0) {
    lines.push(
      `  ... (${timedOutDirs} dir${timedOutDirs === 1 ? "" : "s"} skipped; scan timed out)`
    );
  }
  return {
    treeSummary: `Layout (2 levels):
${lines.join("\n")}`,
    rulesSummary: formatNestedRulesSummary(allNestedRules)
  };
}
var MAX_ENV_ANCHOR_CHARS = 96;
var VERIFY_SCRIPT_PRIORITY = [
  "typecheck",
  "test",
  "lint",
  "build",
  "validate"
];
function detectPkgTestRunner(pkg) {
  const scripts = pkg.scripts && typeof pkg.scripts === "object" && !Array.isArray(pkg.scripts) ? pkg.scripts : null;
  const testCmd = typeof scripts?.test === "string" ? scripts.test : "";
  if (testCmd) {
    if (/\bvitest\b/i.test(testCmd)) return "vitest";
    if (/\bjest\b/i.test(testCmd)) return "jest";
    if (/\bmocha\b/i.test(testCmd)) return "mocha";
    if (/\bnode\b[^&|;\n]*--test\b|\bscripts[\\/]test\b/i.test(testCmd)) {
      return "node:test";
    }
    if (/\bpytest\b/i.test(testCmd)) return "pytest";
  }
  const hasDep = (name) => {
    for (const bag of [pkg.devDependencies, pkg.dependencies]) {
      if (bag && typeof bag === "object" && !Array.isArray(bag) && Object.prototype.hasOwnProperty.call(bag, name)) {
        return true;
      }
    }
    return false;
  };
  if (hasDep("vitest")) return "vitest";
  if (hasDep("jest")) return "jest";
  if (hasDep("mocha")) return "mocha";
  return void 0;
}
function detectPackageManagers(knownFiles) {
  const managers = [];
  if (!knownFiles) return managers;
  if (knownFiles.has("pnpm-lock.yaml")) {
    managers.push("pnpm");
  } else if (knownFiles.has("bun.lockb") || knownFiles.has("bun.lock")) {
    managers.push("bun");
  } else if (knownFiles.has("yarn.lock")) {
    managers.push("yarn");
  } else if (knownFiles.has("package-lock.json")) {
    managers.push("npm");
  }
  if (knownFiles.has("uv.lock")) {
    managers.push("uv");
  } else if (knownFiles.has("poetry.lock")) {
    managers.push("poetry");
  }
  return managers;
}
function detectTestRunnersFromFiles(knownFiles, meta) {
  const runners = [];
  const add = (r) => {
    if (r && !runners.includes(r)) runners.push(r);
  };
  add(meta.pkgTestRunner);
  if (knownFiles) {
    if (knownFiles.has("vitest.config.ts") || knownFiles.has("vitest.config.mts") || knownFiles.has("vitest.config.js") || knownFiles.has("vitest.config.mjs")) {
      add("vitest");
    }
    if (knownFiles.has("jest.config.ts") || knownFiles.has("jest.config.js") || knownFiles.has("jest.config.mjs") || knownFiles.has("jest.config.cjs")) {
      add("jest");
    }
    if (knownFiles.has("pytest.ini")) {
      add("pytest");
    }
  }
  if (meta.pyprojectHasPytest) {
    add("pytest");
  }
  return runners;
}
function formatEnvAnchor(rootKnownFiles, rootMeta, subCues = []) {
  const parts = [];
  const managers = detectPackageManagers(rootKnownFiles);
  if (managers.length > 0) {
    parts.push(managers.join(", "));
  }
  if (rootMeta.pkgType) {
    parts.push(rootMeta.pkgType);
  }
  const testRunners = detectTestRunnersFromFiles(rootKnownFiles, rootMeta);
  if (testRunners.length > 0) {
    parts.push(`test: ${testRunners.join(", ")}`);
  }
  let missingVerifyScripts = [];
  if (rootMeta.pkgAllScripts && rootMeta.pkgAllScripts.length > 0) {
    const allSet = new Set(rootMeta.pkgAllScripts);
    const shownSet = rootMeta.pkgShownScripts ?? /* @__PURE__ */ new Set();
    missingVerifyScripts = VERIFY_SCRIPT_PRIORITY.filter(
      (name) => allSet.has(name) && !shownSet.has(name)
    ).slice(0, 3);
  }
  const subParts = [];
  if (managers.length === 0 || testRunners.length === 0) {
    for (const cue of subCues) {
      const tokens = [];
      for (const m of cue.managers) {
        if (!tokens.includes(m)) tokens.push(m);
      }
      for (const t of cue.testRunners) {
        if (!tokens.includes(t)) tokens.push(t);
      }
      if (tokens.length === 0 && cue.pkgType) {
        tokens.push(cue.pkgType);
      }
      if (tokens.length > 0) {
        subParts.push(`${cue.name}(${tokens.slice(0, 2).join(", ")})`);
      }
      if (subParts.length >= 3) break;
    }
  }
  if (parts.length === 0 && missingVerifyScripts.length === 0 && subParts.length === 0) {
    return null;
  }
  let line = "Env: ";
  let count = 0;
  const tryAppend = (segment) => {
    const candidate = count === 0 ? `${line}${segment}` : `${line} | ${segment}`;
    if (candidate.length <= MAX_ENV_ANCHOR_CHARS) {
      line = candidate;
      count++;
      return true;
    }
    return false;
  };
  for (const part of parts) {
    tryAppend(part);
  }
  for (const subPart of subParts) {
    tryAppend(subPart);
  }
  if (missingVerifyScripts.length > 0) {
    for (let take = missingVerifyScripts.length; take >= 1; take--) {
      if (tryAppend(`scripts: ${missingVerifyScripts.slice(0, take).join(", ")}`)) {
        break;
      }
    }
  }
  return count > 0 ? sliceSafeChars(line, MAX_ENV_ANCHOR_CHARS) : null;
}
async function detectManifestsInDir(dirPath, prefix, knownFiles, deadlineMs = Number.POSITIVE_INFINITY) {
  const hints = [];
  const meta = {};
  let pkgJsonWorkspaces = [];
  let pnpmWorkspaces = [];
  const hasFile = (name) => !knownFiles || knownFiles.has(name);
  await Promise.all([
    // package.json
    (async () => {
      if (!hasFile("package.json")) return;
      try {
        const raw = await fs2.readFile(path3.join(dirPath, "package.json"), "utf8");
        const pkg = JSON.parse(raw);
        const pkgName = typeof pkg.name === "string" ? pkg.name.trim() : "";
        const allScriptNames = pkg.scripts && typeof pkg.scripts === "object" && !Array.isArray(pkg.scripts) ? Object.keys(pkg.scripts) : [];
        const scriptNames = allScriptNames.slice(0, 12);
        const label = pkgName ? `${prefix}package.json (${pkgName})` : `${prefix}package.json`;
        hints.push(
          scriptNames.length > 0 ? `${label} scripts: ${scriptNames.join(", ")}` : label
        );
        if (pkg.type === "module") meta.pkgType = "ESM";
        else if (pkg.type === "commonjs") meta.pkgType = "CJS";
        meta.pkgTestRunner = detectPkgTestRunner(pkg);
        meta.pkgAllScripts = allScriptNames;
        meta.pkgShownScripts = new Set(scriptNames);
        if (!prefix && pkg.workspaces) {
          const rawWs = Array.isArray(pkg.workspaces) ? pkg.workspaces : pkg.workspaces && typeof pkg.workspaces === "object" && Array.isArray(pkg.workspaces.packages) ? pkg.workspaces.packages : [];
          const wsList = rawWs.filter((x) => typeof x === "string" && x.trim().length > 0).map((x) => x.trim());
          if (wsList.length > 0) pkgJsonWorkspaces = wsList;
        }
      } catch {
      }
    })(),
    // Makefile (root only to avoid noisy nested Makefiles)
    (async () => {
      if (prefix) return;
      for (const name of ["Makefile", "makefile"]) {
        if (!hasFile(name)) continue;
        try {
          const raw = await fs2.readFile(path3.join(dirPath, name), "utf8");
          const targets = [];
          for (const line of raw.split(/\r?\n/)) {
            const m = /^([A-Za-z0-9_.-]+)\s*:(?!=)/.exec(line);
            if (m && m[1] && !m[1].startsWith(".")) {
              if (!targets.includes(m[1])) targets.push(m[1]);
              if (targets.length >= 10) break;
            }
          }
          hints.push(
            targets.length > 0 ? `${name} targets: ${targets.join(", ")}` : name
          );
          break;
        } catch {
        }
      }
    })(),
    // pom.xml (Maven)
    (async () => {
      if (!hasFile("pom.xml")) return;
      try {
        const raw = await fs2.readFile(path3.join(dirPath, "pom.xml"), "utf8");
        const stripped = raw.replace(/<parent>[\s\S]*?<\/parent>/i, "");
        const m = /<artifactId>\s*([^<\s]+)\s*<\/artifactId>/i.exec(stripped);
        hints.push(
          m?.[1] ? `${prefix}pom.xml (${m[1]}, maven)` : `${prefix}pom.xml (maven)`
        );
      } catch {
      }
    })(),
    // build.gradle / build.gradle.kts
    (async () => {
      for (const name of ["build.gradle.kts", "build.gradle"]) {
        if (!hasFile(name)) continue;
        try {
          await fs2.access(path3.join(dirPath, name));
          hints.push(`${prefix}${name} (gradle)`);
          break;
        } catch {
        }
      }
    })(),
    // pyproject.toml
    (async () => {
      if (!hasFile("pyproject.toml")) return;
      try {
        const raw = await fs2.readFile(path3.join(dirPath, "pyproject.toml"), "utf8");
        const tools = ["pytest", "ruff", "mypy", "poetry", "uv"].filter(
          (tool) => new RegExp(`^\\s*\\[{1,2}tool\\.${tool}(?:\\s*\\]|\\.)`, "m").test(raw)
        );
        if (tools.includes("pytest") || /^\s*pytest\s*=/m.test(raw) || /["']pytest(?:[\s"'<>=!~;\[]|$)/m.test(raw)) {
          meta.pyprojectHasPytest = true;
        }
        hints.push(
          tools.length > 0 ? `${prefix}pyproject.toml (${tools.join(", ")})` : `${prefix}pyproject.toml`
        );
      } catch {
      }
    })(),
    // Cargo.toml
    (async () => {
      if (!hasFile("Cargo.toml")) return;
      try {
        const raw = await fs2.readFile(path3.join(dirPath, "Cargo.toml"), "utf8");
        const isWorkspace = /^\s*\[workspace\]/m.test(raw);
        hints.push(
          isWorkspace ? `${prefix}Cargo.toml (workspace)` : `${prefix}Cargo.toml`
        );
      } catch {
      }
    })(),
    // go.mod
    (async () => {
      if (!hasFile("go.mod")) return;
      try {
        const raw = await fs2.readFile(path3.join(dirPath, "go.mod"), "utf8");
        const m = /^module\s+(\S+)/m.exec(raw);
        hints.push(m?.[1] ? `${prefix}go.mod (${m[1]})` : `${prefix}go.mod`);
      } catch {
      }
    })(),
    // pnpm-workspace.yaml (root only)
    (async () => {
      if (prefix || !hasFile("pnpm-workspace.yaml")) return;
      try {
        const raw = await readBoundedTextFile(
          path3.join(dirPath, "pnpm-workspace.yaml"),
          deadlineMs,
          SNAPSHOT_IGNORE_MAX_BYTES
        );
        if (!raw) return;
        const found = parsePnpmWorkspacePackages(raw);
        if (found.length > 0) pnpmWorkspaces = found;
      } catch {
      }
    })(),
    // tsconfig.json / tsconfig.base.json / jsconfig.json paths (root only)
    (async () => {
      if (prefix) return;
      for (const cfgName of ["tsconfig.json", "tsconfig.base.json", "jsconfig.json"]) {
        if (!hasFile(cfgName)) continue;
        try {
          const raw = await readBoundedTextFile(
            path3.join(dirPath, cfgName),
            deadlineMs,
            SNAPSHOT_IGNORE_MAX_BYTES
          );
          if (!raw) continue;
          const parsed = parseSnapshotJsonc(raw);
          const co = parsed?.compilerOptions && typeof parsed.compilerOptions === "object" ? parsed.compilerOptions : null;
          if (co?.paths && typeof co.paths === "object" && !Array.isArray(co.paths)) {
            const allKeys = Object.keys(co.paths).map((k) => k.trim()).filter(Boolean);
            if (allKeys.length > 0) {
              meta.tsPathKeys = allKeys.slice(0, 6);
              meta.tsPathTotal = allKeys.length;
              break;
            }
          }
        } catch {
        }
      }
    })()
  ]);
  const combinedWorkspaces = [.../* @__PURE__ */ new Set([...pkgJsonWorkspaces, ...pnpmWorkspaces])];
  if (combinedWorkspaces.length > 0) {
    meta.pkgWorkspaces = combinedWorkspaces;
  }
  return { hints, meta };
}
function fitPathsSegment(tsPaths, tsPathTotal, maxBytes) {
  if (tsPaths.length === 0 || maxBytes <= 0) return null;
  const maxShow = Math.min(4, tsPaths.length);
  for (let count = maxShow; count >= 1; count--) {
    const shown = tsPaths.slice(0, count).join(", ");
    const remaining = Math.max(0, tsPathTotal - count);
    const seg = remaining > 0 ? `Paths: ${shown}, +${remaining}` : `Paths: ${shown}`;
    if (Buffer.byteLength(seg, "utf8") <= maxBytes) {
      return seg;
    }
  }
  return null;
}
function fitWorkspacesSegment(wsPatterns, details, maxBytes) {
  if (wsPatterns.length === 0 || maxBytes <= 0) return null;
  const detailSuffix = details.length > 0 ? ` (${details.join(", ")})` : "";
  const candidates = [];
  if (wsPatterns.length > 2) {
    candidates.push(`Workspaces: ${wsPatterns.slice(0, 2).join(", ")}, ...${detailSuffix}`);
  } else {
    candidates.push(`Workspaces: ${wsPatterns.join(", ")}${detailSuffix}`);
  }
  if (wsPatterns.length > 1) {
    candidates.push(`Workspaces: ${wsPatterns[0]}, +${wsPatterns.length - 1}${detailSuffix}`);
  }
  if (details.length > 0) {
    candidates.push(`Workspaces: ${wsPatterns[0]}${wsPatterns.length > 1 ? ", ..." : ""}`);
  }
  for (const cand of candidates) {
    if (Buffer.byteLength(cand, "utf8") <= maxBytes) {
      return cand;
    }
  }
  return null;
}
async function formatWorkspacesAndPathsSummary(workspaceDir, rootMeta, readSubdir, deadlineMs) {
  const resolvedWorkspace = path3.resolve(workspaceDir);
  const rawWsPatterns = rootMeta.pkgWorkspaces ?? [];
  const includes = /* @__PURE__ */ new Set();
  const excludes = [];
  for (const rawPat of rawWsPatterns) {
    const negative = rawPat.startsWith("!");
    const clean = sanitizeWorkspacePattern(negative ? rawPat.slice(1) : rawPat);
    if (!clean) continue;
    if (negative) excludes.push("/" + clean);
    else includes.add(clean);
  }
  const exclusions = parseGitignoreRules(excludes.join("\n"), "");
  const safeWsPatterns = [...includes].filter((p) => p.includes("*") || !isGitignored(p, true, exclusions));
  let wsDetails = [];
  if (safeWsPatterns.length > 0) {
    const pkgDirs = /* @__PURE__ */ new Set();
    for (const clean of safeWsPatterns.slice(0, 4)) {
      if (performance.now() >= deadlineMs) break;
      const simpleGlob = /^([^/*]+)\/\*$/.exec(clean);
      if (simpleGlob?.[1]) {
        const parentAbs = path3.resolve(resolvedWorkspace, simpleGlob[1]);
        if (!isStrictlyInsideDir(parentAbs, resolvedWorkspace)) continue;
        const dirRes = await readSubdir(simpleGlob[1]);
        if (dirRes.ok) {
          const subDirs = dirRes.value.filter(
            (e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules"
          ).sort((a, b) => compareCodeUnits(a.name, b.name));
          for (const d of subDirs) {
            if (performance.now() >= deadlineMs) break;
            const rel = `${simpleGlob[1]}/${d.name}`;
            if (!isGitignored(rel, true, exclusions)) pkgDirs.add(rel);
          }
        }
      } else if (!clean.includes("*")) {
        const directAbs = path3.resolve(resolvedWorkspace, clean);
        if (!isStrictlyInsideDir(directAbs, resolvedWorkspace)) continue;
        const stat = await raceWithDeadline(fs2.lstat(directAbs), deadlineMs);
        if (stat.ok && stat.value.isDirectory()) pkgDirs.add(clean);
      }
    }
    const pkgCount = pkgDirs.size;
    const samplePkgDirs = [...pkgDirs].slice(0, 3).map((rel) => path3.resolve(resolvedWorkspace, rel));
    const scopes = /* @__PURE__ */ new Map();
    if (samplePkgDirs.length > 0 && performance.now() < deadlineMs) {
      const realWsRes = await raceWithDeadline(fs2.realpath(resolvedWorkspace), deadlineMs);
      const realWorkspace = realWsRes.ok ? realWsRes.value : resolvedWorkspace;
      if (performance.now() < deadlineMs) {
        await Promise.all(
          samplePkgDirs.map(async (dirAbs) => {
            if (performance.now() >= deadlineMs) return;
            const pkgJsonPath = path3.join(dirAbs, "package.json");
            const realPkgRes = await raceWithDeadline(fs2.realpath(pkgJsonPath), deadlineMs);
            if (!realPkgRes.ok || !isStrictlyInsideDir(realPkgRes.value, realWorkspace)) return;
            const raw = await readBoundedTextFile(realPkgRes.value, deadlineMs, 16 * 1024);
            if (!raw) return;
            try {
              const parsed = JSON.parse(raw);
              const name = typeof parsed.name === "string" ? parsed.name.trim() : "";
              const m = /^(@[^/]+)\//.exec(name);
              if (m?.[1]) scopes.set(m[1], (scopes.get(m[1]) ?? 0) + 1);
            } catch {
            }
          })
        );
      }
    }
    const topScope = [...scopes.entries()].sort(
      (a, b) => b[1] - a[1] || compareCodeUnits(a[0], b[0])
    )[0]?.[0];
    const details = [];
    if (pkgCount > 0) details.push(`${pkgCount} pkg${pkgCount === 1 ? "" : "s"}`);
    if (topScope) details.push(`${topScope}/*`);
    wsDetails = details;
  }
  const tsPaths = rootMeta.tsPathKeys ?? [];
  const tsPathTotal = rootMeta.tsPathTotal ?? tsPaths.length;
  const wsSeg = fitWorkspacesSegment(safeWsPatterns, wsDetails, MAX_WORKSPACE_ANCHOR_BYTES);
  if (wsSeg && tsPaths.length > 0) {
    const sepBytes = 3;
    const remBytes = MAX_WORKSPACE_ANCHOR_BYTES - Buffer.byteLength(wsSeg, "utf8") - sepBytes;
    const pathsSeg = fitPathsSegment(tsPaths, tsPathTotal, remBytes);
    return pathsSeg ? `${wsSeg} | ${pathsSeg}` : wsSeg;
  }
  if (wsSeg) return wsSeg;
  return fitPathsSegment(tsPaths, tsPathTotal, MAX_WORKSPACE_ANCHOR_BYTES);
}
async function getProjectAndEnvSummary(workspaceDir, topRes, rootManifestPromise, isHomeRoot, deadlineMs, readSubdir, rootIgnoreRules) {
  const rootKnownFiles = topRes.ok ? new Set(topRes.value.filter((e) => !e.isDirectory()).map((e) => e.name)) : void 0;
  const rootRes = await rootManifestPromise;
  const rootHints = rootRes.ok ? [...rootRes.value.hints].sort() : [];
  const rootMeta = rootRes.ok ? rootRes.value.meta : {};
  const subHints = [];
  const subCues = [];
  if (!isHomeRoot && performance.now() < deadlineMs && topRes.ok) {
    const subdirs = topRes.value.filter(
      (e) => e.isDirectory() && !shouldSkipSnapshotEntry(e.name, true, false, isHomeRoot) && !MANIFEST_SKIP_SUBDIRS_LOWER.has(e.name.toLowerCase()) && !(rootIgnoreRules.length > 0 && isGitignored(e.name, true, rootIgnoreRules))
    ).sort((a, b) => compareCodeUnits(a.name, b.name)).slice(0, 8);
    let nextIdx = 0;
    const workerCount = Math.min(4, subdirs.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (true) {
          const idx = nextIdx++;
          if (idx >= subdirs.length || performance.now() >= deadlineMs) break;
          const d = subdirs[idx];
          const subDirRead = await readSubdir(d.name);
          if (!subDirRead.ok) {
            if (subDirRead.timedOut && performance.now() >= deadlineMs) break;
            continue;
          }
          if (performance.now() >= deadlineMs) break;
          const subDirPath = path3.join(workspaceDir, d.name);
          const subKnownFiles = new Set(
            subDirRead.value.filter((e) => !e.isDirectory()).map((e) => e.name)
          );
          const res = await raceWithDeadline(
            detectManifestsInDir(subDirPath, `${d.name}/`, subKnownFiles),
            deadlineMs
          );
          const subMeta = res.ok ? res.value.meta : {};
          if (res.ok) {
            subHints.push(...res.value.hints);
          }
          const subManagers = detectPackageManagers(subKnownFiles);
          const subRunners = detectTestRunnersFromFiles(subKnownFiles, subMeta);
          if (subManagers.length > 0 || subRunners.length > 0 || subMeta.pkgType) {
            subCues.push({
              name: d.name,
              managers: subManagers,
              testRunners: subRunners,
              pkgType: subMeta.pkgType
            });
          }
        }
      })
    );
  }
  subHints.sort();
  subCues.sort((a, b) => compareCodeUnits(a.name, b.name));
  const allHints = [...rootHints, ...subHints];
  const projectSummary = allHints.length > 0 ? `Project:
${allHints.slice(0, 6).map((h) => `  - ${h}`).join("\n")}` : null;
  const envSummary = isHomeRoot ? null : formatEnvAnchor(rootKnownFiles, rootMeta, subCues);
  const workspacesSummary = isHomeRoot ? null : await formatWorkspacesAndPathsSummary(workspaceDir, rootMeta, readSubdir, deadlineMs);
  return { projectSummary, envSummary, workspacesSummary };
}
function fitSectionToChars(section, budget, marker) {
  if (!Number.isFinite(budget) || budget <= 0) return "";
  const limit = Math.trunc(budget);
  if (limit <= 0) return "";
  if (section.length <= limit) return section;
  if (limit <= marker.length + 1) {
    return sliceSafeChars(section, limit);
  }
  const cutoff = limit - marker.length - 1;
  let trimmed = sliceSafeChars(section, cutoff);
  const lastNl = trimmed.lastIndexOf("\n");
  if (lastNl > 0) {
    trimmed = trimmed.slice(0, lastNl);
  }
  return `${trimmed}
${marker}`;
}
function fitSectionToBytes(section, budgetBytes, marker) {
  if (!Number.isFinite(budgetBytes) || budgetBytes <= 0) return "";
  const limit = Math.trunc(budgetBytes);
  if (limit <= 0) return "";
  if (Buffer.byteLength(section, "utf8") <= limit) return section;
  const markerBytes = Buffer.byteLength(marker, "utf8");
  if (limit <= markerBytes + 1) {
    return sliceUtf8Bytes(section, limit);
  }
  const cutoffBytes = limit - markerBytes - 1;
  let trimmed = sliceUtf8Bytes(section, cutoffBytes);
  const lastNl = trimmed.lastIndexOf("\n");
  if (lastNl > 0) {
    trimmed = trimmed.slice(0, lastNl);
  }
  const result = `${trimmed}
${marker}`;
  return Buffer.byteLength(result, "utf8") <= limit ? result : sliceUtf8Bytes(result, limit);
}
async function buildWorkspaceSnapshot(workspaceDir, options = {}) {
  const maxChars = typeof options.maxChars === "number" && Number.isFinite(options.maxChars) ? Math.max(0, Math.trunc(options.maxChars)) : 1500;
  const maxBytes = typeof options.maxBytes === "number" && Number.isFinite(options.maxBytes) ? Math.max(0, Math.trunc(options.maxBytes)) : maxChars;
  const gitTimeoutMs = options.gitTimeoutMs ?? 800;
  const scanTimeoutMs = typeof options.scanTimeoutMs === "number" && Number.isFinite(options.scanTimeoutMs) ? Math.max(1, Math.trunc(options.scanTimeoutMs)) : DEFAULT_SCAN_TIMEOUT_MS;
  const scanDeadline = performance.now() + scanTimeoutMs;
  const statRes = await raceWithDeadline(fs2.stat(workspaceDir), scanDeadline);
  if (!statRes.ok || !statRes.value.isDirectory()) return null;
  const gitPromise = getGitSummary(workspaceDir, gitTimeoutMs, options.gitExec);
  const topResPromise = raceWithDeadline(
    fs2.readdir(workspaceDir, { withFileTypes: true }),
    scanDeadline
  );
  const rootManifestPromise = topResPromise.then(
    (res) => {
      if (!res.ok) {
        return res.timedOut ? { ok: false, timedOut: true } : { ok: false, timedOut: false, errorCode: res.errorCode };
      }
      if (performance.now() >= scanDeadline) {
        return { ok: false, timedOut: true };
      }
      const rootKnownFiles = new Set(
        res.value.filter((e) => !e.isDirectory()).map((e) => e.name)
      );
      return raceWithDeadline(
        detectManifestsInDir(workspaceDir, "", rootKnownFiles, scanDeadline),
        scanDeadline
      );
    }
  );
  const [isHomeRoot, topRes] = await Promise.all([
    isHomeOrSystemRoot(workspaceDir, scanDeadline),
    topResPromise
  ]);
  let rootIgnoreRules = [];
  if (!isHomeRoot && topRes.ok && topRes.value.some((e) => !e.isDirectory() && e.name === ".gitignore")) {
    const rawIgnore = await readBoundedTextFile(path3.join(workspaceDir, ".gitignore"), scanDeadline);
    if (rawIgnore) {
      rootIgnoreRules = parseGitignoreRules(rawIgnore, "");
    }
  }
  const subdirCache = /* @__PURE__ */ new Map();
  const unreadableSubdirs = /* @__PURE__ */ new Set();
  const readTopSubdir = (dirName) => {
    const existing = subdirCache.get(dirName);
    if (existing) return existing;
    if (unreadableSubdirs.has(dirName)) {
      return Promise.resolve({ ok: false, timedOut: false, unreadable: true });
    }
    if (performance.now() >= scanDeadline) {
      const timedOut = Promise.resolve({
        ok: false,
        timedOut: true,
        unreadable: false
      });
      subdirCache.set(dirName, timedOut);
      return timedOut;
    }
    const promise = raceWithDeadline(
      fs2.readdir(path3.join(workspaceDir, dirName), { withFileTypes: true }),
      scanDeadline
    ).then((res) => {
      if (res.ok) return res;
      if (res.timedOut) return { ok: false, timedOut: true, unreadable: false };
      unreadableSubdirs.add(dirName);
      return { ok: false, timedOut: false, unreadable: true, errorCode: res.errorCode };
    });
    subdirCache.set(dirName, promise);
    return promise;
  };
  const [gitSummary, treeAndRules, projectAndEnv] = await Promise.all([
    gitPromise,
    getTwoLevelTree(workspaceDir, topRes, isHomeRoot, readTopSubdir, scanDeadline, rootIgnoreRules),
    getProjectAndEnvSummary(
      workspaceDir,
      topRes,
      rootManifestPromise,
      isHomeRoot,
      scanDeadline,
      readTopSubdir,
      rootIgnoreRules
    )
  ]);
  const { treeSummary, rulesSummary } = treeAndRules;
  const { projectSummary, envSummary, workspacesSummary } = projectAndEnv;
  const header = `[agy-fast startup snapshot] Workspace: ${workspaceDir}`;
  const sections = [
    header,
    gitSummary,
    projectSummary,
    envSummary,
    workspacesSummary,
    rulesSummary,
    treeSummary
  ].filter((s) => Boolean(s));
  if (sections.length <= 1) return null;
  const full = sections.join("\n");
  if (full.length <= maxChars && Buffer.byteLength(full, "utf8") <= maxBytes) {
    return full;
  }
  const suffix = "... [snapshot capped]";
  const headerBytes = Buffer.byteLength(header, "utf8");
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  if (maxChars <= header.length + suffix.length + 4 || maxBytes <= headerBytes + suffixBytes + 4) {
    const charCapped = fitSectionToChars(full, maxChars, suffix);
    return Buffer.byteLength(charCapped, "utf8") <= maxBytes ? charCapped : truncateWithByteNotice(charCapped, maxBytes);
  }
  const remainingAfterHeader = maxBytes - headerBytes;
  const nonEmptyCount = (gitSummary ? 1 : 0) + (projectSummary ? 1 : 0) + (envSummary ? 1 : 0) + (workspacesSummary ? 1 : 0) + (rulesSummary ? 1 : 0) + (treeSummary ? 1 : 0);
  const availableForBodies = remainingAfterHeader - nonEmptyCount;
  let projectPart = "";
  let envPart = "";
  let workspacesPart = "";
  let rulesPart = "";
  let gitPart = "";
  let treePart = "";
  let budgetLeft = availableForBodies;
  if (envSummary && budgetLeft > 0) {
    const envBytes = Buffer.byteLength(envSummary, "utf8");
    if (envBytes <= budgetLeft) {
      envPart = envSummary;
      budgetLeft -= envBytes;
    }
  }
  if (projectSummary && budgetLeft > 0) {
    const otherPresent = Boolean(gitSummary || treeSummary);
    const projectBytes = Buffer.byteLength(projectSummary, "utf8");
    const projectCap = otherPresent ? Math.min(projectBytes, Math.max(80, Math.floor(availableForBodies * 0.25))) : budgetLeft;
    projectPart = fitSectionToBytes(
      projectSummary,
      Math.min(budgetLeft, projectCap),
      "  ... [project capped]"
    );
    budgetLeft -= Buffer.byteLength(projectPart, "utf8");
  }
  if (gitSummary && budgetLeft > 0) {
    const gitBytes = Buffer.byteLength(gitSummary, "utf8");
    const gitCap = treeSummary ? Math.min(gitBytes, Math.max(100, Math.floor(budgetLeft * 0.48))) : budgetLeft;
    gitPart = fitSectionToBytes(
      gitSummary,
      Math.min(budgetLeft, gitCap),
      "  ... [git capped]"
    );
    budgetLeft -= Buffer.byteLength(gitPart, "utf8");
  }
  if (rulesSummary && budgetLeft > 0) {
    const rulesBytes = Buffer.byteLength(rulesSummary, "utf8");
    const minTreeReserve = treeSummary ? 64 : 0;
    if (rulesBytes + minTreeReserve <= budgetLeft) {
      rulesPart = rulesSummary;
      budgetLeft -= rulesBytes;
    }
  }
  if (workspacesSummary && budgetLeft > 0) {
    const wsBytes = Buffer.byteLength(workspacesSummary, "utf8");
    const minTreeReserve = treeSummary ? 64 : 0;
    if (wsBytes + minTreeReserve <= budgetLeft) {
      workspacesPart = workspacesSummary;
      budgetLeft -= wsBytes;
    }
  }
  if (treeSummary && budgetLeft > 0) {
    treePart = fitSectionToBytes(treeSummary, budgetLeft, suffix);
    budgetLeft -= Buffer.byteLength(treePart, "utf8");
  }
  let assembled = [header, gitPart, projectPart, envPart, workspacesPart, rulesPart, treePart].filter(Boolean).join("\n");
  if (assembled.length > maxChars) {
    assembled = fitSectionToChars(assembled, maxChars, suffix);
  }
  if (Buffer.byteLength(assembled, "utf8") > maxBytes) {
    assembled = fitSectionToBytes(assembled, maxBytes, suffix);
  }
  return assembled;
}

// src/utils/session-workspace.ts
import fs3 from "node:fs";
import os4 from "node:os";
import path4 from "node:path";
function readNonEmptyId(a, b) {
  for (const v of [a, b]) {
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return null;
}
function isSubagentSession(payload) {
  const convId = readNonEmptyId(payload.conversationId, payload.conversation_id);
  if (!convId) return false;
  const rootId = readNonEmptyId(payload.rootConversationId, payload.root_conversation_id);
  const parentId = readNonEmptyId(payload.parentConversationId, payload.parent_conversation_id);
  return Boolean(rootId && convId !== rootId || parentId && convId !== parentId);
}
function isFullAbsolutePath(dirPath) {
  return process.platform === "win32" ? /^(?:[A-Za-z]:[\\/]|\\\\[^\\])/.test(dirPath) : path4.isAbsolute(dirPath);
}
function canonicalizeDirSync(dirPath) {
  const resolved = path4.resolve(dirPath);
  try {
    return typeof fs3.realpathSync.native === "function" ? fs3.realpathSync.native(resolved) : fs3.realpathSync(resolved);
  } catch {
    return resolved;
  }
}
function isSameOrSubdir(candidate, root) {
  const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
  const normCandidate = caseInsensitive ? candidate.toLowerCase() : candidate;
  const normRoot = caseInsensitive ? root.toLowerCase() : root;
  const rel = path4.relative(normRoot, normCandidate);
  return rel === "" || rel !== ".." && !rel.startsWith(`..${path4.sep}`) && !path4.isAbsolute(rel);
}
function isInstalledPluginPath(dirPath) {
  const posix = dirPath.replace(/\\/g, "/");
  return /(?:^|\/)(?:\.gemini\/(?:config\/|antigravity[^/]*\/)?plugins|\.agents\/plugins)\/[^/]+(?:\/|$)/i.test(
    posix
  );
}
function detectPluginInstallDir(candidateDir, scriptPluginRoot, env = process.env, options = {}) {
  const allowLinkedDevCheckout = options.allowLinkedDevCheckout === true;
  const resolvedCandidate = path4.resolve(candidateDir);
  const canonCandidate = canonicalizeDirSync(resolvedCandidate);
  for (const envRoot of [env.PLUGIN_ROOT, env.AGY_PLUGIN_ROOT]) {
    if (typeof envRoot === "string" && envRoot.trim()) {
      const trimmedEnvRoot = envRoot.trim();
      const resolvedEnvRoot = path4.resolve(trimmedEnvRoot);
      const canonEnvRoot = canonicalizeDirSync(resolvedEnvRoot);
      if (isSameOrSubdir(canonCandidate, canonEnvRoot)) {
        if (!allowLinkedDevCheckout) {
          return trimmedEnvRoot;
        }
        const isDevCheckout = fs3.existsSync(
          path4.join(canonEnvRoot, "src", "mcp-server.ts")
        );
        if (!isDevCheckout || isSameOrSubdir(resolvedCandidate, resolvedEnvRoot) || isInstalledPluginPath(resolvedCandidate)) {
          return trimmedEnvRoot;
        }
      }
    }
  }
  const resolvedScriptRoot = path4.resolve(scriptPluginRoot);
  const canonScriptRoot = canonicalizeDirSync(resolvedScriptRoot);
  if (isSameOrSubdir(canonCandidate, canonScriptRoot)) {
    const isRuntimeOnlyInstall = fs3.existsSync(path4.join(canonScriptRoot, "plugin.json")) && !fs3.existsSync(path4.join(canonScriptRoot, "src", "mcp-server.ts"));
    if (isInstalledPluginPath(resolvedCandidate) || isInstalledPluginPath(canonScriptRoot) || isRuntimeOnlyInstall) {
      return scriptPluginRoot;
    }
  }
  return null;
}
function isPluginInstallDir(candidateDir, scriptPluginRoot, env = process.env, options = {}) {
  return detectPluginInstallDir(candidateDir, scriptPluginRoot, env, options) !== null;
}
function resolveHomeFromEnv(env) {
  const driveHome = process.platform === "win32" && typeof env.HOMEDRIVE === "string" && typeof env.HOMEPATH === "string" && env.HOMEDRIVE.trim() && env.HOMEPATH.trim() ? `${env.HOMEDRIVE.trim()}${env.HOMEPATH.trim()}` : "";
  for (const cand of [env.HOME, env.USERPROFILE, driveHome]) {
    if (typeof cand === "string" && cand.trim() && isFullAbsolutePath(cand.trim())) {
      return path4.resolve(cand.trim());
    }
  }
  try {
    const osHome = os4.homedir();
    if (osHome && isFullAbsolutePath(osHome)) {
      return path4.resolve(osHome);
    }
  } catch {
  }
  return "";
}
function expandLeadingTilde(rawPath, env) {
  if (rawPath === "~") {
    return resolveHomeFromEnv(env) || rawPath;
  }
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    const home = resolveHomeFromEnv(env);
    return home ? path4.join(home, rawPath.slice(2)) : rawPath;
  }
  return rawPath;
}
function isExistingDirectorySync(dirPath) {
  try {
    return fs3.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}
function collectExplicitWorkspaceCandidates(payload) {
  const lists = [
    payload.workspacePaths,
    payload.workspace_paths,
    payload.workspaceRoots,
    payload.workspace_roots
  ];
  const out = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === "string" && item.trim()) {
        out.push(item.trim());
      }
    }
  }
  return out;
}
async function resolveSessionWorkspaceDir(payload, scriptPluginRoot, env = process.env) {
  const rawExplicit = collectExplicitWorkspaceCandidates(payload);
  const validExplicitRoots = [];
  for (const item of rawExplicit) {
    const expanded = expandLeadingTilde(item, env);
    if (!isFullAbsolutePath(expanded)) continue;
    const resolved = path4.resolve(expanded);
    if (isExistingDirectorySync(resolved)) {
      validExplicitRoots.push(resolved);
    }
  }
  let primaryWorkspace = "";
  let primaryIsHomeOrRoot = false;
  let nonHomeExplicitRoots = [];
  if (validExplicitRoots.length > 0) {
    const homeFlags = await Promise.all(
      validExplicitRoots.map((root) => isHomeOrSystemRoot(root, void 0, env))
    );
    nonHomeExplicitRoots = validExplicitRoots.filter((_, idx) => !homeFlags[idx]);
    if (nonHomeExplicitRoots.length > 0) {
      primaryWorkspace = nonHomeExplicitRoots[0];
      primaryIsHomeOrRoot = false;
    } else {
      primaryWorkspace = validExplicitRoots[0];
      primaryIsHomeOrRoot = true;
    }
  }
  const rawCwd = typeof payload.cwd === "string" ? payload.cwd.trim() : "";
  const expandedCwd = rawCwd ? expandLeadingTilde(rawCwd, env) : "";
  const resolvedCwd = expandedCwd && isFullAbsolutePath(expandedCwd) ? path4.resolve(expandedCwd) : "";
  const validCwd = resolvedCwd && isExistingDirectorySync(resolvedCwd) && !isPluginInstallDir(resolvedCwd, scriptPluginRoot, env, {
    allowLinkedDevCheckout: true
  }) ? resolvedCwd : "";
  if (primaryWorkspace && validCwd) {
    if (await isHomeOrSystemRoot(validCwd, void 0, env)) {
      return primaryWorkspace;
    }
    if (primaryIsHomeOrRoot) {
      return validCwd;
    }
    const canonCwd = canonicalizeDirSync(validCwd);
    for (const root of nonHomeExplicitRoots) {
      if (isSameOrSubdir(canonCwd, canonicalizeDirSync(root))) {
        return validCwd;
      }
    }
    return primaryWorkspace;
  }
  return primaryWorkspace || validCwd;
}

// src/utils/swarm-rules.ts
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fsSync, { promises as fs4 } from "node:fs";
import os5 from "node:os";
import path5 from "node:path";
var SWARM_RULES_START_MARKER = "<!-- agy-fast:swarm-cli:start -->";
var SWARM_RULES_END_MARKER = "<!-- agy-fast:swarm-cli:end -->";
var SWARM_RULES_EXCLUDE_START = "# agy-fast:swarm-cli:start";
var SWARM_RULES_EXCLUDE_END = "# agy-fast:swarm-cli:end";
var SWARM_RULES_STATE_FILENAME = "swarm-rules-state.json";
var SWARM_RULES_MAX_TRACKED = 200;
var ANTIGRAVITY_RULE_CAP_BYTES = 24e3;
var SWARM_RULES_CONFIG_MAX_BYTES = 64 * 1024;
var GIT_CHECK_TIMEOUT_MS = 350;
var HARDENED_GIT_BASE_ARGS2 = [
  "--no-optional-locks",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.quotePath=false",
  "-c",
  "diff.external=",
  "-c",
  "gpg.program=false",
  "-c",
  "gpg.openpgp.program=false",
  "-c",
  "gpg.ssh.program=false",
  "-c",
  "gpg.x509.program=false"
];
var PLUGIN_ROOT_MANIFESTS = [
  "plugin.json",
  path5.join(".antigravity-plugin", "plugin.json"),
  path5.join(".gemini-plugin", "plugin.json")
];
var DISABLED_VALUES = /* @__PURE__ */ new Set(["0", "off", "false", "no"]);
var ENABLED_VALUES = /* @__PURE__ */ new Set(["1", "on", "true", "yes"]);
function getEnvValue(env, key, platform = process.platform) {
  const direct = env[key];
  if (direct !== void 0) return direct;
  if (platform === "win32") {
    const lower = key.toLowerCase();
    for (const [k, v] of Object.entries(env)) {
      if (k.toLowerCase() === lower) return v;
    }
  }
  return void 0;
}
function hasUnsafeControlChars(p) {
  return p.includes("\n") || p.includes("\r") || p.includes("\0");
}
function getPrivateHomeDir(env = process.env, platform = process.platform) {
  if (platform === "win32") {
    const userProfile = getEnvValue(env, "USERPROFILE", platform)?.trim();
    if (userProfile) return userProfile;
    const drive = getEnvValue(env, "HOMEDRIVE", platform);
    const homePath = getEnvValue(env, "HOMEPATH", platform);
    const driveHome = drive && homePath ? `${drive}${homePath}`.trim() : "";
    if (driveHome) return driveHome;
    const home = getEnvValue(env, "HOME", platform)?.trim();
    if (home) return home;
  } else {
    const home = env.HOME?.trim() || env.USERPROFILE?.trim();
    if (home) return home;
  }
  try {
    const fallback = os5.homedir()?.trim();
    return fallback || null;
  } catch {
    return null;
  }
}
function resolveGeminiBaseDir(env = process.env, platform = process.platform) {
  const geminiHome = getEnvValue(env, "GEMINI_HOME", platform)?.trim();
  if (geminiHome) {
    if (hasUnsafeControlChars(geminiHome)) return null;
    return path5.resolve(geminiHome);
  }
  const home = getPrivateHomeDir(env, platform);
  if (!home || hasUnsafeControlChars(home)) return null;
  return path5.join(path5.resolve(home), ".gemini");
}
function resolveCachePaths(env = process.env, platform = process.platform) {
  const customCache = getEnvValue(env, "AGY_FAST_CACHE_DIR", platform)?.trim();
  if (customCache) {
    if (hasUnsafeControlChars(customCache)) return null;
    const cacheDir2 = path5.resolve(customCache);
    return { cacheDir: cacheDir2, strictDirs: [cacheDir2] };
  }
  const geminiHome = getEnvValue(env, "GEMINI_HOME", platform)?.trim();
  if (geminiHome) {
    if (hasUnsafeControlChars(geminiHome)) return null;
    const base2 = path5.resolve(geminiHome);
    const cacheParent2 = path5.join(base2, "cache");
    const cacheDir2 = path5.join(cacheParent2, "agy-fast");
    return { cacheDir: cacheDir2, strictDirs: [base2, cacheParent2, cacheDir2] };
  }
  const home = getPrivateHomeDir(env, platform);
  if (!home || hasUnsafeControlChars(home)) return null;
  const base = path5.join(path5.resolve(home), ".gemini");
  const cacheParent = path5.join(base, "cache");
  const cacheDir = path5.join(cacheParent, "agy-fast");
  return { cacheDir, strictDirs: [cacheParent, cacheDir] };
}
function parseSwarmRulesConfigValue(val) {
  if (typeof val === "boolean") return val;
  if (typeof val === "string") {
    const norm = val.trim().toLowerCase();
    if (!norm) return null;
    if (ENABLED_VALUES.has(norm)) return true;
    if (DISABLED_VALUES.has(norm)) return false;
  }
  return null;
}
function isOwnedByCurrentUser(st, platform) {
  if (platform === "win32") return true;
  if (typeof process.getuid !== "function") return true;
  return st.uid === process.getuid();
}
function verifyRealDirSync(dirPath, platform) {
  try {
    const st = fsSync.lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (!isOwnedByCurrentUser(st, platform)) return false;
    return true;
  } catch {
    return false;
  }
}
function resolveDefaultGeminiCachePaths(env = process.env, platform = process.platform) {
  const home = getPrivateHomeDir(env, platform);
  if (!home || hasUnsafeControlChars(home)) return null;
  const base = path5.join(path5.resolve(home), ".gemini");
  const cacheParent = path5.join(base, "cache");
  const cacheDir = path5.join(cacheParent, "agy-fast");
  return { cacheDir, strictDirs: [cacheParent, cacheDir] };
}
function readSafeSwarmRulesFlagFromPaths(resolved, platform) {
  for (const dir of resolved.strictDirs) {
    if (!verifyRealDirSync(dir, platform)) return null;
  }
  let realCacheDir;
  try {
    realCacheDir = fsSync.realpathSync(resolved.cacheDir);
  } catch {
    return null;
  }
  if (!verifyRealDirSync(realCacheDir, platform)) return null;
  const configPath = path5.join(realCacheDir, "config.json");
  let st;
  try {
    st = fsSync.lstatSync(configPath);
  } catch {
    return null;
  }
  if (st.isSymbolicLink() || !st.isFile() || !isOwnedByCurrentUser(st, platform) || st.size > SWARM_RULES_CONFIG_MAX_BYTES) {
    return null;
  }
  let fd;
  try {
    const noFollow = platform !== "win32" && typeof fsSync.constants.O_NOFOLLOW === "number" ? fsSync.constants.O_NOFOLLOW : 0;
    fd = fsSync.openSync(configPath, fsSync.constants.O_RDONLY | noFollow);
    const fdStat = fsSync.fstatSync(fd);
    if (!fdStat.isFile() || !isOwnedByCurrentUser(fdStat, platform) || fdStat.size > SWARM_RULES_CONFIG_MAX_BYTES) {
      return null;
    }
    const buf = Buffer.alloc(fdStat.size);
    let offset = 0;
    while (offset < fdStat.size) {
      const n = fsSync.readSync(fd, buf, offset, fdStat.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const parsed = JSON.parse(buf.subarray(0, offset).toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parseSwarmRulesConfigValue(parsed.swarmRules);
  } catch {
    return null;
  } finally {
    if (fd !== void 0) {
      try {
        fsSync.closeSync(fd);
      } catch {
      }
    }
  }
}
function readSafeSwarmRulesFlag(env = process.env, platform = process.platform) {
  const resolved = resolveCachePaths(env, platform);
  if (!resolved) return null;
  const primary = readSafeSwarmRulesFlagFromPaths(resolved, platform);
  if (primary !== null) return primary;
  const customCache = getEnvValue(env, "AGY_FAST_CACHE_DIR", platform)?.trim();
  const geminiHome = getEnvValue(env, "GEMINI_HOME", platform)?.trim();
  if (!customCache && geminiHome) {
    const fallback = resolveDefaultGeminiCachePaths(env, platform);
    if (fallback && path5.resolve(fallback.cacheDir) !== path5.resolve(resolved.cacheDir)) {
      return readSafeSwarmRulesFlagFromPaths(fallback, platform);
    }
  }
  return null;
}
function isSwarmRulesEnabled(env = process.env, platform = process.platform) {
  const rawEnv = getEnvValue(env, "AGY_FAST_SWARM_RULES", platform)?.trim().toLowerCase();
  if (rawEnv) {
    if (ENABLED_VALUES.has(rawEnv)) return true;
    if (DISABLED_VALUES.has(rawEnv)) return false;
  }
  const cfgVal = readSafeSwarmRulesFlag(env, platform);
  return cfgVal !== null ? cfgVal : true;
}
function isExecutableBinOnPath(binName, env = process.env, platform = process.platform) {
  const rawPath = getEnvValue(env, "PATH", platform) || "";
  if (!rawPath) return false;
  const sep = platform === "win32" ? ";" : ":";
  const dirs = rawPath.split(sep).map((d) => d.trim().replace(/^"(.*)"$/, "$1")).filter(Boolean);
  const candidates = platform === "win32" ? [`${binName}.cmd`, `${binName}.exe`, `${binName}.ps1`, binName] : [binName];
  for (const dir of dirs) {
    for (const file of candidates) {
      const full = path5.join(dir, file);
      try {
        const st = fsSync.statSync(full);
        if (!st.isFile()) continue;
        if (platform !== "win32") {
          fsSync.accessSync(full, fsSync.constants.X_OK);
        }
        return true;
      } catch {
      }
    }
  }
  return false;
}
function resolveSwarmCliCommand(pluginDir, env = process.env, platform = process.platform) {
  if (isExecutableBinOnPath("agy-fast-mcp", env, platform)) {
    return "agy-fast-mcp --cli";
  }
  const entry = path5.join(path5.resolve(pluginDir), "dist", "mcp-server.mjs");
  const entryPosix = entry.split(path5.sep).join("/");
  const escaped = platform === "win32" ? entryPosix.replace(/"/g, '\\"') : entryPosix.replace(/(["\\$`])/g, "\\$1");
  return `node "${escaped}" --cli`;
}
function renderWorkspaceSwarmRulesBlock(cliCmd) {
  return [
    SWARM_RULES_START_MARKER,
    "## agy-fast Worker CLI (only when `mcp_agy-fast_fast_*` tools are absent)",
    "If `mcp_agy-fast_fast_*` MCP tools are NOT mounted (e.g., Swarm workers / subagents), batch multi-op calls via `run_command` instead of serial `rg`/`find`/multi-`edit_file` turns (keep parallel `read_file` for `<=3` known-small files or known line ranges):",
    `- \`${cliCmd} search --path <dir> --text "foo" --git "status --short"\` (per-query modifiers precede each query)`,
    `- \`${cliCmd} outline --skeleton a.ts b.ts\` (before reading \`>800\`-line or \`>=3\` unknown files)`,
    `- \`${cliCmd} slice a.ts:1-60 b.ts::Sym\` | \`${cliCmd} edit --best-effort --stdin\` (omit \`startLine\`/\`endLine\` on unique blocks) | \`${cliCmd} check --compact "c1" "c2"\``,
    `If \`mcp_agy-fast_fast_*\` IS mounted, follow plugin rules instead (\`${cliCmd} --help\` for full flags).`,
    SWARM_RULES_END_MARKER
  ].join("\n");
}
function detectEol(text) {
  if (text && text.includes("\r\n")) return "\r\n";
  return "\n";
}
function findMarkedSpan(text, startMarker, endMarker) {
  const start = text.indexOf(startMarker);
  if (start === -1) return null;
  const endPos = text.indexOf(endMarker, start + startMarker.length);
  if (endPos === -1) return null;
  return { start, end: endPos + endMarker.length };
}
function upsertMarkedBlock(existing, block, startMarker = SWARM_RULES_START_MARKER, endMarker = SWARM_RULES_END_MARKER) {
  const eol = detectEol(existing);
  const normalizedBlock = block.replace(/\r?\n/g, eol);
  if (existing === null || existing.length === 0) {
    const content2 = `${normalizedBlock}${eol}`;
    return { content: content2, changed: existing !== content2 };
  }
  const span = findMarkedSpan(existing, startMarker, endMarker);
  if (span) {
    const next = `${existing.slice(0, span.start)}${normalizedBlock}${existing.slice(span.end)}`;
    return { content: next, changed: next !== existing };
  }
  if (existing.trim().length === 0) {
    const content2 = `${normalizedBlock}${eol}`;
    return { content: content2, changed: existing !== content2 };
  }
  const sep = existing.endsWith(`${eol}${eol}`) ? "" : existing.endsWith(eol) ? eol : `${eol}${eol}`;
  const content = `${existing}${sep}${normalizedBlock}${eol}`;
  return { content, changed: content !== existing };
}
async function resolveGitRepoInfo(workspaceDir) {
  let current = path5.resolve(workspaceDir);
  for (let depth = 0; depth < 32; depth++) {
    const dotGit = path5.join(current, ".git");
    try {
      const st = await fs4.lstat(dotGit);
      let gitDir = "";
      if (st.isDirectory()) {
        gitDir = dotGit;
      } else if (st.isFile()) {
        const raw = await fs4.readFile(dotGit, "utf8");
        const m = /^gitdir:\s*(.+)$/im.exec(raw.trim());
        if (m?.[1]) {
          gitDir = path5.resolve(current, m[1].trim());
        }
      }
      if (gitDir) {
        let gitCommonDir = gitDir;
        try {
          const commonRaw = await fs4.readFile(path5.join(gitDir, "commondir"), "utf8");
          const trimmed = commonRaw.trim();
          if (trimmed) {
            gitCommonDir = path5.resolve(gitDir, trimmed);
          }
        } catch {
        }
        return { repoRoot: current, gitCommonDir };
      }
    } catch {
    }
    const parent = path5.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}
function isGitTrackedFile(repoRoot, relPosixPath, timeoutMs = GIT_CHECK_TIMEOUT_MS) {
  return new Promise((resolve) => {
    execFile(
      "git",
      [
        ...HARDENED_GIT_BASE_ARGS2,
        "-C",
        repoRoot,
        "ls-files",
        "--error-unmatch",
        "--",
        relPosixPath
      ],
      {
        timeout: timeoutMs,
        windowsHide: true,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GCM_INTERACTIVE: "never"
        }
      },
      (err) => {
        if (!err) {
          resolve("tracked");
          return;
        }
        const code = err.code;
        if (code === 1) {
          resolve("untracked");
          return;
        }
        resolve("unknown");
      }
    );
  });
}
async function writeFileAtomically(filePath, content) {
  const dir = path5.dirname(filePath);
  const base = path5.basename(filePath);
  const tmpPath = path5.join(
    dir,
    `.${base}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`
  );
  try {
    await fs4.writeFile(tmpPath, content, { encoding: "utf8", flag: "wx" });
    await fs4.rename(tmpPath, filePath);
  } catch (err) {
    await fs4.unlink(tmpPath).catch(() => {
    });
    throw err;
  }
}
async function ensureGitInfoExcludeEntry(gitCommonDir, relPosixPath) {
  const escapedRel = relPosixPath.replace(/^\/+/, "").replace(/([*?[\]\\])/g, "\\$1");
  const entry = `/${escapedRel}`;
  const infoDir = path5.join(gitCommonDir, "info");
  const excludePath = path5.join(infoDir, "exclude");
  try {
    const infoStat = await fs4.lstat(infoDir).catch(() => null);
    if (infoStat) {
      if (infoStat.isSymbolicLink() || !infoStat.isDirectory()) return null;
    } else {
      await fs4.mkdir(infoDir, { recursive: true });
    }
    let existing = null;
    const exStat = await fs4.lstat(excludePath).catch(() => null);
    if (exStat) {
      if (exStat.isSymbolicLink() || !exStat.isFile()) return null;
      existing = await fs4.readFile(excludePath, "utf8");
    }
    if (existing !== null) {
      const existingLines = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
      if (existingLines.has(entry)) {
        return { excludePath, entry, added: false };
      }
    }
    let managedEntries = [];
    if (existing !== null) {
      const span = findMarkedSpan(existing, SWARM_RULES_EXCLUDE_START, SWARM_RULES_EXCLUDE_END);
      if (span) {
        const body = existing.slice(span.start + SWARM_RULES_EXCLUDE_START.length, span.end - SWARM_RULES_EXCLUDE_END.length);
        managedEntries = body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      }
    }
    if (!managedEntries.includes(entry)) {
      managedEntries.push(entry);
    }
    const block = [
      SWARM_RULES_EXCLUDE_START,
      ...managedEntries,
      SWARM_RULES_EXCLUDE_END
    ].join("\n");
    const upserted = upsertMarkedBlock(
      existing,
      block,
      SWARM_RULES_EXCLUDE_START,
      SWARM_RULES_EXCLUDE_END
    );
    if (upserted.changed) {
      await writeFileAtomically(excludePath, upserted.content);
    }
    return { excludePath, entry, added: true };
  } catch {
    return null;
  }
}
async function isSafeSwarmRulesWorkspace(workspaceDir, pluginDir, env = process.env, platform = process.platform) {
  if (!workspaceDir || hasUnsafeControlChars(workspaceDir)) return false;
  const resolved = path5.resolve(workspaceDir);
  try {
    const st = await fs4.stat(resolved);
    if (!st.isDirectory()) return false;
  } catch {
    return false;
  }
  if (await isHomeOrSystemRoot(resolved, void 0, env)) return false;
  const canonWs = canonicalizeDirSync(resolved);
  try {
    const canonTmp = canonicalizeDirSync(os5.tmpdir());
    const caseInsensitive = platform === "win32" || platform === "darwin";
    if ((caseInsensitive ? canonWs.toLowerCase() : canonWs) === (caseInsensitive ? canonTmp.toLowerCase() : canonTmp)) {
      return false;
    }
  } catch {
  }
  if (isPluginInstallDir(resolved, pluginDir, env, {
    allowLinkedDevCheckout: false
  })) {
    return false;
  }
  for (const relManifest of PLUGIN_ROOT_MANIFESTS) {
    const manifestStat = await fs4.lstat(path5.join(resolved, relManifest)).catch(() => null);
    if (manifestStat && manifestStat.isFile()) {
      return false;
    }
  }
  const geminiBase = resolveGeminiBaseDir(env, platform);
  if (geminiBase) {
    const canonGemini = canonicalizeDirSync(geminiBase);
    if (isSameOrSubdir(canonWs, canonGemini)) {
      return false;
    }
  }
  return true;
}
async function ensureVerifiedCacheDir(env = process.env, platform = process.platform) {
  const resolved = resolveCachePaths(env, platform);
  if (!resolved) return null;
  try {
    await fs4.mkdir(resolved.cacheDir, { recursive: true, mode: 448 });
    for (const dir of resolved.strictDirs) {
      if (!verifyRealDirSync(dir, platform)) return null;
    }
    const realCache = fsSync.realpathSync(resolved.cacheDir);
    if (!verifyRealDirSync(realCache, platform)) return null;
    return realCache;
  } catch {
    return null;
  }
}
async function recordTrackedSwarmRule(entry, env = process.env, platform = process.platform) {
  const cacheDir = await ensureVerifiedCacheDir(env, platform);
  if (!cacheDir) return;
  const statePath = path5.join(cacheDir, SWARM_RULES_STATE_FILENAME);
  let state = { version: 1, entries: [] };
  try {
    const st = await fs4.lstat(statePath);
    if (st.isSymbolicLink() || !st.isFile() || !isOwnedByCurrentUser(st, platform)) {
      return;
    }
    if (st.size <= SWARM_RULES_CONFIG_MAX_BYTES * 4) {
      const parsed = JSON.parse(await fs4.readFile(statePath, "utf8"));
      if (parsed && typeof parsed === "object" && Array.isArray(parsed.entries)) {
        state = {
          version: 1,
          entries: parsed.entries.filter(
            (e) => Boolean(e && typeof e.filePath === "string" && typeof e.workspaceDir === "string")
          )
        };
      }
    }
  } catch {
  }
  const caseInsensitive = platform === "win32" || platform === "darwin";
  const keyOf = (p) => caseInsensitive ? path5.resolve(p).toLowerCase() : path5.resolve(p);
  const targetKey = keyOf(entry.filePath);
  const existing = state.entries.find((e) => keyOf(e.filePath) === targetKey);
  const merged = existing ? {
    workspaceDir: entry.workspaceDir,
    filePath: entry.filePath,
    // Preserve original creation & exclude ownership flags across subsequent updates
    createdFile: existing.createdFile,
    ...existing.excludePath || entry.excludePath ? { excludePath: existing.excludePath || entry.excludePath } : {},
    ...existing.excludeEntry || entry.excludeEntry ? { excludeEntry: existing.excludeEntry || entry.excludeEntry } : {},
    updatedAt: entry.updatedAt
  } : entry;
  const filtered = state.entries.filter((e) => keyOf(e.filePath) !== targetKey);
  filtered.unshift(merged);
  state.entries = filtered.slice(0, SWARM_RULES_MAX_TRACKED);
  await writeFileAtomically(statePath, `${JSON.stringify(state, null, 2)}
`).catch(() => {
  });
}
async function syncWorkspaceSwarmRules(options) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  try {
    if (!options.forceEnable && !isSwarmRulesEnabled(env, platform)) {
      return { status: "disabled" };
    }
    if (!await isSafeSwarmRulesWorkspace(options.workspaceDir, options.pluginDir, env, platform)) {
      return { status: "skipped-unsafe" };
    }
    const resolvedWs = path5.resolve(options.workspaceDir);
    const realWs = await fs4.realpath(resolvedWs).catch(() => resolvedWs);
    const geminiPath = path5.join(resolvedWs, "GEMINI.md");
    const realGeminiPath = path5.join(realWs, "GEMINI.md");
    let existingText = null;
    const stat = await fs4.lstat(geminiPath).catch(() => null);
    if (stat) {
      if (stat.isSymbolicLink() || !stat.isFile()) {
        return { status: "skipped-symlink", filePath: geminiPath };
      }
      if (stat.size > ANTIGRAVITY_RULE_CAP_BYTES) {
        return { status: "skipped-size-cap", filePath: geminiPath };
      }
      const rawBuf = await fs4.readFile(geminiPath);
      if (detectUtf16Bom(rawBuf) !== null || rawBuf.includes(0)) {
        return { status: "skipped-binary", filePath: geminiPath };
      }
      existingText = rawBuf.toString("utf8");
    }
    const cliCmd = resolveSwarmCliCommand(options.pluginDir, env, platform);
    const block = renderWorkspaceSwarmRulesBlock(cliCmd);
    const upserted = upsertMarkedBlock(
      existingText,
      block,
      SWARM_RULES_START_MARKER,
      SWARM_RULES_END_MARKER
    );
    if (existingText !== null && !upserted.changed) {
      return { status: "unchanged", filePath: geminiPath };
    }
    if (Buffer.byteLength(upserted.content, "utf8") > ANTIGRAVITY_RULE_CAP_BYTES) {
      return { status: "skipped-size-cap", filePath: geminiPath };
    }
    const gitInfo = await resolveGitRepoInfo(realWs);
    let excludePath;
    let excludeEntry;
    let excludeUpdated = false;
    if (gitInfo) {
      const relPosix = path5.relative(gitInfo.repoRoot, realGeminiPath).split(path5.sep).join("/");
      const tracked = await isGitTrackedFile(gitInfo.repoRoot, relPosix);
      if (tracked !== "untracked") {
        return { status: "skipped-tracked", filePath: geminiPath };
      }
      if (existingText === null) {
        const exRes = await ensureGitInfoExcludeEntry(gitInfo.gitCommonDir, relPosix);
        if (!exRes) {
          return { status: "error", filePath: geminiPath };
        }
        if (exRes.added) {
          excludePath = exRes.excludePath;
          excludeEntry = exRes.entry;
          excludeUpdated = true;
        }
      }
    }
    await writeFileAtomically(geminiPath, upserted.content);
    await recordTrackedSwarmRule(
      {
        workspaceDir: resolvedWs,
        filePath: geminiPath,
        createdFile: existingText === null,
        ...excludePath ? { excludePath } : {},
        ...excludeEntry ? { excludeEntry } : {},
        updatedAt: (/* @__PURE__ */ new Date()).toISOString()
      },
      env,
      platform
    );
    return {
      status: existingText === null ? "created" : "updated",
      filePath: geminiPath,
      excludeUpdated
    };
  } catch {
    return { status: "error" };
  }
}

// src/utils/updater-core.ts
import crypto2 from "node:crypto";
import { spawn as spawn2 } from "node:child_process";
import { promises as fs5, realpathSync } from "node:fs";
import os7 from "node:os";
import path7 from "node:path";

// src/utils/node-path.ts
import os6 from "node:os";
import path6 from "node:path";
var CONTROL_CHAR_RE = /[\0\r\n]/;
function getEnvValue2(env, key, platform) {
  if (env[key] !== void 0) return env[key];
  if (platform !== "win32") return void 0;
  const upper = key.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && v !== void 0) {
      return v;
    }
  }
  return void 0;
}
function getNodeHomeDir(env = process.env, platform = process.platform) {
  if (platform === "win32") {
    const userProfile = getEnvValue2(env, "USERPROFILE", platform)?.trim();
    if (userProfile) return userProfile;
    const hd = getEnvValue2(env, "HOMEDRIVE", platform);
    const hp = getEnvValue2(env, "HOMEPATH", platform);
    const driveHome = hd && hp ? `${hd}${hp}`.trim() : "";
    if (driveHome) return driveHome;
    const home = getEnvValue2(env, "HOME", platform)?.trim();
    if (home) return home;
    return os6.homedir();
  }
  return env.HOME?.trim() || env.USERPROFILE?.trim() || os6.homedir();
}
function expandHomePrefix(rawPath, env = process.env, platform = process.platform) {
  const trimmed = String(rawPath || "").trim();
  if (!trimmed) return "";
  const home = getNodeHomeDir(env, platform);
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/") || platform === "win32" && trimmed.startsWith("~\\")) {
    return path6.join(home, trimmed.slice(2));
  }
  return trimmed;
}
function parseNodePathPreference(raw, env = process.env, platform = process.platform) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("-") || CONTROL_CHAR_RE.test(trimmed)) {
    return "";
  }
  const lower = trimmed.toLowerCase();
  if (lower === "auto") return "auto";
  if (lower === "node" || lower === "bare") return "node";
  const expanded = expandHomePrefix(trimmed, env, platform);
  if (!expanded || CONTROL_CHAR_RE.test(expanded) || !path6.isAbsolute(expanded)) {
    return "";
  }
  return path6.normalize(expanded);
}

// src/utils/rules-profile.ts
function parseRulesProfile(raw) {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (v === "default" || v === "compact") return v;
  return null;
}

// src/utils/updater-core.ts
var DEFAULT_REPO_URL = "https://github.com/INK-Q/agy-fast.git";
var DEFAULT_CHECK_INTERVAL_HOURS = 4;
var LOCK_STALE_MS = 10 * 60 * 1e3;
var EAGER_MCP_TOOLS = [
  "batch_search",
  "apply_edits",
  "read_slices",
  "quick_outline",
  "run_checks"
];
var TOOL_PROFILES = {
  full: ["batch_search", "apply_edits", "read_slices", "quick_outline", "run_checks"],
  readonly: ["batch_search", "quick_outline", "read_slices"],
  minimal: ["batch_search", "apply_edits", "run_checks"]
};
function getHomeDir(env = process.env, platform = process.platform) {
  if (platform === "win32") {
    const userProfile = env.USERPROFILE?.trim();
    if (userProfile) return userProfile;
    const driveHome = env.HOMEDRIVE && env.HOMEPATH ? `${env.HOMEDRIVE}${env.HOMEPATH}`.trim() : "";
    if (driveHome) return driveHome;
    const home = env.HOME?.trim();
    if (home) return home;
    return os7.homedir();
  }
  return env.HOME?.trim() || env.USERPROFILE?.trim() || os7.homedir();
}
function canonicalizePathForStateKey(targetPath, platform = process.platform) {
  const resolved = path7.resolve(targetPath);
  const tail = [];
  let cur = resolved;
  let canonical = resolved;
  while (true) {
    try {
      const real = typeof realpathSync.native === "function" ? realpathSync.native(cur) : realpathSync(cur);
      canonical = tail.length > 0 ? path7.join(real, ...tail.reverse()) : real;
      break;
    } catch (err) {
      const code = err?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        canonical = resolved;
        break;
      }
      const parent = path7.dirname(cur);
      if (parent === cur) {
        canonical = resolved;
        break;
      }
      tail.push(path7.basename(cur));
      cur = parent;
    }
  }
  const normalized = path7.resolve(canonical);
  return platform === "win32" || platform === "darwin" ? normalized.toLowerCase() : normalized;
}
function getUpdaterPaths(env = process.env, pluginDir) {
  const custom = env.AGY_FAST_CACHE_DIR?.trim();
  const cacheDir = custom ? path7.resolve(custom) : path7.join(getHomeDir(env), ".gemini", "cache", "agy-fast");
  let stateDir = cacheDir;
  if (!custom && pluginDir && pluginDir.trim()) {
    const defaultGlobalPluginDir = path7.join(
      getHomeDir(env),
      ".gemini",
      "config",
      "plugins",
      "agy-fast"
    );
    const canonPlugin = canonicalizePathForStateKey(pluginDir);
    const canonDefault = canonicalizePathForStateKey(defaultGlobalPluginDir);
    if (canonPlugin !== canonDefault) {
      const installKey = crypto2.createHash("sha256").update(canonPlugin).digest("hex").slice(0, 16);
      stateDir = path7.join(cacheDir, "installs", installKey);
    }
  }
  return {
    cacheDir,
    stateFile: path7.join(stateDir, "update-state.json"),
    configFile: path7.join(cacheDir, "config.json"),
    lockFile: path7.join(stateDir, "update.lock")
  };
}
function parseSemver(raw) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(raw.trim());
  if (!m) return null;
  return [
    Number.parseInt(m[1], 10),
    Number.parseInt(m[2], 10),
    Number.parseInt(m[3], 10)
  ];
}
function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return a.localeCompare(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}
var MAX_CHECKSUMS_BYTES = 64 * 1024;
function parseAutoUpdateMode(raw) {
  if (typeof raw === "boolean") {
    return raw ? "auto" : "off";
  }
  if (typeof raw !== "string") return null;
  const norm = raw.trim().toLowerCase();
  if (norm === "auto" || norm === "on" || norm === "1" || norm === "true") {
    return "auto";
  }
  if (norm === "notify" || norm === "check") {
    return "notify";
  }
  if (norm === "off" || norm === "0" || norm === "false" || norm === "disabled") {
    return "off";
  }
  return null;
}
function parseUpdateChannel(raw) {
  if (typeof raw !== "string") return null;
  const norm = raw.trim().toLowerCase();
  if (norm === "release" || norm === "stable") return "release";
  if (norm === "main" || norm === "nightly" || norm === "edge") return "main";
  return null;
}
async function readJsonFile(filePath) {
  try {
    const raw = await fs5.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
  }
  return null;
}
var tmpWriteSeq = 0;
async function writeTextAtomically(filePath, content) {
  await fs5.mkdir(path7.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${++tmpWriteSeq}`;
  await fs5.writeFile(tmpPath, content, "utf8");
  try {
    await fs5.rename(tmpPath, filePath);
  } catch {
    try {
      await fs5.copyFile(tmpPath, filePath);
    } finally {
      await fs5.rm(tmpPath, { force: true }).catch(() => {
      });
    }
  }
}
async function writeJsonAtomically(filePath, data) {
  await writeTextAtomically(filePath, `${JSON.stringify(data, null, 2)}
`);
}
async function readUpdaterConfig(env = process.env) {
  const paths = getUpdaterPaths(env);
  return await readJsonFile(paths.configFile) ?? {};
}
async function readUpdateState(env = process.env, pluginDir) {
  const paths = getUpdaterPaths(env, pluginDir);
  return await readJsonFile(paths.stateFile) ?? {};
}
async function writeUpdateState(patch, env = process.env, pluginDir) {
  const paths = getUpdaterPaths(env, pluginDir);
  const existing = await readJsonFile(paths.stateFile) ?? {};
  const merged = { ...existing, ...patch };
  await writeJsonAtomically(paths.stateFile, merged);
  return merged;
}
function parseToolLoadingMode(raw) {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (v === "eager" || v === "lazy") return v;
  return null;
}
function parseToolProfile(raw) {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (v === "full" || v === "readonly" || v === "minimal") return v;
  return null;
}
var VALID_MCP_TOOL_SET = new Set(EAGER_MCP_TOOLS);
function parseConfiguredTools(raw) {
  let parts;
  if (Array.isArray(raw)) {
    if (raw.length === 0) return null;
    parts = [];
    for (const entry of raw) {
      if (typeof entry !== "string") return null;
      const trimmed = entry.trim();
      if (!trimmed || !VALID_MCP_TOOL_SET.has(trimmed)) return null;
      parts.push(trimmed);
    }
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    parts = trimmed.split(",").map((s) => s.trim());
    if (parts.some((p) => !p || !VALID_MCP_TOOL_SET.has(p))) return null;
  } else {
    return null;
  }
  const unique = [...new Set(parts)];
  return unique.length > 0 ? unique : null;
}
async function resolveUpdaterSettings(env = process.env) {
  const cfg = await readUpdaterConfig(env);
  const envMode = parseAutoUpdateMode(env.AGY_FAST_AUTO_UPDATE);
  const cfgMode = parseAutoUpdateMode(cfg.autoUpdate);
  const mode = envMode ?? cfgMode ?? "notify";
  const envHours = Number.parseFloat(env.AGY_FAST_UPDATE_INTERVAL_HOURS ?? "");
  const rawHours = Number.isFinite(envHours) && envHours >= 0.01 ? envHours : typeof cfg.checkIntervalHours === "number" && Number.isFinite(cfg.checkIntervalHours) && cfg.checkIntervalHours >= 0.01 ? cfg.checkIntervalHours : DEFAULT_CHECK_INTERVAL_HOURS;
  const checkIntervalHours = Math.max(0.01, Math.min(24 * 30, rawHours));
  const envChan = parseUpdateChannel(env.AGY_FAST_UPDATE_CHANNEL);
  const cfgChan = parseUpdateChannel(cfg.channel);
  const channel = envChan ?? cfgChan ?? "release";
  const envToolLoading = parseToolLoadingMode(env.AGY_FAST_TOOL_LOADING);
  const cfgToolLoading = parseToolLoadingMode(cfg.toolLoading);
  const hasExplicitToolLoading = Boolean(envToolLoading ?? cfgToolLoading);
  const toolLoading = envToolLoading ?? cfgToolLoading ?? "eager";
  const envToolProfile = parseToolProfile(env.AGY_FAST_PROFILE);
  const cfgTools = parseConfiguredTools(cfg.tools);
  const cfgToolProfile = parseToolProfile(cfg.toolProfile);
  const tools = envToolProfile ? null : cfgTools;
  const inferredPresetProfile = (() => {
    if (!tools) return null;
    const key = [...new Set(tools)].sort().join(",");
    for (const [presetName, presetTools] of Object.entries(TOOL_PROFILES)) {
      if ([...presetTools].sort().join(",") === key) {
        return presetName;
      }
    }
    return null;
  })();
  const toolProfile = envToolProfile ?? inferredPresetProfile ?? cfgToolProfile ?? "full";
  const envRulesProfile = parseRulesProfile(env.AGY_FAST_RULES_PROFILE);
  const cfgRulesProfile = parseRulesProfile(cfg.rulesProfile);
  const rulesProfile = envRulesProfile ?? cfgRulesProfile ?? "default";
  const envNodePath = parseNodePathPreference(env.AGY_FAST_NODE_PATH, env);
  const cfgNodePath = parseNodePathPreference(cfg.nodePath, env);
  const nodePath = envNodePath || cfgNodePath || "auto";
  const cfgRepoUrl = typeof cfg.repoUrl === "string" ? cfg.repoUrl.trim() : "";
  const repoUrl = env.AGY_FAST_REPO?.trim() || cfgRepoUrl || DEFAULT_REPO_URL;
  return {
    mode,
    checkIntervalHours,
    checkIntervalMs: Math.round(checkIntervalHours * 3600 * 1e3),
    channel,
    repoUrl,
    toolLoading,
    hasExplicitToolLoading,
    toolProfile,
    tools,
    rulesProfile,
    nodePath
  };
}
async function readInstalledVersion(pluginDir) {
  const manifest = await readJsonFile(
    path7.join(pluginDir, "plugin.json")
  );
  if (manifest && typeof manifest.version === "string" && manifest.version.trim()) {
    return manifest.version.trim();
  }
  return "0.0.0";
}
function shouldTriggerBackgroundCheck(state, nowMs, intervalMs) {
  const lastCompleted = state.lastCheckAt ? Date.parse(state.lastCheckAt) : NaN;
  const lastAttempt = state.lastCheckAttemptAt ? Date.parse(state.lastCheckAttemptAt) : NaN;
  if (Number.isFinite(lastCompleted) && nowMs - lastCompleted < intervalMs) {
    return false;
  }
  if (Number.isFinite(lastAttempt) && nowMs - lastAttempt < Math.min(intervalMs, 5 * 60 * 1e3)) {
    return false;
  }
  return true;
}
async function consumeSnapshotUpdateNotice(pluginDir, currentVersion, env = process.env) {
  const state = await readUpdateState(env, pluginDir);
  if (state.lastAppliedVersion && state.lastAppliedVersion === currentVersion && state.lastAppliedFrom && state.lastAppliedFrom !== currentVersion && state.notifiedAppliedVersion !== currentVersion) {
    await writeUpdateState({ notifiedAppliedVersion: currentVersion }, env, pluginDir).catch(
      () => {
      }
    );
    return `[agy-fast] Auto-updated v${state.lastAppliedFrom} -> v${currentVersion} (rules/hooks active now; reload Desktop/IDE window if MCP was already running).`;
  }
  const installerPath = path7.join(pluginDir, "scripts", "install.mjs");
  const isManualInstall = state.availableInstallKind === "symlink" || state.availableInstallKind === "dev-source" || state.availableInstallKind === "git-dirty";
  if (state.availableVersion && compareSemver(state.availableVersion, currentVersion) > 0) {
    if (state.skippedVersion === state.availableVersion || state.notifiedAvailableVersion === state.availableVersion) {
      return null;
    }
    await writeUpdateState(
      { notifiedAvailableVersion: state.availableVersion },
      env,
      pluginDir
    ).catch(() => {
    });
    const ver = state.availableVersion;
    const reason = state.availableReason ? ` (${state.availableReason})` : "";
    const urlSuffix = state.availableReleaseUrl ? ` | ${state.availableReleaseUrl}` : "";
    if (isManualInstall) {
      return `[agy-fast] Update available: v${currentVersion} -> v${ver}${reason}. Pull & build in repo, or skip: node "${installerPath}" update --skip-version ${ver}${urlSuffix}`;
    }
    return `[agy-fast] Update available: v${currentVersion} -> v${ver}${reason}. Run: node "${installerPath}" update --prompt (or --skip-version ${ver})${urlSuffix}`;
  }
  if (!state.availableVersion && state.availableCommit && state.availableCommit !== state.lastAppliedCommit && state.notifiedAvailableCommit !== state.availableCommit) {
    await writeUpdateState(
      { notifiedAvailableCommit: state.availableCommit },
      env,
      pluginDir
    ).catch(() => {
    });
    const refLabel = state.availableRef || "main";
    const shortSha = state.availableCommit.slice(0, 7);
    const reason = state.availableReason ? ` (${state.availableReason})` : "";
    const urlSuffix = state.availableReleaseUrl ? ` | ${state.availableReleaseUrl}` : "";
    if (isManualInstall) {
      return `[agy-fast] Update available on ${refLabel} (${shortSha})${reason}. Pull & build in repo.${urlSuffix}`;
    }
    return `[agy-fast] Update available on ${refLabel} (${shortSha})${reason}. Run: node "${installerPath}" update --prompt${urlSuffix}`;
  }
  return null;
}
function spawnBackgroundUpdateCheck(pluginDir, env = process.env) {
  const updaterPath = path7.join(pluginDir, "dist", "updater.mjs");
  try {
    const child = spawn2(
      process.execPath,
      [updaterPath, "--background", "--plugin-dir", pluginDir],
      {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env
      }
    );
    child.unref();
    return true;
  } catch {
    return false;
  }
}

// src/session-start.ts
var MAX_STDIN_BYTES = 256 * 1024;
var MAX_SNAPSHOT_BYTES = 1500;
async function readStdin(timeoutMs = 1500) {
  return new Promise((resolve) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    const endsWithCloseBrace = (buf) => {
      for (let i = buf.length - 1; i >= 0; i--) {
        const b = buf[i];
        if (b === 32 || b === 9 || b === 10 || b === 13) continue;
        return b === 125;
      }
      return false;
    };
    const hasCompleteJsonObject = () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text.startsWith("{") || !text.endsWith("}")) return false;
      try {
        const parsed = JSON.parse(text);
        return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
      } catch {
        return false;
      }
    };
    const onData = (chunk) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      const remaining = MAX_STDIN_BYTES - totalBytes;
      if (remaining <= 0) {
        finish();
        return;
      }
      if (buf.length > remaining) {
        chunks.push(buf.subarray(0, remaining));
        totalBytes += remaining;
        finish();
      } else {
        chunks.push(buf);
        totalBytes += buf.length;
        if (endsWithCloseBrace(buf) && hasCompleteJsonObject()) {
          finish();
        }
      }
    };
    const onEnd = () => finish();
    const onError = () => finish();
    const ignoreLateError = () => {
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.off("close", onEnd);
      process.stdin.off("error", onError);
      process.stdin.on("error", ignoreLateError);
      process.stdin.pause();
      if (typeof process.stdin.unref === "function") {
        process.stdin.unref();
      }
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref();
    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
    process.stdin.on("close", onEnd);
    process.stdin.on("error", onError);
  });
}
function writeAndExit(payload) {
  let exited = false;
  const done = () => {
    if (exited) return;
    exited = true;
    process.exit(0);
  };
  const failsafe = setTimeout(done, 150);
  failsafe.unref();
  process.stdout.on("error", done);
  try {
    process.stdout.write(payload, done);
  } catch {
    done();
  }
}
async function main() {
  try {
    const raw = (await readStdin()).trim();
    if (!raw) {
      writeAndExit("{}\n");
      return;
    }
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      writeAndExit("{}\n");
      return;
    }
    const pluginDir = path8.resolve(
      path8.dirname(fileURLToPath(import.meta.url)),
      ".."
    );
    const workspaceDir = await resolveSessionWorkspaceDir(
      payload,
      pluginDir,
      process.env
    );
    if (!workspaceDir) {
      writeAndExit("{}\n");
      return;
    }
    const [snapshot, oversizedRuleFiles] = await Promise.all([
      buildWorkspaceSnapshot(workspaceDir, {
        maxChars: MAX_SNAPSHOT_BYTES,
        maxBytes: MAX_SNAPSHOT_BYTES,
        gitTimeoutMs: 800
      }),
      detectOversizedWorkspaceRuleFiles(workspaceDir).catch(() => [])
    ]);
    if (!snapshot) {
      writeAndExit("{}\n");
      return;
    }
    if (!isSubagentSession(payload)) {
      await syncWorkspaceSwarmRules({
        workspaceDir,
        pluginDir,
        env: process.env
      }).catch(() => {
      });
    }
    const ruleLimitNotice = formatRuleLimitNotice(oversizedRuleFiles);
    let updateNotice = null;
    try {
      const settings = isSubagentSession(payload) ? null : await resolveUpdaterSettings();
      if (settings && settings.mode !== "off") {
        const [currentVersion, state] = await Promise.all([
          readInstalledVersion(pluginDir),
          readUpdateState(process.env, pluginDir)
        ]);
        updateNotice = await consumeSnapshotUpdateNotice(
          pluginDir,
          currentVersion,
          process.env
        );
        if (shouldTriggerBackgroundCheck(state, Date.now(), settings.checkIntervalMs)) {
          const updaterPath = path8.join(pluginDir, "dist", "updater.mjs");
          const hasUpdater = await fs6.access(updaterPath).then(() => true).catch(() => false);
          if (hasUpdater) {
            await writeUpdateState(
              {
                lastCheckAttemptAt: (/* @__PURE__ */ new Date()).toISOString()
              },
              process.env,
              pluginDir
            ).catch(() => {
            });
            spawnBackgroundUpdateCheck(pluginDir);
          }
        }
      }
    } catch {
    }
    let compatNotice = null;
    try {
      const configEditsFormat = await readSavedEditsFormat(process.env);
      const hostCompat = resolveHostCompat({
        transcriptPath: typeof payload.transcriptPath === "string" ? payload.transcriptPath : typeof payload.transcript_path === "string" ? payload.transcript_path : void 0,
        artifactDirectoryPath: typeof payload.artifactDirectoryPath === "string" ? payload.artifactDirectoryPath : typeof payload.artifact_directory_path === "string" ? payload.artifact_directory_path : void 0,
        modelName: typeof payload.modelName === "string" ? payload.modelName : typeof payload.model_name === "string" ? payload.model_name : void 0,
        env: process.env,
        configEditsFormat
      });
      compatNotice = formatSessionStartCompatNotice(hostCompat);
    } catch {
    }
    const trailingNotices = [ruleLimitNotice, compatNotice, updateNotice].filter(
      (n) => Boolean(n)
    );
    let messageText = snapshot;
    if (trailingNotices.length > 0) {
      const suffix = trailingNotices.join("\n");
      const combined = `${snapshot}
${suffix}`;
      if (Buffer.byteLength(combined, "utf8") <= MAX_SNAPSHOT_BYTES) {
        messageText = combined;
      } else {
        const noticeBytes = Buffer.byteLength(suffix, "utf8") + 1;
        const snapshotBudget = MAX_SNAPSHOT_BYTES - noticeBytes;
        messageText = snapshotBudget >= 64 ? `${truncateWithByteNotice(snapshot, snapshotBudget)}
${suffix}` : truncateWithByteNotice(combined, MAX_SNAPSHOT_BYTES);
      }
    }
    const response = {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: messageText
          }
        }
      ]
    };
    writeAndExit(`${JSON.stringify(response)}
`);
  } catch {
    writeAndExit("{}\n");
  }
}
void main();
