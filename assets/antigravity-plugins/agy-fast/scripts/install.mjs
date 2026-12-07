#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fsSync, { constants as fsConstants, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const PLUGIN_NAME = "agy-fast";
const EXPECTED_MCP_TOOLS = [
  "batch_search",
  "apply_edits",
  "read_slices",
  "quick_outline",
  "run_checks",
];
const TOOL_PROFILES = {
  full: ["batch_search", "apply_edits", "read_slices", "quick_outline", "run_checks"],
  readonly: ["batch_search", "quick_outline", "read_slices"],
  minimal: ["batch_search", "apply_edits", "run_checks"],
};
const SUPPORTED_MCP_CONFIG_HOSTS = [
  "mcp-only",
  "json",
  "generic",
  "antigravity",
];
const MAX_LOCAL_RULE_BYTES = 256 * 1024;
const BIN_SHIM_MARKER = "agy-fast-bin-shim";
const MAX_BIN_SHIM_WRAPPER_BYTES = 8 * 1024;
const BIN_SHIM_SPECS = [
  { name: "agy-fast", relTarget: path.join("scripts", "install.mjs") },
  { name: "agy-fast-mcp", relTarget: path.join("dist", "mcp-server.mjs") },
];
const SPILL_FILENAME_RE = /^spill-\d+-[a-z0-9_-]+-[0-9a-f]+\.txt$/;
const SPILL_TTL_MS = 24 * 60 * 60 * 1000;
const SPILL_SCAN_MAX_ENTRIES = 200;
const SPILL_CONFIG_MAX_BYTES = 64 * 1024;
const SPILL_DISABLED_VALUES = new Set(["0", "off", "false", "no"]);
const SPILL_ENABLED_VALUES = new Set(["1", "on", "true", "yes"]);
const STAGING_DIR_RE = /^staging-\d+-\d+$/;
const DEFAULT_REPO_URL = "https://github.com/INK-Q/agy-fast.git";
const DEFAULT_CHECK_INTERVAL_HOURS = 4;
const CONTROL_CHAR_RE = /[\0\r\n]/;
const REPO_RESET_TOKENS = new Set(["default", "none", "clear", "reset"]);
const VALID_LOCAL_RULE_TRIGGERS = new Set([
  "always_on",
  "model_decision",
  "glob",
  "manual",
]);
const CONFIG_PREFERENCE_KEYS = [
  "autoUpdate",
  "checkIntervalHours",
  "channel",
  "repoUrl",
  "editsFormat",
  "toolLoading",
  "toolProfile",
  "spill",
];
const KNOWN_COMMANDS = new Set([
  "install",
  "update",
  "config",
  "mcp-config",
  "swarm-brief",
  "uninstall",
  "status",
  "doctor",
]);
let configWriteSeq = 0;

const RUNTIME_FILES = [
  "plugin.json",
  "mcp_config.json",
  "hooks.json",
  "rules/AGENTS.md",
  "assets/logo.svg",
  "dist/mcp-server.mjs",
  "dist/session-start.mjs",
  "dist/benchmark.mjs",
  "dist/updater.mjs",
  "scripts/install.mjs",
  "LICENSE",
];

const OPTIONAL_DOC_FILES = [
  "assets/logo-light.svg",
  "assets/logo-dark.svg",
  "assets/architecture-light.svg",
  "assets/architecture-dark.svg",
  "assets/architecture-zh-light.svg",
  "assets/architecture-zh-dark.svg",
  "assets/sponsor-qoder-light.svg",
  "assets/sponsor-qoder-dark.svg",
  "README.md",
  "README.zh-CN.md",
  "README.zh-TW.md",
  "README.ja.md",
  "CHANGELOG.md",
  "docs/ANALYSIS_REPORT.md",
  "docs/ANALYSIS_REPORT.zh-CN.md",
  "docs/SAFETY_MONITOR_ANALYSIS.md",
  "docs/SAFETY_MONITOR_ANALYSIS.zh-CN.md",
  "docs/TERMUX.md",
];

function getHomeDir() {
  if (process.platform === "win32") {
    const driveHome =
      process.env.HOMEDRIVE && process.env.HOMEPATH
        ? `${process.env.HOMEDRIVE}${process.env.HOMEPATH}`
        : "";
    return process.env.USERPROFILE || driveHome || process.env.HOME || os.homedir();
  }
  return process.env.HOME || process.env.USERPROFILE || os.homedir();
}

function compareSemverSimple(a, b) {
  const pa = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(a || "").trim());
  const pb = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(b || "").trim());
  if (!pa || !pb) return null;
  for (let i = 1; i <= 3; i++) {
    const na = Number.parseInt(pa[i], 10);
    const nb = Number.parseInt(pb[i], 10);
    if (na !== nb) return na > nb ? 1 : -1;
  }
  return 0;
}

function getGlobalPluginDir() {
  return path.join(getHomeDir(), ".gemini", "config", "plugins", PLUGIN_NAME);
}

function getUpdaterCacheDir() {
  const custom = process.env.AGY_FAST_CACHE_DIR?.trim();
  return custom
    ? path.resolve(custom)
    : path.join(getHomeDir(), ".gemini", "cache", PLUGIN_NAME);
}

async function getUpdaterStatePath(targetDir) {
  const custom = process.env.AGY_FAST_CACHE_DIR?.trim();
  const cacheDir = getUpdaterCacheDir();
  if (custom || !targetDir || !String(targetDir).trim()) {
    return path.join(cacheDir, "update-state.json");
  }
  const canonTarget = toComparePath(await canonicalizeExistingPath(targetDir));
  const canonDefault = toComparePath(await canonicalizeExistingPath(getGlobalPluginDir()));
  if (canonTarget === canonDefault) {
    return path.join(cacheDir, "update-state.json");
  }
  const installKey = crypto
    .createHash("sha256")
    .update(canonTarget)
    .digest("hex")
    .slice(0, 16);
  return path.join(cacheDir, "installs", installKey, "update-state.json");
}

async function readJsonSafe(filePath) {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : null;
  } catch {
    return null;
  }
}

function parseAutoUpdateMode(raw) {
  if (typeof raw !== "string") return "";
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
  return "";
}

function parseIntervalHours(raw, { allowString = true } = {}) {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0.01) return null;
    return Math.max(0.01, Math.min(24 * 30, raw));
  }
  if (allowString && typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const parsed = Number.parseFloat(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0.01) return null;
    return Math.max(0.01, Math.min(24 * 30, parsed));
  }
  return null;
}

function parseUpdateChannel(raw) {
  if (typeof raw !== "string") return "";
  const norm = raw.trim().toLowerCase();
  if (norm === "release" || norm === "stable") return "release";
  if (norm === "main" || norm === "nightly" || norm === "edge") return "main";
  return "";
}

function isValidRepoUrlFormat(trimmed) {
  if (!trimmed || trimmed.startsWith("-") || CONTROL_CHAR_RE.test(trimmed)) {
    return false;
  }
  if (/^(?:https?|ssh|git):\/\/\S+$/i.test(trimmed)) return true;
  if (/^file:\/\/.+$/i.test(trimmed)) return true;
  if (/^[^@\s/:]+@[^:\s/]+:\S+$/.test(trimmed)) return true;
  if (/^(?:\/|\.\.?[\\/]|~[\\/]|[A-Za-z]:[\\/]|\\\\)/.test(trimmed)) return true;
  return false;
}

function parseRepoUrlValue(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!isValidRepoUrlFormat(trimmed)) {
    return "";
  }
  return trimmed;
}

function parseEditsFormat(raw) {
  if (typeof raw !== "string") return "";
  const norm = raw.trim().toLowerCase();
  return norm === "auto" || norm === "array" || norm === "string" ? norm : "";
}

function parseSpillFlagValue(raw) {
  const norm = String(raw ?? "").trim().toLowerCase();
  if (norm === "on" || norm === "true" || norm === "1") return true;
  if (norm === "off" || norm === "false" || norm === "0") return false;
  return null;
}

function parseSpillConfigValue(val) {
  if (typeof val === "boolean") return val;
  if (typeof val === "string") {
    const norm = val.trim().toLowerCase();
    if (!norm) return null;
    if (SPILL_DISABLED_VALUES.has(norm)) return false;
    if (SPILL_ENABLED_VALUES.has(norm)) return true;
  }
  return null;
}

function isOwnedByCurrentUser(st) {
  return process.platform === "win32" || st.uid === process.getuid();
}

function isSafeOwnedEntry(st, kind) {
  if (!st || st.isSymbolicLink()) return false;
  const rightType = kind === "dir" ? st.isDirectory() : st.isFile();
  return rightType && isOwnedByCurrentUser(st);
}

function assertSafeConfigEntry(st, targetPath, kind) {
  if (!st) return;
  if (st.isSymbolicLink()) {
    throw new Error(
      kind === "dir"
        ? `Refusing to write config inside symlinked cache directory: ${targetPath}`
        : `Refusing to overwrite symlinked config file: ${targetPath}`,
    );
  }
  const rightType = kind === "dir" ? st.isDirectory() : st.isFile();
  if (!rightType) {
    throw new Error(
      kind === "dir"
        ? `Refusing to write config: cache path is not a directory: ${targetPath}`
        : `Refusing to overwrite non-file config path: ${targetPath}`,
    );
  }
  if (!isOwnedByCurrentUser(st)) {
    throw new Error(
      `Refusing to write agy-fast config: ${targetPath} is not owned by the current user.`,
    );
  }
}

function resolveSpillCachePaths() {
  const customCache = process.env.AGY_FAST_CACHE_DIR?.trim();
  if (customCache) {
    if (CONTROL_CHAR_RE.test(customCache)) return null;
    const cacheDir = path.resolve(customCache);
    const spillDir = path.join(cacheDir, "spills");
    return { cacheDir, spillDir, strictDirs: [cacheDir, spillDir] };
  }

  const geminiHome = process.env.GEMINI_HOME?.trim();
  if (geminiHome) {
    if (CONTROL_CHAR_RE.test(geminiHome)) return null;
    const base = path.resolve(geminiHome);
    const cacheParent = path.join(base, "cache");
    const cacheDir = path.join(cacheParent, PLUGIN_NAME);
    const spillDir = path.join(cacheDir, "spills");
    return { cacheDir, spillDir, strictDirs: [base, cacheParent, cacheDir, spillDir] };
  }

  const home = getHomeDir()?.trim();
  if (!home || CONTROL_CHAR_RE.test(home)) return null;
  const base = path.join(path.resolve(home), ".gemini");
  const cacheParent = path.join(base, "cache");
  const cacheDir = path.join(cacheParent, PLUGIN_NAME);
  const spillDir = path.join(cacheDir, "spills");
  return { cacheDir, spillDir, strictDirs: [cacheParent, cacheDir, spillDir] };
}

function formatDisplayPath(rawPath) {
  const home = getHomeDir()?.trim();
  if (!home) return rawPath;
  const resolvedHome = path.resolve(home);
  const resolvedPath = path.resolve(rawPath);
  if (toComparePath(resolvedPath) === toComparePath(resolvedHome)) {
    return "~";
  }
  const homePrefix = resolvedHome.endsWith(path.sep)
    ? resolvedHome
    : `${resolvedHome}${path.sep}`;
  if (toComparePath(resolvedPath).startsWith(toComparePath(homePrefix))) {
    return `~${path.sep}${resolvedPath.slice(homePrefix.length)}`;
  }
  return resolvedPath;
}

async function tryLstat(p) {
  try {
    return await fs.lstat(p);
  } catch {
    return null;
  }
}

async function verifySafeCacheDir(cacheDir, ownedDirs) {
  if (!cacheDir || CONTROL_CHAR_RE.test(cacheDir)) {
    return { safeDir: null, unsafe: false };
  }
  for (const dir of ownedDirs) {
    const st = await tryLstat(dir);
    if (!st) return { safeDir: null, unsafe: false };
    if (!isSafeOwnedEntry(st, "dir")) return { safeDir: null, unsafe: true };
  }
  try {
    const realCache = await fs.realpath(cacheDir);
    const realSt = await tryLstat(realCache);
    if (!realSt) return { safeDir: null, unsafe: false };
    return isSafeOwnedEntry(realSt, "dir")
      ? { safeDir: realCache, unsafe: false }
      : { safeDir: null, unsafe: true };
  } catch {
    return { safeDir: null, unsafe: false };
  }
}

async function readSafeCacheConfigJson(safeCacheDir, { strict = false } = {}) {
  const configPath = path.join(safeCacheDir, "config.json");
  let st;
  try {
    st = await lstatSafe(configPath);
  } catch (err) {
    if (strict) throw err;
    return null;
  }
  if (!st) return null;
  if (!isSafeOwnedEntry(st, "file")) {
    if (strict) assertSafeConfigEntry(st, configPath, "file");
    return null;
  }
  if (st.size > SPILL_CONFIG_MAX_BYTES) return null;

  const noFollow =
    process.platform !== "win32" && typeof fsConstants.O_NOFOLLOW === "number"
      ? fsConstants.O_NOFOLLOW
      : 0;
  let fh;
  try {
    fh = await fs.open(configPath, fsConstants.O_RDONLY | noFollow);
  } catch (err) {
    if (strict && err?.code === "ELOOP") {
      throw new Error(`Refusing to overwrite symlinked config file: ${configPath}`);
    }
    if (err?.code === "ENOENT") return null;
    if (strict) throw err;
    return null;
  }
  try {
    const fdStat = await fh.stat();
    if (!isSafeOwnedEntry(fdStat, "file")) {
      if (strict) assertSafeConfigEntry(fdStat, configPath, "file");
      return null;
    }
    if (fdStat.size > SPILL_CONFIG_MAX_BYTES) return null;
    const chunks = [];
    const scratch = Buffer.allocUnsafe(4096);
    let total = 0;
    while (true) {
      const { bytesRead } = await fh.read(scratch, 0, scratch.length, null);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > SPILL_CONFIG_MAX_BYTES) return null;
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
    }
    const raw = Buffer.concat(chunks, total).toString("utf8").replace(/^\uFEFF/, "");
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  } catch (err) {
    if (strict) throw err;
    return null;
  } finally {
    await fh.close().catch(() => {});
  }
}

function resolveEffectiveConfig(cfg = {}, env = process.env) {
  const savedAutoUpdate = parseAutoUpdateMode(cfg.autoUpdate) || null;
  const savedInterval = parseIntervalHours(cfg.checkIntervalHours, { allowString: false });
  const savedChannel = parseUpdateChannel(cfg.channel) || null;
  const savedRepoUrl = parseRepoUrlValue(cfg.repoUrl) || null;
  const savedEditsFormat = parseEditsFormat(cfg.editsFormat) || null;
  const savedToolLoading = parseToolLoadingValue(cfg.toolLoading) || null;
  const savedToolProfile = parseToolProfileValue(cfg.toolProfile) || null;
  const savedSpill = parseSpillConfigValue(cfg.spill);

  const envAutoUpdate = parseAutoUpdateMode(env.AGY_FAST_AUTO_UPDATE);
  const envInterval = parseIntervalHours(env.AGY_FAST_UPDATE_INTERVAL_HOURS, {
    allowString: true,
  });
  const envChannel = parseUpdateChannel(env.AGY_FAST_UPDATE_CHANNEL);
  const envRepoUrl = parseRepoUrlValue(env.AGY_FAST_REPO);
  const envEditsFormat = parseEditsFormat(env.AGY_FAST_EDITS_FORMAT);
  const envToolLoading = parseToolLoadingValue(env.AGY_FAST_TOOL_LOADING);
  const envToolProfile = parseToolProfileValue(env.AGY_FAST_PROFILE);
  const rawEnvSpill = typeof env.AGY_FAST_SPILL === "string" ? env.AGY_FAST_SPILL.trim() : "";
  const envSpill = rawEnvSpill ? !SPILL_DISABLED_VALUES.has(rawEnvSpill.toLowerCase()) : null;

  const saved = {
    autoUpdate: savedAutoUpdate,
    checkIntervalHours: savedInterval,
    channel: savedChannel,
    repoUrl: savedRepoUrl,
    editsFormat: savedEditsFormat,
    toolLoading: savedToolLoading,
    toolProfile: savedToolProfile,
    spill: savedSpill,
  };

  const effective = {
    autoUpdate: envAutoUpdate || savedAutoUpdate || "notify",
    checkIntervalHours: envInterval ?? savedInterval ?? DEFAULT_CHECK_INTERVAL_HOURS,
    channel: envChannel || savedChannel || "release",
    repoUrl: envRepoUrl || savedRepoUrl || DEFAULT_REPO_URL,
    editsFormat: envEditsFormat || savedEditsFormat || "auto",
    toolLoading: envToolLoading || savedToolLoading || "eager",
    toolProfile: envToolProfile || savedToolProfile || "full",
    spill: envSpill !== null ? envSpill : savedSpill !== null ? savedSpill : true,
  };

  const envOverrides = {};
  if (envAutoUpdate) envOverrides.autoUpdate = "AGY_FAST_AUTO_UPDATE";
  if (envInterval !== null) envOverrides.checkIntervalHours = "AGY_FAST_UPDATE_INTERVAL_HOURS";
  if (envChannel) envOverrides.channel = "AGY_FAST_UPDATE_CHANNEL";
  if (envRepoUrl) envOverrides.repoUrl = "AGY_FAST_REPO";
  if (envEditsFormat) envOverrides.editsFormat = "AGY_FAST_EDITS_FORMAT";
  if (envToolLoading) envOverrides.toolLoading = "AGY_FAST_TOOL_LOADING";
  if (envToolProfile) envOverrides.toolProfile = "AGY_FAST_PROFILE";
  if (envSpill !== null) envOverrides.spill = "AGY_FAST_SPILL";

  const invalidEnvOverrides = {};
  if (typeof env.AGY_FAST_REPO === "string" && env.AGY_FAST_REPO.trim() && !envRepoUrl) {
    invalidEnvOverrides.repoUrl = {
      envVar: "AGY_FAST_REPO",
      value: env.AGY_FAST_REPO.trim(),
    };
  }

  return { saved, effective, envOverrides, invalidEnvOverrides };
}

async function writeUpdaterConfigFile(patch, { deleteKeys = [] } = {}) {
  const cacheDir = getUpdaterCacheDir();
  if (!process.env.AGY_FAST_CACHE_DIR?.trim()) {
    const cacheParent = path.dirname(cacheDir);
    assertSafeConfigEntry(await lstatSafe(cacheParent), cacheParent, "dir");
  }
  const cacheStat = await lstatSafe(cacheDir);
  if (cacheStat) {
    assertSafeConfigEntry(cacheStat, cacheDir, "dir");
  } else {
    await fs.mkdir(
      cacheDir,
      process.platform === "win32" ? { recursive: true } : { recursive: true, mode: 0o700 },
    );
    const createdStat = await lstatSafe(cacheDir);
    if (!createdStat) {
      throw new Error(`Refusing to write config inside unsafe cache directory: ${cacheDir}`);
    }
    assertSafeConfigEntry(createdStat, cacheDir, "dir");
  }

  const cfgPath = path.join(cacheDir, "config.json");
  const existing = (await readSafeCacheConfigJson(cacheDir, { strict: true })) || {};
  const merged = { ...existing, ...patch };
  for (const key of deleteKeys) {
    delete merged[key];
  }
  const tmpPath = `${cfgPath}.tmp.${process.pid}.${Date.now()}.${++configWriteSeq}`;
  try {
    await fs.writeFile(
      tmpPath,
      `${JSON.stringify(merged, null, 2)}\n`,
      process.platform === "win32"
        ? { encoding: "utf8", flag: "wx" }
        : { encoding: "utf8", mode: 0o600, flag: "wx" },
    );
    try {
      await fs.rename(tmpPath, cfgPath);
    } catch (renameErr) {
      const retryStat = await lstatSafe(cfgPath);
      if (retryStat) {
        assertSafeConfigEntry(retryStat, cfgPath, "file");
      }
      const isWinLockedRegularFile =
        process.platform === "win32" &&
        retryStat?.isFile() &&
        (isLockedTargetError(renameErr) || renameErr?.code === "EACCES");
      if (!isWinLockedRegularFile) {
        throw renameErr;
      }
      await fs.copyFile(tmpPath, cfgPath);
    }
  } finally {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
  }
  return { cfgPath, config: merged };
}

function matchFlag(arg, flagName) {
  return arg === flagName || arg.startsWith(`${flagName}=`);
}

function consumeFlagValue(args, i, flagName, allowEmpty = false, missingMessage = "") {
  const arg = args[i];
  const isEqualsForm = arg.startsWith(`${flagName}=`);
  const value = isEqualsForm ? arg.slice(flagName.length + 1) : args[i + 1];
  const nextIdx = isEqualsForm ? i : i + 1;
  const errMsg = missingMessage || `Missing value after ${flagName}`;
  if (value === undefined) {
    throw new Error(errMsg);
  }
  if (!isEqualsForm && value.startsWith("-")) {
    throw new Error(errMsg);
  }
  if (!allowEmpty && !value.trim()) {
    throw new Error(errMsg);
  }
  if (CONTROL_CHAR_RE.test(value)) {
    throw new Error(`Invalid control character in value for ${flagName}`);
  }
  return { value, nextIdx };
}

