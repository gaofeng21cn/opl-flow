import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

import { isValidServiceTierString } from "./service-tier.mjs";
import { legacyBindingFile } from "./session-management.mjs";

let sqliteMod = null;
try {
  sqliteMod = await import("node:sqlite");
} catch {}

const configRoot = process.env.AGY_CONFIG_DIR || path.join(os.homedir(), ".gemini", "config");
const settingsDir = path.resolve(configRoot, "codex-supervisor");
const settingsFile = path.join(settingsDir, "settings.json");
const defaults = { model: "", effort: "", serviceTier: "", openDesktop: false, ignoredUpdateVersion: "" };
const validSelection = (key, value) => key === "serviceTier" ? isValidServiceTierString(value) : typeof value === "string" && value.length <= 256;
const validSetting = (key, value) => {
  if (key === "openDesktop") return typeof value === "boolean";
  if (key === "ignoredUpdateVersion") return typeof value === "string" && /^(?:(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))?$/.test(value);
  return validSelection(key, value);
};

export function createPreferences(stateDir, secureDirectory, writeAtomic, warn, { management, storeStatus, requireManagementForBinding = false } = {}) {
  const reported = new Set();
  let settingsDirReady = false;
  function checkDirectory(dir) {
    const entry = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (entry && !entry.isDirectory()) throw new Error("设置目录不是普通文件夹");
  }

  function read(file, fallback, valid, { strictIo = false } = {}) {
    try {
      checkDirectory(path.dirname(file));
      const entry = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!entry) return fallback;
      if (!entry.isFile()) throw new Error("设置路径不是普通文件");
      const value = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
      if (!valid(value)) throw new Error("格式无效");
      reported.delete(file);
      return value;
    } catch (err) {
      if (strictIo && err?.code && err.code !== "ENOENT") throw err;
      if (!reported.has(file)) warn(`读取 ${path.basename(file)} 失败，使用默认值：${err.message}`);
      reported.add(file);
      return fallback;
    }
  }
  function checkFile(file) {
    const entry = fs.lstatSync(file, { throwIfNoEntry: false });
    if (entry && !entry.isFile()) throw new Error("设置路径不是普通文件");
  }
  function checkedWrite(file, value) {
    checkDirectory(path.dirname(file));
    checkFile(file);
    writeAtomic(file, value);
  }
  function validRecord(data, allowed, validate) {
    return data !== null && typeof data === "object" && !Array.isArray(data) &&
      Object.entries(data).every(([key, value]) => allowed.includes(key) && validate(key, value));
  }
  const keys = Object.keys(defaults);
  const selectionKeys = ["model", "effort", "serviceTier"];
  const validSettings = data => validRecord(data, keys, validSetting);
  const validSession = data => validRecord(data, selectionKeys, validSelection);

  function settings(options) {
    const stored = read(settingsFile, {}, value => value !== null && typeof value === "object" &&
      !Array.isArray(value) && keys.every(key => !Object.hasOwn(value, key) || validSetting(key, value[key])), options);
    return Object.fromEntries(keys.map(key => [key, stored[key] ?? defaults[key]]));
  }
  async function saveSettings(patch, beforeWrite) {
    if (!validSettings(patch)) throw Object.assign(new Error("设置格式无效"), { statusCode: 400 });
    if (!settingsDirReady) {
      secureDirectory(settingsDir);
      settingsDirReady = true;
    }
    checkDirectory(settingsDir);
    // SQLite releases the writer lock when the process exits. The old settings.lock file is unused.
    const lock = path.join(settingsDir, "settings-writer.sqlite");
    checkFile(lock);
    function write() {
      const merged = { ...settings({ strictIo: true }), ...patch };
      const normalized = beforeWrite?.(merged) ?? merged;
      checkedWrite(settingsFile, normalized);
      return normalized;
    }
    if (!sqliteMod?.DatabaseSync) return write();
    const db = new sqliteMod.DatabaseSync(lock);
    try {
      const deadline = performance.now() + 5000;
      while (true) {
        try {
          db.exec("BEGIN IMMEDIATE");
          break;
        } catch (err) {
          if (err.errcode !== 5 || performance.now() >= deadline) throw err;
          await delay(25);
        }
      }
      return write();
    } finally {
      db.close();
    }
  }

  function stateFile(dir, key) {
    const digest = createHash("sha256").update(JSON.stringify(key)).digest("hex");
    return path.join(stateDir, dir, digest + ".json");
  }
  const binding = owner => legacyBindingFile(stateDir, owner);
  const legacyBound = owner => owner ? read(binding(owner), null, value => typeof value === "string") : null;
  const session = (owner, threadId) => stateFile("session-settings", [owner, threadId]);
  function bound(owner) {
    if (!owner) return null;
    if (requireManagementForBinding && !management) return null;
    const current = management?.getBinding(owner);
    if (!current) return management?.hasKnownStores() ? null : legacyBound(owner);
    const store = storeStatus?.();
    return store?.storeVerified && current.storeKey === store.storeKey && current.storeInstanceId === store.storeInstanceId &&
      current.status === "active" ? current.threadId : null;
  }
  const selection = (owner, threadId) => owner ? read(session(owner, threadId), {}, validSession) : {};
  const hasSelectionFile = (owner, threadId) => Boolean(owner && fs.lstatSync(session(owner, threadId), { throwIfNoEntry: false }));

  // Cross-process SQLite writer lock shared by bridge-daemon and offline Sidecar writes.
  let sessionLockDepth = 0;
  function withSessionLock(fn) {
    if (sessionLockDepth > 0 || !sqliteMod?.DatabaseSync) return fn();
    const lock = path.join(stateDir, "session-writer.sqlite");
    checkDirectory(stateDir);
    if (!fs.existsSync(stateDir)) fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    checkFile(lock);
    const db = new sqliteMod.DatabaseSync(lock, { timeout: 5000 });
    let inTx = false;
    sessionLockDepth += 1;
    try {
      db.exec("BEGIN IMMEDIATE");
      inTx = true;
      const out = fn();
      db.exec("COMMIT");
      inTx = false;
      return out;
    } catch (err) {
      if (inTx) {
        try { db.exec("ROLLBACK"); } catch {}
      }
      throw err;
    } finally {
      sessionLockDepth -= 1;
      try { db.close(); } catch {}
    }
  }

  function bind(owner, threadId) {
    if (!owner) return;
    if (requireManagementForBinding && !management) {
      throw Object.assign(new Error("Session management storage is unavailable"), { statusCode: 503, code: "SESSION_MANAGEMENT_UNAVAILABLE" });
    }
    const store = storeStatus?.();
    if (management && store?.storeVerified) return management.bind(store, owner, threadId);
    const project = () => {
      if (read(binding(owner), null, value => typeof value === "string") !== threadId) checkedWrite(binding(owner), threadId);
    };
    if (management) return management.withLegacyBinding(owner, project);
    return withSessionLock(project);
  }
  function clearBoundIfMatch(owner, threadId, bindingGen, readback, options) {
    const store = storeStatus?.();
    return Boolean(management && store?.storeVerified && management.clearBoundIfMatch(store, owner, threadId, bindingGen, readback, options));
  }
  function saveSelection(owner, threadId, patch, beforeWrite) {
    if (!validSession(patch)) throw Object.assign(new Error("会话设置格式无效"), { statusCode: 400 });
    return withSessionLock(() => {
      const value = { ...selection(owner, threadId), ...patch };
      const normalized = beforeWrite?.(value) ?? value;
      for (const key of selectionKeys) if (!normalized[key]) delete normalized[key];
      checkedWrite(session(owner, threadId), normalized);
      return normalized;
    });
  }

  return { settings, saveSettings, bound, legacyBound, bind, clearBoundIfMatch, selection, hasSelectionFile, saveSelection, withSessionLock };
}

let lastOpened = { threadId: null, at: 0 };
export function openDesktop(threadId) {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR;
  const command = { win32: systemRoot && path.join(systemRoot, "explorer.exe"), darwin: "/usr/bin/open", linux: "xdg-open" }[process.platform];
  const at = Date.now();
  if (!command || (lastOpened.threadId === threadId && at - lastOpened.at < 1500)) return;
  const child = spawn(command, ["codex://threads/" + encodeURIComponent(threadId)], {
    cwd: os.homedir(), detached: true, stdio: "ignore", windowsHide: true,
  });
  child.on("error", err => console.error("无法打开 Codex 桌面", err.message));
  child.unref();
  lastOpened = { threadId, at };
}