function parseArgs(argv) {
  const args = argv.slice(2);
  let command = "install";
  let targetDir = "";
  let projectDir = "";
  let useLink = false;
  let skipEnable = false;
  let skipAcp = false;
  let quiet = false;
  let json = false;
  let reset = false;
  let showHelp = false;
  let checkOnly = false;
  let promptUpdate = false;
  let skipVersion = "";
  let force = false;
  let autoUpdate = "";
  let intervalHours = null;
  let channel = "";
  let repoUrl = "";
  let clearRepoUrl = false;
  let editsFormat = "";
  let toolLoading = "";
  let toolProfile = "";
  let spill = null;
  let mcpHost = "";
  let mcpToolsRaw = null;
  let schemaCompat = "";
  let printRules = false;
  let binShim = false;
  let binShimDir = "";

  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-h" || a === "--help") {
      showHelp = true;
    } else if (a === "--link") {
      useLink = true;
    } else if (a === "--no-enable") {
      skipEnable = true;
    } else if (a === "--no-acp") {
      skipAcp = true;
    } else if (a === "--quiet" || a === "-q") {
      quiet = true;
    } else if (a === "--json") {
      json = true;
    } else if (a === "--reset") {
      reset = true;
    } else if (a === "--check") {
      checkOnly = true;
    } else if (a === "--prompt" || a === "--interactive" || a === "-i") {
      promptUpdate = true;
    } else if (matchFlag(a, "--skip-version")) {
      const { value, nextIdx } = consumeFlagValue(
        args,
        i,
        "--skip-version",
        false,
        "Missing version after --skip-version (expected e.g. 0.3.0 or 'none' to clear)",
      );
      i = nextIdx;
      const trimmedVer = value.trim();
      if (trimmedVer.startsWith("-")) {
        throw new Error(
          "Missing version after --skip-version (expected e.g. 0.3.0 or 'none' to clear)",
        );
      }
      skipVersion = trimmedVer;
    } else if (a === "--force") {
      force = true;
    } else if (matchFlag(a, "--auto-update")) {
      const { value, nextIdx } = consumeFlagValue(
        args,
        i,
        "--auto-update",
        false,
        "Invalid value after --auto-update (expected: auto | notify | off)",
      );
      i = nextIdx;
      const norm = value.trim().toLowerCase();
      if (!["auto", "notify", "off"].includes(norm)) {
        throw new Error("Invalid value after --auto-update (expected: auto | notify | off)");
      }
      autoUpdate = norm;
    } else if (matchFlag(a, "--interval")) {
      const { value, nextIdx } = consumeFlagValue(
        args,
        i,
        "--interval",
        false,
        "Invalid value after --interval (expected hours between 1 and 720)",
      );
      i = nextIdx;
      const parsed = Number(value.trim());
      if (!Number.isFinite(parsed) || parsed < 1 || parsed > 720) {
        throw new Error("Invalid value after --interval (expected hours between 1 and 720)");
      }
      intervalHours = parsed;
    } else if (matchFlag(a, "--channel")) {
      const { value, nextIdx } = consumeFlagValue(
        args,
        i,
        "--channel",
        false,
        "Invalid value after --channel (expected: release | main)",
      );
      i = nextIdx;
      const norm = value.trim().toLowerCase();
      if (!["release", "main"].includes(norm)) {
        throw new Error("Invalid value after --channel (expected: release | main)");
      }
      channel = norm;
    } else if (matchFlag(a, "--repo")) {
      const { value, nextIdx } = consumeFlagValue(
        args,
        i,
        "--repo",
        false,
        "Missing repository URL after --repo",
      );
      i = nextIdx;
      const trimmedRepo = value.trim();
      if (REPO_RESET_TOKENS.has(trimmedRepo.toLowerCase())) {
        repoUrl = "";
        clearRepoUrl = true;
      } else {
        if (!isValidRepoUrlFormat(trimmedRepo)) {
          throw new Error(
            `Invalid repository URL after --repo: ${value} (expected https://..., ssh://..., git@host:..., file://..., or local path)`,
          );
        }
        repoUrl = trimmedRepo;
        clearRepoUrl = false;
      }
    } else if (matchFlag(a, "--edits-format")) {
      const { value, nextIdx } = consumeFlagValue(
        args,
        i,
        "--edits-format",
        false,
        "Invalid value after --edits-format (expected: auto | array | string)",
      );
      i = nextIdx;
      const norm = value.trim().toLowerCase();
      if (!["auto", "array", "string"].includes(norm)) {
        throw new Error(
          "Invalid value after --edits-format (expected: auto | array | string)",
        );
      }
      editsFormat = norm;
    } else if (matchFlag(a, "--tool-loading")) {
      const { value, nextIdx } = consumeFlagValue(
        args,
        i,
        "--tool-loading",
        false,
        "Invalid value after --tool-loading (expected: eager | lazy)",
      );
      i = nextIdx;
      const norm = value.trim().toLowerCase();
      if (!["eager", "lazy"].includes(norm)) {
        throw new Error(
          "Invalid value after --tool-loading (expected: eager | lazy)",
        );
      }
      toolLoading = norm;
    } else if (matchFlag(a, "--profile")) {
      const { value, nextIdx } = consumeFlagValue(
        args,
        i,
        "--profile",
        false,
        "Invalid value after --profile (expected: full | readonly | minimal)",
      );
      i = nextIdx;
      const norm = value.trim().toLowerCase();
      if (!Object.prototype.hasOwnProperty.call(TOOL_PROFILES, norm)) {
        throw new Error(
          `Invalid value after --profile '${value}' (expected: full | readonly | minimal)`,
        );
      }
      toolProfile = norm;
    } else if (matchFlag(a, "--spill")) {
      const { value, nextIdx } = consumeFlagValue(
        args,
        i,
        "--spill",
        false,
        "Missing value after --spill (expected: on | off | true | false | 1 | 0)",
      );
      i = nextIdx;
      const parsedSpill = parseSpillFlagValue(value);
      if (parsedSpill === null) {
        throw new Error(
          `Invalid value after --spill '${value}' (expected: on | off | true | false | 1 | 0)`,
        );
      }
      spill = parsedSpill;
    } else if (matchFlag(a, "--host")) {
      const { value, nextIdx } = consumeFlagValue(
        args,
        i,
        "--host",
        false,
        `Missing value after --host (expected: ${SUPPORTED_MCP_CONFIG_HOSTS.join(" | ")})`,
      );
      i = nextIdx;
      const normalizedHost = value.trim().toLowerCase();
      if (!SUPPORTED_MCP_CONFIG_HOSTS.includes(normalizedHost)) {
        throw new Error(
          `Invalid value after --host '${value}' (expected: ${SUPPORTED_MCP_CONFIG_HOSTS.join(" | ")})`,
        );
      }
      mcpHost = normalizedHost;
    } else if (matchFlag(a, "--tools")) {
      const { value, nextIdx } = consumeFlagValue(
        args,
        i,
        "--tools",
        true,
        `Missing value after --tools (valid tools: ${EXPECTED_MCP_TOOLS.join(", ")})`,
      );
      i = nextIdx;
      mcpToolsRaw = value;
    } else if (matchFlag(a, "--schema-compat")) {
      const { value, nextIdx } = consumeFlagValue(
        args,
        i,
        "--schema-compat",
        false,
        "Missing value after --schema-compat (expected: standard | minimal)",
      );
      i = nextIdx;
      const normalizedCompat = value.trim().toLowerCase();
      if (!["standard", "minimal"].includes(normalizedCompat)) {
        throw new Error(
          `Invalid value after --schema-compat '${value}' (expected: standard | minimal)`,
        );
      }
      schemaCompat = normalizedCompat;
    } else if (a === "--rules") {
      printRules = true;
    } else if (a === "--bin-shim") {
      binShim = true;
    } else if (matchFlag(a, "--bin-shim-dir")) {
      const { value, nextIdx } = consumeFlagValue(
        args,
        i,
        "--bin-shim-dir",
        false,
        "Missing directory path after --bin-shim-dir",
      );
      i = nextIdx;
      binShimDir = path.resolve(expandHomePrefix(value.trim()));
      binShim = true;
    } else if (matchFlag(a, "--target")) {
      const { value, nextIdx } = consumeFlagValue(
        args,
        i,
        "--target",
        false,
        "Missing directory path after --target",
      );
      i = nextIdx;
      targetDir = path.resolve(value);
    } else if (a === "--project") {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        if (!next.trim()) {
          throw new Error("Missing directory path after --project");
        }
        if (CONTROL_CHAR_RE.test(next)) {
          throw new Error("Invalid control character in value for --project");
        }
        projectDir = path.resolve(args[++i]);
      } else {
        projectDir = process.cwd();
      }
    } else if (a.startsWith("--project=")) {
      const { value } = consumeFlagValue(
        args,
        i,
        "--project",
        false,
        "Missing directory path after --project",
      );
      projectDir = path.resolve(value);
    } else if (!a.startsWith("-")) {
      positional.push(a);
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }

  if (positional.length > 1) {
    throw new Error(
      `Unexpected extra argument: '${positional[1]}'. Run with --help for usage.`,
    );
  }
  if (positional.length === 1) {
    command = positional[0];
  }

  const isCustomTarget = Boolean(targetDir);
  if (!targetDir) {
    targetDir = projectDir
      ? path.join(projectDir, ".agents", "plugins", PLUGIN_NAME)
      : getGlobalPluginDir();
  }

  return {
    command,
    targetDir,
    isProject: Boolean(projectDir),
    isCustomTarget,
    useLink,
    skipEnable,
    skipAcp,
    quiet,
    json,
    reset,
    showHelp,
    checkOnly,
    promptUpdate,
    skipVersion,
    force,
    autoUpdate,
    intervalHours,
    channel,
    repoUrl,
    clearRepoUrl,
    editsFormat,
    toolLoading,
    toolProfile,
    spill,
    mcpHost,
    mcpToolsRaw,
    schemaCompat,
    printRules,
    binShim,
    binShimDir,
  };
}

function validateCommandOptions(opts) {
  if (!KNOWN_COMMANDS.has(opts.command)) {
    throw new Error(`Unknown command: ${opts.command}. Run with --help for usage.`);
  }

  const isMcpCfgFlag =
    opts.mcpHost ||
    opts.schemaCompat ||
    opts.printRules ||
    (opts.mcpToolsRaw !== null && opts.command !== "swarm-brief");
  if (opts.command !== "mcp-config" && isMcpCfgFlag) {
    throw new Error(
      "--host, --tools, --schema-compat, and --rules are only supported with the 'mcp-config' command (swarm-brief also accepts --tools).",
    );
  }

  const updateOnlyFlags = [];
  if (opts.checkOnly) updateOnlyFlags.push("--check");
  if (opts.promptUpdate) updateOnlyFlags.push("--prompt");
  if (opts.skipVersion) updateOnlyFlags.push("--skip-version");
  if (opts.force) updateOnlyFlags.push("--force");
  if (updateOnlyFlags.length > 0 && opts.command !== "update") {
    throw new Error(
      `${updateOnlyFlags.join(", ")} ${updateOnlyFlags.length === 1 ? "is" : "are"} only supported with the 'update' command.`,
    );
  }
  if (opts.command === "update") {
    if (opts.promptUpdate && opts.checkOnly) {
      throw new Error("--prompt cannot be combined with --check.");
    }
    if (opts.skipVersion && (opts.checkOnly || opts.promptUpdate || opts.force)) {
      throw new Error(
        "--skip-version cannot be combined with --check, --prompt, or --force.",
      );
    }
  }

  if (opts.reset && opts.command !== "config") {
    throw new Error("--reset is only supported with the 'config' command.");
  }

  const configMutationFlags = [];
  if (opts.autoUpdate) configMutationFlags.push("--auto-update");
  if (opts.intervalHours !== null) configMutationFlags.push("--interval");
  if (opts.channel) configMutationFlags.push("--channel");
  if (opts.repoUrl || opts.clearRepoUrl) configMutationFlags.push("--repo");
  if (opts.editsFormat) configMutationFlags.push("--edits-format");
  if (opts.spill !== null) configMutationFlags.push("--spill");

  if (
    configMutationFlags.length > 0 &&
    !["install", "update", "config"].includes(opts.command)
  ) {
    throw new Error(
      `${configMutationFlags.join(", ")} ${configMutationFlags.length === 1 ? "is" : "are"} only supported with 'install', 'update', or 'config'.`,
    );
  }
  if (
    opts.toolLoading &&
    !["install", "update", "config", "mcp-config"].includes(opts.command)
  ) {
    throw new Error(
      "--tool-loading is only supported with 'install', 'update', 'config', or 'mcp-config'.",
    );
  }
  if (
    opts.toolProfile &&
    !["install", "update", "config", "mcp-config", "swarm-brief"].includes(opts.command)
  ) {
    throw new Error(
      "--profile is only supported with 'install', 'update', 'config', 'mcp-config', or 'swarm-brief'.",
    );
  }
  if (opts.toolProfile && opts.mcpToolsRaw !== null) {
    throw new Error("Cannot combine --profile and --tools; specify one or the other.");
  }
  if (opts.reset && (configMutationFlags.length > 0 || opts.toolLoading || opts.toolProfile)) {
    throw new Error(
      "--reset cannot be combined with config modification flags (--auto-update, --interval, --channel, --repo, --edits-format, --tool-loading, --profile, --spill).",
    );
  }

  if (opts.useLink && opts.command !== "install") {
    throw new Error("--link is only supported with the 'install' command.");
  }
  if (opts.skipEnable && opts.command !== "install" && opts.command !== "uninstall") {
    throw new Error(
      "--no-enable is only supported with the 'install' or 'uninstall' commands.",
    );
  }
  if (
    opts.skipAcp &&
    !["install", "update", "config", "uninstall", "status", "doctor"].includes(opts.command)
  ) {
    throw new Error(`--no-acp is not supported with the '${opts.command}' command.`);
  }
  if (opts.json && !["doctor", "status", "config"].includes(opts.command)) {
    throw new Error(
      "--json is only supported with the 'doctor', 'status', or 'config' commands.",
    );
  }
  if (
    (opts.binShim || opts.binShimDir) &&
    !["install", "update", "status", "doctor", "uninstall"].includes(opts.command)
  ) {
    throw new Error(
      "--bin-shim and --bin-shim-dir are only supported with install, update, status, doctor, and uninstall.",
    );
  }
}

function printHelp() {
  console.log(`agy-fast installer

Usage:
  node scripts/install.mjs [command] [options]

Commands:
  install      Install agy-fast plugin (default)
  update       Check for and apply plugin updates from GitHub releases
  config       View, persist, or reset preferences
  mcp-config   Print standard MCP JSON config snippet (or generic rules via --rules)
  swarm-brief  Print compact agy-fast --cli snippet for worker / Swarm briefs
  uninstall    Remove installed agy-fast plugin
  status       Check installation and run live health checks
  doctor       Alias for status
  mcp          Start standalone MCP stdio server (forwards extra args)

Options (all value flags accept both '--flag value' and '--flag=value'):
  --project [dir]               Install/update <dir>/.agents/plugins/agy-fast
  --target <dir>                Use a custom plugin directory
  --link                        (install) Create a symlink to this repository (dev mode)
  --bin-shim                    (install, update) Expose agy-fast & agy-fast-mcp in an existing user PATH dir (e.g. ~/.local/bin)
  --bin-shim-dir <dir>          Install, inspect, or remove bin shims in <dir> (implies --bin-shim)
  --no-enable                   (install, uninstall) Skip running 'agy plugin enable/disable'
  --no-acp                      Skip syncing isolated T3 Code ACP / GEMINI_HOME profiles
  --check                       (update) Check for newer versions without applying
  --prompt, --interactive, -i   (update) Check GitHub and ask before updating ([y]es/[n]o/[s]kip)
  --skip-version <ver|none>     (update) Skip notifications/auto-updates for a version ('none' clears)
  --force                       (update) Re-apply even if already on the same version
  --auto-update notify|auto|off Configure background update mode (default notify)
  --interval <hours>            Configure background check interval in hours (default 4)
  --channel release|main        Configure update channel (default release)
  --repo <url|default>          Override git repository URL ('default'/'none'/'clear'/'reset' resets in config; one-shot on update)
  --edits-format auto|array|string
                                Configure apply_edits.edits schema preference (default auto)
  --tool-loading eager|lazy     Configure MCP tool loading mode in mcp_config.json (default eager)
  --profile full|readonly|minimal
                                Configure enabled MCP tool preset (default full)
  --spill on|off                Save >8.8 KB tool outputs to private spill cache (default on)
  --reset                       (config) Clear persisted preferences in config.json
  --json                        (doctor, status, config) Emit structured JSON output
  --host <target>               (mcp-config) Target JSON format: mcp-only | json | generic | antigravity
  --schema-compat standard|minimal
                                (mcp-config) Include --schema-compat=minimal in emitted args
  --tools <list>                (mcp-config/swarm-brief) Comma-separated tool subset for args, rules, or brief
  --rules                       (mcp-config) Print host-agnostic Markdown routing rules
  -h, --help                    Show this help
`);
}

function checkNodeVersion() {
  const major = Number.parseInt(process.versions.node.split(".")[0] || "0", 10);
  if (major < 20) {
    throw new Error(
      `Node.js >= 20 is required (current version: v${process.versions.node})`,
    );
  }
  return process.versions.node;
}

function spawnCliSync(bin, args, opts = {}) {
  const baseOpts = { windowsHide: true, ...opts };
  const direct = spawnSync(bin, args, baseOpts);
  if (process.platform !== "win32" || direct.error?.code !== "ENOENT") {
    return direct;
  }
  const whereRes = spawnSync("where.exe", [bin], {
    encoding: "utf8",
    timeout: 2000,
    windowsHide: true,
  });
  if (whereRes.error || whereRes.status !== 0) {
    return direct;
  }
  const candidates = (whereRes.stdout || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const resolved = candidates.find((p) => /\.(exe|cmd|bat)$/i.test(p));
  if (!resolved) {
    return direct;
  }
  if (/\.exe$/i.test(resolved)) {
    return spawnSync(resolved, args, baseOpts);
  }
  const quoteWin = (s) => `"${String(s).replace(/"/g, '""')}"`;
  const cmdLine = [quoteWin(resolved), ...args.map(quoteWin)].join(" ");
  return spawnSync("cmd.exe", ["/d", "/s", "/c", `"${cmdLine}"`], {
    ...baseOpts,
    windowsVerbatimArguments: true,
  });
}

function hasCommand(bin, args = ["--version"]) {
  const res = spawnCliSync(bin, args, {
    stdio: "ignore",
    timeout: 3000,
  });
  return !res.error && res.status === 0;
}

async function pathExists(p) {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

async function lstatSafe(p, fsOps = fs) {
  try {
    return await fsOps.lstat(p);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      return null;
    }
    throw err;
  }
}

async function statSafe(p) {
  try {
    return await fs.stat(p);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      return null;
    }
    throw err;
  }
}

function expandHomePrefix(rawPath) {
  const trimmed = String(rawPath || "").trim();
  if (!trimmed) return "";
  const home = getHomeDir();
  if (trimmed === "~") return home;
  if (
    trimmed.startsWith("~/") ||
    (process.platform === "win32" && trimmed.startsWith("~\\"))
  ) {
    return path.join(home, trimmed.slice(2));
  }
  return trimmed;
}

function getDefaultBinShimDirs() {
  const home = getHomeDir();
  return [path.join(home, ".local", "bin"), path.join(home, "bin")];
}

async function parsePathEntries() {
  const rawPath =
    process.env.PATH || (process.platform === "win32" ? process.env.Path || "" : "");
  const compareSet = new Set();
  for (const raw of rawPath.split(path.delimiter)) {
    let entry = raw.trim();
    if (!entry) continue;
    if (
      process.platform === "win32" &&
      entry.startsWith('"') &&
      entry.endsWith('"') &&
      entry.length >= 2
    ) {
      entry = entry.slice(1, -1).trim();
    }
    entry = expandHomePrefix(entry);
    if (!entry || !path.isAbsolute(entry)) continue;
    compareSet.add(toComparePath(await canonicalizeExistingPath(entry)));
  }
  return compareSet;
}

async function isDirOnPath(dirPath, pathCompareSet) {
  const compare = toComparePath(await canonicalizeExistingPath(dirPath));
  return pathCompareSet.has(compare);
}

function getBinShimFileName(baseName) {
  return process.platform === "win32" ? `${baseName}.cmd` : baseName;
}

function escapePosixSingleQuoted(str) {
  return String(str).replace(/'/g, "'\\''");
}

function renderPosixShimWrapper(targetScriptPath) {
  const quotedTarget = `'${escapePosixSingleQuoted(targetScriptPath)}'`;
  return [
    "#!/usr/bin/env sh",
    `# ${BIN_SHIM_MARKER}`,
    `# agy-fast-target: ${JSON.stringify(targetScriptPath)}`,
    `exec node ${quotedTarget} "$@"`,
    "",
  ].join("\n");
}

function toAsciiJsonString(str) {
  return JSON.stringify(String(str)).replace(/[^\x20-\x7e]|[%!]/g, (ch) => {
    return `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
  });
}

function toWindowsCmdJsString(str) {
  let out = "";
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (
      code < 0x20 ||
      code > 0x7e ||
      code === 0x21 || // !
      code === 0x22 || // "
      code === 0x25 || // %
      code === 0x26 || // &
      code === 0x27 || // '
      code === 0x3c || // <
      code === 0x3e || // >
      code === 0x5c || // \
      code === 0x5e || // ^
      code === 0x7c    // |
    ) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      out += str[i];
    }
  }
  return out;
}

function renderWindowsCmdShim(targetScriptPath) {
  const raw = String(targetScriptPath);
  if (/[\r\n\0"]/.test(raw)) {
    throw new Error(`Unsafe character in Windows shim target path: ${raw}`);
  }
  // Emit an ASCII-only node -e trampoline when targetScriptPath contains non-ASCII
  // characters (e.g. CJK %USERPROFILE%) so cmd.exe OEM codepages cannot mangle UTF-8.
  // Keep @node as the final line without trailing @endlocal so exit codes and
  // self-uninstall (deleting agy-fast.cmd while running) work cleanly.
  if (/[^\x20-\x7e]/.test(raw)) {
    const jsEscaped = toWindowsCmdJsString(raw);
    const trampoline =
      `const p='${jsEscaped}';` +
      "process.argv=[process.argv[0],p,...process.argv.slice(1)];" +
      "import('node:url').then(function(u){return import(u.pathToFileURL(p).href);})" +
      ".catch(function(e){console.error(e);process.exit(1);});";
    return [
      `@rem ${BIN_SHIM_MARKER}`,
      `@rem agy-fast-target: ${toAsciiJsonString(raw)}`,
      "@setlocal DisableDelayedExpansion",
      `@node -e "${trampoline}" -- %*`,
      "",
    ].join("\r\n");
  }
  const escaped = raw.replace(/%/g, "%%");
  return [
    `@rem ${BIN_SHIM_MARKER}`,
    "@setlocal DisableDelayedExpansion",
    `@node "${escaped}" %*`,
    "",
  ].join("\r\n");
}

function parseShimWrapper(content) {
  const lines = content.split(/\r?\n/).map((l) => l.trim());
  const hasMarker = lines.some(
    (l) =>
      /^#[ \t]*agy-fast-bin-shim$/i.test(l) ||
      /^@?rem[ \t]+agy-fast-bin-shim$/i.test(l),
  );
  if (!hasMarker) {
    return { hasMarker: false, targetPath: null };
  }
  for (const line of lines) {
    const targetMetaMatch = /^(?:#|@?rem)[ \t]+agy-fast-target:/i.exec(line);
    if (targetMetaMatch) {
      const rawJson = line.slice(targetMetaMatch[0].length).trim();
      try {
        const parsed = JSON.parse(rawJson);
        if (typeof parsed === "string" && parsed) {
          return { hasMarker: true, targetPath: parsed };
        }
      } catch {
        // Ignore malformed metadata line and continue checking command line
      }
    }
    const cmdMatch = /^@?node[ \t]+"([^"]+)"[ \t]+%\*$/.exec(line);
    if (cmdMatch) {
      return { hasMarker: true, targetPath: cmdMatch[1].replace(/%%/g, "%") };
    }
    const evalMatch = /^@?node[ \t]+-e[ \t]+"const p='([^']+)';/.exec(line);
    if (evalMatch) {
      try {
        const parsed = JSON.parse(`"${evalMatch[1]}"`);
        if (typeof parsed === "string" && parsed) {
          return { hasMarker: true, targetPath: parsed };
        }
      } catch {
        // Ignore malformed trampoline path literal
      }
    }
    if (line.startsWith("exec node '") && line.endsWith("' \"$@\"")) {
      const inner = line.slice("exec node '".length, -"' \"$@\"".length);
      return { hasMarker: true, targetPath: inner.replace(/'\\''/g, "'") };
    }
  }
  return { hasMarker: true, targetPath: null };
}

function toCompareSegment(seg) {
  return process.platform === "win32" || process.platform === "darwin"
    ? seg.toLowerCase()
    : seg;
}

function isInsideNodeModules(targetPath) {
  if (!targetPath) return false;
  const normalized = path.normalize(String(targetPath));
  const segments = normalized.split(/[\\/]+/).filter(Boolean);
  return segments.some((seg) => toCompareSegment(seg) === "node_modules");
}

function pathMatchesRelTarget(candidatePath, relTarget) {
  const parts = relTarget.split(/[\\/]/);
  if (parts.length !== 2) return false;
  const fileName = path.basename(candidatePath);
  const parentDir = path.dirname(candidatePath);
  if (parentDir === candidatePath) return false;
  const parentName = path.basename(parentDir);
  return (
    toCompareSegment(parentName) === toCompareSegment(parts[0]) &&
    toCompareSegment(fileName) === toCompareSegment(parts[1])
  );
}

async function inspectPluginDirOwnership(pluginRoot) {
  const manifest = await readJsonSafe(path.join(pluginRoot, "plugin.json"));
  if (manifest && typeof manifest.name === "string") {
    return manifest.name === PLUGIN_NAME ? "agy-fast" : "other";
  }
  const pkg = await readJsonSafe(path.join(pluginRoot, "package.json"));
  if (pkg && typeof pkg.name === "string") {
    return pkg.name === PLUGIN_NAME ? "agy-fast" : "other";
  }
  return (await isDirSafe(pluginRoot)) ? "unknown-dir" : "missing";
}

async function inspectBinShim(binDir, spec) {
  const fileName = getBinShimFileName(spec.name);
  const shimPath = path.join(binDir, fileName);
  const stat = await lstatSafe(shimPath);
  if (!stat) {
    return {
      spec,
      fileName,
      shimPath,
      status: "absent",
      owned: false,
      kind: null,
      targetPath: null,
      pluginDir: null,
    };
  }

  if (stat.isSymbolicLink()) {
    let linkTarget;
    try {
      linkTarget = await fs.readlink(shimPath);
    } catch {
      return {
        spec,
        fileName,
        shimPath,
        status: "foreign",
        owned: false,
        kind: "symlink",
        targetPath: null,
        pluginDir: null,
      };
    }
    const resolvedTarget = path.resolve(path.dirname(shimPath), linkTarget);
    if (!pathMatchesRelTarget(resolvedTarget, spec.relTarget)) {
      return {
        spec,
        fileName,
        shimPath,
        status: "foreign",
        owned: false,
        kind: "symlink",
        targetPath: resolvedTarget,
        pluginDir: null,
      };
    }
    const pluginDir = path.dirname(path.dirname(resolvedTarget));
    const realPluginDir = await canonicalizeExistingPath(pluginDir);
    const realTargetPath = await canonicalizeExistingPath(resolvedTarget);
    if (
      isInsideNodeModules(pluginDir) ||
      isInsideNodeModules(realPluginDir) ||
      isInsideNodeModules(realTargetPath)
    ) {
      return {
        spec,
        fileName,
        shimPath,
        status: "foreign",
        owned: false,
        kind: "symlink",
        targetPath: resolvedTarget,
        pluginDir: null,
      };
    }
    const ownership = await inspectPluginDirOwnership(pluginDir);
    if (ownership === "other" || ownership === "unknown-dir") {
      return {
        spec,
        fileName,
        shimPath,
        status: "foreign",
        owned: false,
        kind: "symlink",
        targetPath: resolvedTarget,
        pluginDir: null,
      };
    }
    const targetStat = await statSafe(resolvedTarget);
    const isExecutable =
      process.platform === "win32" ||
      Boolean(targetStat && (targetStat.mode & 0o111) !== 0);
    const ok = ownership === "agy-fast" && Boolean(targetStat?.isFile()) && isExecutable;
    return {
      spec,
      fileName,
      shimPath,
      status: ok ? "ok" : "broken",
      owned: true,
      kind: "symlink",
      targetPath: resolvedTarget,
      pluginDir,
    };
  }

  if (stat.isFile() && stat.size <= MAX_BIN_SHIM_WRAPPER_BYTES) {
    let content = "";
    try {
      content = await fs.readFile(shimPath, "utf8");
    } catch {
      content = "";
    }
    const parsed = parseShimWrapper(content);
    if (parsed.hasMarker) {
      const targetPath = parsed.targetPath ? path.resolve(parsed.targetPath) : null;
      const pluginDir =
        targetPath && pathMatchesRelTarget(targetPath, spec.relTarget)
          ? path.dirname(path.dirname(targetPath))
          : null;
      const targetStat = targetPath ? await statSafe(targetPath) : null;
      const isWrapperExec =
        process.platform === "win32" || (stat.mode & 0o111) !== 0;
      const ok = Boolean(pluginDir && targetStat?.isFile() && isWrapperExec);
      return {
        spec,
        fileName,
        shimPath,
        status: ok ? "ok" : "broken",
        owned: true,
        kind: "wrapper",
        targetPath,
        pluginDir,
      };
    }
  }

  return {
    spec,
    fileName,
    shimPath,
    status: "foreign",
    owned: false,
    kind: stat.isFile() ? "file" : "other",
    targetPath: null,
    pluginDir: null,
  };
}

async function writeFileAtomically(filePath, content, mode = null, fsOps = fs) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmpPath = path.join(
    dir,
    `.${base}.agy-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  try {
    await fsOps.writeFile(tmpPath, content, "utf8");
    if (mode !== null && process.platform !== "win32") {
      await fsOps.chmod(tmpPath, mode);
    }
    try {
      await fsOps.rename(tmpPath, filePath);
    } catch (renameErr) {
      const existingStat = await lstatSafe(filePath, fsOps);
      if (existingStat?.isSymbolicLink()) {
        // Never follow an existing symlink (e.g. an older bin shim pointing into
        // <pluginDir>/scripts/install.mjs or dist/mcp-server.mjs) via copyFile.
        try {
          await fsOps.unlink(filePath);
        } catch (unlinkErr) {
          if (unlinkErr?.code !== "ENOENT") {
            throw unlinkErr;
          }
        }
        try {
          await fsOps.rename(tmpPath, filePath);
          return;
        } catch {
          // If rename still fails after unlinking, create exclusively so a raced
          // symlink can never be followed or overwritten.
          const openFlags =
            fsSync.constants.O_WRONLY |
            fsSync.constants.O_CREAT |
            fsSync.constants.O_EXCL;
          const fh = await fsOps.open(filePath, openFlags, mode ?? 0o666);
          try {
            await fh.writeFile(content, "utf8");
            if (mode !== null && process.platform !== "win32") {
              await fh.chmod(mode);
            }
          } finally {
            await fh.close();
          }
          return;
        }
      }
      // Restrict in-place copyFile fallback strictly to locked regular files on Windows
      // (e.g. a currently-executing .cmd shim); rethrow on POSIX or non-regular targets.
      const isWinLockedRegularFile =
        process.platform === "win32" &&
        existingStat?.isFile() &&
        (isLockedTargetError(renameErr) || renameErr?.code === "EACCES");
      if (!isWinLockedRegularFile) {
        throw renameErr;
      }
      await fsOps.copyFile(tmpPath, filePath);
    }
  } finally {
    await fsOps.rm(tmpPath, { force: true }).catch(() => {});
  }
}

async function createPosixSymlinkAtomically(targetPath, linkPath) {
  const dir = path.dirname(linkPath);
  const base = path.basename(linkPath);
  const tmpLink = path.join(
    dir,
    `.${base}.agy-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  try {
    await fs.symlink(targetPath, tmpLink);
    await fs.rename(tmpLink, linkPath);
  } finally {
    await fs.rm(tmpLink, { force: true }).catch(() => {});
  }
}

async function installBinShims(resolvedPluginDir, opts) {
  if (opts.isProject && !opts.binShimDir) {
    if (!opts.quiet) {
      console.log(
        "Note: skipped --bin-shim for --project install (pass --bin-shim-dir <dir> to install shims for a project-local plugin).",
      );
    }
    return { attempted: false, binDir: null, installed: [], skipped: [] };
  }

  const pathCompareSet = await parsePathEntries();
  let binDir = opts.binShimDir;
  let onPath = false;
  if (binDir) {
    await fs.mkdir(binDir, { recursive: true });
    onPath = await isDirOnPath(binDir, pathCompareSet);
  } else {
    const candidates = getDefaultBinShimDirs();
    for (const candidate of candidates) {
      if ((await isDirSafe(candidate)) && (await isDirOnPath(candidate, pathCompareSet))) {
        binDir = candidate;
        onPath = true;
        break;
      }
    }
    if (!binDir) {
      if (!opts.quiet) {
        const existingCandidates = [];
        for (const candidate of candidates) {
          if (await isDirSafe(candidate)) {
            existingCandidates.push(candidate);
          }
        }
        const primaryDefault = candidates[0];
        if (existingCandidates.length > 0) {
          console.log(
            `Note: skipped --bin-shim because ${existingCandidates.join(" / ")} is not on PATH.`,
          );
          console.log(
            `      Add ${existingCandidates[0]} to PATH and re-run with --bin-shim, or pass --bin-shim-dir <dir>.`,
          );
        } else {
          console.log(
            `Note: skipped --bin-shim because no existing user bin directory on PATH was found (checked: ${candidates.join(", ")}).`,
          );
          console.log(
            `      Create ${primaryDefault} and add it to PATH, or pass --bin-shim-dir <dir>.`,
          );
        }
      }
      return { attempted: false, binDir: null, installed: [], skipped: [] };
    }
  }

  const installed = [];
  const skipped = [];
  const targetPluginCompare = await canonicalizeEntryComparePath(resolvedPluginDir);
  for (const spec of BIN_SHIM_SPECS) {
    const targetScriptPath = path.join(resolvedPluginDir, spec.relTarget);
    const targetStat = await statSafe(targetScriptPath);
    if (!targetStat?.isFile()) {
      throw new Error(`Cannot create bin shim '${spec.name}': missing ${targetScriptPath}`);
    }
    const existing = await inspectBinShim(binDir, spec);
    if (existing.status !== "absent" && !existing.owned) {
      skipped.push(existing);
      if (!opts.quiet) {
        console.warn(
          `Warning: skipped bin shim ${existing.shimPath}: existing file or symlink is not managed by ${PLUGIN_NAME}.`,
        );
      }
      continue;
    }

    if (process.platform === "win32") {
      await writeFileAtomically(existing.shimPath, renderWindowsCmdShim(targetScriptPath));
      installed.push({ name: existing.fileName, path: existing.shimPath, mode: "cmd" });
    } else {
      if ((targetStat.mode & 0o111) === 0) {
        await fs.chmod(targetScriptPath, 0o755);
      }
      const alreadyMatchingSymlink =
        existing.kind === "symlink" &&
        existing.status === "ok" &&
        existing.pluginDir &&
        (await canonicalizeEntryComparePath(existing.pluginDir)) === targetPluginCompare;
      if (alreadyMatchingSymlink) {
        installed.push({ name: existing.fileName, path: existing.shimPath, mode: "symlink" });
        continue;
      }
      let shimMode = "symlink";
      try {
        await createPosixSymlinkAtomically(targetScriptPath, existing.shimPath);
      } catch (err) {
        const code = err?.code;
        if (code === "EPERM" || code === "ENOTSUP" || code === "EXDEV") {
          await writeFileAtomically(
            existing.shimPath,
            renderPosixShimWrapper(targetScriptPath),
            0o755,
          );
          shimMode = "wrapper";
        } else {
          throw err;
        }
      }
      installed.push({ name: existing.fileName, path: existing.shimPath, mode: shimMode });
    }
  }

  if (!opts.quiet) {
    if (installed.length > 0) {
      console.log(
        `Installed bin shim(s) in ${binDir}: ${installed.map((i) => i.name).join(", ")}`,
      );
    }
    if (opts.binShimDir && !onPath) {
      console.log(
        `Note: ${binDir} is not currently on PATH; add it to PATH or invoke ${path.join(binDir, getBinShimFileName("agy-fast"))} directly.`,
      );
    }
  }
  return { attempted: true, binDir, onPath, installed, skipped };
}

async function collectBinShimStatuses(targetDir, binShimDir = "") {
  const dirs = binShimDir ? [binShimDir] : getDefaultBinShimDirs();
  const targetCompare = await canonicalizeEntryComparePath(targetDir);
  const dirReports = [];

  for (const dir of dirs) {
    const dirExists = await isDirSafe(dir);
    if (!dirExists && !binShimDir) continue;
    const entries = [];
    if (dirExists) {
      for (const spec of BIN_SHIM_SPECS) {
        const info = await inspectBinShim(dir, spec);
        const pluginCompare = info.pluginDir
          ? await canonicalizeEntryComparePath(info.pluginDir)
          : null;
        entries.push({ ...info, pluginCompare });
      }
    }
    const owned = entries.filter((e) => e.owned);
    const foreign = entries.filter((e) => e.status === "foreign");
    if (owned.length === 0 && !binShimDir) {
      continue;
    }
    const broken = owned.filter((e) => e.status === "broken");
    const okEntries = owned.filter((e) => e.status === "ok");
    const otherTargets = [
      ...new Set(
        okEntries
          .filter((e) => e.pluginCompare && e.pluginCompare !== targetCompare)
          .map((e) => e.pluginDir),
      ),
    ];
    let status = "none";
    if (broken.length > 0) {
      status = "broken";
    } else if (okEntries.length > 0) {
      status = "ok";
    }
    dirReports.push({
      binDir: dir,
      dirExists,
      status,
      owned,
      okEntries,
      broken,
      foreign,
      otherTargets,
    });
  }
  return dirReports;
}

async function findMatchingBinShims(targetPluginDir, binShimDir = "") {
  const dirs = binShimDir ? [binShimDir] : getDefaultBinShimDirs();
  const targetCompare = await canonicalizeEntryComparePath(targetPluginDir);
  const matches = [];
  for (const dir of dirs) {
    if (!(await isDirSafe(dir))) continue;
    for (const spec of BIN_SHIM_SPECS) {
      const info = await inspectBinShim(dir, spec);
      if (!info.owned || !info.pluginDir) continue;
      if ((await canonicalizeEntryComparePath(info.pluginDir)) === targetCompare) {
        matches.push({ ...info, binDir: dir });
      }
    }
  }
  return matches;
}

function toComparePath(p) {
  const normalized = path.resolve(p);
  return process.platform === "win32" || process.platform === "darwin"
    ? normalized.toLowerCase()
    : normalized;
}

async function canonicalizeExistingPath(p) {
  const resolved = path.resolve(p);
  const tail = [];
  let cur = resolved;
  while (true) {
    try {
      const real = await fs.realpath(cur);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") {
        return resolved;
      }
      const parent = path.dirname(cur);
      if (parent === cur) {
        return resolved;
      }
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

async function canonicalizeEntryComparePath(p) {
  const resolved = path.resolve(p);
  const stat = await lstatSafe(resolved);
  if (stat && !stat.isSymbolicLink()) {
    return toComparePath(await canonicalizeExistingPath(resolved));
  }
  const parent = path.dirname(resolved);
  if (parent === resolved) {
    return toComparePath(resolved);
  }
  const realParent = await canonicalizeExistingPath(parent);
  return toComparePath(path.join(realParent, path.basename(resolved)));
}

function isStrictAncestorPath(ancestorPath, descendantPath) {
  const rel = path.relative(ancestorPath, descendantPath);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

async function assertRemovableTarget(targetPath, stat) {
  if (!stat || stat.isSymbolicLink()) {
    return;
  }
  if (!stat.isDirectory()) {
    throw new Error(
      `Refusing to delete ${targetPath}: target exists and is not an ${PLUGIN_NAME} directory or symlink.`,
    );
  }
  const entries = await fs.readdir(targetPath);
  if (entries.length === 0) {
    return;
  }
  const manifest = await readJsonSafe(path.join(targetPath, "plugin.json"));
  if (manifest?.name !== PLUGIN_NAME) {
    throw new Error(
      `Refusing to delete non-empty directory ${targetPath}: missing plugin.json with name "${PLUGIN_NAME}".`,
    );
  }
}

async function removeTargetPath(targetPath, stat, { quiet = false } = {}) {
  if (!stat) {
    return;
  }
  if (stat.isSymbolicLink()) {
    await fs.unlink(targetPath);
    return;
  }
  if (stat.isDirectory()) {
    // Evacuate via atomic same-parent rename first so an EBUSY/EPERM lock fails before deleting any file.
    const trashPath = path.join(
      path.dirname(targetPath),
      `.${path.basename(targetPath)}.agy-trash-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );
    await fs.rename(targetPath, trashPath);
    try {
      await fs.rm(trashPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch (rmErr) {
      // Target path is already vacated atomically; warn instead of misclassifying post-rename cleanup errors as a target lock.
      if (!quiet) {
        console.warn(
          `Warning: removed ${targetPath}, but failed to clean up temporary staging directory ${trashPath}: ${rmErr instanceof Error ? rmErr.message : String(rmErr)}`,
        );
      }
    }
    return;
  }
  await fs.rm(targetPath, { force: true });
}

async function verifyMcpServerLive(mcpScriptPath, extraArgs = []) {
  const cleanMcpEnv = { ...process.env };
  delete cleanMcpEnv.AGY_FAST_TOOLS;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [mcpScriptPath, ...extraArgs], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: cleanMcpEnv,
    });

    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("MCP server smoke test timed out after 5s"));
    }, 5000);
    timer.unref();

    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const lines = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      if (lines.length < 2) {
        reject(
          new Error(
            `MCP server returned incomplete response (exit ${code}): ${stderr || stdout}`,
          ),
        );
        return;
      }
      try {
        const initResp = JSON.parse(lines[0]);
        const listResp = JSON.parse(lines[1]);
        const tools = listResp?.result?.tools;
        if (!initResp?.result?.serverInfo || !Array.isArray(tools)) {
          reject(new Error("Invalid MCP JSON-RPC responses"));
          return;
        }
        const applyEditsTool = tools.find((t) => t.name === "apply_edits");
        const applyEditsSchemaType = applyEditsTool
          ? applyEditsTool?.inputSchema?.properties?.edits?.type || "unknown"
          : "disabled";
        resolve({
          protocolVersion: initResp.result.protocolVersion,
          tools: tools.map((t) => t.name),
          applyEditsSchemaType,
        });
      } catch (err) {
        reject(err);
      }
    });

    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "agy-fast-doctor", version: "1.0" },
        },
      }) + "\n",
    );
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n",
    );
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n",
    );
    child.stdin.end();
  });
}

async function verifySessionStartLive(hookScriptPath, sampleWorkspace) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hookScriptPath], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, AGY_FAST_AUTO_UPDATE: "off" },
    });
    let stdout = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("SessionStart hook smoke test timed out after 5s"));
    }, 5000);
    timer.unref();

    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`SessionStart hook exited with code ${code}`));
        return;
      }
      try {
        const parsed = JSON.parse(stdout.trim());
        const msg = parsed?.injectSteps?.[0]?.systemMessage?.systemMessage || "";
        resolve({
          durationMs: Date.now() - start,
          bytes: Buffer.byteLength(msg, "utf8"),
        });
      } catch (err) {
        reject(err);
      }
    });

    child.stdin.end(
      JSON.stringify({
        cwd: sampleWorkspace,
        workspacePaths: [sampleWorkspace],
        hookEventName: "SessionStart",
      }),
    );
  });
}

async function assertSourceFilesPresent(srcRoot) {
  for (const rel of RUNTIME_FILES) {
    const src = path.join(srcRoot, rel);
    if (!(await pathExists(src))) {
      throw new Error(
        `Missing required file: ${rel}. Run 'npm run build' first if installing from source.`,
      );
    }
  }
}

async function copyRuntimeFiles(srcRoot, dstRoot) {
  await assertSourceFilesPresent(srcRoot);
  await fs.mkdir(dstRoot, { recursive: true });
  const toCopy = [...RUNTIME_FILES];
  for (const opt of OPTIONAL_DOC_FILES) {
    if (await pathExists(path.join(srcRoot, opt))) {
      toCopy.push(opt);
    }
  }
  for (const rel of toCopy) {
    const src = path.join(srcRoot, rel);
    const dst = path.join(dstRoot, rel);
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.copyFile(src, dst);
  }
}

function isLockedTargetError(err) {
  const code = err?.code;
  return code === "EBUSY" || code === "EPERM";
}

function formatLockedTargetError(targetPath, err) {
  const code = err?.code || "LOCKED";
  return new Error(
    `Cannot replace ${targetPath} (${code}): target is in use by a running MCP host process. Close the running host/MCP process and retry.`,
  );
}

async function syncRuntimeFilesAtomically(srcRoot, dstRoot) {
  await assertSourceFilesPresent(srcRoot);
  await fs.mkdir(dstRoot, { recursive: true });
  // Sync plugin.json LAST so a partial failure never advances the installed version marker
  // while dist/*.mjs remain on the previous version.
  const runtimeWithoutManifest = RUNTIME_FILES.filter((rel) => rel !== "plugin.json");
  const toCopy = [...runtimeWithoutManifest];
  for (const opt of OPTIONAL_DOC_FILES) {
    if (await pathExists(path.join(srcRoot, opt))) {
      toCopy.push(opt);
    }
  }
  toCopy.push("plugin.json");

  let seq = 0;
  for (const rel of toCopy) {
    const src = path.join(srcRoot, rel);
    const dst = path.join(dstRoot, rel);
    await fs.mkdir(path.dirname(dst), { recursive: true });
    const tmp = `${dst}.agy-tmp.${process.pid}.${seq++}`;
    try {
      await fs.copyFile(src, tmp);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
    try {
      await fs.rename(tmp, dst);
    } catch {
      try {
        await fs.copyFile(tmp, dst);
      } finally {
        await fs.rm(tmp, { force: true }).catch(() => {});
      }
    }
  }
}

function parseToolLoadingValue(raw) {
  if (typeof raw !== "string") return "";
  const v = raw.trim().toLowerCase();
  return v === "eager" || v === "lazy" ? v : "";
}

function parseToolProfileValue(raw) {
  if (typeof raw !== "string") return "";
  const v = raw.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(TOOL_PROFILES, v) ? v : "";
}

async function resolveEffectiveToolLoading(explicitOverride = "") {
  const explicit = parseToolLoadingValue(explicitOverride);
  if (explicit) return explicit;
  const fromEnv = parseToolLoadingValue(process.env.AGY_FAST_TOOL_LOADING || "");
  if (fromEnv) return fromEnv;
  const cfgPath = path.join(getUpdaterCacheDir(), "config.json");
  const cfg = (await readJsonSafe(cfgPath)) || {};
  return parseToolLoadingValue(cfg.toolLoading) || "eager";
}

async function resolveEffectiveToolProfile(explicitOverride = "") {
  const explicit = parseToolProfileValue(explicitOverride);
  if (explicit) return explicit;
  const fromEnv = parseToolProfileValue(process.env.AGY_FAST_PROFILE || "");
  if (fromEnv) return fromEnv;
  const cfgPath = path.join(getUpdaterCacheDir(), "config.json");
  const cfg = (await readJsonSafe(cfgPath)) || {};
  return parseToolProfileValue(cfg.toolProfile) || "full";
}

function extractConfiguredMcpTools(installedMcpCfg) {
  const fast = installedMcpCfg?.mcpServers?.fast;
  if (!fast || typeof fast !== "object") {
    return { configuredTools: null, mcpServerArgs: [] };
  }
  let rawTools = null;
  if (Array.isArray(fast.args)) {
    for (let i = 0; i < fast.args.length; i++) {
      const a = fast.args[i];
      if (a === "--tools" && typeof fast.args[i + 1] === "string") {
        rawTools = fast.args[i + 1];
        i++;
      } else if (typeof a === "string" && a.startsWith("--tools=")) {
        rawTools = a.slice("--tools=".length);
      }
    }
  }
  if (!rawTools && fast.env && typeof fast.env === "object" && typeof fast.env.AGY_FAST_TOOLS === "string") {
    rawTools = fast.env.AGY_FAST_TOOLS;
  }
  if (!rawTools || !rawTools.trim()) {
    return { configuredTools: null, mcpServerArgs: [] };
  }
  const parts = rawTools
    .split(",")
    .map((s) => s.trim())
    .filter((s) => EXPECTED_MCP_TOOLS.includes(s));
  if (parts.length === 0) {
    return { configuredTools: null, mcpServerArgs: [] };
  }
  const unique = [...new Set(parts)];
  return { configuredTools: unique, mcpServerArgs: ["--tools", unique.join(",")] };
}

function inferToolProfileFromList(toolList) {
  if (!Array.isArray(toolList) || toolList.length === 0) return "full";
  const key = [...new Set(toolList)].sort().join(",");
  for (const [profileName, preset] of Object.entries(TOOL_PROFILES)) {
    if ([...preset].sort().join(",") === key) return profileName;
  }
  return "custom";
}

function sameToolSet(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  const sa = [...new Set(a)].sort();
  const sb = [...new Set(b)].sort();
  return sa.length === sb.length && sa.every((v, idx) => v === sb[idx]);
}

async function applyToolLoadingToCopiedPluginDir(pluginDir, mode, profile = "full") {
  const dirStat = await lstatSafe(pluginDir);
  if (!dirStat) return { applied: false, reason: "missing" };
  if (dirStat.isSymbolicLink()) return { applied: false, reason: "symlink" };
  if (await pathExists(path.join(pluginDir, ".git"))) {
    return { applied: false, reason: "git-clone" };
  }
  const mcpPath = path.join(pluginDir, "mcp_config.json");
  const cfg = await readJsonSafe(mcpPath);
  if (!cfg?.mcpServers?.fast || typeof cfg.mcpServers.fast !== "object") {
    return { applied: false, reason: "invalid-mcp-config" };
  }
  const effectiveProfile = parseToolProfileValue(profile) || "full";
  const enabledTools = TOOL_PROFILES[effectiveProfile] || EXPECTED_MCP_TOOLS;

  if (Array.isArray(cfg.mcpServers.fast.args)) {
    const cleanedArgs = [];
    for (let i = 0; i < cfg.mcpServers.fast.args.length; i++) {
      const arg = cfg.mcpServers.fast.args[i];
      if (arg === "--tools") {
        if (i + 1 < cfg.mcpServers.fast.args.length) i++;
        continue;
      }
      if (typeof arg === "string" && arg.startsWith("--tools=")) {
        continue;
      }
      cleanedArgs.push(arg);
    }
    if (effectiveProfile !== "full") {
      cleanedArgs.push("--tools", enabledTools.join(","));
    }
    cfg.mcpServers.fast.args = cleanedArgs;
  }

  if (mode === "lazy") {
    delete cfg.mcpServers.fast.tools;
  } else {
    const toolsMap = {};
    for (const tool of enabledTools) {
      toolsMap[tool] = { eager: true };
    }
    cfg.mcpServers.fast.tools = toolsMap;
  }
  const tmpPath = `${mcpPath}.tmp.${process.pid}.${Date.now()}`;
  await fs.writeFile(tmpPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
  try {
    await fs.rename(tmpPath, mcpPath);
  } catch {
    try {
      await fs.copyFile(tmpPath, mcpPath);
    } finally {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
    }
  }
  return { applied: true, reason: null, enabledTools };
}

async function snapshotLocalRuleFiles(pluginDir) {
  const preserved = [];
  const skipped = [];
  const dirStat = await lstatSafe(pluginDir);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return { preserved, skipped };
  }
  const rulesDir = path.join(pluginDir, "rules");
  const rulesStat = await lstatSafe(rulesDir);
  if (!rulesStat || rulesStat.isSymbolicLink() || !rulesStat.isDirectory()) {
    return { preserved, skipped };
  }
  let entries;
  try {
    entries = await fs.readdir(rulesDir, { withFileTypes: true });
  } catch {
    return { preserved, skipped };
  }
  for (const entry of entries) {
    const name = entry.name;
    if (
      !name ||
      name.startsWith(".") ||
      !name.toLowerCase().endsWith(".local.md") ||
      name.length <= ".local.md".length ||
      name.includes("/") ||
      name.includes("\\") ||
      name.includes("\0") ||
      path.basename(name) !== name
    ) {
      continue;
    }
    const fullPath = path.join(rulesDir, name);
    const st = await lstatSafe(fullPath);
    if (!st) continue;
    if (st.isSymbolicLink()) {
      skipped.push({ name, reason: "symlink" });
      continue;
    }
    if (!st.isFile()) continue;
    if (st.size > MAX_LOCAL_RULE_BYTES) {
      skipped.push({ name, reason: `exceeds ${Math.round(MAX_LOCAL_RULE_BYTES / 1024)}KB limit` });
      continue;
    }
    try {
      const content = await fs.readFile(fullPath);
      if (content.length > MAX_LOCAL_RULE_BYTES) {
        skipped.push({ name, reason: `exceeds ${Math.round(MAX_LOCAL_RULE_BYTES / 1024)}KB limit` });
        continue;
      }
      preserved.push({ name, content, mode: (st.mode & 0o777) | 0o600 });
    } catch {
      skipped.push({ name, reason: "unreadable" });
    }
  }
  preserved.sort((a, b) => a.name.localeCompare(b.name));
  skipped.sort((a, b) => a.name.localeCompare(b.name));
  return { preserved, skipped };
}

async function restoreLocalRuleFiles(pluginDir, preserved) {
  const restored = [];
  const keptExisting = [];
  if (!preserved || preserved.length === 0) {
    return { restored, keptExisting };
  }
  const rulesDir = path.join(pluginDir, "rules");
  await fs.mkdir(rulesDir, { recursive: true });
  for (const file of preserved) {
    const dst = path.join(rulesDir, file.name);
    if (await lstatSafe(dst)) {
      keptExisting.push(file.name);
      continue;
    }
    await fs.writeFile(dst, file.content, { mode: file.mode || 0o644 });
    restored.push(file.name);
  }
  return { restored, keptExisting };
}

async function hasLocalRuleFiles(pluginDir) {
  const rulesDir = path.join(pluginDir, "rules");
  try {
    const entries = await fs.readdir(rulesDir);
    return entries.some((n) => n.toLowerCase().endsWith(".local.md"));
  } catch {
    return false;
  }
}

const LOCAL_RULE_OVERHEAD_WARN_BYTES = 4096;
const LOCAL_RULE_OVERHEAD_WARN_TOKENS = 1000;
const MAX_INSPECTED_LOCAL_RULE_FILES = 32;

function parseRuleFrontmatterTrigger(text) {
  const normalized = text.replace(/^\uFEFF/, "");
  const openMatch = /^---[ \t]*\r?\n/.exec(normalized);
  if (!openMatch) return { hasFrontmatter: false, trigger: null };
  const rest = normalized.slice(openMatch[0].length);
  const closeMatch = /^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/m.exec(rest);
  if (!closeMatch) return { hasFrontmatter: false, trigger: null };
  const frontmatter = rest.slice(0, closeMatch.index);
  const triggerMatch =
    /^trigger[ \t]*:[ \t]*("([^"\r\n]+)"|'([^'\r\n]+)'|([^#\r\n]+?))[ \t]*(?:#.*)?\r?$/m.exec(
      frontmatter,
    );
  if (!triggerMatch) return { hasFrontmatter: true, trigger: null };
  const raw = (triggerMatch[2] ?? triggerMatch[3] ?? triggerMatch[4] ?? "").trim();
  return { hasFrontmatter: true, trigger: raw || null };
}

function estimateRuleTokens(text) {
  if (!text) return 0;
  const cjkMatches = text.match(
    /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/g,
  );
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const nonCjkCount = text.length - cjkCount;
  return Math.max(1, Math.round(nonCjkCount / 4 + cjkCount * 1.5));
}

async function inspectLocalRuleFiles(pluginDir) {
  const empty = {
    files: [],
    skipped: [],
    totalBytes: 0,
    totalEstimatedTokens: 0,
    activeBytes: 0,
    activeEstimatedTokens: 0,
    missingFrontmatter: [],
    nonAlwaysOn: [],
    oversized: [],
    nearCap: [],
    truncatedScan: false,
  };
  if (!pluginDir) return empty;
  let dirStat;
  try {
    dirStat = await fs.stat(pluginDir);
  } catch {
    return empty;
  }
  if (!dirStat.isDirectory()) return empty;
  const rulesDir = path.join(pluginDir, "rules");
  const rulesStat = await lstatSafe(rulesDir);
  if (!rulesStat || rulesStat.isSymbolicLink() || !rulesStat.isDirectory()) {
    return empty;
  }
  let entries;
  try {
    entries = await fs.readdir(rulesDir, { withFileTypes: true });
  } catch {
    return empty;
  }
  const candidates = entries
    .map((e) => e.name)
    .filter(
      (name) =>
        name &&
        !name.startsWith(".") &&
        name.toLowerCase().endsWith(".local.md") &&
        name.length > ".local.md".length &&
        !name.includes("/") &&
        !name.includes("\\") &&
        !name.includes("\0") &&
        path.basename(name) === name,
    )
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const truncatedScan = candidates.length > MAX_INSPECTED_LOCAL_RULE_FILES;
  const files = [];
  const skipped = [];
  const missingFrontmatter = [];
  const invalidTrigger = [];
  const nonAlwaysOn = [];
  const oversized = [];
  const nearCap = [];
  let totalBytes = 0;
  let totalEstimatedTokens = 0;
  let activeBytes = 0;
  let activeEstimatedTokens = 0;

  for (const name of candidates.slice(0, MAX_INSPECTED_LOCAL_RULE_FILES)) {
    const fullPath = path.join(rulesDir, name);
    const st = await lstatSafe(fullPath);
    if (!st) continue;
    if (st.isSymbolicLink()) {
      skipped.push({ name, reason: "symlink" });
      continue;
    }
    if (!st.isFile()) continue;
    if (st.size > MAX_LOCAL_RULE_BYTES) {
      skipped.push({
        name,
        bytes: st.size,
        reason: `exceeds ${Math.round(MAX_LOCAL_RULE_BYTES / 1024)}KB limit`,
      });
      continue;
    }
    let content;
    try {
      content = await fs.readFile(fullPath);
    } catch {
      skipped.push({ name, reason: "unreadable" });
      continue;
    }
    if (content.length > MAX_LOCAL_RULE_BYTES) {
      skipped.push({
        name,
        bytes: content.length,
        reason: `exceeds ${Math.round(MAX_LOCAL_RULE_BYTES / 1024)}KB limit`,
      });
      continue;
    }
    const text = content.toString("utf8");
    const bytes = content.length;
    const estimatedTokens = estimateRuleTokens(text);
    const { hasFrontmatter, trigger } = parseRuleFrontmatterTrigger(text);
    const alwaysOn = hasFrontmatter && trigger === "always_on";
    const hasInvalidTrigger = Boolean(
      hasFrontmatter && trigger && !VALID_LOCAL_RULE_TRIGGERS.has(trigger),
    );
    const exceedsCap = bytes > ANTIGRAVITY_RULE_CAP_BYTES;
    const isNearCap = !exceedsCap && bytes >= ANTIGRAVITY_RULE_NEAR_CAP_BYTES;
    const item = {
      name,
      bytes,
      estimatedTokens,
      hasFrontmatter,
      trigger,
      hasAlwaysOnFrontmatter: alwaysOn,
      hasInvalidTrigger,
      exceedsCap,
      nearCap: isNearCap,
      truncatedBytes: exceedsCap ? bytes - ANTIGRAVITY_RULE_CAP_BYTES : 0,
    };
    files.push(item);
    totalBytes += bytes;
    totalEstimatedTokens += estimatedTokens;
    if (alwaysOn) {
      activeBytes += bytes;
      activeEstimatedTokens += estimatedTokens;
    } else if (!hasFrontmatter || !trigger) {
      missingFrontmatter.push(item);
    } else if (hasInvalidTrigger) {
      invalidTrigger.push(item);
    } else {
      nonAlwaysOn.push(item);
    }
    if (exceedsCap) {
      oversized.push(item);
    } else if (isNearCap) {
      nearCap.push(item);
    }
  }

  return {
    files,
    skipped,
    totalBytes,
    totalEstimatedTokens,
    activeBytes,
    activeEstimatedTokens,
    missingFrontmatter,
    invalidTrigger,
    nonAlwaysOn,
    oversized,
    nearCap,
    truncatedScan,
  };
}

async function isDirSafe(p) {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function discoverIsolatedPluginDirs(primaryGlobalDir) {
  const home = getHomeDir();
  const primaryCompare = await canonicalizeEntryComparePath(primaryGlobalDir);
  const defaultGeminiCompare = toComparePath(
    await canonicalizeExistingPath(path.join(home, ".gemini")),
  );
  const seen = new Set([primaryCompare]);
  const results = [];

  const addCandidate = async (geminiRoot, label) => {
    const resolvedRoot = path.resolve(geminiRoot);
    const rootCompare = toComparePath(await canonicalizeExistingPath(resolvedRoot));
    if (rootCompare === defaultGeminiCompare) return;
    const pluginDir = path.join(resolvedRoot, "config", "plugins", PLUGIN_NAME);
    const key = await canonicalizeEntryComparePath(pluginDir);
    if (seen.has(key)) return;
    seen.add(key);
    results.push({ geminiRoot: resolvedRoot, pluginDir, label });
  };

  // 1. T3 Code isolated Antigravity ACP provider profiles:
  //    ~/.t3/userdata/providers/antigravity/<hash>/
  const t3ProvidersRoot = path.join(home, ".t3", "userdata", "providers", "antigravity");
  try {
    const entries = await fs.readdir(t3ProvidersRoot, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const profileRoot = path.join(t3ProvidersRoot, entry.name);
      const hasConfig = await isDirSafe(path.join(profileRoot, "config"));
      const hasAcp = await isDirSafe(path.join(profileRoot, "antigravity-acp"));
      if (hasConfig || hasAcp) {
        await addCandidate(profileRoot, `T3 Code ACP (${entry.name.slice(0, 8)})`);
      }
    }
  } catch {
    // ~/.t3 not present
  }

  // 2. Explicit GEMINI_HOME env var when pointing to an isolated Antigravity / ACP home
  const envGeminiHome = process.env.GEMINI_HOME?.trim();
  if (envGeminiHome) {
    const resolvedEnv = path.resolve(envGeminiHome);
    if (await isDirSafe(resolvedEnv)) {
      const hasConfig = await isDirSafe(path.join(resolvedEnv, "config"));
      const hasAcp = await isDirSafe(path.join(resolvedEnv, "antigravity-acp"));
      if (hasConfig || hasAcp) {
        await addCandidate(resolvedEnv, "GEMINI_HOME");
      }
    }
  }

  return results;
}

async function inspectIsolatedPluginDir(isolated) {
  const stat = await lstatSafe(isolated.pluginDir);
  if (!stat) {
    return { ...isolated, status: "missing", mode: null, linkTarget: null, version: null };
  }
  const configJson = await readJsonSafe(path.join(isolated.geminiRoot, "config", "config.json"));
  const disabledInConfig = configJson?.plugins?.[PLUGIN_NAME]?.enabled === false;
  const manifest = await readJsonSafe(path.join(isolated.pluginDir, "plugin.json"));
  const mcpExists = await pathExists(path.join(isolated.pluginDir, "dist", "mcp-server.mjs"));
  const valid = manifest?.name === PLUGIN_NAME && mcpExists;
  const version = typeof manifest?.version === "string" ? manifest.version : null;

  if (stat.isSymbolicLink()) {
    let linkTarget = null;
    try {
      linkTarget = await fs.readlink(isolated.pluginDir);
    } catch {
      // ignore
    }
    if (!valid) {
      return { ...isolated, status: "broken", mode: "symlink", linkTarget, version: null };
    }
    if (disabledInConfig) {
      return {
        ...isolated,
        status: "disabled",
        mode: "symlink",
        linkTarget,
        version,
      };
    }
    if (process.platform === "win32") {
      // Go's os.ReadDir() in agy.exe skips NTFS junctions/symlinks inside config/plugins/
      // (DirEntry.IsDir() === false), so linked isolated profiles silently fail to load.
      return {
        ...isolated,
        status: "unsupported-link",
        mode: "symlink",
        linkTarget,
        version,
        reason: "windows-junction-skipped-by-agy",
      };
    }
    return {
      ...isolated,
      status: "ok",
      mode: "symlink",
      linkTarget,
      version,
    };
  }

  if (!valid) {
    return { ...isolated, status: "broken", mode: "copied", linkTarget: null, version: null };
  }
  return {
    ...isolated,
    status: disabledInConfig ? "disabled" : "ok",
    mode: "copied",
    linkTarget: null,
    version,
  };
}

async function syncIsolatedPluginDir(resolvedSrc, primaryGlobalDir, isolated, opts) {
  const isoStat = await lstatSafe(isolated.pluginDir);
  const srcCompare = toComparePath(await canonicalizeExistingPath(resolvedSrc));
  const primaryStat = await lstatSafe(primaryGlobalDir);
  const primaryRealPath =
    primaryStat && !primaryStat.isSymbolicLink()
      ? await canonicalizeExistingPath(primaryGlobalDir)
      : primaryGlobalDir;
  const primaryCompare =
    primaryStat && !primaryStat.isSymbolicLink()
      ? toComparePath(primaryRealPath)
      : await canonicalizeEntryComparePath(primaryGlobalDir);
  const isoEntryCompare = await canonicalizeEntryComparePath(isolated.pluginDir);
  if (isoEntryCompare === primaryCompare) {
    return { synced: true, mode: "same" };
  }
  if (isoStat && !isoStat.isSymbolicLink()) {
    const isoCompare = toComparePath(await fs.realpath(isolated.pluginDir));
    if (isoCompare === srcCompare || isoCompare === primaryCompare) {
      return { synced: true, mode: "same" };
    }
    if (
      isStrictAncestorPath(isoCompare, srcCompare) ||
      isStrictAncestorPath(isoCompare, primaryCompare)
    ) {
      throw new Error(
        `Refusing to sync into ${isolated.pluginDir}: target is an ancestor directory of ${resolvedSrc}.`,
      );
    }
  }

  await assertRemovableTarget(isolated.pluginDir, isoStat);
  const { preserved: preservedIsoLocalRules, skipped: skippedIsoLocalRules } =
    await snapshotLocalRuleFiles(isolated.pluginDir);
  const shouldCopyIsolated = process.platform === "win32" && !opts.useLink;
  // On Windows, copy isolated profiles as real directories because Go's os.ReadDir()
  // in agy.exe skips NTFS junctions inside config/plugins/ (DirEntry.IsDir() === false).
  // Seed primary rules/*.local.md missing from the isolated profile without overwriting
  // isolated-specific overrides (important when migrating legacy Windows junctions).
  const { preserved: primaryLocalRules } = shouldCopyIsolated
    ? await snapshotLocalRuleFiles(primaryRealPath)
    : { preserved: [] };
  if (shouldCopyIsolated) {
    await assertSourceFilesPresent(resolvedSrc);
  }
  await fs.mkdir(path.dirname(isolated.pluginDir), { recursive: true });
  let mode = shouldCopyIsolated ? "copied" : "symlink";
  let migratedToPrimary = { restored: [], keptExisting: [] };
  let seededFromPrimary = { restored: [], keptExisting: [] };
  try {
    await removeTargetPath(isolated.pluginDir, isoStat, { quiet: opts.quiet });
  } catch (err) {
    if (!opts.useLink && isoStat?.isDirectory() && !isoStat.isSymbolicLink() && isLockedTargetError(err)) {
      try {
        await syncRuntimeFilesAtomically(resolvedSrc, isolated.pluginDir);
      } catch (syncErr) {
        if (isLockedTargetError(syncErr)) {
          throw formatLockedTargetError(isolated.pluginDir, syncErr);
        }
        throw syncErr;
      }
      if (opts.effectiveToolLoading || opts.effectiveToolProfile) {
        await applyToolLoadingToCopiedPluginDir(
          isolated.pluginDir,
          opts.effectiveToolLoading || "eager",
          opts.effectiveToolProfile || "full",
        );
      }
      await restoreLocalRuleFiles(isolated.pluginDir, preservedIsoLocalRules);
      if (primaryLocalRules.length > 0) {
        seededFromPrimary = await restoreLocalRuleFiles(isolated.pluginDir, primaryLocalRules);
      }
      mode = "copied-in-place";
    } else if (isLockedTargetError(err)) {
      throw formatLockedTargetError(isolated.pluginDir, err);
    } else {
      throw err;
    }
  }

  // Link directly to resolvedSrc in --link dev mode (avoids chained NTFS junctions on Windows),
  // otherwise on POSIX link to primaryRealPath so auto-updates to ~/.gemini/config/plugins/agy-fast
  // propagate immediately to every isolated ACP profile. On Windows, non---link installs copy a
  // real directory so agy.exe discovers the plugin via os.ReadDir().
  const linkSource = opts.useLink ? resolvedSrc : primaryRealPath;
  if (mode !== "copied-in-place") {
    if (shouldCopyIsolated) {
      await copyRuntimeFiles(resolvedSrc, isolated.pluginDir);
      if (opts.effectiveToolLoading || opts.effectiveToolProfile) {
        await applyToolLoadingToCopiedPluginDir(
          isolated.pluginDir,
          opts.effectiveToolLoading || "eager",
          opts.effectiveToolProfile || "full",
        );
      }
      await restoreLocalRuleFiles(isolated.pluginDir, preservedIsoLocalRules);
      if (primaryLocalRules.length > 0) {
        seededFromPrimary = await restoreLocalRuleFiles(isolated.pluginDir, primaryLocalRules);
      }
      mode = "copied";
    } else {
      const linkType = process.platform === "win32" ? "junction" : "dir";
      try {
        await fs.symlink(linkSource, isolated.pluginDir, linkType);
      } catch (err) {
        const code = err?.code;
        if (code === "EPERM" || code === "ENOTSUP" || code === "EXDEV") {
          await copyRuntimeFiles(resolvedSrc, isolated.pluginDir);
          if (opts.effectiveToolLoading || opts.effectiveToolProfile) {
            await applyToolLoadingToCopiedPluginDir(
              isolated.pluginDir,
              opts.effectiveToolLoading || "eager",
              opts.effectiveToolProfile || "full",
            );
          }
          await restoreLocalRuleFiles(isolated.pluginDir, preservedIsoLocalRules);
          if (!opts.useLink) {
            const { preserved: fallbackPrimaryRules } =
              await snapshotLocalRuleFiles(primaryRealPath);
            if (fallbackPrimaryRules.length > 0) {
              seededFromPrimary = await restoreLocalRuleFiles(
                isolated.pluginDir,
                fallbackPrimaryRules,
              );
            }
          }
          mode = "copied";
        } else {
          throw err;
        }
      }
      if (mode === "symlink" && !opts.useLink && preservedIsoLocalRules.length > 0) {
        migratedToPrimary = await restoreLocalRuleFiles(
          primaryRealPath,
          preservedIsoLocalRules,
        );
      }
    }
  }

  if (!opts.quiet) {
    if (mode === "symlink") {
      console.log(`Synced ${isolated.label}: ${isolated.pluginDir} -> ${linkSource}`);
      if (migratedToPrimary.restored.length > 0) {
        console.log(
          `Migrated isolated local rule file(s) to primary plugin dir: ${migratedToPrimary.restored.map((n) => `rules/${n}`).join(", ")}`,
        );
      }
      if (migratedToPrimary.keptExisting.length > 0) {
        console.log(
          `Kept existing primary local rule file(s) on symlink sync: ${migratedToPrimary.keptExisting.map((n) => `rules/${n}`).join(", ")}`,
        );
      }
      if (opts.useLink && preservedIsoLocalRules.length > 0) {
        console.log(
          `Note: --link replaced ${isolated.pluginDir}; local rule file(s) were not copied into dev checkout: ${preservedIsoLocalRules.map((f) => `rules/${f.name}`).join(", ")}`,
        );
      }
    } else if (mode === "copied-in-place") {
      console.log(
        `Note: ${isolated.pluginDir} was locked by a running process; updated files atomically in-place. Reload your host window to load the new MCP server.`,
      );
      if (seededFromPrimary.restored.length > 0) {
        console.log(
          `Seeded local rule file(s) from primary into ${isolated.label}: ${seededFromPrimary.restored.map((n) => `rules/${n}`).join(", ")}`,
        );
      }
    } else {
      console.log(`Synced ${isolated.label} (copied): ${isolated.pluginDir}`);
      if (seededFromPrimary.restored.length > 0) {
        console.log(
          `Seeded local rule file(s) from primary into ${isolated.label}: ${seededFromPrimary.restored.map((n) => `rules/${n}`).join(", ")}`,
        );
      }
    }
    if (skippedIsoLocalRules.length > 0) {
      console.log(
        `Skipped unsafe/oversized local rule file(s) in ${isolated.label}: ${skippedIsoLocalRules.map((s) => `rules/${s.name} (${s.reason})`).join(", ")}`,
      );
    }
    const configJson = await readJsonSafe(path.join(isolated.geminiRoot, "config", "config.json"));
    if (configJson?.plugins?.[PLUGIN_NAME]?.enabled === false) {
      console.log(
        `Note: '${PLUGIN_NAME}' is explicitly disabled in ${path.join(isolated.geminiRoot, "config", "config.json")}.`,
      );
    }
  }
  return { synced: true, mode };
}

const STORAGE_STALE_DAYS = 60;
const STORAGE_WARN_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
const STORAGE_SCAN_BUDGET_MS = 2500;
const STORAGE_STAT_CONCURRENCY = 16;
// Verified on Antigravity Desktop v2.34-v2.36 / CLI v1.5.x (rules.go:736)
const ANTIGRAVITY_RULE_CAP_BYTES = 24_000;
const ANTIGRAVITY_RULE_NEAR_CAP_BYTES = 20_000;
const HOST_HYGIENE_SCAN_BUDGET_MS = 1000;

function formatByteSize(bytes) {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${bytes} B`;
}

function expandHomePath(rawPath) {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return getHomeDir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(getHomeDir(), trimmed.slice(2));
  }
  return trimmed;
}

async function runBoundedPool(items, concurrency, deadlineMs, worker) {
  let cursor = 0;
  let timedOut = false;
  const workerCount = Math.min(concurrency, items.length);
  const runners = Array.from({ length: workerCount }, async () => {
    while (cursor < items.length) {
      if (Date.now() >= deadlineMs) {
        timedOut = true;
        return;
      }
      const idx = cursor++;
      await worker(items[idx]);
    }
  });
  await Promise.all(runners);
  return timedOut;
}

async function inspectLocalAntigravityStorage() {
  const deadlineMs = Date.now() + STORAGE_SCAN_BUDGET_MS;
  let partial = false;
  const home = getHomeDir();
  const appDirsByKey = new Map();
  const addAppDir = async (candidate) => {
    if (!candidate) return;
    if (Date.now() >= deadlineMs) {
      partial = true;
      return;
    }
    const resolved = path.resolve(expandHomePath(candidate));
    const key = toComparePath(await canonicalizeExistingPath(resolved));
    if (!appDirsByKey.has(key)) appDirsByKey.set(key, resolved);
  };

  const geminiRootsByKey = new Map();
  for (const candidate of [
    path.join(home, ".gemini"),
    process.env.GEMINI_HOME?.trim() || "",
  ]) {
    if (!candidate) continue;
    if (Date.now() >= deadlineMs) {
      partial = true;
      break;
    }
    const resolved = path.resolve(expandHomePath(candidate));
    const key = toComparePath(await canonicalizeExistingPath(resolved));
    if (!geminiRootsByKey.has(key)) geminiRootsByKey.set(key, resolved);
  }
  for (const geminiDir of geminiRootsByKey.values()) {
    for (const sub of ["antigravity", "antigravity-cli", "antigravity-ide", "antigravity-acp"]) {
      await addAppDir(path.join(geminiDir, sub));
      if (partial) break;
    }
    if (partial) break;
  }

  // Include T3 Code isolated ACP profiles (~/.t3/userdata/providers/antigravity/*/antigravity-acp)
  if (!partial) {
    const t3ProvidersRoot = path.join(home, ".t3", "userdata", "providers", "antigravity");
    try {
      const t3Entries = await fs.readdir(t3ProvidersRoot, { withFileTypes: true });
      for (const ent of t3Entries) {
        if (Date.now() >= deadlineMs) {
          partial = true;
          break;
        }
        if (!ent.isDirectory()) continue;
        await addAppDir(path.join(t3ProvidersRoot, ent.name, "antigravity-acp"));
        if (partial) break;
      }
    } catch {
      // ~/.t3 not present
    }
  }

  // Include explicit ANTIGRAVITY_APP_DATA_DIR if configured
  const envAppData = process.env.ANTIGRAVITY_APP_DATA_DIR?.trim();
  if (!partial && envAppData) {
    await addAppDir(envAppData);
  }

  const staleCutoffMs = Date.now() - STORAGE_STALE_DAYS * 24 * 60 * 60 * 1000;
  let conversationDbBytes = 0;
  let conversationDbFiles = 0;
  let transcriptBytes = 0;
  let brainSessionDirs = 0;
  let staleSessions60d = 0;

  const seenConvDirs = new Set();
  const seenBrainDirs = new Set();

  for (const appDir of appDirsByKey.values()) {
    if (Date.now() >= deadlineMs) {
      partial = true;
      break;
    }

    const convDir = path.join(appDir, "conversations");
    const convKey = toComparePath(await canonicalizeExistingPath(convDir));
    if (!seenConvDirs.has(convKey)) {
      seenConvDirs.add(convKey);
      try {
        const entries = await fs.readdir(convDir, { withFileTypes: true });
        const fileEntries = entries.filter((ent) => ent.isFile());
        const hitCap = await runBoundedPool(
          fileEntries,
          STORAGE_STAT_CONCURRENCY,
          deadlineMs,
          async (ent) => {
            try {
              const st = await fs.stat(path.join(convDir, ent.name));
              conversationDbBytes += st.size;
              if (/\.(?:db|pb)$/i.test(ent.name)) {
                conversationDbFiles += 1;
              }
            } catch {
              // Ignore transient/vanished files
            }
          },
        );
        if (hitCap) partial = true;
      } catch {
        // Directory not present
      }
    }

    if (Date.now() >= deadlineMs) {
      partial = true;
      break;
    }

    const brainDir = path.join(appDir, "brain");
    const brainKey = toComparePath(await canonicalizeExistingPath(brainDir));
    if (!seenBrainDirs.has(brainKey)) {
      seenBrainDirs.add(brainKey);
      try {
        const entries = await fs.readdir(brainDir, { withFileTypes: true });
        const dirEntries = entries.filter((ent) => ent.isDirectory());
        const hitCap = await runBoundedPool(
          dirEntries,
          STORAGE_STAT_CONCURRENCY,
          deadlineMs,
          async (ent) => {
            const sessDir = path.join(brainDir, ent.name);
            let latestMtime = 0;
            try {
              const dirSt = await fs.stat(sessDir);
              latestMtime = dirSt.mtimeMs;
              brainSessionDirs += 1;
            } catch {
              return;
            }
            for (const logName of ["transcript.jsonl", "transcript_full.jsonl"]) {
              try {
                const st = await fs.stat(
                  path.join(sessDir, ".system_generated", "logs", logName),
                );
                transcriptBytes += st.size;
                if (st.mtimeMs > latestMtime) latestMtime = st.mtimeMs;
              } catch {
                // Optional log file
              }
            }
            if (latestMtime > 0 && latestMtime < staleCutoffMs) {
              staleSessions60d += 1;
            }
          },
        );
        if (hitCap) partial = true;
      } catch {
        // Directory not present
      }
    }
  }

  return {
    totalTrackedBytes: conversationDbBytes + transcriptBytes,
    conversationDbBytes,
    conversationDbFiles,
    transcriptBytes,
    brainSessionDirs,
    staleSessions60d,
    partial,
  };
}

async function inspectHostContextHygiene(workspaceDir = process.cwd()) {
  const deadlineMs = Date.now() + HOST_HYGIENE_SCAN_BUDGET_MS;
  const home = getHomeDir();
  const defaultGeminiRoot = path.join(home, ".gemini");
  const customGeminiHomeRaw = process.env.GEMINI_HOME?.trim() || "";
  const geminiRoot = customGeminiHomeRaw
    ? path.resolve(expandHomePath(customGeminiHomeRaw))
    : defaultGeminiRoot;
  const isCustomGeminiHome =
    Boolean(customGeminiHomeRaw) &&
    toComparePath(await canonicalizeExistingPath(geminiRoot)) !==
      toComparePath(await canonicalizeExistingPath(defaultGeminiRoot));
  const globalRulePrefix = isCustomGeminiHome ? "$GEMINI_HOME" : "~/.gemini";

  // 1. Check workspace & global rule files against Antigravity 24,000 B cap
  //    (verified on Desktop v2.34-v2.36 / CLI v1.5.x, rules.go:736)
  const ruleCandidates = [];
  const resolvedWs = workspaceDir ? path.resolve(workspaceDir) : "";
  const isWsHome =
    !resolvedWs ||
    toComparePath(await canonicalizeExistingPath(resolvedWs)) ===
      toComparePath(await canonicalizeExistingPath(home));
  if (resolvedWs && !isWsHome) {
    for (const rel of ["AGENTS.md", "GEMINI.md", "CLAUDE.md"]) {
      ruleCandidates.push({ label: rel, filePath: path.join(resolvedWs, rel) });
    }
    for (const relDir of [
      path.join(".agent", "rules"),
      path.join(".agents", "rules"),
      path.join(".gemini", "rules"),
    ]) {
      if (Date.now() >= deadlineMs) break;
      try {
        const entries = await fs.readdir(path.join(resolvedWs, relDir), {
          withFileTypes: true,
        });
        for (const ent of entries
          .filter((e) => e.isFile() && /\.md$/i.test(e.name))
          .slice(0, 16)) {
          ruleCandidates.push({
            label: `${relDir.replace(/\\/g, "/")}/${ent.name}`,
            filePath: path.join(resolvedWs, relDir, ent.name),
          });
        }
      } catch {
        // Optional rules dir
      }
    }
  }
  for (const globalName of ["AGENTS.md", "GEMINI.md"]) {
    ruleCandidates.push({
      label: `${globalRulePrefix}/${globalName}`,
      filePath: path.join(geminiRoot, globalName),
    });
  }

  const oversizedRules = [];
  const nearCapRules = [];
  const seenRulePaths = new Set();
  for (const cand of ruleCandidates) {
    if (Date.now() >= deadlineMs) break;
    const key = toComparePath(await canonicalizeExistingPath(cand.filePath));
    if (seenRulePaths.has(key)) continue;
    seenRulePaths.add(key);
    try {
      const st = await fs.stat(cand.filePath);
      if (!st.isFile()) continue;
      if (st.size > ANTIGRAVITY_RULE_CAP_BYTES) {
        oversizedRules.push({
          label: cand.label,
          bytes: st.size,
          truncatedBytes: st.size - ANTIGRAVITY_RULE_CAP_BYTES,
        });
      } else if (st.size >= ANTIGRAVITY_RULE_NEAR_CAP_BYTES) {
        nearCapRules.push({ label: cand.label, bytes: st.size });
      }
    } catch {
      // File absent
    }
  }
  oversizedRules.sort((a, b) => b.bytes - a.bytes);
  nearCapRules.sort((a, b) => b.bytes - a.bytes);

  // 2. Inspect MCP schema directories on Desktop & CLI and flag disabled-plugin residues
  const hostCfg =
    (await readJsonSafe(path.join(geminiRoot, "config", "config.json"))) || {};
  const disabledPlugins = new Set();
  if (hostCfg.plugins && typeof hostCfg.plugins === "object") {
    for (const [pluginId, meta] of Object.entries(hostCfg.plugins)) {
      if (meta && typeof meta === "object" && meta.enabled === false) {
        disabledPlugins.add(pluginId.toLowerCase());
      }
    }
  }

  const mcpSurfaces = [];
  const staleDisabledMcp = [];
  for (const surface of [
    { label: "Desktop", dir: path.join(geminiRoot, "antigravity", "mcp") },
    { label: "CLI", dir: path.join(geminiRoot, "antigravity-cli", "mcp") },
  ]) {
    if (Date.now() >= deadlineMs) break;
    try {
      const serverEntries = await fs.readdir(surface.dir, { withFileTypes: true });
      let serverCount = 0;
      let totalBytes = 0;
      for (const srv of serverEntries) {
        if (!srv.isDirectory()) continue;
        serverCount += 1;
        let srvBytes = 0;
        let srvFiles = 0;
        try {
          const files = await fs.readdir(path.join(surface.dir, srv.name), {
            withFileTypes: true,
          });
          for (const f of files) {
            if (!f.isFile()) continue;
            const st = await fs.stat(path.join(surface.dir, srv.name, f.name)).catch(() => null);
            if (st) {
              srvBytes += st.size;
              srvFiles += 1;
            }
          }
        } catch {
          // Ignore unreadable server dir
        }
        totalBytes += srvBytes;
        const lowerSrv = srv.name.toLowerCase();
        for (const disabledId of disabledPlugins) {
          if (
            srvBytes > 0 &&
            (lowerSrv === disabledId || lowerSrv.startsWith(`${disabledId}_`))
          ) {
            staleDisabledMcp.push({
              surface: surface.label,
              serverDir: srv.name,
              pluginId: disabledId,
              bytes: srvBytes,
              files: srvFiles,
            });
            break;
          }
        }
      }
      if (serverCount > 0 || totalBytes > 0) {
        mcpSurfaces.push({ label: surface.label, serverCount, totalBytes });
      }
    } catch {
      // Surface mcp dir absent
    }
  }

  return {
    ruleCapBytes: ANTIGRAVITY_RULE_CAP_BYTES,
    oversizedRules,
    nearCapRules,
    mcpSurfaces,
    staleDisabledMcp,
  };
}

async function isExecutableFile(filePath) {
  try {
    const st = await fs.stat(filePath);
    if (!st.isFile()) return false;
    if (process.platform !== "win32") {
      await fs.access(filePath, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

async function findBundledRipgrep() {
  if (process.env.AGY_FAST_DISABLE_BUNDLED_RG === "1") {
    return null;
  }
  const home = getHomeDir();
  const rgName = process.platform === "win32" ? "rg.exe" : "rg";
  const resourceDirs =
    process.platform === "darwin" ? ["Resources", "resources"] : ["resources"];
  const relSuffixes = [
    path.join("app", "node_modules", "@vscode", "ripgrep", "bin", rgName),
    path.join("app", "node_modules.asar.unpacked", "@vscode", "ripgrep", "bin", rgName),
  ];
  const roots = [];
  if (process.env.AGY_FAST_IDE_ROOT?.trim()) roots.push(process.env.AGY_FAST_IDE_ROOT.trim());
  if (process.platform === "darwin") {
    for (const base of ["/Applications", path.join(home, "Applications")]) {
      for (const app of ["Antigravity IDE.app", "Antigravity.app", "Visual Studio Code.app", "Cursor.app"]) {
        roots.push(path.join(base, app, "Contents"));
      }
    }
  } else if (process.platform === "win32") {
    for (const base of [
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Programs") : "",
      process.env.ProgramFiles || "",
      process.env["ProgramFiles(x86)"] || "",
    ]) {
      if (!base) continue;
      for (const app of ["Antigravity IDE", "Antigravity", "Microsoft VS Code", "cursor"]) {
        roots.push(path.join(base, app));
      }
    }
  } else {
    roots.push(
      "/opt/antigravity-ide",
      "/usr/share/antigravity-ide",
      "/opt/Antigravity",
      "/usr/share/code",
      "/opt/visual-studio-code",
      "/usr/share/cursor",
    );
  }
  for (const r of roots) {
    for (const resDir of resourceDirs) {
      for (const rel of relSuffixes) {
        const cand = path.join(r, resDir, rel);
        if (await isExecutableFile(cand)) return cand;
      }
    }
  }
  return null;
}

async function inspectSpillCache() {
  const paths = resolveSpillCachePaths();
  const rawEnv = process.env.AGY_FAST_SPILL?.trim() || "";
  const customCache = process.env.AGY_FAST_CACHE_DIR?.trim() || "";
  const geminiHome = process.env.GEMINI_HOME?.trim() || "";
  const result = {
    enabled: true,
    source: "default",
    envValue: null,
    ...(rawEnv ? { envOverride: "AGY_FAST_SPILL" } : {}),
    cacheDir: paths?.cacheDir ?? null,
    spillDir: paths?.spillDir ?? null,
    fileCount: 0,
    totalBytes: 0,
    expiredCount: 0,
    orphanedStagingCount: 0,
    truncatedScan: false,
    unsafePath: false,
  };

  const primaryCheck = paths
    ? await verifySafeCacheDir(paths.cacheDir, paths.strictDirs.slice(0, -1))
    : { safeDir: null, unsafe: false };
  if (primaryCheck.unsafe) {
    result.unsafePath = true;
  }

  const updaterCacheDir = getUpdaterCacheDir();
  const sameAsPrimary =
    Boolean(paths?.cacheDir) &&
    toComparePath(updaterCacheDir) === toComparePath(paths.cacheDir);
  let updaterCheck = primaryCheck;
  if (!sameAsPrimary) {
    const updaterOwnedDirs = customCache
      ? [updaterCacheDir]
      : [path.dirname(updaterCacheDir), updaterCacheDir];
    updaterCheck = await verifySafeCacheDir(updaterCacheDir, updaterOwnedDirs);
    if (updaterCheck.unsafe) {
      result.unsafePath = true;
    }
  }

  if (rawEnv) {
    result.enabled = !SPILL_DISABLED_VALUES.has(rawEnv.toLowerCase());
    result.source = "env";
    result.envValue = rawEnv;
  } else {
    const primaryCfg = primaryCheck.safeDir
      ? await readSafeCacheConfigJson(primaryCheck.safeDir)
      : null;
    const primaryVal = primaryCfg ? parseSpillConfigValue(primaryCfg.spill) : null;
    if (primaryVal !== null) {
      result.enabled = primaryVal;
      result.source = "config";
    } else if (!customCache && geminiHome && updaterCheck.safeDir) {
      const sameRealDir =
        Boolean(primaryCheck.safeDir) &&
        toComparePath(updaterCheck.safeDir) === toComparePath(primaryCheck.safeDir);
      if (!sameRealDir) {
        const fallbackCfg = await readSafeCacheConfigJson(updaterCheck.safeDir);
        const fallbackVal = fallbackCfg ? parseSpillConfigValue(fallbackCfg.spill) : null;
        if (fallbackVal !== null) {
          result.enabled = fallbackVal;
          result.source = "config";
        }
      }
    }
  }

  const stagingScanDirs = [];
  const seenStagingKeys = new Set();
  for (const dir of [updaterCheck.safeDir, primaryCheck.safeDir]) {
    if (!dir) continue;
    const key = toComparePath(dir);
    if (seenStagingKeys.has(key)) continue;
    seenStagingKeys.add(key);
    stagingScanDirs.push(dir);
  }
  for (const dir of stagingScanDirs) {
    try {
      const cacheEntries = await fs.readdir(dir);
      const boundedCacheEntries = cacheEntries.slice(0, SPILL_SCAN_MAX_ENTRIES);
      for (const name of boundedCacheEntries) {
        if (!STAGING_DIR_RE.test(name)) continue;
        const st = await tryLstat(path.join(dir, name));
        if (isSafeOwnedEntry(st, "dir")) {
          result.orphanedStagingCount++;
        }
      }
    } catch {
      // Strictly read-only fail-open
    }
  }

  if (!primaryCheck.safeDir) {
    return result;
  }

  const spillDirPath = path.join(primaryCheck.safeDir, "spills");
  const spillDirStat = await tryLstat(spillDirPath);
  if (!spillDirStat) {
    return result;
  }
  if (!isSafeOwnedEntry(spillDirStat, "dir")) {
    result.unsafePath = true;
    return result;
  }

  try {
    const realSpill = await fs.realpath(spillDirPath);
    if (
      toComparePath(path.dirname(realSpill)) !== toComparePath(primaryCheck.safeDir) ||
      path.basename(realSpill) !== "spills"
    ) {
      result.unsafePath = true;
      return result;
    }
    const entries = await fs.readdir(realSpill);
    if (entries.length > SPILL_SCAN_MAX_ENTRIES) {
      result.truncatedScan = true;
    }
    const boundedEntries = entries.slice(0, SPILL_SCAN_MAX_ENTRIES);
    const cutoffMs = Date.now() - SPILL_TTL_MS;
    for (const name of boundedEntries) {
      if (!SPILL_FILENAME_RE.test(name)) continue;
      const st = await tryLstat(path.join(realSpill, name));
      if (!st || st.isSymbolicLink() || !st.isFile()) continue;
      result.fileCount++;
      result.totalBytes += st.size;
      if (st.mtimeMs < cutoffMs) {
        result.expiredCount++;
      }
    }
  } catch {
    // Strictly read-only fail-open
  }

  return result;
}

async function runDoctor(targetDir, quiet = false, doctorOpts = {}) {
  const emitJson = Boolean(doctorOpts.json);
  const printText = !quiet && !emitJson;
  const nodeVer = checkNodeVersion();
  const explicitRgRaw = process.env.AGY_FAST_RG_PATH?.trim() || "";
  const explicitRg =
    explicitRgRaw && (await isExecutableFile(explicitRgRaw))
      ? path.resolve(explicitRgRaw)
      : null;
  const rawEnvPath = (() => {
    if (process.platform !== "win32") return process.env.PATH ?? "";
    const keys = Object.keys(process.env);
    for (let i = keys.length - 1; i >= 0; i--) {
      const k = keys[i];
      if (k.toUpperCase() === "PATH" && process.env[k] !== undefined) {
        return process.env[k];
      }
    }
    return "";
  })();
  const hasEmptyPathIsolation = rawEnvPath.trim() === "";
  const hasPathRg = !explicitRgRaw && !hasEmptyPathIsolation && hasCommand("rg", ["--version"]);
  const bundledRg =
    !explicitRgRaw && !hasEmptyPathIsolation && !hasPathRg
      ? await findBundledRipgrep()
      : null;
  const hasRg = Boolean(explicitRg) || hasPathRg || Boolean(bundledRg);
  const hasAgy = hasCommand("agy", ["--version"]);
  const dstLstat = await lstatSafe(targetDir);

  const report = {
    ok: false,
    nodeVersion: nodeVer,
    ripgrep: hasRg,
    agyCli: hasAgy,
    targetDir,
    installed: Boolean(dstLstat),
    brokenSymlink: false,
    notDirectory: false,
    error: null,
    mcpError: null,
    hookError: null,
    version: null,
    mcpTools: [],
    hookLatencyMs: null,
    hookBytes: null,
    toolLoading: null,
    toolProfile: null,
    hostCompat: null,
    updater: null,
    agyValidated: null,
    isolatedProfiles: [],
    binShims: [],
    spillCache: null,
    localStorage: null,
    hostHygiene: null,
    localRules: null,
  };

  if (!dstLstat) {
    if (emitJson) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else if (printText) {
      console.log(`agy-fast is not installed at: ${targetDir}`);
    }
    return { ok: false, report };
  }

  let dstStat = null;
  let dstStatErr = null;
  try {
    dstStat = await fs.stat(targetDir);
  } catch (err) {
    dstStatErr = err;
  }

  if (!dstStat) {
    const isSymlink = dstLstat.isSymbolicLink();
    let linkTarget = "";
    if (isSymlink) {
      try {
        linkTarget = await fs.readlink(targetDir);
      } catch {
        // Ignore readlink failure
      }
      report.brokenSymlink = true;
      report.error = linkTarget
        ? `Broken symlink at ${targetDir} -> ${linkTarget} (${dstStatErr?.code || "target missing"})`
        : `Broken symlink at ${targetDir} (${dstStatErr instanceof Error ? dstStatErr.message : String(dstStatErr || "target missing")})`;
    } else {
      report.error = `Cannot access ${targetDir}: ${dstStatErr instanceof Error ? dstStatErr.message : String(dstStatErr)}`;
    }
    if (emitJson) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else if (printText) {
      console.log(`agy-fast installation is broken at: ${targetDir}`);
      console.log(`  - Error       : ${report.error}`);
    }
    return { ok: false, report };
  }

  if (!dstStat.isDirectory()) {
    report.notDirectory = true;
    report.error = `Plugin path is not a directory: ${targetDir}`;
    if (emitJson) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else if (printText) {
      console.log(`agy-fast installation is invalid at: ${targetDir}`);
      console.log(`  - Error       : ${report.error}`);
    }
    return { ok: false, report };
  }

  const mcpPath = path.join(targetDir, "dist", "mcp-server.mjs");
  const hookPath = path.join(targetDir, "dist", "session-start.mjs");
  const installedMcpCfg = await readJsonSafe(path.join(targetDir, "mcp_config.json"));
  const { configuredTools, mcpServerArgs } = extractConfiguredMcpTools(installedMcpCfg);
  const mcpConfigTools = configuredTools || EXPECTED_MCP_TOOLS;
  const installedProfile = configuredTools ? inferToolProfileFromList(configuredTools) : "full";
  let mcpCheck = { protocolVersion: null, tools: [], applyEditsSchemaType: "unknown" };
  try {
    const mcpStat = await fs.stat(mcpPath);
    if (!mcpStat.isFile()) {
      report.mcpError = `MCP server entrypoint is not a file: ${mcpPath}`;
    } else {
      mcpCheck = await verifyMcpServerLive(mcpPath, mcpServerArgs);
    }
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      report.mcpError = `Missing MCP server entrypoint: ${mcpPath}`;
    } else {
      report.mcpError = err instanceof Error ? err.message : String(err);
    }
  }

  let hookCheck = { durationMs: null, bytes: 0 };
  try {
    const hookStat = await fs.stat(hookPath);
    if (!hookStat.isFile()) {
      report.hookError = `SessionStart hook entrypoint is not a file: ${hookPath}`;
    } else {
      hookCheck = await verifySessionStartLive(hookPath, targetDir);
    }
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      report.hookError = `Missing SessionStart hook entrypoint: ${hookPath}`;
    } else {
      report.hookError = err instanceof Error ? err.message : String(err);
    }
  }

  report.mcpTools = mcpCheck.tools;
  report.hookLatencyMs = hookCheck.durationMs;
  report.hookBytes = report.hookError ? null : hookCheck.bytes;

  if (hasAgy) {
    try {
      const valRes = spawnCliSync("agy", ["plugin", "validate", "--strict", targetDir], {
        encoding: "utf8",
        timeout: 10_000,
      });
      report.agyValidated = !valRes.error && valRes.status === 0;
      report.agyValidateOutput = [valRes.error?.message, valRes.stdout, valRes.stderr]
        .filter((s) => typeof s === "string" && s.trim())
        .join("\n")
        .trim();
    } catch (err) {
      report.agyValidated = false;
      report.agyValidateOutput = err instanceof Error ? err.message : String(err);
    }
  }

  const manifest = await readJsonSafe(path.join(targetDir, "plugin.json"));
  const installedVersion =
    manifest && typeof manifest.version === "string" ? manifest.version : "unknown";
  const cacheDir = getUpdaterCacheDir();
  const statePath = await getUpdaterStatePath(targetDir);
  const updaterCfg = (await readJsonSafe(path.join(cacheDir, "config.json"))) || {};
  const updaterState = (await readJsonSafe(statePath)) || {};
  const { saved, effective, envOverrides, invalidEnvOverrides } = resolveEffectiveConfig(
    updaterCfg,
    process.env,
  );
  const effectiveAutoMode = effective.autoUpdate;
  const effectiveInterval = effective.checkIntervalHours;
  const effectiveChannel = effective.channel;
  const effectiveRepoUrl = effective.repoUrl;
  const effectiveEditsFormat = effective.editsFormat;
  const effectiveToolLoading = effective.toolLoading;
  const effectiveToolProfile = effective.toolProfile;
  const effectiveProfileTools = TOOL_PROFILES[effectiveToolProfile] || EXPECTED_MCP_TOOLS;
  const installedToolsMap =
    installedMcpCfg?.mcpServers?.fast?.tools &&
    typeof installedMcpCfg.mcpServers.fast.tools === "object"
      ? installedMcpCfg.mcpServers.fast.tools
      : {};
  const eagerToolCount = mcpConfigTools.filter(
    (t) => installedToolsMap?.[t]?.eager === true,
  ).length;
  const extraEagerCount = EXPECTED_MCP_TOOLS.filter(
    (t) => !mcpConfigTools.includes(t) && installedToolsMap?.[t]?.eager === true,
  ).length;
  const totalEagerCount = eagerToolCount + extraEagerCount;
  const toolLoadingMismatch =
    (effectiveToolLoading === "lazy" && totalEagerCount > 0) ||
    (effectiveToolLoading === "eager" && eagerToolCount < mcpConfigTools.length);
  const profileMismatch =
    !sameToolSet(effectiveProfileTools, mcpConfigTools) ||
    (!report.mcpError && !sameToolSet(effectiveProfileTools, mcpCheck.tools));
  const rawHostOverride = process.env.AGY_FAST_HOST?.trim() || "";
  const validHostOverride =
    /^(?:cli|desktop|app|antigravity|ide|unknown)(?:[@\-/\s]v?\d+\.\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?)?$/i.test(
      rawHostOverride,
    )
      ? rawHostOverride
      : "";
  const hostEnvLabel =
    validHostOverride || process.env.ANTIGRAVITY_LS_VERSION?.trim() || "auto";

  const isolatedProfiles = doctorOpts.checkIsolated
    ? await Promise.all(
        (await discoverIsolatedPluginDirs(targetDir)).map((iso) =>
          inspectIsolatedPluginDir(iso),
        ),
      )
    : [];

  const availCmp = updaterState.availableVersion
    ? compareSemverSimple(updaterState.availableVersion, installedVersion)
    : null;
  const hasFreshSemverUpdate =
    Boolean(updaterState.availableVersion) && (availCmp === null || availCmp > 0);
  const skipCmp = updaterState.skippedVersion
    ? compareSemverSimple(updaterState.skippedVersion, installedVersion)
    : null;
  const hasActiveSkip =
    Boolean(updaterState.skippedVersion) && (skipCmp === null || skipCmp > 0);
  const hasMainUpdate =
    !updaterState.availableVersion &&
    Boolean(updaterState.availableCommit) &&
    updaterState.availableCommit !== updaterState.lastAppliedCommit;
  const hasUnskippedSemverUpdate =
    hasFreshSemverUpdate &&
    (!hasActiveSkip || updaterState.availableVersion !== updaterState.skippedVersion);
  const updaterEnvOverrides = Object.fromEntries(
    Object.entries(envOverrides).filter(([k]) =>
      ["autoUpdate", "checkIntervalHours", "channel", "repoUrl"].includes(k),
    ),
  );

  report.version = installedVersion;
  report.toolLoading = {
    effective: effectiveToolLoading,
    saved: saved.toolLoading,
    eagerCount: eagerToolCount,
    expectedCount: mcpConfigTools.length,
    mismatch: toolLoadingMismatch,
    profile: effectiveToolProfile,
    installedProfile,
    profileMismatch,
    ...(envOverrides.toolLoading ? { envOverride: envOverrides.toolLoading } : {}),
    ...(envOverrides.toolProfile ? { profileEnvOverride: envOverrides.toolProfile } : {}),
  };
  report.toolProfile = {
    effective: effectiveToolProfile,
    saved: saved.toolProfile,
    installed: installedProfile,
    expectedTools: [...effectiveProfileTools],
    configuredTools: [...mcpConfigTools],
    mismatch: profileMismatch,
    ...(envOverrides.toolProfile ? { envOverride: envOverrides.toolProfile } : {}),
  };
  report.hostCompat = {
    editsFormat: effectiveEditsFormat,
    activeEditsSchemaType: mcpCheck.applyEditsSchemaType,
    host: hostEnvLabel,
    ...(envOverrides.editsFormat ? { envOverride: envOverrides.editsFormat } : {}),
  };
  report.updater = {
    mode: effectiveAutoMode,
    intervalHours: effectiveInterval,
    channel: effectiveChannel,
    repoUrl: effectiveRepoUrl,
    isCustomRepo: effectiveRepoUrl !== DEFAULT_REPO_URL,
    envOverrides: updaterEnvOverrides,
    ...(invalidEnvOverrides.repoUrl ? { invalidRepoEnv: invalidEnvOverrides.repoUrl.value } : {}),
    lastCheckAt: updaterState.lastCheckAt || null,
    availableVersion: hasUnskippedSemverUpdate ? updaterState.availableVersion : null,
    availableRef: hasMainUpdate ? updaterState.availableRef || "main" : null,
    availableCommit: hasMainUpdate ? updaterState.availableCommit : null,
    availableReleaseUrl:
      (hasUnskippedSemverUpdate || hasMainUpdate) && updaterState.availableReleaseUrl
        ? updaterState.availableReleaseUrl
        : null,
    skippedVersion: hasActiveSkip ? updaterState.skippedVersion : null,
    lastError: updaterState.lastError || null,
  };
  report.isolatedProfiles = isolatedProfiles;
  report.spillCache = await inspectSpillCache();
  report.localStorage = doctorOpts.checkStorage
    ? await inspectLocalAntigravityStorage()
    : null;
  report.hostHygiene = doctorOpts.checkHygiene
    ? await inspectHostContextHygiene(doctorOpts.workspaceDir || process.cwd())
    : null;
  report.localRules = doctorOpts.checkHygiene
    ? await inspectLocalRuleFiles(targetDir)
    : null;

  const binShims = doctorOpts.skipBinShims
    ? []
    : await collectBinShimStatuses(targetDir, doctorOpts.binShimDir || "");
  report.binShims = binShims;

  const isSymlinkInstall = dstLstat.isSymbolicLink();
  const isGitCloneInstall =
    !isSymlinkInstall && (await pathExists(path.join(targetDir, ".git")));
  const installKind = isSymlinkInstall ? "symlink" : isGitCloneInstall ? "git-clone" : "copied";
  const isNonGlobalTarget =
    (await canonicalizeEntryComparePath(targetDir)) !==
    (await canonicalizeEntryComparePath(getGlobalPluginDir()));

  const missingTools = mcpConfigTools.filter((t) => !mcpCheck.tools.includes(t));
  const unexpectedTools = mcpCheck.tools.filter((t) => !mcpConfigTools.includes(t));
  const hasAllExpectedTools = missingTools.length === 0 && unexpectedTools.length === 0;
  const hasLocalRules =
    report.agyValidated === false ? await hasLocalRuleFiles(targetDir) : false;
  const hasBrokenIsolated = isolatedProfiles.some(
    (iso) =>
      iso.status === "broken" ||
      (iso.status === "unsupported-link" && !doctorOpts.allowLinkedIsolated),
  );
  const hasBrokenBinShims =
    Boolean(doctorOpts.checkBinShims) &&
    binShims.some((b) => b.status === "broken");
  const probeErrors = [report.mcpError, report.hookError].filter(Boolean);
  if (probeErrors.length > 0) {
    report.error = probeErrors.join("; ");
  }
  const ok =
    !report.mcpError &&
    !report.hookError &&
    hasAllExpectedTools &&
    hookCheck.bytes > 0 &&
    !hasBrokenIsolated &&
    !hasBrokenBinShims &&
    (report.agyValidated === null || report.agyValidated === true);
  report.ok = ok;

  if (emitJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (printText) {
    console.log("agy-fast health check:");
    console.log(`  - Plugin path : ${targetDir}`);
    console.log(`  - Version     : v${installedVersion}`);
    console.log(`  - Node.js     : v${nodeVer} (OK)`);
    console.log(
      `  - ripgrep (rg): ${
        explicitRg
          ? `available via AGY_FAST_RG_PATH (${explicitRg})`
          : hasPathRg
            ? "available (fast search active)"
            : bundledRg
              ? `available via IDE bundle (${bundledRg})`
              : "not found (automatic Node.js fallback active)"
      }`,
    );
    const mcpMismatchDetails = [];
    if (missingTools.length > 0) mcpMismatchDetails.push(`missing: ${missingTools.join(", ")}`);
    if (unexpectedTools.length > 0) {
      mcpMismatchDetails.push(`unexpected: ${unexpectedTools.join(", ")}`);
    }
    mcpMismatchDetails.push(`found: ${mcpCheck.tools.join(", ") || "none"}`);
    console.log(
      `  - MCP server  : ${
        report.mcpError
          ? `FAILED (${report.mcpError})`
          : hasAllExpectedTools
            ? `OK (${mcpCheck.tools.length} tools: ${mcpCheck.tools.join(", ")})`
            : `FAILED (${mcpMismatchDetails.join("; ")})`
      }`,
    );
    const profileSuffix = profileMismatch
      ? `; profile=${effectiveToolProfile}, mcp_config.json=${installedProfile}`
      : effectiveToolProfile !== "full" || envOverrides.toolProfile
        ? `; profile=${effectiveToolProfile}`
        : "";
    const toolLoadingEnvVars = [
      envOverrides.toolLoading,
      envOverrides.toolProfile,
    ].filter(Boolean);
    const toolLoadingEnvTag =
      toolLoadingEnvVars.length > 0 ? ` [env: ${toolLoadingEnvVars.join(", ")}]` : "";
    console.log(
      `  - Tool loading: ${effectiveToolLoading} (${eagerToolCount}/${mcpConfigTools.length} tools eager in mcp_config.json${profileSuffix})${toolLoadingEnvTag}`,
    );
    const installerScriptPath = path.join(targetDir, "scripts", "install.mjs");
    const targetFlag = isNonGlobalTarget ? ` --target "${targetDir}"` : "";
    if (toolLoadingMismatch) {
      if (envOverrides.toolLoading) {
        if (installKind === "symlink" || installKind === "git-clone") {
          console.log(
            `      Hint: AGY_FAST_TOOL_LOADING=${effectiveToolLoading} differs from mcp_config.json (${installKind} install is not rewritten automatically; unset env or edit mcp_config.json manually).`,
          );
        } else {
          console.log(
            `      Hint: AGY_FAST_TOOL_LOADING=${effectiveToolLoading} overrides mcp_config.json; unset it or run 'node "${installerScriptPath}" config --tool-loading ${effectiveToolLoading}${targetFlag}' to persist & sync.`,
          );
        }
      } else if (installKind === "symlink" || installKind === "git-clone") {
        console.log(
          `      Hint: toolLoading='${effectiveToolLoading}' differs from mcp_config.json (skipped automatic rewrite for ${installKind} install; edit mcp_config.json manually or reinstall as a copied install).`,
        );
      } else {
        console.log(
          `      Hint: run 'node "${installerScriptPath}" config --tool-loading ${effectiveToolLoading}${targetFlag}' to sync mcp_config.json.`,
        );
      }
    }
    if (profileMismatch) {
      const installedDesc = `${installedProfile}: ${mcpConfigTools.length} tool${mcpConfigTools.length === 1 ? "" : "s"}`;
      if (envOverrides.toolProfile) {
        if (installKind === "symlink" || installKind === "git-clone") {
          console.log(
            `      Hint: AGY_FAST_PROFILE=${effectiveToolProfile} differs from mcp_config.json (${installedDesc}; ${installKind} install is not rewritten automatically; unset env or edit mcp_config.json manually).`,
          );
        } else {
          console.log(
            `      Hint: AGY_FAST_PROFILE=${effectiveToolProfile} overrides mcp_config.json (${installedDesc}); unset it or run 'node "${installerScriptPath}" config --profile ${effectiveToolProfile}${targetFlag}' to persist & sync.`,
          );
        }
      } else if (installKind === "symlink" || installKind === "git-clone") {
        console.log(
          `      Hint: toolProfile='${effectiveToolProfile}' differs from mcp_config.json (${installedDesc}; skipped automatic rewrite for ${installKind} install; edit mcp_config.json manually or reinstall as a copied install).`,
        );
      } else {
        console.log(
          `      Hint: run 'node "${installerScriptPath}" config --profile ${effectiveToolProfile}${targetFlag}' to sync mcp_config.json (currently ${installedDesc}).`,
        );
      }
    }
    console.log(
      `  - Host compat : editsFormat=${effectiveEditsFormat} (active edits schema: ${mcpCheck.applyEditsSchemaType}; host=${hostEnvLabel})${envOverrides.editsFormat ? ` [env: ${envOverrides.editsFormat}]` : ""}`,
    );
    console.log(
      `  - SessionStart: ${
        report.hookError
          ? `FAILED (${report.hookError})`
          : `${hookCheck.bytes > 0 ? "OK" : "EMPTY (FAILED)"} (${hookCheck.durationMs}ms, ${hookCheck.bytes} bytes)`
      }`,
    );
    const sc = report.spillCache;
    if (sc) {
      const spillParts = [];
      if (sc.source === "config" && !sc.enabled) {
        spillParts.push("config.json");
      }
      const countLabel = sc.truncatedScan ? `${sc.fileCount}+` : `${sc.fileCount}`;
      const fileWord = sc.fileCount === 1 ? "file" : "files";
      if (sc.fileCount > 0) {
        spillParts.push(`${countLabel} ${fileWord}, ${formatByteSize(sc.totalBytes)}`);
      } else {
        spillParts.push("0 files");
      }
      if (sc.expiredCount > 0) {
        spillParts.push(`${sc.expiredCount} expired >24h`);
      }
      if (sc.orphanedStagingCount > 0) {
        spillParts.push(`${sc.orphanedStagingCount} orphaned staging dir(s)`);
      }
      if (sc.unsafePath) {
        spillParts.push("unsafe/symlink cache path skipped");
      }
      if (sc.spillDir && (sc.enabled || sc.fileCount > 0 || sc.orphanedStagingCount > 0)) {
        spillParts.push(`dir: ${formatDisplayPath(sc.spillDir)}`);
      }
      const spillEnvTag = sc.source === "env" ? " [env: AGY_FAST_SPILL]" : "";
      console.log(
        `  - Spill cache : ${sc.enabled ? "on" : "off"} (${spillParts.join("; ")})${spillEnvTag}`,
      );
    }

    const checkParts = [];
    if (hasUnskippedSemverUpdate) {
      checkParts.push(`update available: v${updaterState.availableVersion}`);
    } else if (hasMainUpdate) {
      checkParts.push(
        `update available: ${updaterState.availableRef || "main"} (${String(updaterState.availableCommit).slice(0, 7)})`,
      );
    } else if (hasActiveSkip) {
      checkParts.push(`skipped: v${updaterState.skippedVersion}`);
    }
    if (updaterState.lastCheckAt) {
      checkParts.push(`last check: ${updaterState.lastCheckAt}`);
    } else if (checkParts.length === 0) {
      checkParts.push("not checked yet");
    }
    if (updaterState.lastError) {
      const compactErr = String(updaterState.lastError).replace(/\s+/g, " ").trim().slice(0, 120);
      checkParts.push(`last error: ${compactErr}`);
    }
    const autoUpdateEnvVars = [
      envOverrides.autoUpdate,
      envOverrides.checkIntervalHours,
      envOverrides.channel,
    ].filter(Boolean);
    const autoUpdateEnvTag =
      autoUpdateEnvVars.length > 0 ? ` [env: ${autoUpdateEnvVars.join(", ")}]` : "";
    console.log(
      `  - Auto-update : ${effectiveAutoMode} (interval: ${effectiveInterval}h, channel: ${effectiveChannel}; ${checkParts.join("; ")})${autoUpdateEnvTag}`,
    );
    if (effectiveRepoUrl !== DEFAULT_REPO_URL || envOverrides.repoUrl) {
      console.log(
        `      Repo   : ${effectiveRepoUrl}${envOverrides.repoUrl ? ` [env: ${envOverrides.repoUrl}]` : ""}`,
      );
    }
    if (invalidEnvOverrides.repoUrl) {
      const compactBadRepo = invalidEnvOverrides.repoUrl.value.replace(/\s+/g, " ").slice(0, 80);
      console.log(
        `      Warning: AGY_FAST_REPO="${compactBadRepo}" is invalid (updater checks will fail until unset or fixed).`,
      );
    }
    if (
      (hasUnskippedSemverUpdate || hasMainUpdate) &&
      updaterState.availableReleaseUrl
    ) {
      console.log(`      Release: ${updaterState.availableReleaseUrl}`);
    }
    if (hasAgy) {
      console.log(
        `  - agy validate: ${report.agyValidated ? "PASSED (--strict)" : "FAILED"}`,
      );
      if (!report.agyValidated && report.agyValidateOutput) {
        for (const line of report.agyValidateOutput.split(/\r?\n/).slice(0, 12)) {
          if (line.trim()) console.log(`      ${line.trim()}`);
        }
      }
      if (!report.agyValidated && hasLocalRules) {
        console.log(
          "      Hint: custom rules/*.local.md files require YAML frontmatter (`---\\ntrigger: always_on\\n---`) for Antigravity to load and validate them.",
        );
      }
    }
    for (const iso of isolatedProfiles) {
      let desc;
      if (iso.status === "ok") {
        if (iso.mode === "symlink") {
          desc = `OK (linked -> ${iso.linkTarget})`;
        } else if (
          iso.version &&
          installedVersion &&
          installedVersion !== "unknown" &&
          iso.version !== installedVersion
        ) {
          desc = `OK (installed v${iso.version}; primary is v${installedVersion} — run 'update' or 'install' to sync)`;
        } else {
          desc = `OK (installed v${iso.version || "unknown"})`;
        }
      } else if (iso.status === "unsupported-link") {
        desc = `UNSUPPORTED LINK (${iso.pluginDir} -> ${iso.linkTarget || "unknown"} — Windows NTFS junctions in config/plugins/ are skipped by agy.exe; run 'install' or 'update' to convert to a real directory)`;
      } else if (iso.status === "disabled") {
        desc = "DISABLED in profile config.json";
      } else if (iso.status === "broken") {
        desc = `BROKEN (${iso.pluginDir})`;
      } else {
        desc = `MISSING (${iso.pluginDir} — run 'install' to sync)`;
      }
      console.log(`  - ${iso.label}: ${desc}`);
    }
    for (const shimDirReport of binShims) {
      if (shimDirReport.status === "none") {
        const foreignNote =
          shimDirReport.foreign.length > 0
            ? ` (non-agy-fast present: ${shimDirReport.foreign.map((f) => f.fileName).join(", ")})`
            : "";
        console.log(`  - Bin shims   : none in ${shimDirReport.binDir}${foreignNote}`);
        continue;
      }
      if (shimDirReport.status === "broken") {
        const brokenNames = shimDirReport.broken.map((e) => e.fileName).join(", ");
        const okPart =
          shimDirReport.okEntries.length > 0
            ? `; OK: ${shimDirReport.okEntries.map((e) => e.fileName).join(", ")}`
            : "";
        console.log(
          `  - Bin shims   : BROKEN (${brokenNames} in ${shimDirReport.binDir}${okPart})`,
        );
        continue;
      }
      const okNames = shimDirReport.okEntries.map((e) => e.fileName).join(", ");
      const targetSuffix =
        shimDirReport.otherTargets.length > 0
          ? ` -> ${shimDirReport.otherTargets.join(", ")}`
          : "";
      const foreignSuffix =
        shimDirReport.foreign.length > 0
          ? `; non-agy-fast skipped: ${shimDirReport.foreign.map((f) => f.fileName).join(", ")}`
          : "";
      console.log(
        `  - Bin shims   : OK (${okNames} in ${shimDirReport.binDir}${targetSuffix}${foreignSuffix})`,
      );
    }
    const stg = report.localStorage;
    if (stg && (stg.totalTrackedBytes > 0 || stg.brainSessionDirs > 0)) {
      const staleNote =
        stg.staleSessions60d > 0
          ? `; ${stg.staleSessions60d} session(s) older than ${STORAGE_STALE_DAYS}d`
          : "";
      const partialNote = stg.partial ? "; partial scan (time budget reached)" : "";
      console.log(
        `  - Storage     : ${formatByteSize(stg.totalTrackedBytes)} tracked (conversations: ${formatByteSize(stg.conversationDbBytes)} / ${stg.conversationDbFiles} DBs, transcripts: ${formatByteSize(stg.transcriptBytes)} / ${stg.brainSessionDirs} brain dirs${staleNote}${partialNote})`,
      );
      if (stg.totalTrackedBytes >= STORAGE_WARN_BYTES || stg.staleSessions60d >= 50) {
        console.log(
          "      Tip: archive or prune old local Antigravity conversations/brain sessions (e.g. ~/.gemini/antigravity* or custom GEMINI_HOME) periodically to keep disk & benchmark scans lean (read-only notice; agy-fast never deletes your history).",
        );
      }
    }
    const hyg = report.hostHygiene;
    if (hyg) {
      if (hyg.oversizedRules.length > 0) {
        const items = hyg.oversizedRules
          .slice(0, 4)
          .map(
            (r) =>
              `${r.label} (${formatByteSize(r.bytes)}, -${formatByteSize(r.truncatedBytes)} truncated)`,
          )
          .join("; ");
        console.log(
          `  - Rule cap    : WARNING (>24,000 B silent truncation on Antigravity Desktop v2.34-v2.36 / CLI v1.5.x): ${items}`,
        );
        console.log(
          "      Tip: keep rule files <=24,000 B or split detail into on-demand skills/docs so rules.go does not silently drop tail rules.",
        );
      } else if (hyg.nearCapRules.length > 0) {
        const items = hyg.nearCapRules
          .slice(0, 4)
          .map((r) => `${r.label} (${formatByteSize(r.bytes)})`)
          .join("; ");
        console.log(
          `  - Rule cap    : NEAR 24,000 B cap (Desktop v2.34-v2.36 / CLI v1.5.x): ${items}`,
        );
      }
      const localRules = report.localRules;
      if (localRules && (localRules.files.length > 0 || localRules.skipped.length > 0)) {
        const formatLocalRuleStatusTag = (f) => {
          if (f.hasAlwaysOnFrontmatter) return "";
          if (!f.hasFrontmatter || !f.trigger) return ", missing frontmatter";
          const safeTrigger = /^[A-Za-z0-9_-]{1,24}$/.test(f.trigger)
            ? f.trigger
            : "non-always_on";
          if (f.hasInvalidTrigger) return `, invalid trigger: ${safeTrigger}`;
          return `, trigger: ${safeTrigger}`;
        };
        const skippedList =
          localRules.skipped
            .slice(0, 3)
            .map((s) => `rules/${s.name}: ${s.reason}`)
            .join(", ") +
          (localRules.skipped.length > 3 ? `, +${localRules.skipped.length - 3} more` : "");
        const skippedPart =
          localRules.skipped.length > 0
            ? `; ${localRules.skipped.length} skipped (${skippedList})`
            : "";
        const scanCapNote = localRules.truncatedScan
          ? `; scan cap ${MAX_INSPECTED_LOCAL_RULE_FILES} reached`
          : "";
        if (localRules.files.length === 1) {
          const f = localRules.files[0];
          const statusTag = formatLocalRuleStatusTag(f);
          console.log(
            `  - Local rules : 1 file (rules/${f.name}: ${formatByteSize(f.bytes)}, ~${f.estimatedTokens} est. tokens/turn${statusTag}${skippedPart}${scanCapNote})`,
          );
        } else if (localRules.files.length > 1) {
          const preview = localRules.files
            .slice(0, 4)
            .map(
              (f) =>
                `rules/${f.name} (${formatByteSize(f.bytes)}, ~${f.estimatedTokens} tok${formatLocalRuleStatusTag(f)})`,
            )
            .join("; ");
          const moreFiles =
            localRules.files.length > 4 ? `; +${localRules.files.length - 4} more` : "";
          console.log(
            `  - Local rules : ${localRules.files.length} files (${formatByteSize(localRules.totalBytes)}, ~${localRules.totalEstimatedTokens} est. tokens/turn: ${preview}${moreFiles}${skippedPart}${scanCapNote})`,
          );
        } else {
          console.log(
            `  - Local rules : 0 readable (${localRules.skipped.length} skipped: ${skippedList}${scanCapNote})`,
          );
        }
        if (localRules.missingFrontmatter.length > 0) {
          const names = localRules.missingFrontmatter
            .slice(0, 4)
            .map((f) => `rules/${f.name}`)
            .join(", ");
          console.log(
            `      Warning: missing YAML frontmatter (\`trigger: always_on\`) in ${names}; Antigravity requires frontmatter to load and validate custom rules.`,
          );
        }
        if (localRules.invalidTrigger.length > 0) {
          const names = localRules.invalidTrigger
            .slice(0, 4)
            .map((f) => {
              const safeTrigger = /^[A-Za-z0-9_-]{1,24}$/.test(f.trigger)
                ? f.trigger
                : "invalid";
              return `rules/${f.name} (${safeTrigger})`;
            })
            .join(", ");
          console.log(
            `      Warning: invalid YAML frontmatter trigger in ${names} (expected: always_on | model_decision | glob | manual); Antigravity rejects invalid triggers.`,
          );
        }
        if (localRules.oversized.length > 0) {
          const overItems = localRules.oversized
            .slice(0, 4)
            .map(
              (f) =>
                `rules/${f.name} (${formatByteSize(f.bytes)}, -${formatByteSize(f.truncatedBytes)} truncated)`,
            )
            .join("; ");
          console.log(
            `      Warning: >24,000 B silent truncation cap (Desktop v2.34-v2.36 / CLI v1.5.x): ${overItems}`,
          );
        } else if (localRules.nearCap.length > 0) {
          const nearItems = localRules.nearCap
            .slice(0, 4)
            .map((f) => `rules/${f.name} (${formatByteSize(f.bytes)})`)
            .join("; ");
          console.log(
            `      Notice: near 24,000 B rule cap (Desktop v2.34-v2.36 / CLI v1.5.x): ${nearItems}`,
          );
        }
        if (
          localRules.activeBytes >= LOCAL_RULE_OVERHEAD_WARN_BYTES ||
          localRules.activeEstimatedTokens >= LOCAL_RULE_OVERHEAD_WARN_TOKENS
        ) {
          console.log(
            `      Tip: active rules/*.local.md overrides add ~${localRules.activeEstimatedTokens} est. tokens (${formatByteSize(localRules.activeBytes)}) every turn on top of rules/AGENTS.md and persist across updates; periodically prune rules already covered by upstream rules/AGENTS.md.`,
          );
        }
      }
      if (hyg.mcpSurfaces.length > 0 || hyg.staleDisabledMcp.length > 0) {
        const surfText = hyg.mcpSurfaces
          .map((s) => `${s.label}: ${s.serverCount} server(s), ${formatByteSize(s.totalBytes)}`)
          .join(" | ");
        console.log(`  - MCP schemas : ${surfText || "none"}`);
        if (hyg.staleDisabledMcp.length > 0) {
          const staleText = hyg.staleDisabledMcp
            .slice(0, 4)
            .map((s) => `${s.surface}/${s.serverDir} (${formatByteSize(s.bytes)}, disabled plugin '${s.pluginId}')`)
            .join("; ");
          console.log(`      Notice: disabled plugin MCP schema residue found: ${staleText}`);
        }
      }
    }
    if (doctorOpts.checkStorage) {
      const installedScript = path.join(targetDir, "scripts", "install.mjs");
      const installedScriptPosix = installedScript.split(path.sep).join("/");
      const scriptRef =
        process.platform === "win32"
          ? installedScriptPosix
          : escapePosixDoubleQuoted(installedScriptPosix);
      const targetPosix = targetDir.split(path.sep).join("/");
      const targetRef =
        process.platform === "win32"
          ? targetPosix
          : escapePosixDoubleQuoted(targetPosix);
      const briefTargetFlag = isNonGlobalTarget ? ` --target "${targetRef}"` : "";
      const swarmBriefCmd = (await pathExists(installedScript))
        ? `node "${scriptRef}" swarm-brief${briefTargetFlag}`
        : `npx -y agy-fast swarm-brief${briefTargetFlag}`;
      console.log(`  - Swarm brief : ${swarmBriefCmd}`);
    }
  }

  return { ok, report };
}

async function runInstall(opts) {
  checkNodeVersion();

  const resolvedSrc = await fs.realpath(REPO_ROOT);
  const resolvedDst = path.resolve(opts.targetDir);
  const dstStat = await lstatSafe(resolvedDst);

  let sameDirectory = false;
  if (dstStat && !dstStat.isSymbolicLink()) {
    const srcCompare = toComparePath(resolvedSrc);
    const dstCompare = toComparePath(await fs.realpath(resolvedDst));
    sameDirectory = srcCompare === dstCompare;
    if (isStrictAncestorPath(dstCompare, srcCompare)) {
      throw new Error(
        `Refusing to install into ${resolvedDst}: target is an ancestor directory of ${resolvedSrc}.`,
      );
    }
  }

  await assertSourceFilesPresent(resolvedSrc);
  const effectiveToolLoading = await resolveEffectiveToolLoading(opts.toolLoading);
  const effectiveToolProfile = await resolveEffectiveToolProfile(opts.toolProfile);
  const installOpts = { ...opts, effectiveToolLoading, effectiveToolProfile };

  if (sameDirectory) {
    if (!opts.quiet) {
      console.log(`Repository is already at target plugin directory: ${resolvedDst}`);
    }
  } else if (opts.useLink) {
    await assertRemovableTarget(resolvedDst, dstStat);
    const { preserved: replacedLocalRules } = await snapshotLocalRuleFiles(resolvedDst);
    await fs.mkdir(path.dirname(resolvedDst), { recursive: true });
    try {
      await removeTargetPath(resolvedDst, dstStat, { quiet: opts.quiet });
    } catch (err) {
      if (isLockedTargetError(err)) {
        throw formatLockedTargetError(resolvedDst, err);
      }
      throw err;
    }
    const linkType = process.platform === "win32" ? "junction" : "dir";
    await fs.symlink(resolvedSrc, resolvedDst, linkType);
    if (!opts.quiet) {
      console.log(`Linked ${resolvedDst} -> ${resolvedSrc}`);
      if (process.platform === "win32") {
        console.log(
          "Note: on Windows, Antigravity (agy.exe) skips NTFS junctions in config/plugins/ (Go os.ReadDir). Use a standard copied install (without --link) for live Antigravity / T3 Code loading.",
        );
      }
      if (replacedLocalRules.length > 0) {
        console.log(
          `Note: --link replaced ${resolvedDst}; local rule file(s) were not copied into dev checkout: ${replacedLocalRules.map((f) => `rules/${f.name}`).join(", ")}`,
        );
      }
    }
  } else {
    // Preserve clean target directory and any user-authored rules/*.local.md when re-installing / upgrading
    await assertRemovableTarget(resolvedDst, dstStat);
    const { preserved: preservedLocalRules, skipped: skippedLocalRules } =
      await snapshotLocalRuleFiles(resolvedDst);
    let inPlaceSynced = false;
    if (dstStat) {
      try {
        await removeTargetPath(resolvedDst, dstStat, { quiet: opts.quiet });
      } catch (err) {
        if (dstStat.isDirectory() && !dstStat.isSymbolicLink() && isLockedTargetError(err)) {
          try {
            await syncRuntimeFilesAtomically(resolvedSrc, resolvedDst);
          } catch (syncErr) {
            if (isLockedTargetError(syncErr)) {
              throw formatLockedTargetError(resolvedDst, syncErr);
            }
            throw syncErr;
          }
          inPlaceSynced = true;
        } else if (isLockedTargetError(err)) {
          throw formatLockedTargetError(resolvedDst, err);
        } else {
          throw err;
        }
      }
    }
    if (!inPlaceSynced) {
      await copyRuntimeFiles(resolvedSrc, resolvedDst);
    }
    await applyToolLoadingToCopiedPluginDir(
      resolvedDst,
      effectiveToolLoading,
      effectiveToolProfile,
    );
    const { restored } = await restoreLocalRuleFiles(resolvedDst, preservedLocalRules);
    if (!opts.quiet) {
      console.log(`Installed agy-fast to ${resolvedDst}`);
      if (inPlaceSynced) {
        console.log(
          `Note: ${resolvedDst} was locked by a running process; updated files atomically in-place. Reload your host window to load the new MCP server.`,
        );
      }
      const activeProfileTools = TOOL_PROFILES[effectiveToolProfile] || EXPECTED_MCP_TOOLS;
      if (effectiveToolLoading === "lazy") {
        console.log(
          `Applied MCP tool loading mode: lazy (all ${activeProfileTools.length} tools via call_mcp_tool).`,
        );
      }
      if (effectiveToolProfile !== "full") {
        console.log(
          `Applied MCP tool profile: ${effectiveToolProfile} (${activeProfileTools.join(", ")}).`,
        );
      }
      if (restored.length > 0) {
        console.log(
          `Preserved local rule file(s): ${restored.map((n) => `rules/${n}`).join(", ")}`,
        );
      }
      if (skippedLocalRules.length > 0) {
        console.log(
          `Skipped unsafe/oversized local rule file(s): ${skippedLocalRules.map((s) => `rules/${s.name} (${s.reason})`).join(", ")}`,
        );
      }
    }
  }

  const hasAgy = hasCommand("agy", ["--version"]);
  const isGlobalTarget = !opts.isProject && !opts.isCustomTarget;
  const syncIsolated = isGlobalTarget && !opts.skipAcp;
  const isolatedTargets = syncIsolated ? await discoverIsolatedPluginDirs(resolvedDst) : [];
  for (const isolated of isolatedTargets) {
    await syncIsolatedPluginDir(resolvedSrc, resolvedDst, isolated, installOpts);
  }

  if (hasAgy && !opts.skipEnable && isGlobalTarget) {
    const enableRes = spawnCliSync("agy", ["plugin", "enable", PLUGIN_NAME], {
      encoding: "utf8",
      timeout: 10_000,
    });
    if (!opts.quiet) {
      if (!enableRes.error && enableRes.status === 0) {
        console.log(`Enabled plugin '${PLUGIN_NAME}' via agy CLI.`);
      } else {
        console.log(
          `Note: could not auto-enable via 'agy plugin enable ${PLUGIN_NAME}'. Enable it in Antigravity Customizations UI.`,
        );
      }
    }
  }

  if (
    opts.autoUpdate ||
    opts.intervalHours !== null ||
    opts.channel ||
    opts.repoUrl ||
    opts.clearRepoUrl ||
    opts.editsFormat ||
    opts.toolLoading ||
    opts.toolProfile ||
    opts.spill !== null
  ) {
    const patch = {};
    const deleteKeys = [];
    if (opts.autoUpdate) patch.autoUpdate = opts.autoUpdate;
    if (opts.intervalHours !== null) patch.checkIntervalHours = opts.intervalHours;
    if (opts.channel) patch.channel = opts.channel;
    if (opts.repoUrl) patch.repoUrl = opts.repoUrl;
    if (opts.clearRepoUrl) deleteKeys.push("repoUrl");
    if (opts.editsFormat) patch.editsFormat = opts.editsFormat;
    if (opts.toolLoading) patch.toolLoading = opts.toolLoading;
    if (opts.toolProfile) patch.toolProfile = opts.toolProfile;
    if (opts.spill !== null) patch.spill = opts.spill;
    await writeUpdaterConfigFile(patch, { deleteKeys });
  }

  let shimInstallRes = null;
  if (opts.binShim || opts.binShimDir) {
    shimInstallRes = await installBinShims(resolvedDst, opts);
  }

  const checkBinShims = Boolean(shimInstallRes?.attempted);
  const { ok, report } = await runDoctor(resolvedDst, opts.quiet, {
    checkIsolated: syncIsolated,
    allowLinkedIsolated: Boolean(opts.useLink),
    binShimDir: opts.binShimDir,
    checkBinShims,
    skipBinShims: Boolean(opts.isProject && !opts.binShimDir),
  });
  if (!ok) {
    throw new Error("Post-install health check failed.");
  }

  if (!opts.quiet) {
    console.log("");
    console.log("Installation complete. Next steps:");
    console.log("  - Antigravity CLI (agy)    : Start a new session to activate agy-fast.");
    console.log("  - Antigravity Desktop / IDE: Open Customizations -> Installed and ensure 'agy-fast' is enabled.");
    if (isolatedTargets.length > 0) {
      console.log(
        `  - T3 Code / ACP (${isolatedTargets.length})        : Start a new thread (or reload provider) to activate agy-fast.`,
      );
    }
    const effectiveUpdateMode = report?.updater?.mode || "notify";
    if (effectiveUpdateMode === "notify") {
      const installedScript = path.join(resolvedDst, "scripts", "install.mjs");
      console.log(
        `  - Updates (manual/notify)  : Run \`node "${installedScript}" update\` to update manually, or enable auto-update with \`node "${installedScript}" config --auto-update auto\`.`,
      );
    }
  }
}

async function runConfig(opts) {
  const updaterCacheDir = getUpdaterCacheDir();
  let cfgPath = path.join(updaterCacheDir, "config.json");
  const ownedDirs = process.env.AGY_FAST_CACHE_DIR?.trim()
    ? [updaterCacheDir]
    : [path.dirname(updaterCacheDir), updaterCacheDir];
  const safeCheck = await verifySafeCacheDir(updaterCacheDir, ownedDirs);
  const prevCfg =
    (safeCheck.safeDir ? await readSafeCacheConfigJson(safeCheck.safeDir) : null) || {};
  const prevRepoUrl = parseRepoUrlValue(prevCfg.repoUrl);
  const prevToolProfile = parseToolProfileValue(prevCfg.toolProfile);
  const clearedCustomRepo =
    Boolean(prevRepoUrl) &&
    prevRepoUrl !== DEFAULT_REPO_URL &&
    (opts.reset || opts.clearRepoUrl);

  let cfg;
  if (opts.reset) {
    const res = await writeUpdaterConfigFile({}, { deleteKeys: CONFIG_PREFERENCE_KEYS });
    cfgPath = res.cfgPath;
    cfg = res.config;
  } else {
    const patch = {};
    const deleteKeys = [];
    if (opts.autoUpdate) patch.autoUpdate = opts.autoUpdate;
    if (opts.intervalHours !== null) patch.checkIntervalHours = opts.intervalHours;
    if (opts.channel) patch.channel = opts.channel;
    if (opts.repoUrl) patch.repoUrl = opts.repoUrl;
    if (opts.clearRepoUrl) deleteKeys.push("repoUrl");
    if (opts.editsFormat) patch.editsFormat = opts.editsFormat;
    if (opts.toolLoading) patch.toolLoading = opts.toolLoading;
    if (opts.toolProfile) patch.toolProfile = opts.toolProfile;
    if (opts.spill !== null) patch.spill = opts.spill;

    if (Object.keys(patch).length > 0 || deleteKeys.length > 0) {
      const res = await writeUpdaterConfigFile(patch, { deleteKeys });
      cfgPath = res.cfgPath;
      cfg = res.config;
    } else {
      cfg = prevCfg;
    }
  }

  const { effective, envOverrides, invalidEnvOverrides } = resolveEffectiveConfig(cfg, process.env);
  const resolvedDst = path.resolve(opts.targetDir);

  let appliedToolLoadingNote = "";
  const shouldSyncMcpConfig = Boolean(opts.toolLoading || opts.toolProfile || opts.reset);
  if (shouldSyncMcpConfig) {
    const targetToolLoading = opts.toolLoading || effective.toolLoading;
    const targetToolProfile = opts.toolProfile || effective.toolProfile;
    const applyRes = await applyToolLoadingToCopiedPluginDir(
      resolvedDst,
      targetToolLoading,
      targetToolProfile,
    );
    const prefDesc = opts.reset
      ? prevToolProfile || targetToolProfile !== "full"
        ? `toolLoading='${targetToolLoading}', toolProfile='${targetToolProfile}'`
        : `toolLoading to '${targetToolLoading}'`
      : opts.toolLoading && opts.toolProfile
        ? `toolLoading='${targetToolLoading}', toolProfile='${targetToolProfile}'`
        : opts.toolProfile
          ? `toolProfile='${targetToolProfile}'`
          : `toolLoading='${targetToolLoading}'`;
    if (applyRes.applied) {
      const isGlobalTarget = !opts.isProject && !opts.isCustomTarget;
      if (isGlobalTarget && !opts.skipAcp) {
        const isolatedTargets = await discoverIsolatedPluginDirs(resolvedDst);
        for (const iso of isolatedTargets) {
          await applyToolLoadingToCopiedPluginDir(
            iso.pluginDir,
            targetToolLoading,
            targetToolProfile,
          );
        }
      }
      const profilePart =
        opts.toolProfile ||
        targetToolProfile !== "full" ||
        (opts.reset && prevToolProfile && prevToolProfile !== "full")
          ? ` (profile='${targetToolProfile}')`
          : "";
      appliedToolLoadingNote = `Applied '${targetToolLoading}' mode${profilePart} to ${path.join(resolvedDst, "mcp_config.json")} (start a new session to take effect).`;
    } else if (applyRes.reason === "symlink" || applyRes.reason === "git-clone") {
      appliedToolLoadingNote = opts.reset
        ? `Reset ${prefDesc} in config.json (skipped rewriting ${resolvedDst}/mcp_config.json because it is a ${applyRes.reason}; edit manually or reinstall as a copied install).`
        : `Saved ${prefDesc} in config.json (skipped rewriting ${resolvedDst}/mcp_config.json because it is a ${applyRes.reason}; edit manually or reinstall as a copied install).`;
    } else if (applyRes.reason === "missing") {
      appliedToolLoadingNote = opts.reset
        ? `Reset ${prefDesc} in config.json (plugin not yet installed at ${resolvedDst}; will apply on next install/update).`
        : `Saved ${prefDesc} in config.json (plugin not yet installed at ${resolvedDst}; will apply on next install/update).`;
    } else if (applyRes.reason === "invalid-mcp-config") {
      appliedToolLoadingNote = opts.reset
        ? `Reset ${prefDesc} in config.json (skipped rewriting ${resolvedDst}/mcp_config.json because it is missing or invalid).`
        : `Saved ${prefDesc} in config.json (skipped rewriting ${resolvedDst}/mcp_config.json because it is missing or invalid).`;
    }
  }

  let tagPinNote = "";
  if (clearedCustomRepo) {
    const statePath = await getUpdaterStatePath(resolvedDst);
    const updaterState = await readJsonSafe(statePath);
    const knownTags =
      updaterState?.knownTagCommits &&
      typeof updaterState.knownTagCommits === "object" &&
      !Array.isArray(updaterState.knownTagCommits)
        ? Object.keys(updaterState.knownTagCommits)
        : [];
    if (knownTags.length > 0) {
      tagPinNote = `Note: ${knownTags.length} existing tag pin(s) remain in ${statePath}; remove or edit that file if switching between repositories with diverged release tags.`;
    }
  }

  if (opts.json) {
    const payload = {
      configPath: cfgPath,
      saved: cfg,
      effective,
      envOverrides,
      ...(Object.keys(invalidEnvOverrides).length > 0 ? { invalidEnvOverrides } : {}),
      ...(appliedToolLoadingNote ? { appliedToolLoadingNote } : {}),
      ...(tagPinNote ? { tagPinNote } : {}),
    };
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else if (!opts.quiet) {
    const envNote = (key) =>
      envOverrides[key] ? ` (overridden by ${envOverrides[key]} env)` : "";
    console.log(`agy-fast config (${cfgPath}):`);
    console.log(`  - autoUpdate        : ${effective.autoUpdate}${envNote("autoUpdate")}`);
    console.log(
      `  - checkIntervalHours: ${effective.checkIntervalHours}${envNote("checkIntervalHours")}`,
    );
    console.log(`  - channel           : ${effective.channel}${envNote("channel")}`);
    console.log(`  - repoUrl           : ${effective.repoUrl}${envNote("repoUrl")}`);
    console.log(`  - editsFormat       : ${effective.editsFormat}${envNote("editsFormat")}`);
    console.log(`  - toolLoading       : ${effective.toolLoading}${envNote("toolLoading")}`);
    console.log(`  - toolProfile       : ${effective.toolProfile}${envNote("toolProfile")}`);
    console.log(
      `  - spill             : ${effective.spill ? "on (save >8.8 KB tool outputs to private cache)" : "off"}${envNote("spill")}`,
    );
    if (invalidEnvOverrides.repoUrl) {
      const compactBadRepo = invalidEnvOverrides.repoUrl.value.replace(/\s+/g, " ").slice(0, 80);
      console.log(
        `  Warning: AGY_FAST_REPO="${compactBadRepo}" is invalid (updater checks will fail until unset or fixed).`,
      );
    }
    if (opts.reset) {
      console.log("  Reset persisted preferences in config.json.");
    }
    if (appliedToolLoadingNote) {
      console.log(`  ${appliedToolLoadingNote}`);
    }
    if (tagPinNote) {
      console.log(`  ${tagPinNote}`);
    }
  }
}

function invokeUpdaterJson(updaterPath, args) {
  const res = spawnSync(process.execPath, [updaterPath, ...args, "--json"], {
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true,
  });
  let parsed = null;
  try {
    parsed = JSON.parse((res.stdout || "").trim());
  } catch {
    // Non-JSON error output handled below
  }
  if (!parsed) {
    const detail = (res.stderr || res.stdout || res.error?.message || "updater failed").trim();
    throw new Error(detail);
  }
  return parsed;
}

async function promptUpdateDecision(question) {
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    const raw = await rl.question(question);
    const ans = raw.trim().toLowerCase();
    if (ans === "y" || ans === "yes") return "yes";
    if (ans === "s" || ans === "skip") return "skip";
    return "no";
  } catch {
    return "no";
  } finally {
    rl.close();
  }
}

async function runUpdate(opts) {
  checkNodeVersion();
  const resolvedDst = path.resolve(opts.targetDir);
  if (!(await pathExists(resolvedDst))) {
    throw new Error(
      `agy-fast is not installed at ${resolvedDst}. Run 'install' first.`,
    );
  }

  if (
    opts.autoUpdate ||
    opts.intervalHours !== null ||
    opts.editsFormat ||
    opts.toolLoading ||
    opts.toolProfile ||
    opts.spill !== null
  ) {
    const patch = {};
    if (opts.autoUpdate) patch.autoUpdate = opts.autoUpdate;
    if (opts.intervalHours !== null) patch.checkIntervalHours = opts.intervalHours;
    if (opts.editsFormat) patch.editsFormat = opts.editsFormat;
    if (opts.toolLoading) patch.toolLoading = opts.toolLoading;
    if (opts.toolProfile) patch.toolProfile = opts.toolProfile;
    if (opts.spill !== null) patch.spill = opts.spill;
    await writeUpdaterConfigFile(patch);
  }

  // Prefer the updater paired with this install.mjs so new CLI flags (e.g. --skip-version)
  // are never sent to an older installed dist/updater.mjs that might ignore unknown flags.
  const repoUpdater = path.join(REPO_ROOT, "dist", "updater.mjs");
  const installedUpdater = path.join(resolvedDst, "dist", "updater.mjs");
  const updaterPath = (await pathExists(repoUpdater))
    ? repoUpdater
    : installedUpdater;
  if (!(await pathExists(updaterPath))) {
    throw new Error("Missing dist/updater.mjs. Run 'npm run build' or reinstall agy-fast.");
  }

  const runSkipCommand = (rawVer) => {
    const lower = rawVer.toLowerCase();
    const isClear = lower === "none" || lower === "clear";
    const expectedStatus = isClear ? "cleared-skip" : "skipped-version";
    const skipArgs = isClear
      ? ["--plugin-dir", resolvedDst, "--clear-skip"]
      : ["--plugin-dir", resolvedDst, "--skip-version", rawVer];
    const skipParsed = invokeUpdaterJson(updaterPath, skipArgs);
    if (skipParsed.status === "error") {
      throw new Error(skipParsed.error || skipParsed.message || "Failed to update skip preference.");
    }
    if (skipParsed.status !== expectedStatus) {
      throw new Error(
        `Updater at ${updaterPath} does not support --skip-version (returned status: '${skipParsed.status}').`,
      );
    }
    if (!opts.quiet) {
      console.log(skipParsed.message);
    }
  };

  if (opts.skipVersion) {
    runSkipCommand(opts.skipVersion);
    return;
  }

  const baseArgs = ["--plugin-dir", resolvedDst];
  if (opts.channel) baseArgs.push("--channel", opts.channel);
  if (opts.repoUrl) {
    baseArgs.push("--repo", opts.repoUrl);
  } else if (opts.clearRepoUrl) {
    baseArgs.push("--repo", DEFAULT_REPO_URL);
  }

  const installerScriptPath = path.join(resolvedDst, "scripts", "install.mjs");
  let parsed = null;

  if (opts.promptUpdate && !opts.checkOnly) {
    const checkArgs = [...baseArgs, "--check"];
    if (opts.force) checkArgs.push("--force");
    const checkParsed = invokeUpdaterJson(updaterPath, checkArgs);
    if (checkParsed.status === "error") {
      if (!opts.quiet) console.log(checkParsed.message);
      throw new Error(checkParsed.error || checkParsed.message);
    }
    if (checkParsed.status !== "available") {
      // Reuse checkParsed without returning early so --tool-loading and isolated ACP sync still run on up-to-date
      parsed = checkParsed;
    } else {
      if (!opts.quiet) {
        console.log(checkParsed.message);
        if (checkParsed.commitSha) {
          console.log(`Commit       : ${checkParsed.commitSha.slice(0, 12)}`);
        }
        if (checkParsed.compareUrl) {
          console.log(`Compare diff : ${checkParsed.compareUrl}`);
        }
        if (checkParsed.releaseUrl) {
          console.log(`Release notes: ${checkParsed.releaseUrl}`);
        }
        if (checkParsed.publishedAt) {
          console.log(`Published at : ${checkParsed.publishedAt}`);
        }
      }

      const targetLabel = checkParsed.latestVersion
        ? `v${checkParsed.currentVersion} -> v${checkParsed.latestVersion}`
        : `branch '${checkParsed.latestRef || "main"}'`;
      const isManagedUpdate =
        checkParsed.installKind === "copied" || checkParsed.installKind === "git-clone";
      const question = isManagedUpdate
        ? `Update agy-fast ${targetLabel} now? [y]es / [n]o / [s]kip this version (default: n): `
        : `This install (${checkParsed.installKind}) requires manual git pull/build. Skip notifications for ${targetLabel}? [s]kip / [n]o (default: n): `;

      const decision = await promptUpdateDecision(question);
      if (decision === "skip") {
        if (checkParsed.latestVersion) {
          runSkipCommand(checkParsed.latestVersion);
        } else if (!opts.quiet) {
          console.log("Skipped for now (no semver version tag to persist).");
        }
        return;
      }
      if (decision !== "yes" || !isManagedUpdate) {
        if (!opts.quiet) {
          console.log(
            isManagedUpdate
              ? `Update declined. Run \`node "${installerScriptPath}" update\` whenever you are ready.`
              : "No changes made.",
          );
        }
        return;
      }
    }
  }

  if (!parsed) {
    const updaterArgs = [...baseArgs];
    if (opts.checkOnly) updaterArgs.push("--check");
    if (opts.force) updaterArgs.push("--force");
    parsed = invokeUpdaterJson(updaterPath, updaterArgs);
  }
  if ((opts.toolLoading || opts.toolProfile) && !opts.checkOnly) {
    const effectiveMode = await resolveEffectiveToolLoading(opts.toolLoading);
    const effectiveProfile = await resolveEffectiveToolProfile(opts.toolProfile);
    await applyToolLoadingToCopiedPluginDir(resolvedDst, effectiveMode, effectiveProfile);
  }

  if (!opts.quiet) {
    console.log(parsed.message);
    if (opts.checkOnly && parsed.status === "available") {
      if (parsed.commitSha) {
        console.log(`Commit       : ${parsed.commitSha.slice(0, 12)}`);
      }
      if (parsed.compareUrl) {
        console.log(`Compare diff : ${parsed.compareUrl}`);
      }
      if (parsed.releaseUrl) {
        console.log(`Release notes: ${parsed.releaseUrl}`);
      }
      console.log(`  - Update now : node "${installerScriptPath}" update`);
      if (parsed.latestVersion) {
        console.log(
          `  - Skip v${parsed.latestVersion}: node "${installerScriptPath}" update --skip-version ${parsed.latestVersion}`,
        );
      }
      console.log(
        `  - Auto-update: node "${installerScriptPath}" config --auto-update auto`,
      );
      console.log(
        `  - Turn off   : node "${installerScriptPath}" config --auto-update off`,
      );
    }
  }

  if (parsed.status === "error") {
    throw new Error(parsed.error || parsed.message);
  }

  // Persist --channel / --repo only on non-check runs AFTER updater validates/succeeds
  if (
    !opts.checkOnly &&
    parsed.status !== "error" &&
    !/^skipped-/.test(String(parsed.status || "")) &&
    (opts.channel || opts.repoUrl || opts.clearRepoUrl)
  ) {
    const postPatch = {};
    const postDeleteKeys = [];
    if (opts.channel) postPatch.channel = opts.channel;
    if (opts.repoUrl) postPatch.repoUrl = opts.repoUrl;
    if (opts.clearRepoUrl) postDeleteKeys.push("repoUrl");
    await writeUpdaterConfigFile(postPatch, { deleteKeys: postDeleteKeys });
  }

  const isGlobalTarget = !opts.isProject && !opts.isCustomTarget;
  const syncIsolated = isGlobalTarget && !opts.skipAcp;
  if (
    syncIsolated &&
    !opts.checkOnly &&
    (parsed.status === "updated" || parsed.status === "up-to-date" || opts.force)
  ) {
    const isolatedTargets = await discoverIsolatedPluginDirs(resolvedDst);
    if (isolatedTargets.length > 0) {
      let linkTarget;
      try {
        linkTarget = await fs.realpath(resolvedDst);
      } catch (err) {
        if (err?.code === "ENOENT") {
          throw new Error(
            `Primary plugin path ${resolvedDst} is a broken symlink. Run 'install' to repair it.`,
          );
        }
        throw err;
      }
      const linkTargetCompare = toComparePath(linkTarget);
      const effectiveToolLoading = await resolveEffectiveToolLoading(opts.toolLoading);
      const effectiveToolProfile = await resolveEffectiveToolProfile(opts.toolProfile);
      for (const isolated of isolatedTargets) {
        const info = await inspectIsolatedPluginDir(isolated);
        const resolvedLinkTarget =
          process.platform !== "win32" &&
          (info.status === "ok" || info.status === "disabled") &&
          info.mode === "symlink"
            ? await canonicalizeExistingPath(isolated.pluginDir)
            : null;
        const alreadyLinkedToGlobal =
          resolvedLinkTarget !== null &&
          toComparePath(resolvedLinkTarget) === linkTargetCompare;
        let alreadySyncedCopy =
          process.platform === "win32" &&
          parsed.status === "up-to-date" &&
          !opts.force &&
          !opts.toolLoading &&
          !opts.toolProfile &&
          (info.status === "ok" || info.status === "disabled") &&
          info.mode === "copied" &&
          Boolean(parsed.currentVersion) &&
          info.version === parsed.currentVersion;
        if (alreadySyncedCopy) {
          try {
            const [primaryMcpBuf, isoMcpBuf] = await Promise.all([
              fs.readFile(path.join(linkTarget, "mcp_config.json")),
              fs.readFile(path.join(isolated.pluginDir, "mcp_config.json")),
            ]);
            alreadySyncedCopy = primaryMcpBuf.equals(isoMcpBuf);
          } catch {
            alreadySyncedCopy = false;
          }
        }
        if (!alreadyLinkedToGlobal && !alreadySyncedCopy) {
          await syncIsolatedPluginDir(linkTarget, linkTarget, isolated, {
            ...opts,
            useLink: false,
            effectiveToolLoading,
            effectiveToolProfile,
          });
        }
      }
    }
  }

  const skipBinShims = Boolean(opts.isProject && !opts.binShimDir);
  let shimInstallRes = null;
  if (
    !opts.checkOnly &&
    (parsed.status === "updated" || parsed.status === "up-to-date" || opts.force)
  ) {
    if (opts.binShim || opts.binShimDir) {
      shimInstallRes = await installBinShims(resolvedDst, opts);
    } else if (parsed.status === "updated" && !skipBinShims && process.platform !== "win32") {
      // If existing owned POSIX symlink shims point to this plugin and an update replaced
      // target scripts without +x bits, restore +x without creating new shims.
      const matchingShims = await findMatchingBinShims(resolvedDst);
      for (const shim of matchingShims) {
        if (shim.kind === "symlink" && shim.status === "broken" && shim.targetPath) {
          const targetStat = await statSafe(shim.targetPath);
          if (targetStat?.isFile() && (targetStat.mode & 0o111) === 0) {
            await fs.chmod(shim.targetPath, 0o755);
          }
        }
      }
    }
  }

  if (parsed.status === "updated") {
    const checkBinShims = Boolean(shimInstallRes?.attempted || opts.binShimDir);
    const { ok } = await runDoctor(resolvedDst, opts.quiet, {
      checkIsolated: syncIsolated,
      binShimDir: opts.binShimDir,
      checkBinShims,
      skipBinShims,
    });
    if (!ok) {
      throw new Error("Post-update health check failed.");
    }
    if (!opts.quiet) {
      console.log("");
      console.log("Update complete. Start a new session (or reload Desktop/IDE window) to load the updated MCP server.");
    }
  }
}

async function runUninstall(opts) {
  const resolvedDst = path.resolve(opts.targetDir);
  const dstStat = await lstatSafe(resolvedDst);
  const isGlobalTarget = !opts.isProject && !opts.isCustomTarget;
  const syncIsolated = isGlobalTarget && !opts.skipAcp;
  const isolatedTargets = syncIsolated ? await discoverIsolatedPluginDirs(resolvedDst) : [];
  const existingIsolated = [];
  for (const isolated of isolatedTargets) {
    const isoStat = await lstatSafe(isolated.pluginDir);
    if (isoStat) {
      existingIsolated.push({ isolated, stat: isoStat });
    }
  }

  const matchingShims = await findMatchingBinShims(resolvedDst, opts.binShimDir);

  if (!dstStat && existingIsolated.length === 0 && matchingShims.length === 0) {
    if (!opts.quiet) {
      console.log(`Nothing to remove (${resolvedDst} does not exist).`);
    }
    return;
  }

  const resolvedSrc = await fs.realpath(REPO_ROOT);
  const srcCompare = toComparePath(resolvedSrc);
  const hasSrcDir = await pathExists(path.join(resolvedSrc, "src"));

  const guardTarget = async (targetPath, stat) => {
    if (!stat.isSymbolicLink()) {
      const targetCompare = toComparePath(await fs.realpath(targetPath));
      if (srcCompare === targetCompare && hasSrcDir) {
        throw new Error(
          `Refusing to delete the active source repository at ${targetPath}. Remove it manually if desired.`,
        );
      }
      if (isStrictAncestorPath(targetCompare, srcCompare)) {
        throw new Error(
          `Refusing to delete ${targetPath}: target is an ancestor directory of ${resolvedSrc}.`,
        );
      }
    }
    await assertRemovableTarget(targetPath, stat);
  };

  if (dstStat) {
    await guardTarget(resolvedDst, dstStat);
  }
  for (const { isolated, stat } of existingIsolated) {
    await guardTarget(isolated.pluginDir, stat);
  }

  if (dstStat && hasCommand("agy", ["--version"]) && !opts.skipEnable && isGlobalTarget) {
    spawnCliSync("agy", ["plugin", "disable", PLUGIN_NAME], {
      stdio: "ignore",
      timeout: 10_000,
    });
  }

  for (const { isolated, stat } of existingIsolated) {
    try {
      await removeTargetPath(isolated.pluginDir, stat, { quiet: opts.quiet });
    } catch (err) {
      if (isLockedTargetError(err)) {
        throw formatLockedTargetError(isolated.pluginDir, err);
      }
      throw err;
    }
    if (!opts.quiet) {
      console.log(`Removed agy-fast from ${isolated.pluginDir} (${isolated.label})`);
    }
  }

  if (dstStat) {
    try {
      await removeTargetPath(resolvedDst, dstStat, { quiet: opts.quiet });
    } catch (err) {
      if (isLockedTargetError(err)) {
        throw formatLockedTargetError(resolvedDst, err);
      }
      throw err;
    }
    if (!opts.quiet) {
      console.log(`Removed agy-fast from ${resolvedDst}`);
    }
  }

  if (matchingShims.length > 0) {
    const removedByDir = new Map();
    for (const shim of matchingShims) {
      try {
        await fs.unlink(shim.shimPath);
        const list = removedByDir.get(shim.binDir) || [];
        list.push(shim.fileName);
        removedByDir.set(shim.binDir, list);
      } catch (err) {
        if (err?.code !== "ENOENT") {
          throw err;
        }
      }
    }
    if (!opts.quiet) {
      for (const [dir, names] of removedByDir) {
        console.log(`Removed bin shim(s) from ${dir}: ${names.join(", ")}`);
      }
    }
  }
}

function parseMcpConfigTools(rawTools) {
  if (rawTools === null) return null;
  const trimmed = String(rawTools).trim();
  if (!trimmed) {
    throw new Error(
      `Invalid --tools value "${rawTools}". Expected comma-separated tool names from: ${EXPECTED_MCP_TOOLS.join(", ")}.`,
    );
  }
  const parts = trimmed.split(",").map((s) => s.trim());
  if (parts.some((p) => !p)) {
    throw new Error(
      `Invalid --tools value "${rawTools}": empty tool entry in comma-separated list. Valid tools: ${EXPECTED_MCP_TOOLS.join(", ")}.`,
    );
  }
  const invalid = parts.filter((name) => !EXPECTED_MCP_TOOLS.includes(name));
  if (invalid.length > 0) {
    throw new Error(
      `Unknown tool(s) in --tools: ${invalid.join(", ")}. Valid tools: ${EXPECTED_MCP_TOOLS.join(", ")}.`,
    );
  }
  return [...new Set(parts)];
}

async function resolveMcpEntryPosix(opts) {
  const targetMcp = path.join(path.resolve(opts.targetDir), "dist", "mcp-server.mjs");
  const repoMcp = path.join(REPO_ROOT, "dist", "mcp-server.mjs");
  let chosen = targetMcp;
  if (!opts.isCustomTarget && !opts.isProject) {
    if (!(await pathExists(targetMcp)) && (await pathExists(repoMcp))) {
      chosen = repoMcp;
    }
  }
  const exists = await pathExists(chosen);
  return { posix: chosen.split(path.sep).join("/"), exists };
}

function renderMcpConfigSnippet(host, mcpEntryPosix, opts, selectedTools = null) {
  const args = [mcpEntryPosix];
  if (selectedTools !== null) {
    args.push("--tools", selectedTools.join(","));
  }
  if (opts.schemaCompat === "minimal") {
    args.push("--schema-compat=minimal");
  }
  if (host === "antigravity") {
    const serverCfg = {
      command: "node",
      args,
    };
    if (opts.toolLoading !== "lazy") {
      const eagerTools = selectedTools ?? EXPECTED_MCP_TOOLS;
      serverCfg.tools = Object.fromEntries(
        eagerTools.map((name) => [name, { eager: true }]),
      );
    }
    return `${JSON.stringify(
      {
        mcpServers: {
          fast: serverCfg,
        },
      },
      null,
      2,
    )}\n`;
  }
  return `${JSON.stringify(
    {
      mcpServers: {
        "agy-fast": {
          command: "node",
          args,
        },
      },
    },
    null,
    2,
  )}\n`;
}

function escapePosixDoubleQuoted(str) {
  return str.replace(/(["\\$`])/g, "\\$1");
}

function renderGenericRulesTemplate(selectedTools, mcpEntryPosix) {
  const enabled = new Set(selectedTools || EXPECTED_MCP_TOOLS);
  const rows = [];
  if (enabled.has("quick_outline")) {
    rows.push(
      "| Map symbol/section line ranges in unknown large files (>800 lines, or >=3 >300-line files; prefer 5–8 medium/large, more for small/`skeleton`, max 40) | `quick_outline` | `mode: \"skeleton\"` for signatures/APIs without bodies |",
    );
  }
  if (enabled.has("read_slices")) {
    rows.push(
      "| Read multiple <=120-line symbol ranges across files in one call | `read_slices` | Inline cap <=8.8 KB UTF-8 |",
    );
  }
  if (enabled.has("batch_search")) {
    rows.push(
      "| Run >=2 text/regex/symbol/related/glob/fuzzy/read-only git queries (even across repos) | `batch_search` | `pattern` required; `enclosing: true` over high `contextLines` (0..20) |",
    );
  }
  if (enabled.has("apply_edits")) {
    rows.push(
      "| Apply >=2 non-contiguous hunks, multi-file edits, or edit + inline `verify` | `apply_edits` | `create` XOR `hunks`; omit bounds on unique blocks |",
    );
  }
  if (enabled.has("run_checks")) {
    rows.push(
      "| Run >=2 independent non-interactive shell commands concurrently | `run_checks` | Default `compact`; optional `failFast`; shared 150s budget |",
    );
  }

  const bullets = [
    "- **Pass explicit `cwd` when `roots/list` is unavailable**: Provide an absolute workspace `cwd` on tool calls when running in hosts without MCP `roots/list` (or pass explicit full absolute target paths).",
  ];
  if (enabled.has("quick_outline")) {
    bullets.push(
      "- **Outline before reading**: For unknown files >800 lines (or >=3 >300-line files), run `quick_outline` first (prefer 5–8 medium/large files, more for small/`skeleton`, max 40; use `mode: \"skeleton\"` for signatures/APIs without bodies), then fetch targeted ranges.",
    );
  }
  if (enabled.has("read_slices")) {
    bullets.push(
      "- **Use `read_slices` for targeted small ranges**: Prefer `lineRanges: ['path:start-end,s2-e2']` (or `symbols: ['path::sym1,Cls.m']`) for <=150 total lines (max 30 symbols/slices/lineRanges; outlines prefer 5–8 medium/large, max 40); for larger reads, use native ranged file reads instead of bulk-slicing >150 lines (8.8 KB inline cap).",
    );
  }
  if (enabled.has("batch_search")) {
    bullets.push(
      "- **Batch searches & respect schema bounds**: Pack multiple queries into one `batch_search` using per-query `path` (`symbol` for def-first lookup, `related` for imports/tests/co-change, `enclosing: true` over high `contextLines`); `pattern` is always required (e.g., `\"*\"` for `glob`), glob uses `*`/`{a,b}` (no `|`), `contextLines` is `0..20`, and for large `git diff`/`git show` run `--stat` or path-scoped diffs first.",
    );
  }
  if (enabled.has("apply_edits")) {
    bullets.push(
      "- **Safe multi-file edits**: Never call `apply_edits` in read-only plan modes; writes stay inside `cwd` by default (`AGY_FAST_ALLOW_OUTSIDE_CWD=1` to opt out). Use `create` XOR `hunks` per entry; omit `startLine`/`endLine` on unique code blocks (unique drifts `<=50` lines auto-recover); pass `bestEffort: true` when touching >=3 files so one mismatch does not roll back valid edits, pass `diff: true` for compact `+-2`-line diffs when helpful, and keep inline `verify` commands fast (<=45s; `verifyTimeoutSec` max `150`s).",
    );
  }
  if (enabled.has("run_checks")) {
    bullets.push(
      "- **Use `run_checks` for >=2 commands**: Keep single lightweight commands in the native shell (or use `run_checks` when 1 command emits >10 KB noisy logs); default to `outputMode: \"compact\"` (use `\"full\"` only when passing stdout is needed), use `failFast: true` when you want to stop on the first failure, and stay within the shared `150`s MCP budget.",
    );
  }
  if (enabled.has("batch_search") || enabled.has("apply_edits") || enabled.has("run_checks")) {
    bullets.push(
      "- **Inspect saved spill files on demand**: When a truncated output ends with `Full output saved: <path>`, inspect the saved file via targeted ranged reads or `batch_search`.",
    );
  }

  const cliMap = [
    ["batch_search", "search"],
    ["quick_outline", "outline"],
    ["read_slices", "slice"],
    ["apply_edits", "edit"],
    ["run_checks", "check"],
  ];
  const cliSubcmds = cliMap
    .filter(([tool]) => enabled.has(tool))
    .map(([, sub]) => sub);
  if (cliSubcmds.length > 0) {
    const cliNotes = [];
    if (enabled.has("batch_search")) {
      cliNotes.push("put per-query modifiers before each query");
    }
    cliNotes.push("supports `--from-file`/`--file <json>` for JSON payloads");
    bullets.push(
      `- **CLI fallback for subagents/scripts**: Invoke \`node "${escapePosixDoubleQuoted(mcpEntryPosix)}" --cli <${cliSubcmds.join("|")}> ...\` (${cliNotes.join("; ")}).`,
    );
  }

  return [
    "# agy-fast Tool Routing Rules",
    "",
    "Batch independent operations into one `agy-fast` MCP call whenever possible (output hard-capped at <=8.8 KB UTF-8):",
    "",
    "| Task | Preferred Tool | Notes |",
    "| :--- | :--- | :--- |",
    ...rows,
    "",
    "## Guidelines",
    "",
    ...bullets,
    "",
  ].join("\n");
}

function renderSwarmBrief(selectedTools, mcpEntryPosix, platform = process.platform) {
  const enabled = new Set(selectedTools || EXPECTED_MCP_TOOLS);
  const cliMap = [
    ["batch_search", "search"],
    ["quick_outline", "outline"],
    ["read_slices", "slice"],
    ["apply_edits", "edit"],
    ["run_checks", "check"],
  ];
  const cliSubcmds = cliMap
    .filter(([tool]) => enabled.has(tool))
    .map(([, sub]) => sub);
  const entryRef =
    platform === "win32" ? mcpEntryPosix : escapePosixDoubleQuoted(mcpEntryPosix);
  const lines = [
    "## Worker CLI Tooling (agy-fast --cli)",
    "- When MCP tools/rules are not mounted in worker agents, read known ranges in parallel with native file reads and batch multi-op calls via:",
    `  \`node "${entryRef}" --cli <${cliSubcmds.join("|")}> ...\``,
  ];
  if (enabled.has("batch_search")) {
    lines.push(
      "- `search`: `--cli search --path src --text \"foo\" --git \"status --short\"` (per-query modifiers precede the query)",
    );
  }
  if (enabled.has("quick_outline")) {
    lines.push("- `outline`: `--cli outline src/a.ts src/b.ts`");
  }
  if (enabled.has("read_slices")) {
    lines.push(
      "- `slice`: `--cli slice src/a.ts:1-60,90-120` (positional `path:s-e`, NOT `--lineRanges`)",
    );
  }
  if (enabled.has("apply_edits")) {
    const jsonHint =
      platform === "win32"
        ? "inline `--path f --old a --new b`, or UTF-8 JSON via `--from-file` / `--json-b64`; omit `startLine`/`endLine` on unique blocks"
        : "inline `--path f --old a --new b`, or UTF-8 JSON via `--from-file` / `--json` / `--json-b64` / `--stdin`; omit `startLine`/`endLine` on unique blocks";
    lines.push(`- \`edit\`: \`--cli edit --best-effort --from-file edits.json\` (${jsonHint})`);
  }
  if (enabled.has("run_checks")) {
    lines.push(
      "- `check`: `--cli check --compact \"cmd1\" \"cmd2\"` (default `--compact`; `--full` only for exit-0 stdout)",
    );
  }
  return `${lines.join("\n")}\n`;
}

async function runSwarmBrief(opts) {
  if (opts.toolProfile && opts.mcpToolsRaw !== null) {
    throw new Error("Cannot combine --profile and --tools; specify one or the other.");
  }
  const tools = opts.toolProfile
    ? opts.toolProfile === "full"
      ? null
      : [...TOOL_PROFILES[opts.toolProfile]]
    : parseMcpConfigTools(opts.mcpToolsRaw);
  const entry = await resolveMcpEntryPosix(opts);
  if (!entry.exists && !opts.quiet) {
    console.error(
      `Warning: MCP server entrypoint not found at ${entry.posix} (run 'install' or 'npm run build' first).`,
    );
  }
  process.stdout.write(renderSwarmBrief(tools, entry.posix, process.platform));
}

async function runMcpConfig(opts) {
  const host = opts.mcpHost || "mcp-only";
  if (opts.toolProfile && opts.mcpToolsRaw !== null) {
    throw new Error("Cannot combine --profile and --tools; specify one or the other.");
  }
  const tools = opts.toolProfile
    ? opts.toolProfile === "full"
      ? null
      : [...TOOL_PROFILES[opts.toolProfile]]
    : parseMcpConfigTools(opts.mcpToolsRaw);
  if (opts.printRules && opts.mcpHost && !opts.quiet) {
    console.error(`Warning: --host '${opts.mcpHost}' is ignored when --rules is set.`);
  }
  const entry = await resolveMcpEntryPosix(opts);
  if (!entry.exists && !opts.quiet) {
    console.error(
      `Warning: MCP server entrypoint not found at ${entry.posix} (run 'install' or 'npm run build' first).`,
    );
  }
  if (opts.printRules) {
    process.stdout.write(renderGenericRulesTemplate(tools, entry.posix));
    return;
  }
  process.stdout.write(renderMcpConfigSnippet(host, entry.posix, opts, tools));
}

let parsedJsonErrorMode = null;

function wantsJsonErrorFallback(argv) {
  if (parsedJsonErrorMode !== null) return parsedJsonErrorMode;
  const args = argv.slice(2);
  if (!args.includes("--json")) return false;
  const firstCmd = args.find((a) => KNOWN_COMMANDS.has(a));
  return firstCmd === "doctor" || firstCmd === "status" || firstCmd === "config";
}

async function main() {
  if (process.argv[2] === "mcp") {
    const mcpServerPath = path.join(REPO_ROOT, "dist", "mcp-server.mjs");
    if (!(await pathExists(mcpServerPath))) {
      throw new Error(
        `Built MCP server not found at ${mcpServerPath}. Run 'npm run build' first.`,
      );
    }
    process.argv = [process.argv[0], mcpServerPath, ...process.argv.slice(3)];
    await import(pathToFileURL(mcpServerPath).href);
    return;
  }

  const opts = parseArgs(process.argv);
  if (opts.showHelp) {
    printHelp();
    return;
  }

  parsedJsonErrorMode =
    Boolean(opts.json) && ["doctor", "status", "config"].includes(opts.command);
  validateCommandOptions(opts);

  switch (opts.command) {
    case "install":
      await runInstall(opts);
      break;
    case "update":
      await runUpdate(opts);
      break;
    case "config":
      await runConfig(opts);
      break;
    case "mcp-config":
      await runMcpConfig(opts);
      break;
    case "swarm-brief":
      await runSwarmBrief(opts);
      break;
    case "uninstall":
      await runUninstall(opts);
      break;
    case "status":
    case "doctor": {
      const checkIsolated = !opts.isProject && !opts.isCustomTarget && !opts.skipAcp;
      const { ok } = await runDoctor(opts.targetDir, opts.quiet, {
        checkIsolated,
        checkStorage: true,
        checkHygiene: true,
        workspaceDir: process.cwd(),
        binShimDir: opts.binShimDir,
        checkBinShims: true,
        skipBinShims: Boolean(opts.isProject && !opts.binShimDir),
        json: opts.json,
      });
      if (!ok) process.exitCode = 1;
      break;
    }
    default:
      throw new Error(`Unknown command: ${opts.command}. Run with --help for usage.`);
  }
}

function isDirectExecution() {
  const entry = process.argv[1];
  if (!entry) return false;
  const selfPath = fileURLToPath(import.meta.url);
  try {
    return (
      toComparePath(fsSync.realpathSync(entry)) ===
      toComparePath(fsSync.realpathSync(selfPath))
    );
  } catch {
    return toComparePath(path.resolve(entry)) === toComparePath(selfPath);
  }
}

export {
  getDefaultBinShimDirs,
  inspectBinShim,
  isInsideNodeModules,
  parseShimWrapper,
  renderPosixShimWrapper,
  renderWindowsCmdShim,
  writeFileAtomically,
};

if (isDirectExecution()) {
  main().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    if (wantsJsonErrorFallback(process.argv)) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: msg }, null, 2)}\n`);
    }
    console.error(`Error: ${msg}`);
    process.exitCode = 1;
  });
}
