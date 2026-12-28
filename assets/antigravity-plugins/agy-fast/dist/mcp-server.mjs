#!/usr/bin/env node
// agy-fast MCP Stdio Server (bundled zero-dependency ESM)


// src/cli-runner.ts
import { promises as fs13 } from "node:fs";

// src/tools/apply-edits.ts
import { isUtf8 } from "node:buffer";
import { promises as fs8 } from "node:fs";
import path8 from "node:path";

// src/utils/arg-validation.ts
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function describeValueType(value) {
  if (value === null) return "null";
  if (value === void 0) return "undefined";
  if (Array.isArray(value)) return `array (len=${value.length})`;
  if (typeof value === "boolean") return `boolean (${String(value)})`;
  if (typeof value === "number") return `number (${String(value)})`;
  if (typeof value === "string") return `string (len=${value.length})`;
  return typeof value;
}
function parseMaybeJsonArray(value) {
  if (value === void 0) {
    return { ok: false, kind: "missing", detail: "undefined" };
  }
  if (Array.isArray(value)) {
    return { ok: true, value };
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return { ok: false, kind: "wrong_type", detail: "empty string" };
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return { ok: true, value: parsed };
      }
      if (parsed === null || typeof parsed === "boolean") {
        return {
          ok: false,
          kind: "corrupted_literal",
          detail: describeValueType(parsed),
          value: parsed
        };
      }
      return {
        ok: false,
        kind: "invalid_json",
        detail: `decoded to ${describeValueType(parsed)} instead of a JSON array`
      };
    } catch (err) {
      return {
        ok: false,
        kind: "invalid_json",
        detail: err instanceof Error ? err.message : String(err)
      };
    }
  }
  return {
    ok: false,
    kind: "wrong_type",
    detail: describeValueType(value)
  };
}
function parseMaybeStringOrJsonArray(value) {
  const parsed = parseMaybeJsonArray(value);
  if (parsed.ok || parsed.kind === "corrupted_literal" || parsed.kind === "missing") {
    return parsed;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return parsed;
    }
    if (trimmed.startsWith("[") || trimmed.startsWith("{") || trimmed.startsWith("```") || /[\r\n]/.test(trimmed)) {
      return parsed;
    }
    if (parsed.kind === "invalid_json" && parsed.detail.startsWith("decoded to ")) {
      return parsed;
    }
    return { ok: true, value: [trimmed] };
  }
  return parsed;
}
var TOOL_VALIDATION_EXAMPLES = {
  batch_search: '{"queries":[{"type":"text","pattern":"foo","path":"src"}]}',
  apply_edits: '{"edits":[{"path":"src/app.ts","hunks":[{"target":"old","replacement":"new"}]}]}',
  read_slices: '{"outlines":["src/app.ts"],"lineRanges":["src/app.ts:1-60"]}',
  read_slices_line_range: '{"lineRanges":["src/app.ts:1-60"]}',
  read_slices_symbols: '{"symbols":["src/app.ts::main,MyClass.run"]}',
  quick_outline: '{"paths":["src/app.ts"]}',
  run_checks: '{"commands":[{"name":"test","command":"npm test"}]}'
};
function withValidationExample(message, exampleJson) {
  return `${message}
Example: ${exampleJson}`;
}
function formatCorruptedArrayError(options) {
  const details = options.items.slice(0, 8).map(
    (item) => `- ${item.label}: received ${describeValueType(item.value)} instead of ${item.expected ?? "an object"}`
  );
  if (options.items.length > 8) {
    details.push(`- ... (+${options.items.length - 8} more corrupted entries)`);
  }
  return [
    `${options.header}: nested argument serialization corruption detected in call_mcp_tool.`,
    ...details,
    "",
    `Hint: untyped call_mcp_tool Arguments can occasionally collapse nested objects/arrays into booleans, null, or an empty array. Do NOT retry the same ${options.toolName} payload \u2014 ${options.fallbackAdvice}`
  ].join("\n");
}

// src/utils/error-hydrate.ts
import fs3 from "node:fs";
import path3 from "node:path";

// src/utils/fs-utils.ts
import { promises as fs2 } from "node:fs";
import os from "node:os";
import path2 from "node:path";

// src/utils/gitignore.ts
import { promises as fs } from "node:fs";
import path from "node:path";
var IGNORE_FILENAMES = [".gitignore", ".ignore", ".rgignore"];
var NON_GIT_IGNORE_FILENAMES = [".ignore", ".rgignore"];
var MAX_IGNORE_FILE_BYTES = 256 * 1024;
var MAX_IGNORE_PATTERN_LENGTH = 1024;
var MAX_IGNORE_RULES_PER_FILE = 4096;
var DEFAULT_MAX_IGNORE_CACHE_ENTRIES = 4096;
function ignorePriorityForFilename(fileName) {
  if (fileName === ".rgignore") return 2;
  if (fileName === ".ignore") return 1;
  return 0;
}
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
var abortedIgnorePromises = /* @__PURE__ */ new WeakSet();
function isDeadlineExpired(deadline) {
  return deadline !== void 0 && deadline !== null && Date.now() >= deadline;
}
async function runIo(fn, ioOpts) {
  if (isDeadlineExpired(ioOpts?.deadline)) return null;
  if (ioOpts?.runBoundedIo) {
    return ioOpts.runBoundedIo(fn);
  }
  return fn();
}
async function readIgnoreFileSafe(filePath, ioOpts) {
  const res = await runIo(async () => {
    try {
      const st = await fs.stat(filePath);
      if (!st.isFile() || st.size > MAX_IGNORE_FILE_BYTES) {
        return { status: "missing" };
      }
      return { status: "ok", text: await fs.readFile(filePath, "utf8") };
    } catch {
      return { status: "missing" };
    }
  }, ioOpts);
  return res ?? { status: "aborted" };
}
async function resolveGitExcludePaths(gitRoot, ioOpts) {
  const res = await runIo(async () => {
    const dotGit = path.join(gitRoot, ".git");
    try {
      const st = await fs.stat(dotGit);
      if (st.isDirectory()) {
        return [path.join(dotGit, "info", "exclude")];
      }
      if (!st.isFile() || st.size > 8192) return [];
      const ptr = await fs.readFile(dotGit, "utf8");
      const m = /^gitdir:\s*(.+)$/im.exec(ptr.trim());
      if (!m?.[1]) return [];
      const gitDir = path.resolve(gitRoot, m[1].trim());
      const out = [];
      try {
        const commonFile = path.join(gitDir, "commondir");
        const cst = await fs.stat(commonFile);
        if (cst.isFile() && cst.size <= 8192) {
          const commonRel = (await fs.readFile(commonFile, "utf8")).trim();
          if (commonRel) {
            const commonDir = path.resolve(gitDir, commonRel);
            out.push(path.join(commonDir, "info", "exclude"));
          }
        }
      } catch {
      }
      const localExclude = path.join(gitDir, "info", "exclude");
      if (!out.includes(localExclude)) {
        out.push(localExclude);
      }
      return out;
    } catch {
      return [];
    }
  }, ioOpts);
  return res ?? [];
}
async function findGitRoot(startDir, ioOpts) {
  let cur = path.resolve(startDir);
  for (let depth = 0; depth < 64; depth++) {
    if (isDeadlineExpired(ioOpts?.deadline)) return null;
    const found = await runIo(async () => {
      try {
        await fs.stat(path.join(cur, ".git"));
        return true;
      } catch {
        return false;
      }
    }, ioOpts);
    if (found) return cur;
    if (found === null) return null;
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
  return null;
}
async function loadAncestorIgnoreContext(searchRoot, ignoreCacheOrOpts, boundaryRoot) {
  const ioOpts = ignoreCacheOrOpts instanceof Map ? { ignoreCache: ignoreCacheOrOpts } : ignoreCacheOrOpts ?? {};
  const resolved = path.resolve(searchRoot);
  const gitRoot = await findGitRoot(resolved, ioOpts);
  if (gitRoot) {
    const excludePaths = await resolveGitExcludePaths(gitRoot, ioOpts);
    const rules = [];
    for (const excludePath of excludePaths) {
      if (isDeadlineExpired(ioOpts.deadline)) break;
      rules.push(...await loadSingleIgnoreFile(excludePath, "", 0, ioOpts));
    }
    if (gitRoot === resolved) {
      return { rootPrefix: "", rules, inGitRepo: true };
    }
    const relToRoot = path.relative(gitRoot, resolved).split(path.sep).join("/");
    if (!relToRoot || relToRoot === "." || relToRoot.startsWith("..") || path.isAbsolute(relToRoot)) {
      return { rootPrefix: "", rules, inGitRepo: true };
    }
    const segments = relToRoot.split("/");
    let curDir = gitRoot;
    let curRel = "";
    for (let i = 0; i < segments.length; i++) {
      if (isDeadlineExpired(ioOpts.deadline)) break;
      for (const fileName of IGNORE_FILENAMES) {
        if (isDeadlineExpired(ioOpts.deadline)) break;
        const loaded = await loadSingleIgnoreFile(
          path.join(curDir, fileName),
          curRel,
          ignorePriorityForFilename(fileName),
          ioOpts
        );
        rules.push(...loaded);
      }
      curDir = path.join(curDir, segments[i]);
      curRel = curRel ? `${curRel}/${segments[i]}` : segments[i];
    }
    return { rootPrefix: relToRoot, rules, inGitRepo: true };
  }
  if (boundaryRoot) {
    const resolvedBoundary = path.resolve(boundaryRoot);
    const relToBoundary = path.relative(resolvedBoundary, resolved).split(path.sep).join("/");
    if (relToBoundary && relToBoundary !== "." && !relToBoundary.startsWith("..") && !path.isAbsolute(relToBoundary)) {
      const rules = [];
      const segments = relToBoundary.split("/");
      let curDir = resolvedBoundary;
      let curRel = "";
      for (let i = 0; i < segments.length; i++) {
        if (isDeadlineExpired(ioOpts.deadline)) break;
        for (const fileName of NON_GIT_IGNORE_FILENAMES) {
          if (isDeadlineExpired(ioOpts.deadline)) break;
          const loaded = await loadSingleIgnoreFile(
            path.join(curDir, fileName),
            curRel,
            ignorePriorityForFilename(fileName),
            ioOpts
          );
          rules.push(...loaded);
        }
        curDir = path.join(curDir, segments[i]);
        curRel = curRel ? `${curRel}/${segments[i]}` : segments[i];
      }
      return { rootPrefix: relToBoundary, rules, inGitRepo: false };
    }
  }
  return { rootPrefix: "", rules: [], inGitRepo: false };
}
async function loadSingleIgnoreFile(filePath, baseDir, priorityOrCache, ioOptsArg) {
  let priority = 0;
  let ioOpts = ioOptsArg ?? {};
  if (priorityOrCache instanceof Map) {
    ioOpts = { ...ioOpts, ignoreCache: priorityOrCache };
  } else if (typeof priorityOrCache === "number") {
    priority = priorityOrCache;
  }
  const ignoreCache = ioOpts.ignoreCache;
  const maxEntries = ioOpts.maxIgnoreCacheEntries ?? DEFAULT_MAX_IGNORE_CACHE_ENTRIES;
  const cacheKey = `${filePath}\0${baseDir}\0${priority}`;
  while (true) {
    const cached = ignoreCache?.get(cacheKey);
    if (!cached) break;
    const cachedRules = await cached;
    if (!abortedIgnorePromises.has(cached)) {
      return cachedRules;
    }
    if (ignoreCache?.get(cacheKey) === cached) {
      ignoreCache.delete(cacheKey);
    }
    if (isDeadlineExpired(ioOpts.deadline)) return [];
  }
  if (isDeadlineExpired(ioOpts.deadline)) return [];
  let p;
  p = readIgnoreFileSafe(filePath, ioOpts).then((res) => {
    if (res.status === "aborted") {
      abortedIgnorePromises.add(p);
      if (ignoreCache?.get(cacheKey) === p) {
        ignoreCache.delete(cacheKey);
      }
      return [];
    }
    return res.status === "ok" ? parseGitignoreRules(res.text, baseDir, priority) : [];
  });
  if (ignoreCache && ignoreCache.size < maxEntries) {
    ignoreCache.set(cacheKey, p);
  }
  return p;
}
async function loadDirIgnoreRules(dir, baseDir, presentNames, ignoreCacheOrOpts) {
  const ioOpts = ignoreCacheOrOpts instanceof Map ? { ignoreCache: ignoreCacheOrOpts } : ignoreCacheOrOpts ?? {};
  const found = [];
  for (const name of IGNORE_FILENAMES) {
    if (presentNames.has(name)) found.push(name);
  }
  if (found.length === 0 || isDeadlineExpired(ioOpts.deadline)) return [];
  const chunks = await Promise.all(
    found.map(
      (name) => loadSingleIgnoreFile(
        path.join(dir, name),
        baseDir,
        ignorePriorityForFilename(name),
        ioOpts
      )
    )
  );
  return chunks.flat();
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
function expandHome(inputPath) {
  if (inputPath === "~") return os.homedir();
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return path2.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}
function resolvePath(inputPath, baseDir) {
  const expanded = expandHome(inputPath.trim());
  const root = baseDir ? path2.resolve(expandHome(baseDir)) : process.cwd();
  return path2.resolve(root, expanded);
}
function toPosixPath(p) {
  return p.split(path2.sep).join("/");
}
function isLikelyBinary(buf) {
  const limit = Math.min(buf.length, 8192);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}
var NonUtf8FileError = class extends Error {
  detectedEncoding;
  filePath;
  constructor(message, detectedEncoding, filePath) {
    super(message);
    this.name = "NonUtf8FileError";
    this.detectedEncoding = detectedEncoding;
    this.filePath = filePath;
  }
};
var cachedStrictUtf8Decoder;
var cachedStrictGb18030Decoder;
var cachedLossyGb18030Decoder;
function getStrictUtf8Decoder() {
  if (cachedStrictUtf8Decoder === void 0) {
    cachedStrictUtf8Decoder = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true
    });
  }
  return cachedStrictUtf8Decoder;
}
function getStrictGb18030Decoder() {
  if (cachedStrictGb18030Decoder !== void 0) {
    return cachedStrictGb18030Decoder;
  }
  try {
    cachedStrictGb18030Decoder = new TextDecoder("gb18030", { fatal: true });
  } catch {
    cachedStrictGb18030Decoder = null;
  }
  return cachedStrictGb18030Decoder;
}
function getLossyGb18030Decoder() {
  if (cachedLossyGb18030Decoder !== void 0) {
    return cachedLossyGb18030Decoder;
  }
  try {
    cachedLossyGb18030Decoder = new TextDecoder("gb18030");
  } catch {
    cachedLossyGb18030Decoder = null;
  }
  return cachedLossyGb18030Decoder;
}
function tryDecodeGb18030Buffer(buf) {
  const decoder = getStrictGb18030Decoder();
  if (!decoder) return null;
  try {
    const decoded = decoder.decode(buf);
    if (decoded.includes("\0")) return null;
    return decoded;
  } catch {
    return null;
  }
}
function decodeGb18030PrefixLength(buf, byteLength) {
  const clamped = Math.max(0, Math.min(byteLength, buf.length));
  if (clamped === 0) return 0;
  const slice = buf.subarray(0, clamped);
  const decoder = getLossyGb18030Decoder();
  return decoder ? decoder.decode(slice).length : slice.toString("utf8").length;
}
function hasUtf8Bom(buf) {
  return buf.length >= 3 && buf[0] === 239 && buf[1] === 187 && buf[2] === 191;
}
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
var LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
function decodeUtf16Payload(payload, bom, filePath) {
  if (payload.length % 2 !== 0) {
    throw new Error(`Malformed UTF-16 file cannot be read as text: ${filePath} [${bom}]`);
  }
  const le = bom === "UTF-16 LE" ? payload : Buffer.from(payload).swap16();
  const text = le.toString("utf16le");
  if (text.includes("\0")) {
    throw new Error(`Binary file cannot be read as text: ${filePath}`);
  }
  if (LONE_SURROGATE_RE.test(text)) {
    throw new Error(`Malformed UTF-16 file cannot be read as text: ${filePath} [${bom}]`);
  }
  return text;
}
function decodeTextBuffer(buf, options = {}) {
  const label = options.filePath ?? "<buffer>";
  const utf16Bom = detectUtf16Bom(buf);
  if (utf16Bom && !options.decodeUtf16) {
    throw new Error(
      `UTF-16 encoded file is not supported (convert to UTF-8 first): ${label} [${utf16Bom}]`
    );
  }
  if (!utf16Bom && isLikelyBinary(buf)) {
    throw new Error(`Binary file cannot be read as text: ${label}`);
  }
  if (utf16Bom) {
    return {
      content: decodeUtf16Payload(buf.subarray(2), utf16Bom, label),
      encoding: utf16Bom === "UTF-16 LE" ? "utf-16le" : "utf-16be",
      hasBom: false
    };
  }
  const hasBom = hasUtf8Bom(buf);
  const payload = hasBom ? buf.subarray(3) : buf;
  try {
    const content = getStrictUtf8Decoder().decode(payload);
    return { content, encoding: "utf-8", hasBom };
  } catch {
  }
  const gbDecoder = getStrictGb18030Decoder();
  if (!options.allowLegacyEncoding) {
    const detected = tryDecodeGb18030Buffer(buf) !== null ? "gb18030" : null;
    if (detected === "gb18030") {
      throw new NonUtf8FileError(
        `File is not valid UTF-8 (detected gb18030 / legacy encoding; convert to UTF-8 first): ${label}`,
        "gb18030",
        options.filePath
      );
    }
    throw new NonUtf8FileError(
      `File is not valid UTF-8 (convert to UTF-8 first): ${label}`,
      null,
      options.filePath
    );
  }
  if (!gbDecoder) {
    return {
      content: payload.toString("utf8"),
      encoding: "utf-8",
      hasBom
    };
  }
  let decoded;
  try {
    decoded = gbDecoder.decode(buf);
  } catch {
    throw new Error(
      `File is not valid UTF-8 or gb18030 (cannot decode legacy/corrupt bytes): ${label}`
    );
  }
  if (decoded.includes("\0")) {
    throw new Error(`Binary file cannot be read as text: ${label}`);
  }
  return {
    content: decoded,
    encoding: "gb18030",
    hasBom: false
  };
}
async function readTextFile(filePath, maxBytes = 10 * 1024 * 1024, options = {}) {
  const stat = await fs2.stat(filePath);
  if (!stat.isFile()) {
    throw new Error(`Not a regular file: ${filePath}`);
  }
  if (stat.size > maxBytes) {
    throw new Error(
      `File exceeds maximum size (${stat.size} bytes > ${maxBytes} bytes): ${filePath}`
    );
  }
  const buf = await fs2.readFile(filePath);
  const { content: rawContent, encoding, hasBom } = decodeTextBuffer(buf, {
    filePath,
    decodeUtf16: options.decodeUtf16,
    allowLegacyEncoding: options.allowLegacyEncoding
  });
  let crlfCount = 0;
  let lfOnlyCount = 0;
  for (let i = 0; i < rawContent.length; i++) {
    if (rawContent[i] === "\n") {
      if (i > 0 && rawContent[i - 1] === "\r") crlfCount++;
      else lfOnlyCount++;
    }
  }
  const eol = crlfCount > lfOnlyCount ? "\r\n" : "\n";
  const mixedEol = crlfCount > 0 && lfOnlyCount > 0;
  return {
    content: rawContent,
    rawContent,
    encoding,
    eol,
    mixedEol,
    hasBom,
    size: stat.size,
    mode: stat.mode & 4095,
    rawBuffer: buf,
    stat
  };
}
function globToRegExp(pattern) {
  const normalized = pattern.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\*{3,}/g, "**").replace(/(?:\*\*\/)+/g, "**/");
  const re = `^${compileGlobBody(normalized)}$`;
  try {
    return new RegExp(re);
  } catch (err) {
    throw new Error(
      `Invalid glob pattern '${pattern}': ${err instanceof Error ? err.message : String(err)}`
    );
  }
}
function compileGlobBody(normalized) {
  let re = "";
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 3;
        } else {
          re += ".*";
          i += 2;
        }
      } else {
        re += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      re += "[^/]";
      i += 1;
    } else if (ch === "[") {
      const close = findClosingBracket2(normalized, i);
      if (close === -1) {
        re += "\\[";
        i += 1;
      } else {
        let inner = normalized.slice(i + 1, close);
        const negated = inner.startsWith("!") || inner.startsWith("^");
        if (negated) inner = inner.slice(1);
        inner = inner.replace(/\\/g, "\\\\").replace(/\]/g, "\\]");
        re += negated ? `(?!/)[${"^"}${inner}]` : `[${inner}]`;
        i = close + 1;
      }
    } else if (ch === "{") {
      const close = findMatchingBrace(normalized, i);
      if (close === -1) {
        re += "\\{";
        i += 1;
      } else {
        const parts = splitBraceAlternatives(normalized.slice(i + 1, close));
        const sub = parts.map((part) => compileGlobBody(part.replace(/\*{3,}/g, "**").replace(/(?:\*\*\/)+/g, "**/"))).join("|");
        re += `(?:${sub})`;
        i = close + 1;
      }
    } else if (".+^$()|\\".includes(ch)) {
      re += "\\" + ch;
      i += 1;
    } else {
      re += ch;
      i += 1;
    }
  }
  return re;
}
function findClosingBracket2(str, openIdx) {
  let i = openIdx + 1;
  if (i < str.length && (str[i] === "!" || str[i] === "^")) i++;
  if (i < str.length && str[i] === "]") i++;
  for (; i < str.length; i++) {
    if (str[i] === "]") return i;
  }
  return -1;
}
function findMatchingBrace(str, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < str.length; i++) {
    if (str[i] === "[") {
      const close = findClosingBracket2(str, i);
      if (close !== -1) {
        i = close;
        continue;
      }
    }
    if (str[i] === "{") depth++;
    else if (str[i] === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}
function splitBraceAlternatives(inner) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "[") {
      const close = findClosingBracket2(inner, i);
      if (close !== -1) {
        i = close;
        continue;
      }
    }
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    else if (ch === "," && depth === 0) {
      parts.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(inner.slice(start));
  return parts;
}
var DEFAULT_MAX_DIR_CACHE_ENTRIES = 1e4;
var sharedDirCachePermissionDenied = /* @__PURE__ */ new WeakMap();
async function walkFiles(rootDir, options = {}) {
  const resolvedRoot = path2.resolve(rootDir);
  const maxFiles = Math.max(0, Math.trunc(options.maxFiles ?? 5e3));
  const maxDepth = options.maxDepth ?? 32;
  const includeHidden = options.includeHidden ?? false;
  const ignoreDirs = options.ignoreDirs ?? DEFAULT_IGNORE_DIRS;
  const fileFilter = options.fileFilter;
  const dirCache = options.dirCache;
  const respectGitignore = options.respectGitignore ?? false;
  const ignoreCache = options.ignoreCache;
  const ignoreBoundaryRoot = options.ignoreBoundaryRoot;
  const unignoreGitignoreDir = options.unignoreGitignoreDir;
  const maxDirCacheEntries = options.maxDirCacheEntries !== void 0 && Number.isFinite(options.maxDirCacheEntries) && options.maxDirCacheEntries >= 0 ? Math.trunc(options.maxDirCacheEntries) : DEFAULT_MAX_DIR_CACHE_ENTRIES;
  const timeoutMs = options.timeoutMs !== void 0 && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? Math.max(1, Math.trunc(options.timeoutMs)) : null;
  const deadline = timeoutMs !== null ? Date.now() + timeoutMs : null;
  const maxDirs = options.maxDirs !== void 0 && Number.isFinite(options.maxDirs) && options.maxDirs > 0 ? Math.max(1, Math.trunc(options.maxDirs)) : null;
  const files = [];
  let truncated = false;
  let filesTruncated = false;
  let timedOut = false;
  let dirsTruncated = false;
  let permissionDeniedCount = 0;
  let permissionDeniedDirs;
  if (dirCache) {
    let shared = sharedDirCachePermissionDenied.get(dirCache);
    if (!shared) {
      shared = /* @__PURE__ */ new Set();
      sharedDirCachePermissionDenied.set(dirCache, shared);
    }
    permissionDeniedDirs = shared;
  } else {
    permissionDeniedDirs = /* @__PURE__ */ new Set();
  }
  let visitedDirs = 0;
  const MAX_CONCURRENT_READDIRS = 16;
  const DEFAULT_BATCH_SIZE = 8;
  let activeReaddirs = 0;
  const waitQueue = [];
  const drainWaiters = () => {
    while (waitQueue.length > 0) {
      waitQueue.shift()();
    }
  };
  const markTruncated = () => {
    if (truncated) return;
    truncated = true;
    drainWaiters();
  };
  const canStartRead = () => {
    if (truncated) return false;
    if (deadline !== null && Date.now() >= deadline) {
      timedOut = true;
      markTruncated();
      return false;
    }
    return true;
  };
  const stoppedStatus = () => {
    if (filesTruncated) return "stopped";
    if (timedOut) return "timed_out";
    if (dirsTruncated) return "dirs_limit";
    return "stopped";
  };
  const computeBatchSize = () => {
    if (maxDirs === null) return DEFAULT_BATCH_SIZE;
    const remaining = maxDirs - visitedDirs - waitQueue.length;
    return Math.min(
      DEFAULT_BATCH_SIZE,
      Math.max(1, Math.floor(remaining / DEFAULT_BATCH_SIZE))
    );
  };
  const timeoutTimer = timeoutMs !== null ? setTimeout(() => {
    if (!truncated) {
      timedOut = true;
      markTruncated();
    }
  }, timeoutMs) : null;
  timeoutTimer?.unref();
  const wakeNextWaiter = () => {
    if (truncated || maxDirs !== null && visitedDirs >= maxDirs) {
      drainWaiters();
    } else if (activeReaddirs < MAX_CONCURRENT_READDIRS) {
      const next = waitQueue.shift();
      if (next) next();
    }
  };
  const consumeCached = async (dir, cached) => {
    visitedDirs++;
    if (maxDirs !== null && visitedDirs >= maxDirs) {
      drainWaiters();
    }
    const entries = await cached;
    if (entries === null) {
      return permissionDeniedDirs.has(dir) ? { status: "eacces" } : { status: "error" };
    }
    return { status: "scanned", entries };
  };
  const readDirBounded = async (dir) => {
    if (!canStartRead()) return { status: stoppedStatus() };
    if (maxDirs !== null && visitedDirs >= maxDirs) {
      return { status: "dirs_limit" };
    }
    const initialCached = dirCache?.get(dir);
    if (initialCached !== void 0) {
      return consumeCached(dir, initialCached);
    }
    while (activeReaddirs >= MAX_CONCURRENT_READDIRS) {
      await new Promise((resolve) => waitQueue.push(resolve));
      if (!canStartRead()) return { status: stoppedStatus() };
      if (maxDirs !== null && visitedDirs >= maxDirs) {
        return { status: "dirs_limit" };
      }
      const waitedCached = dirCache?.get(dir);
      if (waitedCached !== void 0) {
        const outcomePromise = consumeCached(dir, waitedCached);
        wakeNextWaiter();
        return outcomePromise;
      }
    }
    visitedDirs++;
    if (maxDirs !== null && visitedDirs >= maxDirs) {
      drainWaiters();
    }
    activeReaddirs++;
    try {
      const willCache = Boolean(dirCache && dirCache.size < maxDirCacheEntries);
      let fetchPermDenied = false;
      const fetchPromise = fs2.readdir(dir, { withFileTypes: true }).then((dirents) => {
        const mapped = dirents.map((entry) => ({
          name: entry.name,
          isDirectory: entry.isDirectory(),
          isFile: entry.isFile(),
          isSymbolicLink: entry.isSymbolicLink()
        }));
        mapped.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
        return mapped;
      }).catch((err) => {
        const code = err?.code;
        if (code === "EACCES" || code === "EPERM") {
          fetchPermDenied = true;
          if (willCache) {
            permissionDeniedDirs.add(dir);
          }
        }
        return null;
      });
      if (willCache && dirCache) {
        dirCache.set(dir, fetchPromise);
      }
      const entries = await fetchPromise;
      if (entries === null) {
        return fetchPermDenied || permissionDeniedDirs.has(dir) ? { status: "eacces" } : { status: "error" };
      }
      return { status: "scanned", entries };
    } finally {
      activeReaddirs--;
      wakeNextWaiter();
    }
  };
  const runBoundedIgnoreIo = async (fn) => {
    if (!canStartRead()) return null;
    while (activeReaddirs >= MAX_CONCURRENT_READDIRS) {
      await new Promise((resolve) => waitQueue.push(resolve));
      if (!canStartRead()) return null;
    }
    activeReaddirs++;
    try {
      return await fn();
    } finally {
      activeReaddirs--;
      wakeNextWaiter();
    }
  };
  const ignoreIoOpts = {
    ignoreCache,
    deadline,
    runBoundedIo: runBoundedIgnoreIo
  };
  let gitignoreRootPrefix = "";
  let initialIgnoreMode = "off";
  let initialIgnoreRules = [];
  const scanDir = async (dir, relDir, inheritedRules, ignoreMode) => {
    const readRes = await readDirBounded(dir);
    if (readRes.status !== "scanned") {
      return { status: readRes.status, localFiles: [], subdirs: [], activeRules: inheritedRules };
    }
    if (filesTruncated) {
      return { status: "stopped", localFiles: [], subdirs: [], activeRules: inheritedRules };
    }
    const entries = readRes.entries;
    let activeRules = inheritedRules;
    if (ignoreMode !== "off") {
      const presentIgnoreFiles = /* @__PURE__ */ new Set();
      for (const entry of entries) {
        if (entry.name === ".git") ignoreMode = "all";
        if ((entry.isFile || entry.isSymbolicLink) && (entry.name === ".gitignore" || entry.name === ".ignore" || entry.name === ".rgignore")) {
          presentIgnoreFiles.add(entry.name);
        }
      }
      if (ignoreMode === "non-git") presentIgnoreFiles.delete(".gitignore");
      if (presentIgnoreFiles.size > 0) {
        const dirBase = gitignoreRootPrefix ? relDir ? `${gitignoreRootPrefix}/${relDir}` : gitignoreRootPrefix : relDir;
        const localRules = await loadDirIgnoreRules(dir, dirBase, presentIgnoreFiles, ignoreIoOpts);
        if (!canStartRead()) {
          return { status: stoppedStatus(), localFiles: [], subdirs: [], activeRules };
        }
        if (localRules.length > 0) {
          activeRules = [...inheritedRules, ...localRules];
        }
      }
    }
    const localFiles = [];
    const subdirs = [];
    for (const entry of entries) {
      const name = entry.name;
      if (!includeHidden && name.startsWith(".")) {
        if (!(entry.isDirectory && name === ".agents")) {
          continue;
        }
      }
      const relPosix = relDir ? `${relDir}/${name}` : name;
      if (entry.isDirectory) {
        if (ignoreDirs.has(name)) continue;
        let childMode = ignoreMode;
        if (ignoreMode !== "off" && activeRules.length > 0 && isGitignored(relPosix, true, activeRules, gitignoreRootPrefix)) {
          if (unignoreGitignoreDir?.(name, relPosix)) {
            childMode = "off";
          } else {
            continue;
          }
        }
        subdirs.push({ abs: path2.join(dir, name), rel: relPosix, ignoreMode: childMode });
      } else if (entry.isFile) {
        if (ignoreMode !== "off" && !(fileFilter && options.fileFilterOverridesIgnore) && activeRules.length > 0 && isGitignored(relPosix, false, activeRules, gitignoreRootPrefix)) {
          continue;
        }
        if (fileFilter && !fileFilter(relPosix)) continue;
        localFiles.push(relPosix);
      }
    }
    return { status: "scanned", localFiles, subdirs, activeRules };
  };
  async function visit(dir, relDir, depth, inheritedRules, ignoreMode, prefetched) {
    if (depth > maxDepth) return true;
    if (!prefetched) {
      if (!canStartRead()) return false;
      if (maxDirs !== null && visitedDirs >= maxDirs) {
        dirsTruncated = true;
        markTruncated();
        return false;
      }
    }
    const res = await (prefetched ?? scanDir(dir, relDir, inheritedRules, ignoreMode));
    if (res.status === "dirs_limit") {
      dirsTruncated = true;
      markTruncated();
      return false;
    }
    if (res.status === "timed_out") {
      timedOut = true;
      markTruncated();
      return false;
    }
    if (res.status === "stopped") {
      return false;
    }
    if (res.status === "eacces") {
      permissionDeniedCount++;
      return true;
    }
    if (res.status === "error") {
      return true;
    }
    for (const relPosix of res.localFiles) {
      if (files.length >= maxFiles) {
        filesTruncated = true;
        markTruncated();
        return false;
      }
      files.push(relPosix);
    }
    if (depth >= maxDepth || res.subdirs.length === 0) return true;
    for (let i = 0; i < res.subdirs.length; ) {
      if (!canStartRead()) return false;
      if (maxDirs !== null && visitedDirs >= maxDirs) {
        dirsTruncated = true;
        markTruncated();
        return false;
      }
      const batchSize = computeBatchSize();
      const slice = res.subdirs.slice(i, i + batchSize);
      i += slice.length;
      const prefetches = slice.map(
        (sub) => scanDir(sub.abs, sub.rel, res.activeRules, sub.ignoreMode)
      );
      let completedInSlice = 0;
      try {
        for (let j = 0; j < slice.length; j++) {
          if (filesTruncated) return false;
          const completed = await visit(
            slice[j].abs,
            slice[j].rel,
            depth + 1,
            res.activeRules,
            slice[j].ignoreMode,
            prefetches[j]
          );
          if (!completed) return false;
          completedInSlice = j + 1;
        }
      } catch (err) {
        markTruncated();
        throw err;
      } finally {
        if (completedInSlice < prefetches.length) {
          await Promise.allSettled(prefetches);
        }
      }
    }
    return true;
  }
  try {
    if (respectGitignore) {
      const ancestorCtx = await loadAncestorIgnoreContext(
        resolvedRoot,
        ignoreIoOpts,
        ignoreBoundaryRoot
      );
      if (!canStartRead()) {
        return {
          files,
          truncated,
          ...timedOut ? { timedOut: true } : {},
          ...dirsTruncated ? { dirsTruncated: true } : {},
          ...permissionDeniedCount > 0 ? { permissionDeniedCount } : {}
        };
      }
      gitignoreRootPrefix = ancestorCtx.rootPrefix;
      initialIgnoreMode = options.requireGitForGitignore && !ancestorCtx.inGitRepo ? "non-git" : "all";
      initialIgnoreRules = ancestorCtx.rules;
    }
    await visit(resolvedRoot, "", 0, initialIgnoreRules, initialIgnoreMode);
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
  }
  return {
    files,
    truncated,
    ...timedOut ? { timedOut: true } : {},
    ...dirsTruncated ? { dirsTruncated: true } : {},
    ...permissionDeniedCount > 0 ? { permissionDeniedCount } : {}
  };
}

// src/utils/output-filter.ts
var ANSI_REGEX = (
  // eslint-disable-next-line no-control-regex
  /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])/g
);
function stripAnsi(text) {
  return text.replace(ANSI_REGEX, "");
}
var LINE_ERASE_CSI_RE = /\x1B\[(?:2K|0?K)/;
var LEADING_CLEAR_TO_EOL_RE = /^(?:\x1B\[(?:[0-9;]*m|[01]?G|\?[0-9;]*[hl]))*(?:\x1B\[0?K)+/;
function normalizeTerminalOutput(raw) {
  const rawLines = raw.replace(/\r\n/g, "\n").split("\n");
  const normalizedLines = [];
  for (const rawLine of rawLines) {
    if (rawLine.length === 0) {
      normalizedLines.push("");
      continue;
    }
    const hadLineErase = LINE_ERASE_CSI_RE.test(rawLine);
    let working = rawLine;
    const lastFullErase = working.lastIndexOf("\x1B[2K");
    if (lastFullErase !== -1) {
      working = working.slice(lastFullErase + 4);
    }
    if (!working.includes("\r") && !hadLineErase) {
      normalizedLines.push(stripAnsi(working));
      continue;
    }
    let currentFrame = "";
    const crFrames = working.split("\r");
    for (let idx = 0; idx < crFrames.length; idx++) {
      let seg = crFrames[idx];
      if (idx > 0 && LEADING_CLEAR_TO_EOL_RE.test(seg)) {
        seg = seg.replace(LEADING_CLEAR_TO_EOL_RE, "");
        currentFrame = stripAnsi(seg);
        continue;
      }
      const cleanSeg = stripAnsi(seg);
      if (cleanSeg.length > 0) {
        currentFrame = cleanSeg;
      }
    }
    if (hadLineErase && currentFrame.length === 0) {
      continue;
    }
    normalizedLines.push(currentFrame);
  }
  return normalizedLines.join("\n").trimEnd();
}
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
function sliceUtf8BytesTail(text, maxBytes) {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return "";
  const limit = Math.trunc(maxBytes);
  if (limit <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= limit) return text;
  let bytes = 0;
  let startIndex = text.length;
  for (let i = text.length; i > 0; ) {
    let unitLen = 1;
    let cp;
    const code = text.charCodeAt(i - 1);
    if (i >= 2 && code >= 56320 && code <= 57343 && text.charCodeAt(i - 2) >= 55296 && text.charCodeAt(i - 2) <= 56319) {
      unitLen = 2;
      cp = text.codePointAt(i - 2);
    } else {
      cp = code;
    }
    const chBytes = cp <= 127 ? 1 : cp <= 2047 ? 2 : cp <= 65535 ? 3 : 4;
    if (bytes + chBytes > limit) break;
    bytes += chBytes;
    i -= unitLen;
    startIndex = i;
  }
  return text.slice(startIndex);
}
function truncateHeadTailWithByteNotice(text, maxBytes) {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return "";
  const limit = Math.trunc(maxBytes);
  if (limit <= 0) return "";
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes <= limit) return text;
  if (limit < 120) {
    return truncateWithByteNotice(text, limit);
  }
  const maxMarkerBytes = Buffer.byteLength(
    `
... [truncated: folded ${totalBytes} middle bytes; total ${totalBytes} bytes] ...
`,
    "utf8"
  );
  const contentBytes = limit - maxMarkerBytes;
  if (contentBytes < 40) {
    return truncateWithByteNotice(text, limit);
  }
  const headBudget = Math.max(16, Math.floor(contentBytes * 0.38));
  const tailBudget = Math.max(24, contentBytes - headBudget);
  let head = sliceUtf8Bytes(text, headBudget);
  const lastNewline = head.lastIndexOf("\n");
  if (lastNewline > 0 && Buffer.byteLength(head.slice(0, lastNewline), "utf8") > headBudget * 0.5) {
    head = head.slice(0, lastNewline);
  }
  let tail = sliceUtf8BytesTail(text, tailBudget);
  const firstNewline = tail.indexOf("\n");
  if (firstNewline !== -1 && Buffer.byteLength(tail.slice(firstNewline + 1), "utf8") > tailBudget * 0.5) {
    tail = tail.slice(firstNewline + 1);
  }
  const headBytes = Buffer.byteLength(head, "utf8");
  const tailBytes = Buffer.byteLength(tail, "utf8");
  const omittedBytes = Math.max(1, totalBytes - headBytes - tailBytes);
  const marker = `
... [truncated: folded ${omittedBytes} middle bytes; total ${totalBytes} bytes] ...
`;
  const result = `${head}${marker}${tail}`;
  return Buffer.byteLength(result, "utf8") <= limit ? result : truncateWithByteNotice(result, limit);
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
function sliceSafeCharsTail(text, maxChars) {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return "";
  const limit = Math.trunc(maxChars);
  if (limit <= 0) return "";
  if (text.length <= limit) return text;
  let start = text.length - limit;
  if (start < text.length) {
    const firstCode = text.charCodeAt(start);
    if (firstCode >= 56320 && firstCode <= 57343) {
      start += 1;
    }
  }
  return text.slice(start);
}
function truncateHeadTailWithNotice(text, maxChars) {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return "";
  const limit = Math.trunc(maxChars);
  if (limit <= 0) return "";
  if (text.length <= limit) return text;
  if (limit < 120) {
    return truncateWithNotice(text, limit);
  }
  const maxMarkerLen = `
... [truncated: folded ${text.length} middle chars; total ${text.length} chars] ...
`.length;
  const contentBudget = limit - maxMarkerLen;
  if (contentBudget < 40) {
    return truncateWithNotice(text, limit);
  }
  const headBudget = Math.max(16, Math.floor(contentBudget * 0.38));
  const tailBudget = Math.max(24, contentBudget - headBudget);
  let head = sliceSafeChars(text, headBudget);
  const lastNewline = head.lastIndexOf("\n");
  if (lastNewline > headBudget * 0.5) {
    head = head.slice(0, lastNewline);
  }
  let tail = sliceSafeCharsTail(text, tailBudget);
  const firstNewline = tail.indexOf("\n");
  if (firstNewline !== -1 && tail.length - (firstNewline + 1) > tailBudget * 0.5) {
    tail = tail.slice(firstNewline + 1);
  }
  const omittedChars = Math.max(1, text.length - head.length - tail.length);
  const marker = `
... [truncated: folded ${omittedChars} middle chars; total ${text.length} chars] ...
`;
  const result = `${head}${marker}${tail}`;
  return result.length <= limit ? result : truncateWithNotice(result, limit);
}
function truncateWithNotice(text, maxChars) {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return "";
  const limit = Math.trunc(maxChars);
  if (limit <= 0) return "";
  if (text.length <= limit) return text;
  if (limit < 48) {
    if (limit <= 3) return sliceSafeChars(text, limit);
    return `${sliceSafeChars(text, limit - 3)}...`;
  }
  const maxNoticeLen = `
... [truncated: showed ${text.length} of ${text.length} chars]`.length;
  const cutoff = Math.max(0, limit - maxNoticeLen);
  if (cutoff < 8) {
    return `${sliceSafeChars(text, limit - 3)}...`;
  }
  let slice = sliceSafeChars(text, cutoff);
  const lastNewline = slice.lastIndexOf("\n");
  if (lastNewline > cutoff * 0.6) {
    slice = slice.slice(0, lastNewline);
  }
  const result = `${slice}
... [truncated: showed ${slice.length} of ${text.length} chars]`;
  return result.length <= limit ? result : sliceSafeChars(result, limit);
}
function computeWaterFillBudgets(sizes, totalBudget) {
  if (sizes.length === 0) return [];
  const budgets = new Array(sizes.length).fill(0);
  if (!Number.isFinite(totalBudget) || totalBudget <= 0) return budgets;
  let remainingBudget = Math.trunc(totalBudget);
  if (remainingBudget <= 0) return budgets;
  const order = sizes.map((raw, idx) => ({
    idx,
    size: Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 0
  })).sort((a, b) => a.size - b.size || a.idx - b.idx);
  for (let i = 0; i < order.length; i++) {
    const remainingCount = order.length - i;
    const share = Math.floor(remainingBudget / remainingCount);
    const item = order[i];
    if (item.size <= share) {
      budgets[item.idx] = item.size;
      remainingBudget -= item.size;
    } else {
      for (let j = i; j < order.length; j++) {
        const rem = order.length - j;
        const alloc = Math.floor(remainingBudget / rem);
        budgets[order[j].idx] = alloc;
        remainingBudget -= alloc;
      }
      break;
    }
  }
  return budgets;
}
function fitSectionsToBudget(sections, maxChars, separator = "\n\n", truncateMode = "head") {
  if (sections.length === 0 || !Number.isFinite(maxChars) || maxChars <= 0) return "";
  const truncateChar = truncateMode === "head-tail" ? truncateHeadTailWithNotice : truncateWithNotice;
  const joined = sections.join(separator);
  if (joined.length <= maxChars) return joined;
  const sepTotal = separator.length * (sections.length - 1);
  if (sepTotal >= maxChars) {
    return truncateChar(joined, maxChars);
  }
  const budgets = computeWaterFillBudgets(
    sections.map((s) => s.length),
    maxChars - sepTotal
  );
  const fitted = sections.map((sec, idx) => truncateChar(sec, budgets[idx] ?? 0)).join(separator);
  return fitted.length <= maxChars ? fitted : truncateChar(fitted, maxChars);
}
function fitSectionsToByteBudget(sections, maxChars, maxBytes, separator = "\n\n", truncateMode = "head") {
  const truncateBytes = truncateMode === "head-tail" ? truncateHeadTailWithByteNotice : truncateWithByteNotice;
  const charFitted = fitSectionsToBudget(sections, maxChars, separator, truncateMode);
  if (maxBytes === void 0) {
    return charFitted;
  }
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return "";
  if (Buffer.byteLength(charFitted, "utf8") <= maxBytes) {
    return charFitted;
  }
  const sepBytes = Buffer.byteLength(separator, "utf8") * (sections.length - 1);
  if (sepBytes >= maxBytes) {
    return truncateBytes(charFitted, maxBytes);
  }
  const byteBudgets = computeWaterFillBudgets(
    sections.map((s) => Buffer.byteLength(s, "utf8")),
    maxBytes - sepBytes
  );
  const byteFittedSections = sections.map(
    (sec, idx) => truncateBytes(sec, byteBudgets[idx] ?? 0)
  );
  let fitted = byteFittedSections.join(separator);
  if (fitted.length > maxChars) {
    fitted = fitSectionsToBudget(
      byteFittedSections,
      maxChars,
      separator,
      truncateMode
    );
  }
  return Buffer.byteLength(fitted, "utf8") <= maxBytes ? fitted : truncateBytes(fitted, maxBytes);
}
var ZERO_INDEXED_ENTITY_RE = /\b(?:worker|task|step|job|shard|rank|stage|attempt|node|process|test|check|thread|agent|container|pod|case|suite|phase|index|slot|cpu|gpu|core|port|channel|client|server|host|peer)(?:\s+#?|-)\s*$/i;
var BENIGN_ZERO_COUNT_LEADING_RE = /\b(?:0|no)\s+(?:errors?|warnings?|fail(?:ed|ures?|ing)?)(?:\(s\))?(?=$|[\s,;.)\]|])/gi;
var BENIGN_ZERO_COUNT_TRAILING_RE = /\b(?:errors|error\(s\)|warnings|warning\(s\)|failures|failure\(s\)|failed|failing)\s*(?:(?::|=)\s*0(?=$|\s*(?:$|[,;)\]|]|\.(?!\d)|(?:\b(?:skipped|warnings?|errors?|failures?|total|ignored|pending)\b)))|\(\s*0\s*\))/gi;
function stripBenignZeroCounts(line) {
  const afterLeading = line.replace(
    BENIGN_ZERO_COUNT_LEADING_RE,
    (match, offset, full) => {
      const prefix = full.slice(Math.max(0, offset - 24), offset);
      return ZERO_INDEXED_ENTITY_RE.test(prefix) ? match : " ";
    }
  );
  return afterLeading.replace(BENIGN_ZERO_COUNT_TRAILING_RE, " ");
}
var ERROR_LINE_PATTERN = /(?:\berr!|\b(?:errors?|fail(?:ed|ing|ure|ures)?|exception|traceback|panic|fatal|assertion|syntaxerror|typeerror|referenceerror|zoderror|validationerror|ts\d{4}|e\d{4}|cannot find|not found|unexpected|undefined)\b|^\s*(?:not ok\b|[✖✕✘✗×]\s+\S|●\s+(?!Console\s*$|\((?:SSG|Static|Dynamic|ISR)\)(?:\s|$))\S)|caused by:|application failed to start|compilation error|<<<\s*(?:failure|error)|找不到符号|符号:|位置:)/i;
var ROOT_CAUSE_HEADER_PATTERN = /(?:^\s*(?:description|action):|caused by:|application failed to start|⎯\s*failed tests|compilation error|^={3,}\s*(?:FAILURES|ERRORS)\s*={3,}\s*$)/i;
var PYTEST_ROOT_CAUSE_LINE_PATTERN = /^E\s{2,}(?:assert\b|(?:[A-Za-z_][\w.]*)?(?:Error|Exception)(?:Group)?\b)/;
function isRootCauseHeaderLine(line) {
  return ROOT_CAUSE_HEADER_PATTERN.test(line) || PYTEST_ROOT_CAUSE_LINE_PATTERN.test(line);
}
var FOLD_DANGER_TOKEN_PATTERN = /(?:\berr!|\b(?:errors?|fail(?:ed|ing|ure|ures)?|warns?|warnings?|exceptions?|tracebacks?|panics?|fatals?|assertions?|syntaxerror|typeerror|referenceerror|zoderror|validationerror|ts\d{4}|e\d{4}|cannot find|not found|unexpected|undefined|compilation error|killed|sigkill|sigsegv|sigabrt|oom|out of memory|timed out|timeout|refused|denied|permission|unhandled|mismatched|mismatch)\b|\bexit\s+(?:status|code)\s+[1-9]\d*\b|caused by:|application failed to start|<<<\s*(?:failure|error)|[✖✕✘✗×]\s+|找不到符号|符号:|位置:|错误|失败|异常|警告)/i;
function isErrorLine(line) {
  return ERROR_LINE_PATTERN.test(stripBenignZeroCounts(line));
}
function hasFoldDangerToken(line) {
  const cleaned = stripBenignZeroCounts(line);
  return ERROR_LINE_PATTERN.test(cleaned) || FOLD_DANGER_TOKEN_PATTERN.test(cleaned);
}
var JSON_INFO_LOG_PATTERNS = [
  /^\s*\{"level":(?:10|20|30)\b/,
  /^\s*\{[^}]*"level"\s*:\s*"(?:trace|debug|info)"/i
];
var ALWAYS_NOISE_LINE_PATTERNS = [
  /^\[ERROR\]\s*(?:To see the full stack trace|Re-run Maven using the -X|For more information about the errors|\[Help \d+\]|->\s*\[Help \d+\])/i,
  /^\(node:\d+\)\s*ExperimentalWarning:/,
  /^\(Use `node --trace-warnings/
];
function isFailureNoiseLine(line) {
  if (ALWAYS_NOISE_LINE_PATTERNS.some((re) => re.test(line))) return true;
  if (JSON_INFO_LOG_PATTERNS.some((re) => re.test(line))) {
    return !/"statusCode"\s*:\s*5\d\d|\b(?:error|exception|failed|fatal)\b/i.test(
      stripBenignZeroCounts(line)
    );
  }
  return false;
}
var INVOCATION_BANNER_LINE_PATTERN = /^(?:>\s+\S|\$\s+\S|yarn run v\d|(?:@[\w.-]+\/)?[\w./-]+\s+[A-Za-z][\w.-]*\$\s+\S|•\s+(?:Packages in scope:|Running\s+\S))/i;
var INDIVIDUAL_TEST_LINE_PATTERN = /^(?:test\s+\S+\s+\.\.\.\s+ok\b|---\s+PASS:\s+\S|ok\s+\d+\s+-\s+\S|PASS\s+\S+\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|kt|cs|php|vue|svelte)\b|running\s+\d+\s+tests?$|Ran all test suites\.?$)/i;
var CHECKMARK_TEST_FILE_LINE_PATTERN = /^[✓✔]\s+(?:\|[^|\r\n]+\|\s+)?\S+\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|kt)(?:\s|$)/i;
var CHECKMARK_SUMMARY_ALLOW_PATTERN = /^[✓✔]\s+(?:built(?:\s|$)|build\s+(?:success(?:ful)?|succeeded|completed|finished|passed)\b|compiled\b|bundle\s+created\b|done\s+in\b|finished\b|(?:passed|succeeded|successful)(?:\s+in\s+\d|$|[.!])|all\s+(?:passed|succeeded|successful|ok|done|\d+\s+(?:tests?|specs?|suites?|checks?|files?|builds?|packages?|tasks?)|(?:tests?|specs?|suites?|checks?|files?|builds?|packages?|tasks?))\b|(?:0|no)\s+(?:warnings?|errors?|failures?|failed|issues?)\b|\d+\s+(?:tests?|specs?|suites?|files?|modules?|checks?|tasks?|packages?|passing|passed|warnings?|errors?)\b|(?:tests?|test\s+(?:files?|suites?)|specs?|suites?|checks?|tasks?|lint(?:ing)?|typecheck(?:ing)?|types?|format(?:ting)?|validation|verify|verification)(?:\s+(?:passed|succeeded|successful|completed|ok)\b|:))/i;
var TIMING_BREAKDOWN_LINE_PATTERN = /^Duration[\s:]+\d/i;
var SOURCE_FILE_PROGRESS_PATTERN = /^\S+\.(?:py|[cm]?[jt]sx?|go|rs|rb|java|kt)\s/;
var NODE_TEST_SUMMARY_LINE_PATTERN = /^(?:ℹ|#)\s+(tests|suites|pass|fail|cancelled|skipped|todo|files|duration_ms)\s+(\S.*)$/;
var SUMMARY_LINE_PATTERN = /(?:^(?:\[INFO\]\s*)?(?:ok(?:\s+\S|$)|(?:[✓✔]\s*)?(?:built\b|build success(?:ful)?\b))|\b(?:passed|passing|succeeded|successful|compiled|done in|finished|built in)\b|\b(?:0|no)\s+(?:warnings?|errors?|failures?|failed)\b|\b\d+\s+(?:warnings?|errors?|tests?|specs?|suites?|pass|fail|skipped)\b|\b(?:warnings?|errors?|tests?|specs?|suites?|pass|fail|skipped)[\s:=]+\d+(?![\d.]|\s{0,2}(?:ms|s)\b))/i;
var MONOREPO_PREFIX_PATTERN = /^(?:(?:@[\w.-]+\/)?[A-Za-z0-9.][\w./-]*(?::[A-Za-z][\w.-]*){1,3}|(?:@[\w.-]+\/[\w./-]+|[A-Za-z0-9.][\w.-]*\/[\w./-]+|\.)\s+[A-Za-z][\w.-]*):\s+/;
function stripMonorepoPrefix(line) {
  const match = MONOREPO_PREFIX_PATTERN.exec(line);
  if (!match) return { prefix: "", inner: line };
  const inner = line.slice(match[0].length).trim();
  if (!inner) return { prefix: "", inner: line };
  return { prefix: `${match[0].trimEnd()} `, inner };
}
var PYTEST_VERBOSE_PASS_PATTERN = /^(?:[A-Za-z]:)?[^\s:]+\.py::[^\s\[]+(?:\[(?:[^\[\]\r\n]|\[[^\[\]\r\n]*\])+\])?\s+PASSED(?:\s+\[\s*\d+%\])?$/;
var PYTEST_DOT_PASS_PATTERN = /^\S+\.py\s+\.+(?:\s+\[\s*\d+%\])?$/;
var GREEN_BUILD_OR_PASS_PATTERNS = [
  // Vite / Rollup / esbuild / Webpack / bundler banners & asset size lines
  /^(?:vite|rollup|esbuild|webpack|rspack|parcel|tsup|rolldown)\s+v?\d[\w.-]*\b/i,
  /^transforming(?:\.\.\.|\s*\(\d+\).*|\s+\d+\s+modules?)?$/i,
  /^(?:[✓✔]\s*)?\d+\s+modules?\s+transformed\.?$/i,
  /^(?:rendering chunks|computing (?:gzip|brotli) size|building (?:for |SSR )?production|bundling|minifying|emitting assets)(?:\.{0,3})$/i,
  /^(?:\.\.?\/)?(?:dist|build|out|\.next|\.output|public|assets|lib)\/\S+\s+\d+(?:\.\d+)?\s*(?:B|kB|KB|MB|GB|KiB|MiB|bytes)\b/i,
  /^\S+\.(?:m?js|cjs|css|html|svg|png|woff2?|json|map|wasm)\s+\d+(?:\.\d+)?\s*(?:B|kB|KB|MB|GB|KiB|MiB)(?:\s+[│|]\s*(?:gzip|brotli|map):|\s*$)/i,
  /^(?:[✓✔⚡]\s*)?built\b.*(?:\bin\s{1,4}\d+(?:\.\d+)?\s{0,4}(?:ms|s|m)\b|\(\s{0,4}\d+(?:\.\d+)?\s{0,4}(?:B|KB|kB|MB|GB|KiB|MiB)\s{0,4}\))/i,
  /^(?:[✓✔⚡]\s*)?(?:done in\s+\d+(?:\.\d+)?\s*(?:ms|s|m)\.?|build (?:succeeded|completed|finished)\b|compiled successfully\b|bundle created\b)/i,
  /^(?:asset|chunk|orphan modules|runtime modules|cacheable modules)\s+\S.*\b(?:bytes|KiB|MiB|kB|KB|MB|modules?)\b/i,
  // npm / pnpm / yarn / turbo script & workspace banners
  /^>\s+(?:@[\w.-]+\/)?[\w.-]+@[\w.+-]+(?:\s|$)/,
  /^>\s+(?:vite|tsc|esbuild|rollup|webpack|rspack|tsup|unbuild|next|nuxt|astro|svelte-kit|vitest|jest|mocha|pnpm|npm|yarn|turbo|nx|node|tsx)\b/,
  /^(?:@[\w.-]+\/)?[\w./-]+\s+[A-Za-z][\w.-]*\$\s+\S/,
  /^Scope:\s+\d+\s+of\s+\d+\s+workspace projects\b/i,
  /^Tasks:\s+\d+\s+successful\b/i,
  /^Cached:\s+\d+\s+cached\b/i,
  /^cache hit,\s+replaying logs\b/i,
  /^Time:\s+\d+(?:\.\d+)?\s*(?:ms|s|m)\b/i,
  /^(?:yarn run v\d|•\s+Packages in scope:|•\s+Running\s+\S+\s+in\s+\d+\s+packages)/i,
  // Test pass lines (Vitest / Jest / Mocha / Node / Go / Cargo / TAP / pytest)
  /^[✓✔]\s+\S/,
  /^PASS\s+\S/,
  /^(?:---\s+PASS:\s*|===\s+(?:RUN|PAUSE|CONT)\s+)\S/,
  /^ok\t\S/,
  /^ok\s+\S+\s+(?:\d+(?:\.\d+)?s|\(cached\))/i,
  /^ok\s+\d+\s+-\s+\S/,
  /^test\s+\S+\s+\.\.\.\s+ok\b/,
  /^running\s+\d+\s+tests?$/i,
  PYTEST_VERBOSE_PASS_PATTERN,
  PYTEST_DOT_PASS_PATTERN,
  /^(?:Test Files|Tests|Suites|Snapshots|Start at|Duration|test result:\s{0,4}ok\.)\s.*(?:\bpassed\b|\btotal\b|\b\d+(?:\.\d+)?(?:ms|s)\b|\bok\.)/i,
  // Rust / Go / Gradle / Maven progress (strictly scoped [INFO] whitelist)
  /^(?:Compiling|Checking|Downloading|Downloaded|Updating|Fresh|Locking|Packaging|Documenting|Finished)\s+\S/,
  /^go:\s+downloading\s+\S/,
  /^>\s+Task\s+:[\w:.-]+\s+(?:UP-TO-DATE|FROM-CACHE|NO-SOURCE|SKIPPED)\s*$/,
  /^\[INFO\]\s*(?:---\s+\S|Building\s+\S|Compiling\s+\S|Changes detected|Nothing to compile|Copying\s+\d+|Using\s+'[^']+'\s+encoding|Downloading\b|Downloaded\b|Installing\s+\S|Packaging\s+\S|Tests run:\s*\d+,\s*Failures:\s*0,\s*Errors:\s*0\b|Results:|Running\s+\S|Reactor Summary|BUILD SUCCESS|Total time:|Finished at:|-+\s*$|$)/i
];
var UNAMBIGUOUS_TEST_PASS_PATTERNS = [
  /^[✓✔]\s+(?!built\b|done\b|\d+\s+modules?\s+transformed\b)\S/,
  /^---\s+PASS:\s+\S/,
  /^ok\s+\d+\s+-\s+\S/,
  /^ok\t\S/,
  /^test\s+\S+\s+\.\.\.\s+ok\s*$/,
  /^PASS\s+\S+\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|kt|cs|php|vue|svelte)\b/,
  PYTEST_VERBOSE_PASS_PATTERN,
  PYTEST_DOT_PASS_PATTERN
];
function isUnambiguousTestPassLine(trimmed) {
  if (!trimmed || /[✖✕✘✗×]/.test(trimmed)) return false;
  return UNAMBIGUOUS_TEST_PASS_PATTERNS.some((re) => re.test(trimmed));
}
var MIN_FOLD_RUN_LINES = 4;
var PROTECTED_TAIL_LINES = 15;
function isGreenBuildOrPassLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (isUnambiguousTestPassLine(trimmed)) return true;
  const { prefix, inner } = stripMonorepoPrefix(trimmed);
  if (prefix && isUnambiguousTestPassLine(inner)) return true;
  if (hasFoldDangerToken(trimmed)) return false;
  if (GREEN_BUILD_OR_PASS_PATTERNS.some((re) => re.test(trimmed))) {
    return true;
  }
  if (prefix) {
    if (inner === "Done") return true;
    return GREEN_BUILD_OR_PASS_PATTERNS.some((re) => re.test(inner));
  }
  return false;
}
function formatLastCollapsedPreview(line) {
  const trimmed = line.trim();
  if (trimmed.length <= 120) return trimmed;
  return `${sliceSafeChars(trimmed, 117)}...`;
}
function foldGreenBuildPhaseLines(lines) {
  const foldableEnd = Math.max(0, lines.length - PROTECTED_TAIL_LINES);
  if (foldableEnd < MIN_FOLD_RUN_LINES) {
    return { lines, collapsedLines: 0 };
  }
  const out = [];
  let collapsedLines = 0;
  let i = 0;
  while (i < foldableEnd) {
    if (!isGreenBuildOrPassLine(lines[i])) {
      out.push(lines[i]);
      i++;
      continue;
    }
    const start = i;
    let lastGreen = i;
    let greenCount = 1;
    i++;
    while (i < foldableEnd) {
      const cur = lines[i];
      if (isGreenBuildOrPassLine(cur)) {
        lastGreen = i;
        greenCount++;
        i++;
      } else if (cur.trim() === "") {
        i++;
      } else {
        break;
      }
    }
    if (greenCount >= MIN_FOLD_RUN_LINES) {
      const runLen = lastGreen - start + 1;
      const placeholder = `... (collapsed ${runLen} build/pass lines; last: ${formatLastCollapsedPreview(lines[lastGreen])})`;
      let originalRunChars = runLen - 1;
      for (let j = start; j <= lastGreen; j++) {
        originalRunChars += lines[j].length;
      }
      if (placeholder.length < originalRunChars) {
        out.push(placeholder);
        collapsedLines += runLen;
      } else {
        for (let j = start; j <= lastGreen; j++) {
          out.push(lines[j]);
        }
      }
      i = lastGreen + 1;
    } else {
      for (let j = start; j <= lastGreen; j++) {
        out.push(lines[j]);
      }
      i = lastGreen + 1;
    }
  }
  for (let j = foldableEnd; j < lines.length; j++) {
    out.push(lines[j]);
  }
  return { lines: out, collapsedLines };
}
function formatOmittedLinesMarker(omitted, markTruncated) {
  return markTruncated ? `... [truncated: ${omitted} lines omitted] ...` : `... (${omitted} lines omitted) ...`;
}
function renderSelectedIndices(lines, indices, leadingOmission, markTruncated = false) {
  if (indices.length === 0) return "";
  const out = [];
  if (leadingOmission && indices[0] > 0) {
    out.push(formatOmittedLinesMarker(indices[0], markTruncated));
  }
  let prev = -1;
  for (const idx of indices) {
    if (prev !== -1 && idx > prev + 1) {
      out.push(formatOmittedLinesMarker(idx - prev - 1, markTruncated));
    }
    out.push(lines[idx]);
    prev = idx;
  }
  return out.join("\n");
}
function packTailIndices(lines, candidates, budget, leadingOmission, markTruncated = false) {
  if (candidates.length === 0 || budget <= 0) {
    return { indices: [], text: "" };
  }
  const chosenRev = [];
  let usedChars = 0;
  for (let k = candidates.length - 1; k >= 0; k--) {
    const idx = candidates[k];
    const lineLen = lines[idx].length;
    let add = lineLen;
    if (chosenRev.length > 0) {
      const nextIdx = chosenRev[chosenRev.length - 1];
      if (nextIdx > idx + 1) {
        const gapMarkerLen = formatOmittedLinesMarker(
          nextIdx - idx - 1,
          markTruncated
        ).length;
        add = lineLen + 1 + gapMarkerLen + 1;
      } else {
        add = lineLen + 1;
      }
    }
    const headerLen = leadingOmission && idx > 0 ? formatOmittedLinesMarker(idx, markTruncated).length + 1 : 0;
    if (usedChars + add + headerLen <= budget) {
      chosenRev.push(idx);
      usedChars += add;
    } else {
      break;
    }
  }
  const indices = chosenRev.reverse();
  return {
    indices,
    text: renderSelectedIndices(lines, indices, leadingOmission, markTruncated)
  };
}
function compactSingleOversizedErrorLine(line, lineIdx, limit) {
  const rawPrefix = lineIdx > 0 ? `${formatOmittedLinesMarker(lineIdx, true)}
` : "";
  const prefix = limit - rawPrefix.length >= 40 ? rawPrefix : "";
  const avail = limit - prefix.length;
  if (line.length <= avail) {
    return `${prefix}${line}`;
  }
  const maxFoldedMarker = ` ... [truncated: folded ${line.length} chars] ... `;
  if (avail >= maxFoldedMarker.length + 24) {
    const contentAvail2 = avail - maxFoldedMarker.length;
    const headChars2 = Math.max(8, Math.floor(contentAvail2 * 0.28));
    const tailChars2 = Math.max(16, contentAvail2 - headChars2);
    const head = sliceSafeChars(line, headChars2);
    const tail = sliceSafeCharsTail(line, tailChars2);
    const omitted = Math.max(1, line.length - head.length - tail.length);
    const marker = ` ... [truncated: folded ${omitted} chars] ... `;
    return `${prefix}${head}${marker}${tail}`;
  }
  const joiner = " ... ";
  if (avail <= joiner.length + 2) {
    return `${prefix}${sliceSafeCharsTail(line, avail)}`;
  }
  const contentAvail = avail - joiner.length;
  const headChars = Math.max(1, Math.floor(contentAvail * 0.28));
  const tailChars = Math.max(1, contentAvail - headChars);
  return `${prefix}${sliceSafeChars(line, headChars)}${joiner}${sliceSafeCharsTail(line, tailChars)}`;
}
function compactLongFailureLines(lines, maxChars) {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return "";
  const limit = Math.trunc(maxChars);
  if (limit <= 0) return "";
  const fullText = lines.join("\n");
  if (fullText.length <= limit) return fullText;
  if (limit < 80) {
    if (limit <= 3) return sliceSafeCharsTail(fullText, limit);
    return `...${sliceSafeCharsTail(fullText, limit - 3)}`;
  }
  let firstErrorLineIdx = -1;
  const keepIndices = /* @__PURE__ */ new Set();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    const monoMatch = MONOREPO_PREFIX_PATTERN.exec(trimmed);
    const monoInner = monoMatch ? trimmed.slice(monoMatch[0].length).trim() : "";
    if (isUnambiguousTestPassLine(trimmed) || monoInner.length > 0 && isUnambiguousTestPassLine(monoInner)) {
      continue;
    }
    if (isRootCauseHeaderLine(line)) {
      if (firstErrorLineIdx === -1) firstErrorLineIdx = i;
      const from = Math.max(0, i - 1);
      const to = Math.min(lines.length - 1, i + 8);
      for (let j = from; j <= to; j++) keepIndices.add(j);
    } else if (isErrorLine(line) || monoInner.length > 0 && !/\s/.test(monoMatch[0].trimEnd()) && isErrorLine(monoInner)) {
      if (firstErrorLineIdx === -1) firstErrorLineIdx = i;
      const from = Math.max(0, i - 1);
      const to = Math.min(lines.length - 1, i + 3);
      for (let j = from; j <= to; j++) keepIndices.add(j);
    }
  }
  const tailStart = Math.max(0, lines.length - PROTECTED_TAIL_LINES);
  for (let i = tailStart; i < lines.length; i++) {
    keepIndices.add(i);
  }
  if (firstErrorLineIdx === -1) {
    const allIndices = Array.from({ length: lines.length }, (_, idx) => idx);
    const tailPacked2 = packTailIndices(lines, allIndices, limit, true, true);
    if (tailPacked2.text) return tailPacked2.text;
    return compactSingleOversizedErrorLine(
      lines[lines.length - 1],
      lines.length - 1,
      limit
    );
  }
  const candidateIndices = [...keepIndices].sort((a, b) => a - b);
  const fullCandidatesText = renderSelectedIndices(
    lines,
    candidateIndices,
    true,
    true
  );
  if (fullCandidatesText.length <= limit) {
    return fullCandidatesText;
  }
  const tailOnly = packTailIndices(lines, candidateIndices, limit, true, true);
  if (tailOnly.indices.length > 0 && tailOnly.indices[0] <= firstErrorLineIdx) {
    return tailOnly.text;
  }
  if (firstErrorLineIdx === candidateIndices[candidateIndices.length - 1]) {
    return compactSingleOversizedErrorLine(
      lines[firstErrorLineIdx],
      firstErrorLineIdx,
      limit
    );
  }
  const maxSepLen = `
${formatOmittedLinesMarker(lines.length, true)}
`.length;
  const usableForSplit = Math.max(0, limit - maxSepLen);
  const headBudget = Math.floor(usableForSplit * 0.28);
  const firstPosInCandidates = candidateIndices.indexOf(firstErrorLineIdx);
  const headIndices = [];
  if (headBudget >= 24 && firstPosInCandidates !== -1) {
    const prevIdx = firstErrorLineIdx - 1;
    const leadIfPrev = prevIdx > 0 ? formatOmittedLinesMarker(prevIdx, true).length + 1 : 0;
    const prevLine = prevIdx >= 0 ? lines[prevIdx] : "";
    const firstLine = lines[firstErrorLineIdx];
    if (prevIdx >= 0 && prevLine.length <= Math.floor(headBudget * 0.35) && leadIfPrev + prevLine.length + 1 + firstLine.length <= headBudget) {
      headIndices.push(prevIdx);
    }
    for (let pos = firstPosInCandidates; pos < candidateIndices.length; pos++) {
      const idx = candidateIndices[pos];
      if (headIndices.length > 0 && idx > headIndices[headIndices.length - 1] + 1) {
        break;
      }
      const trial = [...headIndices, idx];
      const rendered = renderSelectedIndices(lines, trial, true, true);
      if (rendered.length <= headBudget) {
        headIndices.push(idx);
      } else {
        break;
      }
    }
  }
  if (headIndices.length === 0) {
    const remainingCandidates2 = candidateIndices.filter((idx) => idx > firstErrorLineIdx);
    const minHeadReserve = Math.max(40, headBudget);
    const maxTailBudget = Math.max(0, limit - minHeadReserve - maxSepLen);
    const tailPacked2 = packTailIndices(
      lines,
      remainingCandidates2,
      maxTailBudget,
      false,
      true
    );
    if (tailPacked2.indices.length > 0) {
      const omitted = tailPacked2.indices[0] - firstErrorLineIdx - 1;
      const sep = omitted > 0 ? `
${formatOmittedLinesMarker(omitted, true)}
` : "\n";
      const availForFirst = limit - tailPacked2.text.length - sep.length;
      if (availForFirst >= 24) {
        const firstRendered = compactSingleOversizedErrorLine(
          lines[firstErrorLineIdx],
          firstErrorLineIdx,
          availForFirst
        );
        const combinedResult = `${firstRendered}${sep}${tailPacked2.text}`;
        return combinedResult.length <= limit ? combinedResult : sliceSafeChars(combinedResult, limit);
      }
    }
    if (remainingCandidates2.length > 0) {
      const lastIdx = remainingCandidates2[remainingCandidates2.length - 1];
      const omitted = lastIdx - firstErrorLineIdx - 1;
      const sep = omitted > 0 ? `
${formatOmittedLinesMarker(omitted, true)}
` : "\n... [truncated: folded middle] ...\n";
      const avail = limit - sep.length;
      if (avail >= 24) {
        const headShare = Math.max(10, Math.floor(avail * 0.28));
        const tailShare = Math.max(14, avail - headShare);
        const headPart = `${sliceSafeChars(lines[firstErrorLineIdx], Math.max(1, headShare - 3))}...`;
        const tailPart = `...${sliceSafeCharsTail(lines[lastIdx], Math.max(1, tailShare - 3))}`;
        const combinedResult = `${headPart}${sep}${tailPart}`;
        return combinedResult.length <= limit ? combinedResult : sliceSafeChars(combinedResult, limit);
      }
    }
    if (tailOnly.text) return tailOnly.text;
    return compactSingleOversizedErrorLine(
      lines[firstErrorLineIdx],
      firstErrorLineIdx,
      limit
    );
  }
  const headText = renderSelectedIndices(lines, headIndices, true, true);
  const headLastIdx = headIndices[headIndices.length - 1];
  const remainingCandidates = candidateIndices.filter((idx) => idx > headLastIdx);
  const tailBudget = Math.max(0, limit - headText.length - maxSepLen);
  const tailPacked = packTailIndices(
    lines,
    remainingCandidates,
    tailBudget,
    false,
    true
  );
  if (tailPacked.indices.length > 0) {
    const omitted = tailPacked.indices[0] - headLastIdx - 1;
    const sep = omitted > 0 ? `
${formatOmittedLinesMarker(omitted, true)}
` : "\n";
    const combinedResult = `${headText}${sep}${tailPacked.text}`;
    return combinedResult.length <= limit ? combinedResult : sliceSafeChars(combinedResult, limit);
  }
  if (remainingCandidates.length > 0 && tailBudget > 6) {
    const lastIdx = remainingCandidates[remainingCandidates.length - 1];
    const omitted = lastIdx - headLastIdx - 1;
    const sep = omitted > 0 ? `
${formatOmittedLinesMarker(omitted, true)}
` : "\n";
    const availTail = limit - headText.length - sep.length;
    if (availTail > 3) {
      const tailSlice = `...${sliceSafeCharsTail(lines[lastIdx], availTail - 3)}`;
      const combinedResult = `${headText}${sep}${tailSlice}`;
      return combinedResult.length <= limit ? combinedResult : sliceSafeChars(combinedResult, limit);
    }
  }
  return headText.length <= limit ? headText : sliceSafeChars(headText, limit);
}
function describeFatalExitCode(exitCode) {
  switch (exitCode) {
    case 137:
      return "exit 137 / SIGKILL - possible OOM";
    case 139:
      return "exit 139 / SIGSEGV - segmentation fault";
    case 134:
      return "exit 134 / SIGABRT - process aborted";
    case 3221225477:
    case -1073741819:
      return "exit 0xC0000005 / STATUS_ACCESS_VIOLATION";
    case 3221225725:
    case -1073741571:
      return "exit 0xC00000FD / STATUS_STACK_OVERFLOW";
    case 3221226505:
    case -1073740791:
      return "exit 0xC0000409 / STATUS_STACK_BUFFER_OVERRUN";
    default:
      return null;
  }
}
function formatExitFailureLabel(exitCode, signal) {
  if (signal) {
    switch (signal) {
      case "SIGKILL":
        return "SIGKILL - possible OOM";
      case "SIGSEGV":
        return "SIGSEGV - segmentation fault";
      case "SIGABRT":
        return "SIGABRT - process aborted";
      case "SIGTERM":
        return "SIGTERM";
      default:
        return String(signal);
    }
  }
  const fatalExit = describeFatalExitCode(exitCode);
  if (fatalExit) return fatalExit;
  return `exit ${exitCode ?? "err"}`;
}
function isInvocationBannerLine(inner) {
  return INVOCATION_BANNER_LINE_PATTERN.test(inner);
}
function isIndividualTestCaseLine(inner) {
  if (INDIVIDUAL_TEST_LINE_PATTERN.test(inner)) return true;
  if (SOURCE_FILE_PROGRESS_PATTERN.test(inner)) return true;
  if (PYTEST_VERBOSE_PASS_PATTERN.test(inner)) return true;
  if (CHECKMARK_TEST_FILE_LINE_PATTERN.test(inner)) return true;
  if (/^[✓✔]\s+/.test(inner)) {
    return !CHECKMARK_SUMMARY_ALLOW_PATTERN.test(inner);
  }
  return false;
}
function formatNodeTestSummaryFields(fields) {
  const parts = [];
  for (const key of ["tests", "pass", "fail"]) {
    const val = fields.get(key);
    if (val !== void 0) parts.push(`${key} ${val}`);
  }
  for (const key of ["skipped", "cancelled", "todo"]) {
    const val = fields.get(key);
    if (val !== void 0 && val !== "0") {
      parts.push(`${key} ${val}`);
    }
  }
  return parts.join(" | ");
}
function collapseNodeTestSummaryBlocks(lines) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const { prefix, inner } = stripMonorepoPrefix(line);
    const firstMatch = NODE_TEST_SUMMARY_LINE_PATTERN.exec(inner);
    if (!firstMatch) {
      out.push({ text: line, isNodeTestSummary: false });
      i++;
      continue;
    }
    const blockStart = i;
    const fields = /* @__PURE__ */ new Map();
    while (i < lines.length) {
      const cur = lines[i];
      const curSplit = stripMonorepoPrefix(cur);
      if (curSplit.prefix !== prefix) break;
      const m = NODE_TEST_SUMMARY_LINE_PATTERN.exec(curSplit.inner);
      if (!m) break;
      const key = m[1];
      if (fields.has(key)) break;
      fields.set(key, m[2].trim());
      i++;
    }
    if (fields.has("tests") && (fields.has("pass") || fields.has("fail"))) {
      const formatted = formatNodeTestSummaryFields(fields);
      out.push({
        text: prefix ? `${prefix}${formatted}` : formatted,
        isNodeTestSummary: true
      });
    } else {
      for (let j = blockStart; j < i; j++) {
        out.push({ text: lines[j], isNodeTestSummary: false });
      }
    }
  }
  return out;
}
function cleanPassSummaryLine(inner) {
  let start = 0;
  while (start < inner.length && inner.charCodeAt(start) === 61) start++;
  let end = inner.length;
  while (end > start && inner.charCodeAt(end - 1) === 61) end--;
  if (start < 3) start = 0;
  if (inner.length - end < 3) end = inner.length;
  const trimmed = inner.slice(start, end).trim();
  return trimmed || inner;
}
var ZERO_TESTS_RAN_PATTERN = /\b(?:ran\s+0\s+tests?|collected\s+0\s+items?|no\s+tests?\s+(?:ran|found|executed)|0\s+tests?\s+ran|test\s+files?\s*:\s*0)\b|^(?:ℹ|#)\s+tests\s+0$/i;
var POSITIVE_TESTS_PASSED_PATTERN = /\b[1-9]\d*\s+(?:passed|passing|tests?\s+passed)\b|^(?:ℹ|#)\s+pass\s+[1-9]\d*$/i;
var NONZERO_SKIPPED_PATTERN = /\b([1-9]\d*)\s+(?:skipped|xfailed|todo)\b|^(?:ℹ|#)\s+(?:skipped|todo)\s+([1-9]\d*)$/i;
var EXIT0_WARNING_LINE_PATTERN = /(?:^|\s)(?:warning(?:\s+TS\d+|\s*\[[^\]]+\]|\s*:)|WARN(?:\s*:|\s*\[)|DeprecationWarning\s*:|Circular\s+dependency\b)/i;
var ZERO_WARNINGS_LINE_PATTERN = /\b0\s+warnings?\b|\bno\s+warnings?\b/i;
var EXIT0_TEST_HEADER_LINE_PATTERN = /^(?:#\s+Subtest:\s|▶\s|===\s+(?:RUN|PAUSE|CONT)\s)/i;
function extractExitZeroSignals(lines, summaryText) {
  let zeroTestsDetected = false;
  let positiveTestsPassed = false;
  let hiddenSkippedCount = 0;
  const warningLines = [];
  for (const line of lines) {
    const { inner } = stripMonorepoPrefix(line);
    if (isInvocationBannerLine(inner)) continue;
    if (EXIT0_TEST_HEADER_LINE_PATTERN.test(inner)) continue;
    if (isUnambiguousTestPassLine(inner) && !CHECKMARK_SUMMARY_ALLOW_PATTERN.test(inner)) {
      continue;
    }
    if (POSITIVE_TESTS_PASSED_PATTERN.test(inner)) {
      positiveTestsPassed = true;
    }
    if (ZERO_TESTS_RAN_PATTERN.test(inner)) {
      zeroTestsDetected = true;
    }
    const skipMatch = NONZERO_SKIPPED_PATTERN.exec(inner);
    if (skipMatch) {
      const n = Number.parseInt(skipMatch[1] || skipMatch[2] || "0", 10);
      if (Number.isFinite(n) && n > hiddenSkippedCount) {
        hiddenSkippedCount = n;
      }
    }
    if (EXIT0_WARNING_LINE_PATTERN.test(inner) && !ZERO_WARNINGS_LINE_PATTERN.test(inner)) {
      warningLines.push(line);
    }
  }
  const visibleSummaryPrefix = summaryText.length > 240 ? sliceSafeChars(summaryText, 240) : summaryText;
  const notes = [];
  if (zeroTestsDetected && !positiveTestsPassed) {
    notes.push("WARNING: 0 tests ran!");
  }
  if (hiddenSkippedCount > 0 && !/\b(?:skipped|xfailed|todo)\b/i.test(visibleSummaryPrefix)) {
    notes.push(`${hiddenSkippedCount} skipped`);
  }
  if (warningLines.length > 0 && !/(?<![:\d])\b[1-9]\d*\s+warnings?\b/i.test(visibleSummaryPrefix) && !(warningLines.length === 1 && EXIT0_WARNING_LINE_PATTERN.test(visibleSummaryPrefix))) {
    const sample = warningLines[0].length > 96 ? `${sliceSafeChars(warningLines[0], 93)}...` : warningLines[0];
    notes.push(
      `${warningLines.length} warning${warningLines.length === 1 ? "" : "s"} (e.g. ${sample})`
    );
  }
  return notes.length > 0 ? notes.join("; ") : null;
}
function summarizePassingOutput(combined) {
  const lines = combined.split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) {
    return { kind: "pass-empty", bodyText: "OK" };
  }
  const finalize = (baseSummary) => {
    const signals = extractExitZeroSignals(lines, baseSummary);
    if (!signals) {
      return { kind: "pass-summary", bodyText: baseSummary };
    }
    return {
      kind: "pass-summary",
      bodyText: `${baseSummary} [${signals}]`,
      passBaseText: baseSummary,
      passSignals: signals
    };
  };
  const nonBannerLines = lines.filter(
    (l) => !isInvocationBannerLine(stripMonorepoPrefix(l).inner)
  );
  if (nonBannerLines.length === 0) {
    const picked2 = lines.length <= 2 ? lines : [lines[lines.length - 1]];
    return finalize(picked2.join(" | "));
  }
  const candidates = collapseNodeTestSummaryBlocks(nonBannerLines);
  const summaryEntries = candidates.filter((c) => {
    if (c.isNodeTestSummary) return true;
    const { inner } = stripMonorepoPrefix(c.text);
    return !TIMING_BREAKDOWN_LINE_PATTERN.test(inner) && !isIndividualTestCaseLine(inner) && SUMMARY_LINE_PATTERN.test(inner);
  });
  if (summaryEntries.length > 0) {
    const last = summaryEntries[summaryEntries.length - 1];
    if (last.isNodeTestSummary) {
      const prev = summaryEntries.length >= 2 ? summaryEntries[summaryEntries.length - 2] : null;
      const picked3 = prev && prev.isNodeTestSummary ? [prev.text, last.text] : [last.text];
      return finalize(picked3.join(" | "));
    }
    const picked2 = summaryEntries.slice(-2).map((entry) => {
      const { prefix, inner } = stripMonorepoPrefix(entry.text);
      const cleaned = cleanPassSummaryLine(inner);
      return prefix ? `${prefix}${cleaned}` : cleaned;
    });
    return finalize(picked2.join(" | "));
  }
  const fallbackLines = candidates.map((c) => c.text);
  const picked = fallbackLines.length <= 2 ? fallbackLines : [fallbackLines[fallbackLines.length - 1]];
  return finalize(picked.join(" | "));
}
function prepareCompactCommandOutput(params) {
  const out = normalizeTerminalOutput(params.stdout);
  const err = normalizeTerminalOutput(params.stderr);
  const combined = [out, err].filter(Boolean).join("\n");
  const rawChars = combined.length;
  const rawLines = combined ? combined.split("\n").length : 0;
  if (params.error) {
    return {
      kind: "error",
      bodyText: `spawn error: ${params.error}`,
      collapsedLines: 0,
      rawLines,
      rawChars
    };
  }
  if (params.timedOut) {
    const tail = getTailLines(combined, 20);
    return {
      kind: "timeout",
      bodyText: tail ? `TIMED OUT
${tail}` : "TIMED OUT (no output)",
      collapsedLines: 0,
      rawLines,
      rawChars
    };
  }
  if (params.exitCode === 0) {
    if (!combined) {
      return {
        kind: "pass-empty",
        bodyText: "OK",
        collapsedLines: 0,
        rawLines: 0,
        rawChars: 0
      };
    }
    const summarized = summarizePassingOutput(combined);
    return {
      kind: summarized.kind,
      bodyText: summarized.bodyText,
      ...summarized.passBaseText !== void 0 ? { passBaseText: summarized.passBaseText } : {},
      ...summarized.passSignals !== void 0 ? { passSignals: summarized.passSignals } : {},
      collapsedLines: 0,
      rawLines,
      rawChars
    };
  }
  if (!combined) {
    const fatalExitLabel = params.signal ? null : describeFatalExitCode(params.exitCode);
    const bodyText = params.signal ? `Terminated by ${formatExitFailureLabel(params.exitCode, params.signal)}` : fatalExitLabel ? `Terminated (${fatalExitLabel})` : `Exited with code ${params.exitCode ?? "unknown"}`;
    return {
      kind: "fail-empty",
      bodyText,
      collapsedLines: 0,
      rawLines: 0,
      rawChars: 0
    };
  }
  const splitLines = combined.split("\n");
  const filteredLines = splitLines.filter((line) => !isFailureNoiseLine(line));
  const cleanedLines = filteredLines.length > 0 ? filteredLines : splitLines;
  const { lines: foldedLines, collapsedLines } = foldGreenBuildPhaseLines(cleanedLines);
  return {
    kind: "fail-lines",
    bodyText: foldedLines.join("\n"),
    foldedLines,
    collapsedLines,
    rawLines,
    rawChars
  };
}
function renderPreparedCompactCommandOutput(prepared, maxChars) {
  if (prepared.kind === "error" || prepared.kind === "fail-empty") {
    const text2 = truncateWithNotice(prepared.bodyText, maxChars);
    return {
      text: text2,
      collapsedLines: 0,
      truncated: text2 !== prepared.bodyText,
      rawLines: prepared.rawLines,
      rawChars: prepared.rawChars
    };
  }
  if (prepared.kind === "timeout") {
    const text2 = truncateHeadTailWithNotice(prepared.bodyText, maxChars);
    return {
      text: text2,
      collapsedLines: 0,
      truncated: text2 !== prepared.bodyText || prepared.rawLines > 20,
      rawLines: prepared.rawLines,
      rawChars: prepared.rawChars
    };
  }
  if (prepared.kind === "pass-empty") {
    const text2 = truncateWithNotice(prepared.bodyText, maxChars);
    return {
      text: text2,
      collapsedLines: 0,
      truncated: text2 !== prepared.bodyText,
      rawLines: 0,
      rawChars: 0
    };
  }
  if (prepared.kind === "pass-summary") {
    const cap = Math.min(maxChars, 320);
    if (prepared.bodyText.length <= cap) {
      return {
        text: prepared.bodyText,
        collapsedLines: 0,
        truncated: false,
        rawLines: prepared.rawLines,
        rawChars: prepared.rawChars
      };
    }
    if (prepared.passSignals && prepared.passBaseText !== void 0) {
      let signalTag = `[${prepared.passSignals}]`;
      const minBaseReserve = Math.min(
        prepared.passBaseText.length,
        Math.max(12, Math.floor(cap * 0.3))
      );
      if (cap >= 20 && signalTag.length + 1 + minBaseReserve > cap) {
        const maxSignalInner = cap - 1 - minBaseReserve - 2;
        if (maxSignalInner >= 8) {
          signalTag = `[${sliceSafeChars(prepared.passSignals, maxSignalInner - 3)}...]`;
        }
      }
      const baseBudget = cap - signalTag.length - 1;
      if (baseBudget >= 8) {
        const basePart = prepared.passBaseText.length <= baseBudget ? prepared.passBaseText : `${sliceSafeChars(prepared.passBaseText, baseBudget - 3)}...`;
        return {
          text: `${basePart} ${signalTag}`,
          collapsedLines: 0,
          truncated: true,
          rawLines: prepared.rawLines,
          rawChars: prepared.rawChars
        };
      }
    }
    const text2 = cap <= 3 ? sliceSafeChars(prepared.bodyText, cap) : `${sliceSafeChars(prepared.bodyText, cap - 3)}...`;
    return {
      text: text2,
      collapsedLines: 0,
      truncated: true,
      rawLines: prepared.rawLines,
      rawChars: prepared.rawChars
    };
  }
  if (prepared.bodyText.length <= maxChars) {
    return {
      text: prepared.bodyText,
      collapsedLines: prepared.collapsedLines,
      truncated: false,
      rawLines: prepared.rawLines,
      rawChars: prepared.rawChars
    };
  }
  const text = compactLongFailureLines(prepared.foldedLines ?? [], maxChars);
  return {
    text,
    collapsedLines: prepared.collapsedLines,
    truncated: true,
    rawLines: prepared.rawLines,
    rawChars: prepared.rawChars
  };
}
function getTailLines(text, count) {
  if (!text) return "";
  const lines = text.split("\n");
  return lines.slice(-count).join("\n");
}

// src/utils/error-hydrate.ts
var MAX_SOURCE_FILE_BYTES = 512 * 1024;
var MAX_SOURCE_LINE_CHARS = 160;
var MIN_HYDRATE_BUDGET = 120;
var MAX_PROBES = 30;
var PAREN_DIAG_RE = /^\s*(?:[-*]\s+)?((?:[A-Za-z]:[\\/])?[^():\r\n]+?)\((\d+)(?:,\d+)?\)\s*:\s*(?:fatal\s+)?(error|warning)\b/i;
var COLON_ERR_RE = /^\s*(?:[-*]\s+)?((?:[A-Za-z]:[\\/])?[^:\r\n]+?):(\d+)(?::(\d+))?(?::|\s+-\s+)\s*(.+)$/;
var PY_TRACE_RE = /^\s*File\s+"([^"\r\n]+)",\s*line\s+(\d+)\b/;
var PY_TRACE_HEADER_RE = /^\s*Traceback\s+\(most recent call last\):/i;
var OMISSION_MARKER_RE = /^\.\.\.\s+(?:\[truncated:|\()/;
function hasExistingCodeFrames(text) {
  if (/^\s*(?:>\s*)?\d+\s*\|\s/m.test(text)) return true;
  if (/^\s*-->\s+\S+:\d+:\d+/m.test(text) && /^\s*\d*\s*\|/m.test(text)) return true;
  if (/^\s*\d+\s{2,}\S.*\r?\n\s+~{2,}\s*$/m.test(text)) return true;
  return false;
}
function isInsideDir(targetPath, rootDir) {
  const rel = path3.relative(rootDir, targetPath);
  if (!rel) return false;
  return rel !== ".." && !rel.startsWith(`..${path3.sep}`) && !path3.isAbsolute(rel);
}
function isSensitiveFile(filePath) {
  const base = path3.basename(filePath).toLowerCase();
  if (!base) return false;
  if (base === ".env" || base.startsWith(".env.") || base === ".npmrc" || base === ".netrc" || base.startsWith("id_rsa") || base.startsWith("id_ed25519")) {
    return true;
  }
  return base.endsWith(".pem") || base.endsWith(".key") || base.endsWith(".p12") || base.endsWith(".pfx");
}
function parseValidCandidate(rawPath, rawLine, severity) {
  const cleanedPath = rawPath.trim();
  if (!cleanedPath || cleanedPath.includes("://") || cleanedPath.includes("\0") || cleanedPath.startsWith("-")) {
    return null;
  }
  const lineNum = Number.parseInt(rawLine, 10);
  if (!Number.isSafeInteger(lineNum) || lineNum < 1) return null;
  return { rawPath: cleanedPath, line: lineNum, severity };
}
function extractCandidateSites(failureText) {
  const errorCandidates = [];
  const warningCandidates = [];
  const pendingPyFrames = [];
  const lines = failureText.split(/\r?\n/);
  const flushPyFrames = () => {
    for (let k = pendingPyFrames.length - 1; k >= 0; k--) {
      errorCandidates.push(pendingPyFrames[k]);
    }
    pendingPyFrames.length = 0;
  };
  for (const line of lines) {
    if (!line.trim()) continue;
    if (PY_TRACE_HEADER_RE.test(line)) {
      flushPyFrames();
      continue;
    }
    const pyMatch = PY_TRACE_RE.exec(line);
    if (pyMatch) {
      const cand = parseValidCandidate(pyMatch[1], pyMatch[2], "error");
      if (cand) pendingPyFrames.push(cand);
      continue;
    }
    const parenMatch = PAREN_DIAG_RE.exec(line);
    if (parenMatch) {
      flushPyFrames();
      const severity = parenMatch[3].toLowerCase() === "warning" ? "warning" : "error";
      const cand = parseValidCandidate(parenMatch[1], parenMatch[2], severity);
      if (cand) {
        (severity === "error" ? errorCandidates : warningCandidates).push(cand);
      }
      continue;
    }
    const colonMatch = COLON_ERR_RE.exec(line);
    if (colonMatch) {
      const candidatePath = colonMatch[1].trim();
      const hasCol = colonMatch[3] !== void 0;
      const msg = colonMatch[4].trim();
      const isErrorMsg = /^(?:(?:fatal|syntax|type|runtime|parse|compile|build)\s+)?error\b/i.test(msg) || /^(?:TS\d{4}|[EF]\d{3,4})\b/.test(msg);
      const isWarningMsg = !isErrorMsg && (/^warning\b/i.test(msg) || /^W\d{3,4}\b/.test(msg));
      const isGoError = !isErrorMsg && !isWarningMsg && hasCol && /\.go$/i.test(candidatePath);
      if (isErrorMsg || isWarningMsg || isGoError) {
        flushPyFrames();
        const severity = isWarningMsg ? "warning" : "error";
        const cand = parseValidCandidate(candidatePath, colonMatch[2], severity);
        if (cand) {
          (severity === "error" ? errorCandidates : warningCandidates).push(cand);
        }
        continue;
      }
    }
    if (pendingPyFrames.length > 0 && !/^\s/.test(line) && !OMISSION_MARKER_RE.test(line)) {
      flushPyFrames();
    }
  }
  flushPyFrames();
  return errorCandidates.concat(warningCandidates);
}
function formatSnippet(relPath, lines, targetLine, radius) {
  const start = Math.max(1, targetLine - radius);
  const end = Math.min(lines.length, targetLine + radius);
  const width = String(end).length;
  const out = [`@ ${relPath}:${start}-${end}`];
  for (let ln = start; ln <= end; ln++) {
    const marker = ln === targetLine ? "> " : "  ";
    const num = String(ln).padStart(width, " ");
    let content = lines[ln - 1] ?? "";
    if (content.length > MAX_SOURCE_LINE_CHARS) {
      content = `${sliceSafeChars(content, MAX_SOURCE_LINE_CHARS - 3)}...`;
    }
    out.push(`${marker}${num}: ${content}`);
  }
  return out.join("\n");
}
function hydrateErrorContext(failureText, options) {
  if (!failureText || !options?.cwd) return null;
  if (!Number.isFinite(options.maxExtraChars)) return null;
  const charCap = Math.trunc(options.maxExtraChars);
  if (charCap < MIN_HYDRATE_BUDGET) return null;
  const byteCap = options.maxExtraBytes !== void 0 && Number.isFinite(options.maxExtraBytes) ? Math.trunc(options.maxExtraBytes) : Number.POSITIVE_INFINITY;
  if (byteCap < MIN_HYDRATE_BUDGET) return null;
  const cleanText = failureText.includes("\x1B") ? stripAnsi(failureText) : failureText;
  if (hasExistingCodeFrames(cleanText)) return null;
  const maxSites = Math.max(1, Math.min(10, Math.trunc(options.maxSites ?? 3)));
  const radius = Math.max(0, Math.min(5, Math.trunc(options.contextRadius ?? 2)));
  const cwdAbs = path3.resolve(options.cwd);
  let cwdReal;
  try {
    cwdReal = fs3.realpathSync(cwdAbs);
  } catch {
    return null;
  }
  const candidates = extractCandidateSites(cleanText);
  if (candidates.length === 0) return null;
  const realPathCache = /* @__PURE__ */ new Map();
  const fileLinesCache = /* @__PURE__ */ new Map();
  const seenKeys = /* @__PURE__ */ new Set();
  const resolvedSites = [];
  let unmatchedProbes = 0;
  for (const cand of candidates) {
    if (resolvedSites.length >= maxSites) break;
    const candidateAbs = path3.resolve(cwdAbs, cand.rawPath);
    if (!isInsideDir(candidateAbs, cwdAbs) && !isInsideDir(candidateAbs, cwdReal)) {
      continue;
    }
    if (isSensitiveFile(candidateAbs)) {
      continue;
    }
    let realPath = realPathCache.get(candidateAbs);
    let isNewRealPath = false;
    if (realPath === void 0) {
      if (unmatchedProbes >= MAX_PROBES) break;
      isNewRealPath = true;
      try {
        const resolved = fs3.realpathSync(candidateAbs);
        if (!isInsideDir(resolved, cwdReal) || isSensitiveFile(resolved)) {
          realPath = null;
          unmatchedProbes++;
        } else {
          realPath = resolved;
        }
      } catch {
        realPath = null;
        unmatchedProbes++;
      }
      realPathCache.set(candidateAbs, realPath);
    }
    if (!realPath) continue;
    const dedupeKey = `${realPath}:${cand.line}`;
    if (seenKeys.has(dedupeKey)) continue;
    let fileLines = fileLinesCache.get(realPath);
    let isNewlyLoadedFile = false;
    if (fileLines === void 0) {
      if (unmatchedProbes >= MAX_PROBES) break;
      isNewlyLoadedFile = true;
      try {
        const stat = fs3.statSync(realPath);
        if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_SOURCE_FILE_BYTES) {
          fileLines = null;
        } else {
          const buf = fs3.readFileSync(realPath);
          if (buf.includes(0) || detectUtf16Bom(buf)) {
            fileLines = null;
          } else {
            const text = (hasUtf8Bom(buf) ? buf.subarray(3) : buf).toString("utf8").replace(/\r\n/g, "\n");
            fileLines = (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
          }
        }
      } catch {
        fileLines = null;
      }
      fileLinesCache.set(realPath, fileLines);
    }
    if (!fileLines || cand.line < 1 || cand.line > fileLines.length) {
      if (isNewRealPath || isNewlyLoadedFile) unmatchedProbes++;
      continue;
    }
    seenKeys.add(dedupeKey);
    resolvedSites.push({
      relPath: toPosixPath(path3.relative(cwdReal, realPath)),
      lines: fileLines,
      line: cand.line
    });
  }
  if (resolvedSites.length === 0) return null;
  const prefix = "Source context:\n";
  const accepted = [];
  for (const site of resolvedSites) {
    const radii = accepted.length === 0 ? [radius, Math.min(1, radius), 0] : [radius];
    let fitted = null;
    for (const r of radii) {
      const snippet = formatSnippet(site.relPath, site.lines, site.line, r);
      const nextText = `${prefix}${accepted.concat(snippet).join("\n")}`;
      if (nextText.length <= charCap && Buffer.byteLength(nextText, "utf8") <= byteCap) {
        fitted = snippet;
        break;
      }
    }
    if (fitted) {
      accepted.push(fitted);
    }
  }
  if (accepted.length === 0) return null;
  const output = `${prefix}${accepted.join("\n")}`;
  if (output.length > charCap || Buffer.byteLength(output, "utf8") > byteCap) {
    return null;
  }
  return output;
}

// src/utils/exec-utils.ts
import { spawn, spawnSync } from "node:child_process";
import fs4 from "node:fs";
import os2 from "node:os";
import path4 from "node:path";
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
      bin: path4.join(systemRoot, "System32", name),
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
function terminateActiveChildren() {
  for (const [pid, detached] of [...activeChildTrees.entries()]) {
    activeChildTrees.delete(pid);
    if (process.platform === "win32") {
      try {
        const { bin: taskkillBin, cwd } = getWindowsSystem32Binary("taskkill.exe");
        const killer = spawn(taskkillBin, ["/PID", String(pid), "/T", "/F"], {
          cwd,
          stdio: "ignore",
          windowsHide: true
        });
        killer.on("error", () => {
          try {
            process.kill(pid, "SIGTERM");
          } catch {
          }
        });
        killer.unref();
      } catch {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
        }
      }
      continue;
    }
    try {
      process.kill(detached ? -pid : pid, "SIGTERM");
    } catch {
    }
  }
}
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
var WINDOWS_PS_DOUBLE_QUOTABLE_VAR_RE = /(?<![\\`])(?:\$env:[A-Za-z_][A-Za-z0-9_]*|\$(?:LASTEXITCODE|PSVersionTable|PSScriptRoot|PROFILE)\b)/i;
var WINDOWS_PS_UNQUOTED_SYNTAX_RE = /(?<![\\`])\$(?:HOME|PWD|null|true|false|_)\b|\$\([^)]|@\(|(?:^|[;\r\n])\s*\$[A-Za-z_][A-Za-z0-9_]*\s*=/im;
var WINDOWS_PS_CMDLET_RE = /(?:^|[;|&({\r\n]\s*)(?:Get|Set|New|Remove|Test|Select|Where|ForEach|Sort|Group|Measure|Compare|ConvertTo|ConvertFrom|Export|Import|Invoke|Start|Stop|Restart|Wait|Read|Write|Out|Format|Resolve|Join|Split|Copy|Move|Rename|Clear|Add|Push|Pop|Enable|Disable)-[A-Z][A-Za-z0-9]*\b(?!-)/;
var WINDOWS_CMD_ENV_VAR_RE = /%[A-Za-z_][A-Za-z0-9_()]*%/;
var WINDOWS_CMD_UNQUOTED_SYNTAX_RE = /(?:^|[;&|(\r\n])\s*@?(?:set\s+(?:\/[ap]\s+|[A-Za-z_][A-Za-z0-9_]*=)|(?:setlocal|endlocal|rem|call|goto)\b(?!-)|::|(?:cd|chdir)\s+\/d\b|if\s+(?:\/i\s+(?:not\s+)?|(?:not\s+)?(?:errorlevel\s+\d|exist\s|defined\s|cmdextversion\s+\d|[^(\r\n;&|]*==))|for\s+(?:\/[dflr]\b|%%?[A-Za-z]\s+in\b))|(?<![\\`])(?:>>?|<)\s*nul(?=$|[\s;&|)])/i;
var WINDOWS_CMD_QUOTED_SET_AT_POS_RE = /^@?set[ \t]+(?:\/[ap][ \t]+)?"[A-Za-z_][A-Za-z0-9_]*=/i;
var WINDOWS_PS51_CHAIN_OPERATOR_RE = /&&|\|\|/;
var EXPLICIT_POWERSHELL_INVOCATION_RE = /^\s*(?:["']?)(?:pwsh|powershell)(?:\.exe)?(?:["']?)(?:\s|$)/i;
var PS_NON_INVOCATION_TAIL_RE = /^(?:[|;&+}=),*?]|(?:[1-6*])?>|-(?:c|i)?(?:eq|ne|gt|ge|lt|le|like|notlike|match|notmatch|replace|split|join|in|notin|contains|notcontains|is|isnot|as|and|or|xor|shl|shr|band|bor|bxor)\b|-f\b|$)/i;
var PS_UTF8_PREFIX = "try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}; $OutputEncoding = [System.Text.UTF8Encoding]::new($false);";
var WINDOWS_PS_WRAPPER_BIN_RE = /^(?:"(?:pwsh|powershell)(?:\.exe)?"|'(?:pwsh|powershell)(?:\.exe)?'|(?:pwsh|powershell)(?:\.exe)?)(?=\s)/i;
function isPowerShellFlagPrefix(flag, canonicalLower, minLength) {
  const lower = flag.toLowerCase();
  return lower.length >= minLength && canonicalLower.startsWith(lower);
}
function isNoLogoFlag(flag) {
  return isPowerShellFlagPrefix(flag, "-nologo", 4);
}
function isNoProfileFlag(flag) {
  return isPowerShellFlagPrefix(flag, "-noprofile", 4);
}
function isNonInteractiveFlag(flag) {
  return isPowerShellFlagPrefix(flag, "-noninteractive", 5);
}
function isBenignWindowsPowerShellFlag(flag) {
  return isNoLogoFlag(flag) || isNoProfileFlag(flag) || isNonInteractiveFlag(flag);
}
function isExecutionPolicyFlag(flag) {
  const lower = flag.toLowerCase();
  return lower === "-ep" || isPowerShellFlagPrefix(flag, "-executionpolicy", 3);
}
function mergeWindowsPowerShellFlags(extraFlags) {
  const merged = [...extraFlags];
  let hasNoLogo = false;
  let hasNoProfile = false;
  let hasNonInteractive = false;
  for (let i = 0; i < extraFlags.length; i++) {
    const flag = extraFlags[i];
    if (isExecutionPolicyFlag(flag)) {
      i++;
      continue;
    }
    if (isNoLogoFlag(flag)) hasNoLogo = true;
    else if (isNoProfileFlag(flag)) hasNoProfile = true;
    else if (isNonInteractiveFlag(flag)) hasNonInteractive = true;
  }
  if (!hasNoLogo) merged.push("-NoLogo");
  if (!hasNoProfile) merged.push("-NoProfile");
  if (!hasNonInteractive) merged.push("-NonInteractive");
  return merged;
}
var WINDOWS_UNWRAP_SAFE_BINS = /* @__PURE__ */ new Set([
  "git",
  "rg",
  "node",
  "npm",
  "npx",
  "pnpm",
  "yarn",
  "bun",
  "deno",
  "python",
  "python3",
  "py",
  "pip",
  "pip3",
  "pytest",
  "uv",
  "ruff",
  "mypy",
  "flake8",
  "black",
  "go",
  "cargo",
  "rustc",
  "rustup",
  "java",
  "javac",
  "mvn",
  "gradle",
  "tsc",
  "tsx",
  "eslint",
  "prettier",
  "vitest",
  "jest",
  "biome",
  "dotnet",
  "cmake",
  "make",
  "ninja",
  "gcc",
  "g++",
  "clang",
  "gh",
  "docker",
  "kubectl",
  "terraform",
  "agy"
]);
var WINDOWS_UNWRAP_FORBIDDEN_META_RE = /[|;&><`$(){}@%!^*\r\n'#,?\[\]~\x00-\x08\x0b\x0c\x0e-\x1f\u0085\u00a0\u2013-\u2015\u2018-\u201f\u2028\u2029\u3000]/;
function hasSafeBalancedDoubleQuotes(text) {
  if (/\\+"/.test(text)) return false;
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '"') count++;
  }
  return count % 2 === 0;
}
function unwrapTrivialWindowsPowerShellCommand(command) {
  const trimmed = command.trim();
  const binMatch = WINDOWS_PS_WRAPPER_BIN_RE.exec(trimmed);
  if (!binMatch) return command;
  let rest = trimmed.slice(binMatch[0].length);
  let sawCommandFlag = false;
  while (true) {
    rest = rest.trimStart();
    if (!rest) return command;
    const tokMatch = /^(\S+)/.exec(rest);
    if (!tokMatch) return command;
    const tok = tokMatch[1];
    const lower = tok.toLowerCase();
    rest = rest.slice(tok.length);
    if (lower === "-command" || lower === "-c") {
      if (!/^\s/.test(rest)) return command;
      sawCommandFlag = true;
      break;
    }
    if (!isBenignWindowsPowerShellFlag(tok)) {
      return command;
    }
  }
  if (!sawCommandFlag) return command;
  const payload = rest.trim();
  if (!payload) return command;
  let inner;
  if (payload[0] === '"' || payload[0] === "'") {
    const quote = payload[0];
    if (payload.length < 2 || payload.indexOf(quote, 1) !== payload.length - 1) {
      return command;
    }
    const rawInner = payload.slice(1, -1);
    if (quote === '"' && rawInner.endsWith("\\")) {
      return command;
    }
    inner = rawInner.trim();
    if (quote === "'" && inner.includes('"') && !hasSafeBalancedDoubleQuotes(inner)) {
      return command;
    }
  } else {
    if (/^[-&./\\]/.test(payload)) return command;
    if (payload.includes('"') && !hasSafeBalancedDoubleQuotes(payload)) {
      return command;
    }
    inner = payload;
  }
  if (!inner || WINDOWS_UNWRAP_FORBIDDEN_META_RE.test(inner)) {
    return command;
  }
  const firstTok = /^(\S+)/.exec(inner)?.[1];
  if (!firstTok || !/^[A-Za-z0-9_+.-]+$/.test(firstTok)) {
    return command;
  }
  const baseBin = firstTok.toLowerCase().replace(/\.(?:exe|cmd|bat)$/, "");
  if (!WINDOWS_UNWRAP_SAFE_BINS.has(baseBin)) {
    return command;
  }
  if (needsPowerShellOnWindows(inner)) {
    return command;
  }
  return inner;
}
function isPowerShellBacktickDoubleQuoteEscape(command, backtickIdx, sawTemplateBacktick) {
  if (sawTemplateBacktick || command[backtickIdx + 1] !== '"') {
    return false;
  }
  const nextNl = command.indexOf("\n", backtickIdx + 2);
  const nextCr = command.indexOf("\r", backtickIdx + 2);
  const lineEnd = nextNl === -1 ? nextCr === -1 ? command.length : nextCr : nextCr === -1 ? nextNl : Math.min(nextNl, nextCr);
  const nextQuote = command.indexOf('"', backtickIdx + 2);
  return nextQuote !== -1 && nextQuote < lineEnd;
}
function hasPowerShellSemicolonChaining(command, withoutSingle, unquoted) {
  if (WINDOWS_CMD_ENV_VAR_RE.test(withoutSingle) || WINDOWS_CMD_UNQUOTED_SYNTAX_RE.test(unquoted) || WINDOWS_PS51_CHAIN_OPERATOR_RE.test(unquoted)) {
    return false;
  }
  let quote = null;
  let sawTemplateBacktick = false;
  let sawLeadingToken = false;
  let atStatementStart = true;
  let hasSemicolonChain = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    const next = command[i + 1];
    if (quote === "'") {
      if (ch === "'") {
        if (next === "'") {
          i++;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && (next === "\\" || next === '"')) {
        i++;
        continue;
      }
      if (ch === "`") {
        if (next === "`") {
          i++;
          continue;
        }
        if (isPowerShellBacktickDoubleQuoteEscape(command, i, sawTemplateBacktick)) {
          i++;
          continue;
        }
        if (next !== '"') {
          sawTemplateBacktick = true;
        }
        continue;
      }
      if (ch === '"') {
        if (next === '"') {
          i++;
        } else {
          quote = null;
          sawTemplateBacktick = false;
        }
      }
      continue;
    }
    if (ch === "'") {
      const prev = i > 0 ? command[i - 1] : "";
      if ((i === 0 || /[\s=;|&({,]/.test(prev)) && command.indexOf("'", i + 1) !== -1) {
        quote = "'";
      }
      sawLeadingToken = true;
      atStatementStart = false;
      continue;
    }
    if (ch === '"') {
      quote = '"';
      sawTemplateBacktick = false;
      sawLeadingToken = true;
      atStatementStart = false;
      continue;
    }
    if (ch === ";") {
      const prev = i > 0 ? command[i - 1] : "";
      const prevPrev = i > 1 ? command[i - 2] : "";
      const isEscaped = prev === "^" || prev === "`" || prev === "\\" && (i === 1 || /\s/.test(prevPrev));
      if (sawLeadingToken && !isEscaped && (next === " " || next === "	")) {
        let j = i + 1;
        while (j < command.length && (command[j] === " " || command[j] === "	")) {
          j++;
        }
        if (j < command.length && command[j] !== "\r" && command[j] !== "\n" && command[j] !== ";") {
          hasSemicolonChain = true;
        }
      }
      atStatementStart = true;
      continue;
    }
    if (ch === "&") {
      const prev = i > 0 ? command[i - 1] : "";
      if (prev !== ">" && !atStatementStart) {
        return false;
      }
      if (atStatementStart) {
        sawLeadingToken = true;
        atStatementStart = false;
      }
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      sawLeadingToken = false;
      atStatementStart = true;
      continue;
    }
    if (ch === "|" || ch === "(" || ch === "{") {
      atStatementStart = true;
      continue;
    }
    if (ch === " " || ch === "	") {
      continue;
    }
    if (atStatementStart && WINDOWS_CMD_QUOTED_SET_AT_POS_RE.test(command.slice(i))) {
      return false;
    }
    sawLeadingToken = true;
    atStatementStart = false;
  }
  return hasSemicolonChain;
}
function extractExplicitWindowsPowerShellInvocation(command) {
  const trimmed = command.trim();
  if (!trimmed || /[\r\n\x00]/.test(trimmed)) return null;
  const binMatch = WINDOWS_PS_WRAPPER_BIN_RE.exec(trimmed);
  if (!binMatch) return null;
  const rawBinToken = binMatch[0].replace(/^["']|["']$/g, "").toLowerCase();
  const requestedBin = rawBinToken.startsWith("pwsh") ? "pwsh" : "powershell.exe";
  let rest = trimmed.slice(binMatch[0].length);
  let sawCommandFlag = false;
  while (true) {
    rest = rest.trimStart();
    if (!rest) return null;
    const tokMatch = /^(\S+)/.exec(rest);
    if (!tokMatch) return null;
    const tok = tokMatch[1];
    const lower = tok.toLowerCase();
    rest = rest.slice(tok.length);
    if (lower === "-command" || lower === "-c") {
      if (!/^\s/.test(rest)) return null;
      sawCommandFlag = true;
      break;
    }
    if (!isBenignWindowsPowerShellFlag(tok)) {
      return null;
    }
  }
  if (!sawCommandFlag) return null;
  const payload = rest.trim();
  if (!payload || WINDOWS_CMD_ENV_VAR_RE.test(payload)) {
    return null;
  }
  let script;
  if (payload[0] === '"' || payload[0] === "'") {
    const quote = payload[0];
    if (payload.length < 2 || payload.indexOf(quote, 1) !== payload.length - 1) {
      return null;
    }
    const rawInner = payload.slice(1, -1);
    if (quote === '"' && rawInner.endsWith("\\")) {
      return null;
    }
    script = rawInner.trim();
  } else {
    if (payload.startsWith("-") || /[&|<>^"`']/.test(payload)) {
      return null;
    }
    script = payload;
  }
  if (!script) return null;
  return { requestedBin, script };
}
function stripQuotedSpans(command, stripDoubleQuotes) {
  let out = "";
  let quote = null;
  let sawTemplateBacktick = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    const next = command[i + 1];
    if (quote === "'") {
      if (ch === "'") {
        if (next === "'") {
          i++;
        } else {
          quote = null;
          out += " ";
        }
      }
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && (next === "\\" || next === '"')) {
        i++;
        if (!stripDoubleQuotes) out += ch + next;
        continue;
      }
      if (ch === "`") {
        if (next === "`") {
          i++;
          if (!stripDoubleQuotes) out += "``";
          continue;
        }
        if (isPowerShellBacktickDoubleQuoteEscape(command, i, sawTemplateBacktick)) {
          i++;
          if (!stripDoubleQuotes) out += '`"';
          continue;
        }
        if (next !== '"') {
          sawTemplateBacktick = true;
        }
        if (!stripDoubleQuotes) out += ch;
        continue;
      }
      if (ch === '"') {
        if (next === '"') {
          i++;
          if (!stripDoubleQuotes) out += '""';
        } else {
          quote = null;
          sawTemplateBacktick = false;
          out += stripDoubleQuotes ? " " : '"';
        }
        continue;
      }
      if (!stripDoubleQuotes) out += ch;
      continue;
    }
    if (ch === "'") {
      const prev = i > 0 ? command[i - 1] : "";
      if ((i === 0 || /[\s=;|&({,]/.test(prev)) && command.indexOf("'", i + 1) !== -1) {
        quote = "'";
        out += " ";
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === '"') {
      quote = '"';
      sawTemplateBacktick = false;
      out += stripDoubleQuotes ? " " : '"';
      continue;
    }
    out += ch;
  }
  return out;
}
function hasEmbeddedNewline(command) {
  return /[\r\n]/.test(command.trim());
}
function advanceCmdLineQuoteState(line, initialQuote, hasFollowingSingleQuote, allowBacktickEscape = false) {
  let quote = initialQuote;
  if (quote === null) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith("::") || /^@?rem(?:\s|$)/i.test(trimmed)) {
      return null;
    }
  }
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === "'") {
      if (ch === "'") {
        if (line[i + 1] === "'") i++;
        else quote = null;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") {
        let bs = 0;
        while (i + bs < line.length && line[i + bs] === "\\") bs++;
        if (line[i + bs] === '"') {
          i += bs;
          if (bs % 2 === 0) quote = null;
          continue;
        }
        i += bs - 1;
        continue;
      }
      if (allowBacktickEscape && ch === "`") {
        let bt = 0;
        while (i + bt < line.length && line[i + bt] === "`") bt++;
        if (line[i + bt] === '"' && bt % 2 === 1) {
          i += bt;
          continue;
        }
        i += bt - 1;
        continue;
      }
      if (ch === '"') {
        if (line[i + 1] === '"') i++;
        else quote = null;
      }
      continue;
    }
    if (ch === '"') {
      quote = '"';
      continue;
    }
    if (ch === "'") {
      const prev = i > 0 ? line[i - 1] : "";
      if ((i === 0 || /[\s=]/.test(prev)) && (hasFollowingSingleQuote || line.indexOf("'", i + 1) !== -1)) {
        quote = "'";
      }
    }
  }
  return quote;
}
function stripExplicitPowerShellLines(command) {
  if (!hasEmbeddedNewline(command)) {
    return EXPLICIT_POWERSHELL_INVOCATION_RE.test(command) ? "" : command;
  }
  const lines = command.split(/\r?\n/);
  let lastSingleQuoteLine = -1;
  for (let k = lines.length - 1; k >= 0; k--) {
    if (lines[k].includes("'")) {
      lastSingleQuoteLine = k;
      break;
    }
  }
  const kept = [];
  let quote = null;
  let skippingExplicitBlock = false;
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const hasFollowingSingleQuote = idx < lastSingleQuoteLine;
    if (skippingExplicitBlock) {
      quote = advanceCmdLineQuoteState(line, quote, hasFollowingSingleQuote, true);
      if (quote === null) {
        skippingExplicitBlock = false;
      }
      continue;
    }
    if (quote === null && EXPLICIT_POWERSHELL_INVOCATION_RE.test(line)) {
      const endQuote = advanceCmdLineQuoteState(line, null, hasFollowingSingleQuote, true);
      if (endQuote !== null) {
        quote = endQuote;
        skippingExplicitBlock = true;
      }
      continue;
    }
    kept.push(line);
    quote = advanceCmdLineQuoteState(line, quote, hasFollowingSingleQuote, false);
  }
  return kept.join("\n").trim();
}
function needsPowerShellOnWindows(command) {
  const trimmed = command.trim();
  if (!trimmed) {
    return false;
  }
  const inspectable = stripExplicitPowerShellLines(trimmed);
  if (!inspectable) {
    return false;
  }
  const withoutSingle = stripQuotedSpans(inspectable, false);
  if (WINDOWS_PS_DOUBLE_QUOTABLE_VAR_RE.test(withoutSingle)) {
    return true;
  }
  const unquoted = stripQuotedSpans(inspectable, true);
  return WINDOWS_PS_UNQUOTED_SYNTAX_RE.test(unquoted) || WINDOWS_PS_CMDLET_RE.test(unquoted) || hasPowerShellSemicolonChaining(inspectable, withoutSingle, unquoted);
}
function formatSinglePowerShellLine(line) {
  const leadMatch = /^([ \t]*)/.exec(line);
  const indent = leadMatch?.[1] ?? "";
  const trimmed = line.slice(indent.length);
  if (!trimmed || trimmed[0] !== '"' && trimmed[0] !== "'") {
    return line;
  }
  const quote = trimmed[0];
  let idx = 1;
  while (idx < trimmed.length) {
    if (quote === '"' && trimmed[idx] === "`" && idx + 1 < trimmed.length) {
      idx += 2;
      continue;
    }
    if (trimmed[idx] === quote) {
      if (trimmed[idx + 1] === quote) {
        idx += 2;
        continue;
      }
      const afterQuote = trimmed.slice(idx + 1);
      if (!/^[ \t]+/.test(afterQuote)) {
        return line;
      }
      const rest = afterQuote.replace(/^[ \t]+/, "");
      if (rest && !/^[\r\n]/.test(rest) && !PS_NON_INVOCATION_TAIL_RE.test(rest)) {
        return `${indent}& ${trimmed}`;
      }
      return line;
    }
    idx++;
  }
  return line;
}
function createPowerShellScanState() {
  return {
    quote: null,
    hereQuote: null,
    inBlockComment: false,
    braceDepth: 0,
    parenDepth: 0,
    bracketDepth: 0
  };
}
function scanPowerShellLine(line, state) {
  let startIdx = 0;
  let codePart = "";
  if (state.hereQuote !== null) {
    const closeMarker = state.hereQuote === '"' ? '"@' : "'@";
    if (!line.startsWith(closeMarker)) {
      return { codePart: "", stayedInHereString: true };
    }
    state.hereQuote = null;
    codePart = " __STR__ ";
    startIdx = 2;
  }
  for (let j = startIdx; j < line.length; j++) {
    const ch = line[j];
    const next = line[j + 1];
    if (state.inBlockComment) {
      if (ch === "#" && next === ">") {
        state.inBlockComment = false;
        j++;
      }
      continue;
    }
    if (state.quote === "'") {
      if (ch === "'") {
        if (next === "'") {
          j++;
        } else {
          state.quote = null;
          if (!codePart) codePart += " __STR__ ";
        }
      }
      continue;
    }
    if (state.quote === '"') {
      if (ch === "`" && next !== void 0) {
        j++;
        continue;
      }
      if (ch === '"') {
        if (next === '"') {
          j++;
        } else {
          state.quote = null;
          if (!codePart) codePart += " __STR__ ";
        }
      }
      continue;
    }
    if (ch === "<" && next === "#") {
      state.inBlockComment = true;
      j++;
      continue;
    }
    if (ch === "#") break;
    if (ch === "`" && next !== void 0) {
      codePart += ch + next;
      j++;
      continue;
    }
    if (ch === "@" && (next === '"' || next === "'") && line.slice(j + 2).trim() === "") {
      state.hereQuote = next;
      break;
    }
    if (ch === "'" || ch === '"') {
      state.quote = ch;
      codePart += " __STR__ ";
      continue;
    }
    if (ch === "{") state.braceDepth++;
    else if (ch === "}") state.braceDepth = Math.max(0, state.braceDepth - 1);
    else if (ch === "(") state.parenDepth++;
    else if (ch === ")") state.parenDepth = Math.max(0, state.parenDepth - 1);
    else if (ch === "[") state.bracketDepth++;
    else if (ch === "]") state.bracketDepth = Math.max(0, state.bracketDepth - 1);
    codePart += ch;
  }
  return { codePart, stayedInHereString: false };
}
function formatPowerShellCommand(command) {
  if (!/[\r\n]/.test(command)) {
    const trimmed = command.trim();
    if (!trimmed || trimmed[0] !== '"' && trimmed[0] !== "'") {
      return command;
    }
    const formatted = formatSinglePowerShellLine(trimmed);
    return formatted === trimmed ? command : formatted;
  }
  const parts = command.split(/(\r\n|\n|\r)/);
  const state = createPowerShellScanState();
  let changed = false;
  const outParts = [];
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i] ?? "";
    const sep = parts[i + 1] ?? "";
    const formatted = state.quote === null && state.hereQuote === null && !state.inBlockComment ? formatSinglePowerShellLine(line) : line;
    if (formatted !== line) changed = true;
    outParts.push(formatted, sep);
    scanPowerShellLine(line, state);
  }
  return changed ? outParts.join("") : command;
}
var PS_FAIL_FAST_STMT_CHECK = "$__agyOk = $?; $__agyCode = $LASTEXITCODE; if ($__agyCode -and $__agyCode -ne 0) { exit $__agyCode }; if (-not $__agyOk -and $null -eq $__agyCode) { exit 1 }; $global:LASTEXITCODE = $null";
var PS_LINE_CONTINUATION_TAIL_RE = /(?:`|\||,|&&|\|\||[{(=]|(?<!\+)\+)\s*$/;
var PS_NEXT_BLOCK_CONT_RE = /^\s*(?:[{}|]|else\b|elseif\b|catch\b|finally\b)/i;
function peekNextNonCommentPowerShellLine(lines, startIndex) {
  let inBlockComment = false;
  for (let k = startIndex; k < lines.length; k++) {
    const raw = lines[k];
    let code = "";
    for (let j = 0; j < raw.length; j++) {
      const ch = raw[j];
      const next = raw[j + 1];
      if (inBlockComment) {
        if (ch === "#" && next === ">") {
          inBlockComment = false;
          j++;
        }
        continue;
      }
      if (ch === "<" && next === "#") {
        inBlockComment = true;
        j++;
        continue;
      }
      if (ch === "#") break;
      code += ch;
    }
    const trimmed = code.trim();
    if (trimmed) return trimmed;
  }
  return "";
}
function wrapMultilinePowerShellFailFast(script) {
  const lines = script.split(/\r?\n/);
  const state = createPowerShellScanState();
  let hasPendingCodeBeforeBlockComment = false;
  const out = ["$global:LASTEXITCODE = $null"];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const wasInMultilineToken = state.quote !== null || state.hereQuote !== null;
    out.push(line);
    const { codePart, stayedInHereString } = scanPowerShellLine(line, state);
    if (stayedInHereString) {
      continue;
    }
    const trimmedCode = codePart.trim();
    if (state.inBlockComment) {
      if (trimmedCode && !PS_LINE_CONTINUATION_TAIL_RE.test(trimmedCode)) {
        hasPendingCodeBeforeBlockComment = true;
      }
      continue;
    }
    const hadPendingCode = hasPendingCodeBeforeBlockComment;
    if (hadPendingCode) {
      hasPendingCodeBeforeBlockComment = false;
    }
    if (!trimmedCode && !wasInMultilineToken && !hadPendingCode) continue;
    if (state.quote !== null || state.hereQuote !== null || state.braceDepth > 0 || state.parenDepth > 0 || state.bracketDepth > 0) {
      continue;
    }
    if (trimmedCode && PS_LINE_CONTINUATION_TAIL_RE.test(trimmedCode)) continue;
    const nextNonEmpty = peekNextNonCommentPowerShellLine(lines, i + 1);
    if (nextNonEmpty && PS_NEXT_BLOCK_CONT_RE.test(nextNonEmpty)) continue;
    out.push(PS_FAIL_FAST_STMT_CHECK);
  }
  return out.join("\n");
}
function buildPowerShellUtf8Command(command) {
  const trimmed = command.trim();
  if (hasEmbeddedNewline(trimmed)) {
    const formatted = formatPowerShellCommand(trimmed);
    return `${PS_UTF8_PREFIX}
${wrapMultilinePowerShellFailFast(formatted)}`;
  }
  return `${PS_UTF8_PREFIX} ${formatPowerShellCommand(command)}`;
}
function encodePowerShellCommand(script) {
  return Buffer.from(script, "utf16le").toString("base64");
}
var MAX_PS_ENCODED_COMMAND_CHARS = 28e3;
function parseExplicitMultilinePowerShell(command) {
  const trimmed = command.trim();
  if (!hasEmbeddedNewline(trimmed)) return null;
  const binMatch = WINDOWS_PS_WRAPPER_BIN_RE.exec(trimmed);
  if (!binMatch) return null;
  const rawBin = binMatch[0].trim();
  const bin = rawBin.startsWith('"') && rawBin.endsWith('"') || rawBin.startsWith("'") && rawBin.endsWith("'") ? rawBin.slice(1, -1) : rawBin;
  let rest = trimmed.slice(binMatch[0].length);
  const flags = [];
  let sawCommandFlag = false;
  while (true) {
    rest = rest.replace(/^[ \t]+/, "");
    if (!rest || rest[0] === "\r" || rest[0] === "\n") return null;
    const tokMatch = /^(\S+)/.exec(rest);
    if (!tokMatch) return null;
    const tok = tokMatch[1];
    const lower = tok.toLowerCase();
    rest = rest.slice(tok.length);
    if (lower === "-command" || lower === "-c") {
      if (!/^[ \t]/.test(rest)) return null;
      sawCommandFlag = true;
      break;
    }
    if (isBenignWindowsPowerShellFlag(tok)) {
      flags.push(tok);
      continue;
    }
    if (isExecutionPolicyFlag(tok)) {
      rest = rest.replace(/^[ \t]+/, "");
      if (!rest || rest[0] === "\r" || rest[0] === "\n") return null;
      const valMatch = /^(\S+)/.exec(rest);
      if (!valMatch) return null;
      flags.push(tok, valMatch[1]);
      rest = rest.slice(valMatch[1].length);
      continue;
    }
    return null;
  }
  if (!sawCommandFlag) return null;
  const payload = rest.replace(/^[ \t]+/, "");
  if (!payload || payload[0] !== '"' && payload[0] !== "'") return null;
  const quote = payload[0];
  let idx = 1;
  let closedAt = -1;
  let script = "";
  if (quote === "'") {
    while (idx < payload.length) {
      if (payload[idx] === "'") {
        if (payload[idx + 1] === "'") {
          script += "'";
          idx += 2;
          continue;
        }
        closedAt = idx;
        break;
      }
      script += payload[idx];
      idx++;
    }
  } else {
    while (idx < payload.length) {
      if (payload[idx] === "\\") {
        let bs = 0;
        while (idx + bs < payload.length && payload[idx + bs] === "\\") bs++;
        if (payload[idx + bs] === '"') {
          script += "\\".repeat(Math.floor(bs / 2));
          if (bs % 2 === 1) {
            script += '"';
            idx += bs + 1;
            continue;
          }
          if (payload[idx + bs + 1] === '"') {
            script += '"';
            idx += bs + 2;
            continue;
          }
          closedAt = idx + bs;
          break;
        }
        script += "\\".repeat(bs);
        idx += bs;
        continue;
      }
      if (payload[idx] === "`") {
        let bt = 0;
        while (idx + bt < payload.length && payload[idx + bt] === "`") bt++;
        if (payload[idx + bt] === '"' && bt % 2 === 1) {
          script += `${"`".repeat(bt)}"`;
          idx += bt + 1;
          continue;
        }
        script += "`".repeat(bt);
        idx += bt;
        continue;
      }
      if (payload[idx] === '"') {
        if (payload[idx + 1] === '"') {
          script += '"';
          idx += 2;
          continue;
        }
        closedAt = idx;
        break;
      }
      script += payload[idx];
      idx++;
    }
  }
  if (closedAt !== payload.length - 1 || !script.trim()) return null;
  return { bin, flags, script };
}
function hasNewlineInsideQuotes(command) {
  let quote = null;
  let atLineStart = true;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "\n" || ch === "\r") return true;
      if (ch === "'") {
        if (command[i + 1] === "'") i++;
        else quote = null;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === "\n" || ch === "\r") return true;
      if (ch === "\\") {
        let bs = 0;
        while (i + bs < command.length && command[i + bs] === "\\") bs++;
        if (command[i + bs] === '"') {
          i += bs;
          if (bs % 2 === 0) quote = null;
          continue;
        }
        i += bs - 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      atLineStart = true;
      continue;
    }
    if (atLineStart) {
      if (ch === " " || ch === "	") continue;
      atLineStart = false;
      const rest = command.slice(i);
      if (rest.startsWith("::") || /^@?rem(?:\s|$)/i.test(rest)) {
        while (i < command.length && command[i] !== "\n" && command[i] !== "\r") {
          i++;
        }
        i--;
        continue;
      }
    }
    if (ch === '"') {
      quote = '"';
      continue;
    }
    if (ch === "'") {
      const prev = i > 0 ? command[i - 1] : "";
      if ((i === 0 || /[\s=]/.test(prev)) && command.indexOf("'", i + 1) !== -1) {
        quote = "'";
      }
    }
  }
  return false;
}
var WINDOWS_CMD_BUILTINS = /* @__PURE__ */ new Set([
  "assoc",
  "break",
  "call",
  "cd",
  "chdir",
  "cls",
  "color",
  "copy",
  "date",
  "del",
  "dir",
  "echo",
  "endlocal",
  "erase",
  "exit",
  "for",
  "ftype",
  "goto",
  "if",
  "md",
  "mkdir",
  "mklink",
  "move",
  "path",
  "pause",
  "popd",
  "prompt",
  "pushd",
  "rd",
  "rem",
  "ren",
  "rename",
  "rmdir",
  "set",
  "setlocal",
  "shift",
  "start",
  "time",
  "title",
  "type",
  "ver",
  "verify",
  "vol"
]);
var DIRECT_FORBIDDEN_UNQUOTED_RE = /[|&;><()`$%]/;
var WINDOWS_BATCH_SHIMS = /* @__PURE__ */ new Set([
  "npm",
  "npx",
  "pnpm",
  "pnpx",
  "yarn",
  "yarnpkg",
  "corepack",
  "tsc",
  "tsx",
  "eslint",
  "prettier",
  "vitest",
  "jest",
  "biome",
  "next",
  "vite",
  "astro",
  "nuxt",
  "ng",
  "nx",
  "turbo",
  "playwright",
  "cypress"
]);
var DEFAULT_WINDOWS_PATHEXT = [".COM", ".EXE", ".BAT", ".CMD"];
function getEnvKeyValueCaseInsensitive(env, targetName) {
  if (!env) return void 0;
  const upper = targetName.toUpperCase();
  const keys = Object.keys(env);
  for (let i = keys.length - 1; i >= 0; i--) {
    const k = keys[i];
    if (k.toUpperCase() === upper && env[k] !== void 0) {
      return env[k];
    }
  }
  return void 0;
}
function getWindowsPathextList(env) {
  const raw = getEnvKeyValueCaseInsensitive(env, "PATHEXT");
  if (!raw || !raw.trim()) return DEFAULT_WINDOWS_PATHEXT;
  const exts = [];
  const seen = /* @__PURE__ */ new Set();
  for (const part of raw.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const ext = trimmed.startsWith(".") ? trimmed : `.${trimmed}`;
    const lower = ext.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      exts.push(ext);
    }
  }
  return exts.length > 0 ? exts : DEFAULT_WINDOWS_PATHEXT;
}
function isRegularFileSync(filePath) {
  try {
    return fs4.statSync(filePath).isFile();
  } catch {
    return false;
  }
}
function findFileWithPathextSync(basePath, pathextList, hasKnownExt) {
  if (hasKnownExt && isRegularFileSync(basePath)) {
    return basePath;
  }
  for (const ext of pathextList) {
    const lowerExt = ext.toLowerCase();
    const lowerCandidate = `${basePath}${lowerExt}`;
    if (isRegularFileSync(lowerCandidate)) {
      return lowerCandidate;
    }
    if (lowerExt !== ext) {
      const exactCandidate = `${basePath}${ext}`;
      if (isRegularFileSync(exactCandidate)) {
        return exactCandidate;
      }
    }
  }
  return null;
}
function resolveWindowsCommandPathSync(rawCommand, options) {
  const platform = options?.platform ?? process.platform;
  if (platform !== "win32") return null;
  const cmd = rawCommand.replace(/"/g, "").trim();
  if (!cmd || cmd === "." || cmd === ".." || /[%*?<>|]/.test(cmd)) {
    return null;
  }
  const env = options?.env ?? process.env;
  const cwd = options?.cwd ?? process.cwd();
  const pathextList = getWindowsPathextList(env);
  const cmdLower = cmd.toLowerCase();
  const hasKnownExt = /\.(?:exe|com|cmd|bat)$/i.test(cmd) || pathextList.some((ext) => cmdLower.endsWith(ext.toLowerCase()));
  const hasSepOrDrive = cmd.includes("\\") || cmd.includes("/") || /^[A-Za-z]:/.test(cmd);
  if (hasSepOrDrive) {
    let resolvedBase;
    if (process.platform === "win32") {
      resolvedBase = path4.win32.resolve(cwd, cmd);
    } else {
      if (/^[A-Za-z]:|^\\\\/.test(cmd)) {
        return null;
      }
      resolvedBase = path4.posix.resolve(cwd, cmd.replace(/\\/g, "/"));
    }
    return findFileWithPathextSync(resolvedBase, pathextList, hasKnownExt);
  }
  if (WINDOWS_CMD_BUILTINS.has(cmdLower)) {
    return null;
  }
  const searchDirs = [];
  if (cwd) searchDirs.push(cwd);
  const { value: pathVal } = getEnvPathKeyAndValue(env, "win32");
  if (pathVal) {
    for (const rawDir of pathVal.split(";")) {
      const dir = rawDir.trim().replace(/^"+|"+$/g, "").trim();
      if (dir) searchDirs.push(dir);
    }
  }
  for (const dir of searchDirs) {
    let candidateBase;
    if (process.platform === "win32") {
      candidateBase = path4.win32.join(dir, cmd);
    } else {
      if (/^[A-Za-z]:|^\\\\/.test(dir) || dir.includes("\\")) {
        continue;
      }
      candidateBase = path4.posix.join(dir, cmd);
    }
    const found = findFileWithPathextSync(candidateBase, pathextList, hasKnownExt);
    if (found) return found;
  }
  return null;
}
function isWindowsBatchShimCommand(rawCommand, options) {
  const unquoted = rawCommand.replace(/"/g, "").trim();
  if (!unquoted || /[*?]/.test(unquoted)) return false;
  if (/\.(?:cmd|bat)$/i.test(unquoted)) return true;
  if (/\.(?:exe|com)$/i.test(unquoted)) return false;
  const hasSepOrDrive = unquoted.includes("\\") || unquoted.includes("/") || /^[A-Za-z]:/.test(unquoted);
  const base = path4.win32.basename(unquoted).toLowerCase();
  if (!hasSepOrDrive && WINDOWS_CMD_BUILTINS.has(base)) {
    return false;
  }
  const resolved = resolveWindowsCommandPathSync(unquoted, options);
  if (resolved !== null) {
    return /\.(?:cmd|bat)$/i.test(resolved);
  }
  return WINDOWS_BATCH_SHIMS.has(base);
}
function tokenizeDirectWindowsCommand(command, options) {
  const trimmed = command.trim();
  if (!trimmed) return null;
  const tokens = [];
  const tokenHadSingleQuote = [];
  let i = 0;
  while (i < trimmed.length) {
    while (i < trimmed.length && (trimmed[i] === " " || trimmed[i] === "	")) i++;
    if (i >= trimmed.length) break;
    if (trimmed[i] === "\r" || trimmed[i] === "\n") return null;
    let tok = "";
    let quote = null;
    let hadSingleQuote = false;
    let doubleSpan = "";
    while (i < trimmed.length) {
      const ch = trimmed[i];
      if (quote === null) {
        if (ch === " " || ch === "	") break;
        if (ch === "\r" || ch === "\n") return null;
        if (DIRECT_FORBIDDEN_UNQUOTED_RE.test(ch)) return null;
        if (options?.rejectUnquotedCaret && ch === "^") return null;
        if (ch === '"' || ch === "'") {
          quote = ch;
          if (ch === "'") {
            hadSingleQuote = true;
          } else {
            doubleSpan = "";
          }
          i++;
          continue;
        }
        tok += ch;
        i++;
        continue;
      }
      if (quote === "'") {
        if (ch === "'") {
          quote = null;
          i++;
          continue;
        }
        tok += ch;
        i++;
        continue;
      }
      if (ch === "\\") {
        let bs = 0;
        while (i + bs < trimmed.length && trimmed[i + bs] === "\\") bs++;
        if (trimmed[i + bs] === '"') {
          const slashes2 = "\\".repeat(Math.floor(bs / 2));
          tok += slashes2;
          doubleSpan += slashes2;
          if (bs % 2 === 1) {
            tok += '"';
            doubleSpan += '"';
          } else {
            if (options?.rejectDoubleQuotedEnvVar && WINDOWS_CMD_ENV_VAR_RE.test(doubleSpan)) {
              return null;
            }
            quote = null;
          }
          i += bs + 1;
          continue;
        }
        const slashes = "\\".repeat(bs);
        tok += slashes;
        doubleSpan += slashes;
        i += bs;
        continue;
      }
      if (ch === '"') {
        if (options?.rejectDoubleQuotedEnvVar && WINDOWS_CMD_ENV_VAR_RE.test(doubleSpan)) {
          return null;
        }
        quote = null;
        i++;
        continue;
      }
      tok += ch;
      doubleSpan += ch;
      i++;
    }
    if (quote !== null) return null;
    tokens.push(tok);
    tokenHadSingleQuote.push(hadSingleQuote);
  }
  if (tokens.length === 0) return null;
  const bin = tokens[0];
  if (!bin) return null;
  if (/\.(?:cmd|bat)$/i.test(bin)) return null;
  const base = path4.win32.basename(bin).toLowerCase().replace(/\.exe$/, "");
  if (WINDOWS_CMD_BUILTINS.has(base) || isWindowsBatchShimCommand(bin, options)) {
    return null;
  }
  return {
    bin,
    args: tokens.slice(1),
    argHadSingleQuote: tokenHadSingleQuote.slice(1)
  };
}
function parseDirectMultilineCommand(command, options) {
  const parsed = tokenizeDirectWindowsCommand(command, options);
  return parsed ? { bin: parsed.bin, args: parsed.args } : null;
}
var DIRECT_INLINE_PYTHON_BIN_RE = /^(?:python(?:\d+(?:\.\d+)?)?|py)$/;
function parseDirectWindowsInlineScriptCommand(command, options) {
  const trimmed = command.trim();
  if (!trimmed || hasEmbeddedNewline(trimmed) || !trimmed.includes("'")) {
    return null;
  }
  const parsed = tokenizeDirectWindowsCommand(trimmed, {
    ...options,
    rejectUnquotedCaret: true,
    rejectDoubleQuotedEnvVar: true
  });
  if (!parsed) return null;
  const base = path4.win32.basename(parsed.bin).toLowerCase().replace(/\.exe$/, "");
  const { args, argHadSingleQuote } = parsed;
  if (DIRECT_INLINE_PYTHON_BIN_RE.test(base)) {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === "--") break;
      if (arg === "-c") {
        return i + 1 < args.length && argHadSingleQuote[i + 1] ? { bin: parsed.bin, args } : null;
      }
      if (arg.startsWith("-c") && arg.length > 2) {
        return argHadSingleQuote[i] ? { bin: parsed.bin, args } : null;
      }
    }
    return null;
  }
  if (base === "node") {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === "--") break;
      if (arg === "-e" || arg === "--eval" || arg === "-p" || arg === "--print") {
        return i + 1 < args.length && argHadSingleQuote[i + 1] ? { bin: parsed.bin, args } : null;
      }
      if (/^--(?:eval|print)=/.test(arg)) {
        return argHadSingleQuote[i] ? { bin: parsed.bin, args } : null;
      }
    }
  }
  return null;
}
function escapeBatchStrayPercents(segment, callMode = "none") {
  const strayReplacement = callMode === "none" ? "%%" : "%%%%";
  const doubledReplacement = callMode === "auto" ? "%%%%" : "%%";
  let out = "";
  for (let i = 0; i < segment.length; i++) {
    if (segment[i] !== "%") {
      out += segment[i];
      continue;
    }
    if (segment[i + 1] === "%") {
      out += doubledReplacement;
      i++;
      continue;
    }
    const envMatch = /^%(?:[A-Za-z_][A-Za-z0-9_]*|(?:Common)?ProgramFiles\(x86\))%/i.exec(
      segment.slice(i)
    );
    if (envMatch) {
      out += envMatch[0];
      i += envMatch[0].length - 1;
      continue;
    }
    out += strayReplacement;
  }
  return out;
}
function processWindowsCmdBatchLine(line, options) {
  let out = "";
  let inQuotes = false;
  let atStmtStart = true;
  let stmtStart = 0;
  let openBlockParens = 0;
  let callMode = "none";
  let segmentBuf = "";
  const flushSegment = () => {
    if (segmentBuf) {
      out += escapeBatchStrayPercents(segmentBuf, callMode);
      segmentBuf = "";
    }
  };
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (!inQuotes && atStmtStart) {
      if (ch === " " || ch === "	") {
        out += ch;
        continue;
      }
      if (ch === "(") {
        out += "(";
        openBlockParens++;
        stmtStart = i + 1;
        callMode = "none";
        continue;
      }
      let cursor = i;
      let atPrefix = "";
      if (line[cursor] === "@") {
        atPrefix = "@";
        cursor++;
        while (cursor < line.length && (line[cursor] === " " || line[cursor] === "	")) {
          atPrefix += line[cursor];
          cursor++;
        }
      }
      let rawTok = "";
      if (cursor < line.length && line[cursor] === '"') {
        const closeQuote = line.indexOf('"', cursor + 1);
        if (closeQuote !== -1) {
          const tailMatch = /^[^\s&|><()]*/.exec(line.slice(closeQuote + 1));
          const end = closeQuote + 1 + (tailMatch ? tailMatch[0].length : 0);
          rawTok = line.slice(cursor, end);
        }
      } else if (cursor < line.length) {
        const tokMatch = /^([^\s&|><()"]+)/.exec(line.slice(cursor));
        if (tokMatch) {
          rawTok = tokMatch[1];
        }
      }
      if (rawTok) {
        const unquoted = rawTok.replace(/"/g, "");
        const isCallKeyword = unquoted.toLowerCase() === "call";
        if (isCallKeyword) {
          callMode = "explicit";
          out += `${atPrefix}${rawTok}`;
        } else if (isWindowsBatchShimCommand(unquoted, options)) {
          callMode = "auto";
          out += `${atPrefix}call ${escapeBatchStrayPercents(rawTok, callMode)}`;
        } else {
          callMode = "none";
          out += `${atPrefix}${escapeBatchStrayPercents(rawTok, callMode)}`;
        }
        i = cursor + rawTok.length - 1;
        atStmtStart = false;
        continue;
      }
      if (atPrefix) {
        out += atPrefix;
        i = cursor - 1;
        callMode = "none";
        atStmtStart = false;
        continue;
      }
      callMode = "none";
      atStmtStart = false;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      segmentBuf += ch;
      continue;
    }
    if (!inQuotes && ch === "^" && i + 1 < line.length && line[i + 1] !== "%") {
      segmentBuf += ch + line[i + 1];
      i++;
      continue;
    }
    if (!inQuotes && (ch === "&" || ch === "|")) {
      if (line[i + 1] === ch) {
        flushSegment();
        out += ch + ch;
        i++;
        atStmtStart = true;
        stmtStart = i + 1;
        callMode = "none";
        continue;
      }
      if (ch === "&") {
        const prev = i > 0 ? line[i - 1] : "";
        if (prev === ">") {
          segmentBuf += ch;
          continue;
        }
        flushSegment();
        out += ch;
        atStmtStart = true;
        stmtStart = i + 1;
        callMode = "none";
        continue;
      }
      flushSegment();
      out += ch;
      stmtStart = i + 1;
      callMode = "none";
      continue;
    }
    if (!inQuotes && ch === "(" && isCmdBlockOpenParen(line, i, stmtStart)) {
      const isForInList = isCmdForInOpenParen(line, i, stmtStart);
      flushSegment();
      out += "(";
      openBlockParens++;
      if (!isForInList) {
        atStmtStart = true;
      }
      stmtStart = i + 1;
      callMode = "none";
      continue;
    }
    if (!inQuotes && ch === ")" && openBlockParens > 0) {
      flushSegment();
      out += ")";
      openBlockParens--;
      stmtStart = i + 1;
      callMode = "none";
      continue;
    }
    segmentBuf += ch;
  }
  flushSegment();
  return out;
}
function isCmdCommentOrEmptyLine(trimmed) {
  return !trimmed || trimmed.startsWith("::") || /^@?rem(?:\s|$)/i.test(trimmed);
}
function isCmdForInOpenParen(line, parenIdx, stmtStart) {
  const stmtPrefix = line.slice(stmtStart, parenIdx).trim();
  return /^@?for\b.*\bin$/i.test(stmtPrefix);
}
function isCmdBlockOpenParen(line, parenIdx, stmtStart) {
  const stmtPrefix = line.slice(stmtStart, parenIdx).trim();
  if (!stmtPrefix || stmtPrefix === "@") return true;
  if (/(?:^|[\s)])(?:else|do)$/i.test(stmtPrefix)) return true;
  if (/^(?:else\s+)?@?if\b/i.test(stmtPrefix)) return true;
  if (/^@?for\b.*\bin$/i.test(stmtPrefix)) return true;
  return false;
}
function countCmdUnquotedClosingParens(lines, startIndex) {
  let count = 0;
  for (let idx = startIndex; idx < lines.length; idx++) {
    const rawLine = lines[idx];
    if (isCmdCommentOrEmptyLine(rawLine.trim())) continue;
    let inQuotes = false;
    for (let i = 0; i < rawLine.length; i++) {
      const ch = rawLine[i];
      if (ch === '"') {
        inQuotes = !inQuotes;
        continue;
      }
      if (!inQuotes) {
        if (ch === "^" && i + 1 < rawLine.length) {
          i++;
          continue;
        }
        if (ch === ")") count++;
      }
    }
  }
  return count;
}
function buildWindowsCmdBatchScript(command, options) {
  const rawLines = command.trim().split(/\r?\n/);
  const out = ["@echo off"];
  let parenDepth = 0;
  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx++) {
    const rawLine = rawLines[lineIdx];
    const trimmed = rawLine.trim();
    if (isCmdCommentOrEmptyLine(trimmed)) {
      out.push(rawLine);
      continue;
    }
    const processed = processWindowsCmdBatchLine(rawLine, options);
    out.push(processed);
    let inQuotes = false;
    let stmtStart = 0;
    let nextDepth = parenDepth;
    for (let i = 0; i < rawLine.length; i++) {
      const ch = rawLine[i];
      if (ch === '"') {
        inQuotes = !inQuotes;
        continue;
      }
      if (!inQuotes) {
        if (ch === "^" && i + 1 < rawLine.length) {
          i++;
          continue;
        }
        if (ch === "&" || ch === "|") {
          stmtStart = i + 1;
          continue;
        }
        if (ch === "(") {
          if (isCmdBlockOpenParen(rawLine, i, stmtStart)) {
            nextDepth++;
            stmtStart = i + 1;
          }
          continue;
        }
        if (ch === ")") {
          if (nextDepth > 0) {
            nextDepth--;
            stmtStart = i + 1;
          }
        }
      }
    }
    if (nextDepth > 0) {
      const remainingCloseParens = countCmdUnquotedClosingParens(rawLines, lineIdx + 1);
      parenDepth = Math.min(nextDepth, remainingCloseParens);
    } else {
      parenDepth = 0;
    }
    const continuesLine = /\^\s*$/.test(rawLine);
    const isLabel = /^:[A-Za-z0-9_.-]+$/.test(trimmed);
    if (parenDepth === 0 && !continuesLine && !isLabel) {
      out.push("if %ERRORLEVEL% neq 0 exit /b %ERRORLEVEL%");
    }
  }
  return `${out.join("\r\n")}\r
`;
}
var tempScriptSeq = 0;
var defaultTempScriptWriter = (filePath, data, encoding) => fs4.promises.writeFile(filePath, data, encoding);
async function runPowerShellScript(psExecutable, extraFlags, fullScript, useEncoded, options, writeScriptFile = defaultTempScriptWriter) {
  if (options.signal?.aborted) {
    return {
      exitCode: null,
      signal: null,
      timedOut: false,
      aborted: true,
      durationMs: 0,
      stdout: "",
      stderr: "",
      truncated: false
    };
  }
  const baseFlags = mergeWindowsPowerShellFlags(extraFlags);
  if (!useEncoded) {
    return spawnAndCollect(
      psExecutable,
      [...baseFlags, "-Command", fullScript],
      false,
      options
    );
  }
  const encoded = encodePowerShellCommand(fullScript);
  if (encoded.length <= MAX_PS_ENCODED_COMMAND_CHARS) {
    return spawnAndCollect(
      psExecutable,
      [...baseFlags, "-EncodedCommand", encoded],
      false,
      options
    );
  }
  const startMs = Date.now();
  const tmpPs1 = path4.join(
    os2.tmpdir(),
    `agy-fast-ps-${process.pid}-${Date.now()}-${tempScriptSeq++}.ps1`
  );
  try {
    try {
      await writeScriptFile(tmpPs1, `\uFEFF${fullScript}\r
`, "utf8");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const errorText = `Failed to write temporary PowerShell script: ${msg}`;
      return {
        exitCode: 1,
        signal: null,
        timedOut: false,
        durationMs: Date.now() - startMs,
        stdout: "",
        stderr: errorText,
        truncated: false,
        error: errorText
      };
    }
    const fileFlags = baseFlags.some((f) => isExecutionPolicyFlag(f)) ? baseFlags : [...baseFlags, "-ExecutionPolicy", "Bypass"];
    return await spawnAndCollect(
      psExecutable,
      [...fileFlags, "-File", tmpPs1],
      false,
      options
    );
  } finally {
    await fs4.promises.rm(tmpPs1, { force: true }).catch(() => {
    });
  }
}
async function runWindowsMultilineCmdBatch(command, options, writeScriptFile = defaultTempScriptWriter) {
  if (options.signal?.aborted) {
    return {
      exitCode: null,
      signal: null,
      timedOut: false,
      aborted: true,
      durationMs: 0,
      stdout: "",
      stderr: "",
      truncated: false
    };
  }
  const startMs = Date.now();
  const tmpCmd = path4.join(
    os2.tmpdir(),
    `agy-fast-cmd-${process.pid}-${Date.now()}-${tempScriptSeq++}.cmd`
  );
  const cmdExe = process.env.ComSpec || getWindowsSystem32Binary("cmd.exe").bin;
  try {
    try {
      await writeScriptFile(
        tmpCmd,
        buildWindowsCmdBatchScript(command, {
          cwd: options.cwd,
          env: options.env,
          platform: process.platform
        }),
        "utf8"
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const errorText = `Failed to write temporary Windows cmd script: ${msg}`;
      return {
        exitCode: 1,
        signal: null,
        timedOut: false,
        durationMs: Date.now() - startMs,
        stdout: "",
        stderr: errorText,
        truncated: false,
        error: errorText
      };
    }
    return await spawnAndCollect(cmdExe, ["/d", "/c", tmpCmd], false, options);
  } finally {
    await fs4.promises.rm(tmpCmd, { force: true }).catch(() => {
    });
  }
}
var cachedWindowsPowerShell;
var cachedWindowsPowerShellExecPath = null;
var cachedLegacyPowerShellExecPath;
var pendingWindowsPowerShellProbe = null;
var pendingLegacyPowerShellProbe = null;
async function probeShellExecPath(bin) {
  const { bin: whereBin, cwd } = getWindowsSystem32Binary("where.exe");
  const exeQuery = bin.toLowerCase().endsWith(".exe") ? bin : `${bin}.exe`;
  const whereRes = await execBinaryAsync(whereBin, [exeQuery], {
    cwd,
    timeoutMs: 2e3,
    maxOutputBytes: 4096
  });
  if (!whereRes.error && !whereRes.timedOut) {
    if (whereRes.exitCode !== 0) return null;
    const resolved = whereRes.stdout.split(/\r?\n/).map((line) => line.trim()).find((line) => /\.exe$/i.test(line));
    return resolved ?? null;
  }
  const res = await execBinaryAsync(
    exeQuery,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "exit 0"],
    {
      cwd,
      timeoutMs: 3e3,
      maxOutputBytes: 4096
    }
  );
  if (!res.error && !res.timedOut && res.exitCode === 0) {
    return exeQuery;
  }
  return null;
}
async function defaultProbeWindowsShell(bin) {
  const resolved = await probeShellExecPath(bin);
  if (bin === "powershell.exe") {
    cachedLegacyPowerShellExecPath = resolved;
  }
  if (resolved) {
    cachedWindowsPowerShellExecPath = resolved;
    return true;
  }
  return false;
}
async function resolveExplicitWindowsPowerShellExecPath(requestedBin, probeExecPath = probeShellExecPath) {
  const preferred = await resolveWindowsPowerShell();
  if (requestedBin === "pwsh") {
    return preferred === "pwsh" ? cachedWindowsPowerShellExecPath ?? "pwsh" : null;
  }
  if (preferred === "powershell.exe" && cachedWindowsPowerShellExecPath) {
    return cachedWindowsPowerShellExecPath;
  }
  if (cachedLegacyPowerShellExecPath !== void 0) {
    return cachedLegacyPowerShellExecPath;
  }
  if (pendingLegacyPowerShellProbe) {
    return pendingLegacyPowerShellProbe;
  }
  pendingLegacyPowerShellProbe = (async () => {
    try {
      const resolved = await probeExecPath("powershell.exe");
      cachedLegacyPowerShellExecPath = resolved;
      return resolved;
    } finally {
      pendingLegacyPowerShellProbe = null;
    }
  })();
  return pendingLegacyPowerShellProbe;
}
async function resolveWindowsPowerShell(probe = defaultProbeWindowsShell) {
  if (cachedWindowsPowerShell !== void 0) {
    return cachedWindowsPowerShell;
  }
  if (pendingWindowsPowerShellProbe) {
    return pendingWindowsPowerShellProbe;
  }
  pendingWindowsPowerShellProbe = (async () => {
    try {
      cachedWindowsPowerShellExecPath = null;
      if (await probe("pwsh")) {
        cachedWindowsPowerShell = "pwsh";
        return cachedWindowsPowerShell;
      }
      cachedWindowsPowerShellExecPath = null;
      if (await probe("powershell.exe")) {
        cachedWindowsPowerShell = "powershell.exe";
        return cachedWindowsPowerShell;
      }
      cachedWindowsPowerShellExecPath = null;
      cachedWindowsPowerShell = null;
      return null;
    } finally {
      pendingWindowsPowerShellProbe = null;
    }
  })();
  return pendingWindowsPowerShellProbe;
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
function planWindowsShellRoute(command, options) {
  const effectiveCommand = unwrapTrivialWindowsPowerShellCommand(command).trim();
  const isMultiline = hasEmbeddedNewline(effectiveCommand);
  if (!isMultiline) {
    const explicitPs = extractExplicitWindowsPowerShellInvocation(effectiveCommand);
    if (explicitPs) {
      return {
        kind: "explicit-ps-single",
        requestedBin: explicitPs.requestedBin,
        script: explicitPs.script,
        effectiveCommand
      };
    }
  }
  if (isMultiline && EXPLICIT_POWERSHELL_INVOCATION_RE.test(effectiveCommand)) {
    const parsedExplicit = parseExplicitMultilinePowerShell(effectiveCommand);
    if (parsedExplicit) {
      const requestedBin = parsedExplicit.bin.toLowerCase().startsWith("pwsh") ? "pwsh" : "powershell.exe";
      return {
        kind: "explicit-ps-multiline",
        requestedBin,
        bin: parsedExplicit.bin,
        flags: parsedExplicit.flags,
        script: parsedExplicit.script
      };
    }
    if (hasNewlineInsideQuotes(effectiveCommand)) {
      return {
        kind: "explicit-ps-multiline-error",
        error: "Multiline explicit PowerShell invocation with outer shell chaining is not supported on Windows; pass the PowerShell script directly without wrapping it in `pwsh -Command`."
      };
    }
  }
  if (needsPowerShellOnWindows(effectiveCommand)) {
    return { kind: "powershell", command: effectiveCommand, isMultiline };
  }
  if (isMultiline) {
    if (hasNewlineInsideQuotes(effectiveCommand)) {
      const direct = parseDirectMultilineCommand(effectiveCommand, options);
      if (direct) {
        return { kind: "direct-multiline", bin: direct.bin, args: direct.args };
      }
      return {
        kind: "direct-multiline-error",
        error: "Multiline quoted arguments combined with shell operators are not supported by cmd.exe on Windows; use a script file or PowerShell syntax."
      };
    }
    return { kind: "cmd-multiline-batch", command: effectiveCommand };
  }
  const directSingle = parseDirectWindowsInlineScriptCommand(effectiveCommand, options);
  if (directSingle) {
    return { kind: "direct-single", bin: directSingle.bin, args: directSingle.args };
  }
  return { kind: "cmd-single", command: effectiveCommand };
}
async function runShellCommandAsync(command, options) {
  if (options.signal?.aborted) {
    return {
      exitCode: null,
      signal: null,
      timedOut: false,
      aborted: true,
      durationMs: 0,
      stdout: "",
      stderr: "",
      truncated: false
    };
  }
  const effectiveOptions = {
    ...options,
    env: withNonInteractiveGitEnv(options.env)
  };
  if (process.platform === "win32") {
    const route = planWindowsShellRoute(command, {
      cwd: effectiveOptions.cwd,
      env: effectiveOptions.env,
      platform: process.platform
    });
    switch (route.kind) {
      case "explicit-ps-single": {
        const explicitExecPath = await resolveExplicitWindowsPowerShellExecPath(
          route.requestedBin
        );
        if (explicitExecPath) {
          const utf8Command = buildPowerShellUtf8Command(route.script);
          return runPowerShellScript(
            explicitExecPath,
            [],
            utf8Command,
            false,
            effectiveOptions
          );
        }
        return spawnAndCollect(route.effectiveCommand, [], true, effectiveOptions);
      }
      case "explicit-ps-multiline": {
        const explicitExecPath = await resolveExplicitWindowsPowerShellExecPath(route.requestedBin) ?? route.bin;
        const scriptBody = buildPowerShellUtf8Command(route.script);
        return runPowerShellScript(
          explicitExecPath,
          route.flags,
          scriptBody,
          true,
          effectiveOptions
        );
      }
      case "explicit-ps-multiline-error":
      case "direct-multiline-error":
        return {
          exitCode: null,
          signal: null,
          timedOut: false,
          durationMs: 0,
          stdout: "",
          stderr: "",
          truncated: false,
          error: route.error
        };
      case "powershell": {
        const psBin = await resolveWindowsPowerShell();
        if (effectiveOptions.signal?.aborted) {
          return {
            exitCode: null,
            signal: null,
            timedOut: false,
            aborted: true,
            durationMs: 0,
            stdout: "",
            stderr: "",
            truncated: false
          };
        }
        if (psBin) {
          const utf8Command = buildPowerShellUtf8Command(route.command);
          return runPowerShellScript(
            cachedWindowsPowerShellExecPath ?? psBin,
            [],
            utf8Command,
            route.isMultiline,
            effectiveOptions
          );
        }
        if (route.isMultiline) {
          return {
            exitCode: null,
            signal: null,
            timedOut: false,
            durationMs: 0,
            stdout: "",
            stderr: "",
            truncated: false,
            error: "Multiline PowerShell command requires pwsh or powershell.exe on Windows, which was not found."
          };
        }
        return spawnAndCollect(route.command, [], true, effectiveOptions);
      }
      case "direct-single":
      case "direct-multiline":
        return spawnAndCollect(route.bin, route.args, false, effectiveOptions);
      case "cmd-multiline-batch":
        return runWindowsMultilineCmdBatch(route.command, effectiveOptions);
      case "cmd-single":
        return spawnAndCollect(route.command, [], true, effectiveOptions);
    }
  }
  return spawnAndCollect(command, [], true, effectiveOptions);
}
function getHomeDirSafe(env = process.env, platform = process.platform) {
  try {
    if (platform === "win32") {
      const driveHome = env.HOMEDRIVE && env.HOMEPATH ? `${env.HOMEDRIVE}${env.HOMEPATH}` : "";
      return env.USERPROFILE || driveHome || env.HOME || os2.homedir();
    }
    return env.HOME || env.USERPROFILE || os2.homedir();
  } catch {
    return "";
  }
}
function isExecutableFileSync(filePath, platform = process.platform) {
  try {
    const st = fs4.statSync(filePath);
    if (!st.isFile()) return false;
    if (platform !== "win32") {
      fs4.accessSync(filePath, fs4.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}
function findBinaryInPathSync(binName, pathValue, platform = process.platform) {
  if (!pathValue) return null;
  const exts = platform === "win32" ? /\.(?:exe|com)$/i.test(binName) ? [""] : [".exe", ".com"] : [""];
  const delim = platform === "win32" ? ";" : ":";
  for (const rawDir of pathValue.split(delim)) {
    const dir = rawDir.trim().replace(/^"+|"+$/g, "").trim();
    if (!dir) continue;
    const pathMod = platform === "win32" && (process.platform === "win32" || /^[A-Za-z]:[\\/]|^\\\\/.test(dir) || dir.includes("\\")) ? path4.win32 : path4.posix;
    for (const ext of exts) {
      const candidate = pathMod.join(dir, `${binName}${ext}`);
      if (isExecutableFileSync(candidate, platform)) {
        return candidate;
      }
    }
  }
  return null;
}
function getBundledRipgrepCandidates(platform = process.platform, env = process.env, homeDir = getHomeDirSafe(env, platform)) {
  const pathMod = platform === "win32" ? path4.win32 : path4.posix;
  const rgName = platform === "win32" ? "rg.exe" : "rg";
  const resourceDirs = platform === "darwin" ? ["Resources", "resources"] : ["resources"];
  const relSuffixes = [
    pathMod.join("app", "node_modules", "@vscode", "ripgrep", "bin", rgName),
    pathMod.join(
      "app",
      "node_modules.asar.unpacked",
      "@vscode",
      "ripgrep",
      "bin",
      rgName
    )
  ];
  const appRoots = [];
  if (env.AGY_FAST_IDE_ROOT?.trim()) {
    appRoots.push(env.AGY_FAST_IDE_ROOT.trim());
  }
  if (platform === "darwin") {
    const roots = ["/Applications", ...homeDir ? [pathMod.join(homeDir, "Applications")] : []];
    for (const r of roots) {
      for (const app of [
        "Antigravity IDE.app",
        "Antigravity.app",
        "Visual Studio Code.app",
        "Cursor.app"
      ]) {
        appRoots.push(pathMod.join(r, app, "Contents"));
      }
    }
  } else if (platform === "win32") {
    for (const base of [
      env.LOCALAPPDATA ? pathMod.join(env.LOCALAPPDATA, "Programs") : "",
      env.ProgramFiles || "",
      env["ProgramFiles(x86)"] || ""
    ]) {
      if (!base) continue;
      for (const app of ["Antigravity IDE", "Antigravity", "Microsoft VS Code", "cursor"]) {
        appRoots.push(pathMod.join(base, app));
      }
    }
  } else {
    for (const dir of [
      "/opt/antigravity-ide",
      "/usr/share/antigravity-ide",
      "/opt/Antigravity",
      "/usr/share/code",
      "/opt/visual-studio-code",
      "/usr/share/cursor"
    ]) {
      appRoots.push(dir);
    }
  }
  const out = [];
  for (const root of appRoots) {
    for (const resDir of resourceDirs) {
      for (const rel of relSuffixes) {
        out.push(pathMod.join(root, resDir, rel));
      }
    }
  }
  return out;
}
function resolveBundledRipgrepBinary(env = process.env, platform = process.platform) {
  const explicitRg = env.AGY_FAST_RG_PATH?.trim();
  if (explicitRg) {
    return isExecutableFileSync(explicitRg, platform) ? path4.resolve(explicitRg) : null;
  }
  if (env.AGY_FAST_DISABLE_BUNDLED_RG === "1") return null;
  const homeDir = getHomeDirSafe(env, platform);
  for (const cand of getBundledRipgrepCandidates(platform, env, homeDir)) {
    if (isExecutableFileSync(cand, platform)) {
      return cand;
    }
  }
  return null;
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
    return platform === "win32" || platform === "darwin" ? path4.resolve(cleaned).toLowerCase() : path4.resolve(cleaned);
  };
  const seen = new Set(existing.map(compareNorm).filter(Boolean));
  const result = [...existing];
  const addDir = (dir) => {
    if (!dir) return;
    const norm = compareNorm(dir);
    if (!norm || seen.has(norm)) return;
    try {
      if (!fs4.statSync(dir).isDirectory()) return;
    } catch {
      return;
    }
    seen.add(norm);
    result.push(dir);
  };
  addDir(path4.dirname(process.execPath));
  if (platform !== "win32") {
    for (const stdDir of [
      home ? path4.join(home, ".local", "bin") : "",
      home ? path4.join(home, ".cargo", "bin") : "",
      home ? path4.join(home, ".volta", "bin") : "",
      home ? path4.join(home, ".bun", "bin") : "",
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
var cachedRgBinaryKey = null;
var cachedRgBinaryValue = null;
function resolveRipgrepBinary(env = process.env, platform = process.platform) {
  const { value: rawPath } = getEnvPathKeyAndValue(env, platform);
  const home = getHomeDirSafe(env, platform);
  const cacheKey = [
    platform,
    rawPath,
    home,
    env.LOCALAPPDATA ?? "",
    env.ProgramFiles ?? "",
    env["ProgramFiles(x86)"] ?? "",
    env.AGY_FAST_RG_PATH ?? "",
    env.AGY_FAST_IDE_ROOT ?? "",
    env.AGY_FAST_DISABLE_BUNDLED_RG ?? ""
  ].join("|");
  if (cachedRgBinaryKey === cacheKey) {
    return cachedRgBinaryValue;
  }
  let resolved = null;
  const explicitRg = env.AGY_FAST_RG_PATH?.trim();
  if (explicitRg) {
    resolved = isExecutableFileSync(explicitRg, platform) ? path4.resolve(explicitRg) : null;
  } else if (rawPath.trim() === "") {
    resolved = null;
  } else {
    const enrichedPath = buildEnrichedPath(env, platform);
    resolved = findBinaryInPathSync("rg", enrichedPath, platform) ?? resolveBundledRipgrepBinary(env, platform);
  }
  cachedRgBinaryKey = cacheKey;
  cachedRgBinaryValue = resolved;
  return resolved;
}
var TERMUX_DEFAULT_PREFIX = "/data/data/com.termux/files/usr";
var TERMUX_DEFAULT_SH = `${TERMUX_DEFAULT_PREFIX}/bin/sh`;
var NON_POSIX_SHELL_RE = /(?:^|\/)(?:fish|nu|nushell|csh|tcsh|pwsh)$/i;
function resolvePosixShellOption(env = process.env, platform = process.platform, checkExecutable = (p) => isExecutableFileSync(p, platform)) {
  if (platform === "win32") return true;
  const isAndroid = platform === "android";
  const rawPrefix = env.PREFIX?.trim() ?? "";
  const prefix = rawPrefix && path4.posix.isAbsolute(rawPrefix) ? path4.posix.normalize(rawPrefix).replace(/\/+$/, "") : "";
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
    candidates.push(path4.posix.join(prefix, "bin", "sh"));
  }
  const { value: rawPath } = getEnvPathKeyAndValue(env, platform);
  if (rawPath) {
    for (const rawDir of rawPath.split(":")) {
      const dir = rawDir.trim();
      if (dir && path4.posix.isAbsolute(dir)) {
        candidates.push(path4.posix.join(dir, "sh"));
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
  if (envShell && path4.posix.isAbsolute(envShell) && !NON_POSIX_SHELL_RE.test(envShell) && checkExecutable(envShell)) {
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
var WATCH_MODE_TIMEOUT_HINT = "Hint: command looks like a watch/dev-server process; pass --run or a non-watch command.";
var WINDOWS_CMD_SINGLE_QUOTE_HINT = "Hint: cmd.exe treats single quotes (') as literal characters, so unescaped <, >, |, &, or {} inside '...' can fail; use double quotes, PowerShell syntax, or a temporary script file.";
function detectWindowsCmdSingleQuoteHint(command, exitCode, platform = process.platform, options) {
  if (platform !== "win32" || exitCode === null || exitCode === 0) {
    return null;
  }
  const route = planWindowsShellRoute(command, options);
  if (route.kind !== "cmd-single" && route.kind !== "cmd-multiline-batch") {
    return null;
  }
  let inDouble = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (inDouble) {
      if (ch === "\\" && i + 1 < command.length && (command[i + 1] === "\\" || command[i + 1] === '"')) {
        i++;
        continue;
      }
      if (ch === '"') {
        if (command[i + 1] === '"') i++;
        else inDouble = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "'") {
      const prev = i > 0 ? command[i - 1] : "";
      if (i === 0 || /[\s=;|&({,]/.test(prev)) {
        const closeIdx = command.indexOf("'", i + 1);
        if (closeIdx !== -1) {
          const span = command.slice(i + 1, closeIdx);
          if (/[<>{}|&]/.test(span)) {
            return WINDOWS_CMD_SINGLE_QUOTE_HINT;
          }
          i = closeIdx;
        }
      }
    }
  }
  return null;
}
var UNQUOTED_ESCAPABLE_CHARS = /* @__PURE__ */ new Set([
  " ",
  "	",
  ";",
  "&",
  "|",
  "(",
  ")",
  '"',
  "'",
  "\\",
  "<",
  ">"
]);
var ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
var NPX_VALUE_FLAGS = /* @__PURE__ */ new Set([
  "-p",
  "--package",
  "-c",
  "--call",
  "--prefix",
  "--userconfig",
  "--cache"
]);
var NPM_EXEC_VALUE_FLAGS = /* @__PURE__ */ new Set([
  "-p",
  "--package",
  "-w",
  "--workspace",
  "--prefix",
  "--userconfig",
  "--cache"
]);
var PNPM_VALUE_FLAGS = /* @__PURE__ */ new Set([
  "-C",
  "--dir",
  "-F",
  "--filter",
  "--filter-prod",
  "--config"
]);
var YARN_VALUE_FLAGS = /* @__PURE__ */ new Set(["--cwd"]);
var BUN_VALUE_FLAGS = /* @__PURE__ */ new Set(["--cwd", "-p", "--package"]);
var ENV_VALUE_FLAGS = /* @__PURE__ */ new Set([
  "-u",
  "--unset",
  "-C",
  "--chdir",
  "-S",
  "--split-string"
]);
var YARN_NON_BIN_SUBCOMMANDS = /* @__PURE__ */ new Set([
  "run",
  "test",
  "install",
  "add",
  "remove",
  "up",
  "upgrade",
  "publish",
  "pack",
  "init",
  "config",
  "cache",
  "info",
  "list",
  "why",
  "audit",
  "outdated",
  "link",
  "unlink",
  "version",
  "login",
  "logout",
  "set",
  "plugin",
  "npm",
  "node",
  "workspaces",
  "help"
]);
var FALSE_FLAG_VALUES = /* @__PURE__ */ new Set(["", "false", "0", "no", "off"]);
var SHORT_W_WATCH_TOOLS = /* @__PURE__ */ new Set([
  "tsc",
  "webpack",
  "rollup",
  "esbuild",
  "vite",
  "swc",
  "nodemon",
  "mocha",
  "parcel",
  "sass",
  "tailwindcss",
  "babel"
]);
var ALWAYS_WATCH_TOOLS = /* @__PURE__ */ new Set(["nodemon", "ptw", "pytest-watch"]);
var DEV_SUBCOMMAND_TOOLS = /* @__PURE__ */ new Set(["vite", "next", "nuxt", "astro", "remix"]);
var WATCH_SUBCOMMAND_TOOLS = /* @__PURE__ */ new Set(["tsx", "cargo", "parcel"]);
function isPnpmDirectBinTool(name) {
  return name === "vitest" || name === "jest" || SHORT_W_WATCH_TOOLS.has(name) || ALWAYS_WATCH_TOOLS.has(name) || DEV_SUBCOMMAND_TOOLS.has(name) || WATCH_SUBCOMMAND_TOOLS.has(name);
}
var VITEST_NON_WATCH_SUBCOMMANDS = /* @__PURE__ */ new Set([
  "run",
  "bench",
  "typecheck",
  "list",
  "related"
]);
var VITEST_VALUE_FLAGS = /* @__PURE__ */ new Set([
  "-c",
  "--config",
  "-r",
  "--root",
  "--dir",
  "-t",
  "--testnamepattern",
  "--reporter",
  "--environment",
  "--pool",
  "--outputfile",
  "--project",
  "--mode",
  "--bail",
  "--retry",
  "--maxworkers",
  "--minworkers",
  "--maxconcurrency",
  "--testtimeout",
  "--hooktimeout",
  "--teardowntimeout",
  "--shard",
  "--exclude",
  "--include",
  "--setupfiles",
  "--globalsetup",
  "--merge-reports"
]);
var LONG_WATCH_FLAG_RE = /^--watch(?:all|-all|-files)?(?:=(.*))?$/i;
var NO_WATCH_FLAG_RE = /^--no-watch(?:all|-all|-files)?$/i;
var SHORT_W_FLAG_RE = /^-w(?:=(.*))?$/;
var RUN_FLAG_RE = /^--run(?:=(.*))?$/i;
function splitShellSegments(command) {
  const segments = [];
  let currentSegment = [];
  let buf = "";
  let inToken = false;
  let sawUnquotedChar = false;
  let sawQuotedSpan = false;
  const flushToken = () => {
    if (!inToken) return;
    currentSegment.push({
      value: buf,
      wasFullyQuoted: sawQuotedSpan && !sawUnquotedChar
    });
    buf = "";
    inToken = false;
    sawUnquotedChar = false;
    sawQuotedSpan = false;
  };
  const flushSegment = () => {
    flushToken();
    if (currentSegment.length > 0) {
      segments.push(currentSegment);
      currentSegment = [];
    }
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === "'") {
      inToken = true;
      sawQuotedSpan = true;
      i++;
      while (i < command.length && command[i] !== "'") {
        buf += command[i];
        i++;
      }
      continue;
    }
    if (ch === '"') {
      inToken = true;
      sawQuotedSpan = true;
      i++;
      while (i < command.length && command[i] !== '"') {
        const inner = command[i];
        if (inner === "\\" && i + 1 < command.length) {
          const next = command[i + 1];
          if (next === "\n") {
            i += 2;
            continue;
          }
          if (next === "\r" && command[i + 2] === "\n") {
            i += 3;
            continue;
          }
          if (next === '"' || next === "\\" || next === "$" || next === "`") {
            buf += next;
            i += 2;
            continue;
          }
        }
        buf += inner;
        i++;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      const next = command[i + 1];
      if (next === "\n") {
        i++;
        continue;
      }
      if (next === "\r" && command[i + 2] === "\n") {
        i += 2;
        continue;
      }
      if (UNQUOTED_ESCAPABLE_CHARS.has(next)) {
        inToken = true;
        sawUnquotedChar = true;
        buf += next;
        i++;
        continue;
      }
      inToken = true;
      sawUnquotedChar = true;
      buf += ch;
      continue;
    }
    if (ch === "\n" || ch === "\r" || ch === ";") {
      flushSegment();
      continue;
    }
    if (ch === " " || ch === "	") {
      flushToken();
      continue;
    }
    if (ch === "&") {
      const next = command[i + 1];
      if (next === "&") {
        flushSegment();
        i++;
        continue;
      }
      const prev = i > 0 ? command[i - 1] : "";
      if (prev === ">" || prev === "<" || next === ">") {
        inToken = true;
        sawUnquotedChar = true;
        buf += ch;
        continue;
      }
      flushSegment();
      continue;
    }
    if (ch === "|") {
      flushSegment();
      const next = command[i + 1];
      if (next === "|" || next === "&") {
        i++;
      }
      continue;
    }
    if (ch === "(" || ch === ")") {
      flushSegment();
      continue;
    }
    inToken = true;
    sawUnquotedChar = true;
    buf += ch;
  }
  flushSegment();
  return segments;
}
function normalizeCommandHead(rawToken) {
  const lastSep = Math.max(rawToken.lastIndexOf("/"), rawToken.lastIndexOf("\\"));
  const base = (lastSep >= 0 ? rawToken.slice(lastSep + 1) : rawToken).toLowerCase();
  return base.replace(/\.(?:exe|cmd|bat|ps1)$/, "");
}
function skipRunnerFlags(tokens, startIdx, valueFlags) {
  let idx = startIdx;
  while (idx < tokens.length) {
    const val = tokens[idx].value;
    if (val === "--") {
      return idx + 1;
    }
    if (!val.startsWith("-") || val === "-") {
      break;
    }
    idx++;
    if (!val.includes("=") && valueFlags.has(val) && idx < tokens.length) {
      idx++;
    }
  }
  return idx;
}
function unwrapSegmentCommand(tokens) {
  let idx = 0;
  for (let depth = 0; depth < 8 && idx < tokens.length; depth++) {
    while (idx < tokens.length && !tokens[idx].wasFullyQuoted && ENV_ASSIGNMENT_RE.test(tokens[idx].value)) {
      idx++;
    }
    if (idx >= tokens.length) return null;
    const head = normalizeCommandHead(tokens[idx].value);
    if (head === "env") {
      const nextIdx = skipRunnerFlags(tokens, idx + 1, ENV_VALUE_FLAGS);
      if (nextIdx > idx && nextIdx < tokens.length) {
        idx = nextIdx;
        continue;
      }
      break;
    }
    if (head === "cross-env") {
      if (idx + 1 < tokens.length) {
        idx += 1;
        continue;
      }
      break;
    }
    if (head === "npx") {
      const nextIdx = skipRunnerFlags(tokens, idx + 1, NPX_VALUE_FLAGS);
      if (nextIdx < tokens.length) {
        idx = nextIdx;
        continue;
      }
      break;
    }
    if (head === "bunx") {
      const nextIdx = skipRunnerFlags(tokens, idx + 1, BUN_VALUE_FLAGS);
      if (nextIdx < tokens.length) {
        idx = nextIdx;
        continue;
      }
      break;
    }
    if (head === "bun") {
      const subIdx = skipRunnerFlags(tokens, idx + 1, BUN_VALUE_FLAGS);
      if (subIdx < tokens.length && tokens[subIdx].value.toLowerCase() === "x") {
        const nextIdx = skipRunnerFlags(tokens, subIdx + 1, BUN_VALUE_FLAGS);
        if (nextIdx < tokens.length) {
          idx = nextIdx;
          continue;
        }
      }
      break;
    }
    if (head === "npm") {
      const subIdx = skipRunnerFlags(tokens, idx + 1, NPM_EXEC_VALUE_FLAGS);
      if (subIdx < tokens.length && tokens[subIdx].value.toLowerCase() === "exec") {
        const nextIdx = skipRunnerFlags(tokens, subIdx + 1, NPM_EXEC_VALUE_FLAGS);
        if (nextIdx < tokens.length) {
          idx = nextIdx;
          continue;
        }
      }
      break;
    }
    if (head === "pnpm") {
      const subIdx = skipRunnerFlags(tokens, idx + 1, PNPM_VALUE_FLAGS);
      if (subIdx < tokens.length) {
        const sub = tokens[subIdx].value.toLowerCase();
        if (sub === "exec" || sub === "dlx") {
          const nextIdx = skipRunnerFlags(tokens, subIdx + 1, PNPM_VALUE_FLAGS);
          if (nextIdx < tokens.length) {
            idx = nextIdx;
            continue;
          }
        } else if (isPnpmDirectBinTool(normalizeCommandHead(tokens[subIdx].value))) {
          idx = subIdx;
          continue;
        }
      }
      break;
    }
    if (head === "yarn") {
      let subIdx = skipRunnerFlags(tokens, idx + 1, YARN_VALUE_FLAGS);
      if (subIdx + 2 < tokens.length && tokens[subIdx].value.toLowerCase() === "workspace") {
        subIdx += 2;
      }
      if (subIdx < tokens.length) {
        const sub = tokens[subIdx].value.toLowerCase();
        if (sub === "dlx" || sub === "exec") {
          const nextIdx = skipRunnerFlags(tokens, subIdx + 1, YARN_VALUE_FLAGS);
          if (nextIdx < tokens.length) {
            idx = nextIdx;
            continue;
          }
        } else if (!YARN_NON_BIN_SUBCOMMANDS.has(sub)) {
          idx = subIdx;
          continue;
        }
      }
      break;
    }
    break;
  }
  if (idx >= tokens.length) return null;
  return {
    head: normalizeCommandHead(tokens[idx].value),
    args: tokens.slice(idx + 1)
  };
}
function findFirstPositionalArg(args, valueFlags, skipPlusPrefix = false) {
  for (let i = 0; i < args.length; i++) {
    const val = args[i].value;
    if (val === "--") return null;
    if (skipPlusPrefix && val.startsWith("+")) continue;
    if (val.startsWith("-") && val !== "-") {
      if (valueFlags && !val.includes("=") && valueFlags.has(val.toLowerCase()) && i + 1 < args.length) {
        i++;
      }
      continue;
    }
    return val;
  }
  return null;
}
function isSegmentWatchMode(tokens) {
  const unwrapped = unwrapSegmentCommand(tokens);
  if (!unwrapped) return false;
  const { head, args } = unwrapped;
  let watchFlagState = "none";
  let hasHelpOrVersion = false;
  let hasVitestNonWatchFlag = false;
  let sawDoubleDash = false;
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    const val = tok.value;
    if (val === "--" && !tok.wasFullyQuoted) {
      sawDoubleDash = true;
      continue;
    }
    if (sawDoubleDash) {
      continue;
    }
    if (!tok.wasFullyQuoted) {
      const lower = val.toLowerCase();
      if (lower === "--help" || val === "-h" || lower === "--version") {
        hasHelpOrVersion = true;
      }
      if (val === "-v" || val === "-V") {
        hasVitestNonWatchFlag = true;
      }
      const runMatch = RUN_FLAG_RE.exec(val);
      if (runMatch) {
        const inlineVal = runMatch[1];
        if (inlineVal === void 0) {
          const next = args[i + 1];
          const nextLower = next?.value.trim().toLowerCase();
          if (nextLower !== void 0 && FALSE_FLAG_VALUES.has(nextLower)) {
            i++;
          } else {
            hasVitestNonWatchFlag = true;
          }
        } else if (!FALSE_FLAG_VALUES.has(inlineVal.trim().toLowerCase())) {
          hasVitestNonWatchFlag = true;
        }
        continue;
      }
    }
    if (NO_WATCH_FLAG_RE.test(val)) {
      watchFlagState = "off";
      continue;
    }
    const longWatchMatch = LONG_WATCH_FLAG_RE.exec(val);
    if (longWatchMatch) {
      const inlineVal = longWatchMatch[1];
      if (inlineVal !== void 0) {
        if (FALSE_FLAG_VALUES.has(inlineVal.trim().toLowerCase())) {
          watchFlagState = "off";
        } else if (!tok.wasFullyQuoted) {
          watchFlagState = "on";
        }
      } else {
        const next = args[i + 1];
        const nextLower = next?.value.trim().toLowerCase();
        if (nextLower !== void 0 && FALSE_FLAG_VALUES.has(nextLower)) {
          watchFlagState = "off";
          i++;
        } else if (!tok.wasFullyQuoted) {
          watchFlagState = "on";
        }
      }
      continue;
    }
    if (SHORT_W_WATCH_TOOLS.has(head) && !tok.wasFullyQuoted) {
      const shortWMatch = SHORT_W_FLAG_RE.exec(val);
      if (shortWMatch) {
        const inlineVal = shortWMatch[1];
        if (inlineVal !== void 0) {
          if (FALSE_FLAG_VALUES.has(inlineVal.trim().toLowerCase())) {
            watchFlagState = "off";
          } else {
            watchFlagState = "on";
          }
        } else {
          const next = args[i + 1];
          const nextLower = next?.value.trim().toLowerCase();
          if (nextLower !== void 0 && FALSE_FLAG_VALUES.has(nextLower)) {
            watchFlagState = "off";
            i++;
          } else {
            watchFlagState = "on";
          }
        }
      }
    }
  }
  if (hasHelpOrVersion) return false;
  if (head === "vitest" && hasVitestNonWatchFlag) return false;
  if (watchFlagState === "on") return true;
  if (ALWAYS_WATCH_TOOLS.has(head)) {
    return watchFlagState !== "off";
  }
  if (head === "vitest") {
    if (watchFlagState === "off") return false;
    const subcmd = findFirstPositionalArg(args, VITEST_VALUE_FLAGS);
    if (subcmd && VITEST_NON_WATCH_SUBCOMMANDS.has(subcmd.toLowerCase())) {
      return false;
    }
    return true;
  }
  if (DEV_SUBCOMMAND_TOOLS.has(head)) {
    const subcmd = findFirstPositionalArg(args);
    return subcmd?.toLowerCase() === "dev";
  }
  if (WATCH_SUBCOMMAND_TOOLS.has(head)) {
    const subcmd = findFirstPositionalArg(args, void 0, head === "cargo");
    return subcmd?.toLowerCase() === "watch";
  }
  return false;
}
function detectWatchModeHint(command) {
  const trimmed = command.trim();
  if (!trimmed) return null;
  const unwrapped = unwrapTrivialWindowsPowerShellCommand(trimmed);
  const effective = unwrapped !== trimmed ? unwrapped : extractExplicitWindowsPowerShellInvocation(trimmed)?.script ?? trimmed;
  for (const segment of splitShellSegments(effective)) {
    if (isSegmentWatchMode(segment)) {
      return WATCH_MODE_TIMEOUT_HINT;
    }
  }
  return null;
}
function buildNonInteractiveCheckEnv(baseEnv, platform = process.platform) {
  const effectiveBase = baseEnv === void 0 || baseEnv === process.env ? buildSpawnEnv(process.env, platform) : baseEnv;
  const result = { ...effectiveBase };
  if (!hasDefinedEnvKey(effectiveBase, "CI", platform)) {
    result.CI = "1";
  }
  return result;
}
var cachedRgAvailable = null;
var cachedRgAvailableBin = null;
var pendingRgProbe = null;
var pendingRgProbeBin = null;
async function isRipgrepAvailable() {
  const rgBin = resolveRipgrepBinary(process.env);
  if (!rgBin) {
    cachedRgAvailable = false;
    cachedRgAvailableBin = null;
    pendingRgProbe = null;
    pendingRgProbeBin = null;
    return false;
  }
  if (cachedRgAvailable !== null && cachedRgAvailableBin === rgBin) {
    return cachedRgAvailable;
  }
  if (pendingRgProbe && pendingRgProbeBin === rgBin) {
    return pendingRgProbe;
  }
  let probe = null;
  probe = (async () => {
    try {
      const res = await execBinaryAsync(rgBin, ["--version"], {
        cwd: os2.tmpdir(),
        timeoutMs: 2e3,
        maxOutputBytes: 4096
      });
      const available = !res.error && !res.timedOut && res.exitCode === 0;
      if (!res.timedOut && pendingRgProbe === probe) {
        cachedRgAvailable = available;
        cachedRgAvailableBin = rgBin;
      }
      return available;
    } finally {
      if (pendingRgProbe === probe) {
        pendingRgProbe = null;
        pendingRgProbeBin = null;
      }
    }
  })();
  pendingRgProbe = probe;
  pendingRgProbeBin = rgBin;
  return probe;
}

// src/utils/path-suggest.ts
import { promises as fs6 } from "node:fs";
import path6 from "node:path";

// src/utils/fuzzy-match.ts
function findContiguousIndex(haystack, needle) {
  const maxStart = haystack.length - needle.length;
  for (let start = 0; start <= maxStart; start++) {
    let matched = true;
    for (let offset = 0; offset < needle.length; offset++) {
      if (haystack[start + offset] !== needle[offset]) {
        matched = false;
        break;
      }
    }
    if (matched) return start;
  }
  return -1;
}
function isAscii(text) {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 127) return false;
  }
  return true;
}
function isWordBoundaryAt(rawTarget, idx) {
  const next = idx + 1 < rawTarget.length ? rawTarget.charCodeAt(idx + 1) : 0;
  const nextIsWord = next >= 97 && next <= 122 || next >= 65 && next <= 90 || next >= 48 && next <= 57;
  if (!nextIsWord) return false;
  if (idx <= 0) return true;
  const prev = rawTarget.charCodeAt(idx - 1);
  if (prev === 47 || prev === 45 || prev === 95 || prev === 46 || prev === 32) {
    return true;
  }
  const cur = rawTarget.charCodeAt(idx);
  return prev >= 97 && prev <= 122 && cur >= 65 && cur <= 90;
}
function subsequenceCost(needle, haystack) {
  if (!needle) return 2147483647;
  if (isAscii(needle) && isAscii(haystack)) {
    const query2 = needle.toLowerCase();
    const lowered2 = haystack.toLowerCase();
    const contiguousAt2 = lowered2.indexOf(query2);
    if (contiguousAt2 >= 0) {
      return contiguousAt2 === 0 ? -100 : -60 + Math.min(25, contiguousAt2);
    }
    const qLen = query2.length;
    const hLen = lowered2.length;
    let bestCost;
    let searchFrom = 0;
    let attempts = 0;
    while (searchFrom <= hLen - qLen && attempts < 64) {
      const startPos = lowered2.indexOf(query2[0], searchFrom);
      if (startPos < 0 || startPos > hLen - qLen) break;
      attempts++;
      searchFrom = startPos + 1;
      let cursor2 = startPos + 1;
      let prevMatch = startPos;
      let consecutiveHits = 0;
      let boundaryHits = isWordBoundaryAt(haystack, startPos) ? 1 : 0;
      let failed = false;
      for (let i = 1; i < qLen; i++) {
        const targetCode = query2.charCodeAt(i);
        while (cursor2 < hLen && lowered2.charCodeAt(cursor2) !== targetCode) cursor2++;
        if (cursor2 === hLen) {
          failed = true;
          break;
        }
        if (cursor2 === prevMatch + 1) {
          consecutiveHits++;
        } else if (isWordBoundaryAt(haystack, cursor2)) {
          boundaryHits++;
        }
        prevMatch = cursor2;
        cursor2++;
      }
      if (failed) break;
      const gapPenalty = Math.max(0, prevMatch - startPos + 1 - qLen) * 2;
      const bonus = (startPos === 0 ? 8 : 0) + Math.min(24, consecutiveHits * 6 + boundaryHits * 5);
      const cost = Math.max(-30, gapPenalty - bonus);
      if (bestCost === void 0 || cost < bestCost) {
        bestCost = cost;
      }
    }
    return bestCost;
  }
  const lowered = [...haystack.toLowerCase()];
  const query = [...needle.toLowerCase()];
  const contiguousAt = findContiguousIndex(lowered, query);
  if (contiguousAt >= 0) {
    return contiguousAt === 0 ? -100 : -60 + Math.min(25, contiguousAt);
  }
  let cursor = 0;
  let last = -1;
  for (const ch of query) {
    while (cursor < lowered.length && lowered[cursor] !== ch) cursor++;
    if (cursor === lowered.length) return void 0;
    last = cursor++;
  }
  let backCursor = last;
  let first = last;
  for (let i = query.length - 1; i >= 0; i--) {
    const ch = query[i];
    while (backCursor >= 0 && lowered[backCursor] !== ch) backCursor--;
    first = backCursor--;
  }
  return Math.max(0, last - first + 1 - query.length) - (first === 0 ? 20 : 0);
}
function scoreSubsequence(query, target) {
  const cost = subsequenceCost(query, target);
  return cost === void 0 ? -1 : Math.max(1, 1e3 - cost);
}
function prepareFuzzyTokens(query) {
  const trimmed = query.trim().replace(/\\/g, "/");
  if (!trimmed) return [];
  return trimmed.split(/\s+/).filter(Boolean).map((raw) => ({
    raw,
    lower: raw.toLowerCase(),
    hasSlash: raw.includes("/")
  }));
}
function scorePreparedTokens(tokens, candidatePosix) {
  if (tokens.length === 0) return -1;
  const slashIdx = candidatePosix.lastIndexOf("/");
  const basename = slashIdx === -1 ? candidatePosix : candidatePosix.slice(slashIdx + 1);
  const lowerBase = basename.toLowerCase();
  let totalScore = 0;
  for (const tok of tokens) {
    const fullScore = scoreSubsequence(tok.raw, candidatePosix);
    if (fullScore < 0) return -1;
    const baseScore = !tok.hasSlash ? scoreSubsequence(tok.raw, basename) : -1;
    totalScore += baseScore >= 0 ? Math.max(fullScore, baseScore + 45) : fullScore;
    if (lowerBase === tok.lower) totalScore += 60;
  }
  return totalScore;
}
function fuzzyScorePath(query, candidatePosix) {
  return scorePreparedTokens(prepareFuzzyTokens(query), candidatePosix);
}
function rankFuzzyPaths(query, candidates, maxResults) {
  const tokens = prepareFuzzyTokens(query);
  if (tokens.length === 0) return { matches: [], totalMatched: 0 };
  const scored = [];
  for (const candidate of candidates) {
    const score = scorePreparedTokens(tokens, candidate);
    if (score >= 0) scored.push({ path: candidate, score });
  }
  scored.sort((a, b) => b.score - a.score || a.path.length - b.path.length || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    matches: scored.slice(0, maxResults),
    totalMatched: scored.length
  };
}

// src/utils/workspace-cache.ts
import { promises as fs5 } from "node:fs";
import path5 from "node:path";
var OUTLINE_CACHE_MAX_ENTRIES = 256;
var FILE_INDEX_CACHE_MAX_WORKSPACES = 4;
var FILE_INDEX_CACHE_TTL_MS = 5e3;
var FILE_INDEX_MAX_FILES = 15e3;
var FILE_INDEX_MAX_DIRS = 2e3;
var outlineCache = /* @__PURE__ */ new Map();
var fileIndexCache = /* @__PURE__ */ new Map();
var inFlightFileIndex = /* @__PURE__ */ new Map();
var fileIndexGeneration = 0;
function normalizeCachePath(p) {
  const resolved = path5.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
function normalizeInvalidationPath(p) {
  const resolved = path5.resolve(p);
  return process.platform === "win32" || process.platform === "darwin" ? resolved.toLowerCase() : resolved;
}
function getWorkspaceFileIndexGeneration() {
  return fileIndexGeneration;
}
function fileIndexKey(rootDir, includeHidden, respectGitignore = false) {
  return `${normalizeCachePath(rootDir)}\0${includeHidden ? "1" : "0"}\0${respectGitignore ? "1" : "0"}`;
}
function statMatchesOutline(stat, entry) {
  if (stat.mtimeMs !== entry.mtimeMs || stat.ctimeMs !== entry.ctimeMs || stat.size !== entry.size) {
    return false;
  }
  if (entry.ino !== 0 && stat.ino !== entry.ino) return false;
  if (entry.dev !== 0 && stat.dev !== entry.dev) return false;
  return true;
}
async function isStableOutlineRead(absPath, before, bytesRead) {
  if (bytesRead !== before.size) return false;
  const after = await fs5.stat(absPath).catch(() => null);
  return Boolean(after?.isFile() && statMatchesOutline(after, before));
}
function getCachedOutline(absPath, stat) {
  const key = normalizeCachePath(absPath);
  const entry = outlineCache.get(key);
  if (!entry) return null;
  if (!statMatchesOutline(stat, entry)) {
    outlineCache.delete(key);
    return null;
  }
  outlineCache.delete(key);
  outlineCache.set(key, entry);
  return entry;
}
function setCachedOutline(absPath, stat, data) {
  const key = normalizeCachePath(absPath);
  if (outlineCache.has(key)) {
    outlineCache.delete(key);
  } else if (outlineCache.size >= OUTLINE_CACHE_MAX_ENTRIES) {
    const oldestKey = outlineCache.keys().next().value;
    if (oldestKey !== void 0) {
      outlineCache.delete(oldestKey);
    }
  }
  outlineCache.set(key, {
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    size: stat.size,
    ino: typeof stat.ino === "number" ? stat.ino : 0,
    dev: typeof stat.dev === "number" ? stat.dev : 0,
    lineCount: data.lineCount,
    encoding: data.encoding,
    symbols: data.symbols
  });
}
function invalidateCachedOutline(absPath) {
  const key = normalizeCachePath(absPath);
  outlineCache.delete(key);
  if (process.platform === "darwin") {
    const lower = key.toLowerCase();
    for (const cachedKey of outlineCache.keys()) {
      if (cachedKey.toLowerCase() === lower) {
        outlineCache.delete(cachedKey);
      }
    }
  }
}
function isPathUnderRoot(normTarget, normRoot) {
  return normTarget === normRoot || normTarget.startsWith(normRoot.endsWith(path5.sep) ? normRoot : `${normRoot}${path5.sep}`);
}
function invalidateWorkspaceFileIndexForPath(absPath) {
  fileIndexGeneration++;
  const normTarget = normalizeInvalidationPath(absPath);
  for (const [key, entry] of fileIndexCache.entries()) {
    const normRoot = normalizeInvalidationPath(entry.rootDir);
    const normRealRoot = entry.realRootDir ? normalizeInvalidationPath(entry.realRootDir) : null;
    if (isPathUnderRoot(normTarget, normRoot) || normRealRoot !== null && isPathUnderRoot(normTarget, normRealRoot)) {
      fileIndexCache.delete(key);
    }
  }
}
function isIgnoreConfigBasename(filePath) {
  const base = path5.basename(filePath);
  return base === ".gitignore" || base === ".ignore" || base === ".rgignore";
}
function invalidateCachesAfterWrite(writtenAbsPaths, createdAny) {
  for (const p of writtenAbsPaths) {
    invalidateCachedOutline(p);
    if (createdAny || isIgnoreConfigBasename(p)) {
      invalidateWorkspaceFileIndexForPath(p);
    }
  }
}
function getCachedWorkspaceFileIndex(rootDir, includeHidden = false, nowMs = Date.now(), ttlMs = FILE_INDEX_CACHE_TTL_MS, respectGitignore = false) {
  const key = fileIndexKey(rootDir, includeHidden, respectGitignore);
  const entry = fileIndexCache.get(key);
  if (!entry) return null;
  if (nowMs - entry.createdAtMs > ttlMs) {
    fileIndexCache.delete(key);
    return null;
  }
  fileIndexCache.delete(key);
  fileIndexCache.set(key, entry);
  return entry;
}
function storeWorkspaceFileIndex(entry, expectedGeneration) {
  if (entry.truncated || entry.timedOut || entry.dirsTruncated) return;
  if (expectedGeneration !== void 0 && expectedGeneration !== fileIndexGeneration) {
    return;
  }
  const key = fileIndexKey(
    entry.rootDir,
    entry.includeHidden,
    entry.respectGitignore ?? false
  );
  if (fileIndexCache.has(key)) {
    fileIndexCache.delete(key);
  } else if (fileIndexCache.size >= FILE_INDEX_CACHE_MAX_WORKSPACES) {
    const oldestKey = fileIndexCache.keys().next().value;
    if (oldestKey !== void 0) {
      fileIndexCache.delete(oldestKey);
    }
  }
  fileIndexCache.set(key, entry);
}
async function getOrBuildWorkspaceFileIndex(rootDir, options = {}) {
  const resolvedRoot = path5.resolve(rootDir);
  const includeHidden = options.includeHidden ?? false;
  const respectGitignore = options.respectGitignore ?? false;
  const ttlMs = options.ttlMs ?? FILE_INDEX_CACHE_TTL_MS;
  const cached = getCachedWorkspaceFileIndex(
    resolvedRoot,
    includeHidden,
    Date.now(),
    ttlMs,
    respectGitignore
  );
  if (cached) return cached;
  const maxFiles = Math.min(options.maxFiles ?? FILE_INDEX_MAX_FILES, FILE_INDEX_MAX_FILES);
  const maxDirs = Math.min(options.maxDirs ?? FILE_INDEX_MAX_DIRS, FILE_INDEX_MAX_DIRS);
  const timeoutMs = options.timeoutMs ?? 80;
  const baseKey = fileIndexKey(resolvedRoot, includeHidden, respectGitignore);
  const inFlightKey = `${baseKey}\0${maxFiles}\0${maxDirs}`;
  const existing = inFlightFileIndex.get(inFlightKey);
  if (existing) return existing;
  const startGen = fileIndexGeneration;
  const promise = (async () => {
    try {
      const [st, realRootDir] = await Promise.all([
        fs5.stat(resolvedRoot),
        fs5.realpath(resolvedRoot).catch(() => resolvedRoot)
      ]);
      if (!st.isDirectory()) {
        return {
          rootDir: resolvedRoot,
          realRootDir,
          includeHidden,
          files: [],
          truncated: false,
          timedOut: false,
          dirsTruncated: false,
          createdAtMs: Date.now()
        };
      }
      const walked = await walkFiles(resolvedRoot, {
        maxFiles,
        maxDirs,
        includeHidden,
        respectGitignore,
        timeoutMs
      });
      const index = {
        rootDir: resolvedRoot,
        realRootDir,
        includeHidden,
        respectGitignore,
        files: walked.files,
        truncated: walked.truncated,
        timedOut: Boolean(walked.timedOut),
        dirsTruncated: Boolean(walked.dirsTruncated),
        createdAtMs: Date.now()
      };
      storeWorkspaceFileIndex(index, startGen);
      return index;
    } catch {
      return {
        rootDir: resolvedRoot,
        includeHidden,
        files: [],
        truncated: false,
        timedOut: false,
        dirsTruncated: false,
        createdAtMs: Date.now()
      };
    }
  })();
  inFlightFileIndex.set(inFlightKey, promise);
  try {
    return await promise;
  } finally {
    if (inFlightFileIndex.get(inFlightKey) === promise) {
      inFlightFileIndex.delete(inFlightKey);
    }
  }
}

// src/utils/path-suggest.ts
var DEFAULT_MAX_SUGGESTIONS = 3;
var DEFAULT_SUGGEST_TIMEOUT_MS = 40;
var GENERIC_TOKENS = /* @__PURE__ */ new Set([
  "index",
  "main",
  "test",
  "tests",
  "spec",
  "types",
  "utils",
  "util",
  "common",
  "helper",
  "helpers"
]);
var CASE_INSENSITIVE_FS = process.platform === "win32" || process.platform === "darwin";
function normPathKey(p) {
  return CASE_INSENSITIVE_FS ? p.toLowerCase() : p;
}
function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}
function relativeNormalized(rootDir, candidatePath) {
  if (!CASE_INSENSITIVE_FS) return path6.relative(rootDir, candidatePath);
  return path6.relative(rootDir.toLowerCase(), candidatePath.toLowerCase());
}
function relativePreservingTargetCase(rootDir, candidatePath) {
  if (!CASE_INSENSITIVE_FS) return path6.relative(rootDir, candidatePath);
  const relNorm = path6.relative(rootDir.toLowerCase(), candidatePath.toLowerCase());
  if (relNorm === "" || relNorm === ".." || relNorm.startsWith(`..${path6.sep}`) || path6.isAbsolute(relNorm)) {
    return relNorm;
  }
  const rootPrefix = rootDir.endsWith(path6.sep) ? rootDir : `${rootDir}${path6.sep}`;
  if (candidatePath.toLowerCase().startsWith(rootPrefix.toLowerCase())) {
    return candidatePath.slice(rootPrefix.length);
  }
  return path6.relative(rootDir, candidatePath);
}
function isWithinResolvedDir(rootDir, candidatePath) {
  const rel = relativeNormalized(rootDir, candidatePath);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path6.sep}`) && !path6.isAbsolute(rel);
}
function isSameOrWithinResolvedDir(rootDir, candidatePath) {
  const rel = relativeNormalized(rootDir, candidatePath);
  return rel === "" || rel !== ".." && !rel.startsWith(`..${path6.sep}`) && !path6.isAbsolute(rel);
}
function stripExt(name) {
  const idx = name.lastIndexOf(".");
  return idx > 0 ? name.slice(0, idx) : name;
}
function extOf(name) {
  const idx = name.lastIndexOf(".");
  return idx > 0 ? name.slice(idx).toLowerCase() : "";
}
function splitIdentifierTokens(name) {
  const stem = stripExt(name);
  const spaced = stem.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
  return spaced.toLowerCase().split(/[^a-z0-9]+/).filter((tok) => tok.length >= 2);
}
function boundedEditDistance(a, b, maxDist) {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > maxDist) return maxDist + 1;
  if (a === b) return 0;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev2 = new Array(n + 1).fill(0);
  let prev = new Array(n + 1);
  let curr = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    let rowMin = i;
    const ai = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const bj = b.charCodeAt(j - 1);
      const cost = ai === bj ? 0 : 1;
      let val = Math.min(
        prev[j] + 1,
        curr[j - 1] + 1,
        prev[j - 1] + cost
      );
      if (i > 1 && j > 1 && ai === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === bj) {
        val = Math.min(val, prev2[j - 2] + 1);
      }
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev2;
    prev2 = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}
function scoreBasenameSimilarity(queryBase, candBase) {
  const qLower = queryBase.toLowerCase();
  const cLower = candBase.toLowerCase();
  if (qLower === cLower) return 2e3;
  const qStem = stripExt(qLower);
  const cStem = stripExt(cLower);
  const qExt = extOf(qLower);
  const cExt = extOf(cLower);
  if (qStem.length >= 2 && qStem === cStem) {
    return 1850;
  }
  let best = -1;
  const maxLen = Math.max(qLower.length, cLower.length);
  if (maxLen >= 3 && maxLen <= 64) {
    const allowed = Math.min(3, Math.max(1, Math.floor(maxLen * 0.35)));
    const dist = boundedEditDistance(qLower, cLower, allowed);
    if (dist <= allowed && maxLen - dist >= 2) {
      best = Math.max(best, 1750 - dist * 160);
    }
  }
  const maxStemLen = Math.max(qStem.length, cStem.length);
  if (maxStemLen >= 3 && maxStemLen <= 64) {
    const allowedStem = Math.min(3, Math.max(1, Math.floor(maxStemLen * 0.35)));
    const stemDist = boundedEditDistance(qStem, cStem, allowedStem);
    if (stemDist <= allowedStem && maxStemLen - stemDist >= 2) {
      const extBonus = qExt && qExt === cExt ? 60 : 0;
      best = Math.max(best, 1620 - stemDist * 160 + extBonus);
    }
  }
  if (qLower.length >= 3) {
    const sub = fuzzyScorePath(queryBase, candBase);
    if (sub >= 980) {
      best = Math.max(best, sub + 200);
    }
    if (qStem.length >= 3) {
      const stemSub = fuzzyScorePath(qStem, cStem);
      if (stemSub >= 1020) {
        const extBonus = qExt && qExt === cExt ? 60 : 0;
        best = Math.max(best, stemSub + 140 + extBonus);
      }
    }
  }
  const qTokens = splitIdentifierTokens(queryBase);
  const cTokens = splitIdentifierTokens(candBase);
  if (qTokens.length >= 1 && cTokens.length >= 1) {
    const cSet = new Set(cTokens);
    const shared = qTokens.filter((t) => cSet.has(t));
    const meaningfulShared = shared.filter((t) => t.length >= 3 && !GENERIC_TOKENS.has(t));
    const unionSize = (/* @__PURE__ */ new Set([...qTokens, ...cTokens])).size;
    const jaccard = unionSize > 0 ? shared.length / unionSize : 0;
    const sameExt = Boolean(qExt && qExt === cExt);
    if (meaningfulShared.length >= 2 || meaningfulShared.length >= 1 && meaningfulShared[0].length >= 4 && sameExt && jaccard >= 0.34) {
      best = Math.max(
        best,
        1050 + meaningfulShared.length * 90 + Math.round(jaccard * 200) + (sameExt ? 50 : 0)
      );
    }
  }
  return best;
}
function scoreFullPathCandidate(queryRelPosix, queryBase, candRelPosix) {
  const slashIdx = candRelPosix.lastIndexOf("/");
  const candBase = slashIdx === -1 ? candRelPosix : candRelPosix.slice(slashIdx + 1);
  const baseScore = scoreBasenameSimilarity(queryBase, candBase);
  const queryDir = queryRelPosix.includes("/") ? queryRelPosix.slice(0, queryRelPosix.lastIndexOf("/")) : "";
  const candDir = slashIdx === -1 ? "" : candRelPosix.slice(0, slashIdx);
  if (baseScore >= 0) {
    let dirBonus = 0;
    if (queryDir && candDir) {
      if (queryDir.toLowerCase() === candDir.toLowerCase()) {
        dirBonus = 220;
      } else {
        const dirFuzzy = fuzzyScorePath(queryDir, candDir);
        if (dirFuzzy >= 950) dirBonus = 110;
        else if (boundedEditDistance(queryDir.toLowerCase(), candDir.toLowerCase(), 2) <= 2) {
          dirBonus = 140;
        }
      }
    }
    return baseScore + dirBonus;
  }
  if (queryRelPosix.includes("/") && queryRelPosix.length >= 6) {
    const fullFuzzy = fuzzyScorePath(queryRelPosix, candRelPosix);
    if (fullFuzzy >= 1030) return fullFuzzy;
  }
  return -1;
}
function isGitInternalRel(relPosix) {
  return relPosix.split("/").some((seg) => seg.toLowerCase() === ".git");
}
async function resolveSafeSymlinkCandidate(absEntryPath, realCwd, allowDirs) {
  try {
    const realEntry = await fs6.realpath(absEntryPath);
    if (!isWithinResolvedDir(realCwd, realEntry)) return false;
    const realRelPosix = toPosixPath(path6.relative(realCwd, realEntry));
    if (!realRelPosix || isGitInternalRel(realRelPosix)) return false;
    const st = await fs6.stat(realEntry);
    if (st.isDirectory()) {
      return allowDirs && !DEFAULT_IGNORE_DIRS.has(path6.basename(realEntry));
    }
    return st.isFile();
  } catch {
    return false;
  }
}
async function resolveNearestAncestorRealpath(startDir, resolvedCwd) {
  let cur = startDir;
  let exact = true;
  while (isSameOrWithinResolvedDir(resolvedCwd, cur)) {
    try {
      const rp = await fs6.realpath(cur);
      const st = await fs6.stat(rp);
      if (!st.isDirectory()) return null;
      return { exactExists: exact, realPath: rp };
    } catch (err) {
      if (!isEnoentError(err)) return null;
      exact = false;
      if (path6.relative(resolvedCwd, cur) === "") return null;
      const next = path6.dirname(cur);
      if (next === cur) return null;
      cur = next;
    }
  }
  return null;
}
async function suggestSimilarPaths(absTargetPath, baseCwd, options = {}) {
  const maxSuggestions = options.maxSuggestions ?? DEFAULT_MAX_SUGGESTIONS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SUGGEST_TIMEOUT_MS;
  const allowDirs = options.allowDirs ?? false;
  const resolvedCwd = path6.resolve(baseCwd);
  const resolvedTarget = path6.resolve(absTargetPath);
  if (!isWithinResolvedDir(resolvedCwd, resolvedTarget)) {
    return [];
  }
  const relPosix = toPosixPath(relativePreservingTargetCase(resolvedCwd, resolvedTarget));
  if (!relPosix || isGitInternalRel(relPosix)) {
    return [];
  }
  const relPosixKey = normPathKey(relPosix);
  const targetBase = path6.basename(resolvedTarget);
  if (!targetBase || targetBase === "." || targetBase === "..") {
    return [];
  }
  const includeHidden = targetBase.startsWith(".") || relPosix.split("/").some((seg) => seg.startsWith(".") && seg !== ".agents");
  let realCwd;
  try {
    realCwd = await fs6.realpath(resolvedCwd);
  } catch {
    return [];
  }
  const parentDir = path6.dirname(resolvedTarget);
  const ancestorInfo = await resolveNearestAncestorRealpath(parentDir, resolvedCwd);
  if (!ancestorInfo || !isSameOrWithinResolvedDir(realCwd, ancestorInfo.realPath)) {
    return [];
  }
  const tier1Candidates = [];
  if (ancestorInfo?.exactExists) {
    try {
      const realParent = ancestorInfo.realPath;
      const entries = await fs6.readdir(realParent, { withFileTypes: true });
      const rawParentRel = toPosixPath(relativePreservingTargetCase(resolvedCwd, parentDir));
      const realParentRel = isSameOrWithinResolvedDir(realCwd, realParent) ? toPosixPath(relativePreservingTargetCase(realCwd, realParent)) : rawParentRel;
      const parentRel = normPathKey(rawParentRel) === normPathKey(realParentRel) ? realParentRel : rawParentRel;
      const symlinkChecks = [];
      for (const ent of entries) {
        if (ent.name.toLowerCase() === ".git") continue;
        if (!includeHidden && ent.name.startsWith(".") && ent.name !== ".agents") continue;
        const relCand = parentRel ? `${parentRel}/${ent.name}` : ent.name;
        if (normPathKey(relCand) === relPosixKey || isGitInternalRel(relCand)) continue;
        if (ent.isSymbolicLink()) {
          const score2 = scoreBasenameSimilarity(targetBase, ent.name);
          if (score2 >= 0) {
            const absEnt = path6.join(realParent, ent.name);
            symlinkChecks.push(
              resolveSafeSymlinkCandidate(absEnt, realCwd, allowDirs).then(
                (ok) => ok ? { path: relCand, score: score2 + 220 } : null
              )
            );
          }
          continue;
        }
        if (ent.isDirectory()) {
          if (!allowDirs || DEFAULT_IGNORE_DIRS.has(ent.name)) continue;
        } else if (!ent.isFile()) {
          continue;
        }
        const score = scoreBasenameSimilarity(targetBase, ent.name);
        if (score >= 0) {
          tier1Candidates.push({ path: relCand, score: score + 220 });
        }
      }
      if (symlinkChecks.length > 0) {
        const verified = await Promise.all(symlinkChecks);
        for (const item of verified) {
          if (item) tier1Candidates.push(item);
        }
      }
    } catch {
    }
  }
  if (tier1Candidates.length > 0) {
    tier1Candidates.sort(
      (a, b) => b.score - a.score || a.path.length - b.path.length || compareCodeUnits(a.path, b.path)
    );
    if (tier1Candidates[0].score >= 1650) {
      return tier1Candidates.slice(0, maxSuggestions).map((c) => c.path);
    }
  }
  const index = await getOrBuildWorkspaceFileIndex(resolvedCwd, {
    includeHidden,
    maxFiles: 4e3,
    maxDirs: 600,
    timeoutMs
  });
  const merged = /* @__PURE__ */ new Map();
  for (const item of tier1Candidates) {
    const key = normPathKey(item.path);
    const prev = merged.get(key);
    if (!prev || item.score > prev.score) {
      merged.set(key, { path: item.path, score: item.score });
    }
  }
  const seenDirs = allowDirs ? /* @__PURE__ */ new Set() : null;
  for (const fileRel of index.files) {
    const fileKey = normPathKey(fileRel);
    if (fileKey === relPosixKey || isGitInternalRel(fileRel)) continue;
    const score = scoreFullPathCandidate(relPosix, targetBase, fileRel);
    if (score >= 0) {
      const prev = merged.get(fileKey);
      if (!prev || score > prev.score) {
        merged.set(fileKey, { path: fileRel, score });
      } else if (prev.path !== fileRel && prev.path.toLowerCase() === fileRel.toLowerCase()) {
        merged.set(fileKey, { path: fileRel, score: prev.score });
      }
    }
    if (seenDirs) {
      let cur = fileRel;
      while (cur.includes("/")) {
        cur = cur.slice(0, cur.lastIndexOf("/"));
        const curKey = normPathKey(cur);
        if (seenDirs.has(curKey)) break;
        seenDirs.add(curKey);
        if (curKey === relPosixKey || isGitInternalRel(cur)) continue;
        const dirScore = scoreFullPathCandidate(relPosix, targetBase, cur);
        if (dirScore >= 0) {
          const prev = merged.get(curKey);
          if (!prev || dirScore > prev.score) {
            merged.set(curKey, { path: cur, score: dirScore });
          } else if (prev.path !== cur && prev.path.toLowerCase() === cur.toLowerCase()) {
            merged.set(curKey, { path: cur, score: prev.score });
          }
        }
      }
    }
  }
  if (merged.size === 0) return [];
  return [...merged.values()].sort((a, b) => b.score - a.score || a.path.length - b.path.length || compareCodeUnits(a.path, b.path)).slice(0, maxSuggestions).map((item) => item.path);
}
function isEnoentError(err) {
  return Boolean(err) && typeof err === "object" && err.code === "ENOENT";
}
async function formatDidYouMeanSuffix(absTargetPath, baseCwd, options) {
  try {
    const suggestions = await suggestSimilarPaths(absTargetPath, baseCwd, options);
    if (suggestions.length === 0) return "";
    return ` (did you mean: ${suggestions.join(", ")}?)`;
  } catch {
    return "";
  }
}

// src/utils/spill.ts
import crypto from "node:crypto";
import fs7 from "node:fs";
import os3 from "node:os";
import path7 from "node:path";
var SPILL_MAX_FILE_BYTES = 2 * 1024 * 1024;
var SPILL_MAX_FILES = 20;
var SPILL_TTL_MS = 24 * 60 * 60 * 1e3;
var SPILL_DEFAULT_MIN_BODY_CHARS = 400;
var SPILL_DEFAULT_MIN_BODY_BYTES = 400;
var SPILL_HARD_MIN_CONTENT_BYTES = 120;
var SPILL_MAX_FOOTER_SHARE = 0.35;
var SPILL_CONFIG_MAX_BYTES = 64 * 1024;
var SPILL_FILENAME_RE = /^spill-\d+-[a-z0-9_-]+-[0-9a-f]+\.txt$/;
var DISABLED_VALUES = /* @__PURE__ */ new Set(["0", "off", "false", "no"]);
var ENABLED_VALUES = /* @__PURE__ */ new Set(["1", "on", "true", "yes"]);
function parseSpillConfigValue(val) {
  if (typeof val === "boolean") return val;
  if (typeof val === "string") {
    const normalized = val.trim().toLowerCase();
    if (!normalized) return null;
    if (DISABLED_VALUES.has(normalized)) return false;
    if (ENABLED_VALUES.has(normalized)) return true;
  }
  return null;
}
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
function isSpillEnabled(env = process.env, platform = process.platform) {
  const raw = getEnvValue(env, "AGY_FAST_SPILL", platform)?.trim().toLowerCase();
  if (raw) return !DISABLED_VALUES.has(raw);
  return readSpillConfigEnabled(env, platform);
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
    const fallback = os3.homedir()?.trim();
    return fallback || null;
  } catch {
    return null;
  }
}
function hasUnsafeControlChars(p) {
  return p.includes("\n") || p.includes("\r") || p.includes("\0");
}
function resolveDefaultSpillPaths(env = process.env, platform = process.platform) {
  const home = getPrivateHomeDir(env, platform);
  if (!home || hasUnsafeControlChars(home)) return null;
  const base = path7.join(path7.resolve(home), ".gemini");
  const cacheParent = path7.join(base, "cache");
  const cacheDir = path7.join(cacheParent, "agy-fast");
  const spillDir = path7.join(cacheDir, "spills");
  return { cacheDir, spillDir, strictDirs: [cacheParent, cacheDir, spillDir] };
}
function resolveSpillPaths(env = process.env, platform = process.platform) {
  const customCache = getEnvValue(env, "AGY_FAST_CACHE_DIR", platform)?.trim();
  if (customCache) {
    if (hasUnsafeControlChars(customCache)) return null;
    const cacheDir = path7.resolve(customCache);
    const spillDir = path7.join(cacheDir, "spills");
    return { cacheDir, spillDir, strictDirs: [cacheDir, spillDir] };
  }
  const geminiHome = getEnvValue(env, "GEMINI_HOME", platform)?.trim();
  if (geminiHome) {
    if (hasUnsafeControlChars(geminiHome)) return null;
    const base = path7.resolve(geminiHome);
    const cacheParent = path7.join(base, "cache");
    const cacheDir = path7.join(cacheParent, "agy-fast");
    const spillDir = path7.join(cacheDir, "spills");
    return { cacheDir, spillDir, strictDirs: [base, cacheParent, cacheDir, spillDir] };
  }
  return resolveDefaultSpillPaths(env, platform);
}
function formatSpillByteSize(bytes) {
  const safe = Number.isFinite(bytes) && bytes > 0 ? Math.trunc(bytes) : 0;
  if (safe < 1024) return `${safe} B`;
  if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(1)} KB`;
  return `${(safe / (1024 * 1024)).toFixed(2)} MB`;
}
function formatSpillFooter(filePath, byteLength) {
  return `
... [Full output saved: ${filePath} (${formatSpillByteSize(byteLength)}); inspect with read_file(StartLine, EndLine) or batch_search]`;
}
function capSpillContent(rawContent, maxBytes = SPILL_MAX_FILE_BYTES) {
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.trunc(maxBytes) : SPILL_MAX_FILE_BYTES;
  const originalBytes = Buffer.byteLength(rawContent, "utf8");
  if (originalBytes <= limit) {
    return { payload: rawContent, bytes: originalBytes, originalBytes, capped: false };
  }
  const capNote = `
... [spill capped at 2 MiB; original ${originalBytes} bytes]
`;
  const noteBytes = Buffer.byteLength(capNote, "utf8");
  if (limit <= noteBytes) {
    const sliced2 = sliceUtf8Bytes(rawContent, limit);
    return {
      payload: sliced2,
      bytes: Buffer.byteLength(sliced2, "utf8"),
      originalBytes,
      capped: true
    };
  }
  const sliced = sliceUtf8Bytes(rawContent, limit - noteBytes);
  const payload = `${sliced}${capNote}`;
  return {
    payload,
    bytes: Buffer.byteLength(payload, "utf8"),
    originalBytes,
    capped: true
  };
}
function isOwnedByCurrentUser(st, platform) {
  if (platform === "win32") return true;
  if (typeof process.getuid !== "function") return true;
  return st.uid === process.getuid();
}
function verifyRealDir(dirPath, platform, checkOwner) {
  try {
    const st = fs7.lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (checkOwner && !isOwnedByCurrentUser(st, platform)) return false;
    return true;
  } catch {
    return false;
  }
}
function readSafeSpillFlagFromCacheDir(cacheDir, strictDirs, platform) {
  for (const dir of strictDirs) {
    if (!verifyRealDir(dir, platform, true)) return null;
  }
  let realCacheDir;
  try {
    realCacheDir = fs7.realpathSync(cacheDir);
  } catch {
    return null;
  }
  if (!verifyRealDir(realCacheDir, platform, true)) return null;
  const configPath = path7.join(realCacheDir, "config.json");
  let st;
  try {
    st = fs7.lstatSync(configPath);
  } catch {
    return null;
  }
  if (st.isSymbolicLink() || !st.isFile() || !isOwnedByCurrentUser(st, platform)) {
    return null;
  }
  if (st.size > SPILL_CONFIG_MAX_BYTES) return null;
  let fd;
  try {
    const noFollow = platform !== "win32" && typeof fs7.constants.O_NOFOLLOW === "number" ? fs7.constants.O_NOFOLLOW : 0;
    fd = fs7.openSync(configPath, fs7.constants.O_RDONLY | noFollow);
    const fdStat = fs7.fstatSync(fd);
    if (!fdStat.isFile() || !isOwnedByCurrentUser(fdStat, platform) || fdStat.size > SPILL_CONFIG_MAX_BYTES) {
      return null;
    }
    const chunks = [];
    const scratch = Buffer.allocUnsafe(4096);
    let total = 0;
    while (true) {
      const n = fs7.readSync(fd, scratch, 0, scratch.length, null);
      if (n <= 0) break;
      total += n;
      if (total > SPILL_CONFIG_MAX_BYTES) return null;
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    const raw = Buffer.concat(chunks, total).toString("utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parseSpillConfigValue(parsed.spill);
  } catch {
    return null;
  } finally {
    if (fd !== void 0) {
      try {
        fs7.closeSync(fd);
      } catch {
      }
    }
  }
}
function readSpillConfigEnabled(env, platform) {
  const paths = resolveSpillPaths(env, platform);
  if (!paths) return true;
  const primaryFlag = readSafeSpillFlagFromCacheDir(
    paths.cacheDir,
    paths.strictDirs.slice(0, -1),
    platform
  );
  if (primaryFlag !== null) return primaryFlag;
  const hasCustomCache = Boolean(getEnvValue(env, "AGY_FAST_CACHE_DIR", platform)?.trim());
  const hasGeminiHome = Boolean(getEnvValue(env, "GEMINI_HOME", platform)?.trim());
  if (!hasCustomCache && hasGeminiHome) {
    const canonicalPaths = resolveDefaultSpillPaths(env, platform);
    if (canonicalPaths) {
      const caseInsensitive = platform === "win32" || platform === "darwin";
      const canonicalKey = caseInsensitive ? canonicalPaths.cacheDir.toLowerCase() : canonicalPaths.cacheDir;
      const primaryKey = caseInsensitive ? paths.cacheDir.toLowerCase() : paths.cacheDir;
      if (canonicalKey !== primaryKey) {
        const fallbackFlag = readSafeSpillFlagFromCacheDir(
          canonicalPaths.cacheDir,
          canonicalPaths.strictDirs.slice(0, -1),
          platform
        );
        if (fallbackFlag !== null) return fallbackFlag;
      }
    }
  }
  return true;
}
function ensureSafeSpillDir(paths, platform) {
  const { cacheDir, spillDir, strictDirs } = paths;
  const strictSet = new Set(strictDirs);
  for (const dir of strictDirs) {
    try {
      const st = fs7.lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) return null;
      if (!isOwnedByCurrentUser(st, platform)) return null;
    } catch (err) {
      const code = err?.code;
      if (code !== "ENOENT") return null;
    }
  }
  const missing = [];
  let cur = spillDir;
  while (true) {
    try {
      const st = fs7.lstatSync(cur);
      if (strictSet.has(cur)) {
        if (st.isSymbolicLink() || !st.isDirectory() || !isOwnedByCurrentUser(st, platform)) {
          return null;
        }
      } else {
        const resolvedStat = fs7.statSync(cur);
        if (!resolvedStat.isDirectory()) return null;
      }
      break;
    } catch (err) {
      const code = err?.code;
      if (code !== "ENOENT") return null;
      missing.push(cur);
      const parent = path7.dirname(cur);
      if (parent === cur) return null;
      cur = parent;
    }
  }
  for (let i = missing.length - 1; i >= 0; i--) {
    const dir = missing[i];
    try {
      fs7.mkdirSync(dir, { mode: 448 });
    } catch (err) {
      const code = err?.code;
      if (code !== "EEXIST") return null;
    }
    if (!verifyRealDir(dir, platform, true)) return null;
    if (platform !== "win32") {
      try {
        fs7.chmodSync(dir, 448);
      } catch {
        return null;
      }
    }
  }
  for (const dir of strictDirs) {
    if (!verifyRealDir(dir, platform, true)) return null;
  }
  if (platform !== "win32") {
    try {
      fs7.chmodSync(spillDir, 448);
    } catch {
      return null;
    }
  }
  try {
    const realCache = fs7.realpathSync(cacheDir);
    const realSpill = fs7.realpathSync(spillDir);
    if (path7.dirname(realSpill) !== realCache || path7.basename(realSpill) !== "spills") {
      return null;
    }
    if (!verifyRealDir(realSpill, platform, true)) return null;
    return realSpill;
  } catch {
    return null;
  }
}
function rotateSpillFiles(spillDir, keepFileName, nowMs = Date.now(), maxFiles = SPILL_MAX_FILES, ttlMs = SPILL_TTL_MS) {
  try {
    const names = fs7.readdirSync(spillDir);
    const cutoffMs = nowMs - ttlMs;
    const survivors = [];
    for (const name of names) {
      if (!SPILL_FILENAME_RE.test(name)) continue;
      const fullPath = path7.join(spillDir, name);
      let st;
      try {
        st = fs7.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink() || !st.isFile()) continue;
      if (name !== keepFileName && st.mtimeMs < cutoffMs) {
        try {
          fs7.unlinkSync(fullPath);
        } catch {
        }
        continue;
      }
      survivors.push({ name, fullPath, mtimeMs: st.mtimeMs });
    }
    const limit = Math.max(1, Math.trunc(maxFiles));
    if (survivors.length <= limit) return;
    survivors.sort((a, b) => {
      if (a.name === keepFileName && b.name !== keepFileName) return -1;
      if (b.name === keepFileName && a.name !== keepFileName) return 1;
      if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
      return b.name > a.name ? 1 : b.name < a.name ? -1 : 0;
    });
    for (let i = limit; i < survivors.length; i++) {
      const target = survivors[i];
      if (target.name === keepFileName) continue;
      try {
        fs7.unlinkSync(target.fullPath);
      } catch {
      }
    }
  } catch {
  }
}
function buildSpillFileName(tool, timestampMs, randomHex) {
  const safeTs = Math.max(0, Math.trunc(timestampMs));
  return `spill-${safeTs}-${tool}-${randomHex}.txt`;
}
function writeExclusiveSpillFile(realSpillDir, tool, timestampMs, initialRandomHex, payload, platform) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const randHex = attempt === 0 ? initialRandomHex : crypto.randomBytes(6).toString("hex");
    const fileName = buildSpillFileName(tool, timestampMs, randHex);
    const realTarget = path7.join(realSpillDir, fileName);
    let fd;
    try {
      fd = fs7.openSync(realTarget, "wx", 384);
      fs7.writeFileSync(fd, payload, "utf8");
      if (platform !== "win32") {
        fs7.fchmodSync(fd, 384);
      }
      fs7.closeSync(fd);
      fd = void 0;
      return fileName;
    } catch (err) {
      const code = err?.code;
      if (fd !== void 0) {
        try {
          fs7.closeSync(fd);
        } catch {
        }
        fd = void 0;
        try {
          fs7.unlinkSync(realTarget);
        } catch {
        }
      }
      if (code === "EEXIST") continue;
      return null;
    } finally {
      if (fd !== void 0) {
        try {
          fs7.closeSync(fd);
        } catch {
        }
      }
    }
  }
  return null;
}
function reserveSpill(options) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  if (!isSpillEnabled(env, platform)) return null;
  const paths = resolveSpillPaths(env, platform);
  if (!paths) return null;
  const capped = capSpillContent(options.rawContent, SPILL_MAX_FILE_BYTES);
  const nowMs = options.nowMs !== void 0 && Number.isFinite(options.nowMs) ? Math.max(0, Math.trunc(options.nowMs)) : Date.now();
  const initialRandomHex = crypto.randomBytes(6).toString("hex");
  const candidateName = buildSpillFileName(options.tool, nowMs, initialRandomHex);
  const candidatePath = path7.join(paths.spillDir, candidateName);
  const candidateFooter = formatSpillFooter(candidatePath, capped.bytes);
  const footerChars = candidateFooter.length;
  const footerBytes = Buffer.byteLength(candidateFooter, "utf8");
  const minBodyChars = Math.max(
    SPILL_HARD_MIN_CONTENT_BYTES,
    options.minBodyChars ?? SPILL_DEFAULT_MIN_BODY_CHARS
  );
  const minBodyBytes = Math.max(
    SPILL_HARD_MIN_CONTENT_BYTES,
    options.minBodyBytes ?? SPILL_DEFAULT_MIN_BODY_BYTES
  );
  const maxFooterShare = options.maxFooterShare ?? SPILL_MAX_FOOTER_SHARE;
  if (options.availableBodyChars - footerChars < minBodyChars || options.availableBodyBytes - footerBytes < minBodyBytes || footerChars > Math.floor(options.totalMaxChars * maxFooterShare) || footerBytes > Math.floor(options.totalMaxBytes * maxFooterShare)) {
    return null;
  }
  let committed = false;
  return {
    footerChars,
    footerBytes,
    commit() {
      if (committed) return null;
      committed = true;
      try {
        const realSpillDir = ensureSafeSpillDir(paths, platform);
        if (!realSpillDir) return null;
        const writtenName = writeExclusiveSpillFile(
          realSpillDir,
          options.tool,
          nowMs,
          initialRandomHex,
          capped.payload,
          platform
        );
        if (!writtenName) return null;
        rotateSpillFiles(realSpillDir, writtenName, nowMs);
        return formatSpillFooter(path7.join(paths.spillDir, writtenName), capped.bytes);
      } catch {
        return null;
      }
    }
  };
}

// src/tools/apply-edits.ts
function computeLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") {
      starts.push(i + 1);
    }
  }
  return starts;
}
function offsetToLine(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = lo + hi >> 1;
    if (lineStarts[mid] <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(1, hi + 1);
}
function formatMatchLineRange(lineStarts, offset, length, prefix = "L") {
  const startLine = offsetToLine(lineStarts, offset);
  const endOffset = length > 0 ? offset + length - 1 : offset;
  const endLine = offsetToLine(lineStarts, endOffset);
  return startLine === endLine ? `${prefix}${startLine}` : `${prefix}${startLine}-${prefix}${endLine}`;
}
function getLineWindowOffsets(text, lineStarts, startLine, endLine) {
  if (startLine !== void 0 && (typeof startLine !== "number" || !Number.isFinite(startLine) || startLine < 1)) {
    throw new Error(`Invalid startLine: ${String(startLine)} (must be integer >= 1)`);
  }
  if (endLine !== void 0 && (typeof endLine !== "number" || !Number.isFinite(endLine) || endLine < 1)) {
    throw new Error(`Invalid endLine: ${String(endLine)} (must be integer >= 1)`);
  }
  const totalLines = lineStarts.length;
  const sLine = startLine !== void 0 ? Math.trunc(startLine) : 1;
  const requestedEnd = endLine !== void 0 ? Math.trunc(endLine) : void 0;
  if (requestedEnd !== void 0 && requestedEnd < sLine) {
    throw new Error(`Invalid line range: startLine (${sLine}) > endLine (${requestedEnd}). Correct the line bounds for this path.`);
  }
  if (startLine !== void 0 && sLine > totalLines) {
    return { windowStart: text.length, windowEnd: text.length };
  }
  const eLine = Math.min(totalLines, requestedEnd ?? totalLines);
  const windowStart = lineStarts[sLine - 1] ?? text.length;
  const windowEnd = eLine < totalLines ? lineStarts[eLine] : text.length;
  return { windowStart, windowEnd };
}
var MAX_NEARBY_LINES = 26;
var MAX_DRIFT_RECOVERY_LINES = 50;
var MAX_WS_SCAN_LINES = 5e4;
var MAX_WS_COMPARISONS = 2e5;
var MAX_EXTRA_WS_MATCHES = 50;
var MAX_CLOSEST_EVALUATIONS = 2e3;
var HUGE_FILE_FALLBACK_WINDOW_RADIUS = 2e3;
var TAB_MARKER_LEGEND = " (\u2192 = \\t tab; use real \\t in target, not \u2192)";
function regionHasLeadingTab(fileLines, from, to) {
  for (let ln = from; ln <= to; ln++) {
    const lineText = fileLines[ln - 1] ?? "";
    if (/^ *\t/.test(lineText)) return true;
  }
  return false;
}
function fileHasLeadingTabSample(fileLines, startIdx = 0, endIdx = fileLines.length - 1) {
  const from = Math.max(0, startIdx);
  const to = Math.min(fileLines.length - 1, endIdx, from + 5e3 - 1);
  for (let idx = from; idx <= to; idx++) {
    if (/^ *\t/.test(fileLines[idx] ?? "")) return true;
  }
  return false;
}
function hasLeadingTabDisplayMarker(text) {
  return /(?:^|\n)[\t ]*→/.test(text);
}
function stripLeadingTabDisplayMarkers(line) {
  return line.replace(/^[\t →]+/, (ws) => ws.replace(/→/g, "	"));
}
function renderSnippetLine(lineText, showLeadingTabs) {
  const rendered = showLeadingTabs ? lineText.replace(/^[\t ]+/, (ws) => ws.replace(/\t/g, "\u2192")) : lineText;
  return rendered.length > 160 ? `${sliceSafeChars(rendered, 157)}...` : rendered;
}
function formatNearbyLines(fileLines, startLine, endLine) {
  if (startLine === void 0 && endLine === void 0) return "";
  const from = Math.max(1, (startLine ?? endLine ?? 1) - 2);
  const rawTo = Math.min(fileLines.length, (endLine ?? startLine ?? 1) + 2);
  if (from > rawTo) return "";
  const truncated = rawTo - from + 1 > MAX_NEARBY_LINES;
  const to = truncated ? from + MAX_NEARBY_LINES - 1 : rawTo;
  const showLeadingTabs = regionHasLeadingTab(fileLines, from, to);
  const tabLegend = showLeadingTabs ? TAB_MARKER_LEGEND : "";
  const snippet = [];
  for (let ln = from; ln <= to; ln++) {
    const lineText = fileLines[ln - 1] ?? "";
    snippet.push(`    ${ln}: ${renderSnippetLine(lineText, showLeadingTabs)}`);
  }
  const extra = truncated ? `
    ... (${rawTo - to} more lines in range omitted)` : "";
  return `
  Nearby lines (${from}-${to})${tabLegend}:
${snippet.join("\n")}${extra}`;
}
function detectWhitespaceMismatchHint(fileLines, normTarget, rangeStartLine, rangeEndLine, outsideRangeLabel = false, preTrimmedFileLines) {
  if (fileLines.length === 0 || !normTarget) return null;
  const rawTargetLines = normTarget.split("\n");
  if (normTarget.endsWith("\n") && rawTargetLines.length > 1) {
    rawTargetLines.pop();
  }
  const m = rawTargetLines.length;
  if (m === 0) return null;
  const scanStart = Math.max(0, (rangeStartLine ?? 1) - 1);
  const scanEnd = Math.min(
    fileLines.length - 1,
    (rangeEndLine ?? fileLines.length) - 1
  );
  if (scanStart > scanEnd) return null;
  const scanLen = scanEnd - scanStart + 1;
  if (scanLen < m) return null;
  const hasLeadingArrow = hasLeadingTabDisplayMarker(normTarget);
  const allowLocationlessArrowFallback = outsideRangeLabel || rangeStartLine === void 0 && rangeEndLine === void 0;
  if (scanLen > MAX_WS_SCAN_LINES) {
    if (hasLeadingArrow && allowLocationlessArrowFallback && fileHasLeadingTabSample(fileLines, scanStart, scanEnd)) {
      return " Target contains literal '\u2192' tab display markers; replace them with real '\\t' tab characters.";
    }
    return null;
  }
  const hasValidPreTrimmed = preTrimmedFileLines !== void 0 && preTrimmedFileLines.length === fileLines.length;
  let localTrimmed = null;
  const getTrimmed = (idx) => {
    if (hasValidPreTrimmed) return preTrimmedFileLines[idx];
    if (localTrimmed === null) {
      localTrimmed = new Array(scanLen);
    }
    const rel = idx - scanStart;
    let val = localTrimmed[rel];
    if (val === void 0) {
      val = fileLines[idx].trim();
      localTrimmed[rel] = val;
    }
    return val;
  };
  let comparisons = 0;
  const pickAnchor = (trimmedTarget) => {
    let anchorIdx = 0;
    let bestScore = -1;
    for (let k = 0; k < m; k++) {
      const line = trimmedTarget[k];
      if (line.length === 0) continue;
      const hasIdentifier = /[A-Za-z0-9_$\u4e00-\u9fff]/.test(line);
      const score = line.length + (hasIdentifier ? 1e3 : 0);
      if (score > bestScore) {
        bestScore = score;
        anchorIdx = k;
      }
    }
    return { idx: anchorIdx, text: trimmedTarget[anchorIdx] };
  };
  const classifyMismatch = (startIdx, effectiveTargetLines, trimmedTarget, isArrowPass) => {
    let literalTabMarkerInTabFile = false;
    let literalTabMarkerInSpaceFile = false;
    let literalTabMarkerOther = false;
    let fileTabsTargetSpaces = false;
    let fileSpacesTargetTabs = false;
    let mixedTabSpace = false;
    let indentWidthDiff = false;
    let trailingWhitespaceDiff = false;
    for (let k = 0; k < m; k++) {
      const fLine = fileLines[startIdx + k];
      const rawLine = rawTargetLines[k];
      if (fLine === rawLine) continue;
      const effLine = effectiveTargetLines[k];
      const lineHasArrow = isArrowPass && /^[\t ]*→/.test(rawLine);
      if (trimmedTarget[k].length === 0) {
        if (lineHasArrow) {
          if (fLine.includes("	")) {
            literalTabMarkerInTabFile = true;
          } else if (fLine.includes(" ")) {
            literalTabMarkerInSpaceFile = true;
          } else {
            literalTabMarkerOther = true;
          }
        }
        if (fLine !== effLine) {
          trailingWhitespaceDiff = true;
        }
        continue;
      }
      const fLead = /^[\t ]*/.exec(fLine)[0];
      const tLead = /^[\t ]*/.exec(effLine)[0];
      const fTrail = /[\t ]*$/.exec(fLine)[0];
      const tTrail = /[\t ]*$/.exec(effLine)[0];
      if (lineHasArrow) {
        if (fLead.includes("	")) {
          literalTabMarkerInTabFile = true;
        } else if (fLead.includes(" ")) {
          literalTabMarkerInSpaceFile = true;
        } else {
          literalTabMarkerOther = true;
        }
      }
      if (fLead !== tLead) {
        const fHasTab = fLead.includes("	");
        const tHasTab = tLead.includes("	");
        const fHasSpace = fLead.includes(" ");
        const tHasSpace = tLead.includes(" ");
        const rawLead = lineHasArrow ? /^[\t →]*/.exec(rawLine)[0] : "";
        const arrowOnlyNonTabConflict = lineHasArrow && !fHasTab && !rawLead.includes("	");
        if (!arrowOnlyNonTabConflict) {
          if (fHasTab && fHasSpace || tHasTab && tHasSpace) {
            mixedTabSpace = true;
          } else if (fHasTab && !fHasSpace && !tHasTab && tHasSpace) {
            fileTabsTargetSpaces = true;
          } else if (!fHasTab && fHasSpace && tHasTab && !tHasSpace) {
            fileSpacesTargetTabs = true;
          } else {
            indentWidthDiff = true;
          }
        }
      }
      if (fTrail !== tTrail) {
        trailingWhitespaceDiff = true;
      }
    }
    const reasons = [];
    if (literalTabMarkerInTabFile) {
      reasons.push(
        "target contains literal '\u2192' tab display markers; replace them with real '\\t' tab characters"
      );
    } else if (literalTabMarkerInSpaceFile) {
      reasons.push(
        "target contains literal '\u2192' tab display markers (file uses spaces, not tabs)"
      );
    } else if (literalTabMarkerOther) {
      reasons.push("target contains literal '\u2192' tab display markers");
    }
    if (mixedTabSpace || fileTabsTargetSpaces && fileSpacesTargetTabs) {
      reasons.push("mixed tab/space indentation");
    } else if (fileTabsTargetSpaces) {
      reasons.push("file uses tabs (\\t), target used spaces");
    } else if (fileSpacesTargetTabs) {
      reasons.push("file uses spaces, target used tabs (\\t)");
    } else if (indentWidthDiff) {
      reasons.push("indentation width mismatch");
    }
    if (trailingWhitespaceDiff) {
      reasons.push("trailing horizontal whitespace mismatch");
    }
    return reasons;
  };
  const scanPass = (effectiveTargetLines, trimmedTarget, isArrowPass) => {
    if (!trimmedTarget.some((l) => l.length > 0)) return null;
    const anchor = pickAnchor(trimmedTarget);
    const lastStart = scanEnd - m + 1;
    let firstMatch = null;
    let extraMatches = 0;
    let cappedExtra = false;
    for (let i = scanStart; i <= lastStart; i++) {
      if (comparisons >= MAX_WS_COMPARISONS) {
        if (firstMatch && extraMatches > 0) cappedExtra = true;
        break;
      }
      comparisons++;
      if (getTrimmed(i + anchor.idx) !== anchor.text) continue;
      let matched = true;
      let hitCap = false;
      for (let k = 0; k < m; k++) {
        if (k === anchor.idx) continue;
        if (comparisons >= MAX_WS_COMPARISONS) {
          matched = false;
          hitCap = true;
          break;
        }
        comparisons++;
        if (getTrimmed(i + k) !== trimmedTarget[k]) {
          matched = false;
          break;
        }
      }
      if (hitCap) {
        if (firstMatch && extraMatches > 0) cappedExtra = true;
        break;
      }
      if (!matched) continue;
      if (!firstMatch) {
        const reasons = classifyMismatch(i, effectiveTargetLines, trimmedTarget, isArrowPass);
        if (reasons.length === 0) continue;
        firstMatch = { startIdx: i, reasons };
      } else {
        let differs = false;
        for (let k = 0; k < m; k++) {
          if (fileLines[i + k] !== rawTargetLines[k]) {
            differs = true;
            break;
          }
        }
        if (!differs) continue;
        if (extraMatches >= MAX_EXTRA_WS_MATCHES) {
          cappedExtra = true;
          break;
        }
        extraMatches++;
      }
    }
    if (!firstMatch) return null;
    const startLn = firstMatch.startIdx + 1;
    const endLn = firstMatch.startIdx + m;
    const loc = startLn === endLn ? `L${startLn}` : `L${startLn}-L${endLn}`;
    const moreSuffix = extraMatches > 0 ? ` (+${extraMatches}${cappedExtra ? "+" : ""} more)` : "";
    const scopePrefix = outsideRangeLabel ? " outside range" : "";
    return ` Whitespace mismatch${scopePrefix} at ${loc}${moreSuffix}: ${firstMatch.reasons.join("; ")}.`;
  };
  const rawTrimmedTarget = rawTargetLines.map((l) => l.trim());
  const rawMatch = scanPass(rawTargetLines, rawTrimmedTarget, false);
  if (rawMatch) return rawMatch;
  if (hasLeadingArrow) {
    const unmarkedTargetLines = rawTargetLines.map(stripLeadingTabDisplayMarkers);
    const unmarkedTrimmedTarget = unmarkedTargetLines.map((l) => l.trim());
    const arrowMatch = scanPass(unmarkedTargetLines, unmarkedTrimmedTarget, true);
    if (arrowMatch) return arrowMatch;
    if (allowLocationlessArrowFallback && fileHasLeadingTabSample(fileLines, scanStart, scanEnd)) {
      return " Target contains literal '\u2192' tab display markers; replace them with real '\\t' tab characters.";
    }
  }
  return null;
}
function extractLineTokens(trimmedLine) {
  const tokens = trimmedLine.match(/[A-Za-z0-9_$]{3,}|[\u4e00-\u9fff]{2,}/g);
  if (tokens && tokens.length > 0) return tokens;
  return trimmedLine.split(/\s+/).map((s) => s.trim()).filter((s) => s.length >= 2);
}
function findClosestRegionSnippet(fileLines, normTarget, rangeStartLine, rangeEndLine, preTrimmedFileLines) {
  if (fileLines.length === 0) return "";
  const scanStart = Math.max(0, (rangeStartLine ?? 1) - 1);
  const scanEnd = Math.min(
    fileLines.length - 1,
    (rangeEndLine ?? fileLines.length) - 1
  );
  if (scanStart > scanEnd) return "";
  const scanLen = scanEnd - scanStart + 1;
  if (scanLen > MAX_WS_SCAN_LINES) return "";
  const normalizeArrows = hasLeadingTabDisplayMarker(normTarget) && fileHasLeadingTabSample(fileLines, scanStart, scanEnd);
  const targetLines = normTarget.split("\n").map((l) => (normalizeArrows ? stripLeadingTabDisplayMarkers(l) : l).trim()).filter((l) => l.length > 0);
  if (targetLines.length === 0) return "";
  let firstAnchorIdx = 0;
  for (let idx = 0; idx < targetLines.length; idx++) {
    if (targetLines[idx].length >= 6) {
      firstAnchorIdx = idx;
      break;
    }
  }
  let longestAnchorIdx = 0;
  for (let idx = 1; idx < targetLines.length; idx++) {
    if (targetLines[idx].length > targetLines[longestAnchorIdx].length) {
      longestAnchorIdx = idx;
    }
  }
  const lastAnchorIdx = targetLines.length - 1;
  const anchorIndices = /* @__PURE__ */ new Set([firstAnchorIdx, longestAnchorIdx]);
  if (targetLines[lastAnchorIdx].length >= 8) {
    anchorIndices.add(lastAnchorIdx);
  }
  const anchors = [...anchorIndices].map((idx) => ({
    text: targetLines[idx],
    idx,
    tokens: new Set(extractLineTokens(targetLines[idx]))
  }));
  const targetTokenSets = targetLines.map((tl) => new Set(extractLineTokens(tl)));
  const hasValidPreTrimmed = preTrimmedFileLines !== void 0 && preTrimmedFileLines.length === fileLines.length;
  let localTrimmed = null;
  const getTrimmed = (idx) => {
    if (hasValidPreTrimmed) return preTrimmedFileLines[idx];
    if (localTrimmed === null) {
      localTrimmed = new Array(scanLen);
    }
    const rel = idx - scanStart;
    let val = localTrimmed[rel];
    if (val === void 0) {
      val = fileLines[idx].trim();
      localTrimmed[rel] = val;
    }
    return val;
  };
  const evaluatedStarts = /* @__PURE__ */ new Set();
  let bestStart = -1;
  let bestScore = 0;
  const scoreIndices = [];
  const windowLen = Math.min(targetLines.length, 10);
  for (let k = 0; k < windowLen; k++) {
    scoreIndices.push(k);
  }
  for (const idx of anchorIndices) {
    if (idx >= windowLen) {
      scoreIndices.push(idx);
    }
  }
  const scoreCandidateStart = (candStart) => {
    let total = 0;
    for (const k of scoreIndices) {
      const fIdx = candStart + k;
      if (fIdx > scanEnd || fIdx >= fileLines.length) continue;
      const fLine = getTrimmed(fIdx);
      const tLine = targetLines[k];
      if (!fLine || !tLine) continue;
      const tTokens = targetTokenSets[k];
      const isHighEntropy = tLine.length >= 12 && tTokens.size >= 2;
      if (fLine === tLine) {
        total += isHighEntropy ? 8 + Math.min(6, tLine.length / 14) : 4;
      } else if (tLine.length >= 8 && (fLine.includes(tLine) || tLine.includes(fLine))) {
        total += isHighEntropy ? 6 : 3.5;
      } else if (tTokens.size > 0) {
        const lineTokens = extractLineTokens(fLine);
        let hits = 0;
        for (const tok of lineTokens) {
          if (tTokens.has(tok)) hits += 1;
        }
        if (hits >= 2 || hits >= 1 && tTokens.size <= 2 && hits === tTokens.size) {
          total += (isHighEntropy ? 4.5 : 3) * (hits / tTokens.size);
        }
      }
    }
    return total;
  };
  for (let i = scanStart; i <= scanEnd && evaluatedStarts.size < MAX_CLOSEST_EVALUATIONS; i++) {
    const line = getTrimmed(i);
    if (!line) continue;
    for (const anchor of anchors) {
      let matchedAnchor = false;
      if (line === anchor.text || anchor.text.length >= 8 && (line.includes(anchor.text) || anchor.text.includes(line))) {
        matchedAnchor = true;
      } else if (anchor.tokens.size > 0) {
        const lineTokens = extractLineTokens(line);
        let hits = 0;
        for (const tok of lineTokens) {
          if (anchor.tokens.has(tok)) hits += 1;
        }
        if (hits >= 2 || hits >= 1 && anchor.tokens.size <= 2 && hits === anchor.tokens.size) {
          matchedAnchor = true;
        }
      }
      if (!matchedAnchor) continue;
      const candStart = Math.max(scanStart, Math.min(scanEnd, i - anchor.idx));
      if (evaluatedStarts.has(candStart)) continue;
      evaluatedStarts.add(candStart);
      const score = scoreCandidateStart(candStart);
      if (score > bestScore) {
        bestScore = score;
        bestStart = candStart;
      }
      if (evaluatedStarts.size >= MAX_CLOSEST_EVALUATIONS) break;
    }
  }
  if (bestStart < 0 || bestScore < 2.5) return "";
  const span = Math.min(Math.max(targetLines.length, 4), 8);
  const from = Math.max(1, bestStart + 1 - 2);
  const to = Math.min(fileLines.length, Math.min(from + 13, bestStart + 1 + span + 2));
  const showLeadingTabs = regionHasLeadingTab(fileLines, from, to);
  const tabLegend = showLeadingTabs ? TAB_MARKER_LEGEND : "";
  const snippet = [];
  for (let ln = from; ln <= to; ln++) {
    const lineText = fileLines[ln - 1] ?? "";
    snippet.push(`    ${ln}: ${renderSnippetLine(lineText, showLeadingTabs)}`);
  }
  return `
  Closest match near line ${bestStart + 1} (lines ${from}-${to})${tabLegend}:
${snippet.join("\n")}`;
}
function hasOverlappingMatch(content, target, offset, limitEnd) {
  if (target.length <= 1) return false;
  const next = content.indexOf(target, offset + 1);
  return next !== -1 && next + target.length <= limitEnd;
}
function planHunksForContent(normalizedContent, hunks, displayPath) {
  const lineStarts = computeLineStarts(normalizedContent);
  if (normalizedContent.length > 0 && lineStarts.at(-1) === normalizedContent.length) {
    lineStarts.pop();
  }
  const spans = [];
  const shiftedHunks = [];
  const errors = [];
  let cachedFileLines = null;
  let cachedTrimmedFileLines = null;
  const getFileLines = () => {
    if (cachedFileLines === null) {
      if (normalizedContent.length === 0) {
        cachedFileLines = [];
      } else {
        cachedFileLines = normalizedContent.split("\n");
        if (normalizedContent.endsWith("\n") && cachedFileLines.length > 1) {
          cachedFileLines.pop();
        }
      }
    }
    return cachedFileLines;
  };
  const getTrimmedFileLines = () => {
    const lines = getFileLines();
    if (lines.length > MAX_WS_SCAN_LINES) return void 0;
    if (cachedTrimmedFileLines === null) {
      cachedTrimmedFileLines = lines.map((l) => l.trim());
    }
    return cachedTrimmedFileLines;
  };
  for (let idx = 0; idx < hunks.length; idx++) {
    const hunk = hunks[idx];
    if (!isPlainObject(hunk)) {
      errors.push(`${displayPath} hunk #${idx + 1}: must be an object with 'target' and 'replacement'`);
      continue;
    }
    if (typeof hunk.target !== "string" || hunk.target.length === 0) {
      errors.push(`${displayPath} hunk #${idx + 1}: 'target' must be a non-empty string`);
      continue;
    }
    if (typeof hunk.replacement !== "string") {
      errors.push(`${displayPath} hunk #${idx + 1}: 'replacement' must be a string`);
      continue;
    }
    const normTarget = hunk.target.replace(/\r\n/g, "\n");
    const normReplacement = hunk.replacement.replace(/\r\n/g, "\n");
    let windowStart = 0;
    let windowEnd = normalizedContent.length;
    try {
      const win = getLineWindowOffsets(
        normalizedContent,
        lineStarts,
        hunk.startLine,
        hunk.endLine
      );
      windowStart = win.windowStart;
      windowEnd = win.windowEnd;
    } catch (err) {
      errors.push(
        `${displayPath} hunk #${idx + 1}: ${err instanceof Error ? err.message : String(err)}`
      );
      continue;
    }
    const foundOffsets = [];
    let pos = windowStart;
    while (pos <= windowEnd - normTarget.length) {
      const found = normalizedContent.indexOf(normTarget, pos);
      if (found === -1 || found + normTarget.length > windowEnd) break;
      foundOffsets.push(found);
      pos = found + Math.max(1, normTarget.length);
    }
    if (foundOffsets.length === 0) {
      const hasRange = hunk.startLine !== void 0 || hunk.endLine !== void 0;
      const rangeNote = hasRange ? ` within lines ${hunk.startLine ?? 1}-${hunk.endLine ?? lineStarts.length}` : "";
      let hint = " Re-read the file and copy the exact current target, including whitespace, or correct 'path'.";
      if (hasRange) {
        const globalOffsets = [];
        let gPos = 0;
        while (gPos <= normalizedContent.length - normTarget.length && globalOffsets.length < 5) {
          const found = normalizedContent.indexOf(normTarget, gPos);
          if (found === -1) break;
          globalOffsets.push(found);
          gPos = found + Math.max(1, normTarget.length);
        }
        if (globalOffsets.length > 0) {
          const hasSingleUnambiguousGlobalMatch = globalOffsets.length === 1 && !hasOverlappingMatch(
            normalizedContent,
            normTarget,
            globalOffsets[0],
            normalizedContent.length
          );
          if (!hunk.replaceAll && hasSingleUnambiguousGlobalMatch) {
            const uniqueOffset = globalOffsets[0];
            const matchStartLine = offsetToLine(lineStarts, uniqueOffset);
            const matchEndOffset = normTarget.length > 0 ? uniqueOffset + normTarget.length - 1 : uniqueOffset;
            const matchEndLine = offsetToLine(lineStarts, matchEndOffset);
            const reqStart = hunk.startLine !== void 0 ? Math.trunc(hunk.startLine) : 1;
            const reqEnd = hunk.endLine !== void 0 ? Math.trunc(hunk.endLine) : Math.max(reqStart, lineStarts.length);
            const driftLines = matchEndLine < reqStart ? reqStart - matchEndLine : matchStartLine > reqEnd ? matchStartLine - reqEnd : 0;
            if (driftLines <= MAX_DRIFT_RECOVERY_LINES) {
              const fromLabel = hunk.endLine === void 0 && reqStart > lineStarts.length ? `${reqStart}+` : reqStart === reqEnd ? `${reqStart}` : `${reqStart}-${reqEnd}`;
              const toLabel = formatMatchLineRange(
                lineStarts,
                uniqueOffset,
                normTarget.length
              );
              shiftedHunks.push(`L${fromLabel}->${toLabel}`);
              spans.push({
                start: uniqueOffset,
                end: uniqueOffset + normTarget.length,
                replacement: normReplacement,
                hunkIndex: idx
              });
              continue;
            }
          }
          const hitLines = globalOffsets.map((o) => formatMatchLineRange(lineStarts, o, normTarget.length)).join(", ");
          let action = "choose bounds covering the intended matches.";
          if (hasSingleUnambiguousGlobalMatch && !hunk.replaceAll) {
            const start = globalOffsets[0];
            const firstLine = offsetToLine(lineStarts, start);
            const lastLine = offsetToLine(lineStarts, start + normTarget.length - 1);
            action = `use startLine: ${firstLine}, endLine: ${lastLine} or omit both bounds.`;
          } else if (!hunk.replaceAll) {
            action = globalOffsets.length === 1 ? "include more surrounding text to disambiguate overlapping matches." : "narrow the bounds to one match or include more surrounding text.";
          }
          hint = ` Exact match found outside range at ${hitLines} \u2014 check 'path', then ${action}`;
        } else {
          const outOfBoundsStart = hunk.startLine !== void 0 && Math.trunc(hunk.startLine) > lineStarts.length;
          if (outOfBoundsStart) {
            const totalLines = lineStarts.length;
            const unit = totalLines === 1 ? "line" : "lines";
            errors.push(
              `${displayPath} hunk #${idx + 1}: startLine ${Math.trunc(hunk.startLine)} exceeds file length (${totalLines} ${unit}). Check 'path' and refresh the line bounds.`
            );
            continue;
          }
          const effStart = hunk.startLine ?? 1;
          const effEnd = hunk.endLine ?? lineStarts.length;
          const fileLines = getFileLines();
          const trimmedFileLines = getTrimmedFileLines();
          const outStart = fileLines.length > MAX_WS_SCAN_LINES ? Math.max(1, effStart - HUGE_FILE_FALLBACK_WINDOW_RADIUS) : void 0;
          const outEnd = fileLines.length > MAX_WS_SCAN_LINES ? Math.min(fileLines.length, effEnd + HUGE_FILE_FALLBACK_WINDOW_RADIUS) : void 0;
          const wsHint = detectWhitespaceMismatchHint(
            fileLines,
            normTarget,
            effStart,
            effEnd,
            false,
            trimmedFileLines
          ) || detectWhitespaceMismatchHint(
            fileLines,
            normTarget,
            outStart,
            outEnd,
            true,
            trimmedFileLines
          ) || "";
          let snippetHint;
          if (effEnd - effStart + 1 > MAX_NEARBY_LINES - 4) {
            snippetHint = findClosestRegionSnippet(
              fileLines,
              normTarget,
              effStart,
              effEnd,
              trimmedFileLines
            ) || findClosestRegionSnippet(
              fileLines,
              normTarget,
              outStart,
              outEnd,
              trimmedFileLines
            ) || formatNearbyLines(fileLines, effStart, effEnd);
          } else {
            snippetHint = formatNearbyLines(fileLines, hunk.startLine, hunk.endLine);
          }
          hint = wsHint ? `${wsHint}${snippetHint}` : `${hint}${snippetHint}`;
        }
      } else {
        const fileLines = getFileLines();
        const trimmedFileLines = getTrimmedFileLines();
        const wsHint = detectWhitespaceMismatchHint(
          fileLines,
          normTarget,
          void 0,
          void 0,
          false,
          trimmedFileLines
        ) || "";
        const snippetHint = findClosestRegionSnippet(
          fileLines,
          normTarget,
          void 0,
          void 0,
          trimmedFileLines
        );
        hint = wsHint ? `${wsHint}${snippetHint}` : `${hint}${snippetHint}`;
      }
      errors.push(
        `${displayPath} hunk #${idx + 1}: target text not found${rangeNote}.${hint}`
      );
      continue;
    }
    if (!hunk.replaceAll && (foundOffsets.length > 1 || foundOffsets.length === 1 && hasOverlappingMatch(
      normalizedContent,
      normTarget,
      foundOffsets[0],
      windowEnd
    ))) {
      const lines = foundOffsets.slice(0, 10).map((o) => formatMatchLineRange(lineStarts, o, normTarget.length, "")).join(", ");
      if (foundOffsets.length === 1) {
        errors.push(
          `${displayPath} hunk #${idx + 1}: target has overlapping matches (line: ${lines}). Include more surrounding text to make the match unambiguous. Set replaceAll: true only if non-overlapping matches in scope should all change.`
        );
      } else {
        errors.push(
          `${displayPath} hunk #${idx + 1}: target matched ${foundOffsets.length} times (lines: ${lines}). Narrow the line bounds or include more surrounding text. Set replaceAll: true only if every match in scope should change.`
        );
      }
      continue;
    }
    for (const start of foundOffsets) {
      spans.push({
        start,
        end: start + normTarget.length,
        replacement: normReplacement,
        hunkIndex: idx
      });
    }
  }
  if (errors.length > 0) {
    return {
      newNormalized: normalizedContent,
      appliedMatches: 0,
      spans: [],
      shiftedHunks: [],
      errors
    };
  }
  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < spans.length; i++) {
    const prev = spans[i - 1];
    const curr = spans[i];
    if (curr.start < prev.end) {
      const line = offsetToLine(lineStarts, curr.start);
      errors.push(
        `${displayPath}: hunk #${prev.hunkIndex + 1} and hunk #${curr.hunkIndex + 1} overlap near line ${line}. Combine them into one hunk using the current file text as the target.`
      );
    }
  }
  if (errors.length > 0) {
    return {
      newNormalized: normalizedContent,
      appliedMatches: 0,
      spans: [],
      shiftedHunks: [],
      errors
    };
  }
  const pieces = [];
  let cursor = 0;
  for (const span of spans) {
    pieces.push(normalizedContent.slice(cursor, span.start));
    pieces.push(span.replacement);
    cursor = span.end;
  }
  pieces.push(normalizedContent.slice(cursor));
  return {
    newNormalized: pieces.join(""),
    appliedMatches: spans.length,
    spans,
    shiftedHunks,
    errors: []
  };
}
function buildNormToRawOffsetMap(rawContent, normLength) {
  const map = new Int32Array(normLength + 1);
  let normIdx = 0;
  for (let rawIdx = 0; rawIdx < rawContent.length; rawIdx++) {
    if (rawContent[rawIdx] === "\r" && rawContent[rawIdx + 1] === "\n") {
      map[normIdx++] = rawIdx;
      rawIdx++;
    } else {
      map[normIdx++] = rawIdx;
    }
  }
  map[normIdx] = rawContent.length;
  return map;
}
function detectLocalSpanEol(rawContent, rawStart, rawEnd, fallbackEol) {
  let crlfCount = 0;
  let lfOnlyCount = 0;
  for (let i = rawStart; i < rawEnd; i++) {
    if (rawContent[i] === "\n") {
      if (i > rawStart && rawContent[i - 1] === "\r") crlfCount++;
      else lfOnlyCount++;
    }
  }
  if (crlfCount > lfOnlyCount) return "\r\n";
  if (lfOnlyCount > crlfCount) return "\n";
  for (let i = rawEnd; i < rawContent.length; i++) {
    if (rawContent[i] === "\n") {
      return i > 0 && rawContent[i - 1] === "\r" ? "\r\n" : "\n";
    }
  }
  for (let i = rawStart - 1; i >= 0; i--) {
    if (rawContent[i] === "\n") {
      return i > 0 && rawContent[i - 1] === "\r" ? "\r\n" : "\n";
    }
  }
  return fallbackEol;
}
function applySpansPreservingMixedEol(rawContent, normLength, spans, fallbackEol) {
  const normToRaw = buildNormToRawOffsetMap(rawContent, normLength);
  const pieces = [];
  let rawCursor = 0;
  for (const span of spans) {
    const rawStart = normToRaw[span.start];
    const rawEnd = normToRaw[span.end];
    pieces.push(rawContent.slice(rawCursor, rawStart));
    const localEol = detectLocalSpanEol(rawContent, rawStart, rawEnd, fallbackEol);
    pieces.push(
      localEol === "\r\n" ? span.replacement.replace(/\n/g, "\r\n") : span.replacement
    );
    rawCursor = rawEnd;
  }
  pieces.push(rawContent.slice(rawCursor));
  return pieces.join("");
}
function countLines(text) {
  if (!text) return 0;
  const end = text.endsWith("\n") ? text.length - 1 : text.length;
  if (end === 0) return 1;
  let count = 1;
  for (let i = 0; i < end; i++) {
    if (text[i] === "\n") count++;
  }
  return count;
}
var OVERWRITE_HEADER_PEEK_BYTES = 8192;
async function readFileHeaderBytes(filePath, maxBytes = OVERWRITE_HEADER_PEEK_BYTES) {
  const fh = await fs8.open(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}
function classifyNonTextOverwriteBuffer(buf, relPath) {
  const utf16Bom = detectUtf16Bom(buf);
  if (utf16Bom) {
    return `${relPath}: UTF-16 encoded file is not supported (convert to UTF-8 first) [${utf16Bom}]`;
  }
  if (isLikelyBinary(buf)) {
    return `${relPath}: Cannot overwrite binary file with text content`;
  }
  return null;
}
async function readOverwriteOriginal(writeTargetPath, size, relPath) {
  if (size > OVERWRITE_HEADER_PEEK_BYTES) {
    const header = await readFileHeaderBytes(writeTargetPath, OVERWRITE_HEADER_PEEK_BYTES);
    const nonTextErr2 = classifyNonTextOverwriteBuffer(header, relPath);
    if (nonTextErr2) {
      return { ok: false, error: nonTextErr2 };
    }
  }
  const buffer = await fs8.readFile(writeTargetPath);
  const nonTextErr = classifyNonTextOverwriteBuffer(buffer, relPath);
  if (nonTextErr) {
    return { ok: false, error: nonTextErr };
  }
  return { ok: true, buffer };
}
function isGitInternalPath(filePath, platform = process.platform) {
  const segments = filePath.split(/[\\/]+/);
  for (const rawSeg of segments) {
    if (!rawSeg) continue;
    let seg = rawSeg.toLowerCase();
    if (platform === "win32") {
      seg = seg.replace(/[. ]+$/, "").replace(/:.*$/, "").replace(/[. ]+$/, "");
    }
    if (seg === ".git") {
      return true;
    }
  }
  return false;
}
function isPathWithinDir(targetPath, baseDir, platform = process.platform) {
  const pathMod = platform === "win32" ? path8.win32 : path8.posix;
  const normBase = platform === "win32" ? pathMod.resolve(baseDir).toLowerCase() : pathMod.resolve(baseDir);
  const normTarget = platform === "win32" ? pathMod.resolve(targetPath).toLowerCase() : pathMod.resolve(targetPath);
  const rel = pathMod.relative(normBase, normTarget);
  if (rel === "") {
    return true;
  }
  return rel !== ".." && !rel.startsWith(`..${pathMod.sep}`) && !pathMod.isAbsolute(rel);
}
function isOutsideCwdWriteAllowed(env = process.env) {
  let raw;
  if (process.platform === "win32") {
    for (const [key, value] of Object.entries(env)) {
      if (key.toUpperCase() === "AGY_FAST_ALLOW_OUTSIDE_CWD") {
        raw = value;
        break;
      }
    }
  } else {
    raw = env.AGY_FAST_ALLOW_OUTSIDE_CWD;
  }
  const norm = (raw ?? "").trim().toLowerCase();
  return norm === "1" || norm === "true" || norm === "yes" || norm === "on";
}
async function canonicalizeTargetPath(absPath) {
  try {
    return await fs8.realpath(absPath);
  } catch {
    const trailingSegments = [];
    let current = absPath;
    while (true) {
      const parent = path8.dirname(current);
      if (parent === current) {
        return absPath;
      }
      trailingSegments.push(path8.basename(current));
      current = parent;
      try {
        const realAncestor = await fs8.realpath(current);
        return path8.join(realAncestor, ...trailingSegments.reverse());
      } catch {
      }
    }
  }
}
async function findMissingAncestorDirs(dir) {
  const missing = [];
  let current = path8.resolve(dir);
  while (true) {
    try {
      await fs8.lstat(current);
      break;
    } catch (err) {
      if (err?.code !== "ENOENT") {
        break;
      }
      missing.push(current);
      const parent = path8.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return missing;
}
var pendingEditCommit = Promise.resolve();
async function commitPlannedWrites(plans) {
  const previous = pendingEditCommit;
  let release;
  pendingEditCommit = new Promise((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    for (const plan of plans) {
      if (plan.isNoOp) continue;
      const target = plan.writeTargetPath;
      const current = await fs8.lstat(target).catch((err) => {
        if (err.code === "ENOENT") return null;
        throw err;
      });
      let matches = false;
      if (plan.originalSymlinkTarget !== null && plan.originalSymlinkTarget !== void 0) {
        matches = current?.isSymbolicLink() === true && await fs8.readlink(target) === plan.originalSymlinkTarget;
      } else if (!plan.existed) {
        matches = current === null;
      } else if (current?.isFile() && plan.originalBuffer !== null) {
        matches = current.size === plan.originalBuffer.length && (await fs8.readFile(target)).equals(plan.originalBuffer);
      }
      if (!matches) {
        throw new Error(`Edit conflict: ${plan.relPath} changed after planning; re-read and retry`);
      }
    }
    await writePlannedFiles(plans);
    const affectedPaths = [];
    let createdAny = false;
    for (const plan of plans) {
      if (plan.isNoOp) continue;
      affectedPaths.push(plan.absPath);
      if (plan.writeTargetPath !== plan.absPath) {
        affectedPaths.push(plan.writeTargetPath);
      }
      if (plan.created) createdAny = true;
    }
    if (affectedPaths.length > 0) {
      invalidateCachesAfterWrite(affectedPaths, createdAny);
    }
  } finally {
    release();
  }
}
async function writePlannedFiles(plans) {
  const written = [];
  const createdDirs = [];
  const createdDirSet = /* @__PURE__ */ new Set();
  try {
    for (const plan of plans) {
      if (plan.isNoOp) continue;
      const target = plan.writeTargetPath;
      const dir = path8.dirname(target);
      const missingDirs = await findMissingAncestorDirs(dir);
      for (let i = missingDirs.length - 1; i >= 0; i--) {
        const d = missingDirs[i];
        if (!createdDirSet.has(d)) {
          createdDirSet.add(d);
          createdDirs.push(d);
        }
      }
      await fs8.mkdir(dir, { recursive: true });
      const tmpPath = path8.join(
        dir,
        `.agy-tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
      );
      try {
        await fs8.writeFile(tmpPath, plan.newContent, "utf8");
        if (plan.originalMode !== null && process.platform !== "win32") {
          await fs8.chmod(tmpPath, plan.originalMode);
        }
      } catch (tmpErr) {
        try {
          await fs8.unlink(tmpPath);
        } catch {
        }
        throw tmpErr;
      }
      try {
        await fs8.rename(tmpPath, target);
        written.push(plan);
      } catch (renameErr) {
        try {
          await fs8.unlink(tmpPath);
        } catch {
        }
        if (createdDirSet.has(target)) throw renameErr;
        written.push(plan);
        if (plan.originalSymlinkTarget) {
          try {
            await fs8.unlink(target);
          } catch {
          }
        }
        await fs8.writeFile(target, plan.newContent, "utf8");
        if (plan.originalMode !== null && process.platform !== "win32") {
          try {
            await fs8.chmod(target, plan.originalMode);
          } catch {
          }
        }
        void renameErr;
      }
    }
  } catch (err) {
    const rollbackFailures = [];
    for (let i = written.length - 1; i >= 0; i--) {
      const item = written[i];
      const target = item.writeTargetPath;
      try {
        if (item.originalSymlinkTarget) {
          await fs8.unlink(target).catch(() => {
          });
          await fs8.symlink(item.originalSymlinkTarget, target);
        } else if (item.existed && item.originalBuffer !== null) {
          await fs8.writeFile(target, item.originalBuffer);
          if (item.originalMode !== null && process.platform !== "win32") {
            await fs8.chmod(target, item.originalMode);
          }
        } else if (!item.existed) {
          await fs8.unlink(target).catch((unlinkErr) => {
            if (unlinkErr.code !== "ENOENT") throw unlinkErr;
          });
        }
      } catch (rollbackErr) {
        rollbackFailures.push(`${item.relPath}: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`);
      }
    }
    for (let i = createdDirs.length - 1; i >= 0; i--) {
      try {
        await fs8.rmdir(createdDirs[i]);
      } catch (cleanupErr) {
        if (cleanupErr.code !== "ENOENT") {
          rollbackFailures.push(`${createdDirs[i]}: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`);
        }
      }
    }
    const message = err instanceof Error ? err.message : String(err);
    if (rollbackFailures.length > 0) {
      throw new Error(formatErrorBulletsWithinBytes(
        "Write failed (rollback incomplete; inspect affected files before retrying):",
        [`Original write error: ${message}`, ...rollbackFailures],
        DEFAULT_INLINE_MAX_BYTES
      ));
    }
    throw new Error(`Write failed (changes rolled back): ${message}`);
  }
}
function corruptedEditsError(items) {
  return {
    text: formatCorruptedArrayError({
      header: "Validation failed (0 files modified)",
      toolName: "apply_edits",
      items,
      fallbackAdvice: "fall back to built-in edit_file / write_file for this batch only. Use apply_edits again for the next batch."
    }),
    isError: true
  };
}
function resolveHunkFieldWithAliases(rawHunk, canonicalKey, aliasKeys) {
  const hasCanonical = rawHunk[canonicalKey] !== void 0;
  const presentAliases = aliasKeys.filter((key) => rawHunk[key] !== void 0);
  if (hasCanonical) {
    const canonicalVal = rawHunk[canonicalKey];
    for (const aliasKey of presentAliases) {
      if (rawHunk[aliasKey] !== canonicalVal) {
        return {
          ok: false,
          error: `conflicting '${canonicalKey}' and alias '${aliasKey}' (values differ; omit the alias or make them identical)`
        };
      }
    }
    return { ok: true, value: canonicalVal };
  }
  if (presentAliases.length === 0) {
    return { ok: true, value: void 0 };
  }
  const firstKey = presentAliases[0];
  const firstVal = rawHunk[firstKey];
  for (let k = 1; k < presentAliases.length; k++) {
    const otherKey = presentAliases[k];
    if (rawHunk[otherKey] !== firstVal) {
      return {
        ok: false,
        error: `conflicting aliases '${firstKey}' and '${otherKey}' (values differ; use '${canonicalKey}')`
      };
    }
  }
  return { ok: true, value: firstVal };
}
function normalizeEditHunk(rawHunk) {
  const targetRes = resolveHunkFieldWithAliases(rawHunk, "target", [
    "oldText",
    "old_string"
  ]);
  const replacementRes = resolveHunkFieldWithAliases(rawHunk, "replacement", [
    "newText",
    "new_string"
  ]);
  const errors = [];
  if (!targetRes.ok) errors.push(targetRes.error);
  if (!replacementRes.ok) errors.push(replacementRes.error);
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    hunk: {
      ...rawHunk,
      ...rawHunk.startLine === null ? { startLine: void 0 } : {},
      ...rawHunk.endLine === null ? { endLine: void 0 } : {},
      ...rawHunk.replaceAll === null ? { replaceAll: void 0 } : {},
      target: targetRes.value,
      replacement: replacementRes.value
    }
  };
}
function formatErrorBulletsWithinBytes(heading, errors, maxBytes) {
  const full = `${heading}
- ${errors.join("\n- ")}`;
  if (Buffer.byteLength(full, "utf8") <= maxBytes) {
    return full;
  }
  const headingPrefix = `${heading}
`;
  const availBytes = maxBytes - Buffer.byteLength(headingPrefix, "utf8");
  if (availBytes <= 64 || errors.length <= 1) {
    return truncateWithByteNotice(full, maxBytes);
  }
  const fittedBullets = fitSectionsToByteBudget(
    errors.map((e) => `- ${e}`),
    availBytes,
    availBytes,
    "\n"
  );
  const assembled = `${headingPrefix}${fittedBullets}`;
  return Buffer.byteLength(assembled, "utf8") <= maxBytes ? assembled : truncateWithByteNotice(assembled, maxBytes);
}
function formatAppliedCountPhrase(totalCount, noOpCount, dryRun) {
  if (dryRun) {
    return noOpCount > 0 ? `${totalCount} valid (${noOpCount} unchanged)` : `${totalCount} valid`;
  }
  const writtenCount = totalCount - noOpCount;
  return noOpCount > 0 ? `${writtenCount} written, ${noOpCount} unchanged` : `${writtenCount} written`;
}
function formatAppliedSummaryCompact(totalCount, noOpCount, dryRun) {
  if (dryRun) {
    return noOpCount > 0 ? `${totalCount} file(s) valid (${noOpCount} unchanged)` : `${totalCount} file(s) valid`;
  }
  const writtenCount = totalCount - noOpCount;
  return noOpCount > 0 ? `${writtenCount} file(s) written, ${noOpCount} unchanged` : `${writtenCount} file(s) written`;
}
function compactSummaryLinesToBytes(header, summaryLines, noOpCount, maxBytes) {
  const full = `${header}
${summaryLines.join("\n")}`;
  if (Buffer.byteLength(full, "utf8") <= maxBytes) {
    return full;
  }
  const countSummary = formatAppliedSummaryCompact(summaryLines.length, noOpCount, false);
  const totalPhrase = formatAppliedCountPhrase(summaryLines.length, noOpCount, false);
  const minimal = `${header} (${countSummary}; list omitted to preserve verify diagnostics)`;
  const headerPrefix = `${header}
`;
  const kept = [];
  let usedBytes = Buffer.byteLength(headerPrefix, "utf8");
  for (let i = 0; i < summaryLines.length; i++) {
    const line = summaryLines[i];
    const remaining = summaryLines.length - (i + 1);
    const omitNotice = remaining > 0 ? `
... (+${remaining} more applied file(s) omitted; total ${totalPhrase})` : "";
    const lineBytes = (kept.length > 0 ? 1 : 0) + Buffer.byteLength(line, "utf8");
    if (usedBytes + lineBytes + Buffer.byteLength(omitNotice, "utf8") > maxBytes) {
      break;
    }
    kept.push(line);
    usedBytes += lineBytes;
  }
  if (kept.length > 0) {
    const omitted = summaryLines.length - kept.length;
    return omitted > 0 ? `${headerPrefix}${kept.join("\n")}
... (+${omitted} more applied file(s) omitted; total ${totalPhrase})` : `${headerPrefix}${kept.join("\n")}`;
  }
  return Buffer.byteLength(minimal, "utf8") <= maxBytes ? minimal : truncateWithByteNotice(minimal, maxBytes);
}
function formatBestEffortPartialResult(params) {
  const {
    partialHeader,
    errors,
    summaryLines,
    appliedPaths = [],
    noOpCount,
    dryRun,
    verifySkipped,
    maxBytes
  } = params;
  const failedHeading = dryRun ? "Failed (correct these files and retry the full dry run):" : "Failed (retry all intended edits for these failed files; skip applied files):";
  const failedFull = `${failedHeading}
- ${errors.join("\n- ")}`;
  const appliedFull = `Applied:
${summaryLines.join("\n")}`;
  const verifyNote = verifySkipped ? "Verify skipped because failed file(s) remain; fix only the failed file(s) and re-run verify." : "";
  const joinSections = (failedText, appliedText) => {
    const parts = [partialHeader, failedText, appliedText];
    if (verifyNote) parts.push(verifyNote);
    return parts.join("\n\n");
  };
  const fullText = joinSections(failedFull, appliedFull);
  if (Buffer.byteLength(fullText, "utf8") <= maxBytes) {
    return fullText;
  }
  const countSummary = formatAppliedSummaryCompact(summaryLines.length, noOpCount, dryRun);
  const totalPhrase = formatAppliedCountPhrase(summaryLines.length, noOpCount, dryRun);
  const minimalApplied = `Applied: ${countSummary} (list omitted to preserve failure diagnostics).`;
  const fixedBytes = Buffer.byteLength(partialHeader, "utf8") + 4 + // "\n\n" before failed + "\n\n" before applied
  (verifyNote ? 2 + Buffer.byteLength(verifyNote, "utf8") : 0);
  const minAppliedBytes = Math.min(
    Buffer.byteLength(appliedFull, "utf8"),
    Buffer.byteLength(minimalApplied, "utf8")
  );
  const maxFailedBytes = Math.max(256, maxBytes - fixedBytes - minAppliedBytes);
  const failedSection = formatErrorBulletsWithinBytes(
    failedHeading,
    errors,
    maxFailedBytes
  );
  const remainingForApplied = maxBytes - fixedBytes - Buffer.byteLength(failedSection, "utf8");
  let appliedSection = minimalApplied;
  if (remainingForApplied >= Buffer.byteLength(appliedFull, "utf8")) {
    appliedSection = appliedFull;
  } else {
    const appliedPrefix = "Applied:\n";
    const keptLines = [];
    let usedBytes = Buffer.byteLength(appliedPrefix, "utf8");
    for (let i = 0; i < summaryLines.length; i++) {
      const line = summaryLines[i];
      const remainingCount = summaryLines.length - (i + 1);
      const omitNotice = remainingCount > 0 ? `
... (+${remainingCount} more applied file(s) omitted; total ${totalPhrase})` : "";
      const lineBytes = (keptLines.length > 0 ? 1 : 0) + Buffer.byteLength(line, "utf8");
      if (usedBytes + lineBytes + Buffer.byteLength(omitNotice, "utf8") > remainingForApplied) {
        break;
      }
      keptLines.push(line);
      usedBytes += lineBytes;
    }
    if (keptLines.length > 0) {
      const omitted = summaryLines.length - keptLines.length;
      appliedSection = omitted > 0 ? `${appliedPrefix}${keptLines.join("\n")}
... (+${omitted} more applied file(s) omitted; total ${totalPhrase})` : `${appliedPrefix}${keptLines.join("\n")}`;
    } else if (appliedPaths.length > 0) {
      const compactPrefix = dryRun ? "Applied paths (valid): " : "Applied paths (skip on retry): ";
      const keptPaths = [];
      let pathBytes = Buffer.byteLength(compactPrefix, "utf8");
      for (let i = 0; i < appliedPaths.length; i++) {
        const p = appliedPaths[i];
        const rem = appliedPaths.length - (i + 1);
        const suffix = rem > 0 ? ` (+${rem} more)` : "";
        const piece = keptPaths.length > 0 ? `, ${p}` : p;
        const pieceBytes = Buffer.byteLength(piece, "utf8");
        if (pathBytes + pieceBytes + Buffer.byteLength(suffix, "utf8") > remainingForApplied) {
          break;
        }
        keptPaths.push(p);
        pathBytes += pieceBytes;
      }
      if (keptPaths.length > 0) {
        const rem = appliedPaths.length - keptPaths.length;
        appliedSection = `${compactPrefix}${keptPaths.join(", ")}${rem > 0 ? ` (+${rem} more)` : ""}`;
      }
    }
  }
  const assembled = joinSections(failedSection, appliedSection);
  return Buffer.byteLength(assembled, "utf8") <= maxBytes ? assembled : truncateWithByteNotice(assembled, maxBytes);
}
var DIFF_CONTEXT_LINES = 2;
var CREATED_DIFF_MAX_LINES = 40;
var DIFF_LCS_CELL_LIMIT = 4e4;
function splitDiffLines(text) {
  if (text.length === 0) {
    return { lines: [], hasTrailingNewline: false };
  }
  if (text.endsWith("\n")) {
    return { lines: text.slice(0, -1).split("\n"), hasTrailingNewline: true };
  }
  return { lines: text.split("\n"), hasTrailingNewline: false };
}
function computeLineDiffOps(oldLines, newLines, oldBase = 0, newBase = 0) {
  const ops = [];
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    ops.push({
      kind: " ",
      line: oldLines[prefix],
      oldIdx: oldBase + prefix,
      newIdx: newBase + prefix
    });
    prefix++;
  }
  let suffix = 0;
  while (suffix < minLen - prefix && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]) {
    suffix++;
  }
  const aEnd = oldLines.length - suffix;
  const bEnd = newLines.length - suffix;
  const aLen = aEnd - prefix;
  const bLen2 = bEnd - prefix;
  if (aLen > 0 || bLen2 > 0) {
    if (aLen === 0) {
      for (let j = prefix; j < bEnd; j++) {
        ops.push({ kind: "+", line: newLines[j], oldIdx: oldBase + prefix, newIdx: newBase + j });
      }
    } else if (bLen2 === 0) {
      for (let i = prefix; i < aEnd; i++) {
        ops.push({ kind: "-", line: oldLines[i], oldIdx: oldBase + i, newIdx: newBase + prefix });
      }
    } else if (aLen * bLen2 <= DIFF_LCS_CELL_LIMIT) {
      const cols = bLen2 + 1;
      const dp = new Int32Array((aLen + 1) * cols);
      for (let i2 = aLen - 1; i2 >= 0; i2--) {
        const row = i2 * cols;
        const nextRow = (i2 + 1) * cols;
        for (let j2 = bLen2 - 1; j2 >= 0; j2--) {
          if (oldLines[prefix + i2] === newLines[prefix + j2]) {
            dp[row + j2] = dp[nextRow + j2 + 1] + 1;
          } else {
            const down = dp[nextRow + j2];
            const right = dp[row + j2 + 1];
            dp[row + j2] = down >= right ? down : right;
          }
        }
      }
      let i = 0;
      let j = 0;
      while (i < aLen && j < bLen2) {
        if (oldLines[prefix + i] === newLines[prefix + j]) {
          ops.push({
            kind: " ",
            line: oldLines[prefix + i],
            oldIdx: oldBase + prefix + i,
            newIdx: newBase + prefix + j
          });
          i++;
          j++;
        } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
          ops.push({
            kind: "-",
            line: oldLines[prefix + i],
            oldIdx: oldBase + prefix + i,
            newIdx: newBase + prefix + j
          });
          i++;
        } else {
          ops.push({
            kind: "+",
            line: newLines[prefix + j],
            oldIdx: oldBase + prefix + i,
            newIdx: newBase + prefix + j
          });
          j++;
        }
      }
      while (i < aLen) {
        ops.push({
          kind: "-",
          line: oldLines[prefix + i],
          oldIdx: oldBase + prefix + i,
          newIdx: newBase + prefix + j
        });
        i++;
      }
      while (j < bLen2) {
        ops.push({
          kind: "+",
          line: newLines[prefix + j],
          oldIdx: oldBase + prefix + i,
          newIdx: newBase + prefix + j
        });
        j++;
      }
    } else {
      for (let i = prefix; i < aEnd; i++) {
        ops.push({ kind: "-", line: oldLines[i], oldIdx: oldBase + i, newIdx: newBase + prefix });
      }
      for (let j = prefix; j < bEnd; j++) {
        ops.push({ kind: "+", line: newLines[j], oldIdx: oldBase + aEnd, newIdx: newBase + j });
      }
    }
  }
  for (let s = 0; s < suffix; s++) {
    const oldI = aEnd + s;
    const newI = bEnd + s;
    ops.push({
      kind: " ",
      line: oldLines[oldI],
      oldIdx: oldBase + oldI,
      newIdx: newBase + newI
    });
  }
  return ops;
}
function formatUnifiedHunksFromOps(ops, contextLines = DIFF_CONTEXT_LINES) {
  const changeIndices = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].kind !== " ") {
      changeIndices.push(i);
    }
  }
  if (changeIndices.length === 0) return [];
  const clusters = [];
  let clusterStart = changeIndices[0];
  let clusterEnd = changeIndices[0];
  for (let i = 1; i < changeIndices.length; i++) {
    const idx = changeIndices[i];
    if (idx - clusterEnd <= contextLines * 2 + 1) {
      clusterEnd = idx;
    } else {
      clusters.push({ start: clusterStart, end: clusterEnd });
      clusterStart = idx;
      clusterEnd = idx;
    }
  }
  clusters.push({ start: clusterStart, end: clusterEnd });
  return clusters.map(({ start, end }) => {
    const winStart = Math.max(0, start - contextLines);
    const winEnd = Math.min(ops.length - 1, end + contextLines);
    const hunkOps = ops.slice(winStart, winEnd + 1);
    let oldCount = 0;
    let newCount = 0;
    for (const op of hunkOps) {
      if (op.kind !== "+") oldCount++;
      if (op.kind !== "-") newCount++;
    }
    const firstOp = hunkOps[0];
    const oldStart = oldCount === 0 ? firstOp.oldIdx : firstOp.oldIdx + 1;
    const newStart = newCount === 0 ? firstOp.newIdx : firstOp.newIdx + 1;
    const header = `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`;
    const body = hunkOps.map((op) => `${op.kind}${op.line}`);
    return `${header}
${body.join("\n")}`;
  });
}
function buildCompactDiffForHunkPlans(relPath, normalizedOriginal, spans) {
  if (spans.length === 0) return "";
  const lineStarts = computeLineStarts(normalizedOriginal);
  const { lines: oldLines, hasTrailingNewline: oldTrailingNl } = splitDiffLines(normalizedOriginal);
  const maxLineIdx = Math.max(0, oldLines.length - 1);
  const rawGroups = [];
  for (const span of spans) {
    const rawStartLine = offsetToLine(lineStarts, span.start) - 1;
    const startLineIdx = Math.min(maxLineIdx, rawStartLine);
    let endLineIdx = span.end > span.start ? Math.min(maxLineIdx, offsetToLine(lineStarts, span.end - 1) - 1) : startLineIdx;
    if (endLineIdx < oldLines.length - 1 && span.end > span.start && normalizedOriginal[span.end - 1] === "\n" && (span.replacement.length > 0 || span.start > (lineStarts[startLineIdx] ?? 0)) && !span.replacement.endsWith("\n")) {
      endLineIdx++;
    }
    const prev = rawGroups[rawGroups.length - 1];
    if (prev && startLineIdx <= prev.endLineIdx + DIFF_CONTEXT_LINES * 2 + 1) {
      prev.endLineIdx = Math.max(prev.endLineIdx, endLineIdx);
      prev.spans.push(span);
    } else {
      rawGroups.push({ startLineIdx, endLineIdx, spans: [span] });
    }
  }
  const computeRegionNewText = (group) => {
    const byteStart = lineStarts[group.startLineIdx] ?? 0;
    const byteEnd = group.endLineIdx + 1 < lineStarts.length && group.endLineIdx + 1 < oldLines.length ? lineStarts[group.endLineIdx + 1] : normalizedOriginal.length;
    const pieces = [];
    let cursor = byteStart;
    for (const sp of group.spans) {
      pieces.push(normalizedOriginal.slice(cursor, sp.start));
      pieces.push(sp.replacement);
      cursor = sp.end;
    }
    pieces.push(normalizedOriginal.slice(cursor, byteEnd));
    return pieces.join("");
  };
  const groups = [];
  let gi = 0;
  while (gi < rawGroups.length) {
    const current = {
      startLineIdx: rawGroups[gi].startLineIdx,
      endLineIdx: rawGroups[gi].endLineIdx,
      spans: [...rawGroups[gi].spans]
    };
    gi++;
    while (true) {
      while (gi < rawGroups.length && rawGroups[gi].startLineIdx <= current.endLineIdx + DIFF_CONTEXT_LINES * 2 + 1) {
        const nxt = rawGroups[gi];
        current.endLineIdx = Math.max(current.endLineIdx, nxt.endLineIdx);
        current.spans.push(...nxt.spans);
        gi++;
      }
      if (current.endLineIdx >= oldLines.length - 1) {
        break;
      }
      const regionNewText = computeRegionNewText(current);
      if (regionNewText.length === 0 || regionNewText.endsWith("\n")) {
        break;
      }
      current.endLineIdx++;
    }
    groups.push(current);
  }
  const allHunks = [];
  let cumulativeDelta = 0;
  for (const group of groups) {
    const regionStart = group.startLineIdx;
    const regionEnd = group.endLineIdx;
    const regionNewText = computeRegionNewText(group);
    const regionOldLines = oldLines.slice(regionStart, regionEnd + 1);
    const regionNewLines = splitDiffLines(regionNewText).lines;
    const ctxBeforeStart = Math.max(0, regionStart - DIFF_CONTEXT_LINES);
    const ctxAfterEnd = Math.min(oldLines.length - 1, regionEnd + DIFF_CONTEXT_LINES);
    const newRegionStart = regionStart + cumulativeDelta;
    const ops = [];
    for (let i = ctxBeforeStart; i < regionStart; i++) {
      ops.push({
        kind: " ",
        line: oldLines[i],
        oldIdx: i,
        newIdx: i + cumulativeDelta
      });
    }
    ops.push(
      ...computeLineDiffOps(regionOldLines, regionNewLines, regionStart, newRegionStart)
    );
    const afterNewDelta = cumulativeDelta + (regionNewLines.length - regionOldLines.length);
    for (let i = regionEnd + 1; i <= ctxAfterEnd; i++) {
      ops.push({
        kind: " ",
        line: oldLines[i],
        oldIdx: i,
        newIdx: i + afterNewDelta
      });
    }
    allHunks.push(...formatUnifiedHunksFromOps(ops, DIFF_CONTEXT_LINES));
    cumulativeDelta = afterNewDelta;
  }
  if (allHunks.length === 0) {
    const lastOld = oldLines.length;
    const lastNew = lastOld + cumulativeDelta;
    const note = oldTrailingNl ? "trailing newline removed" : "trailing newline added";
    allHunks.push(`@@ -${lastOld},0 +${lastNew},0 @@
\\ ${note}`);
  }
  return `--- a/${relPath}
+++ b/${relPath}
${allHunks.join("\n")}`;
}
function buildCompactDiffForCreate(relPath, originalBuffer, createBodyNormalized, existed) {
  const { lines: newLines, hasTrailingNewline: newTrailingNl } = splitDiffLines(createBodyNormalized);
  if (!existed || !originalBuffer) {
    if (newLines.length === 0) {
      return `--- /dev/null
+++ b/${relPath}
@@ -0,0 +0,0 @@
 (empty file)`;
    }
    const shown = newLines.slice(0, CREATED_DIFF_MAX_LINES);
    const omitted = newLines.length - shown.length;
    const body = shown.map((l) => `+${l}`).join("\n");
    const suffix = omitted > 0 ? `
... (+${omitted} more created line(s))` : "";
    return `--- /dev/null
+++ b/${relPath}
@@ -0,0 +1,${newLines.length} @@
${body}${suffix}`;
  }
  const rawOld = (hasUtf8Bom(originalBuffer) ? originalBuffer.subarray(3) : originalBuffer).toString("utf8");
  const { lines: oldLines, hasTrailingNewline: oldTrailingNl } = splitDiffLines(
    rawOld.replace(/\r\n/g, "\n")
  );
  const ops = computeLineDiffOps(oldLines, newLines, 0, 0);
  const hunks = formatUnifiedHunksFromOps(ops, DIFF_CONTEXT_LINES);
  if (hunks.length === 0) {
    if (oldTrailingNl === newTrailingNl) return "";
    const note = oldTrailingNl ? "trailing newline removed" : "trailing newline added";
    hunks.push(`@@ -${oldLines.length},0 +${newLines.length},0 @@
\\ ${note}`);
  }
  return `--- a/${relPath}
+++ b/${relPath}
${hunks.join("\n")}`;
}
function packCompactDiffsWithinBudget(diffBlocks, maxBytes) {
  if (diffBlocks.length === 0 || maxBytes < 140) return "";
  const joined = diffBlocks.join("\n");
  if (Buffer.byteLength(joined, "utf8") <= maxBytes) {
    return joined;
  }
  const footer = "\n... [diff truncated to fit 8800B budget; line stats above remain complete]";
  const contentBudget = maxBytes - Buffer.byteLength(footer, "utf8");
  if (contentBudget < 80) return "";
  const kept = [];
  let usedBytes = 0;
  let truncated = false;
  for (const block of diffBlocks) {
    const sepBeforeBlock = kept.length > 0 ? 1 : 0;
    const blockBytes = sepBeforeBlock + Buffer.byteLength(block, "utf8");
    if (usedBytes + blockBytes <= contentBudget) {
      kept.push(...block.split("\n"));
      usedBytes += blockBytes;
      continue;
    }
    const blockLines = block.split("\n");
    const candidateLines = [];
    let candidateBytes = usedBytes;
    let lastBodyEnd = 0;
    for (let lineIdx = 0; lineIdx < blockLines.length; lineIdx++) {
      const line = blockLines[lineIdx];
      const sep = kept.length > 0 || candidateLines.length > 0 ? 1 : 0;
      const lineBytes = sep + Buffer.byteLength(line, "utf8");
      if (candidateBytes + lineBytes > contentBudget) {
        break;
      }
      candidateLines.push(line);
      candidateBytes += lineBytes;
      if (lineIdx >= 2 && !line.startsWith("@@ ")) {
        lastBodyEnd = candidateLines.length;
      }
    }
    truncated = true;
    if (lastBodyEnd > 0) {
      const validSlice = candidateLines.slice(0, lastBodyEnd);
      const validText = validSlice.join("\n");
      usedBytes += (kept.length > 0 ? 1 : 0) + Buffer.byteLength(validText, "utf8");
      kept.push(...validSlice);
      break;
    }
  }
  if (kept.length === 0) {
    return truncated ? "... [diff omitted to fit 8800B budget; line stats above remain complete]" : "";
  }
  return truncated ? `${kept.join("\n")}${footer}` : kept.join("\n");
}
async function runApplyEdits(input) {
  const parsedEdits = parseMaybeJsonArray(input?.edits);
  if (!parsedEdits.ok) {
    if (parsedEdits.kind === "corrupted_literal" || parsedEdits.kind === "wrong_type" && (typeof input?.edits === "boolean" || input?.edits === null)) {
      return corruptedEditsError([
        {
          label: "edits",
          value: parsedEdits.kind === "corrupted_literal" ? parsedEdits.value : input.edits,
          expected: "an array of edit objects"
        }
      ]);
    }
    if (parsedEdits.kind === "invalid_json") {
      return {
        text: withValidationExample(
          `Error: 'edits' is not a valid JSON array (0 files modified): ${parsedEdits.detail}`,
          TOOL_VALIDATION_EXAMPLES.apply_edits
        ),
        isError: true
      };
    }
    return {
      text: withValidationExample(
        "Error: 'edits' must be a non-empty JSON array string (or array) of file edit objects.",
        TOOL_VALIDATION_EXAMPLES.apply_edits
      ),
      isError: true
    };
  }
  const rawEdits = parsedEdits.value;
  if (rawEdits.length === 0) {
    return corruptedEditsError([
      { label: "edits", value: rawEdits, expected: "a non-empty array of edit objects" }
    ]);
  }
  if (rawEdits.length > 50) {
    return {
      text: "Error: 'edits' supports at most 50 file entries per call.",
      isError: true
    };
  }
  const corruptedItems = [];
  const normalizedEdits = [];
  for (let i = 0; i < rawEdits.length; i++) {
    const rawEntry = rawEdits[i];
    if (!isPlainObject(rawEntry)) {
      corruptedItems.push({ label: `edits[${i}]`, value: rawEntry, expected: "an edit object" });
      continue;
    }
    let normalizedHunks;
    const hunkAliasErrors = [];
    const normalizedCreate = rawEntry.create === null ? void 0 : rawEntry.create;
    const normalizedOverwrite = rawEntry.overwrite === null ? void 0 : rawEntry.overwrite;
    const ignoreStrictNullHunks = rawEntry.hunks === null && typeof normalizedCreate === "string";
    if (rawEntry.hunks !== void 0 && !ignoreStrictNullHunks) {
      const parsedHunks = parseMaybeJsonArray(rawEntry.hunks);
      if (!parsedHunks.ok) {
        corruptedItems.push({
          label: `edits[${i}].hunks`,
          value: parsedHunks.kind === "corrupted_literal" ? parsedHunks.value : rawEntry.hunks,
          expected: "an array of hunk objects"
        });
        continue;
      }
      let hunkCorrupted = false;
      const resolvedHunks = [];
      for (let j = 0; j < parsedHunks.value.length; j++) {
        const rawHunk = parsedHunks.value[j];
        if (!isPlainObject(rawHunk)) {
          corruptedItems.push({
            label: `edits[${i}].hunks[${j}]`,
            value: rawHunk,
            expected: "a hunk object"
          });
          hunkCorrupted = true;
          continue;
        }
        const normRes = normalizeEditHunk(rawHunk);
        if (!normRes.ok) {
          for (const message of normRes.errors) {
            hunkAliasErrors.push({ hunkIndex: j, message });
          }
        } else {
          resolvedHunks.push(normRes.hunk);
        }
      }
      if (hunkCorrupted) continue;
      normalizedHunks = resolvedHunks;
    }
    const effectiveCreate = normalizedCreate === "" && Array.isArray(normalizedHunks) && normalizedHunks.length > 0 && normalizedOverwrite !== true ? void 0 : normalizedCreate;
    normalizedEdits.push({
      path: rawEntry.path,
      hunks: normalizedHunks,
      create: effectiveCreate,
      overwrite: normalizedOverwrite,
      ...hunkAliasErrors.length > 0 ? { hunkAliasErrors } : {}
    });
  }
  if (corruptedItems.length > 0) {
    return corruptedEditsError(corruptedItems);
  }
  let validatedVerify = null;
  const rawVerify = input.verify === null ? void 0 : input.verify;
  if (rawVerify !== void 0) {
    if (typeof rawVerify === "string") {
      if (rawVerify.trim()) {
        validatedVerify = { command: rawVerify };
      }
    } else if (isPlainObject(rawVerify)) {
      const cmd = rawVerify.command;
      if (typeof cmd !== "string" || !cmd.trim()) {
        return {
          text: withValidationExample(
            "Validation failed (0 files modified):\n- 'verify.command' must be a non-empty string.",
            TOOL_VALIDATION_EXAMPLES.apply_edits
          ),
          isError: true
        };
      }
      const rawVerifyCwd = rawVerify.cwd === null ? void 0 : rawVerify.cwd;
      if (rawVerifyCwd !== void 0 && typeof rawVerifyCwd !== "string") {
        return {
          text: withValidationExample(
            "Validation failed (0 files modified):\n- 'verify.cwd' must be a string.",
            TOOL_VALIDATION_EXAMPLES.apply_edits
          ),
          isError: true
        };
      }
      const rawSpecTimeout = rawVerify.timeoutSec === null ? void 0 : rawVerify.timeoutSec;
      const parsedSpecTimeout = typeof rawSpecTimeout === "number" || typeof rawSpecTimeout === "string" && rawSpecTimeout.trim() !== "" ? Number(rawSpecTimeout) : void 0;
      validatedVerify = {
        command: cmd,
        cwd: rawVerifyCwd,
        timeoutSec: parsedSpecTimeout !== void 0 && Number.isFinite(parsedSpecTimeout) ? parsedSpecTimeout : void 0
      };
    } else {
      return {
        text: withValidationExample(
          "Validation failed (0 files modified):\n- 'verify' must be a command string or { command, cwd?, timeoutSec? } object.",
          TOOL_VALIDATION_EXAMPLES.apply_edits
        ),
        isError: true
      };
    }
  }
  const rawDiff = input.diff === null ? void 0 : input.diff;
  if (rawDiff !== void 0 && typeof rawDiff !== "boolean") {
    return {
      text: withValidationExample(
        "Validation failed (0 files modified):\n- 'diff' must be a boolean.",
        TOOL_VALIDATION_EXAMPLES.apply_edits
      ),
      isError: true
    };
  }
  const includeDiff = rawDiff === true;
  const baseCwd = resolvePath(input.cwd || process.cwd());
  const allowOutsideCwd = isOutsideCwdWriteAllowed();
  const canonicalBaseCwd = await canonicalizeTargetPath(baseCwd);
  if (!input.dryRun && validatedVerify?.cwd) {
    const resolvedVerifyCwd = resolvePath(validatedVerify.cwd, baseCwd);
    const canonicalVerifyCwd = await canonicalizeTargetPath(resolvedVerifyCwd);
    if (!allowOutsideCwd && (!isPathWithinDir(resolvedVerifyCwd, baseCwd) || !isPathWithinDir(canonicalVerifyCwd, canonicalBaseCwd))) {
      return {
        text: `Validation failed (0 files modified):
- 'verify.cwd' escapes workspace cwd (${baseCwd}): ${validatedVerify.cwd}. Pass the target project's 'cwd' explicitly, or set AGY_FAST_ALLOW_OUTSIDE_CWD=1 if cross-workspace execution is intentional.`,
        isError: true
      };
    }
    try {
      const st = await fs8.stat(resolvedVerifyCwd);
      if (!st.isDirectory()) {
        return {
          text: `Validation failed (0 files modified):
- 'verify.cwd' is not a directory: ${validatedVerify.cwd}`,
          isError: true
        };
      }
    } catch {
      return {
        text: `Validation failed (0 files modified):
- 'verify.cwd' directory not found: ${validatedVerify.cwd}`,
        isError: true
      };
    }
  }
  const mergedByPath = /* @__PURE__ */ new Map();
  const errors = [];
  for (let i = 0; i < normalizedEdits.length; i++) {
    const entry = normalizedEdits[i];
    if (typeof entry.path !== "string" || !entry.path.trim()) {
      errors.push(`edits[${i}]: 'path' must be a non-empty string`);
      if (entry.hunkAliasErrors) {
        for (const err of entry.hunkAliasErrors) {
          errors.push(`edits[${i}] hunk #${err.hunkIndex + 1}: ${err.message}`);
        }
      }
      continue;
    }
    const absPath = resolvePath(entry.path, baseCwd);
    const writeTargetPath = await canonicalizeTargetPath(absPath);
    const relPath = toPosixPath(path8.relative(baseCwd, absPath)) || path8.basename(absPath);
    if (entry.hunkAliasErrors && entry.hunkAliasErrors.length > 0) {
      for (const err of entry.hunkAliasErrors) {
        errors.push(`${relPath} hunk #${err.hunkIndex + 1}: ${err.message}`);
      }
      continue;
    }
    if (!allowOutsideCwd && (!isPathWithinDir(absPath, baseCwd) || !isPathWithinDir(writeTargetPath, canonicalBaseCwd))) {
      errors.push(
        `${relPath}: refusing to write outside workspace cwd (${baseCwd}). Pass the target project's 'cwd' explicitly, or set AGY_FAST_ALLOW_OUTSIDE_CWD=1 if cross-workspace writes are intentional`
      );
      continue;
    }
    if (isGitInternalPath(absPath) || isGitInternalPath(writeTargetPath)) {
      errors.push(`${relPath}: refusing to modify Git internal metadata path (.git)`);
      continue;
    }
    const hasCreate = typeof entry.create === "string";
    const hasHunks = Array.isArray(entry.hunks) && entry.hunks.length > 0;
    if (!hasCreate && !hasHunks) {
      errors.push(`${relPath}: must specify either non-empty 'hunks' or 'create'`);
      continue;
    }
    if (hasCreate && hasHunks) {
      errors.push(`${relPath}: cannot specify both 'create' and 'hunks' on the same entry`);
      continue;
    }
    const mergeKey = process.platform === "win32" || process.platform === "darwin" ? writeTargetPath.toLowerCase() : writeTargetPath;
    const existing = mergedByPath.get(mergeKey);
    if (!existing) {
      mergedByPath.set(mergeKey, {
        absPath,
        writeTargetPath,
        relPath,
        create: hasCreate ? entry.create : void 0,
        overwrite: entry.overwrite,
        hunks: hasHunks ? [...entry.hunks] : []
      });
    } else {
      if (hasCreate || existing.create !== void 0) {
        errors.push(`${relPath}: duplicate entries cannot mix 'create' with other edits`);
        continue;
      }
      existing.hunks.push(...entry.hunks);
    }
  }
  if (errors.length > 0) {
    const exampleSuffix = `
Example: ${TOOL_VALIDATION_EXAMPLES.apply_edits}`;
    const exampleSuffixBytes = Buffer.byteLength(exampleSuffix, "utf8");
    const formatted = formatErrorBulletsWithinBytes(
      "Validation failed (0 files modified):",
      errors,
      DEFAULT_INLINE_MAX_BYTES - exampleSuffixBytes
    );
    return {
      text: withValidationExample(formatted, TOOL_VALIDATION_EXAMPLES.apply_edits),
      isError: true
    };
  }
  const plans = [];
  for (const item of mergedByPath.values()) {
    if (item.create !== void 0) {
      let exists = false;
      let originalBuffer = null;
      let originalMode = null;
      let originalSymlinkTarget = null;
      try {
        const lst = await fs8.lstat(item.writeTargetPath);
        if (lst.isSymbolicLink()) {
          try {
            const st = await fs8.stat(item.writeTargetPath);
            if (st.isDirectory()) {
              errors.push(`${item.relPath}: target path is a directory`);
              continue;
            }
            exists = true;
            if (!item.overwrite) {
              errors.push(
                `${item.relPath}: file already exists (set overwrite: true to replace it)`
              );
              continue;
            }
            originalMode = st.mode & 4095;
            const origRes = await readOverwriteOriginal(
              item.writeTargetPath,
              st.size,
              item.relPath
            );
            if (!origRes.ok) {
              errors.push(origRes.error);
              continue;
            }
            originalBuffer = origRes.buffer;
          } catch (statErr) {
            if (statErr?.code === "ENOENT") {
              exists = true;
              if (!item.overwrite) {
                errors.push(
                  `${item.relPath}: dangling symlink already exists (set overwrite: true to replace it)`
                );
                continue;
              }
              originalSymlinkTarget = await fs8.readlink(item.writeTargetPath);
            } else {
              errors.push(
                `${item.relPath}: ${statErr instanceof Error ? statErr.message : String(statErr)}`
              );
              continue;
            }
          }
        } else {
          const st = await fs8.stat(item.writeTargetPath);
          if (st.isDirectory()) {
            errors.push(`${item.relPath}: target path is a directory`);
            continue;
          }
          exists = true;
          if (!item.overwrite) {
            errors.push(
              `${item.relPath}: file already exists (set overwrite: true to replace it)`
            );
            continue;
          }
          originalMode = st.mode & 4095;
          const origRes = await readOverwriteOriginal(
            item.writeTargetPath,
            st.size,
            item.relPath
          );
          if (!origRes.ok) {
            errors.push(origRes.error);
            continue;
          }
          originalBuffer = origRes.buffer;
        }
      } catch (err) {
        if (err?.code === "ENOENT") {
          exists = false;
          originalBuffer = null;
          originalMode = null;
        } else {
          errors.push(
            `${item.relPath}: ${err instanceof Error ? err.message : String(err)}`
          );
          continue;
        }
      }
      const originalHadBom = originalBuffer ? hasUtf8Bom(originalBuffer) : false;
      const oldLines = originalBuffer ? countLines((originalHadBom ? originalBuffer.subarray(3) : originalBuffer).toString("utf8")) : 0;
      const newContent2 = originalHadBom && !item.create.startsWith("\uFEFF") ? `\uFEFF${item.create}` : item.create;
      const createBody = item.create.startsWith("\uFEFF") ? item.create.slice(1) : item.create;
      const newLines = countLines(createBody);
      const diffText2 = includeDiff ? buildCompactDiffForCreate(
        item.relPath,
        originalBuffer,
        createBody.replace(/\r\n/g, "\n"),
        exists
      ) : void 0;
      plans.push({
        absPath: item.absPath,
        writeTargetPath: item.writeTargetPath,
        relPath: item.relPath,
        existed: exists,
        originalBuffer,
        originalMode,
        originalSymlinkTarget,
        newContent: newContent2,
        hunkCount: 1,
        lineDelta: newLines - oldLines,
        created: !exists,
        isNoOp: false,
        diffText: diffText2
      });
      continue;
    }
    let fileData;
    try {
      fileData = await readTextFile(item.writeTargetPath);
    } catch (err) {
      if (err instanceof NonUtf8FileError) {
        errors.push(
          err.detectedEncoding === "gb18030" ? `${item.relPath}: File is not valid UTF-8 (detected gb18030 / legacy encoding); refusing to modify to prevent silent encoding corruption (convert to UTF-8 first or rewrite the whole file with create + overwrite: true)` : `${item.relPath}: file is not valid UTF-8 (hunk edits would corrupt non-UTF-8 bytes; convert to UTF-8 first or rewrite the whole file with create + overwrite: true)`
        );
      } else {
        const hint = isEnoentError(err) ? await formatDidYouMeanSuffix(item.absPath, baseCwd) : "";
        errors.push(
          `${item.relPath}: ${err instanceof Error ? err.message : String(err)}${hint}`
        );
      }
      continue;
    }
    if (!isUtf8(fileData.rawBuffer)) {
      errors.push(
        `${item.relPath}: file is not valid UTF-8 (hunk edits would corrupt non-UTF-8 bytes; convert to UTF-8 first or rewrite the whole file with create + overwrite: true)`
      );
      continue;
    }
    const normalizedOriginal = fileData.rawContent.replace(/\r\n/g, "\n");
    const planned = planHunksForContent(normalizedOriginal, item.hunks, item.relPath);
    if (planned.errors.length > 0) {
      errors.push(...planned.errors);
      continue;
    }
    const normalizedUnchanged = planned.newNormalized === normalizedOriginal;
    let newContent = "";
    let isNoOp = normalizedUnchanged;
    if (!normalizedUnchanged) {
      const finalContent = fileData.mixedEol ? applySpansPreservingMixedEol(
        fileData.rawContent,
        normalizedOriginal.length,
        planned.spans,
        fileData.eol
      ) : fileData.eol === "\r\n" ? planned.newNormalized.replace(/\n/g, "\r\n") : planned.newNormalized;
      newContent = fileData.hasBom && !finalContent.startsWith("\uFEFF") ? `\uFEFF${finalContent}` : finalContent;
      isNoOp = Buffer.byteLength(newContent, "utf8") === fileData.rawBuffer.length && Buffer.from(newContent, "utf8").equals(fileData.rawBuffer);
    }
    const lineDelta = normalizedUnchanged ? 0 : countLines(planned.newNormalized) - countLines(normalizedOriginal);
    const diffText = includeDiff && !isNoOp ? buildCompactDiffForHunkPlans(
      item.relPath,
      normalizedOriginal,
      planned.spans
    ) : void 0;
    plans.push({
      absPath: item.absPath,
      writeTargetPath: item.writeTargetPath,
      relPath: item.relPath,
      existed: true,
      originalBuffer: fileData.rawBuffer,
      originalMode: fileData.mode,
      newContent,
      hunkCount: planned.appliedMatches,
      lineDelta,
      created: false,
      isNoOp,
      ...planned.shiftedHunks.length > 0 ? { shiftedHunks: planned.shiftedHunks } : {},
      diffText
    });
  }
  const bestEffort = Boolean(input.bestEffort);
  if (errors.length > 0 && (!bestEffort || plans.length === 0)) {
    const heading = bestEffort ? "Edit aborted (0 files modified):" : "Atomic edit aborted (0 files modified):";
    const prefix = `${heading}
Retry the full corrected batch.`;
    const hasSchemaTypeError = errors.some(
      (e) => e.includes("'target' must be") || e.includes("'replacement' must be") || e.includes("must be an object with 'target' and 'replacement'")
    );
    if (hasSchemaTypeError) {
      const exampleSuffix = `
Example: ${TOOL_VALIDATION_EXAMPLES.apply_edits}`;
      const exampleSuffixBytes = Buffer.byteLength(exampleSuffix, "utf8");
      const formatted = formatErrorBulletsWithinBytes(
        prefix,
        errors,
        DEFAULT_INLINE_MAX_BYTES - exampleSuffixBytes
      );
      return {
        text: withValidationExample(formatted, TOOL_VALIDATION_EXAMPLES.apply_edits),
        isError: true
      };
    }
    return {
      text: formatErrorBulletsWithinBytes(prefix, errors, DEFAULT_INLINE_MAX_BYTES),
      isError: true
    };
  }
  if (!input.dryRun) {
    try {
      await commitPlannedWrites(plans);
    } catch (err) {
      return {
        text: truncateWithByteNotice(err instanceof Error ? err.message : String(err), DEFAULT_INLINE_MAX_BYTES),
        isError: true
      };
    }
  }
  const summaryLines = plans.map((p) => {
    if (p.isNoOp) {
      return `- ${p.relPath}: unchanged (no-op: replacement identical to target)`;
    }
    const deltaStr = p.lineDelta >= 0 ? `+${p.lineDelta}` : `${p.lineDelta}`;
    const shiftedNote = p.shiftedHunks && p.shiftedHunks.length > 0 ? `; auto-shifted ${p.shiftedHunks.join(", ")}` : "";
    const action = p.created ? "created" : `updated (${p.hunkCount} match${p.hunkCount === 1 ? "" : "es"}${shiftedNote})`;
    return `- ${p.relPath}: ${action}, lines ${deltaStr}`;
  });
  const noOpCount = plans.filter((p) => p.isNoOp).length;
  const writtenCount = plans.length - noOpCount;
  if (bestEffort && errors.length > 0) {
    const totalFiles = mergedByPath.size;
    const failedFileCount = Math.max(1, totalFiles - plans.length);
    const unchangedSuffix = noOpCount > 0 ? `, ${noOpCount} unchanged` : "";
    const partialHeader = input.dryRun ? `Partial dry-run (${plans.length}/${totalFiles} file(s) valid; ${failedFileCount} file(s) failed):` : `Partial edit applied (${writtenCount}/${totalFiles} file(s) written${unchangedSuffix}; ${failedFileCount} file(s) failed \u2014 do NOT re-send applied files):`;
    return {
      text: formatBestEffortPartialResult({
        partialHeader,
        errors,
        summaryLines,
        appliedPaths: plans.map((p) => p.relPath),
        noOpCount,
        dryRun: Boolean(input.dryRun),
        verifySkipped: Boolean(!input.dryRun && validatedVerify),
        maxBytes: DEFAULT_INLINE_MAX_BYTES
      }),
      isError: true
    };
  }
  const header = input.dryRun ? `Dry run validated ${plans.length} file(s) (0 files modified):` : noOpCount > 0 ? `Applied edits to ${writtenCount} file(s) (${noOpCount} unchanged):` : `Applied edits to ${plans.length} file(s):`;
  const appliedFull = `${header}
${summaryLines.join("\n")}`;
  if (!input.dryRun && validatedVerify) {
    const verifySpec = validatedVerify;
    const verifyCwd = verifySpec.cwd ? resolvePath(verifySpec.cwd, baseCwd) : baseCwd;
    const timeoutCandidate = verifySpec.timeoutSec ?? input.verifyTimeoutSec;
    const rawTimeoutSec = typeof timeoutCandidate === "number" || typeof timeoutCandidate === "string" && timeoutCandidate.trim() !== "" ? Number(timeoutCandidate) : 60;
    const timeoutMs = (Number.isFinite(rawTimeoutSec) ? Math.max(1, Math.min(MCP_CALL_BUDGET_SEC, Math.trunc(rawTimeoutSec))) : 60) * 1e3;
    const rawMaxVerifyChars = Number(input.maxVerifyChars ?? 4e3);
    const maxVerifyChars = Number.isFinite(rawMaxVerifyChars) ? Math.max(300, Math.min(7500, Math.trunc(rawMaxVerifyChars))) : 4e3;
    const verifyEnv = buildNonInteractiveCheckEnv();
    const res = await runShellCommandAsync(verifySpec.command, {
      cwd: verifyCwd,
      timeoutMs,
      env: verifyEnv
    });
    const status = res.timedOut ? "TIMEOUT" : res.error ? "ERROR" : res.exitCode === 0 ? "PASS" : `FAIL (${formatExitFailureLabel(res.exitCode, res.signal)})`;
    const verifyPrefix = `

Verify [${status} in ${res.durationMs}ms] \`${verifySpec.command}\`:
`;
    const rawPreparedVerify = prepareCompactCommandOutput({
      stdout: res.stdout,
      stderr: res.stderr,
      exitCode: res.exitCode,
      signal: res.signal,
      timedOut: res.timedOut,
      error: res.error
    });
    const watchHint = res.timedOut ? detectWatchModeHint(verifySpec.command) : null;
    const sqHint = !res.error && !res.timedOut && res.exitCode !== 0 ? detectWindowsCmdSingleQuoteHint(verifySpec.command, res.exitCode, process.platform, {
      cwd: verifyCwd,
      env: verifyEnv
    }) : null;
    const hints = [watchHint, sqHint].filter(Boolean);
    const preparedVerify = hints.length > 0 ? { ...rawPreparedVerify, bodyText: `${rawPreparedVerify.bodyText}
${hints.join("\n")}` } : rawPreparedVerify;
    const verifyScopedHeader = status === "PASS" ? header : `${header} [VERIFY ${status} \u2014 fix before proceeding]`;
    const verifyAppliedFull = `${verifyScopedHeader}
${summaryLines.join("\n")}`;
    const minApplied = `${verifyScopedHeader} (${formatAppliedSummaryCompact(summaryLines.length, noOpCount, false)}; list omitted to preserve verify diagnostics)`;
    const reservedForApplied = status === "PASS" ? Math.min(
      Buffer.byteLength(appliedFull, "utf8"),
      DEFAULT_INLINE_MAX_BYTES - 512
    ) : Math.min(
      Buffer.byteLength(verifyAppliedFull, "utf8"),
      Buffer.byteLength(minApplied, "utf8")
    );
    const maxVerifyBodyBytes = Math.max(
      256,
      DEFAULT_INLINE_MAX_BYTES - reservedForApplied - Buffer.byteLength(verifyPrefix, "utf8")
    );
    const renderVerifyResponse = (bodyCharLimit, bodyByteLimit, totalByteLimit) => {
      let targetChars = Math.min(bodyCharLimit, bodyByteLimit);
      let rendered = renderPreparedCompactCommandOutput(
        preparedVerify,
        targetChars
      );
      let formatted = rendered.text;
      let verifyTruncated = rendered.truncated;
      for (let iter = 0; iter < 4; iter++) {
        const actualBytes = Buffer.byteLength(formatted, "utf8");
        if (actualBytes <= bodyByteLimit || targetChars <= 64) break;
        targetChars = Math.max(
          64,
          Math.floor(targetChars * (bodyByteLimit / actualBytes) * 0.94)
        );
        rendered = renderPreparedCompactCommandOutput(
          preparedVerify,
          targetChars
        );
        formatted = rendered.text;
        if (rendered.truncated) verifyTruncated = true;
      }
      if (Buffer.byteLength(formatted, "utf8") > bodyByteLimit) {
        formatted = truncateHeadTailWithByteNotice(formatted, bodyByteLimit);
        verifyTruncated = true;
      }
      const verifySection = `${verifyPrefix}${formatted}`;
      const remainingAppliedBytes = totalByteLimit - Buffer.byteLength(verifySection, "utf8");
      const appliedSection2 = compactSummaryLinesToBytes(
        verifyScopedHeader,
        summaryLines,
        noOpCount,
        Math.max(64, remainingAppliedBytes)
      );
      const combined = `${appliedSection2}${verifySection}`;
      if (Buffer.byteLength(combined, "utf8") <= totalByteLimit) {
        return { text: combined, appliedSection: appliedSection2, verifyBody: formatted, verifyTruncated };
      }
      return {
        text: truncateWithByteNotice(combined, totalByteLimit),
        appliedSection: appliedSection2,
        verifyBody: formatted,
        verifyTruncated: true
      };
    };
    const initialVerify = renderVerifyResponse(
      maxVerifyChars,
      maxVerifyBodyBytes,
      DEFAULT_INLINE_MAX_BYTES
    );
    let finalText = initialVerify.text;
    let appliedSection = initialVerify.appliedSection;
    let verifyBody = initialVerify.verifyBody;
    let spillFooter = "";
    if (initialVerify.verifyTruncated) {
      const rawOut = normalizeTerminalOutput(res.stdout);
      const rawErr = normalizeTerminalOutput(res.stderr);
      const rawCombined = [rawOut, rawErr].filter(Boolean).join("\n");
      const rawVerifyBody = res.error ? `spawn error: ${res.error}` : res.timedOut ? rawCombined ? `TIMED OUT
${rawCombined}` : "TIMED OUT (no output)" : rawCombined || "(no output)";
      const rawVerifySpill = `Verify [${status} in ${res.durationMs}ms] \`${verifySpec.command}\`:
${rawVerifyBody}
`;
      const reservation = reserveSpill({
        tool: "apply_edits",
        rawContent: rawVerifySpill,
        totalMaxChars: Math.min(maxVerifyChars, DEFAULT_INLINE_MAX_BYTES),
        totalMaxBytes: DEFAULT_INLINE_MAX_BYTES,
        availableBodyChars: maxVerifyChars,
        availableBodyBytes: maxVerifyBodyBytes,
        minBodyChars: 240,
        minBodyBytes: 240
      });
      if (reservation) {
        const footer = reservation.commit();
        if (footer) {
          const reduced = renderVerifyResponse(
            maxVerifyChars - reservation.footerChars,
            maxVerifyBodyBytes - reservation.footerBytes,
            DEFAULT_INLINE_MAX_BYTES - reservation.footerBytes
          );
          const withFooter = `${reduced.text}${footer}`;
          if (Buffer.byteLength(withFooter, "utf8") <= DEFAULT_INLINE_MAX_BYTES) {
            finalText = reduced.text;
            spillFooter = footer;
            appliedSection = reduced.appliedSection;
            verifyBody = reduced.verifyBody;
          }
        }
      }
    }
    if (status.startsWith("FAIL")) {
      const spillBytes = Buffer.byteLength(spillFooter, "utf8");
      const leftoverBytes = DEFAULT_INLINE_MAX_BYTES - Buffer.byteLength(finalText, "utf8") - spillBytes - 2;
      if (leftoverBytes >= 140) {
        const hydrated = hydrateErrorContext(verifyBody, {
          cwd: verifyCwd,
          maxExtraChars: Math.min(1200, leftoverBytes),
          maxExtraBytes: leftoverBytes
        });
        if (hydrated) {
          const candidate = `${finalText}

${hydrated}`;
          if (Buffer.byteLength(candidate, "utf8") + spillBytes <= DEFAULT_INLINE_MAX_BYTES) {
            finalText = candidate;
          }
        }
      }
    }
    if (includeDiff && status === "PASS" && appliedSection === appliedFull) {
      const diffBlocks = plans.map((p) => p.diffText).filter((d) => Boolean(d));
      if (diffBlocks.length > 0) {
        const remaining = DEFAULT_INLINE_MAX_BYTES - Buffer.byteLength(finalText, "utf8") - Buffer.byteLength(spillFooter, "utf8") - 2;
        const packedDiff = packCompactDiffsWithinBudget(diffBlocks, remaining);
        if (packedDiff) {
          finalText = `${finalText}

${packedDiff}`;
        }
      }
    }
    return {
      text: spillFooter ? `${finalText}${spillFooter}` : finalText,
      isError: false
    };
  }
  if (includeDiff) {
    const diffBlocks = plans.map((p) => p.diffText).filter((d) => Boolean(d));
    const appliedBytes = Buffer.byteLength(appliedFull, "utf8");
    if (diffBlocks.length > 0 && appliedBytes <= DEFAULT_INLINE_MAX_BYTES) {
      const remaining = DEFAULT_INLINE_MAX_BYTES - appliedBytes - 2;
      const packedDiff = packCompactDiffsWithinBudget(diffBlocks, remaining);
      if (packedDiff) {
        return {
          text: `${appliedFull}

${packedDiff}`,
          isError: false
        };
      }
    }
  }
  return {
    text: truncateWithByteNotice(appliedFull, DEFAULT_INLINE_MAX_BYTES),
    isError: false
  };
}

// src/tools/batch-search.ts
import { isUtf8 as isUtf82 } from "node:buffer";
import { promises as fs10 } from "node:fs";
import path12 from "node:path";

// src/utils/smart-search.ts
import { promises as fs9 } from "node:fs";
import path9 from "node:path";
var SYMBOL_BUCKETS = ["definitions", "exports/imports", "usages", "tests/comments"];
var MAX_ENCLOSING_FILES = 20;
var MAX_ENCLOSING_CONCURRENCY = 6;
var MAX_ENC_LINES = 40;
var MAX_FILE_BYTES = 2 * 1024 * 1024;
var SYMBOL_SCAN_CAP = 200;
var SYMBOL_CAP_NO_DEFS_NOTE = "[note: 200-match cap reached with 0 definitions found \u2014 narrow path/glob to locate definitions]";
var TEST_PATH_RE = /(?:^|\/)(?:test|tests|__tests__|spec|specs)\/|\.(?:test|spec)\.[^.]+$|(?:^|\/)test_[^/]+\.py$|_test\.go$/i;
var C_EXTS = /* @__PURE__ */ new Set([".java", ".kt", ".kts", ".cs", ".c", ".cc", ".cpp", ".cxx", ".h", ".hh", ".hpp", ".hxx", ".m", ".mm", ".swift"]);
var JS_TS_EXTS = /* @__PURE__ */ new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
var STMT_KW_RE = /^(?:return|throw|await|yield|new|delete|typeof|case|else|raise|assert|del|go|defer|package|import|from|export|if|for|while|switch|catch|with)\b/;
var CTRL_KW_RE = /^(?:if|for|while|switch|catch|with)$/;
var bLen = (s) => Buffer.byteLength(s, "utf8");
var escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
var buildSymbolRegexPattern = (sym) => `${/^[A-Za-z0-9_]/.test(sym) ? "\\b" : ""}${escapeRegExp(sym)}${/[A-Za-z0-9_]$/.test(sym) ? "\\b" : ""}`;
var isTestFilePath = (rel) => TEST_PATH_RE.test(rel);
var C_PREPROCESSOR_LINE_RE = /^#\s*(?:include|include_next|define|undef|if|ifdef|ifndef|elif|else|endif|pragma|error|warning|line)\b/;
var PREPROCESSOR_EXTS = /* @__PURE__ */ new Set([
  ".c",
  ".cc",
  ".cpp",
  ".cxx",
  ".c++",
  ".h",
  ".hh",
  ".hpp",
  ".hxx",
  ".h++",
  ".m",
  ".mm",
  ".inl",
  ".ipp",
  ".tpp",
  ".cs",
  ".cu",
  ".cuh",
  ".swift",
  ".glsl",
  ".hlsl",
  ".metal",
  ".vert",
  ".frag"
]);
var isCommentLine = (t, relPath) => {
  if (t.startsWith("//") || t.startsWith("/*") || t.startsWith("*")) return true;
  if (!t.startsWith("#")) return false;
  if (!C_PREPROCESSOR_LINE_RE.test(t)) return true;
  if (!relPath) return false;
  return !PREPROCESSOR_EXTS.has(path9.posix.extname(relPath.replace(/\\/g, "/")).toLowerCase());
};
async function runWithConcurrency(items, concurrency, worker) {
  if (items.length === 0) return;
  let nextIdx = 0;
  const workerCount = Math.min(Math.max(1, Math.trunc(concurrency)), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < items.length) {
        const idx = nextIdx++;
        await worker(items[idx]);
      }
    })
  );
}
function createSymbolClassifier(symbol, caseSensitive = true) {
  const fl = caseSensitive ? "" : "i";
  const s = buildSymbolRegexPattern(symbol);
  const mod = "(?:public|private|protected|internal|static|final|abstract|sealed|partial|readonly|virtual|override|async|synchronized|inline|constexpr|explicit|extern|friend|get|set)";
  const impExpRe = new RegExp(`^(?:import\\b|export\\s+(?:type\\s+)?\\{|export\\s+\\*|export\\s+default\\s+${s}(?![A-Za-z0-9_$])|from\\s+\\S+\\s+import\\b|(?:pub(?:\\([^)]*\\))?\\s+)?use\\s+|(?:module\\.)?exports(?:\\.[A-Za-z0-9_$]+)?\\s*=)|\\brequire\\s*\\(`, fl);
  const defRes = [
    `^#\\s*define\\s+${s}(?=\\s|$|\\()`,
    `^(?:export\\s+(?:default\\s+)?)?(?:declare\\s+)?(?:abstract\\s+)?(?:async\\s+)?(?:function\\s*\\*?|class|interface|type|(?:const\\s+)?enum|namespace)\\s+${s}(?=\\s|[<(={:;]|$)`,
    `^(?:export\\s+)?(?:declare\\s+)?(?:const|let|var)\\s+${s}\\s*(?::[^=]+)?=(?!=)`,
    `^(?:${mod}\\s+)+\\*?${s}\\s*(?:<[^>]*>)?\\s*\\(`,
    `^(?:(?:async\\s+)?def\\s+${s}\\s*\\(|class\\s+${s}\\s*(?:\\(|:))`,
    `^(?:func\\s+(?:\\([^)]*\\)\\s*)?${s}\\s*(?:\\[[^\\]]*\\])?\\s*\\(|type\\s+${s}(?=\\s|\\[|$))`,
    `^(?:pub(?:\\([^)]*\\))?\\s+)?(?:default\\s+)?(?:const\\s+)?(?:async\\s+)?(?:unsafe\\s+)?(?:extern(?:\\s+"[^"]*")?\\s+)?(?:fn|struct|enum|trait|type|mod|macro_rules!)\\s+${s}(?=\\s|[<({:;!]|$)`,
    `^(?:(?:${mod}|template\\s*<[^>]*>)\\s+)*(?:class|interface|struct|enum|record)\\s+${s}(?=\\s|[<:{;]|$)`,
    `^${mod}\\s+[A-Za-z0-9_:<>,\\s*&[\\]?~]+\\s+(?:[A-Za-z_][A-Za-z0-9_:]*::)?${s}\\s*(?:<[^>]*>)?\\s*\\(`
  ].map((p) => new RegExp(p, fl));
  const bareMethodRe = new RegExp(`^\\*?${s}\\s*(?:<[^>]*>)?\\s*\\([^)]*\\)\\s*(?::[^{;]+)?\\s*\\{`, fl);
  const cMethodRe = new RegExp(`^[A-Za-z_~][A-Za-z0-9_:<>,\\s*&[\\]?]*\\s+(?:[A-Za-z_][A-Za-z0-9_:]*::)?${s}\\s*(?:<[^>]*>)?\\s*\\(`, fl);
  const isCtrl = CTRL_KW_RE.test(symbol);
  return (rel, line) => {
    const t = line.trim();
    if (!t || isCommentLine(t, rel) || isTestFilePath(rel)) return "tests/comments";
    if (impExpRe.test(t)) return "exports/imports";
    if (defRes.some((re) => re.test(t)) || !isCtrl && bareMethodRe.test(t)) return "definitions";
    if (C_EXTS.has(path9.posix.extname(rel).toLowerCase()) && !STMT_KW_RE.test(t) && cMethodRe.test(t)) return "definitions";
    return "usages";
  };
}
function shrinkLine(prefix, text, maxC, maxB) {
  const ac = maxC - prefix.length;
  const ab = maxB - bLen(prefix);
  if (ac < 12 || ab < 12) return null;
  let w = Math.min(text.length, Math.max(8, Math.min(ac, ab) - 3));
  for (let i = 0; i < 6; i++) {
    const c = `${prefix}${sliceSafeChars(text, w)}${w < text.length ? "..." : ""}`;
    const cb = bLen(c);
    if (c.length <= maxC && cb <= maxB) return c;
    w = Math.floor(w * Math.min(ac / c.length, ab / cb)) - 2;
    if (w < 8) break;
  }
  return null;
}
function capBucketedItems(items, maxHits, unit) {
  const kept = [];
  let keptHits = 0;
  let omNonTest = 0;
  let omTest = 0;
  for (const it of items) {
    if (keptHits < maxHits) {
      kept.push(it);
      keptHits += it.hitCount;
    } else if (it.bucket === "tests/comments") omTest += it.hitCount;
    else omNonTest += unit === "hits" ? it.hitCount : 1;
  }
  return { kept, omNonTest, omTest };
}
function createBudgetedRenderer(header, items, bucketed, unit, baseOmNonTest, baseOmTest, scanTruncated, budgetExceeded, leadNote, extraFooterNote) {
  if (items.length === 0) {
    return { text: `${header}
${budgetExceeded ? "(no matches before scan budget reached \u2014 narrow 'path' or 'glob')" : "(no matches)"}` };
  }
  const makeFooter = (omNonTest, omTest, shown) => {
    if (!bucketed) {
      if (omNonTest > 0 || scanTruncated || budgetExceeded || extraFooterNote) {
        const extras = [];
        if (extraFooterNote) extras.push(extraFooterNote);
        if (budgetExceeded) extras.push("scan budget reached");
        const suffix = extras.length ? `; ${extras.join("; ")}` : "";
        return `
... [truncated: showed ${shown} of ${items.length}${scanTruncated ? "+" : ""} enclosing blocks${suffix}]`;
      }
      return "";
    }
    const p = [];
    if (omNonTest > 0) p.push(`+${omNonTest}${scanTruncated ? "+" : ""} more ${unit}`);
    if (omTest > 0) p.push(`+${omTest}${scanTruncated && omNonTest === 0 ? "+" : ""} hits in tests/comments`);
    if (!omNonTest && !omTest && scanTruncated) p.push(`truncated at ${shown} matches`);
    if (extraFooterNote) p.push(extraFooterNote);
    if (budgetExceeded) p.push("scan budget reached \u2014 narrow 'path' or 'glob'");
    return p.length ? `
... (${p.join("; ")})` : "";
  };
  const render = (cb, bb) => {
    const bounded = Number.isFinite(cb) || Number.isFinite(bb);
    const fullHdr = leadNote ? `${header}
${leadNote}` : header;
    const hdr = leadNote && bounded && (cb <= fullHdr.length + 24 || bb <= bLen(fullHdr) + 24) ? header : fullHdr;
    const hdrB = bLen(hdr);
    if (bounded && (cb <= hdr.length + 24 || bb <= hdrB + 24)) return null;
    const totalItemHits = items.reduce((a, b) => a + b.hitCount, 0);
    const maxFtr = makeFooter(
      baseOmNonTest + (unit === "hits" ? totalItemHits : items.length),
      baseOmTest + totalItemHits,
      items.length
    );
    const resC = bounded ? maxFtr.length : 0;
    const resB = bounded ? bLen(maxFtr) : 0;
    const parts = [hdr];
    let usedC = hdr.length, usedB = hdrB, shown = 0, omNonTest = baseOmNonTest, omTest = baseOmTest, stopped = false;
    let lastBucket, lastFile;
    for (const it of items) {
      if (stopped) {
        if (bucketed && it.bucket === "tests/comments") omTest += it.hitCount;
        else omNonTest += unit === "hits" ? it.hitCount : 1;
        continue;
      }
      const needB = Boolean(bucketed && it.bucket && it.bucket !== lastBucket);
      const pfx = `${needB ? `
[${it.bucket}]` : ""}${needB || it.file !== lastFile ? `
${it.file}` : ""}`;
      const pfxB = bLen(pfx);
      let chunk = `
${it.body}`;
      let chunkB = bLen(chunk);
      const fits = (c, b) => !bounded || usedC + pfx.length + c + resC <= cb && usedB + pfxB + b + resB <= bb;
      if (!fits(chunk.length, chunkB)) {
        if (shown > 0) {
          stopped = true;
          if (bucketed && it.bucket === "tests/comments") omTest += it.hitCount;
          else omNonTest += unit === "hits" ? it.hitCount : 1;
          continue;
        }
        const comp = it.compactBody ? `
${it.compactBody}` : null;
        if (comp && fits(comp.length, bLen(comp))) {
          chunk = comp;
          chunkB = bLen(comp);
        } else {
          const s = shrinkLine(it.shrinkPrefix ?? "", it.shrinkText ?? it.body, cb - usedC - pfx.length - resC - 1, bb - usedB - pfxB - resB - 1);
          if (!s) return null;
          chunk = `
${s}`;
          chunkB = bLen(chunk);
        }
        stopped = true;
      }
      parts.push(pfx, chunk);
      usedC += pfx.length + chunk.length;
      usedB += pfxB + chunkB;
      shown += 1;
      lastBucket = it.bucket;
      lastFile = it.file;
    }
    if (!shown) return null;
    const out = parts.join("");
    const ftr = makeFooter(omNonTest, omTest, shown);
    if (!ftr) return out;
    const full = `${out}${ftr}`;
    if (full.length <= cb && bLen(full) <= bb) return full;
    if (omTest > 0) {
      const sh = `${out}
... (+${omTest} hits in tests/comments)`;
      if (sh.length <= cb && bLen(sh) <= bb) return sh;
    }
    return out;
  };
  return { text: render(Infinity, Infinity) ?? `${header}
(no matches)`, customFit: render };
}
function buildSymbolSection(params) {
  const { header, files, symbol, caseSensitive, maxResults, scanTruncated, budgetExceeded = false, formatSnippet: formatSnippet2 } = params;
  const classify = createSymbolClassifier(symbol, caseSensitive);
  const buckets = { definitions: [], "exports/imports": [], usages: [], "tests/comments": [] };
  let rawMatchCount = 0;
  for (const fm of files) {
    for (const line of fm.lines) {
      if (!line.isMatch) continue;
      rawMatchCount += 1;
      const bucket = classify(fm.file, line.text);
      const prefix = `  ${line.lineNumber}: `;
      buckets[bucket].push({ bucket, file: fm.file, body: `${prefix}${formatSnippet2(line)}`, shrinkPrefix: prefix, shrinkText: line.text, hitCount: 1 });
    }
  }
  const ordered = SYMBOL_BUCKETS.flatMap((b) => buckets[b]);
  const { kept, omNonTest, omTest } = capBucketedItems(ordered, maxResults, "hits");
  const leadNote = buckets.definitions.length === 0 && rawMatchCount > 0 && (rawMatchCount >= SYMBOL_SCAN_CAP || scanTruncated) ? SYMBOL_CAP_NO_DEFS_NOTE : void 0;
  return createBudgetedRenderer(header, kept, true, "hits", omNonTest, omTest, scanTruncated, budgetExceeded, leadNote);
}
function findInnermostSymbol(symbols, ln) {
  let best = null;
  let bestSpan = Infinity;
  for (const s of symbols) {
    if (s.startLine > ln || ln > s.endLine) continue;
    const span = s.endLine - s.startLine;
    if (!best || span < bestSpan || span === bestSpan && (s.depth > best.depth || s.depth === best.depth && s.startLine > best.startLine)) {
      best = s;
      bestSpan = span;
    }
  }
  return best;
}
var fmtCodeLine = (lines, ln, hit) => {
  const raw = lines[ln - 1] ?? "";
  return `${hit ? ">" : " "} ${ln}: ${raw.length > 240 ? `${sliceSafeChars(raw, 240)}...` : raw}`;
};
function renderEnclosingBlock(sym, hits, lines, fallback) {
  const sorted = [...new Set(hits)].sort((a, b) => a - b);
  const hitSet = new Set(sorted);
  if (!sym) {
    const out2 = sorted.map((ln) => {
      if (lines.length) return fmtCodeLine(lines, ln, true);
      const raw = fallback ?? "";
      return `> ${ln}: ${raw.length > 240 ? `${sliceSafeChars(raw, 240)}...` : raw}`;
    });
    return { body: out2.join("\n"), compactBody: out2[0] ?? "", lastHitLine: out2[0] ?? "" };
  }
  const start = Math.max(1, sym.startLine);
  const end = Math.min(Math.max(start, sym.endLine), lines.length || sym.endLine);
  const hdr = `  [${sym.kind} ${sym.name} ${end > start ? `L${start}-L${end}` : `L${start}`}]`;
  const h0 = sorted[0];
  const h0Line = fmtCodeLine(lines, h0, true);
  const compact = [hdr, fmtCodeLine(lines, start, hitSet.has(start)), ...h0 !== start ? [...h0 > start + 1 ? ["  ..."] : [], h0Line] : []].join("\n");
  if (end - start + 1 <= MAX_ENC_LINES) {
    const out2 = [hdr];
    for (let ln = start; ln <= end; ln++) out2.push(fmtCodeLine(lines, ln, hitSet.has(ln)));
    return { body: out2.join("\n"), compactBody: compact, lastHitLine: h0Line };
  }
  let ivs = [[start, Math.min(end, start + 2)]];
  const omitted = [];
  for (const hit of sorted) {
    const merged = [];
    for (const [lo, hi] of [...ivs, [Math.max(start, hit - 3), Math.min(end, hit + 3)]].sort((a, b) => a[0] - b[0])) {
      const prev = merged.at(-1);
      if (prev && lo <= prev[1] + 1) prev[1] = Math.max(prev[1], hi);
      else merged.push([lo, hi]);
    }
    if (merged.reduce((a, [lo, hi]) => a + hi - lo + 1, 0) <= MAX_ENC_LINES) ivs = merged;
    else omitted.push(hit);
  }
  const out = [hdr];
  let prevEnd = 0;
  for (const [lo, hi] of ivs) {
    if (prevEnd > 0 && lo > prevEnd + 1) out.push("  ...");
    for (let ln = lo; ln <= hi; ln++) out.push(fmtCodeLine(lines, ln, hitSet.has(ln)));
    prevEnd = hi;
  }
  if (omitted.length) out.push(`  ... (+${omitted.length} more hits in symbol at ${omitted.slice(0, 4).map((l) => `L${l}`).join(",")}${omitted.length > 4 ? ",..." : ""})`);
  else if (prevEnd < end) out.push("  ...");
  return { body: out.join("\n"), compactBody: compact, lastHitLine: h0Line };
}
async function buildEnclosingSection(params) {
  const {
    header,
    baseCwd,
    files,
    extractSymbols: extractSymbols2,
    symbolMode,
    scanTruncated,
    budgetExceeded = false,
    maxEnclosingFiles = MAX_ENCLOSING_FILES,
    enclosingConcurrency = MAX_ENCLOSING_CONCURRENCY,
    useOutlineCache = false
  } = params;
  const classify = symbolMode ? createSymbolClassifier(symbolMode.symbol, symbolMode.caseSensitive) : null;
  const rank = (b) => SYMBOL_BUCKETS.indexOf(b ?? "usages");
  const uniqueFiles = [];
  const seenFiles = /* @__PURE__ */ new Set();
  for (const fm of files) {
    if (seenFiles.has(fm.file)) continue;
    let hasMatch = false;
    let bestRank = SYMBOL_BUCKETS.length;
    for (const line of fm.lines) {
      if (!line.isMatch) continue;
      hasMatch = true;
      if (classify) {
        const r = rank(classify(fm.file, line.text));
        if (r < bestRank) bestRank = r;
      }
    }
    if (!hasMatch) continue;
    seenFiles.add(fm.file);
    uniqueFiles.push({ file: fm.file, bestRank, order: uniqueFiles.length });
  }
  const effectiveFileCap = Math.max(1, Math.trunc(maxEnclosingFiles));
  const filesToInspect = (classify ? [...uniqueFiles].sort((a, b) => a.bestRank - b.bestRank || a.order - b.order) : uniqueFiles).slice(0, effectiveFileCap);
  const cappedEnclosingFiles = uniqueFiles.length > filesToInspect.length;
  const fileData = /* @__PURE__ */ new Map();
  await runWithConcurrency(filesToInspect, enclosingConcurrency, async ({ file }) => {
    try {
      const abs = path9.resolve(baseCwd, file);
      const st = await fs9.stat(abs);
      if (!st.isFile() || st.size > MAX_FILE_BYTES) return;
      const buf = await fs9.readFile(abs);
      const { content, encoding } = decodeTextBuffer(buf, { filePath: abs, allowLegacyEncoding: true });
      const lines = content.replace(/\r\n/g, "\n").split("\n");
      const cacheable = useOutlineCache && await isStableOutlineRead(abs, st, buf.length);
      const cached = cacheable ? getCachedOutline(abs, st) : null;
      const symbols = cached ? cached.symbols : extractSymbols2(abs, content);
      if (cacheable && !cached && !content.includes("\uFFFD")) {
        setCachedOutline(abs, st, {
          lineCount: lines.length,
          encoding,
          symbols
        });
      }
      fileData.set(file, {
        lines,
        symbols
      });
    } catch {
    }
  });
  const dedup = /* @__PURE__ */ new Map();
  let rawMatchCount = 0;
  let defMatchCount = 0;
  for (const fm of files) {
    const data = fileData.get(fm.file);
    for (const line of fm.lines) {
      if (!line.isMatch) continue;
      rawMatchCount += 1;
      const sym = data ? findInnermostSymbol(data.symbols, line.lineNumber) : null;
      const key = sym ? `${fm.file}\0${sym.startLine}\0${sym.endLine}` : `${fm.file}\0raw\0${line.lineNumber}`;
      const b = classify ? classify(fm.file, line.text) : void 0;
      if (b === "definitions") defMatchCount += 1;
      const ex = dedup.get(key);
      if (ex) {
        ex.hits.push(line.lineNumber);
        if (b && ex.bucket && rank(b) < rank(ex.bucket)) ex.bucket = b;
      } else dedup.set(key, { file: fm.file, sym, hits: [line.lineNumber], fallback: line.text, bucket: b });
    }
  }
  let items = [...dedup.values()].map((e) => {
    const r = renderEnclosingBlock(e.sym, e.hits, fileData.get(e.file)?.lines ?? [], e.fallback);
    return { bucket: e.bucket, file: e.file, body: r.body, compactBody: r.compactBody, shrinkText: r.lastHitLine, hitCount: new Set(e.hits).size };
  });
  let omNonTest = 0, omTest = 0;
  if (symbolMode) {
    items.sort((a, b) => rank(a.bucket) - rank(b.bucket));
    ({ kept: items, omNonTest, omTest } = capBucketedItems(items, symbolMode.maxResults, "blocks"));
  }
  const leadNote = symbolMode && defMatchCount === 0 && rawMatchCount > 0 && (rawMatchCount >= SYMBOL_SCAN_CAP || scanTruncated) ? SYMBOL_CAP_NO_DEFS_NOTE : void 0;
  const enclosingCapNote = cappedEnclosingFiles ? `enclosing expanded for ${filesToInspect.length} of ${uniqueFiles.length} matched files` : void 0;
  return createBudgetedRenderer(
    header,
    items,
    Boolean(symbolMode),
    "blocks",
    omNonTest,
    omTest,
    scanTruncated,
    budgetExceeded,
    leadNote,
    enclosingCapNote
  );
}
var EXT_CANDS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".py", ".json"];
var IDX_CANDS = ["index.ts", "index.tsx", "index.js", "index.jsx", "index.mjs", "index.cjs", "__init__.py"];
var ESM_MAP = { ".js": [".ts", ".tsx", ".mts", ".cts"], ".jsx": [".tsx", ".ts"], ".mjs": [".mts", ".ts"], ".cjs": [".cts", ".ts"] };
var IMPORT_LINE_RE = /(?:^\s*(?:import|export|from|(?:pub(?:\([^)]*\))?\s+)?(?:use|mod)|#include)\b|\bfrom\s+['"]|\brequire\s*\(|\bimport\s*\()/;
var REGEX_PREV_KEYWORDS = /* @__PURE__ */ new Set([
  "return",
  "case",
  "throw",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "new",
  "yield",
  "await",
  "else",
  "do",
  "export",
  "default"
]);
var isRegFile = (p) => fs9.stat(p).then((s) => s.isFile(), () => false);
var isInsideDir2 = (root, cand) => {
  const rel = path9.relative(root, cand);
  return rel !== ".." && !rel.startsWith(`..${path9.sep}`) && !path9.isAbsolute(rel);
};
function stripCommentsPreservingStrings(content, allowRegexLiterals = true) {
  let out = "";
  const len = content.length;
  let inTemplateText = false;
  const templateExprBraces = [];
  let canStartRegex = true;
  for (let i = 0; i < len; ) {
    const ch = content[i];
    if (inTemplateText) {
      if (ch === "\\" && i + 1 < len) {
        out += ch + content[i + 1];
        i += 2;
        continue;
      }
      if (ch === "`") {
        out += ch;
        inTemplateText = false;
        canStartRegex = false;
        i += 1;
        continue;
      }
      if (ch === "$" && content[i + 1] === "{") {
        out += "${";
        inTemplateText = false;
        templateExprBraces.push(0);
        canStartRegex = true;
        i += 2;
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "`") {
      out += ch;
      inTemplateText = true;
      i += 1;
      continue;
    }
    if (templateExprBraces.length > 0) {
      if (ch === "{") {
        templateExprBraces[templateExprBraces.length - 1] += 1;
        out += ch;
        canStartRegex = true;
        i += 1;
        continue;
      }
      if (ch === "}") {
        const top = templateExprBraces[templateExprBraces.length - 1];
        out += ch;
        i += 1;
        if (top === 0) {
          templateExprBraces.pop();
          inTemplateText = true;
        } else {
          templateExprBraces[templateExprBraces.length - 1] = top - 1;
          canStartRegex = false;
        }
        continue;
      }
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < len) {
        const c = content[i];
        if (c === "\\" && i + 1 < len) {
          out += c + content[i + 1];
          i += 2;
          continue;
        }
        out += c;
        i += 1;
        if (c === quote || c === "\n") break;
      }
      canStartRegex = false;
      continue;
    }
    if (ch === "/" && content[i + 1] === "/") {
      i += 2;
      while (i < len && content[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && content[i + 1] === "*") {
      i += 2;
      let hadNewline = false;
      while (i < len) {
        if (content[i] === "*" && content[i + 1] === "/") {
          i += 2;
          break;
        }
        if (content[i] === "\n") {
          out += "\n";
          hadNewline = true;
        }
        i += 1;
      }
      if (!hadNewline) out += " ";
      continue;
    }
    if (allowRegexLiterals && ch === "/" && canStartRegex) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < len) {
        const c = content[j];
        if (c === "\n" || c === "\r") break;
        if (c === "\\" && j + 1 < len) {
          const next = content[j + 1];
          if (next === "\n" || next === "\r") break;
          j += 2;
          continue;
        }
        if (c === "[") {
          inClass = true;
          j += 1;
          continue;
        }
        if (c === "]" && inClass) {
          inClass = false;
          j += 1;
          continue;
        }
        if (c === "/" && !inClass) {
          j += 1;
          closed = true;
          break;
        }
        j += 1;
      }
      if (closed) {
        out += content.slice(i, j);
        i = j;
        canStartRegex = false;
        continue;
      }
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_$]/.test(content[j])) j += 1;
      const word = content.slice(i, j);
      out += word;
      canStartRegex = REGEX_PREV_KEYWORDS.has(word);
      i = j;
      continue;
    }
    if (ch >= "0" && ch <= "9") {
      let j = i + 1;
      while (j < len && /[0-9A-Za-z_.]/.test(content[j])) j += 1;
      out += content.slice(i, j);
      canStartRegex = false;
      i = j;
      continue;
    }
    out += ch;
    if (!/\s/.test(ch)) {
      if (ch === ">") {
        canStartRegex = i > 0 && content[i - 1] === "=";
      } else {
        canStartRegex = !")]<".includes(ch);
      }
    }
    i += 1;
  }
  return out;
}
async function resolveLocalImport(spec, fromDir, cwd) {
  const cleaned = spec.trim().replace(/[?#].*$/, "");
  if (!cleaned) return null;
  const base = path9.resolve(fromDir, cleaned);
  if (!isInsideDir2(cwd, base)) return null;
  const cands = [base];
  const ext = path9.extname(base).toLowerCase();
  if (ESM_MAP[ext]) for (const alt of ESM_MAP[ext]) cands.push(`${base.slice(0, -ext.length)}${alt}`);
  if (!EXT_CANDS.includes(ext)) for (const s of EXT_CANDS) cands.push(`${base}${s}`);
  for (const idx of IDX_CANDS) cands.push(path9.join(base, idx));
  for (const c of cands) if (isInsideDir2(cwd, c) && await isRegFile(c)) return c;
  return null;
}
function extractRelativeSpecifiers(content, ext) {
  const specs = /* @__PURE__ */ new Set();
  if (ext === ".py" || ext === ".pyi") {
    for (const m of content.matchAll(/^[ \t]*from\s+(\.+)([A-Za-z0-9_.]*)\s+import\s+([^\n#]+)/gm)) {
      const pfx = m[1].length === 1 ? "." : Array(m[1].length - 1).fill("..").join("/");
      if (m[2]) specs.add(`${pfx}/${m[2].replace(/\./g, "/")}`);
      else for (const p of (m[3] || "").replace(/[()]/g, "").split(",")) {
        const id = p.trim().split(/\s+as\s+/)[0]?.trim();
        if (id && /^[A-Za-z_][A-Za-z0-9_]*$/.test(id)) specs.add(`${pfx}/${id}`);
      }
    }
    return [...specs];
  }
  const clean = stripCommentsPreservingStrings(content, JS_TS_EXTS.has(ext));
  for (const re of [
    /\bfrom\s+['"](\.[^'"]+)['"]/g,
    /^[ \t]*import\s+['"](\.[^'"]+)['"]/gm,
    /\b(?:import|require)\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g,
    /^[ \t]*@import\s+['"](\.[^'"]+)['"]/gm
  ]) {
    for (const m of clean.matchAll(re)) if (m[1]) specs.add(m[1]);
  }
  if (C_EXTS.has(ext)) {
    for (const m of clean.matchAll(/^[ \t]*#include\s+"([^"]+)"/gm)) if (m[1]) specs.add(m[1].startsWith(".") ? m[1] : `./${m[1]}`);
  }
  return [...specs];
}
async function findLocalImports(targetAbs, cwd) {
  try {
    if ((await fs9.stat(targetAbs)).size > MAX_FILE_BYTES) return [];
    const buf = await fs9.readFile(targetAbs);
    if (isLikelyBinary(buf)) return [];
    const specs = extractRelativeSpecifiers(buf.toString("utf8"), path9.extname(targetAbs).toLowerCase());
    const resolved = await Promise.all(specs.map((s) => resolveLocalImport(s, path9.dirname(targetAbs), cwd)));
    return [...new Set(resolved.filter((p) => Boolean(p && p !== targetAbs)).map((p) => toPosixPath(path9.relative(cwd, p))))].sort();
  } catch {
    return [];
  }
}
async function findReverseImporters(targetAbs, relTarget, cwd, searchRoot, searchText) {
  const stem = path9.posix.basename(relTarget, path9.posix.extname(relTarget));
  const parent = path9.posix.basename(path9.posix.dirname(relTarget));
  const needle = (stem === "index" || stem === "__init__") && parent && parent !== "." ? parent : stem;
  if (!needle) return [];
  const files = await searchText(needle, searchRoot, 200).catch(() => []);
  const segRe = new RegExp(`(?:^|[./:'"\\\\\\s(])${escapeRegExp(needle)}(?:$|[./:'"\\\\\\s;,)])`);
  const importers = /* @__PURE__ */ new Set();
  await runWithConcurrency(files, 16, async (fm) => {
    if (fm.file === relTarget) return;
    const fromDir = path9.dirname(path9.resolve(cwd, fm.file));
    for (const line of fm.lines) {
      if (!line.isMatch) continue;
      const t = line.text.trim();
      if (!t || isCommentLine(t, fm.file) || !IMPORT_LINE_RE.test(t)) continue;
      const relSpecs = [...t.matchAll(/['"](\.[^'"]+)['"]/g)].map((m) => m[1]);
      if (relSpecs.length) {
        for (const sp of relSpecs) if (await resolveLocalImport(sp, fromDir, cwd) === targetAbs) {
          importers.add(fm.file);
          return;
        }
        continue;
      }
      if (/^from\s+\.+[A-Za-z0-9_.]*\s+import\s+/.test(t)) {
        for (const sp of extractRelativeSpecifiers(t, ".py")) if (await resolveLocalImport(sp, fromDir, cwd) === targetAbs) {
          importers.add(fm.file);
          return;
        }
        continue;
      }
      const quoted = [...t.matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]);
      if (quoted.length) {
        if (quoted.some((q) => segRe.test(q))) {
          importers.add(fm.file);
          return;
        }
        continue;
      }
      if (segRe.test(t)) {
        importers.add(fm.file);
        return;
      }
    }
  });
  return [...importers].sort();
}
async function findMatchingTests(relTarget, cwd) {
  const dirRaw = path9.posix.dirname(relTarget);
  const dir = dirRaw === "." ? "" : dirRaw;
  const stem = path9.posix.basename(relTarget, path9.posix.extname(relTarget));
  if (!stem) return [];
  const esc = escapeRegExp(stem);
  const stdRe = new RegExp(`^(?:${esc}\\.(?:test|spec)\\.[^.]+|test_${esc}\\.py|${esc}_test\\.go)$`, "i");
  const dunderRe = new RegExp(`^${esc}(?:\\.(?:test|spec))?\\.[^.]+$`, "i");
  const stripped = dir.replace(/^(?:src|lib|app|pkg)\//, "");
  const dirs = /* @__PURE__ */ new Map();
  const add = (d, re) => {
    const c = d.replace(/^\/+|\/+$/g, "");
    if (!dirs.has(c)) dirs.set(c, re);
  };
  add(dir, stdRe);
  add(dir ? `${dir}/__tests__` : "__tests__", dunderRe);
  for (const root of ["test", "tests", "__tests__", "spec", "specs"]) {
    const re = root === "__tests__" ? dunderRe : stdRe;
    add(root, re);
    if (stripped && stripped !== dir) add(`${root}/${stripped}`, re);
    if (dir) add(`${root}/${dir}`, re);
  }
  const found = /* @__PURE__ */ new Set();
  const scan = async (relDir, re) => {
    try {
      const ents = await fs9.readdir(relDir ? path9.resolve(cwd, relDir) : cwd, { withFileTypes: true });
      const subs = [];
      for (const e of ents) {
        if (e.isFile() && re.test(e.name)) {
          const rf = relDir ? `${relDir}/${e.name}` : e.name;
          if (rf !== relTarget) found.add(rf);
        } else if (e.isDirectory() && (relDir === "test" || relDir === "tests") && !e.name.startsWith(".")) subs.push(`${relDir}/${e.name}`);
      }
      return subs;
    } catch {
      return [];
    }
  };
  const extra = (await Promise.all([...dirs.entries()].map(([d, re]) => scan(d, re)))).flat().filter((d) => !dirs.has(d)).slice(0, 12);
  if (extra.length) await Promise.all(extra.map((d) => scan(d, stdRe)));
  return [...found].sort();
}
var COCHANGE_LOCKFILES = /* @__PURE__ */ new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "cargo.lock",
  "uv.lock",
  "poetry.lock",
  "composer.lock",
  "gemfile.lock",
  "podfile.lock"
]);
function isIgnoredCoChangePath(relFile, targetIgnoredDirs, targetIsLockfile) {
  const segs = relFile.split("/");
  const base = (segs[segs.length - 1] ?? "").toLowerCase();
  if (!targetIsLockfile && COCHANGE_LOCKFILES.has(base)) return true;
  for (let i = 0; i < segs.length - 1; i++) {
    const seg = segs[i];
    const lower = seg.toLowerCase();
    if ((DEFAULT_IGNORE_DIRS.has(seg) || DEFAULT_IGNORE_DIRS.has(lower)) && !targetIgnoredDirs.has(lower)) {
      return true;
    }
  }
  return false;
}
async function findGitCoChanges(relTarget, cwd, remainingMs) {
  const res = await execBinaryAsync(
    "git",
    ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.quotePath=false", "-c", "diff.external=", "-c", "gpg.program=false", "--no-pager", "log", "--no-ext-diff", "--no-textconv", "--relative", "--full-diff", "-n", "50", "--name-only", "--format=%x1e", "--", relTarget],
    { cwd, timeoutMs: Math.min(1500, Math.max(250, remainingMs)), maxOutputBytes: 512 * 1024, env: withNonInteractiveGitEnv() }
  );
  if (res.error || res.timedOut || res.exitCode !== 0 || !res.stdout) return [];
  const chunks = res.stdout.split("").slice(1);
  if (!chunks.length) return [];
  const targetSegs = relTarget.split("/");
  const targetIsLockfile = COCHANGE_LOCKFILES.has((targetSegs[targetSegs.length - 1] ?? "").toLowerCase());
  const targetIgnoredDirs = new Set(
    targetSegs.slice(0, -1).map((s) => s.toLowerCase()).filter((s) => DEFAULT_IGNORE_DIRS.has(s))
  );
  const counts = /* @__PURE__ */ new Map();
  for (const chunk of chunks) {
    const seen = /* @__PURE__ */ new Set();
    for (const raw of chunk.split("\n")) {
      const f = raw.replace(/\r$/, "");
      if (!f || f === relTarget || seen.has(f)) continue;
      if (isIgnoredCoChangePath(f, targetIgnoredDirs, targetIsLockfile)) continue;
      seen.add(f);
      counts.set(f, (counts.get(f) ?? 0) + 1);
    }
  }
  const out = [];
  for (const [f, cnt] of [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
    if (out.length >= 5) break;
    const abs = path9.resolve(cwd, f);
    if (isInsideDir2(cwd, abs) && await isRegFile(abs)) out.push(`${f} (${cnt}/${chunks.length})`);
  }
  return out;
}
async function runRelatedQuery(params) {
  const { header, pattern, baseCwd, searchRoot, remainingMs, searchText } = params;
  const trimmed = pattern.trim();
  if (!trimmed) throw new Error("Related query 'pattern' must be a non-empty file path");
  let targetAbs = resolvePath(trimmed, baseCwd), cwd = baseCwd;
  if (!isInsideDir2(cwd, targetAbs)) {
    const [rc, rt] = await Promise.all([fs9.realpath(baseCwd), fs9.realpath(targetAbs)]).catch(() => ["", ""]);
    if (!rc || !rt) throw new Error(`Target file does not exist or is outside cwd: ${trimmed}`);
    if (!isInsideDir2(rc, rt)) throw new Error(`Target file must be inside cwd: ${trimmed}`);
    cwd = rc;
    targetAbs = rt;
  }
  let stat;
  try {
    stat = await fs9.stat(targetAbs);
  } catch (err) {
    if (isEnoentError(err)) {
      const hint = await formatDidYouMeanSuffix(targetAbs, cwd);
      throw new Error(`Target file does not exist: ${trimmed}${hint}`);
    }
    throw new Error(
      `Cannot access target file '${trimmed}': ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!stat.isFile()) throw new Error(`Target path is a directory, expected a file: ${trimmed}`);
  const relTarget = toPosixPath(path9.relative(cwd, targetAbs));
  const [imports, importedBy, tests, coChanges] = await Promise.all([
    findLocalImports(targetAbs, cwd),
    findReverseImporters(targetAbs, relTarget, cwd, searchRoot, searchText),
    findMatchingTests(relTarget, cwd),
    findGitCoChanges(relTarget, cwd, remainingMs)
  ]);
  const secs = [
    { label: "Imports:", items: imports },
    { label: "Imported by:", items: importedBy },
    { label: "Tests:", items: tests },
    { label: "Git co-change:", items: coChanges }
  ];
  const render = (cb, bb) => {
    const bounded = Number.isFinite(cb) || Number.isFinite(bb);
    const fmt = (cnts2) => {
      const out = [header];
      for (let i = 0; i < secs.length; i++) {
        const s = secs[i];
        if (!s.items.length) {
          out.push(`${s.label} (none)`);
          continue;
        }
        out.push(s.label);
        for (let j = 0; j < cnts2[i]; j++) out.push(`  ${s.items[j]}`);
        if (s.items.length > cnts2[i]) out.push(`  ... (+${s.items.length - cnts2[i]} more)`);
      }
      return out.join("\n");
    };
    const full = fmt(secs.map((s) => s.items.length));
    if (!bounded || full.length <= cb && bLen(full) <= bb) return full;
    const cnts = secs.map(() => 0);
    let best = fmt(cnts);
    if (best.length > cb || bLen(best) > bb) return null;
    for (let moved = true; moved; ) {
      moved = false;
      for (let i = 0; i < secs.length; i++) {
        if (cnts[i] >= secs[i].items.length) continue;
        cnts[i] += 1;
        const cand = fmt(cnts);
        if (cand.length <= cb && bLen(cand) <= bb) {
          best = cand;
          moved = true;
        } else cnts[i] -= 1;
      }
    }
    return best;
  };
  return { text: render(Infinity, Infinity), customFit: render };
}

// src/tools/outliners/index.ts
import path11 from "node:path";

// src/tools/outliners/c-like.ts
function isSpaceCode(code) {
  return code === 32 || code === 9 || code === 13 || code === 10 || code === 12 || code === 11;
}
function isIdentPartCode(code) {
  return code >= 65 && code <= 90 || code >= 97 && code <= 122 || code >= 48 && code <= 57 || code === 95;
}
function isIdentLeadCode(code) {
  return code >= 65 && code <= 90 || code >= 97 && code <= 122 || code === 95;
}
var CPP_OP_CHARS = "+-*/%^&|~!=<>[]";
function isCppOpCharCode(code) {
  return CPP_OP_CHARS.includes(String.fromCharCode(code));
}
function createCLikeScanState() {
  return {
    inBlockComment: false,
    rawStringDelim: null,
    inVerbatimString: false,
    inPreprocessorCont: false
  };
}
function scanCLikeLine(line, state) {
  let code = "";
  const codeCols = [];
  let openBrace = 0;
  let closeBrace = 0;
  let openParen = 0;
  let closeParen = 0;
  if (state.inPreprocessorCont) {
    const trimmedEnd = line.trimEnd();
    state.inPreprocessorCont = trimmedEnd.endsWith("\\");
    return { code, codeCols, openBrace, closeBrace, openParen, closeParen, isPreprocessor: true };
  }
  if (!state.inBlockComment && state.rawStringDelim === null && !state.inVerbatimString) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith("#")) {
      state.inPreprocessorCont = line.trimEnd().endsWith("\\");
      return { code, codeCols, openBrace, closeBrace, openParen, closeParen, isPreprocessor: true };
    }
  }
  let i = 0;
  let inSingle = false;
  let inDouble = false;
  while (i < line.length) {
    const ch = line[i];
    const next = line[i + 1];
    if (state.inBlockComment) {
      if (ch === "*" && next === "/") {
        state.inBlockComment = false;
        code += " ";
        codeCols.push(i);
        i += 2;
      } else {
        i++;
      }
      continue;
    }
    if (state.rawStringDelim !== null) {
      const closeSeq = `)${state.rawStringDelim}"`;
      if (ch === ")" && line.startsWith(closeSeq, i)) {
        state.rawStringDelim = null;
        code += '""';
        codeCols.push(i, i);
        i += closeSeq.length;
      } else {
        i++;
      }
      continue;
    }
    if (state.inVerbatimString) {
      if (ch === '"' && next === '"') {
        i += 2;
        continue;
      }
      if (ch === '"') {
        state.inVerbatimString = false;
      }
      i++;
      continue;
    }
    if (inSingle) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "'") inSingle = false;
      i++;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') inDouble = false;
      i++;
      continue;
    }
    if (ch === "/" && next === "/") break;
    if (ch === "/" && next === "*") {
      state.inBlockComment = true;
      code += " ";
      codeCols.push(i);
      i += 2;
      continue;
    }
    if (ch === "R" && next === '"' && (i === 0 || !/\w/.test(line[i - 1]))) {
      const parenPos = line.indexOf("(", i + 2);
      if (parenPos >= 0 && parenPos - (i + 2) <= 16 && /^[A-Za-z0-9_]{0,16}$/.test(line.slice(i + 2, parenPos))) {
        state.rawStringDelim = line.slice(i + 2, parenPos);
        code += '""';
        codeCols.push(i, i);
        i = parenPos + 1;
        continue;
      }
    }
    if (ch === "@" && next === '"' || ch === "$" && next === "@" && line[i + 2] === '"' || ch === "@" && next === "$" && line[i + 2] === '"') {
      state.inVerbatimString = true;
      code += '""';
      codeCols.push(i, i);
      i += ch === "@" && next === '"' ? 2 : 3;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      code += "''";
      codeCols.push(i, i);
      i++;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      code += '""';
      codeCols.push(i, i);
      i++;
      continue;
    }
    code += ch;
    codeCols.push(i);
    if (ch === "{") openBrace++;
    else if (ch === "}") closeBrace++;
    else if (ch === "(") openParen++;
    else if (ch === ")") closeParen++;
    i++;
  }
  return { code, codeCols, openBrace, closeBrace, openParen, closeParen, isPreprocessor: false };
}
function findCLikeBlockEnd(lines, startIdx, startFromLineIdx = startIdx, startFromCol = 0) {
  const state = createCLikeScanState();
  let braceDepth = 0;
  let parenDepth = 0;
  let seenOpen = false;
  const maxScan = Math.min(lines.length, startIdx + 2e3);
  for (let i = startFromLineIdx; i < maxScan; i++) {
    const rawLine = i === startFromLineIdx ? lines[i].slice(startFromCol) : lines[i];
    const scan = scanCLikeLine(rawLine, state);
    if (scan.isPreprocessor) continue;
    if (scan.openBrace > 0) seenOpen = true;
    braceDepth += scan.openBrace - scan.closeBrace;
    parenDepth = Math.max(0, parenDepth + scan.openParen - scan.closeParen);
    if (seenOpen && braceDepth <= 0) {
      return { endLine: i + 1, hasBrace: true, closeLineCode: scan.code };
    }
    if (!seenOpen && braceDepth < 0) {
      return { endLine: Math.max(startIdx + 1, i), hasBrace: false, closeLineCode: "" };
    }
    if (!seenOpen && parenDepth === 0 && scan.code.trimEnd().endsWith(";")) {
      return { endLine: i + 1, hasBrace: false, closeLineCode: scan.code };
    }
    if (!seenOpen && i > startIdx + 40) {
      return { endLine: startIdx + 1, hasBrace: false, closeLineCode: "" };
    }
  }
  return {
    endLine: seenOpen ? Math.min(lines.length, maxScan) : startIdx + 1,
    hasBrace: seenOpen,
    closeLineCode: ""
  };
}
function findCLikeCallableBodyEnd(lines, startIdx, openParenColOnScanCode, firstLineScan, allowCxxInitList) {
  const state = createCLikeScanState();
  let parenDepth = 0;
  let closedParams = false;
  let inInitList = false;
  let initBraceDepth = 0;
  let sawFatArrow = false;
  const maxHeaderLine = Math.min(lines.length, startIdx + 16);
  for (let i = startIdx; i < maxHeaderLine; i++) {
    const scan = i === startIdx ? firstLineScan : scanCLikeLine(lines[i], state);
    if (i > startIdx && scan.isPreprocessor) continue;
    const code = scan.code;
    const codeCols = scan.codeCols;
    const startCol = i === startIdx ? openParenColOnScanCode : 0;
    for (let c = startCol; c < code.length; c++) {
      const ch = code[c];
      const next = code[c + 1];
      if (!closedParams) {
        if (ch === "(") parenDepth++;
        else if (ch === ")") {
          parenDepth--;
          if (parenDepth <= 0) {
            closedParams = true;
            parenDepth = 0;
          }
        }
        continue;
      }
      if (sawFatArrow) {
        if (ch === "{") {
          return findCLikeBlockEnd(lines, startIdx, i, codeCols[c]).endLine;
        }
        if (ch === "(") parenDepth++;
        else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
        else if (ch === ";" && parenDepth === 0) return i + 1;
        else if (ch === "}" && parenDepth === 0) return null;
        continue;
      }
      if (ch === "=" && next === ">") {
        sawFatArrow = true;
        c++;
        continue;
      }
      if (allowCxxInitList && ch === ":" && next !== ":" && !inInitList) {
        inInitList = true;
        continue;
      }
      if (inInitList) {
        if (ch === "(") {
          parenDepth++;
          continue;
        }
        if (ch === ")") {
          parenDepth = Math.max(0, parenDepth - 1);
          continue;
        }
        if (ch === "{") {
          let prevIdx = c - 1;
          while (prevIdx >= startCol && isSpaceCode(code.charCodeAt(prevIdx))) prevIdx--;
          const prevCh = prevIdx >= startCol ? code[prevIdx] : "";
          if (initBraceDepth > 0 || /[\w>]/.test(prevCh)) {
            initBraceDepth++;
            continue;
          }
          return findCLikeBlockEnd(lines, startIdx, i, codeCols[c]).endLine;
        }
        if (ch === "}" && initBraceDepth > 0) {
          initBraceDepth--;
          continue;
        }
        if ((ch === ";" || ch === "}") && parenDepth === 0 && initBraceDepth === 0) {
          return null;
        }
        continue;
      }
      if (ch === ";" || ch === "}") {
        return null;
      }
      if (ch === "{") {
        return findCLikeBlockEnd(lines, startIdx, i, codeCols[c]).endLine;
      }
    }
  }
  return null;
}
var CLIKE_EXCLUDED_NAMES = new Set(
  "if for while switch catch else do try lock using fixed checked unchecked unsafe foreach when return sizeof alignof decltype typeof nameof static_assert assert new delete throw typedef case requires noexcept".split(
    " "
  )
);
var CLIKE_MODIFIERS = new Set(
  "public private protected internal file static final abstract sealed override virtual inline __inline __forceinline constexpr consteval constinit explicit extern async synchronized native unsafe readonly new partial friend open suspend mutating".split(
    " "
  )
);
function stripLeadingCLikeAttributes(code) {
  let pos = 0;
  const len = code.length;
  while (pos < len) {
    while (pos < len && isSpaceCode(code.charCodeAt(pos))) pos++;
    if (pos >= len) break;
    const ch = code[pos];
    if (ch === "[") {
      let depth = 0;
      let closed = false;
      let k = pos;
      for (; k < len; k++) {
        const c = code[k];
        if (c === "[") depth++;
        else if (c === "]") {
          depth--;
          if (depth === 0) {
            pos = k + 1;
            closed = true;
            break;
          }
        }
      }
      if (!closed) {
        return { rest: "", offset: len };
      }
      continue;
    }
    if (ch === "@") {
      let k = pos + 1;
      if (k >= len || !isIdentLeadCode(code.charCodeAt(k))) break;
      while (k < len && (isIdentPartCode(code.charCodeAt(k)) || code[k] === "." || code[k] === ":")) {
        k++;
      }
      let nextPos = k;
      while (nextPos < len && isSpaceCode(code.charCodeAt(nextPos))) nextPos++;
      if (nextPos < len && code[nextPos] === "(") {
        let pDepth = 0;
        let closed = false;
        for (let m = nextPos; m < len; m++) {
          if (code[m] === "(") pDepth++;
          else if (code[m] === ")") {
            pDepth--;
            if (pDepth === 0) {
              k = m + 1;
              closed = true;
              break;
            }
          }
        }
        if (!closed) {
          return { rest: "", offset: len };
        }
      }
      pos = k;
      continue;
    }
    if (code.startsWith("__attribute__", pos) && (pos + 13 >= len || !isIdentPartCode(code.charCodeAt(pos + 13)))) {
      let nextPos = pos + 13;
      while (nextPos < len && isSpaceCode(code.charCodeAt(nextPos))) nextPos++;
      if (nextPos < len && code[nextPos] === "(") {
        let pDepth = 0;
        let closed = false;
        for (let m = nextPos; m < len; m++) {
          if (code[m] === "(") pDepth++;
          else if (code[m] === ")") {
            pDepth--;
            if (pDepth === 0) {
              pos = m + 1;
              closed = true;
              break;
            }
          }
        }
        if (!closed) {
          return { rest: "", offset: len };
        }
        continue;
      }
    }
    break;
  }
  return { rest: code.slice(pos), offset: pos };
}
function stripInlineTemplatePrefix(code) {
  const m = /^\s*template\s*</.exec(code);
  if (!m) return { rest: code, offset: 0, stripped: false };
  let angle = 0;
  let paren = 0;
  for (let i = m[0].length - 1; i < code.length; i++) {
    const ch = code[i];
    if (ch === "(") paren++;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    else if (ch === "<" && paren === 0) angle++;
    else if (ch === ">" && paren === 0) {
      angle--;
      if (angle === 0) {
        return { rest: code.slice(i + 1), offset: i + 1, stripped: true };
      }
    }
  }
  return { rest: "", offset: code.length, stripped: true };
}
function skipTrailingBalancedAngleBackward(code, endIdx, maxSpan = 512) {
  let p = endIdx - 1;
  while (p >= 0 && isSpaceCode(code.charCodeAt(p))) p--;
  if (p < 0 || code.charCodeAt(p) !== 62) return p + 1;
  const minP = Math.max(0, p - maxSpan);
  let d = 0;
  for (let k = p; k >= minP; k--) {
    const cc = code.charCodeAt(k);
    if (cc === 62) d++;
    else if (cc === 60) {
      d--;
      if (d === 0) {
        let q = k - 1;
        while (q >= 0 && isSpaceCode(code.charCodeAt(q))) q--;
        return q + 1;
      }
    }
  }
  return p + 1;
}
function matchCppOperatorBackward(code, endIdx) {
  let p = endIdx - 1;
  while (p >= 0 && isSpaceCode(code.charCodeAt(p))) p--;
  if (p < 0) return null;
  let opEnd = p + 1;
  let opStart = -1;
  if (code[p] === ")" && p > 0 && code[p - 1] === "(" || code[p] === "]" && p > 0 && code[p - 1] === "[") {
    opStart = p - 1;
  } else if (isCppOpCharCode(code.charCodeAt(p))) {
    const minOp = Math.max(0, p - 4);
    let q = p;
    while (q >= minOp && isCppOpCharCode(code.charCodeAt(q))) q--;
    opStart = q + 1;
  } else {
    return null;
  }
  let kwEnd = opStart - 1;
  while (kwEnd >= 0 && isSpaceCode(code.charCodeAt(kwEnd))) kwEnd--;
  const kwStart = kwEnd - 7;
  if (kwStart < 0) return null;
  if (code.slice(kwStart, kwEnd + 1) !== "operator") return null;
  if (kwStart > 0 && isIdentPartCode(code.charCodeAt(kwStart - 1))) return null;
  if (kwStart > 0 && !isSpaceCode(code.charCodeAt(kwStart - 1))) return null;
  return {
    name: `operator${code.slice(opStart, opEnd)}`,
    nameStart: kwStart
  };
}
function isCallableNameBeforeParen(code, parenIdx) {
  const afterAngleEnd = skipTrailingBalancedAngleBackward(code, parenIdx, 512);
  let p = afterAngleEnd - 1;
  while (p >= 0 && isSpaceCode(code.charCodeAt(p))) p--;
  if (p < 0) return false;
  if (matchCppOperatorBackward(code, p + 1) !== null) {
    return true;
  }
  if (!isIdentPartCode(code.charCodeAt(p))) return false;
  const identEnd = p + 1;
  while (p >= 0 && isIdentPartCode(code.charCodeAt(p))) p--;
  if (p >= 0 && code.charCodeAt(p) === 126) p--;
  const identStart = p + 1;
  const lead = code.charCodeAt(identStart);
  if (!isIdentLeadCode(lead) && lead !== 126) return false;
  const word = code.slice(identStart, identEnd);
  if (word === "operator") {
    if (code[parenIdx + 1] === ")") return false;
    return false;
  }
  return !CLIKE_MODIFIERS.has(word);
}
function matchCLikeCallableHeader(code, inTypeScope, currentTypeName, allowBareReturnType = false) {
  const trimmed = code.trimStart();
  if (!trimmed || trimmed.startsWith("}") || trimmed.startsWith(";") || trimmed.startsWith(":")) {
    return null;
  }
  let angle = 0;
  let paren = 0;
  let candParenCol = -1;
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (ch === "<" && paren === 0) angle++;
    else if (ch === ">" && paren === 0 && angle > 0) angle--;
    else if (ch === "(") {
      if (paren === 0 && angle === 0 && isCallableNameBeforeParen(code, i)) {
        candParenCol = i;
        break;
      }
      paren++;
    } else if (ch === ")") {
      paren = Math.max(0, paren - 1);
    }
  }
  if (candParenCol < 0) return null;
  let headEnd = skipTrailingBalancedAngleBackward(code, candParenCol, 512);
  while (headEnd > 0 && isSpaceCode(code.charCodeAt(headEnd - 1))) headEnd--;
  if (headEnd <= 0) return null;
  let rawName = "";
  let nameStart = -1;
  const opBack = matchCppOperatorBackward(code, headEnd);
  if (opBack) {
    rawName = opBack.name;
    nameStart = opBack.nameStart;
  } else {
    let p = headEnd - 1;
    if (!isIdentPartCode(code.charCodeAt(p))) return null;
    while (p >= 0 && isIdentPartCode(code.charCodeAt(p))) p--;
    if (p >= 0 && code.charCodeAt(p) === 126) p--;
    let segStart = p + 1;
    const firstLead = code.charCodeAt(segStart);
    if (!isIdentLeadCode(firstLead) && firstLead !== 126) return null;
    if (firstLead === 126 && (segStart + 1 >= headEnd || !isIdentLeadCode(code.charCodeAt(segStart + 1)))) {
      return null;
    }
    const qualSegments = [code.slice(segStart, headEnd)];
    while (segStart >= 2 && code[segStart - 1] === ":" && code[segStart - 2] === ":") {
      let qEnd = segStart - 2;
      qEnd = skipTrailingBalancedAngleBackward(code, qEnd, 512);
      let q = qEnd - 1;
      if (q < 0 || !isIdentPartCode(code.charCodeAt(q))) break;
      while (q >= 0 && isIdentPartCode(code.charCodeAt(q))) q--;
      const qStart = q + 1;
      if (!isIdentLeadCode(code.charCodeAt(qStart))) break;
      qualSegments.push(code.slice(qStart, qEnd));
      segStart = qStart;
    }
    qualSegments.reverse();
    rawName = qualSegments.join("::");
    nameStart = segStart;
  }
  const parts = rawName.split("::");
  const shortName = parts[parts.length - 1].replace(/^~/, "");
  if (CLIKE_EXCLUDED_NAMES.has(rawName) || CLIKE_EXCLUDED_NAMES.has(shortName)) {
    return null;
  }
  let rem = code.slice(0, nameStart).trim();
  while (rem) {
    const strippedAttr = stripLeadingCLikeAttributes(rem);
    if (strippedAttr.offset > 0) {
      rem = strippedAttr.rest.trimStart();
      continue;
    }
    const modMatch = /^([A-Za-z_]\w*)\b\s*(?:"C"\s*)?/.exec(rem);
    if (modMatch && modMatch[1] && CLIKE_MODIFIERS.has(modMatch[1])) {
      rem = rem.slice(modMatch[0].length).trimStart();
      continue;
    }
    break;
  }
  const isDestructor = rawName.startsWith("~") || rawName.includes("::~");
  const isQualifiedCtor = !isDestructor && parts.length >= 2 && parts[parts.length - 1] === parts[parts.length - 2];
  const isInClassCtor = !isDestructor && inTypeScope && currentTypeName !== null && rawName === currentTypeName;
  const isBareOrPtrOnly = rem.length === 0 || allowBareReturnType && /^[*&\s]+$/.test(rem);
  if (isBareOrPtrOnly) {
    if (!isDestructor && !isQualifiedCtor && !isInClassCtor && !allowBareReturnType) {
      return null;
    }
  } else {
    if (/[=;{}]|&&|\|\|/.test(rem)) return null;
    if (!/[A-Za-z_)]/.test(rem)) return null;
    if (CLIKE_EXCLUDED_NAMES.has(rem)) return null;
  }
  return {
    name: rawName,
    openParenCol: candParenCol,
    isConstructor: rem.length === 0 && (isQualifiedCtor || isInClassCtor)
  };
}
var KW_FUNC_PREFIX_RE = /^\s*(?:(?:public|private|protected|internal|fileprivate|open|static|final|override|virtual|inline|noinline|crossinline|tailrec|operator|infix|external|actual|expect|abstract|async|suspend|mutating|nonmutating|nonisolated)\s+)*(?:fun|func)\s+/;
function matchCLikeKwFuncHeader(code) {
  const m = KW_FUNC_PREFIX_RE.exec(code);
  if (!m) return null;
  let pos = m[0].length;
  const len = code.length;
  if (pos < len && code[pos] === "<") {
    let angle = 0;
    const maxEnd = Math.min(len, pos + 512);
    let closed = false;
    for (let k = pos; k < maxEnd; k++) {
      if (code[k] === "<") angle++;
      else if (code[k] === ">") {
        angle--;
        if (angle === 0) {
          pos = k + 1;
          closed = true;
          break;
        }
      }
    }
    if (!closed) return null;
    while (pos < len && isSpaceCode(code.charCodeAt(pos))) pos++;
  }
  if (pos >= len || !isIdentLeadCode(code.charCodeAt(pos))) return null;
  const firstStart = pos;
  while (pos < len && isIdentPartCode(code.charCodeAt(pos))) pos++;
  let name = code.slice(firstStart, pos);
  let probe = pos;
  if (probe < len && code[probe] === "<") {
    let angle = 0;
    const maxEnd = Math.min(len, probe + 256);
    for (let k = probe; k < maxEnd; k++) {
      if (code[k] === "<") angle++;
      else if (code[k] === ">") {
        angle--;
        if (angle === 0) {
          probe = k + 1;
          break;
        }
      }
    }
  }
  if (probe < len && code[probe] === "?" && code[probe + 1] === ".") probe++;
  if (probe < len && code[probe] === ".") {
    const extStart = probe + 1;
    if (extStart < len && isIdentLeadCode(code.charCodeAt(extStart))) {
      let extEnd = extStart;
      while (extEnd < len && isIdentPartCode(code.charCodeAt(extEnd))) extEnd++;
      name = `${name}.${code.slice(extStart, extEnd)}`;
      pos = extEnd;
    }
  }
  return { name, afterNameCol: pos };
}
function findCLikeKwFuncEnd(lines, startIdx, afterNameColInScanCode, firstLineScan, enclosingEndLine) {
  const state = createCLikeScanState();
  let seenParen = false;
  let parenDepth = 0;
  let angleDepth = 0;
  let lastSigLine = startIdx + 1;
  let prevLineContinuesSig = false;
  const limit = Math.min(
    lines.length,
    enclosingEndLine ?? lines.length,
    startIdx + 20
  );
  for (let i = startIdx; i < limit; i++) {
    const scan = i === startIdx ? firstLineScan : scanCLikeLine(lines[i], state);
    if (i > startIdx && scan.isPreprocessor) continue;
    const code = scan.code;
    const codeCols = scan.codeCols;
    const startCol = i === startIdx ? afterNameColInScanCode : 0;
    if (i > startIdx) {
      const trimmed = code.trim();
      if (!trimmed) continue;
      if (seenParen && parenDepth === 0) {
        if (trimmed.startsWith("}")) {
          return { endLine: lastSigLine, hasBrace: false };
        }
        const isSigContinuation = prevLineContinuesSig || trimmed.startsWith("{") || trimmed.startsWith("->") || trimmed.startsWith(":") || trimmed.startsWith("=") || /^(?:where|throws|rethrows|async)\b/.test(trimmed);
        if (!isSigContinuation) {
          return { endLine: lastSigLine, hasBrace: false };
        }
      }
    }
    let lastNonWs = "";
    for (let c = startCol; c < code.length; c++) {
      const ch = code[c];
      const next = code[c + 1];
      if (!seenParen) {
        if (ch === "<") {
          angleDepth++;
          continue;
        }
        if (ch === ">" && angleDepth > 0) {
          angleDepth--;
          continue;
        }
        if (angleDepth === 0 && ch === "(") {
          seenParen = true;
          parenDepth = 1;
          lastSigLine = i + 1;
          lastNonWs = "(";
          continue;
        }
        if (angleDepth === 0 && ch === "{") {
          const blk = findCLikeBlockEnd(lines, startIdx, i, codeCols[c]);
          return { endLine: blk.endLine, hasBrace: blk.hasBrace };
        }
        if (angleDepth === 0 && ch === "}") {
          return { endLine: lastSigLine, hasBrace: false };
        }
        if (angleDepth === 0 && ch === ";") {
          return { endLine: i + 1, hasBrace: false };
        }
        continue;
      }
      if (parenDepth > 0) {
        if (ch === "(") parenDepth++;
        else if (ch === ")") parenDepth--;
        lastSigLine = i + 1;
        if (!isSpaceCode(code.charCodeAt(c))) lastNonWs = ch;
        continue;
      }
      if (ch === "{") {
        const blk = findCLikeBlockEnd(lines, startIdx, i, codeCols[c]);
        return { endLine: blk.endLine, hasBrace: blk.hasBrace };
      }
      if (ch === "}") {
        return { endLine: lastSigLine, hasBrace: false };
      }
      if (ch === ";") {
        return { endLine: i + 1, hasBrace: false };
      }
      if (ch === "=" && next !== "=" && next !== ">" && (c === startCol || !/[!=<>]/.test(code[c - 1]))) {
        return { endLine: i + 1, hasBrace: false };
      }
      if (!isSpaceCode(code.charCodeAt(c))) {
        lastSigLine = i + 1;
        lastNonWs = ch;
      }
    }
    const trimmedLine = code.slice(startCol).trimEnd();
    prevLineContinuesSig = lastNonWs === ":" || lastNonWs === "," || trimmedLine.endsWith("->") || /\bwhere$/.test(trimmedLine);
  }
  return { endLine: lastSigLine, hasBrace: false };
}
var CLIKE_RETURN_LINE_EXCLUDED_LEAD = new Set(
  "return goto break continue else case default do try catch throw delete typedef using namespace friend static_assert".split(
    " "
  )
);
function skipBalancedAngles(s, start) {
  if (s[start] !== "<") return start;
  let depth = 0;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (ch === "<") depth++;
    else if (ch === ">") {
      depth--;
      if (depth === 0) return i + 1;
    } else if (ch === ";" || ch === "{") {
      return null;
    }
  }
  return null;
}
function isCppTypeDefinitionLine(code, matchEnd, lines, lineIdx) {
  let after = code.slice(matchEnd).trim();
  if (after.startsWith("<")) {
    const closed = skipBalancedAngles(after, 0);
    if (closed === null) return false;
    after = after.slice(closed).trim();
  }
  if (after.length > 0) {
    if (after.startsWith("{") || after.startsWith(":") || after.startsWith("[[") || /^(?:final|alignas|__attribute__|requires)\b/.test(after)) {
      return true;
    }
    return false;
  }
  const peekState = createCLikeScanState();
  const limit = Math.min(lines.length, lineIdx + 5);
  for (let j = lineIdx + 1; j < limit; j++) {
    const peek = scanCLikeLine(lines[j], peekState);
    if (peek.isPreprocessor) continue;
    const t = peek.code.trim();
    if (!t) continue;
    return t.startsWith("{") || t.startsWith(":") || /^requires\b/.test(t);
  }
  return false;
}
function isStandaloneCppReturnTypeLine(code) {
  const trimmed = code.trim();
  if (!trimmed || trimmed.length > 256) return false;
  if (/[;{}()=?]/.test(trimmed) || trimmed.endsWith(":")) return false;
  let angleDepth = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "<") angleDepth++;
    else if (ch === ">") {
      if (angleDepth === 0) return false;
      angleDepth--;
    } else if (ch === "," && angleDepth === 0) {
      return false;
    }
  }
  if (angleDepth !== 0) return false;
  const cleaned = trimmed.replace(/^extern\s+"C"\s*/, "").trim();
  if (!cleaned || !/[A-Za-z_]/.test(cleaned)) return false;
  if (!/^[A-Za-z0-9_:*&<>[\],\s]+$/.test(cleaned)) return false;
  const leadWord = /^([A-Za-z_]\w*)/.exec(cleaned)?.[1];
  if (leadWord && CLIKE_RETURN_LINE_EXCLUDED_LEAD.has(leadWord)) return false;
  return true;
}
function extractCLikeSymbols(lines, dialect = "c-cpp") {
  const symbols = [];
  const state = createCLikeScanState();
  const namespaceRe = /^\s*(?:inline\s+)?namespace\s+([A-Za-z_][\w:.]*)\s*(\{|;|$)/;
  const typedefBlockRe = /^\s*typedef\s+(struct|enum|union)(?:\s+([A-Za-z_]\w*))?\s*\{/;
  const typeRe = /^\s*(?:(?:public|private|protected|internal|file|fileprivate|static|final|abstract|sealed|data|open|export|partial|readonly|unsafe|ref|actor)\s+)*(?:(record)\s+(?:class\s+|struct\s+)?([A-Za-z_]\w*)|(enum)\s+(?:class\s+|struct\s+)?([A-Za-z_]\w*)|(class|interface|struct|union|protocol)\s+([A-Za-z_]\w*))/;
  const bareForwardDeclRe = /^\s*(?:class|struct|union)\s+[A-Za-z_]\w*\s*;/;
  const activeContainers = [];
  let bodyEndLine = -1;
  let pendingTemplateStartLine = null;
  let pendingAttrStartLine = null;
  let pendingReturnStartLine = null;
  let pendingReturnLastLine = -1;
  let templateAngleDepth = 0;
  for (let i = 0; i < lines.length; i++) {
    const ln = i + 1;
    while (activeContainers.length > 0 && ln > activeContainers[activeContainers.length - 1].endLine) {
      activeContainers.pop();
    }
    const wasInSpecial = state.inBlockComment || state.rawStringDelim !== null || state.inVerbatimString || state.inPreprocessorCont;
    const scan = scanCLikeLine(lines[i], state);
    if (wasInSpecial || scan.isPreprocessor) continue;
    const rawCode = scan.code;
    const trimmed = rawCode.trim();
    if (!trimmed) continue;
    if (templateAngleDepth > 0) {
      for (let c = 0; c < rawCode.length; c++) {
        if (rawCode[c] === "<") templateAngleDepth++;
        else if (rawCode[c] === ">") {
          templateAngleDepth--;
          if (templateAngleDepth === 0) {
            const after = rawCode.slice(c + 1).trim();
            if (!after) break;
          }
        }
      }
      if (templateAngleDepth > 0 || trimmed.endsWith(">")) continue;
    }
    if (ln <= bodyEndLine) continue;
    if (activeContainers.length > 0 && ln === activeContainers[activeContainers.length - 1].endLine && trimmed.startsWith("}")) {
      continue;
    }
    let code = rawCode;
    let codeOffset = 0;
    let consumedPrefixOnly = false;
    for (let pass = 0; pass < 4; pass++) {
      const attr = stripLeadingCLikeAttributes(code);
      if (attr.offset > 0) {
        if (dialect === "c-cpp" && pendingAttrStartLine === null) {
          pendingAttrStartLine = pendingTemplateStartLine ?? ln;
        }
        code = attr.rest;
        codeOffset += attr.offset;
        if (!code.trim()) {
          consumedPrefixOnly = true;
          break;
        }
      }
      if (/^\s*template\s*</.test(code)) {
        const tpl = stripInlineTemplatePrefix(code);
        if (pendingTemplateStartLine === null) {
          pendingTemplateStartLine = ln;
        }
        if (!tpl.rest.trim()) {
          if (tpl.rest === "" && !code.includes(">")) {
            let d = 0;
            for (const ch of code) {
              if (ch === "<") d++;
              else if (ch === ">") d = Math.max(0, d - 1);
            }
            templateAngleDepth = d;
          }
          consumedPrefixOnly = true;
          break;
        }
        code = tpl.rest;
        codeOffset += tpl.offset;
        continue;
      }
      break;
    }
    if (consumedPrefixOnly || !code.trim()) continue;
    if (pendingReturnStartLine !== null && ln - pendingReturnLastLine > 2) {
      pendingReturnStartLine = null;
    }
    const symStartLine = pendingTemplateStartLine ?? pendingAttrStartLine ?? ln;
    const curDepth = Math.min(2, activeContainers.length);
    const inTypeScope = activeContainers.some((c) => c.kind === "type");
    const currentTypeName = [...activeContainers].reverse().find((c) => c.kind === "type")?.name ?? null;
    const enclosingEndLine = activeContainers.length > 0 ? activeContainers[activeContainers.length - 1].endLine : null;
    const nm = namespaceRe.exec(code);
    if (nm && nm[1]) {
      pendingTemplateStartLine = null;
      pendingAttrStartLine = null;
      pendingReturnStartLine = null;
      const normalizedNs = nm[1];
      if (nm[2] === ";") {
        symbols.push({
          kind: "namespace",
          name: normalizedNs,
          startLine: symStartLine,
          endLine: ln,
          depth: curDepth
        });
      } else {
        const blk = findCLikeBlockEnd(lines, i);
        symbols.push({
          kind: "namespace",
          name: normalizedNs,
          startLine: symStartLine,
          endLine: blk.endLine,
          depth: curDepth
        });
        if (blk.hasBrace && blk.endLine > ln) {
          activeContainers.push({
            kind: "namespace",
            name: normalizedNs,
            endLine: blk.endLine
          });
        }
      }
      continue;
    }
    const tdm = typedefBlockRe.exec(code);
    if (tdm && tdm[1]) {
      pendingTemplateStartLine = null;
      pendingAttrStartLine = null;
      pendingReturnStartLine = null;
      const blk = findCLikeBlockEnd(lines, i);
      const aliasMatch = /\}\s*([A-Za-z_]\w*)\s*;/.exec(blk.closeLineCode);
      const tdName = aliasMatch?.[1] || tdm[2];
      if (tdName) {
        symbols.push({
          kind: tdm[1],
          name: tdName,
          startLine: symStartLine,
          endLine: blk.endLine,
          depth: curDepth
        });
      }
      continue;
    }
    if (bareForwardDeclRe.test(code)) {
      pendingTemplateStartLine = null;
      pendingAttrStartLine = null;
      pendingReturnStartLine = null;
      continue;
    }
    const tm = typeRe.exec(code);
    const typeKind = tm?.[1] || tm?.[3] || tm?.[5];
    const typeName = tm?.[2] || tm?.[4] || tm?.[6];
    if (typeKind && typeName && (dialect !== "c-cpp" || isCppTypeDefinitionLine(code, tm[0].length, lines, i))) {
      pendingTemplateStartLine = null;
      pendingAttrStartLine = null;
      pendingReturnStartLine = null;
      const blk = findCLikeBlockEnd(lines, i);
      symbols.push({
        kind: typeKind,
        name: typeName,
        startLine: symStartLine,
        endLine: blk.endLine,
        depth: curDepth
      });
      if (blk.hasBrace && blk.endLine > ln && typeKind !== "enum") {
        activeContainers.push({
          kind: "type",
          name: typeName,
          endLine: blk.endLine
        });
      }
      continue;
    }
    const kwFunc = matchCLikeKwFuncHeader(code);
    if (kwFunc) {
      pendingTemplateStartLine = null;
      pendingAttrStartLine = null;
      pendingReturnStartLine = null;
      const blk = findCLikeKwFuncEnd(
        lines,
        i,
        codeOffset + kwFunc.afterNameCol,
        scan,
        enclosingEndLine
      );
      symbols.push({
        kind: inTypeScope ? "method" : "function",
        name: kwFunc.name,
        startLine: symStartLine,
        endLine: blk.endLine,
        depth: curDepth
      });
      if (blk.hasBrace && blk.endLine > ln) {
        bodyEndLine = blk.endLine;
      }
      continue;
    }
    const allowBareReturn = dialect === "c-cpp" && pendingReturnStartLine !== null;
    const cm = matchCLikeCallableHeader(code, inTypeScope, currentTypeName, allowBareReturn);
    if (cm) {
      const allowCxxInitList = dialect === "c-cpp" && cm.isConstructor;
      const endLine = findCLikeCallableBodyEnd(
        lines,
        i,
        codeOffset + cm.openParenCol,
        scan,
        allowCxxInitList
      );
      if (endLine !== null) {
        const fnStartLine = pendingReturnStartLine ?? symStartLine;
        pendingTemplateStartLine = null;
        pendingAttrStartLine = null;
        pendingReturnStartLine = null;
        const isMethod = inTypeScope || cm.name.includes("::");
        symbols.push({
          kind: isMethod ? "method" : "function",
          name: cm.name,
          startLine: fnStartLine,
          endLine,
          depth: curDepth
        });
        bodyEndLine = Math.max(bodyEndLine, endLine);
        continue;
      }
    }
    if (dialect === "c-cpp" && isStandaloneCppReturnTypeLine(code)) {
      if (pendingReturnStartLine === null) {
        pendingReturnStartLine = symStartLine;
      }
      pendingReturnLastLine = ln;
      continue;
    }
    pendingTemplateStartLine = null;
    pendingAttrStartLine = null;
    pendingReturnStartLine = null;
  }
  return symbols;
}

// src/tools/outliners/brace-scanner.ts
function createLineRegexCache(lineEnd) {
  return {
    failedClasses: [],
    cursor: 0,
    noCloseOutFrom: lineEnd
  };
}
function isWsCode(c) {
  return c === 32 || c === 9 || c === 13 || c === 10 || c === 12 || c === 11 || c === 160;
}
function isIdentCode(c) {
  return c >= 65 && c <= 90 || // A-Z
  c >= 97 && c <= 122 || // a-z
  c >= 48 && c <= 57 || // 0-9
  c === 95 || // _
  c === 36;
}
function isRegexStartContext(line, slashIdx, lineStart = 0) {
  let j = slashIdx - 1;
  while (j >= lineStart && isWsCode(line.charCodeAt(j))) j--;
  if (j < lineStart) return true;
  const prev = line[j];
  if (prev === "!") {
    let b = j - 1;
    while (b >= lineStart && isWsCode(line.charCodeAt(b))) b--;
    if (b >= lineStart) {
      const bc = line.charCodeAt(b);
      if (isIdentCode(bc) || bc === 41 || bc === 93 || bc === 39 || bc === 96 || bc === 34) {
        return false;
      }
    }
    return true;
  }
  if ((prev === "+" || prev === "-") && j > lineStart && line[j - 1] === prev) {
    let b = j - 2;
    while (b >= lineStart && isWsCode(line.charCodeAt(b))) b--;
    if (b >= lineStart) {
      const bc = line.charCodeAt(b);
      if (isIdentCode(bc) || bc === 41 || bc === 93) return false;
    }
  }
  if ("=(,:![&|?{};~+-*%^<>".includes(prev)) return true;
  let k = j;
  while (k >= lineStart && isIdentCode(line.charCodeAt(k))) k--;
  const wordLen = j - k;
  if (wordLen < 2 || wordLen > 6) return false;
  const word = line.slice(k + 1, j + 1);
  return word === "return" || word === "case" || word === "throw" || word === "in" || word === "of" || word === "typeof" || word === "void" || word === "delete" || word === "new";
}
function findClosingRegexSlashOnLine(text, openSlashIdx, lineEnd, cache) {
  if (cache && openSlashIdx + 1 >= cache.noCloseOutFrom) {
    return -1;
  }
  let enclosingFailEnd = -1;
  if (cache && cache.failedClasses.length > 0) {
    while (cache.cursor < cache.failedClasses.length && cache.failedClasses[cache.cursor + 1] <= openSlashIdx) {
      cache.cursor += 2;
    }
    if (cache.cursor < cache.failedClasses.length && openSlashIdx >= cache.failedClasses[cache.cursor] && openSlashIdx < cache.failedClasses[cache.cursor + 1]) {
      enclosingFailEnd = cache.failedClasses[cache.cursor + 1];
    }
  }
  let escaped = false;
  let inClass = false;
  let classStart = -1;
  let localClasses = null;
  for (let i = openSlashIdx + 1; i < lineEnd; i++) {
    if (enclosingFailEnd >= 0 && !inClass && i >= enclosingFailEnd) {
      return -1;
    }
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (inClass) {
      if (ch === "]") {
        inClass = false;
        if (cache && enclosingFailEnd < 0) {
          if (!localClasses) localClasses = [];
          localClasses.push(classStart, i);
        }
      }
      continue;
    }
    if (ch === "[") {
      if (enclosingFailEnd >= 0) {
        return -1;
      }
      inClass = true;
      classStart = i;
      continue;
    }
    if (ch === "/") {
      return i;
    }
  }
  if (cache && enclosingFailEnd < 0) {
    if (inClass) {
      if (!localClasses) localClasses = [];
      localClasses.push(classStart, lineEnd);
    }
    if (localClasses && localClasses.length > 0) {
      for (let k = 0; k < localClasses.length; k++) {
        cache.failedClasses.push(localClasses[k]);
      }
    } else if (openSlashIdx + 1 < cache.noCloseOutFrom) {
      cache.noCloseOutFrom = openSlashIdx + 1;
    }
  }
  return -1;
}
function isJsxSelfClosingSlash(line, slashIdx, lineStart = 0) {
  if (line[slashIdx + 1] !== ">") return false;
  let j = slashIdx - 1;
  while (j >= lineStart && /\s/.test(line[j])) j--;
  if (j >= lineStart && line[j] !== "}") return false;
  return line[slashIdx + 2] !== "/";
}
function scanBracesOnLine(line, state, lang, ignoreBracesInParensBeforeOpen = false, alreadySeenOpen = false) {
  let open = 0;
  let close = 0;
  let openParen = 0;
  let closeParen = 0;
  let openBracket = 0;
  let closeBracket = 0;
  let parenDepth = state.parenDepth ?? 0;
  let seenOpen = alreadySeenOpen;
  let inSingle = false;
  let inDouble = false;
  let escape = false;
  let lastCodeChar = "";
  let lastTopOpenIdx = -1;
  let regexCache;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    const next = line[i + 1];
    if (state.inBlockComment) {
      if (ch === "*" && next === "/") {
        state.inBlockComment = false;
        i++;
      }
      continue;
    }
    if (lang === "rust" && (state.rustRawHashes ?? -1) >= 0) {
      if (ch === '"') {
        const needed = state.rustRawHashes;
        let matchedHashes = true;
        for (let h = 0; h < needed; h++) {
          if (line[i + 1 + h] !== "#") {
            matchedHashes = false;
            break;
          }
        }
        if (matchedHashes) {
          state.rustRawHashes = -1;
          i += needed;
          lastCodeChar = '"';
        }
      }
      continue;
    }
    if (escape) {
      escape = false;
      continue;
    }
    if (state.inBacktick) {
      if (ch === "\\" && lang !== "go") {
        escape = true;
      } else if (ch === "`") {
        state.inBacktick = false;
        lastCodeChar = "`";
      } else if (lang === "js" && ch === "$" && next === "{") {
        state.inBacktick = false;
        state.templateExprStack.push(0);
        i++;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "\\") escape = true;
      else if (ch === "'") {
        inSingle = false;
        lastCodeChar = "'";
      }
      continue;
    }
    if (inDouble) {
      if (ch === "\\") escape = true;
      else if (ch === '"') {
        inDouble = false;
        lastCodeChar = '"';
      }
      continue;
    }
    if (lang === "shell" && ch === "#" && (i === 0 || /[\s;&|()]/.test(line[i - 1]))) {
      break;
    }
    if ((lang === "js" || lang === "c" || lang === "go" || lang === "rust") && ch === "/" && next === "/") break;
    if (lang === "css" && ch === "/" && next === "/" && (i === 0 || /[\s;{}]/.test(line[i - 1]))) break;
    if ((lang === "js" || lang === "c" || lang === "go" || lang === "rust" || lang === "css") && ch === "/" && next === "*") {
      state.inBlockComment = true;
      i++;
      continue;
    }
    if (lang === "js" && ch === "/" && next !== "/" && next !== "*" && line[i - 1] !== "<" && !isJsxSelfClosingSlash(line, i) && isRegexStartContext(line, i)) {
      if (!regexCache) regexCache = createLineRegexCache(line.length);
      const closeSlash = findClosingRegexSlashOnLine(line, i, line.length, regexCache);
      if (closeSlash >= 0) {
        i = closeSlash;
        lastCodeChar = "/";
        continue;
      }
    }
    if (lang === "rust" && (ch === "r" || (ch === "b" || ch === "c") && next === "r") && (i === 0 || !/[\w']/.test(line[i - 1]))) {
      const rIdx = ch === "r" ? i : i + 1;
      let hashEnd = rIdx + 1;
      while (hashEnd < line.length && line[hashEnd] === "#") hashEnd++;
      if (line[hashEnd] === '"') {
        state.rustRawHashes = hashEnd - (rIdx + 1);
        i = hashEnd;
        continue;
      }
    }
    if (ch === "'" && lang !== "json") {
      if (lang === "rust") {
        if (next === "\\" || line[i + 2] === "'") {
          inSingle = true;
        }
        continue;
      }
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "`" && (lang === "js" || lang === "c" || lang === "go")) {
      state.inBacktick = true;
      continue;
    }
    if (ch === "{") {
      if (state.templateExprStack.length > 0) {
        state.templateExprStack[state.templateExprStack.length - 1] += 1;
      } else if (!(ignoreBracesInParensBeforeOpen && !seenOpen && parenDepth > 0)) {
        if (open === close && parenDepth === 0) lastTopOpenIdx = i;
        open++;
        seenOpen = true;
      }
      lastCodeChar = "{";
    } else if (ch === "}") {
      if (state.templateExprStack.length > 0) {
        const top = state.templateExprStack[state.templateExprStack.length - 1];
        if (top === 0) {
          state.templateExprStack.pop();
          state.inBacktick = true;
        } else {
          state.templateExprStack[state.templateExprStack.length - 1] = top - 1;
        }
      } else if (!(ignoreBracesInParensBeforeOpen && !seenOpen && parenDepth > 0)) {
        close++;
      }
      lastCodeChar = "}";
    } else if (ch === "(") {
      openParen++;
      parenDepth++;
      lastCodeChar = "(";
    } else if (ch === ")") {
      closeParen++;
      parenDepth = Math.max(0, parenDepth - 1);
      lastCodeChar = ")";
    } else if (ch === "[") {
      openBracket++;
      lastCodeChar = "[";
    } else if (ch === "]") {
      closeBracket++;
      lastCodeChar = "]";
    } else if (!/\s/.test(ch)) {
      lastCodeChar = ch;
    }
  }
  state.parenDepth = parenDepth;
  return {
    open,
    close,
    openParen,
    closeParen,
    openBracket,
    closeBracket,
    endsWithSemi: lastCodeChar === ";",
    lastCodeChar,
    lastTopOpenIdx
  };
}
function findBraceBlockEnd(lines, startIdx, lang = "c") {
  let depth = 0;
  let seenOpen = false;
  const state = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false,
    parenDepth: 0
  };
  const maxScan = Math.min(lines.length, startIdx + 2e3);
  for (let i = startIdx; i < maxScan; i++) {
    const { open, close, endsWithSemi, lastCodeChar } = scanBracesOnLine(
      lines[i],
      state,
      lang,
      lang === "js" || lang === "go",
      seenOpen
    );
    if (open > 0) seenOpen = true;
    depth += open - close;
    if (seenOpen && depth <= 0) {
      if (lang === "js" && lastCodeChar === ">" && i <= startIdx + 12) {
        seenOpen = false;
        depth = 0;
        continue;
      }
      return i + 1;
    }
    if (!seenOpen && (state.parenDepth ?? 0) <= 0 && endsWithSemi) {
      return i + 1;
    }
    if (!seenOpen && i > startIdx + 40) {
      return startIdx + 1;
    }
  }
  return seenOpen ? Math.min(lines.length, maxScan) : startIdx + 1;
}

// src/tools/outliners/devops-schema.ts
function scanShellLine(line, state) {
  let code = "";
  let openBrace = 0;
  let closeBrace = 0;
  let openParen = 0;
  let closeParen = 0;
  if (state.heredocs.length > 0) {
    const cur = state.heredocs[0];
    const candidate = cur.indented ? line.trim() : line.trimEnd();
    if (candidate === cur.delim) {
      state.heredocs.shift();
    }
    return {
      code,
      openBrace,
      closeBrace,
      openParen,
      closeParen,
      wasInHeredocOrQuote: true
    };
  }
  const wasInQuote = state.inSingleQuote || state.inDoubleQuote;
  let arithDepth = 0;
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    const next = line[i + 1];
    if (state.inSingleQuote) {
      if (ch === "'") state.inSingleQuote = false;
      i++;
      continue;
    }
    if (state.inDoubleQuote) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') state.inDoubleQuote = false;
      i++;
      continue;
    }
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "#" && (i === 0 || /[\s;&|()]/.test(line[i - 1]))) {
      break;
    }
    if (ch === "'") {
      state.inSingleQuote = true;
      code += "''";
      i++;
      continue;
    }
    if (ch === '"') {
      state.inDoubleQuote = true;
      code += '""';
      i++;
      continue;
    }
    if (ch === "(" && next === "(") {
      arithDepth++;
      openParen += 2;
      code += "((";
      i += 2;
      continue;
    }
    if (ch === ")" && next === ")" && arithDepth > 0) {
      arithDepth--;
      closeParen += 2;
      code += "))";
      i += 2;
      continue;
    }
    if (arithDepth === 0 && ch === "<" && next === "<") {
      if (line[i + 2] === "<") {
        while (i < line.length && line[i] === "<") {
          code += "<";
          i++;
        }
        continue;
      }
      const hm = /^<<(-?)\s*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z_][\w-]*))/.exec(
        line.slice(i, i + 128)
      );
      const delim = hm?.[2] || hm?.[3] || hm?.[4];
      if (hm && delim) {
        state.heredocs.push({ delim, indented: hm[1] === "-" });
        code += "<<";
        i += hm[0].length;
        continue;
      }
    }
    code += ch;
    if (ch === "{") openBrace++;
    else if (ch === "}") closeBrace++;
    else if (ch === "(") openParen++;
    else if (ch === ")") closeParen++;
    i++;
  }
  return {
    code,
    openBrace,
    closeBrace,
    openParen,
    closeParen,
    wasInHeredocOrQuote: wasInQuote
  };
}
function findShellFunctionEnd(lines, startIdx, bodyKind, openLineIdx) {
  const state = {
    inSingleQuote: false,
    inDoubleQuote: false,
    heredocs: []
  };
  let depth = 0;
  let seenOpen = false;
  const maxScan = Math.min(lines.length, startIdx + 2e3);
  for (let i = startIdx; i < maxScan; i++) {
    const scan = scanShellLine(lines[i], state);
    if (i < openLineIdx) continue;
    if (bodyKind === "{") {
      if (scan.openBrace > 0) seenOpen = true;
      depth += scan.openBrace - scan.closeBrace;
    } else {
      let openP = scan.openParen;
      let closeP = scan.closeParen;
      if (i === startIdx && openLineIdx === startIdx) {
        const sigParens = /\(\s*\)/.test(scan.code) ? 1 : 0;
        openP = Math.max(0, openP - sigParens);
        closeP = Math.max(0, closeP - sigParens);
      }
      if (openP > 0) seenOpen = true;
      depth += openP - closeP;
    }
    if (seenOpen && depth <= 0 && state.heredocs.length === 0) {
      return i + 1;
    }
  }
  return seenOpen ? Math.min(lines.length, maxScan) : startIdx + 1;
}
function extractShellSymbols(lines) {
  const symbols = [];
  const state = {
    inSingleQuote: false,
    inDoubleQuote: false,
    heredocs: []
  };
  const sameLineFnRe = /^[ \t]*(?:function\s+([A-Za-z_][\w.:-]*)(?:\s*\(\s*\))?|([A-Za-z_][\w.:-]*)\s*\(\s*\))\s*([{(])/;
  const headerOnlyFnRe = /^[ \t]*(?:function\s+([A-Za-z_][\w.:-]*)(?:\s*\(\s*\))?|([A-Za-z_][\w.:-]*)\s*\(\s*\))\s*$/;
  const shellReserved = /* @__PURE__ */ new Set([
    "if",
    "for",
    "while",
    "until",
    "case",
    "select",
    "function",
    "time",
    "coproc"
  ]);
  for (let i = 0; i < lines.length; i++) {
    const scan = scanShellLine(lines[i], state);
    if (scan.wasInHeredocOrQuote) continue;
    const code = scan.code;
    if (!code.trim()) continue;
    const mSame = sameLineFnRe.exec(code);
    if (mSame) {
      const fnName = mSame[1] || mSame[2];
      const opener = mSame[3];
      if (fnName && !shellReserved.has(fnName)) {
        symbols.push({
          kind: "function",
          name: fnName,
          startLine: i + 1,
          endLine: findShellFunctionEnd(lines, i, opener, i),
          depth: 0
        });
        continue;
      }
    }
    const mHead = headerOnlyFnRe.exec(code);
    if (mHead) {
      const fnName = mHead[1] || mHead[2];
      if (fnName && !shellReserved.has(fnName)) {
        for (let k = i + 1; k < Math.min(lines.length, i + 5); k++) {
          const nextTrim = lines[k].trim();
          if (!nextTrim || nextTrim.startsWith("#")) continue;
          if (nextTrim.startsWith("{") || nextTrim.startsWith("(")) {
            const opener = nextTrim[0];
            symbols.push({
              kind: "function",
              name: fnName,
              startLine: i + 1,
              endLine: findShellFunctionEnd(lines, i, opener, k),
              depth: 0
            });
          }
          break;
        }
      }
    }
  }
  return symbols;
}
function hasProtoOpenBraceSoon(lines, lineIdx, restAfterName) {
  const stripInlineComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/, "").trim();
  const tail = stripInlineComments(restAfterName);
  if (tail.startsWith("{")) return true;
  if (tail.length > 0) return false;
  for (let k = lineIdx + 1; k < Math.min(lines.length, lineIdx + 4); k++) {
    const nextTrim = stripInlineComments(lines[k] ?? "");
    if (!nextTrim) continue;
    return nextTrim.startsWith("{");
  }
  return false;
}
function extractProtoSymbols(lines) {
  const symbols = [];
  const state = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false,
    parenDepth: 0
  };
  let braceDepth = 0;
  const pkgRe = /^\s*package\s+([A-Za-z_][\w.]*)\s*;/;
  const blockDeclRe = /^\s*(message|service|enum|oneof|extend)\s+(\.?[A-Za-z_][\w.]*)(.*)$/;
  const rpcRe = /^\s*rpc\s+([A-Za-z_]\w*)\s*\(/;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const wasInComment = state.inBlockComment;
    const depthBeforeLine = braceDepth;
    const { open, close } = scanBracesOnLine(line, state, "c");
    braceDepth = Math.max(0, braceDepth + open - close);
    if (wasInComment) continue;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) {
      continue;
    }
    if (depthBeforeLine === 0) {
      const pm = pkgRe.exec(line);
      if (pm && pm[1]) {
        symbols.push({
          kind: "package",
          name: pm[1],
          startLine: i + 1,
          endLine: i + 1,
          depth: 0
        });
        continue;
      }
    }
    const bm = blockDeclRe.exec(line);
    if (bm && bm[1] && bm[2] && hasProtoOpenBraceSoon(lines, i, bm[3] ?? "")) {
      symbols.push({
        kind: bm[1],
        name: bm[2],
        startLine: i + 1,
        endLine: findBraceBlockEnd(lines, i, "c"),
        depth: Math.min(2, depthBeforeLine)
      });
      continue;
    }
    const rm = rpcRe.exec(line);
    if (rm && rm[1] && depthBeforeLine >= 1) {
      symbols.push({
        kind: "rpc",
        name: rm[1],
        startLine: i + 1,
        endLine: findBraceBlockEnd(lines, i, "c"),
        depth: Math.min(2, depthBeforeLine)
      });
    }
  }
  return symbols;
}
function scanGraphqlLine(line, state) {
  let code = "";
  let openBrace = 0;
  let closeBrace = 0;
  let openParen = 0;
  let closeParen = 0;
  let lastTokenChar = "";
  let inSingleLineStr = false;
  let i = 0;
  while (i < line.length) {
    if (state.inBlockString) {
      if (line[i] === "\\" && line.startsWith('"""', i + 1)) {
        i += 4;
        continue;
      }
      if (line.startsWith('"""', i)) {
        state.inBlockString = false;
        i += 3;
        continue;
      }
      i++;
      continue;
    }
    if (inSingleLineStr) {
      if (line[i] === "\\") {
        i += 2;
        continue;
      }
      if (line[i] === '"') {
        inSingleLineStr = false;
        lastTokenChar = '"';
      }
      i++;
      continue;
    }
    if (line[i] === "#") break;
    if (line.startsWith('"""', i)) {
      state.inBlockString = true;
      code += " ";
      i += 3;
      continue;
    }
    if (line[i] === '"') {
      inSingleLineStr = true;
      code += '""';
      i++;
      continue;
    }
    const ch = line[i];
    code += ch;
    if (ch === "{") openBrace++;
    else if (ch === "}") closeBrace++;
    else if (ch === "(") openParen++;
    else if (ch === ")") closeParen++;
    if (!/\s/.test(ch)) lastTokenChar = ch;
    i++;
  }
  return { code, openBrace, closeBrace, openParen, closeParen, lastTokenChar };
}
function findGraphqlDefinitionEnd(lines, startIdx, expectsBraceBlock) {
  const state = { inBlockString: false };
  let braceDepth = 0;
  let parenDepth = 0;
  let seenBrace = false;
  let endLineIdx = startIdx;
  let prevLastChar = "";
  const maxScan = Math.min(lines.length, startIdx + 2e3);
  const topDefStartRe = /^(?:extend\s+)?(?:type|input|interface|enum|union|scalar|directive|schema|fragment|query|mutation|subscription)\b/;
  for (let i = startIdx; i < maxScan; i++) {
    const wasInBlockStr = state.inBlockString;
    const scan = scanGraphqlLine(lines[i], state);
    const trimmedCode = scan.code.trim();
    if (i > startIdx && !seenBrace && parenDepth === 0 && !wasInBlockStr && !state.inBlockString) {
      if (!trimmedCode) {
        if (!expectsBraceBlock && prevLastChar !== "=" && prevLastChar !== "|") {
          return endLineIdx + 1;
        }
        continue;
      }
      if (topDefStartRe.test(trimmedCode)) {
        return endLineIdx + 1;
      }
      if (!expectsBraceBlock && prevLastChar !== "=" && prevLastChar !== "|" && !trimmedCode.startsWith("|") && !trimmedCode.startsWith("@") && !trimmedCode.startsWith("=") && !/^(?:on|repeatable)\b/.test(trimmedCode)) {
        return endLineIdx + 1;
      }
    }
    if (scan.openBrace > 0) seenBrace = true;
    braceDepth += scan.openBrace - scan.closeBrace;
    parenDepth = Math.max(0, parenDepth + scan.openParen - scan.closeParen);
    if (trimmedCode || wasInBlockStr || state.inBlockString) {
      endLineIdx = i;
    }
    if (scan.lastTokenChar) {
      prevLastChar = scan.lastTokenChar;
    }
    if (seenBrace && braceDepth <= 0 && parenDepth <= 0) {
      return i + 1;
    }
  }
  return endLineIdx + 1;
}
function extractGraphqlSymbols(lines) {
  const symbols = [];
  const state = { inBlockString: false };
  let braceDepth = 0;
  let parenDepth = 0;
  const namedTypeRe = /^(?:extend\s+)?(type|input|interface|enum|union|scalar)\s+([A-Za-z_]\w*)\b/;
  const directiveRe = /^directive\s+(@[A-Za-z_]\w*)\b/;
  const schemaRe = /^(?:extend\s+)?schema\b(?:\s*@|\s*\{|\s*$)/;
  const fragmentRe = /^fragment\s+([A-Za-z_]\w*)\s+on\s+[A-Za-z_]\w*/;
  const opRe = /^(query|mutation|subscription)\b(?:\s+([A-Za-z_]\w*))?\s*(?:[\({@]|$)/;
  for (let i = 0; i < lines.length; i++) {
    const wasInBlockString = state.inBlockString;
    const braceBefore = braceDepth;
    const parenBefore = parenDepth;
    const scan = scanGraphqlLine(lines[i], state);
    braceDepth = Math.max(0, braceDepth + scan.openBrace - scan.closeBrace);
    parenDepth = Math.max(0, parenDepth + scan.openParen - scan.closeParen);
    if (wasInBlockString || braceBefore > 0 || parenBefore > 0) continue;
    const code = scan.code.trim();
    if (!code) continue;
    const tm = namedTypeRe.exec(code);
    if (tm && tm[1] && tm[2]) {
      const kind = tm[1];
      const expectsBrace = kind !== "union" && kind !== "scalar";
      symbols.push({
        kind,
        name: tm[2],
        startLine: i + 1,
        endLine: findGraphqlDefinitionEnd(lines, i, expectsBrace),
        depth: 0
      });
      continue;
    }
    const dm = directiveRe.exec(code);
    if (dm && dm[1]) {
      symbols.push({
        kind: "directive",
        name: dm[1],
        startLine: i + 1,
        endLine: findGraphqlDefinitionEnd(lines, i, false),
        depth: 0
      });
      continue;
    }
    if (schemaRe.test(code)) {
      symbols.push({
        kind: "schema",
        name: "schema",
        startLine: i + 1,
        endLine: findGraphqlDefinitionEnd(lines, i, true),
        depth: 0
      });
      continue;
    }
    const fm = fragmentRe.exec(code);
    if (fm && fm[1]) {
      symbols.push({
        kind: "fragment",
        name: fm[1],
        startLine: i + 1,
        endLine: findGraphqlDefinitionEnd(lines, i, true),
        depth: 0
      });
      continue;
    }
    const om = opRe.exec(code);
    if (om && om[1]) {
      symbols.push({
        kind: om[1],
        name: om[2] || om[1],
        startLine: i + 1,
        endLine: findGraphqlDefinitionEnd(lines, i, true),
        depth: 0
      });
    }
  }
  return symbols;
}
function scanHclLine(line, state) {
  let code = "";
  let openBrace = 0;
  let closeBrace = 0;
  let openBracket = 0;
  let closeBracket = 0;
  let openParen = 0;
  let closeParen = 0;
  let lastCodeChar = "";
  if (state.heredoc) {
    const check = state.heredoc.indented ? line.trim() : line.trimEnd();
    if (check === state.heredoc.delim) {
      state.heredoc = null;
      lastCodeChar = check[check.length - 1] ?? "";
    }
    return {
      code,
      openBrace,
      closeBrace,
      openBracket,
      closeBracket,
      openParen,
      closeParen,
      lastCodeChar
    };
  }
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    const next = line[i + 1];
    if (state.inBlockComment) {
      if (ch === "*" && next === "/") {
        state.inBlockComment = false;
        i += 2;
      } else {
        i++;
      }
      continue;
    }
    if (state.inString) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "$" && next === "{") {
        state.inString = false;
        state.interpBraceStack.push(0);
        i += 2;
        continue;
      }
      if (ch === '"') {
        state.inString = false;
        lastCodeChar = '"';
      }
      i++;
      continue;
    }
    if (ch === "#" || ch === "/" && next === "/") {
      break;
    }
    if (ch === "/" && next === "*") {
      state.inBlockComment = true;
      code += " ";
      i += 2;
      continue;
    }
    if (ch === '"') {
      state.inString = true;
      if (state.interpBraceStack.length === 0) {
        let endQ = i + 1;
        while (endQ < line.length) {
          if (line[endQ] === "\\") {
            endQ += 2;
            continue;
          }
          if (line[endQ] === "$" && line[endQ + 1] === "{") break;
          if (line[endQ] === '"') break;
          endQ++;
        }
        if (endQ < line.length && line[endQ] === '"') {
          code += line.slice(i, endQ + 1);
          state.inString = false;
          lastCodeChar = '"';
          i = endQ + 1;
          continue;
        }
      }
      code += '""';
      i++;
      continue;
    }
    if (state.interpBraceStack.length > 0) {
      if (ch === "{") {
        state.interpBraceStack[state.interpBraceStack.length - 1] += 1;
      } else if (ch === "}") {
        const top = state.interpBraceStack[state.interpBraceStack.length - 1];
        if (top === 0) {
          state.interpBraceStack.pop();
          state.inString = true;
        } else {
          state.interpBraceStack[state.interpBraceStack.length - 1] = top - 1;
        }
      }
      i++;
      continue;
    }
    if (ch === "<" && next === "<") {
      if (line[i + 2] === "<") {
        while (i < line.length && line[i] === "<") {
          code += "<";
          i++;
        }
        lastCodeChar = "<";
        continue;
      }
      const hm = /^<<(-?)([A-Za-z0-9_][A-Za-z0-9_-]*)(?=\s*(?:#|\/\/|$))/.exec(
        line.slice(i, i + 128)
      );
      if (hm && hm[2]) {
        state.heredoc = { delim: hm[2], indented: hm[1] === "-" };
        code += "<<";
        lastCodeChar = "<";
        i += hm[0].length;
        continue;
      }
    }
    code += ch;
    if (ch === "{") openBrace++;
    else if (ch === "}") closeBrace++;
    else if (ch === "[") openBracket++;
    else if (ch === "]") closeBracket++;
    else if (ch === "(") openParen++;
    else if (ch === ")") closeParen++;
    if (!/\s/.test(ch)) lastCodeChar = ch;
    i++;
  }
  return {
    code,
    openBrace,
    closeBrace,
    openBracket,
    closeBracket,
    openParen,
    closeParen,
    lastCodeChar
  };
}
function findHclEndLine(lines, startIdx, isAssignment) {
  const state = {
    inBlockComment: false,
    inString: false,
    interpBraceStack: [],
    heredoc: null
  };
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  let seenOpenBrace = false;
  const maxScan = Math.min(lines.length, startIdx + 2e3);
  for (let i = startIdx; i < maxScan; i++) {
    const scan = scanHclLine(lines[i], state);
    if (scan.openBrace > 0) seenOpenBrace = true;
    braceDepth = Math.max(0, braceDepth + scan.openBrace - scan.closeBrace);
    bracketDepth = Math.max(0, bracketDepth + scan.openBracket - scan.closeBracket);
    parenDepth = Math.max(0, parenDepth + scan.openParen - scan.closeParen);
    if (isAssignment) {
      if (i === startIdx && scan.lastCodeChar === "=") {
        continue;
      }
      if (braceDepth === 0 && bracketDepth === 0 && parenDepth === 0 && !state.heredoc && !state.inBlockComment && !state.inString && state.interpBraceStack.length === 0) {
        return i + 1;
      }
    } else if (seenOpenBrace && braceDepth === 0 && bracketDepth === 0 && parenDepth === 0 && !state.heredoc) {
      return i + 1;
    }
  }
  return Math.min(lines.length, maxScan);
}
function extractTerraformSymbols(lines) {
  const symbols = [];
  const state = {
    inBlockComment: false,
    inString: false,
    interpBraceStack: [],
    heredoc: null
  };
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  const twoLabelRe = /^(resource|data)\s+(?:"([^"]+)"|([A-Za-z_][\w-]*))\s+(?:"([^"]+)"|([A-Za-z_][\w-]*))\s*\{/;
  const oneLabelRe = /^(variable|output|module|provider|check)\s+(?:"([^"]+)"|([A-Za-z_][\w-]*))\s*\{/;
  const zeroLabelRe = /^(locals|terraform|moved|import)\s*\{/;
  const assignRe = /^([A-Za-z_][\w-]*)\s*=(?!=)/;
  for (let i = 0; i < lines.length; i++) {
    const wasInComment = state.inBlockComment;
    const wasInHeredoc = state.heredoc !== null;
    const wasInString = state.inString || state.interpBraceStack.length > 0;
    const atTop = braceDepth === 0 && bracketDepth === 0 && parenDepth === 0;
    const scan = scanHclLine(lines[i], state);
    braceDepth = Math.max(0, braceDepth + scan.openBrace - scan.closeBrace);
    bracketDepth = Math.max(0, bracketDepth + scan.openBracket - scan.closeBracket);
    parenDepth = Math.max(0, parenDepth + scan.openParen - scan.closeParen);
    if (!atTop || wasInComment || wasInHeredoc || wasInString) continue;
    const code = scan.code.trim();
    if (!code) continue;
    const m2 = twoLabelRe.exec(code);
    if (m2 && m2[1]) {
      const typeName = m2[2] || m2[3];
      const localName = m2[4] || m2[5];
      if (typeName && localName) {
        symbols.push({
          kind: m2[1],
          name: `${typeName}.${localName}`,
          startLine: i + 1,
          endLine: findHclEndLine(lines, i, false),
          depth: 0
        });
        continue;
      }
    }
    const m1 = oneLabelRe.exec(code);
    if (m1 && m1[1]) {
      const label = m1[2] || m1[3];
      if (label) {
        symbols.push({
          kind: m1[1],
          name: label,
          startLine: i + 1,
          endLine: findHclEndLine(lines, i, false),
          depth: 0
        });
        continue;
      }
    }
    const m0 = zeroLabelRe.exec(code);
    if (m0 && m0[1]) {
      symbols.push({
        kind: m0[1],
        name: m0[1],
        startLine: i + 1,
        endLine: findHclEndLine(lines, i, false),
        depth: 0
      });
      continue;
    }
    const ma = assignRe.exec(code);
    if (ma && ma[1]) {
      symbols.push({
        kind: "key",
        name: ma[1],
        startLine: i + 1,
        endLine: findHclEndLine(lines, i, true),
        depth: 0
      });
    }
  }
  return symbols;
}
function findDockerfileHeredocDelims(instruction) {
  const delims = [];
  let inSingle = false;
  let inDouble = false;
  for (let c = 0; c < instruction.length; c++) {
    const ch = instruction[c];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        c++;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "\\") {
      c++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "#" && (c === 0 || /\s/.test(instruction[c - 1]))) {
      break;
    }
    if (ch === "<" && instruction[c + 1] === "<") {
      if (instruction[c + 2] === "<") {
        while (c < instruction.length && instruction[c] === "<") c++;
        c--;
        continue;
      }
      const hm = /^(-?)[ \t]*(?:'([A-Za-z0-9_][A-Za-z0-9_-]*)'|"([A-Za-z0-9_][A-Za-z0-9_-]*)"|([A-Za-z0-9_][A-Za-z0-9_-]*))(?=\s|$|;|&|\||>|<|\))/.exec(
        instruction.slice(c + 2, c + 130)
      );
      if (hm) {
        const delim = hm[2] || hm[3] || hm[4];
        if (delim) {
          delims.push({ delim, indented: hm[1] === "-" });
          c += 1 + hm[0].length;
          continue;
        }
      }
    }
  }
  return delims;
}
function extractDockerfileSymbols(lines) {
  const symbols = [];
  const stageEntries = [];
  let escapeChar = "\\";
  for (let i2 = 0; i2 < Math.min(lines.length, 5); i2++) {
    const trimmed = lines[i2].trim();
    if (!trimmed) continue;
    if (!trimmed.startsWith("#")) break;
    const escMatch = /^#\s*escape\s*=\s*([\\`])\s*$/i.exec(trimmed);
    if (escMatch && escMatch[1]) {
      escapeChar = escMatch[1];
      break;
    }
  }
  let i = 0;
  let activeStage = null;
  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("#")) {
      i++;
      continue;
    }
    const startIdx = i;
    const parts = [];
    let endIdx = i;
    while (endIdx < lines.length) {
      const cur = lines[endIdx];
      const curTrim = cur.trim();
      if (endIdx > startIdx && curTrim.startsWith("#")) {
        endIdx++;
        continue;
      }
      const rtrimmed = cur.trimEnd();
      const hasCont = rtrimmed.length > 0 && rtrimmed[rtrimmed.length - 1] === escapeChar && (rtrimmed.length < 2 || rtrimmed[rtrimmed.length - 2] !== escapeChar);
      const cleanPart = hasCont ? rtrimmed.slice(0, -1).trim() : curTrim;
      if (cleanPart) parts.push(cleanPart);
      if (hasCont) {
        endIdx++;
        continue;
      }
      break;
    }
    const joined = parts.join(" ").replace(/\s+/g, " ").trim();
    const heredocDelims = findDockerfileHeredocDelims(joined);
    for (const hd of heredocDelims) {
      endIdx++;
      while (endIdx < lines.length) {
        const hdLine = hd.indented ? lines[endIdx].trim() : lines[endIdx].trimEnd();
        if (hdLine === hd.delim) break;
        endIdx++;
      }
    }
    const instrMatch = /^([A-Za-z]+)\s+(.*)$/.exec(joined);
    if (instrMatch && instrMatch[1]) {
      const kw = instrMatch[1].toUpperCase();
      let rest = instrMatch[2].trim();
      if (kw === "FROM") {
        while (rest.startsWith("--")) {
          const sp = rest.search(/\s/);
          if (sp < 0) break;
          rest = rest.slice(sp).trimStart();
        }
        const fromMatch = /^(\S+)(?:\s+AS\s+([A-Za-z0-9_.-]+))?/i.exec(rest);
        const image = fromMatch?.[1] ?? rest;
        const alias = fromMatch?.[2];
        const stageName = alias ? `${image} AS ${alias}` : image;
        const stageSym = {
          kind: "stage",
          name: sliceSafeChars(stageName, 64),
          startLine: startIdx + 1,
          endLine: Math.min(lines.length, endIdx + 1),
          depth: 0
        };
        symbols.push(stageSym);
        stageEntries.push(stageSym);
        activeStage = stageSym;
      } else if (kw === "ARG") {
        const argNames = rest.split(/\s+/).map((tok) => tok.split("=")[0]?.trim() ?? "").filter((n) => /^[A-Za-z_]\w*$/.test(n));
        const label = argNames.length > 0 ? argNames.join(", ") : sliceSafeChars(rest, 48);
        if (label) {
          symbols.push({
            kind: "arg",
            name: label,
            startLine: startIdx + 1,
            endLine: Math.min(lines.length, endIdx + 1),
            depth: activeStage ? 1 : 0
          });
        }
      } else if (kw === "ENTRYPOINT" || kw === "CMD") {
        symbols.push({
          kind: kw.toLowerCase(),
          name: sliceSafeChars(rest, 60),
          startLine: startIdx + 1,
          endLine: Math.min(lines.length, endIdx + 1),
          depth: activeStage ? 1 : 0
        });
      }
    }
    i = Math.max(startIdx + 1, endIdx + 1);
  }
  for (let idx = 0; idx < stageEntries.length; idx++) {
    const stage = stageEntries[idx];
    let bound = idx + 1 < stageEntries.length ? stageEntries[idx + 1].startLine - 1 : lines.length;
    while (bound > stage.startLine && (!(lines[bound - 1] ?? "").trim() || (lines[bound - 1] ?? "").trim().startsWith("#"))) {
      bound--;
    }
    stage.endLine = Math.max(stage.startLine, bound);
  }
  return symbols;
}

// src/tools/outliners/gdscript.ts
function stripLeadingGdAnnotations(text) {
  let rest = text;
  while (rest.startsWith("@")) {
    const m = /^@[A-Za-z_]\w*/.exec(rest);
    if (!m) break;
    let idx = m[0].length;
    while (idx < rest.length && (rest[idx] === " " || rest[idx] === "	")) idx++;
    if (rest[idx] === "(") {
      let depth = 0;
      let quote = null;
      while (idx < rest.length) {
        const ch = rest[idx];
        if (quote) {
          if (ch === "\\") {
            idx += 2;
            continue;
          }
          if (ch === quote) quote = null;
        } else {
          if (ch === '"' || ch === "'") quote = ch;
          else if (ch === "(") depth++;
          else if (ch === ")") {
            depth--;
            if (depth === 0) {
              idx++;
              break;
            }
          }
        }
        idx++;
      }
    }
    while (idx < rest.length && (rest[idx] === " " || rest[idx] === "	")) idx++;
    rest = rest.slice(idx);
  }
  return rest;
}
function extractGdScriptSymbols(rawLines) {
  const lines = rawLines.map((l, idx) => {
    const clean = l.endsWith("\r") ? l.slice(0, -1) : l;
    return idx === 0 ? clean.replace(/^\uFEFF/, "") : clean;
  });
  const info = new Array(lines.length);
  let activeTriple = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const startsInTriple = activeTriple !== null;
    let openBrace = 0;
    let closeBrace = 0;
    let openParen = 0;
    let closeParen = 0;
    let hasCode = startsInTriple;
    let j = 0;
    while (j < line.length) {
      if (activeTriple) {
        if (line[j] === "\\") {
          j += 2;
          continue;
        }
        if (line.startsWith(activeTriple, j)) {
          activeTriple = null;
          j += 3;
          continue;
        }
        j++;
      } else {
        const ch = line[j];
        if (ch === "#") break;
        if (line.startsWith('"""', j) || line.startsWith("'''", j)) {
          activeTriple = line.startsWith('"""', j) ? '"""' : "'''";
          hasCode = true;
          j += 3;
          continue;
        }
        if (ch === '"' || ch === "'") {
          hasCode = true;
          j++;
          while (j < line.length && line[j] !== ch) {
            if (line[j] === "\\") j += 2;
            else j++;
          }
          if (j < line.length) j++;
          continue;
        }
        if (ch !== " " && ch !== "	") {
          hasCode = true;
          if (ch === "{") openBrace++;
          else if (ch === "}") closeBrace++;
          else if (ch === "(") openParen++;
          else if (ch === ")") closeParen++;
        }
        j++;
      }
    }
    info[i] = {
      startsInTriple,
      openBrace,
      closeBrace,
      openParen,
      closeParen,
      hasCode
    };
  }
  const raw = [];
  const classNameRe = /^class_name\s+([A-Za-z_]\w*)\b/;
  const classRe = /^class\s+([A-Za-z_]\w*)\b/;
  const funcRe = /^(?:static\s+)?func\s+([A-Za-z_]\w*)\s*\(/;
  const signalRe = /^signal\s+([A-Za-z_]\w*)\b/;
  const enumRe = /^enum(?:\s+([A-Za-z_]\w*))?\s*(?:\{|$|#)/;
  for (let i = 0; i < lines.length; i++) {
    if (info[i].startsInTriple) continue;
    const line = lines[i];
    const indentStr = /^[ \t]*/.exec(line)?.[0] ?? "";
    const afterIndent = line.slice(indentStr.length);
    if (!afterIndent || afterIndent.startsWith("#")) continue;
    const rest = stripLeadingGdAnnotations(afterIndent);
    if (!rest || rest.startsWith("#")) continue;
    const indent = indentStr.replace(/\t/g, "    ").length;
    let m = classNameRe.exec(rest);
    if (m && m[1]) {
      raw.push({ indent, rawKind: "class_name", name: m[1], startIdx: i });
      continue;
    }
    m = classRe.exec(rest);
    if (m && m[1]) {
      raw.push({ indent, rawKind: "class", name: m[1], startIdx: i });
      continue;
    }
    m = funcRe.exec(rest);
    if (m && m[1]) {
      raw.push({ indent, rawKind: "func", name: m[1], startIdx: i });
      continue;
    }
    m = signalRe.exec(rest);
    if (m && m[1]) {
      raw.push({ indent, rawKind: "signal", name: m[1], startIdx: i });
      continue;
    }
    m = enumRe.exec(rest);
    if (m) {
      if (!m[1] && info[i].openBrace === 0) {
        let nextCodeIdx = i + 1;
        while (nextCodeIdx < lines.length && !info[nextCodeIdx].hasCode) {
          nextCodeIdx++;
        }
        if (nextCodeIdx >= lines.length || info[nextCodeIdx].openBrace === 0) {
          continue;
        }
      }
      raw.push({
        indent,
        rawKind: "enum",
        name: m[1] ?? "<anonymous>",
        startIdx: i
      });
    }
  }
  const symbols = [];
  const classStack = [];
  for (const item of raw) {
    let endIdx = item.startIdx;
    if (item.rawKind === "class_name") {
      endIdx = item.startIdx;
    } else if (item.rawKind === "signal") {
      let parenDepth = info[item.startIdx].openParen - info[item.startIdx].closeParen;
      const maxSigScan = Math.min(lines.length - 1, item.startIdx + 40);
      while (parenDepth > 0 && endIdx < maxSigScan) {
        endIdx++;
        parenDepth += info[endIdx].openParen - info[endIdx].closeParen;
      }
      if (parenDepth > 0) endIdx = item.startIdx;
    } else if (item.rawKind === "enum") {
      let braceDepth = 0;
      let seenOpen = false;
      const maxEnumScan = Math.min(lines.length - 1, item.startIdx + 500);
      for (let k = item.startIdx; k <= maxEnumScan; k++) {
        const li = info[k];
        if (li.openBrace > 0) seenOpen = true;
        braceDepth += li.openBrace - li.closeBrace;
        if (seenOpen && braceDepth <= 0) {
          endIdx = k;
          break;
        }
        if (!seenOpen && k > item.startIdx && li.hasCode && li.openBrace === 0) {
          break;
        }
      }
      if (seenOpen && braceDepth > 0) {
        endIdx = maxEnumScan;
      }
    } else {
      let headerEndIdx = item.startIdx;
      let parenDepth = info[item.startIdx].openParen - info[item.startIdx].closeParen;
      const maxHeaderScan = Math.min(lines.length - 1, item.startIdx + 40);
      while (parenDepth > 0 && headerEndIdx < maxHeaderScan) {
        headerEndIdx++;
        parenDepth += info[headerEndIdx].openParen - info[headerEndIdx].closeParen;
      }
      if (parenDepth > 0) headerEndIdx = item.startIdx;
      endIdx = lines.length - 1;
      for (let j = headerEndIdx + 1; j < lines.length; j++) {
        if (info[j].startsInTriple) continue;
        const l = lines[j];
        const trimmed = l.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const curIndent = (/^[ \t]*/.exec(l)?.[0] ?? "").replace(/\t/g, "    ").length;
        if (curIndent <= item.indent) {
          endIdx = j - 1;
          break;
        }
      }
      while (endIdx > headerEndIdx) {
        if (info[endIdx].startsInTriple) break;
        const endLineStr = lines[endIdx];
        const endTrimmed = endLineStr.trim();
        if (!endTrimmed) {
          endIdx--;
          continue;
        }
        if (endTrimmed.startsWith("#")) {
          const commentIndent = (/^[ \t]*/.exec(endLineStr)?.[0] ?? "").replace(
            /\t/g,
            "    "
          ).length;
          if (commentIndent <= item.indent) {
            endIdx--;
            continue;
          }
        }
        break;
      }
    }
    const startLine = item.startIdx + 1;
    const endLine = Math.max(startLine, endIdx + 1);
    while (classStack.length > 0 && (classStack[classStack.length - 1].endLine < startLine || classStack[classStack.length - 1].indent >= item.indent)) {
      classStack.pop();
    }
    const depth = classStack.length > 0 ? classStack.length : item.indent > 0 ? Math.max(1, Math.floor(item.indent / 4)) : 0;
    const kind = item.rawKind === "func" ? item.indent > 0 ? "method" : "function" : item.rawKind;
    symbols.push({
      kind,
      name: item.name,
      startLine,
      endLine,
      depth
    });
    if (item.rawKind === "class") {
      classStack.push({ indent: item.indent, endLine });
    }
  }
  return symbols;
}

// src/tools/outliners/go-rust.ts
function formatGoReceiverType(rawRecv) {
  const withoutGenerics = rawRecv.replace(/\[[\s\S]*\]\s*$/, "").trim();
  const parts = withoutGenerics.split(/\s+/);
  const last = parts[parts.length - 1] ?? withoutGenerics;
  return last.replace(/^\*+/, "");
}
function findGoSpecEnd(lines, startIdx) {
  const state = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false,
    parenDepth: 0
  };
  let braceDepth = 0;
  let parenDepth = 0;
  const maxScan = Math.min(lines.length, startIdx + 2e3);
  for (let i = startIdx; i < maxScan; i++) {
    const scan = scanBracesOnLine(lines[i], state, "go");
    braceDepth += scan.open - scan.close;
    parenDepth += scan.openParen - scan.closeParen;
    if (braceDepth <= 0 && parenDepth <= 0 && !state.inBlockComment && !state.inBacktick) {
      return i + 1;
    }
  }
  return startIdx + 1;
}
function extractGoSymbols(lines) {
  const symbols = [];
  const funcRe = /^func\s+(?:\(([^)]+)\)\s*)?([A-Za-z_]\w*)/;
  const typeGroupOpenRe = /^type\s*\(\s*(?:\/\/.*|\/\*.*\*\/\s*)?$/;
  const singleTypeBlockRe = /^type\s+([A-Za-z_]\w*(?:\[[^\]]*\])?)\s+(?:=\s*)?(struct|interface)\b/;
  const singleTypeOtherRe = /^type\s+([A-Za-z_]\w*(?:\[[^\]]*\])?)\s+(?:=\s*)?\S/;
  const groupedTypeSpecRe = /^[ \t]*([A-Za-z_]\w*(?:\[[^\]]*\])?)\s+(?:=\s*)?(?:(struct|interface)\b|(\S))/;
  const commentState = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false
  };
  let inTypeGroup = false;
  let groupParenDepth = 0;
  let groupBraceDepth = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const wasInComment = commentState.inBlockComment;
    const wasInBacktick = commentState.inBacktick;
    const parenBefore = groupParenDepth;
    const braceBefore = groupBraceDepth;
    const scan = scanBracesOnLine(line, commentState, "go");
    if (inTypeGroup) {
      groupBraceDepth = Math.max(0, groupBraceDepth + scan.open - scan.close);
      groupParenDepth = Math.max(0, groupParenDepth + scan.openParen - scan.closeParen);
    }
    if (wasInComment || wasInBacktick) {
      if (inTypeGroup && groupParenDepth === 0) inTypeGroup = false;
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/*")) {
      if (inTypeGroup && groupParenDepth === 0) inTypeGroup = false;
      continue;
    }
    if (inTypeGroup) {
      if (parenBefore === 1 && braceBefore === 0 && !trimmed.startsWith(")")) {
        const gm = groupedTypeSpecRe.exec(line);
        if (gm && gm[1]) {
          const kind = gm[2] ?? "type";
          const endLine = gm[2] ? findBraceBlockEnd(lines, i, "go") : findGoSpecEnd(lines, i);
          symbols.push({
            kind,
            name: gm[1],
            startLine: i + 1,
            endLine,
            depth: 0
          });
        }
      }
      if (groupParenDepth === 0) {
        inTypeGroup = false;
      }
      continue;
    }
    if (typeGroupOpenRe.test(trimmed)) {
      inTypeGroup = true;
      groupParenDepth = Math.max(1, scan.openParen - scan.closeParen);
      groupBraceDepth = Math.max(0, scan.open - scan.close);
      if (groupParenDepth === 0) inTypeGroup = false;
      continue;
    }
    const fm = funcRe.exec(line);
    if (fm && fm[2]) {
      const recv = fm[1]?.trim();
      const recvType = recv ? formatGoReceiverType(recv) : "";
      const name = recvType ? `${recvType}.${fm[2]}` : fm[2];
      symbols.push({
        kind: recv ? "method" : "function",
        name,
        startLine: i + 1,
        endLine: findBraceBlockEnd(lines, i, "go"),
        depth: 0
      });
      continue;
    }
    const tm = singleTypeBlockRe.exec(line);
    if (tm && tm[1] && tm[2]) {
      symbols.push({
        kind: tm[2],
        name: tm[1],
        startLine: i + 1,
        endLine: findBraceBlockEnd(lines, i, "go"),
        depth: 0
      });
      continue;
    }
    const to = singleTypeOtherRe.exec(line);
    if (to && to[1]) {
      symbols.push({
        kind: "type",
        name: to[1],
        startLine: i + 1,
        endLine: findGoSpecEnd(lines, i),
        depth: 0
      });
    }
  }
  return symbols;
}
function extractRustSymbols(lines) {
  const symbols = [];
  const re = /^([ \t]*)(?:pub(?:\([^)]*\))?\s+)?(?:(?:async|unsafe|const|extern(?:\s+"[^"]*")?)\s+)*(fn|struct|enum|trait|impl|mod)(?:\s+|\s*(?=<))([A-Za-z_<][\w:<>,+'&\s]*?)(?:\s*[\({;]|$)/;
  const commentState = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const wasInComment = commentState.inBlockComment;
    const wasInRaw = (commentState.rustRawHashes ?? -1) >= 0;
    scanBracesOnLine(line, commentState, "rust");
    if (wasInComment || wasInRaw) continue;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/*")) {
      continue;
    }
    const m = re.exec(line);
    if (!m || !m[2] || !m[3]) continue;
    const indent = m[1].length;
    if (indent > 4) continue;
    symbols.push({
      kind: m[2],
      name: m[3].trim(),
      startLine: i + 1,
      endLine: findBraceBlockEnd(lines, i, "rust"),
      depth: indent > 0 ? 1 : 0
    });
  }
  return symbols;
}

// src/tools/outliners/objc-lua-make.ts
function skipBalancedGroup(s, start, openCh, closeCh) {
  let i = start;
  let d = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '"' || ch === "'") {
      i++;
      while (i < s.length) {
        if (s[i] === "\\") i += 2;
        else if (s[i++] === ch) break;
      }
      continue;
    }
    if (ch === openCh) d++;
    else if (ch === closeCh && --d === 0) return i + 1;
    i++;
  }
  return i;
}
function parseObjCSelector(header) {
  const s = header.trim();
  const sign = s[0];
  if (sign !== "-" && sign !== "+") return null;
  let i = 1;
  const skip = () => {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (s[i] === "(") {
      i = skipBalancedGroup(s, i, "(", ")");
      while (i < s.length && /\s/.test(s[i])) i++;
    }
  };
  const ident = () => {
    const st = i;
    if (i < s.length && /[A-Za-z_]/.test(s[i])) {
      while (i < s.length && /\w/.test(s[i])) i++;
      return s.slice(st, i);
    }
    return null;
  };
  skip();
  const parts = [];
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length || s[i] === ",") break;
    if (s[i] === "(") {
      i = skipBalancedGroup(s, i, "(", ")");
      continue;
    }
    if (s[i] === "[") {
      i = skipBalancedGroup(s, i, "[", "]");
      continue;
    }
    const id = ident();
    while (i < s.length && /\s/.test(s[i])) i++;
    if (s[i] === ":") {
      parts.push(id ? `${id}:` : ":");
      i++;
      skip();
      ident();
    } else if (id) {
      if (parts.length === 0) {
        parts.push(id);
        break;
      }
      if (s[i] === "(") {
        i = skipBalancedGroup(s, i, "(", ")");
      }
    } else {
      i++;
    }
  }
  return parts.length > 0 ? `${sign}[${parts.join("")}]` : null;
}
function stripObjCHeaderLine(line, state) {
  let out = "";
  let semiIdx = -1;
  let braceIdx = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    const next = line[i + 1];
    if (state.inBlockComment) {
      if (ch === "*" && next === "/") {
        state.inBlockComment = false;
        out += " ";
        i++;
      }
      continue;
    }
    if (ch === "/" && next === "/") break;
    if (ch === "/" && next === "*") {
      state.inBlockComment = true;
      out += " ";
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      out += ch;
      i++;
      while (i < line.length) {
        const c = line[i];
        out += c;
        if (c === "\\") {
          if (i + 1 < line.length) out += line[++i];
        } else if (c === ch) {
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === ";" && semiIdx < 0 && braceIdx < 0) semiIdx = out.length;
    if (ch === "{" && braceIdx < 0 && semiIdx < 0) braceIdx = out.length;
    out += ch;
  }
  return { clean: out, semiIdx, braceIdx };
}
function updateParenDepth(clean, parenDepth) {
  let depth = parenDepth;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === '"' || ch === "'") {
      i++;
      while (i < clean.length) {
        if (clean[i] === "\\") i += 2;
        else if (clean[i++] === ch) break;
      }
      i--;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
  }
  return depth;
}
function collectObjCMethodHeader(lines, startIdx, declOnly) {
  const parts = [];
  const lim = Math.min(lines.length, startIdx + 40);
  const cmtState = { inBlockComment: false };
  let headerEndLine = startIdx + 1;
  let parenDepth = 0;
  let sawBrace = false;
  for (let i = startIdx; i < lim; i++) {
    if (i > startIdx && !cmtState.inBlockComment && parenDepth === 0) {
      const rawTrim = lines[i].trimStart();
      if (/^@end\b/.test(rawTrim) || /^[-+]\s*(?:\(|[A-Za-z_])/.test(rawTrim)) {
        break;
      }
    }
    const { clean, semiIdx, braceIdx } = stripObjCHeaderLine(lines[i], cmtState);
    if (semiIdx >= 0 && (braceIdx < 0 || semiIdx < braceIdx)) {
      if (!declOnly) return null;
      parts.push(clean.slice(0, semiIdx));
      headerEndLine = i + 1;
      break;
    }
    if (braceIdx >= 0) {
      if (declOnly) return null;
      parts.push(clean.slice(0, braceIdx));
      headerEndLine = i + 1;
      sawBrace = true;
      break;
    }
    parts.push(clean);
    parenDepth = updateParenDepth(clean, parenDepth);
    if (clean.trim()) headerEndLine = i + 1;
  }
  const selector = parseObjCSelector(parts.join(" "));
  return selector ? { selector, headerEndLine, sawBrace } : null;
}
function extractObjCSymbols(lines) {
  const syms = [];
  const spans = [];
  const st = { inBlockComment: false, templateExprStack: [], inBacktick: false };
  const containerRe = /^\s*@(interface|implementation|protocol)\s+([A-Za-z_]\w*)(?:\s*<[^>;{}]*>)?(?:\s*\(\s*([A-Za-z_]\w*)?\s*\))?/;
  let active = null;
  let preprocCont = false;
  for (let i = 0; i < lines.length; i++) {
    const ln = i + 1;
    const line = lines[i];
    if (preprocCont || !st.inBlockComment && line.trimStart().startsWith("#")) {
      preprocCont = line.trimEnd().endsWith("\\");
      continue;
    }
    const lineCmtState = { inBlockComment: st.inBlockComment };
    const { clean } = stripObjCHeaderLine(line, lineCmtState);
    const scan = scanBracesOnLine(line, st, "c");
    const trimmed = clean.trim();
    if (!trimmed) continue;
    if (active && /^@end\b/.test(trimmed)) {
      active.entry.endLine = ln;
      spans.push([active.entry.startLine, ln]);
      active = null;
      continue;
    }
    if (!active) {
      const m = containerRe.exec(trimmed);
      if (m && m[1] && m[2]) {
        const after = trimmed.slice(m[0].length).trim();
        if (m[1] === "protocol" && (after.startsWith(";") || after.startsWith(","))) continue;
        const entry = {
          kind: m[1],
          name: m[3] !== void 0 ? `${m[2]}(${m[3]})` : m[2],
          startLine: ln,
          endLine: ln,
          depth: 0
        };
        syms.push(entry);
        active = {
          entry,
          declOnly: m[1] !== "implementation",
          braces: Math.max(0, scan.open - scan.close),
          skipTo: -1
        };
      }
      continue;
    }
    if (ln <= active.skipTo) continue;
    if (active.braces === 0 && /^[-+]\s*(?:\(|[A-Za-z_])/.test(trimmed)) {
      const hdr = collectObjCMethodHeader(lines, i, active.declOnly);
      if (hdr) {
        const endLine = active.declOnly || !hdr.sawBrace ? hdr.headerEndLine : findBraceBlockEnd(lines, i, "c");
        syms.push({ kind: "method", name: hdr.selector, startLine: ln, endLine, depth: 1 });
        active.skipTo = endLine;
        continue;
      }
    }
    active.braces = Math.max(0, active.braces + scan.open - scan.close);
  }
  if (active) {
    active.entry.endLine = lines.length;
    spans.push([active.entry.startLine, lines.length]);
  }
  let cLines = lines;
  if (spans.length > 0) {
    cLines = lines.slice();
    for (const [s, e] of spans) for (let k = s - 1; k < e && k < cLines.length; k++) cLines[k] = "";
  }
  return [...syms, ...extractCLikeSymbols(cLines, "c-cpp")].sort(
    (a, b) => a.startLine - b.startLine || a.depth - b.depth
  );
}
function luaLongOpen(line, pos) {
  if (line[pos] !== "[") return null;
  let k = pos + 1;
  const maxK = Math.min(line.length, pos + 17);
  while (k < maxK && line[k] === "=") k++;
  return line[k] === "[" ? [`]${"=".repeat(k - pos - 1)}]`, k + 1] : null;
}
function extractLuaSymbols(lines) {
  const symbols = [];
  let longClose = null;
  const stack = [];
  let fnDepth = 0;
  const fnRe = /^(?:local\s+)?function\s+([A-Za-z_]\w*(?:[.:][A-Za-z_]\w*)*)\s*\(/;
  const assignRe = /^(?:local\s+)?([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s*=\s*function\s*\(/;
  for (let i = 0; i < lines.length; i++) {
    const ln = i + 1;
    const line = lines[i];
    let code = "";
    for (let p = 0; p < line.length; ) {
      if (longClose !== null) {
        const idx = line.indexOf(longClose, p);
        if (idx < 0) break;
        p = idx + longClose.length;
        longClose = null;
        code += " ";
        continue;
      }
      const ch = line[p];
      if (ch === "-" && line[p + 1] === "-") {
        const lb = luaLongOpen(line, p + 2);
        if (!lb) break;
        [longClose, p] = lb;
      } else if (ch === '"' || ch === "'") {
        p++;
        while (p < line.length) {
          if (line[p] === "\\") p += 2;
          else if (line[p++] === ch) break;
        }
        code += '""';
      } else {
        const lb = luaLongOpen(line, p);
        if (lb) {
          [longClose, p] = lb;
          code += '""';
        } else {
          code += ch;
          p++;
        }
      }
    }
    const trimmed = code.trim();
    if (!trimmed) continue;
    let named = null;
    const name = fnRe.exec(trimmed)?.[1] ?? assignRe.exec(trimmed)?.[1];
    if (name) {
      named = {
        kind: name.includes(":") ? "method" : "function",
        name,
        startLine: ln,
        endLine: ln,
        depth: Math.min(2, fnDepth)
      };
      symbols.push(named);
    }
    let prev = "";
    let attached = false;
    for (let t = 0; t < code.length; ) {
      if (!/[A-Za-z_]/.test(code[t])) {
        if (!/\s/.test(code[t])) prev = code[t];
        t++;
        continue;
      }
      const st = t;
      while (t < code.length && /\w/.test(code[t])) t++;
      const w = code.slice(st, t);
      if (prev !== "." && prev !== ":") {
        if (w === "function") {
          stack.push(named && !attached ? (attached = true, { kind: "fn", sym: named }) : { kind: "fn" });
          fnDepth++;
        } else if (w === "if") stack.push({ kind: "blk" });
        else if (w === "for" || w === "while") {
          stack.push({ kind: "blk", awaitDo: true });
        } else if (w === "do") {
          const top = stack[stack.length - 1];
          if (top?.kind === "blk" && top.awaitDo) top.awaitDo = false;
          else stack.push({ kind: "blk" });
        } else if (w === "repeat") stack.push({ kind: "rep" });
        else if (w === "until") {
          for (let s = stack.length - 1; s >= 0; s--) {
            if (stack[s].kind === "rep") {
              stack.splice(s, 1);
              break;
            }
          }
        } else if (w === "end") {
          const top = stack.pop();
          if (top?.kind === "fn") {
            fnDepth = Math.max(0, fnDepth - 1);
            if (top.sym) top.sym.endLine = ln;
          }
        }
      }
      prev = w;
    }
  }
  for (const f of stack) if (f.sym) f.sym.endLine = lines.length;
  return symbols;
}
var MAKE_SPECIAL_RE = /^\.(?:PHONY|SUFFIXES|DEFAULT|PRECIOUS|INTERMEDIATE|SECONDARY|SECONDEXPANSION|DELETE_ON_ERROR|IGNORE|LOW_RESOLUTION_TIME|SILENT|EXPORT_ALL_VARIABLES|NOTPARALLEL|ONESHELL|POSIX|NOEXPORT|MAKE)$/;
function hasBalancedMakeDelims(s) {
  let p = 0;
  let b = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "(") p++;
    else if (s[i] === ")" && --p < 0) return false;
    else if (s[i] === "{") b++;
    else if (s[i] === "}" && --b < 0) return false;
  }
  return p === 0 && b === 0;
}
function extractMakefileSymbols(lines) {
  const symbols = [];
  const defineRe = /^\s*(?:export\s+|override\s+)*define\s+([A-Za-z0-9_.-]+)/;
  const assignRe = /^\s*(?:export\s+|override\s+|private\s+)*[A-Za-z0-9_.-]+\s*(?:\+|::?:?|\?|!)?=/;
  const lhsRe = /^[A-Za-z0-9_./$(){}%-]+(?:[ \t]+[A-Za-z0-9_./$(){}%-]+)*$/;
  const skipBlankOrHash = (idx) => {
    while (idx < lines.length && (!lines[idx].trim() || lines[idx].trimStart().startsWith("#"))) idx++;
    return idx;
  };
  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || line.startsWith("	")) {
      i++;
      continue;
    }
    const dm = defineRe.exec(line);
    if (dm && dm[1]) {
      let j = i + 1;
      while (j < lines.length && !/^\s*endef\b/.test(lines[j])) j++;
      symbols.push({ kind: "macro", name: dm[1], startLine: i + 1, endLine: j < lines.length ? j + 1 : i + 1, depth: 0 });
      i = j < lines.length ? j + 1 : i + 1;
      continue;
    }
    if (/^(?:vpath|-?s?include)\s/.test(trimmed)) {
      while (i < lines.length && lines[i].trimEnd().endsWith("\\")) i++;
      i++;
      continue;
    }
    if (assignRe.test(line)) {
      while (i < lines.length && lines[i].trimEnd().endsWith("\\")) i++;
      i++;
      continue;
    }
    const colon = line.indexOf(":");
    if (colon > 0 && !line.startsWith(" ")) {
      const isDoubleColon = line[colon + 1] === ":";
      const afterSepIdx = colon + (isDoubleColon ? 2 : 1);
      if (line[afterSepIdx] !== "=" && line[afterSepIdx] !== ":") {
        const lhs = line.slice(0, colon).trimEnd();
        const rhs = line.slice(afterSepIdx);
        if (lhs && lhsRe.test(lhs) && hasBalancedMakeDelims(lhs) && !assignRe.test(rhs)) {
          const name = lhs.replace(/[ \t]+/g, " ");
          let j = i;
          while (j < lines.length && lines[j].trimEnd().endsWith("\\")) j++;
          if (MAKE_SPECIAL_RE.test(name.split(" ")[0])) {
            i = j + 1;
            continue;
          }
          const startLine = i + 1;
          let endLine = Math.min(lines.length, ++j);
          while (j < lines.length) {
            if (lines[j].startsWith("	")) {
              while (j + 1 < lines.length && lines[j].trimEnd().endsWith("\\")) j++;
              endLine = Math.min(lines.length, ++j);
              continue;
            }
            const next = skipBlankOrHash(j);
            if (next > j && next < lines.length && lines[next].startsWith("	")) {
              j = next;
              continue;
            }
            break;
          }
          symbols.push({ kind: "target", name, startLine, endLine, depth: 0 });
          i = j;
          continue;
        }
      }
    }
    i++;
  }
  return symbols;
}

// src/tools/outliners/ts-js.ts
function skipBalancedTypeParams(lines, startLineIdx, startCol, maxLines = 6) {
  const firstLine = lines[startLineIdx] ?? "";
  let i = startCol;
  while (i < firstLine.length && /\s/.test(firstLine[i])) i++;
  if (firstLine[i] !== "<") {
    return { lineIdx: startLineIdx, col: i };
  }
  let angleDepth = 0;
  let parenDepth = 0;
  let quote = null;
  const limitLine = Math.min(lines.length - 1, startLineIdx + maxLines);
  for (let ln = startLineIdx; ln <= limitLine; ln++) {
    const text = lines[ln] ?? "";
    const fromCol = ln === startLineIdx ? i : 0;
    for (let c = fromCol; c < text.length; c++) {
      const ch = text[c];
      const prev = c > 0 ? text[c - 1] : "";
      if (quote) {
        if (ch === "\\") {
          c++;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "`") {
        quote = ch;
        continue;
      }
      if (ch === "/" && text[c + 1] === "/") break;
      if (ch === "(") {
        parenDepth++;
      } else if (ch === ")") {
        parenDepth = Math.max(0, parenDepth - 1);
      } else if (ch === "<") {
        angleDepth++;
      } else if (ch === ">" && prev !== "=") {
        angleDepth--;
        if (angleDepth === 0 && parenDepth === 0) {
          return { lineIdx: ln, col: c + 1 };
        }
      }
    }
  }
  return null;
}
function findTypeAliasEqualsPos(lines, startIdx) {
  const firstLine = lines[startIdx] ?? "";
  const headMatch = /^(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)/.exec(
    firstLine
  );
  if (!headMatch) return null;
  const afterGenerics = skipBalancedTypeParams(
    lines,
    startIdx,
    headMatch[0].length
  );
  if (!afterGenerics) return null;
  const limitLine = Math.min(lines.length - 1, afterGenerics.lineIdx + 2);
  for (let ln = afterGenerics.lineIdx; ln <= limitLine; ln++) {
    const text = lines[ln] ?? "";
    let col = ln === afterGenerics.lineIdx ? afterGenerics.col : 0;
    while (col < text.length && /\s/.test(text[col])) col++;
    if (col < text.length) {
      if (text[col] === "=" && text[col + 1] !== ">") {
        return { lineIdx: ln, col };
      }
      return null;
    }
  }
  return null;
}
function findTypeAliasEnd(lines, startIdx) {
  const eqPos = findTypeAliasEqualsPos(lines, startIdx);
  const eqLineIdx = eqPos ? eqPos.lineIdx : startIdx;
  const eqLine = lines[eqLineIdx] ?? "";
  const rhs = eqPos ? eqLine.slice(eqPos.col + 1) : eqLine;
  const state = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false,
    parenDepth: 0
  };
  const firstScan = scanBracesOnLine(rhs, state, "js");
  if (firstScan.open > firstScan.close) {
    return findBraceBlockEnd(lines, eqLineIdx, "js");
  }
  if (firstScan.endsWithSemi && firstScan.openParen <= firstScan.closeParen) {
    return eqLineIdx + 1;
  }
  let endIdx = eqLineIdx;
  let parenBal = firstScan.openParen - firstScan.closeParen;
  let prevLast = firstScan.lastCodeChar;
  const maxScan = Math.min(lines.length - 1, startIdx + 40);
  while (endIdx < maxScan) {
    const nextLine = lines[endIdx + 1] ?? "";
    const nextTrim = nextLine.trim();
    if (!nextTrim) break;
    const isContinuation = parenBal > 0 || prevLast === "=" || prevLast === "|" || prevLast === "&" || prevLast === "?" || prevLast === ":" || /^[ \t]+(?:[|&?:]|\w+\s*\?*:)/.test(nextLine);
    if (!isContinuation) break;
    endIdx++;
    const scan = scanBracesOnLine(nextLine, state, "js");
    if (scan.open > scan.close) {
      return findBraceBlockEnd(lines, endIdx, "js");
    }
    parenBal += scan.openParen - scan.closeParen;
    prevLast = scan.lastCodeChar;
    if (scan.endsWithSemi && parenBal <= 0) break;
  }
  return endIdx + 1;
}
function findParenCallEnd(lines, startIdx) {
  const state = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false,
    parenDepth: 0
  };
  let seenParen = false;
  const maxScan = Math.min(lines.length, startIdx + 2e3);
  for (let i = startIdx; i < maxScan; i++) {
    const { openParen } = scanBracesOnLine(lines[i], state, "js");
    if (openParen > 0) seenParen = true;
    if (seenParen && (state.parenDepth ?? 0) <= 0) {
      return i + 1;
    }
  }
  return startIdx + 1;
}
function findJsBalancedExprEnd(lines, fromLineIdx, fromCol = 0) {
  const state = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false,
    parenDepth: 0
  };
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let seenOpen = false;
  const maxScan = Math.min(lines.length, fromLineIdx + 2e3);
  for (let i = fromLineIdx; i < maxScan; i++) {
    const slice = i === fromLineIdx ? lines[i].slice(fromCol) : lines[i];
    const scan = scanBracesOnLine(slice, state, "js");
    if (scan.open > 0 || scan.openParen > 0 || scan.openBracket > 0) {
      seenOpen = true;
    }
    braceDepth += scan.open - scan.close;
    parenDepth += scan.openParen - scan.closeParen;
    bracketDepth += scan.openBracket - scan.closeBracket;
    if (seenOpen && braceDepth <= 0 && parenDepth <= 0 && bracketDepth <= 0) {
      return i + 1;
    }
  }
  return seenOpen ? Math.min(lines.length, maxScan) : fromLineIdx + 1;
}
function findConstAssignEq(line) {
  const m = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\b/.exec(line);
  if (!m || !m[1]) return null;
  let angle = 0;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  let quote = null;
  for (let k = m[0].length; k < line.length; k++) {
    const ch = line[k];
    const prev = k > 0 ? line[k - 1] : "";
    if (quote) {
      if (ch === "\\") {
        k++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "/" && line[k + 1] === "/") break;
    if (ch === "(") paren++;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    else if (ch === "{") brace++;
    else if (ch === "}") brace = Math.max(0, brace - 1);
    else if (ch === "[") bracket++;
    else if (ch === "]") bracket = Math.max(0, bracket - 1);
    else if (ch === "<") angle++;
    else if (ch === ">" && prev !== "=" && angle > 0) angle--;
    else if (ch === "=" && prev !== "=" && prev !== "!" && line[k + 1] !== "=" && line[k + 1] !== ">" && angle === 0 && paren === 0 && brace === 0 && bracket === 0) {
      return { name: m[1], eqCol: k };
    }
  }
  return null;
}
var TS_COMPONENT_WRAPPER_RE = /^(?:(?:React\s*\.\s*)?(?:memo|forwardRef|lazy)|defineComponent|defineAsyncComponent|observer)\b/;
var TS_STATE_CONFIG_WRAPPER_RE = /^(?:(?:React\s*\.\s*)?createContext|defineStore|createStore|defineConfig|createSlice|createAsyncThunk)\b/;
function matchWrapperCallEnd(lines, lineIdx, colAfterWrapper) {
  const afterGen = skipBalancedTypeParams(lines, lineIdx, colAfterWrapper, 8);
  if (!afterGen) return null;
  for (let ln = afterGen.lineIdx; ln <= Math.min(lines.length - 1, afterGen.lineIdx + 2); ln++) {
    const text = lines[ln] ?? "";
    let c = ln === afterGen.lineIdx ? afterGen.col : 0;
    while (c < text.length && /\s/.test(text[c])) c++;
    if (c < text.length) {
      return text[c] === "(" ? findJsBalancedExprEnd(lines, ln, c) : null;
    }
  }
  return null;
}
function hasArrowOrBraceWithin(lines, startIdx, maxLookahead = 12) {
  const state = { inBlockComment: false, templateExprStack: [], inBacktick: false };
  let parenDepth = 0;
  let seenParen = false;
  let hasArrow = false;
  const end = Math.min(lines.length, startIdx + maxLookahead);
  for (let i = startIdx; i < end; i++) {
    const line = lines[i];
    const { open, openParen, closeParen, endsWithSemi } = scanBracesOnLine(line, state, "js");
    if (openParen > 0) seenParen = true;
    parenDepth += openParen - closeParen;
    if (line.includes("=>")) hasArrow = true;
    if (open > 0 && (!seenParen || parenDepth <= 0)) {
      return { hasArrow, hasBrace: true };
    }
    if (seenParen && parenDepth <= 0 && endsWithSemi) {
      return { hasArrow, hasBrace: false };
    }
  }
  return { hasArrow, hasBrace: false };
}
function extractTsJsSymbols(lines) {
  const symbols = [];
  const patterns = [
    {
      re: /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
      kind: "class",
      nameGroup: 1
    },
    {
      re: /^(?:export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/,
      kind: "interface",
      nameGroup: 1
    },
    {
      re: /^(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/,
      kind: "enum",
      nameGroup: 1
    },
    {
      re: /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/,
      kind: "function",
      nameGroup: 1
    },
    {
      re: /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/,
      kind: "function",
      nameGroup: 1
    }
  ];
  const multilineArrowStartRe = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?\(/;
  const typeHeaderRe = /^(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)/;
  const classMemberStartRe = /^([ \t]{1,6})(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set)\s+)*(\*\s*)?(#?[A-Za-z_$][\w$]*)/;
  const controlKeywords = /* @__PURE__ */ new Set([
    "if",
    "for",
    "while",
    "switch",
    "catch",
    "else",
    "try",
    "return",
    "new",
    "throw",
    "await",
    "super",
    "typeof",
    "delete"
  ]);
  const routeRegisterRe = /^[ \t]{1,6}(?:app|router|server|fastify)\.(get|post|put|patch|delete|all|route)\s*(?:<[^>]*>)?\s*\(\s*['"`]([^'"`]+)['"`]/;
  const testSuiteRe = /^(?:describe|suite)(?:\.(?:only|skip))?\s*\(\s*['"`]([^'"`]+)['"`]/;
  const testCaseRe = /^[ \t]{0,4}(?:it|test)(?:\.(?:only|skip))?\s*\(\s*['"`]([^'"`]+)['"`]/;
  let currentClassEnd = -1;
  let currentClassIndent = -1;
  let currentFnEnd = -1;
  let currentSuiteEnd = -1;
  const commentState = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const wasInComment = commentState.inBlockComment;
    const wasInBacktick = commentState.inBacktick;
    scanBracesOnLine(line, commentState, "js");
    if (wasInComment || wasInBacktick) continue;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed === "*" || trimmed.startsWith("*/") || /^\*\s+(?![#A-Za-z_$][\w$]*\s*(?:<|\())/.test(trimmed)) {
      continue;
    }
    let matchedTop = false;
    if (!line.startsWith(" ") && !line.startsWith("	")) {
      for (const p of patterns) {
        const m = p.re.exec(line);
        if (m && m[p.nameGroup]) {
          const endLine = p.kind === "type" ? findTypeAliasEnd(lines, i) : findBraceBlockEnd(lines, i, "js");
          symbols.push({
            kind: p.kind,
            name: m[p.nameGroup],
            startLine: i + 1,
            endLine,
            depth: 0
          });
          if (p.kind === "class") {
            currentClassEnd = endLine;
            currentClassIndent = -1;
          } else if (p.kind === "function" && endLine - (i + 1) >= 40) {
            currentFnEnd = endLine;
          }
          matchedTop = true;
          break;
        }
      }
      if (!matchedTop) {
        const mtp = typeHeaderRe.exec(line);
        if (mtp && mtp[1] && findTypeAliasEqualsPos(lines, i) !== null) {
          const endLine = findTypeAliasEnd(lines, i);
          symbols.push({
            kind: "type",
            name: mtp[1],
            startLine: i + 1,
            endLine,
            depth: 0
          });
          matchedTop = true;
        }
      }
      if (!matchedTop) {
        const ma = multilineArrowStartRe.exec(line);
        if (ma && ma[1]) {
          const { hasArrow } = hasArrowOrBraceWithin(lines, i, 12);
          if (hasArrow) {
            const endLine = findBraceBlockEnd(lines, i, "js");
            symbols.push({
              kind: "function",
              name: ma[1],
              startLine: i + 1,
              endLine,
              depth: 0
            });
            if (endLine - (i + 1) >= 40) {
              currentFnEnd = endLine;
            }
            matchedTop = true;
          }
        }
      }
      if (!matchedTop) {
        const assign = findConstAssignEq(line);
        if (assign) {
          let rhsLineIdx = i;
          let rhsCol = assign.eqCol + 1;
          while (rhsCol < line.length && /\s/.test(line[rhsCol])) rhsCol++;
          if (rhsCol >= line.length && i + 1 < lines.length) {
            rhsLineIdx = i + 1;
            const nextL = lines[rhsLineIdx];
            rhsCol = 0;
            while (rhsCol < nextL.length && /\s/.test(nextL[rhsCol])) rhsCol++;
          }
          const rhsSlice = (lines[rhsLineIdx] ?? "").slice(rhsCol);
          const compMatch = TS_COMPONENT_WRAPPER_RE.exec(rhsSlice);
          const stateMatch = !compMatch ? TS_STATE_CONFIG_WRAPPER_RE.exec(rhsSlice) : null;
          const wrapperMatch = compMatch ?? stateMatch;
          if (wrapperMatch) {
            const endLine = matchWrapperCallEnd(
              lines,
              rhsLineIdx,
              rhsCol + wrapperMatch[0].length
            );
            if (endLine !== null) {
              symbols.push({
                kind: compMatch ? "component" : "const",
                name: assign.name,
                startLine: i + 1,
                endLine,
                depth: 0
              });
              if (endLine - (i + 1) >= 40) {
                currentFnEnd = endLine;
              }
              matchedTop = true;
            }
          }
        }
      }
      if (!matchedTop && /^export\s+default\b/.test(line)) {
        const prefixMatch = /^export\s+default\s+/.exec(line);
        if (prefixMatch) {
          const restCol = prefixMatch[0].length;
          const rest = line.slice(restCol);
          if (/^(?:async\s+)?function\*?\s*\(/.test(rest)) {
            const endLine = findBraceBlockEnd(lines, i, "js");
            symbols.push({
              kind: "function",
              name: "default",
              startLine: i + 1,
              endLine,
              depth: 0
            });
            matchedTop = true;
          } else if (/^(?:abstract\s+)?class\b/.test(rest)) {
            const endLine = findBraceBlockEnd(lines, i, "js");
            symbols.push({
              kind: "class",
              name: "default",
              startLine: i + 1,
              endLine,
              depth: 0
            });
            currentClassEnd = endLine;
            currentClassIndent = -1;
            matchedTop = true;
          } else if (/^(?:async\s+)?(?:\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/.test(rest) || /^(?:async\s+)?\(/.test(rest) && hasArrowOrBraceWithin(lines, i, 12).hasArrow) {
            const endLine = findBraceBlockEnd(lines, i, "js");
            symbols.push({
              kind: "function",
              name: "default",
              startLine: i + 1,
              endLine,
              depth: 0
            });
            matchedTop = true;
          } else if (rest.startsWith("{") || rest.startsWith("[")) {
            const endLine = findJsBalancedExprEnd(lines, i, restCol);
            symbols.push({
              kind: "export",
              name: "default",
              startLine: i + 1,
              endLine,
              depth: 0
            });
            matchedTop = true;
          } else {
            const compWrap = TS_COMPONENT_WRAPPER_RE.exec(rest);
            const anyCallWrap = /^([A-Za-z_$][\w$.]*)/.exec(rest);
            if (compWrap) {
              const endLine = matchWrapperCallEnd(lines, i, restCol + compWrap[0].length);
              if (endLine !== null) {
                symbols.push({
                  kind: "component",
                  name: "default",
                  startLine: i + 1,
                  endLine,
                  depth: 0
                });
                matchedTop = true;
              }
            } else if (anyCallWrap && anyCallWrap[1]) {
              const endLine = matchWrapperCallEnd(lines, i, restCol + anyCallWrap[0].length);
              if (endLine !== null) {
                symbols.push({
                  kind: "export",
                  name: "default",
                  startLine: i + 1,
                  endLine,
                  depth: 0
                });
                matchedTop = true;
              }
            }
          }
        }
      }
      if (!matchedTop) {
        const ms = testSuiteRe.exec(line);
        if (ms && ms[1]) {
          const endLine = findParenCallEnd(lines, i);
          symbols.push({
            kind: "suite",
            name: ms[1].slice(0, 64),
            startLine: i + 1,
            endLine,
            depth: 0
          });
          currentSuiteEnd = endLine;
          matchedTop = true;
        }
      }
    }
    if (!matchedTop && i + 1 <= currentClassEnd) {
      const mm = classMemberStartRe.exec(line);
      const indentRaw = mm?.[1];
      const memberName = mm?.[3];
      if (indentRaw && memberName && !controlKeywords.has(memberName)) {
        const indentWidth = indentRaw.replace(/\t/g, "  ").length;
        const afterGen = skipBalancedTypeParams(lines, i, mm[0].length, 4);
        const tailOnLine = afterGen && afterGen.lineIdx === i ? line.slice(afterGen.col).trimStart() : afterGen ? (lines[afterGen.lineIdx] ?? "").slice(afterGen.col).trimStart() : "";
        const isMethodCallSig = tailOnLine.startsWith("(");
        const restAfterName = line.slice(mm[0].length);
        const isArrowProp = !mm[2] && /^\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\(|[A-Za-z_$][\w$]*\s*=>)/.test(
          restAfterName
        );
        if (isMethodCallSig || isArrowProp) {
          if (currentClassIndent === -1) {
            currentClassIndent = indentWidth;
          }
          if (indentWidth === currentClassIndent) {
            const probe = hasArrowOrBraceWithin(
              lines,
              afterGen ? afterGen.lineIdx : i,
              10
            );
            if (isMethodCallSig ? probe.hasBrace : probe.hasArrow) {
              const endLine = findBraceBlockEnd(lines, i, "js");
              symbols.push({
                kind: "method",
                name: memberName,
                startLine: i + 1,
                endLine,
                depth: 1
              });
            }
          }
        }
      }
    } else if (!matchedTop && i + 1 <= currentFnEnd) {
      const mr = routeRegisterRe.exec(line);
      if (mr && mr[1] && mr[2]) {
        const endLine = findParenCallEnd(lines, i);
        symbols.push({
          kind: "route",
          name: `${mr[1].toUpperCase()} ${mr[2]}`,
          startLine: i + 1,
          endLine,
          depth: 1
        });
      }
    } else if (!matchedTop) {
      const mt = testCaseRe.exec(line);
      if (mt && mt[1]) {
        const endLine = findParenCallEnd(lines, i);
        symbols.push({
          kind: "test",
          name: mt[1].slice(0, 64),
          startLine: i + 1,
          endLine,
          depth: i + 1 <= currentSuiteEnd ? 1 : 0
        });
      }
    }
  }
  return symbols;
}

// src/tools/outliners/markup-sfc.ts
function extractCssSymbols(lines, compactOnly = false) {
  const symbols = [];
  const state = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false
  };
  let braceDepth = 0;
  const atRuleRe = /^@(layer|media|keyframes|supports|container|font-face|theme)\b([^{;]*)/i;
  const tokenBlockRe = /^(:root\b|html(?:\[[^\]]+\]|\.[A-Za-z_-][\w-]*)?(?=\s|[,{])|\[data-theme[^\]]*\]|body\b)[^{;]*\{/;
  const sectionCommentRe = /^\/\*\s*[=\-*#]*\s*([^*/=][^*/]{1,70}?)\s*[=\-*#]*\s*\*\/$/;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    const wasInComment = state.inBlockComment;
    if (!wasInComment && braceDepth === 0 && trimmed) {
      const cm = sectionCommentRe.exec(trimmed);
      if (cm && cm[1] && /[A-Za-z0-9\u4e00-\u9fff]/.test(cm[1])) {
        symbols.push({
          kind: "section",
          name: cm[1].trim().slice(0, 64),
          startLine: i + 1,
          endLine: i + 1,
          depth: 0
        });
      } else {
        const am = atRuleRe.exec(trimmed);
        if (am && am[1]) {
          const endLine = trimmed.includes("{") ? findBraceBlockEnd(lines, i, "css") : i + 1;
          const rest = (am[2] ?? "").trim().replace(/\s+/g, " ").slice(0, 56);
          symbols.push({
            kind: `@${am[1].toLowerCase()}`,
            name: rest || `@${am[1].toLowerCase()}`,
            startLine: i + 1,
            endLine,
            depth: 0
          });
        } else {
          const tm = tokenBlockRe.exec(trimmed);
          if (tm && tm[1]) {
            const endLine = findBraceBlockEnd(lines, i, "css");
            const header = trimmed.slice(0, trimmed.indexOf("{")).trim().replace(/\s+/g, " ").slice(0, 60);
            symbols.push({
              kind: "tokens",
              name: header || tm[1],
              startLine: i + 1,
              endLine,
              depth: 0
            });
          }
        }
      }
    }
    const { open, close } = scanBracesOnLine(line, state, "css");
    braceDepth = Math.max(0, braceDepth + open - close);
  }
  if (!compactOnly && symbols.length < 10) {
    const fallbackState = {
      inBlockComment: false,
      templateExprStack: [],
      inBacktick: false
    };
    let d = 0;
    let lastAddedLine = -999;
    const seen = new Set(symbols.map((s) => s.startLine));
    for (let i = 0; i < lines.length && symbols.length < 40; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      const wasInComment = fallbackState.inBlockComment;
      if (!wasInComment && d === 0 && !seen.has(i + 1) && i - lastAddedLine >= 10 && /^[.#\[a-zA-Z*:]/.test(trimmed) && trimmed.includes("{") && !trimmed.startsWith("@")) {
        const sel = trimmed.slice(0, trimmed.indexOf("{")).trim().replace(/\s+/g, " ").slice(0, 60);
        if (sel) {
          const endLine = findBraceBlockEnd(lines, i, "css");
          symbols.push({
            kind: "rule",
            name: sel,
            startLine: i + 1,
            endLine,
            depth: 0
          });
          lastAddedLine = i;
        }
      }
      const { open, close } = scanBracesOnLine(line, fallbackState, "css");
      d = Math.max(0, d + open - close);
    }
    symbols.sort((a, b) => a.startLine - b.startLine);
  }
  return symbols;
}
var HTML_VOID_ELEMENTS = new Set(
  "area base br col embed hr img input link meta param source track wbr".split(" ")
);
var HTML_RAW_SKIP_TAGS = new Set("textarea title xmp noembed noframes".split(" "));
var HTML_SEMANTIC_TAGS = new Set(
  "head body header nav main aside section article footer form dialog template".split(" ")
);
var HTML_CONTAINER_TAGS = new Set("div ul ol table fieldset details".split(" "));
var COMPONENT_LANDMARK_RE = /^(?:[A-Z][A-Za-z0-9]*\.)?(?:[A-Z][A-Za-z0-9]*)?(?:Modal|Drawer|Dialog|Panel|Tabs?|View|Page|Form)$/;
var MAX_HTML_DEPTH = 2;
var MAX_TAG_HEADER_SCAN = 8192;
function leadingWhitespaceCols(line, tabWidth = 4) {
  let cols = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === " ") cols += 1;
    else if (ch === "	") cols += tabWidth;
    else break;
  }
  return cols;
}
function stripLeadingCols(line, colsToStrip, tabWidth = 4) {
  if (colsToStrip <= 0) return line;
  let cols = 0;
  let idx = 0;
  while (idx < line.length && cols < colsToStrip) {
    const ch = line[idx];
    if (ch === " ") {
      cols += 1;
      idx++;
    } else if (ch === "	") {
      cols += tabWidth;
      idx++;
    } else {
      break;
    }
  }
  if (cols > colsToStrip) {
    return " ".repeat(cols - colsToStrip) + line.slice(idx);
  }
  return line.slice(idx);
}
function dedentBlockLines(lines, skipFirstLineForIndent = false) {
  const startIdx = skipFirstLineForIndent ? 1 : 0;
  let firstNonEmptyIndent = -1;
  let minPosCols = Infinity;
  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const cols = leadingWhitespaceCols(line);
    if (firstNonEmptyIndent === -1) firstNonEmptyIndent = cols;
    if (cols > 0 && cols < minPosCols) minPosCols = cols;
  }
  if (firstNonEmptyIndent <= 0 || !Number.isFinite(minPosCols) || minPosCols <= 0) {
    return lines;
  }
  return lines.map((line, idx) => {
    if (idx < startIdx || !line.trim()) return line;
    return stripLeadingCols(line, minPosCols);
  });
}
function findMatchingBrace2(text, start, maxLookahead = 2e3) {
  const limit = Math.min(text.length, start + maxLookahead);
  let depth = 0;
  let quote = null;
  let escape = false;
  for (let i = start; i < limit; i++) {
    const ch = text[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (quote) {
      if (ch === "\\") {
        escape = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}
function findClosingMustache(text, start, maxLookahead = 2e3) {
  const limit = Math.min(text.length, start + maxLookahead);
  let quote = null;
  let escape = false;
  for (let i = start + 2; i + 1 < limit; i++) {
    const ch = text[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (quote) {
      if (ch === "\\") {
        escape = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    } else if (ch === "}" && text[i + 1] === "}") {
      return i;
    }
  }
  return -1;
}
function parseHtmlAttrs(attrText) {
  const attrs = /* @__PURE__ */ new Map();
  let vueSlot;
  let i = 0;
  const len = attrText.length;
  while (i < len) {
    while (i < len && /[\s/]/.test(attrText[i])) i++;
    if (i >= len) break;
    const nameStart = i;
    while (i < len && !/[\s=/>"'`]/.test(attrText[i])) i++;
    const rawName = attrText.slice(nameStart, i);
    if (!rawName) {
      i++;
      continue;
    }
    const lowerName = rawName.toLowerCase();
    if (!vueSlot && rawName.startsWith("#") && rawName.length > 1) {
      vueSlot = rawName.slice(1);
    } else if (!vueSlot && lowerName.startsWith("v-slot:") && rawName.length > 7) {
      vueSlot = rawName.slice(7);
    }
    while (i < len && /\s/.test(attrText[i])) i++;
    let value = "";
    if (i < len && attrText[i] === "=") {
      i++;
      while (i < len && /\s/.test(attrText[i])) i++;
      if (i < len) {
        const ch = attrText[i];
        if (ch === '"' || ch === "'") {
          const quote = ch;
          i++;
          const valStart = i;
          while (i < len && attrText[i] !== quote) i++;
          value = attrText.slice(valStart, i);
          if (i < len) i++;
        } else if (ch === "{") {
          const endBrace = findMatchingBrace2(attrText, i);
          if (endBrace >= 0) {
            value = attrText.slice(i, endBrace + 1);
            i = endBrace + 1;
          } else {
            const valStart = i;
            while (i < len && !/[\s/>]/.test(attrText[i])) i++;
            value = attrText.slice(valStart, i);
          }
        } else {
          const valStart = i;
          while (i < len && !/[\s/>]/.test(attrText[i])) i++;
          value = attrText.slice(valStart, i);
        }
      }
    }
    if (!attrs.has(lowerName)) {
      attrs.set(lowerName, value);
    }
  }
  return { attrs, vueSlot };
}
function normalizeInlineAttr(value, maxChars) {
  if (!value) return "";
  const compact = value.replace(/\s+/g, " ").trim();
  return compact ? sliceSafeChars(compact, maxChars) : "";
}
function formatHtmlTagLabel(displayTag, lowerTag, rawAttrs, parsed) {
  if (lowerTag === "script" || lowerTag === "style") {
    const compact = normalizeInlineAttr(rawAttrs, 40);
    return compact ? `<${lowerTag} ${compact}>` : `<${lowerTag}>`;
  }
  const idVal = normalizeInlineAttr(parsed.attrs.get("id"), 36);
  if (idVal) {
    return `<${displayTag} #${idVal}>`;
  }
  const testIdVal = normalizeInlineAttr(parsed.attrs.get("data-testid"), 36);
  if (testIdVal) {
    return `<${displayTag} data-testid="${testIdVal}">`;
  }
  const roleVal = normalizeInlineAttr(parsed.attrs.get("role"), 36);
  if (roleVal) {
    return `<${displayTag} role="${roleVal}">`;
  }
  const slotVal = normalizeInlineAttr(parsed.vueSlot, 36);
  if (lowerTag === "template" && slotVal) {
    return `<template #${slotVal}>`;
  }
  return `<${displayTag}>`;
}
function isJsScriptType(typeAttr) {
  if (typeAttr === void 0) return true;
  const mime = typeAttr.trim().toLowerCase().split(";")[0]?.trim() ?? "";
  return !mime || mime === "module" || mime === "text/javascript" || mime === "application/javascript" || mime === "text/ecmascript" || mime === "application/ecmascript" || mime === "text/typescript" || mime === "ts" || mime === "tsx" || mime === "jsx";
}
function isCommentDecorChar(ch) {
  return ch === "=" || ch === "-" || ch === "*" || ch === "#" || ch === "~" || ch === ":" || ch === " " || ch === "	" || ch === "\r" || ch === "\n";
}
function extractCommentLandmark(inner) {
  let start = 0;
  let end = inner.length;
  while (start < end && isCommentDecorChar(inner[start])) start++;
  while (end > start && isCommentDecorChar(inner[end - 1])) end--;
  const cleaned = inner.slice(start, end);
  if (cleaned.length < 2 || cleaned.length > 60) return null;
  if (/[<>]/.test(cleaned)) return null;
  if (/^(?:eslint|prettier|istanbul|c8|v8|@ts-)/i.test(cleaned)) return null;
  if (!/[A-Za-z0-9\u4e00-\u9fff]/.test(cleaned)) return null;
  return cleaned;
}
function findRawBlockCloseTag(text, contentStart, lowerTag, allowLineComments) {
  const quickRe = new RegExp(`</${lowerTag}\\s*>`, "gi");
  quickRe.lastIndex = contentStart;
  if (!quickRe.exec(text)) {
    return null;
  }
  const len = text.length;
  let pos = contentStart;
  let lineStart = contentStart;
  while (lineStart > 0 && text[lineStart - 1] !== "\n") lineStart--;
  let lineEnd = -1;
  let regexCache;
  let inBlockComment = false;
  let quote = null;
  let inTemplate = false;
  const templateBraceStack = [];
  while (pos < len) {
    const ch = text[pos];
    const next = text[pos + 1];
    if (ch === "\n") {
      lineStart = pos + 1;
      lineEnd = -1;
      regexCache = void 0;
      if (quote !== null) quote = null;
      pos++;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        pos += 2;
      } else {
        pos++;
      }
      continue;
    }
    if (quote !== null) {
      if (ch === "\\") {
        pos += 2;
        continue;
      }
      if (ch === quote) quote = null;
      pos++;
      continue;
    }
    if (inTemplate) {
      if (ch === "\\") {
        pos += 2;
        continue;
      }
      if (ch === "`") {
        inTemplate = false;
        pos++;
        continue;
      }
      if (ch === "$" && next === "{") {
        inTemplate = false;
        templateBraceStack.push(0);
        pos += 2;
        continue;
      }
      pos++;
      continue;
    }
    if (ch === "<" && next === "/" && templateBraceStack.length === 0) {
      const tagEnd = pos + 2 + lowerTag.length;
      if (tagEnd < len && text.slice(pos + 2, tagEnd).toLowerCase() === lowerTag) {
        let k = tagEnd;
        while (k < len && /\s/.test(text[k])) k++;
        if (text[k] === ">") {
          return { index: pos, closeEndPos: k + 1 };
        }
      }
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      pos += 2;
      continue;
    }
    if (allowLineComments && ch === "/" && next === "/" && (lowerTag === "script" || pos === contentStart || pos === lineStart || /[\s;{}]/.test(text[pos - 1]))) {
      const nl = text.indexOf("\n", pos + 2);
      if (nl < 0) return null;
      lineStart = nl + 1;
      lineEnd = -1;
      regexCache = void 0;
      pos = nl + 1;
      continue;
    }
    if (lowerTag === "script" && ch === "/" && next !== "/" && next !== "*" && text[pos - 1] !== "<" && !isJsxSelfClosingSlash(text, pos, lineStart) && isRegexStartContext(text, pos, lineStart)) {
      if (lineEnd < 0) {
        const nl = text.indexOf("\n", pos);
        lineEnd = nl < 0 ? len : nl;
      }
      if (!regexCache) {
        regexCache = createLineRegexCache(lineEnd);
      }
      const closeSlash = findClosingRegexSlashOnLine(text, pos, lineEnd, regexCache);
      if (closeSlash >= 0) {
        pos = closeSlash + 1;
        continue;
      }
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      pos++;
      continue;
    }
    if (lowerTag === "script" && ch === "`") {
      inTemplate = true;
      pos++;
      continue;
    }
    if (templateBraceStack.length > 0) {
      if (ch === "{") {
        templateBraceStack[templateBraceStack.length - 1] += 1;
      } else if (ch === "}") {
        const top = templateBraceStack[templateBraceStack.length - 1];
        if (top === 0) {
          templateBraceStack.pop();
          inTemplate = true;
        } else {
          templateBraceStack[templateBraceStack.length - 1] = top - 1;
        }
      }
    }
    pos++;
  }
  return null;
}
function extractTemplateSymbols(rawLines, mode = "html") {
  if (rawLines.length === 0) return [];
  const lines = rawLines[0].startsWith("\uFEFF") ? [rawLines[0].slice(1), ...rawLines.slice(1)] : rawLines;
  const text = lines.join("\n");
  const lineStarts = new Array(lines.length);
  let acc = 0;
  for (let idx = 0; idx < lines.length; idx++) {
    lineStarts[idx] = acc;
    acc += lines[idx].length + 1;
  }
  const offsetToLineIdx = (pos) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = lo + hi + 1 >> 1;
      if (lineStarts[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  const symbols = [];
  const stack = [];
  const stackTagCounts = /* @__PURE__ */ new Map();
  const pushFrame = (frame) => {
    stack.push(frame);
    stackTagCounts.set(frame.lowerTag, (stackTagCounts.get(frame.lowerTag) ?? 0) + 1);
  };
  const popFrame = () => {
    const frame = stack.pop();
    const prev = stackTagCounts.get(frame.lowerTag) ?? 0;
    if (prev <= 1) stackTagCounts.delete(frame.lowerTag);
    else stackTagCounts.set(frame.lowerTag, prev - 1);
    return frame;
  };
  let emittedCount = 0;
  let noCloseSingle = false;
  let noCloseDouble = false;
  let noCloseScript = false;
  let noCloseStyle = false;
  let noCloseBodyBrace = false;
  let noCloseMustache = false;
  const noCloseRawSkip = /* @__PURE__ */ new Set();
  let nextRightBrace = text.indexOf("}");
  let nextCloseMustache = mode === "vue" ? text.indexOf("}}") : -1;
  let i = 0;
  const len = text.length;
  while (i < len) {
    const lt = text.indexOf("<", i);
    if (lt < 0) break;
    if (mode === "svelte" && !noCloseBodyBrace) {
      const bracePos = text.indexOf("{", i);
      if (bracePos >= 0 && bracePos < lt) {
        if (nextRightBrace !== -1 && nextRightBrace < bracePos) {
          nextRightBrace = text.indexOf("}", bracePos);
        }
        if (nextRightBrace === -1) {
          noCloseBodyBrace = true;
        } else if (nextRightBrace < bracePos + 2e3) {
          const endBrace = findMatchingBrace2(text, bracePos);
          if (endBrace >= 0) {
            i = endBrace + 1;
            continue;
          }
          i = bracePos + 1;
          continue;
        } else if (nextRightBrace < lt) {
          i = nextRightBrace + 1;
          continue;
        }
      }
    } else if (mode === "vue" && !noCloseMustache) {
      const mustachePos = text.indexOf("{{", i);
      if (mustachePos >= 0 && mustachePos < lt) {
        if (nextCloseMustache !== -1 && nextCloseMustache < mustachePos + 2) {
          nextCloseMustache = text.indexOf("}}", mustachePos + 2);
        }
        if (nextCloseMustache === -1) {
          noCloseMustache = true;
        } else if (nextCloseMustache < mustachePos + 2e3) {
          const endMustache = findClosingMustache(text, mustachePos);
          if (endMustache >= 0) {
            i = endMustache + 2;
            continue;
          }
          i = mustachePos + 2;
          continue;
        } else if (nextCloseMustache < lt) {
          i = nextCloseMustache + 2;
          continue;
        }
      }
    }
    i = lt;
    if (text.startsWith("<!--", i)) {
      if (text.startsWith("<!-->", i)) {
        i += 5;
        continue;
      }
      if (text.startsWith("<!--->", i)) {
        i += 6;
        continue;
      }
      const startLineIdx2 = offsetToLineIdx(i);
      const stdClose = text.indexOf("-->", i + 4);
      const bangClose = text.indexOf("--!>", i + 4);
      let closePos = -1;
      let closeLen = 3;
      if (stdClose >= 0 && (bangClose < 0 || stdClose <= bangClose)) {
        closePos = stdClose;
        closeLen = 3;
      } else if (bangClose >= 0) {
        closePos = bangClose;
        closeLen = 4;
      }
      if (closePos < 0) {
        break;
      }
      const endLineIdx = offsetToLineIdx(closePos + closeLen - 1);
      if (startLineIdx2 === endLineIdx && closeLen === 3) {
        const lineTrim = lines[startLineIdx2].trim();
        if (lineTrim.startsWith("<!--") && lineTrim.endsWith("-->") && lineTrim.indexOf("-->", 4) === lineTrim.length - 3) {
          const landmark = extractCommentLandmark(text.slice(i + 4, closePos));
          if (landmark) {
            const ln = startLineIdx2 + 1;
            symbols.push({
              kind: "section",
              name: landmark,
              startLine: ln,
              endLine: ln,
              depth: Math.min(MAX_HTML_DEPTH, emittedCount)
            });
          }
        }
      }
      i = closePos + closeLen;
      continue;
    }
    if (text.startsWith("<![CDATA[", i)) {
      const closePos = text.indexOf("]]>", i + 9);
      i = closePos < 0 ? len : closePos + 3;
      continue;
    }
    const nextCh = text[i + 1];
    if (nextCh === "?") {
      const closePi = text.indexOf("?>", i + 2);
      if (closePi >= 0) {
        i = closePi + 2;
      } else {
        const closeGt = text.indexOf(">", i + 2);
        i = closeGt >= 0 ? closeGt + 1 : len;
      }
      continue;
    }
    if (nextCh === "!") {
      let quote2 = null;
      let j2 = i + 2;
      while (j2 < len) {
        const c = text[j2];
        if (quote2) {
          if (c === quote2 || c === "\n") quote2 = null;
        } else if (c === '"' || c === "'") {
          quote2 = c;
        } else if (c === ">") {
          j2++;
          break;
        }
        j2++;
      }
      i = j2;
      continue;
    }
    if (nextCh === "/") {
      const nameStart = i + 2;
      if (nameStart >= len || !/[A-Za-z]/.test(text[nameStart])) {
        i += 2;
        continue;
      }
      let j2 = nameStart + 1;
      while (j2 < len && /[A-Za-z0-9:._-]/.test(text[j2])) j2++;
      const closeLowerTag = text.slice(nameStart, j2).toLowerCase();
      while (j2 < len && text[j2] !== ">") j2++;
      if (j2 < len && text[j2] === ">") j2++;
      const closeLine = offsetToLineIdx(Math.max(i, j2 - 1)) + 1;
      if ((stackTagCounts.get(closeLowerTag) ?? 0) > 0) {
        let matchIdx = -1;
        for (let s = stack.length - 1; s >= 0; s--) {
          if (stack[s].lowerTag === closeLowerTag) {
            matchIdx = s;
            break;
          }
        }
        if (matchIdx >= 0) {
          for (let s = stack.length - 1; s > matchIdx; s--) {
            const unclosed = popFrame();
            if (unclosed.emitted) {
              emittedCount = Math.max(0, emittedCount - 1);
              if (unclosed.symbol) {
                unclosed.symbol.endLine = Math.max(
                  unclosed.symbol.endLine,
                  closeLine > unclosed.startLine ? closeLine - 1 : unclosed.startLine
                );
              }
            }
          }
          const matched = popFrame();
          if (matched.emitted) {
            emittedCount = Math.max(0, emittedCount - 1);
            if (matched.symbol) {
              matched.symbol.endLine = Math.max(matched.symbol.endLine, closeLine);
            }
          }
        }
      }
      i = j2;
      continue;
    }
    if (!nextCh || !/[A-Za-z]/.test(nextCh)) {
      i++;
      continue;
    }
    const tagStart = i;
    let nameEnd = i + 1;
    while (nameEnd < len && /[A-Za-z0-9:._-]/.test(text[nameEnd])) nameEnd++;
    const afterNameCh = text[nameEnd];
    if (afterNameCh !== void 0 && !/[\s/>]/.test(afterNameCh)) {
      i = nameEnd;
      continue;
    }
    const rawTag = text.slice(i + 1, nameEnd);
    const lowerTag = rawTag.toLowerCase();
    const headerLimit = Math.min(len, nameEnd + MAX_TAG_HEADER_SCAN);
    let j = nameEnd;
    let quote = null;
    let braceDepth = 0;
    let braceQuote = null;
    let braceEscape = false;
    let lastUnquotedNonWs = "";
    let foundGt = false;
    while (j < headerLimit) {
      const c = text[j];
      if (braceDepth > 0) {
        if (braceEscape) {
          braceEscape = false;
        } else if (braceQuote) {
          if (c === "\\") braceEscape = true;
          else if (c === braceQuote) braceQuote = null;
        } else if (c === '"' || c === "'" || c === "`") {
          braceQuote = c;
        } else if (c === "{") {
          braceDepth++;
        } else if (c === "}") {
          braceDepth--;
          if (braceDepth === 0) lastUnquotedNonWs = "}";
        }
        j++;
        continue;
      }
      if (quote) {
        if (c === quote) quote = null;
        j++;
        continue;
      }
      if ((c === '"' || c === "'") && lastUnquotedNonWs === "=") {
        if (c === '"' && !noCloseDouble || c === "'" && !noCloseSingle) {
          quote = c;
        }
        lastUnquotedNonWs = c;
        j++;
        continue;
      }
      if (c === "{") {
        if (nextRightBrace !== -1 && nextRightBrace < j) {
          nextRightBrace = text.indexOf("}", j);
        }
        if (nextRightBrace === -1 || nextRightBrace >= headerLimit) {
          foundGt = false;
          break;
        }
        braceDepth = 1;
        braceQuote = null;
        braceEscape = false;
        j++;
        continue;
      }
      if (c === "<") {
        foundGt = false;
        break;
      }
      if (c === "&" && text[j + 1] === "&" || c === "|" && text[j + 1] === "|" || c === "=" && text[j + 1] === ">") {
        foundGt = false;
        break;
      }
      if (c === ">") {
        foundGt = true;
        break;
      }
      if (!/\s/.test(c)) {
        lastUnquotedNonWs = c;
      }
      j++;
    }
    if (!foundGt) {
      if (j === len) {
        if (quote === '"') noCloseDouble = true;
        else if (quote === "'") noCloseSingle = true;
      }
      i = tagStart + 1;
      continue;
    }
    const gtPos = j;
    const selfClosing = lastUnquotedNonWs === "/";
    const rawAttrSlice = text.slice(
      nameEnd,
      selfClosing ? text.lastIndexOf("/", gtPos) : gtPos
    );
    const startLineIdx = offsetToLineIdx(tagStart);
    const openEndLineIdx = offsetToLineIdx(gtPos);
    const startLine = startLineIdx + 1;
    const openEndLine = openEndLineIdx + 1;
    if (HTML_RAW_SKIP_TAGS.has(lowerTag)) {
      if (selfClosing || noCloseRawSkip.has(lowerTag)) {
        i = gtPos + 1;
        continue;
      }
      const closeRe = new RegExp(`</${lowerTag}\\s*>`, "gi");
      closeRe.lastIndex = gtPos + 1;
      const closeMatch = closeRe.exec(text);
      if (closeMatch) {
        i = closeMatch.index + closeMatch[0].length;
      } else {
        noCloseRawSkip.add(lowerTag);
        i = gtPos + 1;
      }
      continue;
    }
    if (lowerTag === "script" || lowerTag === "style") {
      const parsed = parseHtmlAttrs(rawAttrSlice);
      const tagDepth = Math.min(MAX_HTML_DEPTH, emittedCount);
      const label = formatHtmlTagLabel(lowerTag, lowerTag, rawAttrSlice, parsed);
      if (selfClosing) {
        symbols.push({
          kind: lowerTag,
          name: label,
          startLine,
          endLine: openEndLine,
          depth: tagDepth
        });
        i = gtPos + 1;
        continue;
      }
      const noCloseLatch = lowerTag === "script" ? noCloseScript : noCloseStyle;
      let closeInfo = null;
      if (!noCloseLatch) {
        const styleLang = lowerTag === "style" ? parsed.attrs.get("lang")?.toLowerCase().trim() : void 0;
        const allowLineComments = lowerTag === "script" || styleLang === "scss" || styleLang === "sass" || styleLang === "less" || styleLang === "stylus" || styleLang === "styl";
        closeInfo = findRawBlockCloseTag(text, gtPos + 1, lowerTag, allowLineComments);
        if (!closeInfo) {
          if (lowerTag === "script") noCloseScript = true;
          else noCloseStyle = true;
        }
      }
      let closeStart;
      let endLine;
      let nextPos;
      if (closeInfo) {
        closeStart = closeInfo.index;
        const closeEndPos = closeInfo.closeEndPos;
        endLine = Math.max(startLine, offsetToLineIdx(closeEndPos - 1) + 1);
        nextPos = closeEndPos;
      } else if (lowerTag === "script" && parsed.attrs.has("src")) {
        closeStart = gtPos + 1;
        endLine = openEndLine;
        nextPos = gtPos + 1;
      } else {
        closeStart = len;
        endLine = Math.max(startLine, lines.length);
        nextPos = len;
      }
      symbols.push({
        kind: lowerTag,
        name: label,
        startLine,
        endLine,
        depth: tagDepth
      });
      const shouldRecurse = closeStart > gtPos + 1 && (lowerTag === "style" || !parsed.attrs.has("src") && isJsScriptType(parsed.attrs.get("type")));
      if (shouldRecurse) {
        const closeLineIdx = offsetToLineIdx(
          closeStart < len ? closeStart : Math.max(0, len - 1)
        );
        const innerLines = [];
        let innerBaseLineIdx;
        let hasFirstRest = false;
        if (openEndLineIdx === closeLineIdx) {
          innerBaseLineIdx = openEndLineIdx;
          const singleInner = text.slice(gtPos + 1, closeStart);
          if (singleInner.trim()) {
            innerLines.push(singleInner);
          }
        } else {
          const openLineEnd = openEndLineIdx + 1 < lineStarts.length ? lineStarts[openEndLineIdx + 1] - 1 : len;
          const firstRest = text.slice(gtPos + 1, openLineEnd);
          if (firstRest.trim()) {
            innerBaseLineIdx = openEndLineIdx;
            innerLines.push(firstRest.trimStart());
            hasFirstRest = true;
          } else {
            innerBaseLineIdx = openEndLineIdx + 1;
          }
          for (let li = openEndLineIdx + 1; li < closeLineIdx; li++) {
            innerLines.push(lines[li]);
          }
          if (closeStart < len) {
            const lastPrefix = text.slice(lineStarts[closeLineIdx], closeStart);
            if (lastPrefix.trim()) {
              innerLines.push(lastPrefix);
            }
          } else if (closeLineIdx >= openEndLineIdx + 1) {
            innerLines.push(lines[closeLineIdx]);
          }
        }
        if (innerLines.some((l) => l.trim().length > 0)) {
          const dedented = dedentBlockLines(innerLines, hasFirstRest);
          const innerSyms = lowerTag === "script" ? extractTsJsSymbols(dedented) : extractCssSymbols(dedented, true);
          for (const s of innerSyms) {
            const childStart = s.startLine + innerBaseLineIdx;
            const childEnd = Math.max(childStart, s.endLine + innerBaseLineIdx);
            symbols.push({
              kind: s.kind,
              name: s.name,
              startLine: childStart,
              endLine: childEnd,
              depth: Math.min(MAX_HTML_DEPTH, tagDepth + 1 + s.depth)
            });
          }
        }
      }
      i = nextPos;
      continue;
    }
    const isVoid = HTML_VOID_ELEMENTS.has(lowerTag);
    const isComponent = COMPONENT_LANDMARK_RE.test(rawTag);
    const isSemantic = HTML_SEMANTIC_TAGS.has(lowerTag);
    const isContainer = HTML_CONTAINER_TAGS.has(lowerTag);
    let shouldEmit = false;
    let emittedSymbol;
    if (isComponent || isSemantic || isContainer) {
      const parsed = parseHtmlAttrs(rawAttrSlice);
      const hasIdentityAttr = Boolean(parsed.attrs.get("id")?.trim()) || Boolean(parsed.attrs.get("data-testid")?.trim()) || Boolean(parsed.attrs.get("role")?.trim());
      const keepTemplate = lowerTag !== "template" || emittedCount === 0 || Boolean(parsed.vueSlot) || hasIdentityAttr;
      if (keepTemplate && (isComponent || isSemantic || isContainer && hasIdentityAttr)) {
        shouldEmit = true;
        const displayTag = isComponent ? rawTag : lowerTag;
        const kind = lowerTag === "template" ? "template" : isComponent ? "component" : "block";
        emittedSymbol = {
          kind,
          name: formatHtmlTagLabel(displayTag, lowerTag, rawAttrSlice, parsed),
          startLine,
          endLine: openEndLine,
          depth: Math.min(MAX_HTML_DEPTH, emittedCount)
        };
        symbols.push(emittedSymbol);
      }
    }
    if (!selfClosing && !isVoid) {
      pushFrame({
        lowerTag,
        startLine,
        emitted: shouldEmit,
        symbol: emittedSymbol
      });
      if (shouldEmit) emittedCount++;
    }
    i = gtPos + 1;
  }
  const eofLine = lines.length;
  while (stack.length > 0) {
    const frame = popFrame();
    if (frame.emitted && frame.symbol) {
      frame.symbol.endLine = Math.max(frame.symbol.endLine, eofLine);
    }
  }
  return symbols;
}
function extractHtmlSymbols(lines) {
  return extractTemplateSymbols(lines, "html");
}
function extractSfcSymbols(lines, mode) {
  const symbols = extractTemplateSymbols(lines, mode);
  return symbols.length > 0 ? symbols : extractTsJsSymbols(lines);
}
function extractAstroSymbols(rawLines) {
  if (rawLines.length === 0) return [];
  const lines = rawLines[0].startsWith("\uFEFF") ? [rawLines[0].slice(1), ...rawLines.slice(1)] : rawLines;
  let firstNonEmpty = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim().length > 0) {
      firstNonEmpty = i;
      break;
    }
  }
  if (firstNonEmpty >= 0 && /^---\s*$/.test(lines[firstNonEmpty])) {
    const fmState = {
      inBlockComment: false,
      templateExprStack: [],
      inBacktick: false
    };
    let closeFence = -1;
    for (let k = firstNonEmpty + 1; k < lines.length; k++) {
      const wasInComment = fmState.inBlockComment;
      const wasInBacktick = fmState.inBacktick || fmState.templateExprStack.length > 0;
      scanBracesOnLine(lines[k], fmState, "js");
      if (!wasInComment && !wasInBacktick && /^---\s*$/.test(lines[k])) {
        closeFence = k;
        break;
      }
    }
    if (closeFence > firstNonEmpty) {
      const symbols = [
        {
          kind: "frontmatter",
          name: "---",
          startLine: firstNonEmpty + 1,
          endLine: closeFence + 1,
          depth: 0
        }
      ];
      const fmInner = lines.slice(firstNonEmpty + 1, closeFence);
      if (fmInner.some((l) => l.trim().length > 0)) {
        const dedented = dedentBlockLines(fmInner);
        const baseOffset = firstNonEmpty + 1;
        for (const s of extractTsJsSymbols(dedented)) {
          const childStart = s.startLine + baseOffset;
          const childEnd = Math.max(childStart, s.endLine + baseOffset);
          symbols.push({
            kind: s.kind,
            name: s.name,
            startLine: childStart,
            endLine: childEnd,
            depth: Math.min(MAX_HTML_DEPTH, 1 + s.depth)
          });
        }
      }
      const bodyLines = lines.map((l, idx) => idx <= closeFence ? "" : l);
      symbols.push(...extractTemplateSymbols(bodyLines, "astro"));
      return symbols;
    }
  }
  return extractTemplateSymbols(lines, "astro");
}

// src/tools/outliners/python.ts
function isPythonFStringPrefix(line, quoteIdx) {
  let k = quoteIdx - 1;
  while (k >= 0 && /[A-Za-z]/.test(line[k])) k--;
  if (k >= 0 && /[0-9_]/.test(line[k])) return false;
  const prefix = line.slice(k + 1, quoteIdx).toLowerCase();
  return prefix === "f" || prefix === "fr" || prefix === "rf";
}
function isPythonPep695TypeAlias(lines, startIdx) {
  const firstLine = lines[startIdx] ?? "";
  const m = /^([ \t]*)type\s+([A-Za-z_]\w*)\s*(\[|=)/.exec(firstLine);
  if (!m || !m[2] || !m[3]) return null;
  if (m[3] === "=") {
    return firstLine[m[0].length] === "=" ? null : m[2];
  }
  let bracket = 0;
  let quote = null;
  const maxLine = Math.min(lines.length - 1, startIdx + 8);
  for (let ln = startIdx; ln <= maxLine; ln++) {
    const text = lines[ln] ?? "";
    const fromCol = ln === startIdx ? m[0].length - 1 : 0;
    for (let c = fromCol; c < text.length; c++) {
      const ch = text[c];
      if (quote) {
        if (ch === "\\") {
          c++;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "#") break;
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === "[") bracket++;
      else if (ch === "]") {
        bracket--;
        if (bracket === 0) {
          for (let a = ln; a <= Math.min(lines.length - 1, ln + 2); a++) {
            const tail = a === ln ? text.slice(c + 1) : lines[a] ?? "";
            const trimmedTail = tail.replace(/#.*$/, "").trimStart();
            if (!trimmedTail) continue;
            return trimmedTail.startsWith("=") && !trimmedTail.startsWith("==") ? m[2] : null;
          }
          return null;
        }
      }
    }
  }
  return null;
}
function parsePythonMatchSubject(lines, startIdx, isContinuation) {
  const firstLine = lines[startIdx] ?? "";
  const m = /^[ \t]*match(?:\s+|\s*(?=[(\[]))(.*)$/.exec(firstLine);
  if (!m) return null;
  const chunks = [m[1] ?? ""];
  let k = startIdx + 1;
  while (k < lines.length && isContinuation[k]) {
    chunks.push(lines[k] ?? "");
    k++;
  }
  let cleaned = "";
  let bracket = 0;
  let quote = null;
  for (const rawChunk of chunks) {
    for (let c = 0; c < rawChunk.length; c++) {
      const ch = rawChunk[c];
      if (quote) {
        cleaned += ch;
        if (ch === "\\") {
          if (c + 1 < rawChunk.length) cleaned += rawChunk[c + 1];
          c++;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "#") break;
      if (ch === '"' || ch === "'") {
        quote = ch;
        cleaned += ch;
        continue;
      }
      if (ch === "(" || ch === "[" || ch === "{") bracket++;
      else if (ch === ")" || ch === "]" || ch === "}") bracket = Math.max(0, bracket - 1);
      else if (bracket === 0 && ch === "=" && rawChunk[c - 1] !== "=" && rawChunk[c - 1] !== "!" && rawChunk[c - 1] !== "<" && rawChunk[c - 1] !== ">" && rawChunk[c - 1] !== ":" && rawChunk[c + 1] !== "=") {
        return null;
      }
      cleaned += ch;
    }
    cleaned += " ";
  }
  const trimmed = cleaned.trim();
  if (!trimmed.endsWith(":") || bracket !== 0) return null;
  const subject = trimmed.slice(0, -1).replace(/\s+/g, " ").trim();
  if (!subject || /^[=:,]/.test(subject)) return null;
  return sliceSafeChars(subject, 48);
}
function extractPythonSymbols(lines) {
  const symbols = [];
  const re = /^([ \t]*)(async\s+def|def|class)\s+([A-Za-z_]\w*)/;
  const indentOf = (l) => (/^[ \t]*/.exec(l)?.[0] ?? "").replace(/\t/g, "    ").length;
  const isContinuation = new Array(lines.length).fill(false);
  const inStringContinuation = new Array(lines.length).fill(false);
  let activeQuote = null;
  let activeTripleIsFString = false;
  let activeSingleQuote = null;
  let activeSingleIsFString = false;
  let bracketDepth = 0;
  let backslashContinued = false;
  const fExprStack = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    inStringContinuation[i] = activeQuote !== null || activeSingleQuote !== null || backslashContinued;
    if (!inStringContinuation[i] && (bracketDepth > 0 || fExprStack.length > 0) && re.test(line)) {
      bracketDepth = 0;
      fExprStack.length = 0;
      const defIndent = indentOf(line);
      for (let k = i - 1; k >= 0; k--) {
        if (inStringContinuation[k]) break;
        const t = lines[k].trim();
        if (!t || t.startsWith("#")) {
          isContinuation[k] = false;
          continue;
        }
        if (t.startsWith("@") && indentOf(lines[k]) === defIndent) {
          isContinuation[k] = false;
          continue;
        }
        break;
      }
    }
    isContinuation[i] = inStringContinuation[i] || bracketDepth > 0 || fExprStack.length > 0;
    backslashContinued = false;
    let j = 0;
    while (j < line.length) {
      if (activeQuote) {
        if (line[j] === "\\") {
          j += 2;
          continue;
        }
        if (activeTripleIsFString) {
          if (line[j] === "{") {
            if (line[j + 1] === "{") {
              j += 2;
              continue;
            }
            fExprStack.push({
              quote: activeQuote,
              braceDepth: 1,
              baseBracketDepth: bracketDepth
            });
            activeQuote = null;
            activeTripleIsFString = false;
            j++;
            continue;
          }
          if (line[j] === "}" && line[j + 1] === "}") {
            j += 2;
            continue;
          }
        }
        if (line.startsWith(activeQuote, j)) {
          activeQuote = null;
          activeTripleIsFString = false;
          j += 3;
          continue;
        }
        j++;
      } else if (activeSingleQuote) {
        if (line[j] === "\\") {
          if (j === line.length - 1) {
            backslashContinued = true;
            break;
          }
          j += 2;
          continue;
        }
        if (activeSingleIsFString) {
          if (line[j] === "{") {
            if (line[j + 1] === "{") {
              j += 2;
              continue;
            }
            fExprStack.push({
              quote: activeSingleQuote,
              braceDepth: 1,
              baseBracketDepth: bracketDepth
            });
            activeSingleQuote = null;
            activeSingleIsFString = false;
            j++;
            continue;
          }
          if (line[j] === "}" && line[j + 1] === "}") {
            j += 2;
            continue;
          }
        }
        if (line[j] === activeSingleQuote) {
          activeSingleQuote = null;
          activeSingleIsFString = false;
          j++;
          continue;
        }
        j++;
      } else {
        if (line[j] === "#") break;
        if (line.startsWith('"""', j) || line.startsWith("'''", j)) {
          activeQuote = line.startsWith('"""', j) ? '"""' : "'''";
          activeTripleIsFString = isPythonFStringPrefix(line, j);
          j += 3;
          continue;
        }
        if (line[j] === '"' || line[j] === "'") {
          activeSingleQuote = line[j] === '"' ? '"' : "'";
          activeSingleIsFString = isPythonFStringPrefix(line, j);
          j++;
          continue;
        }
        if (fExprStack.length > 0) {
          const top = fExprStack[fExprStack.length - 1];
          if (top.braceDepth === 1 && bracketDepth === top.baseBracketDepth && line[j] === ":" && line[j + 1] !== "=") {
            let specDepth = 1;
            j++;
            while (j < line.length && specDepth > 0) {
              if (line[j] === "\\") {
                j += 2;
                continue;
              }
              if (line[j] === "{") specDepth++;
              else if (line[j] === "}") specDepth--;
              j++;
            }
            if (specDepth === 0) {
              fExprStack.pop();
              if (top.quote === '"""' || top.quote === "'''") {
                activeQuote = top.quote;
                activeTripleIsFString = true;
              } else {
                activeSingleQuote = top.quote;
                activeSingleIsFString = true;
              }
            }
            continue;
          }
          if (line[j] === "{") {
            top.braceDepth++;
            bracketDepth++;
            j++;
            continue;
          }
          if (line[j] === "}") {
            if (top.braceDepth === 1) {
              fExprStack.pop();
              if (top.quote === '"""' || top.quote === "'''") {
                activeQuote = top.quote;
                activeTripleIsFString = true;
              } else {
                activeSingleQuote = top.quote;
                activeSingleIsFString = true;
              }
              j++;
              continue;
            }
            top.braceDepth--;
            bracketDepth = Math.max(0, bracketDepth - 1);
            j++;
            continue;
          }
        }
        if (line[j] === "(" || line[j] === "[" || line[j] === "{") bracketDepth++;
        else if (line[j] === ")" || line[j] === "]" || line[j] === "}") {
          bracketDepth = Math.max(0, bracketDepth - 1);
        } else if (line[j] === "\\" && j === line.length - 1) backslashContinued = true;
        j++;
      }
    }
    if (activeSingleQuote && !backslashContinued) {
      activeSingleQuote = null;
      activeSingleIsFString = false;
    }
  }
  const raw = [];
  for (let i = 0; i < lines.length; i++) {
    if (isContinuation[i]) continue;
    const line = lines[i];
    const indent = indentOf(line);
    const m = re.exec(line);
    if (m && m[3]) {
      raw.push({
        indent,
        rawKind: m[2] === "class" ? "class" : "callable",
        name: m[3],
        defIdx: i,
        isSuiteBlock: true
      });
      continue;
    }
    const typeAliasName = isPythonPep695TypeAlias(lines, i);
    if (typeAliasName) {
      raw.push({
        indent,
        rawKind: "type",
        name: typeAliasName,
        defIdx: i,
        isSuiteBlock: false
      });
      continue;
    }
    const matchSubj = parsePythonMatchSubject(lines, i, isContinuation);
    if (matchSubj) {
      raw.push({
        indent,
        rawKind: "match",
        name: matchSubj,
        defIdx: i,
        isSuiteBlock: true
      });
    }
  }
  const extractPythonStringLiteral = (expr) => {
    const s = expr.trim();
    let idx = 0;
    if (s.length >= 2 && (s[0] === "r" || s[0] === "R" || s[0] === "u" || s[0] === "U") && (s[1] === "'" || s[1] === '"')) {
      idx = 1;
    }
    const q = s[idx];
    if (q !== "'" && q !== '"') return null;
    if (s.startsWith(q.repeat(3), idx)) return null;
    idx++;
    let out = "";
    while (idx < s.length) {
      const ch = s[idx];
      if (ch === "\\" && idx + 1 < s.length) {
        const next = s[idx + 1];
        if (next === "\n" || next === "\r") return null;
        out += ch + next;
        idx += 2;
        continue;
      }
      if (ch === q) {
        return idx === s.length - 1 && !/[\r\n\t\x00-\x1f]/.test(out) ? out : null;
      }
      if (ch === "\n" || ch === "\r" || ch === "	") return null;
      out += ch;
      idx++;
    }
    return null;
  };
  const matchPythonStringStart = (text, pos) => {
    let quoteStart = -1;
    let isFString = false;
    const ch = text[pos];
    if (ch === "'" || ch === '"') {
      quoteStart = pos;
    } else if (pos === 0 || !/[A-Za-z0-9_]/.test(text[pos - 1])) {
      const p2 = text.slice(pos, pos + 2).toLowerCase();
      if ((p2 === "rf" || p2 === "fr" || p2 === "rb" || p2 === "br") && (text[pos + 2] === "'" || text[pos + 2] === '"')) {
        quoteStart = pos + 2;
        isFString = p2.includes("f");
      } else {
        const p1 = (ch ?? "").toLowerCase();
        if ((p1 === "r" || p1 === "u" || p1 === "b" || p1 === "f") && (text[pos + 1] === "'" || text[pos + 1] === '"')) {
          quoteStart = pos + 1;
          isFString = p1 === "f";
        }
      }
    }
    if (quoteStart < 0) return null;
    const qChar = text[quoteStart];
    const triple = qChar === "'" ? "'''" : '"""';
    if (text.startsWith(triple, quoteStart)) {
      return { nextIdx: quoteStart + 3, quote: triple, isFString };
    }
    return { nextIdx: quoteStart + 1, quote: qChar, isFString };
  };
  const stepPythonLexFrame = (text, pos, stack) => {
    const top = stack[stack.length - 1];
    const ch = text[pos];
    if (top.kind === "string") {
      if (ch === "\\" && pos + 1 < text.length) {
        return pos + 2;
      }
      if (top.isFString && ch === "{") {
        if (text[pos + 1] === "{") return pos + 2;
        stack.push({ kind: "expr", braceDepth: 1, parenDepth: 0 });
        return pos + 1;
      }
      if (top.isFString && ch === "}" && text[pos + 1] === "}") {
        return pos + 2;
      }
      if (top.quote.length === 3) {
        if (text.startsWith(top.quote, pos)) {
          stack.pop();
          return pos + 3;
        }
        return pos + 1;
      }
      if (ch === top.quote) {
        stack.pop();
        return pos + 1;
      }
      if (ch === "\n" || ch === "\r") {
        stack.pop();
        return pos + 1;
      }
      return pos + 1;
    }
    if (ch === "#") {
      let next = pos + 1;
      while (next < text.length && text[next] !== "\n") next++;
      return next;
    }
    const strStart = matchPythonStringStart(text, pos);
    if (strStart) {
      stack.push({
        kind: "string",
        quote: strStart.quote,
        isFString: strStart.isFString
      });
      return strStart.nextIdx;
    }
    if (top.braceDepth === 1 && top.parenDepth === 0 && ch === ":" && text[pos + 1] !== "=") {
      let specDepth = 1;
      let next = pos + 1;
      while (next < text.length && specDepth > 0) {
        if (text[next] === "\\" && next + 1 < text.length) {
          next += 2;
          continue;
        }
        if (text[next] === "{") specDepth++;
        else if (text[next] === "}") specDepth--;
        next++;
      }
      if (specDepth === 0) {
        stack.pop();
      }
      return next;
    }
    if (ch === "(" || ch === "[") {
      top.parenDepth++;
      return pos + 1;
    }
    if (ch === ")" || ch === "]") {
      top.parenDepth = Math.max(0, top.parenDepth - 1);
      return pos + 1;
    }
    if (ch === "{") {
      top.braceDepth++;
      return pos + 1;
    }
    if (ch === "}") {
      top.braceDepth--;
      if (top.braceDepth === 0) {
        stack.pop();
      }
      return pos + 1;
    }
    return pos + 1;
  };
  const splitTopLevelPythonArgs = (argsText) => {
    const parts = [];
    const lexStack = [];
    let depth = 0;
    let start = 0;
    let k = 0;
    while (k < argsText.length) {
      if (lexStack.length > 0) {
        k = stepPythonLexFrame(argsText, k, lexStack);
        continue;
      }
      const strStart = matchPythonStringStart(argsText, k);
      if (strStart) {
        lexStack.push({
          kind: "string",
          quote: strStart.quote,
          isFString: strStart.isFString
        });
        k = strStart.nextIdx;
        continue;
      }
      const ch = argsText[k];
      if (ch === "(" || ch === "[" || ch === "{") {
        depth++;
      } else if (ch === ")" || ch === "]" || ch === "}") {
        depth = Math.max(0, depth - 1);
      } else if (ch === "," && depth === 0) {
        const seg = argsText.slice(start, k).trim();
        if (seg) parts.push(seg);
        start = k + 1;
      }
      k++;
    }
    const tail = argsText.slice(start).trim();
    if (tail) parts.push(tail);
    return parts;
  };
  const parsePythonDecorators = (rawBlock) => {
    const parsed = [];
    let i = 0;
    let atLineStart = true;
    const skipToLineEnd = () => {
      while (i < rawBlock.length && rawBlock[i] !== "\n") i++;
      if (rawBlock[i] === "\n") i++;
      atLineStart = true;
    };
    const skipDecoratorExpression = () => {
      const lexStack = [];
      let exprDepth = 0;
      while (i < rawBlock.length) {
        if (lexStack.length > 0) {
          i = stepPythonLexFrame(rawBlock, i, lexStack);
          continue;
        }
        const cur = rawBlock[i];
        if (cur === "\n") {
          i++;
          if (exprDepth === 0) {
            atLineStart = true;
            return;
          }
          continue;
        }
        if (cur === "\r") {
          i++;
          if (rawBlock[i] === "\n") i++;
          if (exprDepth === 0) {
            atLineStart = true;
            return;
          }
          continue;
        }
        if (cur === "#") {
          while (i < rawBlock.length && rawBlock[i] !== "\n") i++;
          continue;
        }
        if (cur === "\\") {
          if (rawBlock[i + 1] === "\n") {
            i += 2;
            continue;
          }
          if (rawBlock[i + 1] === "\r" && rawBlock[i + 2] === "\n") {
            i += 3;
            continue;
          }
          i++;
          continue;
        }
        const strStart = matchPythonStringStart(rawBlock, i);
        if (strStart) {
          lexStack.push({
            kind: "string",
            quote: strStart.quote,
            isFString: strStart.isFString
          });
          i = strStart.nextIdx;
          continue;
        }
        if (cur === "(" || cur === "[" || cur === "{") {
          exprDepth++;
        } else if (cur === ")" || cur === "]" || cur === "}") {
          exprDepth = Math.max(0, exprDepth - 1);
        }
        i++;
      }
      atLineStart = true;
    };
    while (i < rawBlock.length) {
      const ch = rawBlock[i];
      if (ch === "\n" || ch === "\r") {
        i++;
        atLineStart = true;
        continue;
      }
      if (ch === " " || ch === "	") {
        i++;
        continue;
      }
      if (ch === "#") {
        skipToLineEnd();
        continue;
      }
      if (!atLineStart || ch !== "@") {
        atLineStart = false;
        skipDecoratorExpression();
        continue;
      }
      i++;
      while (i < rawBlock.length && (rawBlock[i] === " " || rawBlock[i] === "	")) i++;
      const nameStart = i;
      while (i < rawBlock.length && /[A-Za-z0-9_.\s]/.test(rawBlock[i]) && rawBlock[i] !== "\n" && rawBlock[i] !== "\r") {
        if (rawBlock[i] === "(" || rawBlock[i] === "#") break;
        i++;
      }
      const compactName = rawBlock.slice(nameStart, i).replace(/\s+/g, "");
      if (!/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(compactName)) {
        skipDecoratorExpression();
        continue;
      }
      while (i < rawBlock.length && (rawBlock[i] === " " || rawBlock[i] === "	")) i++;
      const nextCh = rawBlock[i];
      if (nextCh !== "(") {
        if (nextCh === void 0 || nextCh === "\n" || nextCh === "\r" || nextCh === "#") {
          parsed.push({ name: compactName });
        }
        skipDecoratorExpression();
        continue;
      }
      i++;
      let parenDepth = 1;
      const lexStack = [];
      const argChunks = [];
      let segStart = i;
      let closed = false;
      while (i < rawBlock.length && parenDepth > 0) {
        if (lexStack.length > 0) {
          i = stepPythonLexFrame(rawBlock, i, lexStack);
          continue;
        }
        const cur = rawBlock[i];
        if (cur === "#") {
          argChunks.push(rawBlock.slice(segStart, i));
          while (i < rawBlock.length && rawBlock[i] !== "\n") i++;
          if (rawBlock[i] === "\n") {
            argChunks.push("\n");
            i++;
          }
          segStart = i;
          continue;
        }
        const strStart = matchPythonStringStart(rawBlock, i);
        if (strStart) {
          lexStack.push({
            kind: "string",
            quote: strStart.quote,
            isFString: strStart.isFString
          });
          i = strStart.nextIdx;
          continue;
        }
        if (cur === "(") {
          parenDepth++;
        } else if (cur === ")") {
          parenDepth--;
          if (parenDepth === 0) {
            argChunks.push(rawBlock.slice(segStart, i));
            i++;
            closed = true;
            break;
          }
        }
        i++;
      }
      if (closed) {
        parsed.push({ name: compactName, args: argChunks.join("") });
      }
      skipDecoratorExpression();
    }
    return parsed;
  };
  const NON_ROUTE_RECEIVER_SEGMENTS = /* @__PURE__ */ new Set([
    "mock",
    "mocker",
    "responses",
    "respx",
    "httpretty"
  ]);
  const MAX_ROUTE_PATH_LEN = 100;
  const extractPythonDecoratorDetail = (fromIdx, toIdx) => {
    if (fromIdx >= toIdx) return void 0;
    const decorators = parsePythonDecorators(lines.slice(fromIdx, toIdx).join("\n"));
    if (decorators.length === 0) return void 0;
    const tags = [];
    for (const dec of decorators) {
      const routeMatch = /^(.+)\.(route|api_route|get|post|put|delete|patch|options|head)$/.exec(
        dec.name
      );
      if (!routeMatch || dec.args === void 0) continue;
      const receiver = routeMatch[1];
      const receiverSegments = receiver.split(".");
      if (receiver === "cache" || receiverSegments.some((seg) => NON_ROUTE_RECEIVER_SEGMENTS.has(seg))) {
        continue;
      }
      const topArgs = splitTopLevelPythonArgs(dec.args);
      let routePath = null;
      let kwMethodsExpr = null;
      for (const arg of topArgs) {
        const pathKw = /^(?:path|rule)\s*=\s*([\s\S]+)$/.exec(arg);
        if (pathKw && routePath === null) {
          routePath = extractPythonStringLiteral(pathKw[1]);
        }
        const methodsKw = /^methods\s*=\s*([\[\(\{][\s\S]*[\]\)\}])$/.exec(arg);
        if (methodsKw && kwMethodsExpr === null) {
          kwMethodsExpr = methodsKw[1];
        }
      }
      if (routePath === null && topArgs[0] && !/^[A-Za-z_]\w*\s*=/.test(topArgs[0])) {
        routePath = extractPythonStringLiteral(topArgs[0]);
      }
      if (!routePath || !routePath.startsWith("/")) continue;
      const displayPath = routePath.length > MAX_ROUTE_PATH_LEN ? `${routePath.slice(0, MAX_ROUTE_PATH_LEN - 3)}...` : routePath;
      const verb = routeMatch[2];
      let methodLabel = verb === "route" || verb === "api_route" ? "" : verb.toUpperCase();
      if (!methodLabel && kwMethodsExpr) {
        const inner = kwMethodsExpr.slice(1, -1);
        const methods = splitTopLevelPythonArgs(inner).map((item) => extractPythonStringLiteral(item)).filter((val) => val !== null && /^[A-Za-z]+$/.test(val)).map((val) => val.toUpperCase());
        if (methods.length > 0) {
          methodLabel = methods.join("|");
        }
      }
      tags.push(methodLabel ? `route ${methodLabel} ${displayPath}` : `route ${displayPath}`);
      if (tags.length >= 2) break;
    }
    if (tags.length === 0) {
      for (const dec of decorators) {
        if (dec.name === "dataclass" || dec.name === "dataclasses.dataclass") {
          tags.push("@dataclass");
          break;
        }
        if (dec.name === "pytest.fixture") {
          tags.push("@pytest.fixture");
          break;
        }
      }
    }
    return tags.length > 0 ? `(${tags.join("; ")})` : void 0;
  };
  const suiteStack = [];
  for (let idx = 0; idx < raw.length; idx++) {
    const item = raw[idx];
    while (suiteStack.length > 0 && (item.defIdx + 1 > suiteStack[suiteStack.length - 1].endLine || item.indent <= suiteStack[suiteStack.length - 1].indent)) {
      suiteStack.pop();
    }
    let startIdx = item.defIdx;
    if (item.rawKind === "class" || item.rawKind === "callable") {
      const prevFloor = idx > 0 ? raw[idx - 1].defIdx : -1;
      for (let j = item.defIdx - 1; j > prevFloor; j--) {
        if (isContinuation[j] || !lines[j].trim()) continue;
        const trimmed = lines[j].trimStart();
        if (trimmed.startsWith("#")) continue;
        if (!trimmed.startsWith("@") || indentOf(lines[j]) !== item.indent) break;
        startIdx = j;
      }
    }
    let endIdx = item.defIdx;
    if (!item.isSuiteBlock) {
      while (endIdx + 1 < lines.length && isContinuation[endIdx + 1]) {
        endIdx++;
      }
    } else {
      endIdx = lines.length - 1;
      for (let j = item.defIdx + 1; j < lines.length; j++) {
        if (isContinuation[j]) continue;
        const l = lines[j];
        const trimmed = l.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        if (indentOf(l) <= item.indent) {
          endIdx = j - 1;
          break;
        }
      }
      while (endIdx > item.defIdx) {
        const trimmed = lines[endIdx].trim();
        if (trimmed && !(!isContinuation[endIdx] && trimmed.startsWith("#") && indentOf(lines[endIdx]) <= item.indent)) {
          break;
        }
        endIdx--;
      }
    }
    const inClass = suiteStack.some((s) => s.kind === "class");
    const finalKind = item.rawKind === "callable" ? inClass ? "method" : "function" : item.rawKind;
    const depth = suiteStack.length > 0 ? Math.min(2, suiteStack.length) : item.indent > 0 ? 1 : 0;
    const detail = item.rawKind === "class" || item.rawKind === "callable" ? extractPythonDecoratorDetail(startIdx, item.defIdx) : void 0;
    symbols.push({
      kind: finalKind,
      name: item.name,
      startLine: startIdx + 1,
      endLine: endIdx + 1,
      depth,
      ...detail ? { detail } : {}
    });
    if (item.isSuiteBlock) {
      suiteStack.push({
        kind: finalKind,
        indent: item.indent,
        endLine: endIdx + 1
      });
    }
  }
  return symbols;
}

// src/tools/outliners/skeleton.ts
import path10 from "node:path";
var SKELETON_EXT_MAP = {
  ".ts": "ts",
  ".tsx": "ts",
  ".mts": "ts",
  ".cts": "ts",
  ".js": "ts",
  ".jsx": "ts",
  ".mjs": "ts",
  ".cjs": "ts",
  ".py": "py",
  ".pyi": "py",
  ".go": "go",
  ".rs": "rust",
  ".java": "clike",
  ".kt": "clike",
  ".kts": "clike",
  ".cs": "clike",
  ".swift": "clike",
  ".c": "clike",
  ".cc": "clike",
  ".cpp": "clike",
  ".cxx": "clike",
  ".h": "clike",
  ".hpp": "clike",
  ".hh": "clike",
  ".hxx": "clike"
};
var SKELETON_TYPE_KINDS = /* @__PURE__ */ new Set([
  "interface",
  "type",
  "enum",
  "struct",
  "trait",
  "record",
  "protocol",
  "union"
]);
var SKELETON_CONTAINER_KINDS = /* @__PURE__ */ new Set(["class", "impl", "namespace", "mod"]);
function skeletonBraceLang(lang) {
  return lang === "ts" ? "js" : lang === "go" ? "go" : lang === "rust" ? "rust" : "c";
}
function capSkeletonLine(line, maxLen = 140) {
  return line.length <= maxLen ? line : `${sliceSafeChars(line, maxLen - 3)}...`;
}
function formatSymbolLine(s) {
  const indent = "  ".repeat(s.depth);
  const span = s.endLine > s.startLine ? `L${s.startLine}-L${s.endLine}` : `L${s.startLine}`;
  const detail = s.detail ? ` ${s.detail}` : "";
  return `${indent}${span} [${s.kind}] ${s.name}${detail}`;
}
function formatStandardOutlineSection(relPath, lines, symbols, headerSuffix = "") {
  const lineCount = typeof lines === "number" ? lines : lines.length;
  const header = `## Outline: ${relPath} (${lineCount} lines)${headerSuffix}`;
  if (symbols.length === 0) {
    return {
      kind: "static",
      fullText: `${header}
(no top-level symbols detected)`
    };
  }
  return {
    kind: "outline",
    header,
    symbols,
    fullText: `${header}
${symbols.map(formatSymbolLine).join("\n")}`
  };
}
function advancePythonTripleQuote(line, activeTriple) {
  let active = activeTriple;
  let j = 0;
  while (j < line.length) {
    if (active) {
      if (line[j] === "\\") {
        j += 2;
        continue;
      }
      if (line.startsWith(active, j)) {
        active = null;
        j += 3;
        continue;
      }
      j++;
    } else {
      const ch = line[j];
      if (ch === "#") break;
      if (line.startsWith('"""', j) || line.startsWith("'''", j)) {
        active = line.startsWith('"""', j) ? '"""' : "'''";
        j += 3;
        continue;
      }
      if (ch === '"' || ch === "'") {
        j++;
        while (j < line.length && line[j] !== ch) {
          if (line[j] === "\\") j += 2;
          else j++;
        }
        if (j < line.length) j++;
        continue;
      }
      j++;
    }
  }
  return active;
}
function extractSkeletonImports(lines, lang) {
  const imports = [];
  const state = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false
  };
  const bLang = lang === "py" ? "c" : skeletonBraceLang(lang);
  let pyTriple = null;
  const collapseUntil = (start, maxSpan, done) => {
    const parts = [lines[start].trim()];
    let j = start + 1;
    const lim = Math.min(lines.length, start + maxSpan);
    while (j < lim) {
      const t = lines[j].trim();
      if (t && !(lang === "py" && t.startsWith("#"))) parts.push(t);
      if (done(t)) break;
      j++;
    }
    imports.push(capSkeletonLine(parts.join(" ").replace(/\s+/g, " ")));
    return Math.min(j, lines.length - 1);
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (lang === "py") {
      const wasInTriple = pyTriple !== null;
      pyTriple = advancePythonTripleQuote(line, pyTriple);
      if (wasInTriple) continue;
    } else {
      const skip = state.inBlockComment || state.inBacktick || (state.rustRawHashes ?? -1) >= 0;
      scanBracesOnLine(line, state, bLang);
      if (skip) continue;
    }
    const t = line.trim();
    if (!t) continue;
    const indented = line.startsWith(" ") || line.startsWith("	");
    if (lang === "ts" && !indented) {
      if (/^import\b(?!\s*\()/.test(t)) {
        if (t.includes("{") && !t.includes("}") && !/;\s*$/.test(t)) {
          i = collapseUntil(i, 30, (s) => /\bfrom\s+['"`]/.test(s) || s.endsWith(";"));
        } else {
          imports.push(capSkeletonLine(t));
        }
      } else if (/^(?:const|let|var)\s+[^=]+=\s*require\s*\(/.test(t)) {
        imports.push(capSkeletonLine(t));
      }
    } else if (lang === "py" && !indented && /^(?:import\s+\S|from\s+\S+\s+import\b)/.test(t)) {
      if (t.includes("(") && !t.includes(")")) {
        i = collapseUntil(i, 20, (s) => s.includes(")"));
      } else {
        imports.push(capSkeletonLine(t));
      }
    } else if (lang === "go") {
      if (/^import\s*\(/.test(t)) {
        let j = i + 1;
        while (j < lines.length && !lines[j].trim().startsWith(")")) {
          const spec = lines[j].trim().replace(/\/\/.*$/, "").trim();
          if (spec.includes('"')) imports.push(capSkeletonLine(`import ${spec}`));
          j++;
        }
        i = Math.min(j, lines.length - 1);
      } else if (/^import\s+(?:[A-Za-z_.]\w*\s+)?"/.test(t)) {
        imports.push(capSkeletonLine(t));
      }
    } else if (lang === "rust" && !indented && /^(?:pub(?:\([^)]*\))?\s+)?(?:use|extern\s+crate)\s+/.test(t)) {
      if (!t.endsWith(";")) i = collapseUntil(i, 20, (s) => s.endsWith(";"));
      else imports.push(capSkeletonLine(t));
    } else if (lang === "clike" && /^(?:import\s+|using\s+(?!\()|#include\s+[<"])/.test(t)) {
      imports.push(capSkeletonLine(t));
    }
  }
  if (imports.length <= 6) return imports;
  const cmt = lang === "py" ? "#" : "//";
  return [...imports.slice(0, 6), `${cmt} ... (+${imports.length - 6} more imports)`];
}
function extractPrecedingDoc(lines, startIdx, minIdx, lang) {
  const prevIdx = startIdx - 1;
  if (prevIdx < minIdx || prevIdx < 0) return [];
  const prevTrim = lines[prevIdx].trim();
  if (!prevTrim) return [];
  const linePrefix = lang === "py" ? "#" : "//";
  if (prevTrim.startsWith(linePrefix)) {
    const block = [];
    for (let k = prevIdx; k >= minIdx && prevIdx - k < 12; k--) {
      const t = lines[k].trim();
      if (!t.startsWith(linePrefix)) break;
      const body = t.replace(lang === "py" ? /^#+\s*/ : /^\/+\s*/, "").replace(/^[-=*_]+$/, "");
      if (body.length > 0) block.unshift(lines[k]);
    }
    return block.slice(0, 2);
  }
  if (lang !== "py" && prevTrim.endsWith("*/")) {
    let openIdx = prevIdx;
    while (openIdx >= minIdx && prevIdx - openIdx < 20 && !lines[openIdx].includes("/*")) {
      openIdx--;
    }
    if (openIdx < minIdx) return [];
    const openTrim = lines[openIdx].trim();
    if (!openTrim.startsWith("/*")) return [];
    if (openIdx === prevIdx) {
      if (openTrim.indexOf("*/") !== openTrim.length - 2) return [];
    } else if (openTrim.includes("*/")) {
      return [];
    }
    if (prevIdx - openIdx + 1 <= 2) return lines.slice(openIdx, prevIdx + 1);
    const ind = /^[ \t]*/.exec(lines[startIdx])?.[0] ?? "";
    const summary = [];
    for (let k = openIdx; k <= prevIdx && summary.length < 2; k++) {
      const c = lines[k].trim().replace(/^\/\*+\s?/, "").replace(/\*+\/$/, "").replace(/^\*\s?/, "").trim();
      if (c && !c.startsWith("@") && !/^[-=*_]+$/.test(c)) summary.push(c);
    }
    if (summary.length === 1) return [`${ind}/** ${summary[0]} */`];
    if (summary.length === 2) {
      return [`${ind}/** ${summary[0]}`, `${ind} * ${summary[1]} */`];
    }
  }
  return [];
}
function collapseBraceCallable(lines, startLine, endLine, lang, isContainer = false) {
  const startIdx = startLine - 1;
  const endIdx = Math.min(lines.length - 1, endLine - 1);
  const bLang = skeletonBraceLang(lang);
  const state = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false,
    parenDepth: 0
  };
  const sigLines = [];
  const maxIdx = Math.min(endIdx, startIdx + 5);
  for (let i = startIdx; i <= maxIdx; i++) {
    const line = lines[i];
    const scan = scanBracesOnLine(line, state, bLang, true, false);
    if (scan.open > scan.close && scan.lastTopOpenIdx >= 0) {
      const before = line.slice(0, scan.lastTopOpenIdx).trimEnd();
      const suffix = isContainer ? "{" : `{ ... } // L${startLine}-L${endLine}`;
      if (before.trim()) {
        sigLines.push(`${before} ${suffix}`);
      } else if (sigLines.length > 0) {
        sigLines[sigLines.length - 1] = `${sigLines[sigLines.length - 1].trimEnd()} ${suffix}`;
      } else {
        sigLines.push(
          isContainer ? line.trimEnd() : `${/^[ \t]*/.exec(line)?.[0] ?? ""}${suffix}`
        );
      }
      return { outLines: sigLines, headerEndLine: i + 1 };
    }
    sigLines.push(line);
    if (i === endIdx || scan.endsWithSemi && (state.parenDepth ?? 0) === 0 && scan.open === scan.close) {
      return { outLines: sigLines, headerEndLine: i + 1 };
    }
  }
  if (sigLines.length > 0) {
    const last = sigLines[sigLines.length - 1].trimEnd();
    if (isContainer) {
      if (!last.endsWith("{")) sigLines[sigLines.length - 1] = `${last} ... {`;
    } else if (endLine > startLine) {
      sigLines[sigLines.length - 1] = `${last}${maxIdx < endIdx ? ` ... { ... } // L${startLine}-L${endLine}` : ` // L${startLine}-L${endLine}`}`;
    }
  }
  return { outLines: sigLines, headerEndLine: maxIdx + 1 };
}
function collapsePythonCallable(lines, startLine, endLine, isClass = false) {
  const startIdx = startLine - 1;
  const endIdx = Math.min(lines.length - 1, endLine - 1);
  let defIdx = startIdx;
  for (let k = startIdx; k <= Math.min(endIdx, startIdx + 12); k++) {
    if (/^[ \t]*(?:async\s+def|def|class)\b/.test(lines[k])) {
      defIdx = k;
      break;
    }
  }
  const outLines = [];
  for (let k = startIdx; k < defIdx && outLines.length < 2; k++) {
    if (lines[k].trim().startsWith("@")) outLines.push(lines[k]);
  }
  let bracketDepth = 0;
  let quote = null;
  const maxIdx = Math.min(endIdx, defIdx + 5);
  for (let i = defIdx; i <= maxIdx; i++) {
    const line = lines[i];
    let colonPos = -1;
    for (let j = 0; j < line.length; ) {
      if (quote) {
        if (line[j] === "\\") {
          j += 2;
          continue;
        }
        if (line.startsWith(quote, j)) {
          j += quote.length;
          quote = null;
          continue;
        }
        j++;
      } else {
        const ch = line[j];
        if (ch === "#") break;
        if (line.startsWith('"""', j) || line.startsWith("'''", j)) {
          quote = line.slice(j, j + 3);
          j += 3;
          continue;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
          j++;
          continue;
        }
        if ("([{".includes(ch)) bracketDepth++;
        else if (")]}".includes(ch)) bracketDepth = Math.max(0, bracketDepth - 1);
        else if (ch === ":" && bracketDepth === 0) {
          colonPos = j;
          break;
        }
        j++;
      }
    }
    if (quote && quote.length === 1) quote = null;
    if (colonPos >= 0) {
      const prefix = line.slice(0, colonPos + 1).trimEnd();
      outLines.push(
        isClass ? prefix : endLine === startLine && line.length <= 120 ? line : `${prefix} ... # L${startLine}-L${endLine}`
      );
      return { outLines, headerEndLine: i + 1 };
    }
    outLines.push(line);
  }
  if (outLines.length > 0) {
    outLines[outLines.length - 1] = `${outLines[outLines.length - 1].trimEnd()}${isClass ? " ...:" : ` ... # L${startLine}-L${endLine}`}`;
  }
  return { outLines, headerEndLine: maxIdx + 1 };
}
function renderTypeBlock(lines, sym, lang) {
  const s = sym.startLine - 1;
  const e = Math.min(lines.length - 1, sym.endLine - 1);
  if (e - s + 1 <= 15) return lines.slice(s, e + 1);
  const cmt = lang === "py" ? "#" : "//";
  const lastTrim = lines[e].trim();
  if (lastTrim === "}" || lastTrim === "};") {
    return [
      ...lines.slice(s, s + 13),
      `  ${cmt} ... (L${sym.startLine + 13}-L${sym.endLine - 1})`,
      lines[e]
    ];
  }
  return [
    ...lines.slice(s, s + 14),
    `  ${cmt} ... (L${sym.startLine + 14}-L${sym.endLine})`
  ];
}
function buildTypeSkeletonBlock(docLines, lines, sym, lang) {
  const rendered = renderTypeBlock(lines, sym, lang);
  const fullText = [...docLines, ...rendered].join("\n");
  const s = sym.startLine - 1;
  const e = Math.min(lines.length - 1, sym.endLine - 1);
  if (e <= s) {
    return { text: fullText };
  }
  const lastTrim = lines[e].trim();
  const hasClosing = lastTrim === "}" || lastTrim === "};";
  const interiorEndExclusive = hasClosing ? e : e + 1;
  const totalInterior = Math.max(0, interiorEndExclusive - (s + 1));
  if (totalInterior === 0) {
    return { text: fullText };
  }
  const maxStored = hasClosing ? 12 : 13;
  const memberChunks = lines.slice(
    s + 1,
    Math.min(interiorEndExclusive, s + 1 + maxStored)
  );
  const extraOmittedCount = Math.max(0, totalInterior - memberChunks.length);
  const firstMemberIndent = /^[ \t]*/.exec(memberChunks[0] ?? "")?.[0];
  const baseIndent = /^[ \t]*/.exec(lines[s] ?? "")?.[0] ?? "";
  const memberIndent = firstMemberIndent || `${baseIndent}  `;
  const unitLabel = hasClosing || sym.kind === "interface" || sym.kind === "struct" || sym.kind === "enum" || sym.kind === "trait" || sym.kind === "record" || sym.kind === "protocol" || sym.kind === "union" ? "members" : "lines";
  return {
    text: fullText,
    partial: {
      docLines,
      declLines: [lines[s]],
      memberChunks,
      extraOmittedCount,
      closingLine: hasClosing ? lines[e] : void 0,
      memberIndent,
      unitLabel
    }
  };
}
var CLASS_FIELD_MODIFIERS = /* @__PURE__ */ new Set([
  "public",
  "private",
  "protected",
  "internal",
  "static",
  "readonly",
  "final",
  "volatile",
  "const",
  "override",
  "declare",
  "abstract",
  "lateinit",
  "val",
  "var"
]);
function isPythonClassFieldLine(t) {
  if (t.length === 0 || t.length > 300) return false;
  if (/^(?:pass|return|raise|if|for|while|with|try|except|else|elif|assert)\b/.test(t)) {
    return false;
  }
  let eqIdx = -1;
  for (let i = 0; i < t.length; i++) {
    if (t[i] === "=" && t[i - 1] !== "=" && t[i - 1] !== "!" && t[i - 1] !== "<" && t[i - 1] !== ">" && t[i + 1] !== "=") {
      eqIdx = i;
      break;
    }
  }
  const lhs = eqIdx >= 0 ? t.slice(0, eqIdx).trimEnd() : t;
  if (!lhs) return false;
  const colonIdx = lhs.indexOf(":");
  if (colonIdx >= 0 && !lhs.slice(colonIdx + 1).trim()) return false;
  const ident = colonIdx >= 0 ? lhs.slice(0, colonIdx).trimEnd() : lhs;
  return /^[A-Za-z_]\w*$/.test(ident);
}
function isClassMemberFieldLine(t) {
  if (t.length === 0 || t.length > 300) return false;
  const core = t.endsWith(";") ? t.slice(0, -1).trimEnd() : t;
  if (!core) return false;
  let eqIdx = -1;
  for (let i = 0; i < core.length; i++) {
    if (core[i] === "=" && core[i - 1] !== "=" && core[i - 1] !== "!" && core[i - 1] !== "<" && core[i - 1] !== ">" && core[i + 1] !== "=" && core[i + 1] !== ">") {
      eqIdx = i;
      break;
    }
  }
  let lhs = core;
  if (eqIdx >= 0) {
    if (!core.slice(eqIdx + 1).trim()) return false;
    lhs = core.slice(0, eqIdx).trimEnd();
    if (!lhs) return false;
  }
  let colonIdx = -1;
  for (let i = 0; i < lhs.length; i++) {
    if (lhs[i] === ":" && lhs[i - 1] !== ":" && lhs[i + 1] !== ":") {
      colonIdx = i;
      break;
    }
  }
  let declHead = lhs;
  if (colonIdx >= 0) {
    const typeAnn = lhs.slice(colonIdx + 1).trim();
    if (!typeAnn || typeAnn.includes("=")) return false;
    declHead = lhs.slice(0, colonIdx).trimEnd();
    if (!declHead) return false;
  }
  let pos = 0;
  while (pos < declHead.length) {
    let wordEnd = pos;
    while (wordEnd < declHead.length && /[a-z]/.test(declHead[wordEnd])) {
      wordEnd++;
    }
    if (wordEnd === pos || wordEnd >= declHead.length) break;
    const sep = declHead[wordEnd];
    if (sep !== " " && sep !== "	") break;
    const word = declHead.slice(pos, wordEnd);
    if (!CLASS_FIELD_MODIFIERS.has(word)) break;
    pos = wordEnd;
    while (pos < declHead.length && (declHead[pos] === " " || declHead[pos] === "	")) {
      pos++;
    }
  }
  const rest = declHead.slice(pos);
  return /^[A-Za-z_#$][\w:<>,[\]?*& ]*$/.test(rest);
}
function scanClassMemberFields(lines, headerEndLine, classEndLine, children, lang, classIndent) {
  const fields = [];
  const inChild = (ln) => children.some((c) => ln >= c.startLine && ln <= c.endLine);
  if (lang === "py") {
    let memberInd = -1;
    for (let ln = headerEndLine + 1; ln <= classEndLine && fields.length < 12; ln++) {
      if (inChild(ln)) continue;
      const raw = lines[ln - 1];
      const t = raw.trim();
      if (!t || t.length > 300 || t.startsWith("#") || t.startsWith('"""') || t.startsWith("'''")) {
        continue;
      }
      const ind = (/^[ \t]*/.exec(raw)?.[0] ?? "").replace(/\t/g, "    ").length;
      if (ind <= classIndent) continue;
      if (memberInd === -1) memberInd = ind;
      if (ind === memberInd && isPythonClassFieldLine(t)) {
        fields.push({ line: ln, text: capSkeletonLine(raw) });
      }
    }
    return fields;
  }
  const state = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false
  };
  const bLang = skeletonBraceLang(lang);
  let depth = 0;
  for (let ln = headerEndLine + 1; ln < classEndLine && fields.length < 12; ln++) {
    const raw = lines[ln - 1];
    if (inChild(ln)) {
      depth = 0;
      state.inBlockComment = false;
      state.inBacktick = false;
      state.rustRawHashes = -1;
      continue;
    }
    const skip = state.inBlockComment || state.inBacktick || (state.rustRawHashes ?? -1) >= 0 || depth > 0;
    const scan = scanBracesOnLine(raw, state, bLang);
    depth = Math.max(0, depth + scan.open - scan.close);
    if (skip || scan.open > scan.close) continue;
    const t = raw.trim();
    if (!t || t.length > 300 || t.startsWith("//") || t.startsWith("/*") || t.startsWith("*") || t.includes("(")) {
      continue;
    }
    if (/^(?:if|for|while|switch|case|default|return|throw|try|catch|finally|else|break|continue|super|this\.|\{|\})/.test(
      t
    )) {
      continue;
    }
    if (isClassMemberFieldLine(t)) {
      fields.push({ line: ln, text: capSkeletonLine(raw) });
    }
  }
  return fields;
}
function findBalancedConstEnd(lines, startIdx) {
  const state = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false,
    parenDepth: 0
  };
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  const maxScan = Math.min(lines.length, startIdx + 2e3);
  for (let j = startIdx; j < maxScan; j++) {
    const scan = scanBracesOnLine(lines[j], state, "js");
    braceDepth += scan.open - scan.close;
    bracketDepth += scan.openBracket - scan.closeBracket;
    parenDepth += scan.openParen - scan.closeParen;
    if (braceDepth <= 0 && bracketDepth <= 0 && parenDepth <= 0 && !state.inBacktick && !state.inBlockComment && state.templateExprStack.length === 0) {
      if (j === startIdx && scan.lastCodeChar === "=" && j + 1 < maxScan) {
        continue;
      }
      return j + 1;
    }
  }
  return startIdx + 1;
}
function scanTopLevelExportedConsts(lines, existing) {
  const extras = [];
  const state = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const skip = state.inBlockComment || state.inBacktick;
    scanBracesOnLine(line, state, "js");
    if (skip || line.startsWith(" ") || line.startsWith("	")) continue;
    const m = /^export\s+const\s+([A-Za-z_$][\w$]*)\b/.exec(line);
    if (!m?.[1] || /^export\s+const\s+enum\b/.test(line)) continue;
    const startLine = i + 1;
    if (existing.some((s) => startLine >= s.startLine && startLine <= s.endLine)) {
      continue;
    }
    const endLine = findBalancedConstEnd(lines, i);
    extras.push({ kind: "const", name: m[1], startLine, endLine, depth: 0 });
  }
  return extras;
}
function findConstRhsDelimiter(line) {
  let angle = 0;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  let quote = null;
  let inBlock = false;
  let eqIdx = -1;
  for (let k = 0; k < line.length; k++) {
    const ch = line[k];
    const next = line[k + 1];
    if (inBlock) {
      if (ch === "*" && next === "/") {
        inBlock = false;
        k++;
      }
      continue;
    }
    if (quote) {
      if (ch === "\\") {
        k++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "/" && next === "/") break;
    if (ch === "/" && next === "*") {
      inBlock = true;
      k++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    const prev = k > 0 ? line[k - 1] : "";
    if (eqIdx < 0) {
      if (ch === "(") paren++;
      else if (ch === ")") paren = Math.max(0, paren - 1);
      else if (ch === "{") brace++;
      else if (ch === "}") brace = Math.max(0, brace - 1);
      else if (ch === "[") bracket++;
      else if (ch === "]") bracket = Math.max(0, bracket - 1);
      else if (ch === "<") angle++;
      else if (ch === ">" && prev !== "=" && angle > 0) angle--;
      else if (ch === "=" && prev !== "=" && prev !== "!" && next !== "=" && next !== ">" && angle === 0 && paren === 0 && brace === 0 && bracket === 0) {
        eqIdx = k;
      }
    } else {
      if (ch === "(") paren++;
      else if (ch === ")") paren = Math.max(0, paren - 1);
      else if (ch === "<") angle++;
      else if (ch === ">" && prev !== "=" && angle > 0) angle--;
      else if (paren === 0 && angle === 0 && (ch === "{" || ch === "[")) {
        return { kind: ch, idx: k };
      }
    }
  }
  return null;
}
function buildSkeletonSection(relPath, extPath, lines, symbols, headerSuffix = "") {
  const lang = SKELETON_EXT_MAP[path10.extname(extPath).toLowerCase()] ?? null;
  if (!lang) return formatStandardOutlineSection(relPath, lines, symbols, headerSuffix);
  const extraConsts = lang === "ts" ? scanTopLevelExportedConsts(lines, symbols) : [];
  if (symbols.length === 0 && extraConsts.length === 0) {
    return formatStandardOutlineSection(relPath, lines, symbols, headerSuffix);
  }
  const all = [...symbols, ...extraConsts].sort(
    (a, b) => a.startLine - b.startLine || a.depth - b.depth || b.endLine - a.endLine
  );
  const tops = [];
  let covered = 0;
  for (const sym of all) {
    if (sym.startLine <= covered) continue;
    tops.push(sym);
    covered = Math.max(covered, sym.endLine);
  }
  const header = `## Skeleton: ${relPath} (${lines.length} lines)${headerSuffix}`;
  const blocks = [];
  const imports = extractSkeletonImports(lines, lang);
  if (imports.length > 0) {
    blocks.push({
      text: imports.join("\n"),
      ...imports.length > 1 ? {
        partial: {
          docLines: [],
          declLines: [imports[0]],
          memberChunks: imports.slice(1),
          memberIndent: "",
          unitLabel: "lines"
        }
      } : {}
    });
  }
  let prevEnd = 0;
  for (const sym of tops) {
    const docLines = extractPrecedingDoc(lines, sym.startLine - 1, prevEnd, lang);
    if (SKELETON_TYPE_KINDS.has(sym.kind)) {
      blocks.push(buildTypeSkeletonBlock(docLines, lines, sym, lang));
    } else if (SKELETON_CONTAINER_KINDS.has(sym.kind)) {
      const children = [];
      let cEnd = sym.startLine;
      for (const c of all) {
        if (c !== sym && c.startLine > sym.startLine && c.endLine <= sym.endLine && c.startLine > cEnd) {
          children.push(c);
          cEnd = Math.max(cEnd, c.endLine);
        }
      }
      const hdr = lang === "py" ? collapsePythonCallable(lines, sym.startLine, sym.endLine, true) : collapseBraceCallable(lines, sym.startLine, sym.endLine, lang, true);
      const ind = /^[ \t]*/.exec(lines[sym.startLine - 1])?.[0] ?? "";
      const fields = scanClassMemberFields(
        lines,
        hdr.headerEndLine,
        sym.endLine,
        children,
        lang,
        ind.replace(/\t/g, "    ").length
      );
      const members = [
        ...fields.map((f) => ({
          line: f.line,
          text: f.text,
          sym: null
        })),
        ...children.map((c) => ({ line: c.startLine, text: "", sym: c }))
      ].sort((a, b) => a.line - b.line);
      const hasClosing = lang !== "py" && sym.endLine > hdr.headerEndLine;
      const closingLine = hasClosing ? `${ind}}` : void 0;
      if (members.length === 0 && sym.endLine > hdr.headerEndLine) {
        const bodyLines = lang === "py" ? [`${ind}    ... # L${sym.startLine}-L${sym.endLine}`] : [`${ind}  // ... (L${sym.startLine}-L${sym.endLine})`, `${ind}}`];
        blocks.push({
          text: [...docLines, ...hdr.outLines, ...bodyLines].join("\n")
        });
      } else {
        const memberChunks = [];
        let mPrev = hdr.headerEndLine;
        for (const item of members) {
          if (!item.sym) {
            memberChunks.push(item.text);
            mPrev = Math.max(mPrev, item.line);
          } else {
            const c = item.sym;
            const cDoc = extractPrecedingDoc(lines, c.startLine - 1, mPrev, lang);
            const cBody = SKELETON_TYPE_KINDS.has(c.kind) ? renderTypeBlock(lines, c, lang) : lang === "py" ? collapsePythonCallable(lines, c.startLine, c.endLine).outLines : collapseBraceCallable(lines, c.startLine, c.endLine, lang).outLines;
            memberChunks.push([...cDoc, ...cBody].join("\n"));
            mPrev = Math.max(mPrev, c.endLine);
          }
        }
        const chunkLines = [
          ...docLines,
          ...hdr.outLines,
          ...memberChunks,
          ...closingLine ? [closingLine] : []
        ];
        const firstMemberLine = memberChunks[0]?.split("\n")[0] ?? "";
        const detectedIndent = /^[ \t]*/.exec(firstMemberLine)?.[0];
        const memberIndent = detectedIndent && detectedIndent.length > ind.length ? detectedIndent : lang === "py" ? `${ind}    ` : `${ind}  `;
        blocks.push({
          text: chunkLines.join("\n"),
          ...memberChunks.length > 0 ? {
            partial: {
              docLines,
              declLines: hdr.outLines,
              memberChunks,
              closingLine,
              memberIndent,
              unitLabel: "members"
            }
          } : {}
        });
      }
    } else if (sym.kind === "const") {
      const chunk = [...docLines];
      const first = lines[sym.startLine - 1];
      if (sym.endLine <= sym.startLine) {
        chunk.push(capSkeletonLine(first, 160));
      } else {
        const delim = findConstRhsDelimiter(first);
        if (delim?.kind === "{") {
          chunk.push(
            `${first.slice(0, delim.idx).trimEnd()} { ... } // L${sym.startLine}-L${sym.endLine}`
          );
        } else if (delim?.kind === "[") {
          chunk.push(
            `${first.slice(0, delim.idx).trimEnd()} [ ... ] // L${sym.startLine}-L${sym.endLine}`
          );
        } else {
          chunk.push(
            `${capSkeletonLine(first.trimEnd(), 120)} ... // L${sym.startLine}-L${sym.endLine}`
          );
        }
      }
      blocks.push({ text: chunk.join("\n") });
    } else if (lang === "py") {
      blocks.push({
        text: [
          ...docLines,
          ...collapsePythonCallable(lines, sym.startLine, sym.endLine).outLines
        ].join("\n")
      });
    } else {
      blocks.push({
        text: [
          ...docLines,
          ...collapseBraceCallable(lines, sym.startLine, sym.endLine, lang).outLines
        ].join("\n")
      });
    }
    prevEnd = Math.max(prevEnd, sym.endLine);
  }
  return {
    kind: "skeleton",
    header,
    blocks,
    fullText: `${header}
${blocks.map((b) => b.text).join("\n\n")}`
  };
}
function pickSkeletonOuterFooter(omitted, availChars, availBytes) {
  if (availChars < 0 || availBytes < 0) return null;
  if (omitted <= 0) return "";
  const candidates = [
    `
... (+${omitted} more skeleton items omitted; use read_file)`,
    `
... (+${omitted} more items omitted)`,
    `
... (+${omitted} omitted)`
  ];
  for (const cand of candidates) {
    if (cand.length <= availChars && Buffer.byteLength(cand, "utf8") <= availBytes) {
      return cand;
    }
  }
  return null;
}
function pickMemberOmissionLine(omitted, memberIndent, unitLabel, availChars, availBytes) {
  const candidates = [
    `
${memberIndent}... (+${omitted} more ${unitLabel} omitted)`,
    `
... (+${omitted} ${unitLabel} omitted)`,
    `
... (+${omitted} omitted)`
  ];
  for (const cand of candidates) {
    if (cand.length <= availChars && Buffer.byteLength(cand, "utf8") <= availBytes) {
      return cand;
    }
  }
  return null;
}
function packPartialSkeletonBlock(block, availChars, availBytes, requireMember) {
  if (availChars <= 0 || availBytes <= 0) return null;
  if (block.partial) {
    const {
      docLines,
      declLines,
      memberChunks,
      extraOmittedCount = 0,
      closingLine,
      memberIndent,
      unitLabel
    } = block.partial;
    const closeStr = closingLine ? `
${closingLine}` : "";
    const closeChars = closeStr.length;
    const closeBytes = Buffer.byteLength(closeStr, "utf8");
    const attempt = (headerLines) => {
      const hdrText = headerLines.join("\n");
      const hdrChars = hdrText.length;
      const hdrBytes = Buffer.byteLength(hdrText, "utf8");
      if (hdrChars > availChars || hdrBytes > availBytes) return null;
      let usedChars2 = hdrChars;
      let usedBytes2 = hdrBytes;
      const pickedMembers = [];
      let chosenOmit = "";
      let includeClose = closeStr.length > 0;
      for (let k = 0; k < memberChunks.length; k++) {
        const chunk = memberChunks[k];
        const cChars = 1 + chunk.length;
        const cBytes = 1 + Buffer.byteLength(chunk, "utf8");
        const remOmitted = memberChunks.length - (k + 1) + extraOmittedCount;
        const nextChars = usedChars2 + cChars;
        const nextBytes = usedBytes2 + cBytes;
        if (remOmitted === 0) {
          if (nextChars + closeChars <= availChars && nextBytes + closeBytes <= availBytes) {
            pickedMembers.push(chunk);
            usedChars2 = nextChars;
            usedBytes2 = nextBytes;
            chosenOmit = "";
            includeClose = closeStr.length > 0;
          }
          break;
        }
        const omitWithClose = pickMemberOmissionLine(
          remOmitted,
          memberIndent,
          unitLabel,
          availChars - nextChars - closeChars,
          availBytes - nextBytes - closeBytes
        );
        if (omitWithClose !== null) {
          pickedMembers.push(chunk);
          usedChars2 = nextChars;
          usedBytes2 = nextBytes;
          chosenOmit = omitWithClose;
          includeClose = closeStr.length > 0;
          continue;
        }
        break;
      }
      if (pickedMembers.length > 0) {
        const tail = `${chosenOmit}${includeClose ? closeStr : ""}`;
        const text = `${hdrText}
${pickedMembers.join("\n")}${tail}`;
        if (text.length <= availChars && Buffer.byteLength(text, "utf8") <= availBytes) {
          return { text, memberCount: pickedMembers.length };
        }
      }
      if (requireMember) return null;
      const totalOmitted = memberChunks.length + extraOmittedCount;
      const zeroOmitWithClose = pickMemberOmissionLine(
        totalOmitted,
        memberIndent,
        unitLabel,
        availChars - hdrChars - closeChars,
        availBytes - hdrBytes - closeBytes
      );
      if (zeroOmitWithClose !== null) {
        return {
          text: `${hdrText}${zeroOmitWithClose}${closeStr}`,
          memberCount: 0
        };
      }
      const zeroOmitNoClose = pickMemberOmissionLine(
        totalOmitted,
        memberIndent,
        unitLabel,
        availChars - hdrChars,
        availBytes - hdrBytes
      );
      if (zeroOmitNoClose !== null) {
        return { text: `${hdrText}${zeroOmitNoClose}`, memberCount: 0 };
      }
      return null;
    };
    if (docLines.length > 0) {
      const withDoc = attempt([...docLines, ...declLines]);
      if (withDoc && withDoc.memberCount > 0) return withDoc.text;
      const noDoc = attempt(declLines);
      if (noDoc && (noDoc.memberCount > 0 || !withDoc)) return noDoc.text;
      return withDoc?.text ?? null;
    }
    return attempt(declLines)?.text ?? null;
  }
  if (requireMember) return null;
  const rawLines = block.text.split("\n");
  if (rawLines.length <= 1) return null;
  const suffix = "\n... (truncated)";
  const suffixChars = suffix.length;
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const kept = [];
  let usedChars = 0;
  let usedBytes = 0;
  for (const line of rawLines) {
    const sep = kept.length === 0 ? 0 : 1;
    const nChars = usedChars + sep + line.length;
    const nBytes = usedBytes + sep + Buffer.byteLength(line, "utf8");
    if (nChars + suffixChars <= availChars && nBytes + suffixBytes <= availBytes) {
      kept.push(line);
      usedChars = nChars;
      usedBytes = nBytes;
    } else {
      break;
    }
  }
  return kept.length > 0 ? `${kept.join("\n")}${suffix}` : null;
}
function packSkeletonToBudget(header, blocks, charBudget, byteBudget) {
  const fullText = blocks.length > 0 ? `${header}
${blocks.map((b) => b.text).join("\n\n")}` : header;
  if (fullText.length <= charBudget && Buffer.byteLength(fullText, "utf8") <= byteBudget) {
    return { text: fullText, truncated: false };
  }
  const picked = [];
  let usedChars = header.length;
  let usedBytes = Buffer.byteLength(header, "utf8");
  let outerFooter = "";
  let emittedPartial = false;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    const sep = picked.length === 0 ? 1 : 2;
    const remAfter = blocks.length - (i + 1);
    const nChars = usedChars + sep + block.text.length;
    const nBytes = usedBytes + sep + Buffer.byteLength(block.text, "utf8");
    const candFooter = pickSkeletonOuterFooter(
      remAfter,
      charBudget - nChars,
      byteBudget - nBytes
    );
    if (candFooter !== null) {
      picked.push(block.text);
      usedChars = nChars;
      usedBytes = nBytes;
      outerFooter = candFooter;
      continue;
    }
    let chosenPartial = null;
    let chosenFooter = "";
    if (remAfter === 0) {
      chosenPartial = packPartialSkeletonBlock(
        block,
        charBudget - (usedChars + sep),
        byteBudget - (usedBytes + sep),
        picked.length > 0
      );
      chosenFooter = "";
    } else {
      const footerCands = [
        `
... (+${remAfter} more skeleton items omitted; use read_file)`,
        `
... (+${remAfter} more items omitted)`,
        `
... (+${remAfter} omitted)`
      ];
      for (const fc of footerCands) {
        const remC = charBudget - (usedChars + sep + fc.length);
        const remB = byteBudget - (usedBytes + sep + Buffer.byteLength(fc, "utf8"));
        if (remC <= 0 || remB <= 0) continue;
        const partial = packPartialSkeletonBlock(block, remC, remB, picked.length > 0);
        if (partial !== null) {
          chosenPartial = partial;
          chosenFooter = fc;
          break;
        }
      }
    }
    if (chosenPartial !== null) {
      picked.push(chosenPartial);
      usedChars += sep + chosenPartial.length;
      usedBytes += sep + Buffer.byteLength(chosenPartial, "utf8");
      outerFooter = chosenFooter;
      emittedPartial = true;
    } else if (picked.length > 0) {
      const totalOmitted = blocks.length - i;
      const recomputed = pickSkeletonOuterFooter(
        totalOmitted,
        charBudget - usedChars,
        byteBudget - usedBytes
      );
      if (recomputed !== null) {
        outerFooter = recomputed;
      }
    }
    break;
  }
  if (picked.length > 0) {
    return {
      text: `${header}
${picked.join("\n\n")}${outerFooter}`,
      truncated: emittedPartial || outerFooter.length > 0 || picked.length < blocks.length
    };
  }
  const fallbackFooter = pickSkeletonOuterFooter(
    blocks.length,
    charBudget - header.length,
    byteBudget - Buffer.byteLength(header, "utf8")
  );
  return {
    text: fallbackFooter ? `${header}${fallbackFooter}` : header,
    truncated: true
  };
}

// src/tools/outliners/sql.ts
var MAX_SQL_HEADER_LINE_CHARS = 512;
function isSqlIdentCharCode(code) {
  return code >= 65 && code <= 90 || code >= 97 && code <= 122 || code >= 48 && code <= 57 || code === 95 || code === 36;
}
function isSqlIdentStartCode(code) {
  return code >= 65 && code <= 90 || code >= 97 && code <= 122 || code === 95;
}
function matchesSqlKeywordAt(line, col, kwUpper) {
  const len = kwUpper.length;
  if (col + len > line.length) return false;
  for (let k = 0; k < len; k++) {
    const c = line.charCodeAt(col + k);
    const u = c >= 97 && c <= 122 ? c - 32 : c;
    if (u !== kwUpper.charCodeAt(k)) return false;
  }
  if (col + len < line.length && isSqlIdentCharCode(line.charCodeAt(col + len))) {
    return false;
  }
  return true;
}
function stripSqlCommentsForHeader(raw) {
  let out = "";
  let i = 0;
  let quote = null;
  while (i < raw.length) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (quote !== null) {
      out += ch;
      if (ch === quote && next === quote) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === "-" && next === "-") {
      while (i < raw.length && raw[i] !== "\n") i++;
      out += " ";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i++;
      i += 2;
      out += " ";
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") quote = ch;
    out += ch;
    i++;
  }
  return out;
}
function extractSqlQualifiedName(rest) {
  const parts = [];
  let i = 0;
  const len = rest.length;
  while (i < len && parts.length < 3) {
    while (i < len && /\s/.test(rest[i])) i++;
    if (i >= len) break;
    const ch = rest[i];
    if (ch === '"' || ch === "`") {
      const q = ch;
      i++;
      let buf = "";
      while (i < len) {
        if (rest[i] === q && rest[i + 1] === q) {
          buf += q;
          i += 2;
          continue;
        }
        if (rest[i] === q) {
          i++;
          break;
        }
        buf += rest[i];
        i++;
      }
      if (!buf) break;
      parts.push(buf);
    } else if (ch === "[") {
      i++;
      const start = i;
      while (i < len && rest[i] !== "]") i++;
      const buf = rest.slice(start, i).trim();
      if (i < len && rest[i] === "]") i++;
      if (!buf) break;
      parts.push(buf);
    } else if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      i++;
      while (i < len && /[\w$]/.test(rest[i])) i++;
      parts.push(rest.slice(start, i));
    } else {
      break;
    }
    let k = i;
    while (k < len && /\s/.test(rest[k])) k++;
    if (rest[k] === ".") {
      i = k + 1;
    } else {
      break;
    }
  }
  return parts.length > 0 ? parts.join(".") : null;
}
function parseSqlDdlHeader(rawHeader) {
  const cleaned = stripSqlCommentsForHeader(rawHeader).replace(/\s+/g, " ").trimStart();
  const createMatch = /^CREATE\s+(?:(?:OR\s+REPLACE|GLOBAL|LOCAL|TEMP(?:ORARY)?|UNLOGGED|EXTERNAL|VIRTUAL|MATERIALIZED|UNIQUE|FULLTEXT|SPATIAL|CLUSTERED|NONCLUSTERED|TRANSIENT|SECURE)\s+)*(TABLE|VIEW|INDEX|FUNCTION|PROCEDURE|TRIGGER|TYPE|SCHEMA|SEQUENCE)\b\s*(.*)$/i.exec(
    cleaned
  );
  if (createMatch && createMatch[1]) {
    const kind = createMatch[1].toLowerCase();
    let rest = (createMatch[2] ?? "").trimStart();
    for (let pass = 0; pass < 3; pass++) {
      const nextRest = rest.replace(/^CONCURRENTLY\b\s*/i, "").replace(/^IF\s+NOT\s+EXISTS\b\s*/i, "").replace(kind === "schema" ? /^AUTHORIZATION\b\s*/i : /^$/, "");
      if (nextRest === rest) break;
      rest = nextRest;
    }
    if (kind === "index" && /^ON\b\s+/i.test(rest)) {
      const tbl = extractSqlQualifiedName(rest.replace(/^ON\b\s+/i, ""));
      return tbl ? { kind, name: `on ${tbl}` } : null;
    }
    const name = extractSqlQualifiedName(rest);
    return name ? { kind, name } : null;
  }
  const alterMatch = /^ALTER\s+(?:FOREIGN\s+)?TABLE\b\s*(.*)$/i.exec(cleaned);
  if (alterMatch) {
    let rest = (alterMatch[1] ?? "").trimStart();
    for (let pass = 0; pass < 2; pass++) {
      const nextRest = rest.replace(/^IF\s+EXISTS\b\s*/i, "").replace(/^ONLY\b\s*/i, "");
      if (nextRest === rest) break;
      rest = nextRest;
    }
    const name = extractSqlQualifiedName(rest);
    return name ? { kind: "alter", name } : null;
  }
  return null;
}
function extractSqlSymbols(lines) {
  const symbols = [];
  let inBlockComment = false;
  let dollarTag = null;
  let inSingleQuote = false;
  let singleQuoteBackslash = false;
  let inDoubleQuote = false;
  let inBacktick = false;
  let parenDepth = 0;
  let beginDepth = 0;
  let caseDepth = 0;
  let atStatementStart = true;
  let activeSym = null;
  let lastCodeLine = 1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let col = 0;
    let seenCodeOnLine = false;
    while (col < line.length) {
      const ch = line[col];
      const next = line[col + 1];
      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          col += 2;
        } else {
          col++;
        }
        continue;
      }
      if (dollarTag !== null) {
        if (ch === "$" && line.startsWith(dollarTag, col)) {
          col += dollarTag.length;
          dollarTag = null;
          lastCodeLine = i + 1;
          seenCodeOnLine = true;
        } else {
          col++;
        }
        continue;
      }
      if (inSingleQuote) {
        if (singleQuoteBackslash && ch === "\\") {
          col += 2;
          continue;
        }
        if (ch === "'" && next === "'") {
          col += 2;
          continue;
        }
        if (ch === "'") {
          inSingleQuote = false;
          singleQuoteBackslash = false;
          lastCodeLine = i + 1;
        }
        col++;
        continue;
      }
      if (inDoubleQuote) {
        if (ch === '"' && next === '"') {
          col += 2;
          continue;
        }
        if (ch === '"') {
          inDoubleQuote = false;
          lastCodeLine = i + 1;
        }
        col++;
        continue;
      }
      if (inBacktick) {
        if (ch === "`" && next === "`") {
          col += 2;
          continue;
        }
        if (ch === "`") {
          inBacktick = false;
          lastCodeLine = i + 1;
        }
        col++;
        continue;
      }
      if (/\s/.test(ch)) {
        col++;
        continue;
      }
      if (ch === "-" && next === "-") {
        break;
      }
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        col += 2;
        continue;
      }
      if (!seenCodeOnLine && atStatementStart && ch === "\\") {
        break;
      }
      if (!seenCodeOnLine && parenDepth === 0 && beginDepth === 0 && matchesSqlKeywordAt(line, col, "GO") && /^\s*(?:--.*)?$/.test(line.slice(col + 2, col + 256))) {
        if (activeSym) {
          activeSym.endLine = Math.max(activeSym.startLine, lastCodeLine);
          activeSym = null;
        }
        atStatementStart = true;
        break;
      }
      if (atStatementStart || !seenCodeOnLine && parenDepth === 0 && beginDepth === 0) {
        const isDdlStart = matchesSqlKeywordAt(line, col, "CREATE") || matchesSqlKeywordAt(line, col, "ALTER");
        if (isDdlStart) {
          const headerWindow = [
            line.slice(col, col + MAX_SQL_HEADER_LINE_CHARS),
            (lines[i + 1] ?? "").slice(0, MAX_SQL_HEADER_LINE_CHARS),
            (lines[i + 2] ?? "").slice(0, MAX_SQL_HEADER_LINE_CHARS),
            (lines[i + 3] ?? "").slice(0, MAX_SQL_HEADER_LINE_CHARS)
          ].join("\n");
          const ddl = parseSqlDdlHeader(headerWindow);
          if (ddl) {
            if (activeSym) {
              activeSym.endLine = Math.max(activeSym.startLine, lastCodeLine);
            }
            activeSym = {
              kind: ddl.kind,
              name: ddl.name,
              startLine: i + 1,
              endLine: i + 1,
              depth: 0
            };
            symbols.push(activeSym);
            parenDepth = 0;
            beginDepth = 0;
            caseDepth = 0;
            atStatementStart = false;
          } else if (atStatementStart) {
            atStatementStart = false;
          }
        } else if (atStatementStart) {
          atStatementStart = false;
        }
      }
      seenCodeOnLine = true;
      lastCodeLine = i + 1;
      if (ch === "$" && (col === 0 || !isSqlIdentCharCode(line.charCodeAt(col - 1)))) {
        const dm = /^\$(?:[A-Za-z_]\w*)?\$/.exec(line.slice(col, col + 64));
        if (dm) {
          dollarTag = dm[0];
          col += dm[0].length;
          continue;
        }
      }
      if ((ch === "E" || ch === "e") && next === "'" && (col === 0 || !isSqlIdentCharCode(line.charCodeAt(col - 1)))) {
        inSingleQuote = true;
        singleQuoteBackslash = true;
        col += 2;
        continue;
      }
      if (ch === "'") {
        inSingleQuote = true;
        singleQuoteBackslash = false;
        col++;
        continue;
      }
      if (ch === '"') {
        inDoubleQuote = true;
        col++;
        continue;
      }
      if (ch === "`") {
        inBacktick = true;
        col++;
        continue;
      }
      if (ch === "(") {
        parenDepth++;
        col++;
        continue;
      }
      if (ch === ")") {
        parenDepth = Math.max(0, parenDepth - 1);
        col++;
        continue;
      }
      if (activeSym && parenDepth === 0 && (activeSym.kind === "function" || activeSym.kind === "procedure" || activeSym.kind === "trigger") && isSqlIdentStartCode(line.charCodeAt(col)) && (col === 0 || !isSqlIdentCharCode(line.charCodeAt(col - 1)))) {
        let wordEnd = col + 1;
        while (wordEnd < line.length && isSqlIdentCharCode(line.charCodeAt(wordEnd))) {
          wordEnd++;
        }
        const wordLen = wordEnd - col;
        if (wordLen === 5 || wordLen === 4 || wordLen === 3) {
          const upper = line.slice(col, wordEnd).toUpperCase();
          if (upper === "BEGIN") {
            const afterWord = line.slice(wordEnd, wordEnd + 32);
            if (!/^\s*(?:TRANSACTION\b|WORK\b)?\s*;/.test(afterWord)) {
              beginDepth++;
            }
            col = wordEnd;
            continue;
          }
          if (upper === "CASE") {
            caseDepth++;
            col = wordEnd;
            continue;
          }
          if (upper === "END") {
            const afterWord = line.slice(wordEnd, wordEnd + 32);
            const endCaseMatch = /^\s+CASE\b/i.exec(afterWord);
            if (endCaseMatch) {
              caseDepth = Math.max(0, caseDepth - 1);
              col = wordEnd + endCaseMatch[0].length;
              continue;
            }
            if (!/^\s+(?:IF|LOOP|WHILE|REPEAT)\b/i.test(afterWord)) {
              if (caseDepth > 0) {
                caseDepth--;
              } else {
                beginDepth = Math.max(0, beginDepth - 1);
              }
            }
            col = wordEnd;
            continue;
          }
        }
        col = wordEnd;
        continue;
      }
      if (ch === ";" && parenDepth === 0 && beginDepth === 0) {
        if (activeSym) {
          activeSym.endLine = i + 1;
          activeSym = null;
        }
        caseDepth = 0;
        atStatementStart = true;
        col++;
        continue;
      }
      col++;
    }
  }
  if (activeSym) {
    activeSym.endLine = Math.max(activeSym.startLine, lastCodeLine);
  }
  return symbols;
}

// src/tools/outliners/yaml.ts
function extractMarkdownSymbols(lines) {
  const headings = [];
  let activeFenceChar = null;
  let activeFenceLen = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (activeFenceChar !== null) {
      const closeMatch = /^(`{3,}|~{3,})\s*$/.exec(trimmed);
      if (closeMatch && closeMatch[1][0] === activeFenceChar && closeMatch[1].length >= activeFenceLen) {
        activeFenceChar = null;
        activeFenceLen = 0;
      }
      continue;
    }
    const openMatch = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
    if (openMatch) {
      const marker = openMatch[1];
      const info = openMatch[2] ?? "";
      if (marker[0] !== "`" || !info.includes("`")) {
        activeFenceChar = marker[0];
        activeFenceLen = marker.length;
        continue;
      }
    }
    const m = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    if (m) {
      headings.push({ level: m[1].length, text: m[2].trim(), line: i + 1 });
    }
  }
  return headings.map((h, idx) => {
    let endLine = lines.length;
    for (let j = idx + 1; j < headings.length; j++) {
      if (headings[j].level <= h.level) {
        endLine = headings[j].line - 1;
        break;
      }
    }
    return {
      kind: `h${h.level}`,
      name: h.text,
      startLine: h.line,
      endLine: Math.max(h.line, endLine),
      depth: Math.min(2, h.level - 1)
    };
  });
}
var YAML_SECTION_PARENTS = new Set(
  "jobs services packages paths components environments workflows stages pipelines containers volumes networks resources definitions schemas scripts tasks targets profiles spec".split(
    " "
  )
);
var YAML_KEY_RE = /^(?:"((?:[^"\\]|\\.)+)"|'((?:[^']|'')+)'|([A-Za-z0-9_./{}-]+))\s*:(?:\s*(?:#.*)?$|\s+([\s\S]*))$/;
var YAML_BLOCK_SCALAR_TAIL_RE = /^(?:(?:![^\s]+|&[^\s]+)\s+)*[|>](?:[+-]|\d+[+-]?|[+-]\d+)?(?:\s+#.*|\s*)$/;
function extractJsonYamlSymbols(lines, isJson) {
  const symbols = [];
  if (isJson) {
    const stack = [];
    const activeSymStack = [];
    let inString = false;
    let escape = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (let c = 0; c < line.length; c++) {
        const ch = line[c];
        if (escape) {
          escape = false;
          continue;
        }
        if (inString) {
          if (ch === "\\") escape = true;
          else if (ch === '"') inString = false;
          continue;
        }
        if (ch === "/" && line[c + 1] === "/") break;
        if (ch === '"') {
          if (stack.length === 1 && stack[0] === "{") {
            let endQuote = c + 1;
            let strEsc = false;
            while (endQuote < line.length) {
              const sc = line[endQuote];
              if (strEsc) strEsc = false;
              else if (sc === "\\") strEsc = true;
              else if (sc === '"') break;
              endQuote++;
            }
            if (endQuote < line.length) {
              const keyName = line.slice(c + 1, endQuote);
              let colonIdx = endQuote + 1;
              while (colonIdx < line.length && /\s/.test(line[colonIdx])) {
                colonIdx++;
              }
              if (line[colonIdx] === ":") {
                if (activeSymStack[0]) {
                  activeSymStack[0].endLine = Math.max(
                    activeSymStack[0].startLine,
                    i
                  );
                }
                const entry = {
                  kind: "key",
                  name: keyName,
                  startLine: i + 1,
                  endLine: i + 1,
                  depth: 0
                };
                symbols.push(entry);
                activeSymStack[0] = entry;
                c = colonIdx;
                continue;
              }
            }
          }
          inString = true;
          continue;
        }
        if (ch === "{" || ch === "[") {
          stack.push(ch);
          if (stack.length === 1) activeSymStack[0] = null;
        } else if (ch === "}" || ch === "]") {
          if (stack.length === 1 && activeSymStack[0]) {
            activeSymStack[0].endLine = Math.max(
              activeSymStack[0].startLine,
              i > activeSymStack[0].startLine - 1 ? i : i + 1
            );
            activeSymStack[0] = null;
          }
          stack.pop();
        } else if (ch === "," && stack.length === 1 && activeSymStack[0]) {
          activeSymStack[0].endLine = i + 1;
          activeSymStack[0] = null;
        }
      }
    }
    if (activeSymStack[0]) {
      activeSymStack[0].endLine = Math.max(
        activeSymStack[0].startLine,
        lines.length
      );
    }
    return symbols;
  }
  const rawEntries = [];
  let blockScalarBaseIndent = null;
  let flowDepth = 0;
  let multiQuote = null;
  let seqItemIndent = null;
  const scanYamlFlowFrom = (text, startCol, initialCanOpen) => {
    let lineQuote = null;
    let canOpen = initialCanOpen;
    for (let c = startCol; c < text.length; c++) {
      const ch = text[c];
      if (lineQuote !== null) {
        if (lineQuote === '"' && ch === "\\") {
          c++;
          continue;
        }
        if (lineQuote === "'" && ch === "'" && text[c + 1] === "'") {
          c++;
          continue;
        }
        if (ch === lineQuote) {
          lineQuote = null;
          canOpen = false;
        }
        continue;
      }
      if (ch === " " || ch === "	") continue;
      if (ch === "#" && (c === 0 || /\s/.test(text[c - 1]))) break;
      if (canOpen && (ch === '"' || ch === "'")) {
        lineQuote = ch;
        canOpen = false;
        continue;
      }
      if (canOpen && (ch === "{" || ch === "[")) {
        flowDepth++;
        canOpen = true;
        continue;
      }
      if (ch === "}" || ch === "]") {
        flowDepth = Math.max(0, flowDepth - 1);
        canOpen = false;
        if (flowDepth === 0) break;
        continue;
      }
      if (ch === ",") {
        canOpen = true;
        continue;
      }
      if (ch === ":") {
        const next = text[c + 1];
        if (next === void 0 || /\s|[,}\]]/.test(next)) {
          canOpen = true;
          continue;
        }
      }
      canOpen = false;
    }
    if (lineQuote !== null) {
      multiQuote = lineQuote;
    }
  };
  const scanYamlValueBoundary = (valueText) => {
    let c = 0;
    const len = valueText.length;
    while (c < len) {
      while (c < len && (valueText[c] === " " || valueText[c] === "	")) c++;
      if (c >= len) return;
      const ch = valueText[c];
      if (ch === "!" || ch === "&") {
        while (c < len && valueText[c] !== " " && valueText[c] !== "	") c++;
        continue;
      }
      if (ch === "#") return;
      if (ch === '"' || ch === "'") {
        const q = ch;
        c++;
        while (c < len) {
          if (q === '"' && valueText[c] === "\\") {
            c += 2;
            continue;
          }
          if (q === "'" && valueText[c] === "'" && valueText[c + 1] === "'") {
            c += 2;
            continue;
          }
          if (valueText[c] === q) {
            return;
          }
          c++;
        }
        multiQuote = q;
        return;
      }
      if (ch === "{" || ch === "[") {
        flowDepth++;
        scanYamlFlowFrom(valueText, c + 1, true);
        return;
      }
      return;
    }
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    let indent = 0;
    let wsChars = 0;
    for (let c = 0; c < line.length; c++) {
      if (line[c] === " ") {
        indent += 1;
        wsChars++;
      } else if (line[c] === "	") {
        indent += 2;
        wsChars++;
      } else {
        break;
      }
    }
    if (blockScalarBaseIndent !== null) {
      if (!trimmed) continue;
      if (indent > blockScalarBaseIndent) continue;
      blockScalarBaseIndent = null;
    }
    if (multiQuote !== null) {
      let resumeCol = -1;
      for (let c = 0; c < line.length; c++) {
        if (multiQuote === '"' && line[c] === "\\") {
          c++;
          continue;
        }
        if (multiQuote === "'" && line[c] === "'" && line[c + 1] === "'") {
          c++;
          continue;
        }
        if (line[c] === multiQuote) {
          multiQuote = null;
          resumeCol = c + 1;
          break;
        }
      }
      if (multiQuote === null && resumeCol >= 0 && flowDepth > 0) {
        scanYamlFlowFrom(line, resumeCol, false);
      }
      continue;
    }
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (indent === 0 && /^(?:---|\.\.\.)(?:\s+#.*|\s*)$/.test(trimmed)) {
      rawEntries.push({
        lineNum: i + 1,
        indent: 0,
        keyName: "",
        hasInlineScalarValue: false,
        isDocBoundary: true
      });
      flowDepth = 0;
      seqItemIndent = null;
      continue;
    }
    const wasInFlow = flowDepth > 0;
    const afterIndent = line.slice(wsChars);
    if (wasInFlow) {
      scanYamlFlowFrom(line, wsChars, true);
      continue;
    }
    const isSeqItem = /^-(?:\s|$)/.test(afterIndent);
    if (isSeqItem) {
      if (seqItemIndent === null || indent < seqItemIndent) {
        seqItemIndent = indent;
      }
      const seqRest = afterIndent.slice(1).trimStart();
      if (YAML_BLOCK_SCALAR_TAIL_RE.test(seqRest)) {
        blockScalarBaseIndent = indent;
        continue;
      }
      const seqKeyMatch = YAML_KEY_RE.exec(seqRest);
      if (seqKeyMatch) {
        const seqTail = (seqKeyMatch[4] ?? "").trim();
        if (YAML_BLOCK_SCALAR_TAIL_RE.test(seqTail)) {
          blockScalarBaseIndent = indent;
          continue;
        }
        scanYamlValueBoundary(seqTail);
      } else {
        scanYamlValueBoundary(seqRest);
      }
      continue;
    }
    if (seqItemIndent !== null && indent <= seqItemIndent) {
      seqItemIndent = null;
    }
    const insideSeqItem = seqItemIndent !== null && indent > seqItemIndent;
    const km = YAML_KEY_RE.exec(afterIndent);
    const matchedKey = km?.[1] || km?.[2] || km?.[3];
    const inlineTail = (km?.[4] ?? "").trim();
    if (matchedKey && YAML_BLOCK_SCALAR_TAIL_RE.test(inlineTail)) {
      if (!insideSeqItem) {
        rawEntries.push({
          lineNum: i + 1,
          indent,
          keyName: matchedKey,
          hasInlineScalarValue: true
        });
      }
      blockScalarBaseIndent = indent;
      continue;
    }
    if (matchedKey) {
      scanYamlValueBoundary(inlineTail);
      if (!insideSeqItem) {
        rawEntries.push({
          lineNum: i + 1,
          indent,
          keyName: matchedKey,
          hasInlineScalarValue: inlineTail.length > 0 && !inlineTail.startsWith("#")
        });
      }
    } else {
      scanYamlValueBoundary(afterIndent);
    }
  }
  const trimTrailingBlankYamlLine = (startLine, rawEndLine) => {
    let end = rawEndLine;
    while (end > startLine && !(lines[end - 1] ?? "").trim()) {
      end--;
    }
    return Math.max(startLine, end);
  };
  const topIndices = [];
  for (let r = 0; r < rawEntries.length; r++) {
    if (rawEntries[r].indent === 0) topIndices.push(r);
  }
  for (let t = 0; t < topIndices.length; t++) {
    const rawIdx = topIndices[t];
    const entry = rawEntries[rawIdx];
    if (entry.isDocBoundary) continue;
    const nextTopRawIdx = t + 1 < topIndices.length ? topIndices[t + 1] : -1;
    const rawBound = nextTopRawIdx >= 0 ? rawEntries[nextTopRawIdx].lineNum - 1 : lines.length;
    const parentEndLine = trimTrailingBlankYamlLine(entry.lineNum, rawBound);
    symbols.push({
      kind: "key",
      name: entry.keyName,
      startLine: entry.lineNum,
      endLine: parentEndLine,
      depth: 0
    });
    if (!entry.hasInlineScalarValue) {
      const sliceEnd = nextTopRawIdx >= 0 ? nextTopRawIdx : rawEntries.length;
      let childIndent = Infinity;
      for (let k = rawIdx + 1; k < sliceEnd; k++) {
        const cand = rawEntries[k];
        if (cand.indent > 0 && cand.indent < childIndent) {
          childIndent = cand.indent;
        }
      }
      if (Number.isFinite(childIndent)) {
        const children = rawEntries.slice(rawIdx + 1, sliceEnd).filter((c) => c.indent === childIndent);
        const parentSpan = parentEndLine - entry.lineNum;
        const shouldExpandChildren = children.length >= 2 || children.length === 1 && parentSpan >= 3 && (YAML_SECTION_PARENTS.has(entry.keyName) || parentSpan >= 6);
        if (shouldExpandChildren) {
          for (let cIdx = 0; cIdx < children.length; cIdx++) {
            const child = children[cIdx];
            const rawChildEnd = cIdx + 1 < children.length ? children[cIdx + 1].lineNum - 1 : parentEndLine;
            symbols.push({
              kind: "section",
              name: `${entry.keyName}.${child.keyName}`,
              startLine: child.lineNum,
              endLine: trimTrailingBlankYamlLine(child.lineNum, rawChildEnd),
              depth: 1
            });
          }
        }
      }
    }
  }
  return symbols;
}

// src/tools/outliners/index.ts
function cLikeDialectForExt(ext) {
  switch (ext) {
    case ".cs":
      return "csharp";
    case ".java":
      return "java";
    case ".kt":
    case ".kts":
      return "kotlin";
    case ".swift":
      return "swift";
    default:
      return "c-cpp";
  }
}
function extractSymbolsFromLines(filePath, lines) {
  const base = path11.basename(filePath).toLowerCase();
  const ext = path11.extname(filePath).toLowerCase();
  if (base === "dockerfile" || base.startsWith("dockerfile.") || base === "containerfile" || base.startsWith("containerfile.") || ext === ".dockerfile" || ext === ".containerfile") {
    return extractDockerfileSymbols(lines);
  }
  if (base === "makefile" || base === "gnumakefile" || base.startsWith("makefile.") || ext === ".mk" || ext === ".mak") {
    return extractMakefileSymbols(lines);
  }
  switch (ext) {
    case ".ts":
    case ".tsx":
    case ".mts":
    case ".cts":
    case ".js":
    case ".jsx":
    case ".mjs":
    case ".cjs":
      return extractTsJsSymbols(lines);
    case ".html":
    case ".htm":
      return extractHtmlSymbols(lines);
    case ".vue":
      return extractSfcSymbols(lines, "vue");
    case ".svelte":
      return extractSfcSymbols(lines, "svelte");
    case ".astro":
      return extractAstroSymbols(lines);
    case ".css":
    case ".scss":
    case ".less":
    case ".pcss":
      return extractCssSymbols(lines);
    case ".py":
    case ".pyi":
      return extractPythonSymbols(lines);
    case ".gd":
      return extractGdScriptSymbols(lines);
    case ".go":
      return extractGoSymbols(lines);
    case ".rs":
      return extractRustSymbols(lines);
    case ".java":
    case ".kt":
    case ".kts":
    case ".cs":
    case ".swift":
    case ".c":
    case ".cc":
    case ".cpp":
    case ".cxx":
    case ".hh":
    case ".hpp":
    case ".hxx":
      return extractCLikeSymbols(lines, cLikeDialectForExt(ext));
    case ".h":
      if (lines.some((l) => /^\s*@(?:interface|protocol|implementation)\b/.test(l))) {
        return extractObjCSymbols(lines);
      }
      return extractCLikeSymbols(lines, "c-cpp");
    case ".m":
    case ".mm":
      return extractObjCSymbols(lines);
    case ".lua":
      return extractLuaSymbols(lines);
    case ".sh":
    case ".bash":
    case ".zsh":
      return extractShellSymbols(lines);
    case ".md":
    case ".mdx":
      return extractMarkdownSymbols(lines);
    case ".json":
      return extractJsonYamlSymbols(lines, true);
    case ".yaml":
    case ".yml":
      return extractJsonYamlSymbols(lines, false);
    case ".sql":
      return extractSqlSymbols(lines);
    case ".proto":
      return extractProtoSymbols(lines);
    case ".graphql":
    case ".gql":
    case ".graphqls":
      return extractGraphqlSymbols(lines);
    case ".tf":
    case ".tfvars":
    case ".hcl":
      return extractTerraformSymbols(lines);
    default:
      return extractTsJsSymbols(lines);
  }
}
function extractSymbols(filePath, content) {
  const normalized = content.startsWith("\uFEFF") ? content.slice(1) : content;
  const lines = normalized.replace(/\r\n/g, "\n").split("\n");
  return extractSymbolsFromLines(filePath, lines);
}

// src/tools/batch-search.ts
var MAX_CONTEXT_LINES = 20;
var DEFAULT_BATCH_SEARCH_CALL_TIMEOUT_MS = 6e4;
var DEFAULT_WALK_TIMEOUT_MS = 12e3;
var DEFAULT_WALK_MAX_DIRS = 2e4;
function getRemainingMs(deadline) {
  return Math.max(0, deadline - Date.now());
}
function getEffectiveWalkTimeoutMs(budget) {
  return Math.min(budget.walkTimeoutMs, getRemainingMs(budget.callDeadline));
}
var READONLY_GIT_SUBCOMMANDS = /* @__PURE__ */ new Set([
  "status",
  "diff",
  "log",
  "show",
  "branch",
  "rev-parse",
  "ls-files",
  "ls-tree",
  "blame",
  "shortlog",
  "describe",
  "tag",
  "remote",
  "grep",
  "rev-list",
  "cat-file"
]);
var FORBIDDEN_GIT_GLOBAL_FLAGS = /* @__PURE__ */ new Set([
  "-c",
  "--config",
  "--config-env",
  "--exec-path",
  "--ext-diff",
  "--textconv",
  "--output",
  "--exec",
  "--upload-pack",
  "--git-dir",
  "--work-tree"
]);
var ALLOWED_BRANCH_BOOL_FLAGS = /* @__PURE__ */ new Set([
  "--all",
  "--remotes",
  "--verbose",
  "--list",
  "--show-current",
  "--no-abbrev",
  "--no-color",
  "--ignore-case",
  "--omit-empty",
  "--no-column",
  "--quiet"
]);
var ALLOWED_BRANCH_EQ_ONLY_OPTIONAL_FLAGS = /* @__PURE__ */ new Set([
  "--abbrev",
  "--color",
  "--column"
]);
var ALLOWED_BRANCH_COMMIT_OPTIONAL_FLAGS = /* @__PURE__ */ new Set([
  "--merged",
  "--no-merged"
]);
var ALLOWED_BRANCH_COMMIT_VALUE_FLAGS = /* @__PURE__ */ new Set([
  "--contains",
  "--no-contains",
  "--points-at"
]);
var ALLOWED_BRANCH_VALUE_FLAGS = /* @__PURE__ */ new Set([
  "--contains",
  "--no-contains",
  "--points-at",
  "--sort",
  "--format"
]);
var ALLOWED_BRANCH_SHORT_CHARS = /* @__PURE__ */ new Set(["a", "r", "v", "l", "q", "i"]);
var ALLOWED_TAG_BOOL_FLAGS = /* @__PURE__ */ new Set([
  "--list",
  "--no-color",
  "--ignore-case",
  "--omit-empty",
  "--no-column"
]);
var ALLOWED_TAG_EQ_ONLY_OPTIONAL_FLAGS = /* @__PURE__ */ new Set([
  "--color",
  "--column"
]);
var ALLOWED_TAG_COMMIT_OPTIONAL_FLAGS = /* @__PURE__ */ new Set([
  "--merged",
  "--no-merged"
]);
var ALLOWED_TAG_COMMIT_VALUE_FLAGS = /* @__PURE__ */ new Set([
  "--contains",
  "--no-contains",
  "--points-at"
]);
var ALLOWED_TAG_VALUE_FLAGS = /* @__PURE__ */ new Set([
  "--contains",
  "--no-contains",
  "--points-at",
  "--sort",
  "--format"
]);
var ALLOWED_TAG_SHORT_CHARS = /* @__PURE__ */ new Set(["l", "i"]);
var ALLOWED_REMOTE_SUBCOMMANDS = /* @__PURE__ */ new Set(["show", "get-url"]);
var GREP_SHORT_VALUE_CHARS = /* @__PURE__ */ new Set(["e", "f"]);
var GREP_SHORT_NUMERIC_VALUE_CHARS = /* @__PURE__ */ new Set(["A", "B", "C", "m"]);
var GREP_LONG_NUMERIC_VALUE_FLAGS = /* @__PURE__ */ new Set([
  "--context",
  "--before-context",
  "--after-context",
  "--max-count",
  "--max-depth",
  "--threads"
]);
var ALLOWED_GREP_SHORT_BOOL_CHARS = /* @__PURE__ */ new Set([
  "v",
  "i",
  "w",
  "a",
  "I",
  "r",
  "E",
  "G",
  "F",
  "P",
  "n",
  "h",
  "H",
  "l",
  "L",
  "z",
  "o",
  "c",
  "p",
  "W",
  "q",
  "0",
  "1",
  "2",
  "3",
  "4",
  "5",
  "6",
  "7",
  "8",
  "9"
]);
var GREP_NUMERIC_VALUE_RE = /^\d+[kKmMgG]?$/;
var GREP_SEPARATE_NUMERIC_VALUE_RE = /^[+-]?\d+[kKmMgG]?$/;
var ALLOWED_CAT_FILE_SHORT_FLAGS = /* @__PURE__ */ new Set(["-t", "-s", "-p", "-e"]);
var ALLOWED_CAT_FILE_LONG_FLAGS = /* @__PURE__ */ new Set([
  "--allow-unknown-type",
  "--use-mailmap",
  "--no-use-mailmap",
  "--mailmap",
  "--no-mailmap"
]);
function tokenizeArgs(input) {
  const tokens = [];
  let current = "";
  let quote = null;
  let escape = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (quote) {
    throw new Error("Unterminated quote in git query");
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}
function validateReadonlyGitArgs(pattern) {
  const rawTokens = tokenizeArgs(pattern.trim());
  const tokens = rawTokens[0] === "git" ? rawTokens.slice(1) : rawTokens;
  if (tokens.length === 0) {
    throw new Error("Empty git query. Example: 'status --short' or 'log -n 5 --oneline'");
  }
  const subcmd = tokens[0];
  if (subcmd.startsWith("-")) {
    throw new Error(
      `Git query must start with a read-only subcommand (got '${subcmd}')`
    );
  }
  if (!READONLY_GIT_SUBCOMMANDS.has(subcmd)) {
    throw new Error(
      `Git subcommand '${subcmd}' is not allowed in batch_search (read-only only: ${[...READONLY_GIT_SUBCOMMANDS].join(", ")})`
    );
  }
  const rest = tokens.slice(1);
  for (const arg of rest) {
    if (arg === "&&" || arg === "||" || arg === ";" || arg === "|") {
      throw new Error(
        `Shell operator '${arg}' is not supported in git queries; split chained commands into separate batch_search queries`
      );
    }
    const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    const isGrepCountShortFlag = subcmd === "grep" && arg.startsWith("-c") && !arg.includes("=");
    if (!isGrepCountShortFlag && (FORBIDDEN_GIT_GLOBAL_FLAGS.has(flagName) || arg.startsWith("--output=") || flagName === "--ext" || flagName.startsWith("--ext-") || flagName.startsWith("--textc") || arg.startsWith("-c") && arg.length > 2)) {
      throw new Error(`Flag '${arg}' is not allowed in read-only git query`);
    }
  }
  if (subcmd === "status") {
    for (const arg of rest) {
      if (arg === "--") break;
      if (arg.startsWith("--")) {
        const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
        if (flagName.startsWith("--v")) {
          throw new Error(
            `Flag '${arg}' is not allowed in read-only git status query (verbose status executes diff textconv; use 'diff' instead)`
          );
        }
      } else if (arg.startsWith("-") && arg.length > 1) {
        for (const ch of arg.slice(1)) {
          if (ch === "u" || ch === "M") break;
          if (ch === "v") {
            throw new Error(
              `Flag '${arg}' is not allowed in read-only git status query (verbose status executes diff textconv; use 'diff' instead)`
            );
          }
        }
      }
    }
  } else if (subcmd === "branch") {
    let hasListFlag = false;
    let expectValue = false;
    let expectNonFlagCommit = false;
    for (const arg of rest) {
      if (expectValue) {
        expectValue = false;
        continue;
      }
      if (expectNonFlagCommit) {
        expectNonFlagCommit = false;
        if (arg.startsWith("-")) {
          throw new Error(
            `Expected commit ref after commit filter flag (got '${arg}')`
          );
        }
        continue;
      }
      if (arg === "--") {
        if (!hasListFlag) {
          throw new Error(
            "Positional branch arguments are only allowed with --list in read-only mode"
          );
        }
        break;
      }
      if (arg.startsWith("--")) {
        const eqIdx = arg.indexOf("=");
        const flagName = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;
        if (eqIdx !== -1) {
          if (!ALLOWED_BRANCH_VALUE_FLAGS.has(flagName) && !ALLOWED_BRANCH_EQ_ONLY_OPTIONAL_FLAGS.has(flagName) && !ALLOWED_BRANCH_COMMIT_OPTIONAL_FLAGS.has(flagName)) {
            throw new Error(`Flag '${arg}' is not allowed in read-only git branch query`);
          }
        } else if (ALLOWED_BRANCH_COMMIT_VALUE_FLAGS.has(flagName)) {
          expectNonFlagCommit = true;
          hasListFlag = true;
        } else if (ALLOWED_BRANCH_COMMIT_OPTIONAL_FLAGS.has(flagName)) {
          expectNonFlagCommit = true;
          hasListFlag = true;
        } else if (ALLOWED_BRANCH_VALUE_FLAGS.has(flagName)) {
          expectValue = true;
        } else if (!ALLOWED_BRANCH_BOOL_FLAGS.has(flagName) && !ALLOWED_BRANCH_EQ_ONLY_OPTIONAL_FLAGS.has(flagName)) {
          throw new Error(`Flag '${arg}' is not allowed in read-only git branch query`);
        }
        if (flagName === "--list" || ALLOWED_BRANCH_COMMIT_OPTIONAL_FLAGS.has(flagName) || ALLOWED_BRANCH_COMMIT_VALUE_FLAGS.has(flagName)) {
          hasListFlag = true;
        }
      } else if (arg.startsWith("-") && arg.length > 1) {
        for (const ch of arg.slice(1)) {
          if (!ALLOWED_BRANCH_SHORT_CHARS.has(ch)) {
            throw new Error(`Flag '${arg}' is not allowed in read-only git branch query`);
          }
          if (ch === "l") hasListFlag = true;
        }
      } else if (!hasListFlag) {
        throw new Error(
          `Positional branch argument '${arg}' is only allowed with --list in read-only mode`
        );
      }
    }
  } else if (subcmd === "tag") {
    let allowsPositionals = false;
    let expectValue = false;
    let expectNonFlagCommit = false;
    for (const arg of rest) {
      if (expectValue) {
        expectValue = false;
        continue;
      }
      if (expectNonFlagCommit) {
        expectNonFlagCommit = false;
        if (arg.startsWith("-")) {
          throw new Error(
            `Expected commit ref after commit filter flag (got '${arg}')`
          );
        }
        continue;
      }
      if (arg === "--") {
        if (!allowsPositionals) {
          throw new Error(
            "Positional tag arguments are only allowed with --list in read-only mode"
          );
        }
        break;
      }
      if (arg.startsWith("--")) {
        const eqIdx = arg.indexOf("=");
        const flagName = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;
        if (eqIdx !== -1) {
          if (!ALLOWED_TAG_VALUE_FLAGS.has(flagName) && !ALLOWED_TAG_EQ_ONLY_OPTIONAL_FLAGS.has(flagName) && !ALLOWED_TAG_COMMIT_OPTIONAL_FLAGS.has(flagName)) {
            throw new Error(`Flag '${arg}' is not allowed in read-only git tag query`);
          }
        } else if (ALLOWED_TAG_COMMIT_VALUE_FLAGS.has(flagName)) {
          expectNonFlagCommit = true;
          allowsPositionals = true;
        } else if (ALLOWED_TAG_COMMIT_OPTIONAL_FLAGS.has(flagName)) {
          expectNonFlagCommit = true;
          allowsPositionals = true;
        } else if (ALLOWED_TAG_VALUE_FLAGS.has(flagName)) {
          expectValue = true;
        } else if (!ALLOWED_TAG_BOOL_FLAGS.has(flagName) && !ALLOWED_TAG_EQ_ONLY_OPTIONAL_FLAGS.has(flagName)) {
          throw new Error(`Flag '${arg}' is not allowed in read-only git tag query`);
        }
        if (flagName === "--list" || ALLOWED_TAG_COMMIT_OPTIONAL_FLAGS.has(flagName) || ALLOWED_TAG_COMMIT_VALUE_FLAGS.has(flagName)) {
          allowsPositionals = true;
        }
      } else if (arg.startsWith("-") && arg.length > 1) {
        if (/^-n\d*$/.test(arg)) {
          allowsPositionals = true;
        } else {
          for (const ch of arg.slice(1)) {
            if (!ALLOWED_TAG_SHORT_CHARS.has(ch)) {
              throw new Error(`Flag '${arg}' is not allowed in read-only git tag query`);
            }
            if (ch === "l") allowsPositionals = true;
          }
        }
      } else if (!allowsPositionals) {
        throw new Error(
          `Positional tag argument '${arg}' is only allowed with --list in read-only mode`
        );
      }
    }
  } else if (subcmd === "remote") {
    let remoteSubcmd = null;
    for (const arg of rest) {
      if (!remoteSubcmd) {
        if (arg === "-v" || arg === "--verbose") continue;
        if (arg.startsWith("-")) {
          throw new Error(`Flag '${arg}' is not allowed in read-only git remote query`);
        }
        if (!ALLOWED_REMOTE_SUBCOMMANDS.has(arg)) {
          throw new Error(`Mutating git remote subcommand '${arg}' is not allowed`);
        }
        remoteSubcmd = arg;
      } else if (arg.startsWith("-")) {
        const okFlag = remoteSubcmd === "show" && arg === "-n" || remoteSubcmd === "get-url" && (arg === "--push" || arg === "--all");
        if (!okFlag) {
          throw new Error(
            `Flag '${arg}' is not allowed for read-only git remote ${remoteSubcmd}`
          );
        }
      } else if (arg.includes("://") || arg.includes(":") || arg.includes("/") || arg.includes("\\")) {
        throw new Error(
          `Remote target '${arg}' must be a configured remote name, not a URL or path`
        );
      }
    }
  } else if (subcmd === "grep") {
    let expectValue = false;
    let expectNumericValue = false;
    for (const arg of rest) {
      if (expectValue) {
        expectValue = false;
        continue;
      }
      if (expectNumericValue) {
        expectNumericValue = false;
        if (!GREP_SEPARATE_NUMERIC_VALUE_RE.test(arg)) {
          throw new Error(`Flag '${arg}' is not allowed in read-only git grep query`);
        }
        continue;
      }
      if (arg === "--") {
        break;
      }
      if (arg.startsWith("--")) {
        const eqIdx = arg.indexOf("=");
        const flagName = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;
        if (flagName.startsWith("--op") || flagName.startsWith("--no-ind")) {
          throw new Error(`Flag '${arg}' is not allowed in read-only git grep query`);
        }
        if (eqIdx === -1 && GREP_LONG_NUMERIC_VALUE_FLAGS.has(flagName)) {
          expectNumericValue = true;
        }
      } else if (arg.startsWith("-") && arg.length > 1) {
        const chars = arg.slice(1);
        for (let i = 0; i < chars.length; i++) {
          const ch = chars[i];
          if (GREP_SHORT_NUMERIC_VALUE_CHARS.has(ch)) {
            const tail = chars.slice(i + 1);
            if (tail.length > 0) {
              if (!GREP_NUMERIC_VALUE_RE.test(tail)) {
                throw new Error(`Flag '${arg}' is not allowed in read-only git grep query`);
              }
            } else {
              expectNumericValue = true;
            }
            break;
          }
          if (GREP_SHORT_VALUE_CHARS.has(ch)) {
            if (i === chars.length - 1) {
              expectValue = true;
            }
            break;
          }
          if (!ALLOWED_GREP_SHORT_BOOL_CHARS.has(ch)) {
            throw new Error(`Flag '${arg}' is not allowed in read-only git grep query`);
          }
        }
      }
    }
  } else if (subcmd === "rev-list") {
    for (const arg of rest) {
      if (arg === "--") {
        break;
      }
      if (arg.startsWith("--")) {
        const eqIdx = arg.indexOf("=");
        const flagName = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;
        if (flagName.startsWith("--std")) {
          throw new Error(`Flag '${arg}' is not allowed in read-only git rev-list query`);
        }
      }
    }
  } else if (subcmd === "cat-file") {
    for (const arg of rest) {
      if (arg === "--") {
        break;
      }
      if (arg.startsWith("-")) {
        if (!ALLOWED_CAT_FILE_SHORT_FLAGS.has(arg) && !ALLOWED_CAT_FILE_LONG_FLAGS.has(arg)) {
          throw new Error(`Flag '${arg}' is not allowed in read-only git cat-file query`);
        }
      }
    }
  }
  return ["--no-pager", subcmd, ...rest];
}
var FILE_TYPE_GLOBS = {
  ts: ["*.ts", "*.tsx", "*.mts", "*.cts"],
  typescript: ["*.ts", "*.tsx", "*.mts", "*.cts"],
  js: ["*.js", "*.jsx", "*.mjs", "*.cjs"],
  javascript: ["*.js", "*.jsx", "*.mjs", "*.cjs"],
  py: ["*.py", "*.pyi"],
  python: ["*.py", "*.pyi"],
  go: ["*.go"],
  gd: ["*.gd"],
  gdscript: ["*.gd"],
  rust: ["*.rs"],
  rs: ["*.rs"],
  java: ["*.java"],
  kt: ["*.kt", "*.kts"],
  kotlin: ["*.kt", "*.kts"],
  c: ["*.c", "*.h"],
  cpp: ["*.cc", "*.cpp", "*.cxx", "*.hpp", "*.hh", "*.hxx", "*.h"],
  objc: ["*.m", "*.mm", "*.h"],
  objcpp: ["*.mm", "*.h"],
  cs: ["*.cs"],
  csharp: ["*.cs"],
  swift: ["*.swift"],
  lua: ["*.lua"],
  make: ["Makefile", "makefile", "GNUmakefile", "Makefile.*", "*.mk", "*.mak"],
  makefile: ["Makefile", "makefile", "GNUmakefile", "Makefile.*", "*.mk", "*.mak"],
  rb: ["*.rb"],
  ruby: ["*.rb"],
  php: ["*.php"],
  css: ["*.css", "*.scss", "*.sass", "*.less"],
  html: ["*.html", "*.htm"],
  vue: ["*.vue"],
  svelte: ["*.svelte"],
  md: ["*.md", "*.mdx", "*.markdown"],
  markdown: ["*.md", "*.mdx", "*.markdown"],
  json: ["*.json", "*.jsonc"],
  yaml: ["*.yml", "*.yaml"],
  yml: ["*.yml", "*.yaml"],
  toml: ["*.toml"],
  xml: ["*.xml"],
  sql: ["*.sql"],
  sh: ["*.sh", "*.bash", "*.zsh"],
  shell: ["*.sh", "*.bash", "*.zsh"]
};
function resolveFileTypeGlobs(fileType) {
  if (fileType === void 0 || fileType === null) return null;
  if (typeof fileType !== "string") throw new Error("fileType must be a string");
  const key = fileType.trim().toLowerCase().replace(/^\./, "");
  if (!key) return null;
  const mapped = FILE_TYPE_GLOBS[key];
  if (Object.hasOwn(FILE_TYPE_GLOBS, key)) return mapped;
  if (/^[a-z0-9]+$/i.test(key)) return [`*.${key}`];
  throw new Error(`Unsupported fileType '${fileType}'`);
}
function fileTypeMatcher(fileType) {
  const matchers = (resolveFileTypeGlobs(fileType) ?? []).map(globToRegExp);
  return (file) => matchers.length === 0 || matchers.some((matcher) => matcher.test(path12.basename(file)));
}
function formatMatchedFileHeader(fm) {
  return fm.encoding === "gb18030" ? `${fm.file} [encoding: gb18030 (read-only)]` : fm.file;
}
var ALWAYS_SAFE_RG_IDENTITY_ESCAPE_CHARS = /* @__PURE__ */ new Set([
  "/",
  "!",
  '"',
  "'",
  ";",
  ",",
  "@",
  "%",
  "=",
  "`",
  "_"
]);
var OUTSIDE_CLASS_SAFE_RG_IDENTITY_ESCAPE_CHARS = /* @__PURE__ */ new Set([
  ":",
  "~",
  "&"
]);
var ALL_SAFE_RG_IDENTITY_ESCAPE_CHARS = /* @__PURE__ */ new Set([
  ...ALWAYS_SAFE_RG_IDENTITY_ESCAPE_CHARS,
  ...OUTSIDE_CLASS_SAFE_RG_IDENTITY_ESCAPE_CHARS,
  "#"
]);
var VALID_RG_LETTER_ESCAPES = /* @__PURE__ */ new Set([
  "a",
  "b",
  "d",
  "f",
  "n",
  "r",
  "s",
  "t",
  "v",
  "w",
  "z",
  "A",
  "B",
  "D",
  "P",
  "S",
  "U",
  "W",
  "p",
  "u",
  "x"
]);
var RG_META_ESCAPE_CHARS = /* @__PURE__ */ new Set([
  "\\",
  ".",
  "+",
  "*",
  "?",
  "(",
  ")",
  "|",
  "[",
  "]",
  "{",
  "}",
  "^",
  "$",
  "-",
  "<",
  ">"
]);
var RG_INLINE_FLAG_RE = /\(\?([imsUuRx]*)(?:-([imsUuRx]*))?([):])/y;
function analyzeRgIdentityEscapes(pattern) {
  if (!pattern.includes("\\")) {
    return {
      sanitized: pattern,
      hasPreservedSafeIdentityEscape: false,
      hasUnknownEscape: false
    };
  }
  let out = "";
  let xMode = false;
  const xModeStack = [];
  const classStack = [];
  let hasPreservedSafeIdentityEscape = false;
  let hasUnknownEscape = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (xMode && ch === "#") {
      const nl = pattern.indexOf("\n", i);
      if (nl === -1) {
        out += pattern.slice(i);
        break;
      }
      out += pattern.slice(i, nl + 1);
      i = nl;
      continue;
    }
    if (ch === "\\" && i + 1 < pattern.length) {
      const next = pattern[i + 1];
      const inClass = classStack.length > 0;
      if (inClass) {
        const top = classStack[classStack.length - 1];
        top.allowLeadingClose = false;
        top.allowNegation = false;
      }
      const canStrip = ALWAYS_SAFE_RG_IDENTITY_ESCAPE_CHARS.has(next) || !inClass && OUTSIDE_CLASS_SAFE_RG_IDENTITY_ESCAPE_CHARS.has(next) && !(next === ":" && out.endsWith("(?")) || !inClass && !xMode && next === "#";
      if (canStrip) {
        out += next;
        i += 1;
        continue;
      }
      if (ALL_SAFE_RG_IDENTITY_ESCAPE_CHARS.has(next)) {
        hasPreservedSafeIdentityEscape = true;
      } else if (!RG_META_ESCAPE_CHARS.has(next) && !VALID_RG_LETTER_ESCAPES.has(next) && !(xMode && /\s/.test(next))) {
        hasUnknownEscape = true;
      }
      out += ch + next;
      i += 1;
      continue;
    }
    if (classStack.length > 0) {
      const top = classStack[classStack.length - 1];
      if (xMode && /\s/.test(ch)) {
        out += ch;
        continue;
      }
      if (ch === "^" && top.allowNegation) {
        top.allowNegation = false;
        out += ch;
        continue;
      }
      if (ch === "]" && top.allowLeadingClose) {
        top.allowLeadingClose = false;
        top.allowNegation = false;
        out += ch;
        continue;
      }
      if (ch === "[") {
        top.allowLeadingClose = false;
        top.allowNegation = false;
        classStack.push({ allowLeadingClose: true, allowNegation: true });
        out += ch;
        continue;
      }
      if (ch === "]") {
        classStack.pop();
        out += ch;
        continue;
      }
      top.allowLeadingClose = false;
      top.allowNegation = false;
      out += ch;
      continue;
    }
    if (ch === "[") {
      classStack.push({ allowLeadingClose: true, allowNegation: true });
      out += ch;
      continue;
    }
    if (ch === "(") {
      RG_INLINE_FLAG_RE.lastIndex = i;
      const flagMatch = RG_INLINE_FLAG_RE.exec(pattern);
      if (flagMatch) {
        const onFlags = flagMatch[1] ?? "";
        const offFlags = flagMatch[2] ?? "";
        const closer = flagMatch[3];
        if (closer === ":") {
          xModeStack.push(xMode);
          if (onFlags.includes("x")) xMode = true;
          if (offFlags.includes("x")) xMode = false;
          out += flagMatch[0];
          i += flagMatch[0].length - 1;
          continue;
        }
        if (onFlags.length > 0 || offFlags.length > 0) {
          if (onFlags.includes("x")) xMode = true;
          if (offFlags.includes("x")) xMode = false;
          out += flagMatch[0];
          i += flagMatch[0].length - 1;
          continue;
        }
      }
      xModeStack.push(xMode);
      out += ch;
      continue;
    }
    if (ch === ")") {
      if (xModeStack.length > 0) {
        xMode = xModeStack.pop();
      }
      out += ch;
      continue;
    }
    out += ch;
  }
  return {
    sanitized: out,
    hasPreservedSafeIdentityEscape,
    hasUnknownEscape
  };
}
function patternTargetsHiddenPath(raw) {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("!")) return false;
  const norm = trimmed.replace(/\\/g, "/");
  return /(?:^|[/{,(\s])\.(?!\.?(?:\/|$|,|\}|\)|\s))/.test(norm);
}
function shouldIncludeHidden(searchRoot, baseCwd, ...patterns) {
  const relSearchRoot = toPosixPath(path12.relative(baseCwd, searchRoot));
  if (patternTargetsHiddenPath(relSearchRoot)) return true;
  return patterns.some((p) => patternTargetsHiddenPath(p));
}
var DEFAULT_LOCKFILE_EXCLUDES = [
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "Cargo.lock",
  "uv.lock",
  "poetry.lock",
  "composer.lock",
  "Gemfile.lock",
  "Podfile.lock"
];
var DEFAULT_LOCKFILE_LOWER_SET = new Set(
  DEFAULT_LOCKFILE_EXCLUDES.map((name) => name.toLowerCase())
);
var DEFAULT_MINIFIED_EXCLUDES = [
  "*.min.js",
  "*.min.css",
  "*.min.mjs",
  "*.min.cjs"
];
var DEFAULT_MINIFIED_LOWER_SUFFIXES = [
  ".min.js",
  ".min.css",
  ".min.mjs",
  ".min.cjs"
];
var DEFAULT_SOURCEMAP_EXCLUDES = ["*.map"];
function globTargetsLockfiles(glob) {
  return /(?:^|[^a-z0-9])lock(?:file|b|\b(?![/\\]))/i.test(glob);
}
function globTargetsMinified(glob) {
  return /\.min(?:\.|[*?[{}]|,|$)|\.\{(?:[^}]*,)?min(?:\.|[*?[{]|(?=[,}]))/i.test(glob);
}
function globTargetsSourcemaps(glob) {
  return /\.map(?:[^a-z0-9]|$)|\.\{(?:[^}]*,)?map(?:[*?[{]|(?=[,}]))/i.test(glob);
}
function resolveNoiseExcludeFlags(positiveGlob, typeGlobs) {
  const targeted = (predicate) => Boolean(
    positiveGlob && predicate(positiveGlob) || typeGlobs && typeGlobs.some(predicate)
  );
  return {
    excludeLockfiles: !targeted(globTargetsLockfiles),
    excludeMinified: !targeted(globTargetsMinified),
    excludeSourcemaps: !targeted(globTargetsSourcemaps)
  };
}
function isNoiseExcludedBasename(basename, flags) {
  if (!flags.excludeLockfiles && !flags.excludeMinified && !flags.excludeSourcemaps) {
    return false;
  }
  const lower = basename.toLowerCase();
  if (flags.excludeLockfiles && DEFAULT_LOCKFILE_LOWER_SET.has(lower)) {
    return true;
  }
  if (flags.excludeMinified && DEFAULT_MINIFIED_LOWER_SUFFIXES.some((suffix) => lower.endsWith(suffix))) {
    return true;
  }
  if (flags.excludeSourcemaps && lower.endsWith(".map")) {
    return true;
  }
  return false;
}
var RG_FATAL_STDERR_RE = /(?:regex parse error|error parsing glob|flag .+ requires|^rg:\s*(?:unrecognized|invalid\b|not a valid))/i;
var RG_ENOENT_STDERR_RE = /(?:\bos error (?:2|3)\b|\b(?:ENOENT|ERROR_PATH_NOT_FOUND)\b|no such file or directory|cannot find the (?:file|path))/i;
var RG_PERMISSION_STDERR_RE = /(?:\bos error (?:1|5|13)\b|\b(?:EACCES|EPERM|ERROR_ACCESS_DENIED)\b|permission denied|access is denied)/i;
var PERMISSION_DENIED_WARNING = "\n[warning: skipped unreadable file(s)/dir(s) due to permission denied]";
function classifyRgExit2Stderr(stderrText) {
  const lines = String(stderrText || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) {
    return { kind: "empty" };
  }
  let hasPermissionDenied = false;
  let hasNotFound = false;
  for (const line of lines) {
    if (RG_FATAL_STDERR_RE.test(line)) {
      return { kind: "fatal" };
    }
    const isPerm = RG_PERMISSION_STDERR_RE.test(line);
    const isNotFound = RG_ENOENT_STDERR_RE.test(line);
    if (!isPerm && !isNotFound) {
      return { kind: "fatal" };
    }
    if (isPerm) hasPermissionDenied = true;
    if (isNotFound) hasNotFound = true;
  }
  return { kind: "recoverable", hasPermissionDenied, hasNotFound };
}
async function runTextOrRegexWithRg(query, searchRoot, baseCwd, budget, patternOverride) {
  const maxResults = clampInt(query.maxResults, 1, 200, 40);
  const contextLines = clampInt(query.contextLines, 0, MAX_CONTEXT_LINES, 0);
  const summary = query.outputMode === "count" || query.outputMode === "files_with_matches";
  const typeGlobs = resolveFileTypeGlobs(query.fileType);
  const matchesType = fileTypeMatcher(query.fileType);
  const fileStat = await fs10.stat(searchRoot);
  const isFileTarget = fileStat.isFile();
  if (isFileTarget) {
    if (typeGlobs && !matchesType(searchRoot)) {
      return { files: [], totalMatches: 0, truncated: false };
    }
    if (fileStat.size > 2 * 1024 * 1024) {
      return { files: [], totalMatches: 0, truncated: false };
    }
    if (query.glob) {
      const negated = query.glob.startsWith("!");
      const rawGlob = negated ? query.glob.slice(1) : query.glob;
      const globRe = globToRegExp(rawGlob);
      const relPosix = relativeFile(baseCwd, searchRoot);
      const matched = globRe.test(relPosix) || globRe.test(path12.basename(searchRoot));
      if (negated ? matched : !matched) {
        return { files: [], totalMatches: 0, truncated: false };
      }
    }
    const fh = await fs10.open(searchRoot, "r");
    try {
      const head = Buffer.alloc(Math.min(fileStat.size, 8192));
      const { bytesRead } = await fh.read(head, 0, head.length, 0);
      if (isLikelyBinary(head.subarray(0, bytesRead))) {
        return { files: [], totalMatches: 0, truncated: false };
      }
    } finally {
      await fh.close();
    }
  }
  const perFileCap = isFileTarget ? maxResults : Math.min(maxResults, 50);
  const args = ["--no-config", "--no-messages", "--max-filesize", "2M", "--crlf"];
  if (shouldIncludeHidden(searchRoot, baseCwd, query.glob)) {
    args.push("--hidden");
  }
  if (query.multiline) args.push("--multiline", "--multiline-dotall");
  if (typeGlobs) {
    for (const glob of typeGlobs) args.push("--type-add", `agyfilter:${glob}`);
    args.push("--type", "agyfilter");
  }
  if (query.type === "text") {
    args.push("--fixed-strings");
  }
  if (query.caseSensitive === false) {
    args.push("--ignore-case");
  }
  if (query.glob) {
    args.push(`--glob=${query.glob}`);
  }
  const relNative = path12.relative(baseCwd, searchRoot);
  const relRoot = toPosixPath(relNative);
  const isInsideBaseCwd = relRoot === "" || relRoot !== ".." && !relRoot.startsWith("../") && !path12.isAbsolute(relRoot);
  const rgSearchTarget = isInsideBaseCwd ? !relNative ? "." : relNative === "-" ? `.${path12.sep}-` : relNative : searchRoot;
  const rootSegments = isInsideBaseCwd ? relRoot ? relRoot.split("/") : [] : toPosixPath(searchRoot).split("/").filter(Boolean);
  const positiveGlob = query.glob && !query.glob.startsWith("!") ? query.glob : null;
  for (const dir of DEFAULT_IGNORE_DIRS) {
    if (!rootSegments.includes(dir) && !(positiveGlob && globTargetsDir(positiveGlob, dir))) {
      args.push(`--glob=!**/${dir}/**`);
    }
  }
  if (!isFileTarget) {
    const noiseFlags = resolveNoiseExcludeFlags(positiveGlob, typeGlobs);
    if (noiseFlags.excludeLockfiles) {
      for (const lockfile of DEFAULT_LOCKFILE_EXCLUDES) {
        args.push(`--iglob=!${lockfile}`);
      }
    }
    if (noiseFlags.excludeMinified) {
      for (const minGlob of DEFAULT_MINIFIED_EXCLUDES) {
        args.push(`--iglob=!${minGlob}`);
      }
    }
    if (noiseFlags.excludeSourcemaps) {
      for (const mapGlob of DEFAULT_SOURCEMAP_EXCLUDES) {
        args.push(`--iglob=!${mapGlob}`);
      }
    }
  }
  const rgBin = resolveRipgrepBinary() ?? "rg";
  let rgTimedOut = false;
  let rgPermissionDenied = false;
  const rgPattern = patternOverride ?? query.pattern;
  const runRg = async (runArgs, opts) => {
    const remainingMs = getRemainingMs(budget.callDeadline);
    if (remainingMs <= 0) {
      rgTimedOut = true;
      return {
        exitCode: null,
        signal: null,
        timedOut: true,
        durationMs: 0,
        stdout: "",
        stderr: "",
        truncated: false
      };
    }
    const res = await execBinaryAsync(rgBin, runArgs, {
      cwd: baseCwd,
      timeoutMs: Math.max(250, Math.min(15e3, remainingMs)),
      maxOutputBytes: 2 * 1024 * 1024
    });
    if (res.timedOut) {
      rgTimedOut = true;
    }
    if (res.error) {
      throw new Error(`rg spawn error: ${res.error}`);
    }
    if (res.exitCode === 2) {
      const cls = classifyRgExit2Stderr(res.stderr);
      if (opts?.allowPartialError && cls.kind === "empty") {
        return res;
      }
      if (opts?.allowPartialError && cls.kind === "recoverable") {
        if (cls.hasPermissionDenied) rgPermissionDenied = true;
        return res;
      }
      throw new Error(res.stderr.trim() || `rg failed for pattern: ${query.pattern}`);
    }
    return res;
  };
  const cutShort = (res) => res.truncated || res.timedOut || res.exitCode === null;
  if (summary) {
    const res = await runRg(
      [
        ...args,
        ...query.outputMode === "count" ? [query.multiline ? "--count-matches" : "--count", "--with-filename", "--null"] : ["--files-with-matches", "--null"],
        "--",
        rgPattern,
        rgSearchTarget
      ],
      { allowPartialError: !isFileTarget }
    );
    const files2 = [];
    const out = res.stdout;
    let pos = 0;
    while (pos < out.length) {
      const nul = out.indexOf("\0", pos);
      if (nul === -1) break;
      const rawFile = out.slice(pos, nul);
      let count = 0;
      if (query.outputMode === "count") {
        const nl = out.indexOf("\n", nul + 1);
        if (nl === -1) break;
        const rawCount = out.slice(nul + 1, nl).trim();
        count = Number(rawCount);
        pos = nl + 1;
      } else {
        pos = nul + 1;
      }
      if (!rawFile || !matchesType(rawFile)) continue;
      files2.push({ file: relativeFile(baseCwd, rawFile), lines: [], count: Number.isFinite(count) ? count : 0 });
    }
    files2.sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
    return {
      files: files2.slice(0, maxResults),
      totalMatches: 0,
      truncated: files2.length > maxResults || cutShort(res),
      ...rgTimedOut ? { budgetExceeded: true } : {},
      ...rgPermissionDenied ? { permissionDenied: true } : {}
    };
  }
  const maxCountArgs = query.multiline ? [] : ["--max-count", String(perFileCap + 1)];
  let chosen;
  let truncated = false;
  if (isFileTarget) {
    chosen = [
      {
        rawFile: searchRoot,
        relFile: relativeFile(baseCwd, searchRoot),
        count: Number.POSITIVE_INFINITY
      }
    ];
  } else {
    const counts = await runRg(
      [
        ...args,
        ...maxCountArgs,
        "--count",
        "--with-filename",
        "--null",
        "--",
        rgPattern,
        rgSearchTarget
      ],
      { allowPartialError: !isFileTarget }
    );
    const counted = [];
    for (const record of counts.stdout.split("\n").slice(0, -1)) {
      const sep = record.lastIndexOf("\0");
      const count = Number(record.slice(sep + 1));
      if (sep <= 0 || !Number.isInteger(count) || count <= 0) continue;
      const rawFile = record.slice(0, sep);
      if (!matchesType(rawFile)) continue;
      counted.push({ rawFile, relFile: relativeFile(baseCwd, rawFile), count });
    }
    counted.sort((a, b) => a.relFile < b.relFile ? -1 : a.relFile > b.relFile ? 1 : 0);
    chosen = [];
    let coveredMatches = 0;
    for (const item of counted) {
      if (coveredMatches >= maxResults) break;
      chosen.push(item);
      coveredMatches += query.multiline ? item.count : Math.min(item.count, perFileCap);
    }
    truncated = cutShort(counts) || chosen.length < counted.length;
    if (chosen.length === 0) {
      return {
        files: [],
        totalMatches: 0,
        truncated,
        ...rgTimedOut ? { budgetExceeded: true } : {},
        ...rgPermissionDenied ? { permissionDenied: true } : {}
      };
    }
  }
  const toRgArgPath = (rawFile) => {
    const rel = path12.relative(baseCwd, path12.resolve(baseCwd, rawFile));
    const chosenPath = rel && rel !== ".." && !rel.startsWith(`..${path12.sep}`) && !path12.isAbsolute(rel) ? rel : rawFile;
    return chosenPath === "-" ? `.${path12.sep}-` : chosenPath;
  };
  const rgChunks = [];
  let currentChunk = [];
  let currentChunkChars = 0;
  const maxArgChars = 2e4;
  for (const item of chosen) {
    const argPath = toRgArgPath(item.rawFile);
    const est = argPath.length + 3;
    if (currentChunk.length > 0 && currentChunkChars + est > maxArgChars) {
      rgChunks.push(currentChunk);
      currentChunk = [];
      currentChunkChars = 0;
    }
    currentChunk.push(argPath);
    currentChunkChars += est;
  }
  if (currentChunk.length > 0) rgChunks.push(currentChunk);
  const byFile = /* @__PURE__ */ new Map();
  const fileEncodings = /* @__PURE__ */ new Map();
  for (const chunk of rgChunks) {
    const res = await runRg(
      [
        ...args,
        ...maxCountArgs,
        "--json",
        ...contextLines > 0 ? ["-C", String(contextLines)] : [],
        "--",
        rgPattern,
        ...chunk
      ],
      { allowPartialError: !isFileTarget }
    );
    if (cutShort(res)) truncated = true;
    for (const rawLine of res.stdout.split("\n")) {
      if (!rawLine.trim()) continue;
      let ev;
      try {
        ev = JSON.parse(rawLine);
      } catch {
        continue;
      }
      if (ev.type !== "match" && ev.type !== "context") continue;
      const rawFile = ev.data?.path?.text ?? (ev.data?.path?.bytes ? Buffer.from(ev.data.path.bytes, "base64").toString("utf8") : void 0);
      const lineNumber = ev.data?.line_number;
      const rawBuf = ev.data?.lines?.bytes ? Buffer.from(ev.data.lines.bytes, "base64") : null;
      let rawText;
      let lineEncoding = "utf-8";
      if (ev.data?.lines?.text !== void 0) {
        rawText = ev.data.lines.text;
      } else if (rawBuf) {
        const decodedGb = tryDecodeGb18030Buffer(rawBuf);
        if (decodedGb !== null) {
          rawText = decodedGb;
          lineEncoding = "gb18030";
        } else {
          rawText = rawBuf.toString("utf8");
        }
      } else {
        rawText = "";
      }
      if (!rawFile || typeof lineNumber !== "number") continue;
      const relFile = relativeFile(baseCwd, rawFile);
      if (lineEncoding === "gb18030") {
        fileEncodings.set(relFile, "gb18030");
      }
      let lineMap = byFile.get(relFile);
      if (!lineMap) {
        lineMap = /* @__PURE__ */ new Map();
        byFile.set(relFile, lineMap);
      }
      const isMatch = ev.type === "match";
      const submatchRanges = [];
      if (isMatch && Array.isArray(ev.data?.submatches) && ev.data.submatches.length > 0) {
        let utf8Buf = rawBuf;
        const isAsciiOnly = !utf8Buf && Buffer.byteLength(rawText, "utf8") === rawText.length;
        const byteToChar = (byteOffset) => {
          if (byteOffset <= 0) return 0;
          if (lineEncoding === "gb18030" && rawBuf) {
            return decodeGb18030PrefixLength(rawBuf, byteOffset);
          }
          if (isAsciiOnly) return Math.min(byteOffset, rawText.length);
          if (!utf8Buf) utf8Buf = Buffer.from(rawText, "utf8");
          const clamped = Math.min(byteOffset, utf8Buf.length);
          return utf8Buf.subarray(0, clamped).toString("utf8").length;
        };
        for (const sm of ev.data.submatches) {
          if (typeof sm?.start !== "number") continue;
          const start = byteToChar(sm.start);
          const end = typeof sm.end === "number" ? Math.max(start, byteToChar(sm.end)) : start;
          submatchRanges.push({ start, end });
        }
      }
      const lineText = rawText.replace(/\r?\n$/, "");
      const segments = isMatch && query.multiline ? lineText.split(/\r?\n/) : [lineText];
      let segStart = 0;
      for (const [offset, text] of segments.entries()) {
        const segEnd = segStart + text.length;
        const line = lineNumber + offset;
        if (!lineMap.get(line)?.isMatch) {
          let matchStart;
          let matchEnd;
          if (isMatch && submatchRanges.length > 0) {
            const hit = submatchRanges.find(
              (r) => r.start === r.end ? r.start >= segStart && r.start <= segEnd : r.start <= segEnd && r.end > segStart
            );
            if (hit) {
              matchStart = Math.max(0, Math.min(hit.start - segStart, text.length));
              matchEnd = Math.max(matchStart, Math.min(hit.end - segStart, text.length));
            }
          }
          lineMap.set(line, {
            lineNumber: line,
            text,
            isMatch,
            ...matchStart !== void 0 ? { matchStart, matchEnd } : {}
          });
        }
        segStart = segEnd;
        if (rawText[segStart] === "\r" && rawText[segStart + 1] === "\n") {
          segStart += 2;
        } else if (rawText[segStart] === "\n") {
          segStart += 1;
        }
      }
    }
  }
  const files = [];
  let totalMatches = 0;
  for (const { relFile, count } of chosen) {
    if (totalMatches >= maxResults) {
      truncated = true;
      break;
    }
    const fileCap = query.multiline ? maxResults : Math.min(count, perFileCap);
    const budget2 = Math.min(fileCap, maxResults - totalMatches);
    const sorted = [...byFile.get(relFile)?.values() ?? []].sort(
      (a, b) => a.lineNumber - b.lineNumber
    );
    const lines = [];
    let kept = 0;
    let lastKeptMatchLine = -1;
    for (const line of sorted) {
      if (line.isMatch) {
        if (kept === budget2) {
          truncated = true;
          if (lastKeptMatchLine !== -1 && line.lineNumber <= lastKeptMatchLine + contextLines) {
            lines.push({ lineNumber: line.lineNumber, text: line.text, isMatch: false });
          }
          continue;
        }
        kept += 1;
        lastKeptMatchLine = line.lineNumber;
        lines.push(line);
      } else if (kept < budget2 || line.lineNumber <= lastKeptMatchLine + contextLines) {
        lines.push(line);
      }
    }
    if (kept === 0) continue;
    const encoding = fileEncodings.get(relFile);
    files.push({
      file: relFile,
      lines,
      ...encoding === "gb18030" ? { encoding } : {}
    });
    totalMatches += kept;
  }
  return {
    files,
    totalMatches,
    truncated,
    ...rgTimedOut ? { budgetExceeded: true } : {},
    ...rgPermissionDenied ? { permissionDenied: true } : {}
  };
}
function* multilineMatches(content, regex) {
  let previousEnd = -1;
  for (const match of content.matchAll(regex)) {
    const start = match.index;
    if (start === content.length && (content.length === 0 || content.endsWith("\n"))) break;
    if (match[0] === "") {
      if (start === previousEnd || content[start - 1] === "\r" && content[start] === "\n") continue;
    }
    previousEnd = start + match[0].length;
    yield match;
  }
}
function multilineMatchLines(content, regex, limit) {
  const results = [];
  let line = 0;
  let lineStart = 0;
  let nextBreak = content.indexOf("\n");
  for (const match of multilineMatches(content, regex)) {
    const start = match.index;
    const rawEnd = start + match[0].length;
    const end = start + Math.max(0, match[0].length - 1);
    while (nextBreak !== -1 && nextBreak < start) {
      line++;
      lineStart = nextBreak + 1;
      nextBreak = content.indexOf("\n", lineStart);
    }
    while (true) {
      if (results.at(-1)?.lineIndex !== line) {
        const rawLineEnd = nextBreak === -1 ? content.length : nextBreak;
        const lineEnd = rawLineEnd > lineStart && content[rawLineEnd - 1] === "\r" ? rawLineEnd - 1 : rawLineEnd;
        const lineLen = lineEnd - lineStart;
        const matchStart = Math.max(0, Math.min(start - lineStart, lineLen));
        const matchEnd = Math.max(matchStart, Math.min(rawEnd - lineStart, lineLen));
        results.push({ lineIndex: line, matchStart, matchEnd });
      }
      if (results.length >= limit) return results;
      if (nextBreak === -1 || nextBreak >= end) break;
      line++;
      lineStart = nextBreak + 1;
      nextBreak = content.indexOf("\n", lineStart);
    }
  }
  return results;
}
async function runTextOrRegexWithNode(query, searchRoot, baseCwd, budget) {
  const maxResults = clampInt(query.maxResults, 1, 200, 40);
  const contextLines = clampInt(query.contextLines, 0, MAX_CONTEXT_LINES, 0);
  const flags = (query.caseSensitive === false ? "i" : "") + (query.multiline ? "gmsu" : "");
  let regex;
  if (query.type === "regex") {
    try {
      regex = new RegExp(query.pattern, flags);
    } catch (err) {
      if (flags.includes("u")) {
        try {
          regex = new RegExp(query.pattern, flags.replace("u", ""));
        } catch {
          throw new Error(
            `Invalid regex '${query.pattern}': ${err instanceof Error ? err.message : String(err)}`
          );
        }
      } else {
        throw new Error(
          `Invalid regex '${query.pattern}': ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  } else {
    const escaped = query.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    regex = new RegExp(escaped, flags);
  }
  const summary = query.outputMode === "count" || query.outputMode === "files_with_matches";
  const typeGlobs = resolveFileTypeGlobs(query.fileType);
  const matchesType = fileTypeMatcher(query.fileType);
  let discoveryTruncated = false;
  const globNegated = Boolean(query.glob && query.glob.startsWith("!"));
  const rawGlob = query.glob ? globNegated ? query.glob.slice(1) : query.glob : null;
  const globRegex = rawGlob ? globToRegExp(rawGlob) : null;
  const positiveGlob = rawGlob && !globNegated ? rawGlob : null;
  const noiseFlags = resolveNoiseExcludeFlags(positiveGlob, typeGlobs);
  const globMatchesFile = (relPosix, isSingleFileTarget = false) => {
    if (!matchesType(relPosix)) return false;
    if (!isSingleFileTarget) {
      const base = relPosix.split("/").pop() ?? relPosix;
      if (isNoiseExcludedBasename(base, noiseFlags)) return false;
    }
    if (!globRegex) return true;
    let matched = globRegex.test(relPosix);
    if (!matched && !rawGlob.includes("/")) {
      const base = relPosix.split("/").pop() ?? relPosix;
      matched = globRegex.test(base);
    }
    return globNegated ? !matched : matched;
  };
  const stat = await fs10.stat(searchRoot);
  const perFileCap = stat.isFile() ? maxResults : Math.min(maxResults, 50);
  let targetFiles;
  let discoveryBudgetExceeded = false;
  let permissionDeniedCount = 0;
  if (stat.isFile()) {
    const relPosix = toPosixPath(path12.relative(baseCwd, searchRoot)) || path12.basename(searchRoot);
    targetFiles = globMatchesFile(relPosix, true) ? [{ abs: searchRoot, rel: relativeFile(baseCwd, searchRoot) }] : [];
  } else {
    const includeHidden = shouldIncludeHidden(searchRoot, baseCwd, query.glob);
    let ignoreDirs;
    if (rawGlob && !globNegated) {
      const targeted = [...DEFAULT_IGNORE_DIRS].filter(
        (dir) => globTargetsDir(rawGlob, dir)
      );
      if (targeted.length > 0) {
        ignoreDirs = new Set(DEFAULT_IGNORE_DIRS);
        for (const dir of targeted) ignoreDirs.delete(dir);
      }
    }
    const walkRemainingMs = getEffectiveWalkTimeoutMs(budget);
    if (walkRemainingMs <= 0) {
      return { files: [], totalMatches: 0, truncated: true, budgetExceeded: true };
    }
    const rootRel = toPosixPath(path12.relative(baseCwd, searchRoot));
    const useFastPrefix = Boolean(
      rootRel === "" || !rootRel.startsWith("..") && !path12.isAbsolute(rootRel)
    );
    const globPrefix = useFastPrefix && rootRel && rawGlob?.includes("/") ? rootRel + "/" : "";
    const walked = await walkFiles(searchRoot, {
      maxFiles: 8e3,
      includeHidden,
      ignoreDirs,
      fileFilter: (relPosix) => globMatchesFile(globPrefix + relPosix, false),
      // rg --glob whitelists matching files, but still prunes ignored directories.
      fileFilterOverridesIgnore: Boolean(positiveGlob),
      requireGitForGitignore: true,
      timeoutMs: walkRemainingMs,
      maxDirs: budget.walkMaxDirs,
      dirCache: budget.dirCache,
      respectGitignore: true,
      ignoreCache: budget.ignoreCache,
      ignoreBoundaryRoot: baseCwd
    });
    discoveryTruncated = walked.truncated;
    if (walked.timedOut || walked.dirsTruncated) {
      discoveryBudgetExceeded = true;
    }
    if (walked.permissionDeniedCount) {
      permissionDeniedCount += walked.permissionDeniedCount;
    }
    targetFiles = walked.files.map((rel) => {
      const abs = path12.join(searchRoot, rel);
      const displayRel = useFastPrefix ? rootRel ? `${rootRel}/${rel}` : rel : relativeFile(baseCwd, abs);
      return { abs, rel: displayRel };
    });
    targetFiles.sort((a, b) => a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0);
  }
  const canBufPrecheck = query.type === "text" && query.caseSensitive !== false && !query.multiline && query.pattern.length > 0 && !query.pattern.includes("\uFFFD");
  const patternBuf = canBufPrecheck ? Buffer.from(query.pattern, "utf8") : null;
  const patternIsAscii = patternBuf !== null && patternBuf.length === query.pattern.length;
  const canTextCaseInsensitivePrecheck = query.type === "text" && query.caseSensitive === false && !query.multiline && query.pattern.length > 0;
  let wholeFileRegex = null;
  const regexHasDollar = query.type === "regex" && query.pattern.includes("$");
  const regexUnsafeForWholeFile = query.type === "regex" && /\(\?<?[=!]|\(\?[a-z]*-[a-z]*m/.test(query.pattern);
  if (query.type === "regex" && !query.multiline && !regexUnsafeForWholeFile) {
    try {
      wholeFileRegex = new RegExp(
        regex.source,
        `${query.caseSensitive === false ? "i" : ""}m`
      );
    } catch {
      wholeFileRegex = null;
    }
  }
  const files = [];
  let totalMatches = 0;
  let truncated = false;
  const buildFileMatches = (relFile, allLines, keptMatches, encoding) => {
    const lineMap = /* @__PURE__ */ new Map();
    for (const match of keptMatches) {
      const mIdx = match.lineIndex;
      const from = Math.max(0, mIdx - contextLines);
      const to = Math.min(allLines.length - 1, mIdx + contextLines);
      for (let j = from; j <= to; j++) {
        const ln = j + 1;
        const prev = lineMap.get(ln);
        if (j === mIdx) {
          if (!prev?.isMatch) {
            lineMap.set(ln, {
              lineNumber: ln,
              text: allLines[j],
              isMatch: true,
              ...match.matchStart !== void 0 ? { matchStart: match.matchStart, matchEnd: match.matchEnd } : {}
            });
          }
        } else if (!prev) {
          lineMap.set(ln, {
            lineNumber: ln,
            text: allLines[j],
            isMatch: false
          });
        }
      }
    }
    return {
      file: relFile,
      lines: [...lineMap.values()].sort((a, b) => a.lineNumber - b.lineNumber),
      ...encoding === "gb18030" ? { encoding } : {}
    };
  };
  const batchSize = 16;
  let anyFileTruncated = false;
  let scanTimedOut = false;
  for (let i = 0; i < targetFiles.length && !truncated; i += batchSize) {
    if (Date.now() >= budget.callDeadline) {
      scanTimedOut = true;
      truncated = true;
      break;
    }
    const batch = targetFiles.slice(i, i + batchSize);
    const results = await Promise.all(
      batch.map(async ({ abs: absFile, rel: relFile }) => {
        try {
          const st = await fs10.stat(absFile);
          if (st.size > 2 * 1024 * 1024) return null;
          const buf = await fs10.readFile(absFile);
          if (isLikelyBinary(buf)) return null;
          if (patternBuf && buf.indexOf(patternBuf) === -1) {
            if (patternIsAscii || isUtf82(buf)) return null;
          }
          const decoded = decodeTextBuffer(buf, {
            filePath: absFile,
            allowLegacyEncoding: true
          });
          const content = decoded.content;
          if (canTextCaseInsensitivePrecheck && !regex.test(content)) return null;
          if (wholeFileRegex && (!regexHasDollar || buf.indexOf(13) === -1)) {
            if (!wholeFileRegex.test(content)) return null;
          }
          let lines = [];
          let matchedLines = [];
          let count = 0;
          let fileTruncated = false;
          if (query.multiline && summary) {
            for (const _match of multilineMatches(content, regex)) {
              count++;
              if (query.outputMode === "files_with_matches") break;
            }
          } else if (query.multiline) {
            matchedLines = multilineMatchLines(content, regex, maxResults + 1);
            count = matchedLines.length;
            if (count > 0) {
              lines = content.split(/\r?\n/);
              if (lines.length > 0 && lines.at(-1) === "") lines.pop();
            }
          } else {
            lines = content.split(/\r?\n/);
            if (lines.length > 0 && lines.at(-1) === "") lines.pop();
            for (let idx = 0; idx < lines.length; idx++) {
              const line = lines[idx];
              const hit = summary ? regex.test(line) ? { index: 0, length: 0 } : null : (() => {
                const m = regex.exec(line);
                return m ? { index: m.index, length: m[0].length } : null;
              })();
              if (hit) {
                if (!summary && matchedLines.length >= perFileCap) {
                  fileTruncated = true;
                  break;
                }
                matchedLines.push({
                  lineIndex: idx,
                  matchStart: hit.index,
                  matchEnd: hit.index + hit.length
                });
                if (query.outputMode === "files_with_matches") break;
              }
            }
            count = matchedLines.length;
          }
          if (!count) return null;
          return {
            relFile,
            lines: summary ? [] : lines,
            matchedLines,
            count,
            fileTruncated,
            encoding: decoded.encoding
          };
        } catch (err) {
          const code = err?.code;
          if (code === "EACCES" || code === "EPERM") {
            permissionDeniedCount++;
          }
          return null;
        }
      })
    );
    for (const item of results) {
      if (!item) continue;
      if (summary) {
        if (files.length === maxResults) {
          truncated = true;
          break;
        }
        files.push({
          file: item.relFile,
          lines: [],
          count: item.count,
          ...item.encoding === "gb18030" ? { encoding: item.encoding } : {}
        });
        continue;
      }
      if (item.fileTruncated) {
        anyFileTruncated = true;
      }
      if (totalMatches + item.matchedLines.length > maxResults) {
        const remaining = maxResults - totalMatches;
        if (remaining > 0) {
          const kept = item.matchedLines.slice(0, remaining);
          files.push(buildFileMatches(item.relFile, item.lines, kept, item.encoding));
          totalMatches += kept.length;
        }
        truncated = true;
        break;
      }
      files.push(buildFileMatches(item.relFile, item.lines, item.matchedLines, item.encoding));
      totalMatches += item.matchedLines.length;
    }
  }
  return {
    files,
    totalMatches,
    truncated: truncated || anyFileTruncated || discoveryTruncated,
    ...discoveryBudgetExceeded || scanTimedOut ? { budgetExceeded: true } : {},
    ...permissionDeniedCount > 0 ? { permissionDenied: true, permissionDeniedCount } : {}
  };
}
function buildGlobFallbackPlan(pattern) {
  if (!pattern.includes("{") && pattern.includes("|")) {
    const terms = pattern.split("|").map((part) => part.trim()).filter(Boolean);
    if (terms.length >= 2) {
      const termMatchers = terms.map((term) => {
        const hasGlobMeta = /[*?[\]{}]/.test(term);
        if (hasGlobMeta) {
          try {
            const re = globToRegExp(term);
            const matchBase = !term.includes("/");
            return (relPosix, base) => re.test(relPosix) || matchBase && re.test(base);
          } catch {
          }
        }
        const needle = term.toLowerCase();
        return (relPosix) => relPosix.toLowerCase().includes(needle);
      });
      const allBare = terms.every((t) => !/[*?[\]{}/]/.test(t));
      const label = allBare ? `**/*{${terms.join(",")}}*` : `{${terms.join(",")}}`;
      return {
        match: (relPosix, base) => termMatchers.some((fn) => fn(relPosix, base)),
        matchedNote: `[note: exact glob matched 0 files; auto-expanded regex '|' to "${label}" (glob uses * and {a,b}, not |)]`,
        emptyMessage: "(no files matched; hint: glob uses * and {a,b}, not regex |)"
      };
    }
  }
  if (/^[A-Za-z0-9_-]+$/.test(pattern)) {
    const needle = pattern.toLowerCase();
    return {
      match: (relPosix) => relPosix.toLowerCase().includes(needle),
      matchedNote: `[note: exact glob "${pattern}" matched 0 files; showing case-insensitive path matches for "*${pattern}*"]`,
      emptyMessage: "(no files matched)"
    };
  }
  return null;
}
async function formatGlobWalkResult(walked, searchRoot, baseCwd, maxResults, sortBy, notePrefix) {
  const relPrefix = toPosixPath(path12.relative(baseCwd, searchRoot));
  const sortedFiles = [...walked.files].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  if (sortBy === "mtime") {
    const mtimes = /* @__PURE__ */ new Map();
    for (let i = 0; i < sortedFiles.length; i += 32) {
      await Promise.all(sortedFiles.slice(i, i + 32).map(async (file) => {
        const stat = await fs10.lstat(path12.join(searchRoot, file)).catch(() => void 0);
        mtimes.set(file, stat?.mtimeMs ?? -Infinity);
      }));
    }
    sortedFiles.sort((a, b) => mtimes.get(b) - mtimes.get(a) || (a < b ? -1 : a > b ? 1 : 0));
  }
  const items = sortedFiles.slice(0, maxResults).map((f) => {
    if (!relPrefix || relPrefix === ".") return f;
    return `${relPrefix}/${f}`;
  });
  const truncated = walked.truncated || sortedFiles.length > maxResults;
  const header = notePrefix ? `${notePrefix}
` : "";
  if (!truncated) {
    return `${header}${items.join("\n")}`;
  }
  const omitted = sortedFiles.slice(maxResults);
  const dirCounts = /* @__PURE__ */ new Map();
  for (const f of omitted) {
    const slash = f.indexOf("/");
    const bucket = slash === -1 ? "(root)" : `${f.slice(0, slash)}/`;
    dirCounts.set(bucket, (dirCounts.get(bucket) ?? 0) + 1);
  }
  const topDirs = [...dirCounts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).slice(0, 6).map(([dir, cnt]) => `${dir} (${cnt})`);
  const totalLabel = walked.truncated ? `${walked.files.length}+` : String(walked.files.length);
  const dirSummary = topDirs.length > 0 ? `; omitted dirs: ${topDirs.join(", ")}` : "";
  const budgetNote = walked.timedOut || walked.dirsTruncated ? "; scan budget reached \u2014 narrow 'path' or 'glob'" : "";
  const suffix = `
... [truncated at ${maxResults} of ${totalLabel} files${dirSummary}${budgetNote}]`;
  return `${header}${items.join("\n")}${suffix}`;
}
async function runGlobQuery(query, searchRoot, baseCwd, isFileTarget, budget) {
  const maxResults = clampInt(query.maxResults, 1, 300, 80);
  const pattern = query.pattern.trim() || "**/*";
  const matcher = globToRegExp(pattern);
  const matchesType = fileTypeMatcher(query.fileType);
  const matchBasename = !pattern.includes("/");
  const includeHidden = shouldIncludeHidden(searchRoot, baseCwd, pattern);
  if (isFileTarget) {
    if (!matchesType(searchRoot)) return "(no files matched)";
    const rel = toPosixPath(path12.relative(baseCwd, searchRoot)) || path12.basename(searchRoot);
    const base = path12.basename(searchRoot);
    const matched = matcher.test(rel) || matchBasename && matcher.test(base);
    if (matched) return rel;
    const fallback2 = buildGlobFallbackPlan(pattern);
    if (fallback2) {
      return fallback2.match(rel, base) ? `${fallback2.matchedNote}
${rel}` : fallback2.emptyMessage;
    }
    return "(no files matched)";
  }
  const walkRemainingMs = getEffectiveWalkTimeoutMs(budget);
  if (walkRemainingMs <= 0) {
    return "(no files matched before scan budget reached \u2014 narrow 'path' or 'glob')";
  }
  const scanLimit = Math.max(maxResults + 1, 2e3);
  const unignoreGitignoreDir = !pattern.startsWith("!") ? (dirName) => globTargetsDir(pattern, dirName) : void 0;
  const walked = await walkFiles(searchRoot, {
    maxFiles: scanLimit,
    includeHidden,
    timeoutMs: walkRemainingMs,
    maxDirs: budget.walkMaxDirs,
    dirCache: budget.dirCache,
    respectGitignore: true,
    ignoreCache: budget.ignoreCache,
    ignoreBoundaryRoot: baseCwd,
    unignoreGitignoreDir,
    // A literal path is explicit. Wildcard file discovery still honors ignores.
    fileFilterOverridesIgnore: !matchBasename && !/[*?\[{}]/.test(pattern),
    fileFilter: (relPosix) => {
      if (!matchesType(relPosix)) return false;
      if (matcher.test(relPosix)) return true;
      if (matchBasename) {
        const base = relPosix.split("/").pop() ?? relPosix;
        return matcher.test(base);
      }
      return false;
    }
  });
  if (walked.files.length > 0) {
    return formatGlobWalkResult(walked, searchRoot, baseCwd, maxResults, query.sortBy);
  }
  if (walked.timedOut || walked.dirsTruncated) {
    return "(no files matched before scan budget reached \u2014 narrow 'path' or 'glob')";
  }
  const fallback = buildGlobFallbackPlan(pattern);
  if (fallback) {
    const fallbackRemainingMs = getEffectiveWalkTimeoutMs(budget);
    if (fallbackRemainingMs <= 0) {
      return "(no files matched before scan budget reached \u2014 narrow 'path' or 'glob')";
    }
    const fallbackWalked = await walkFiles(searchRoot, {
      maxFiles: scanLimit,
      includeHidden,
      timeoutMs: fallbackRemainingMs,
      maxDirs: budget.walkMaxDirs,
      dirCache: budget.dirCache,
      respectGitignore: true,
      ignoreCache: budget.ignoreCache,
      ignoreBoundaryRoot: baseCwd,
      unignoreGitignoreDir,
      fileFilter: (relPosix) => {
        if (!matchesType(relPosix)) return false;
        const base = relPosix.split("/").pop() ?? relPosix;
        return fallback.match(relPosix, base);
      }
    });
    if (fallbackWalked.files.length > 0) {
      return formatGlobWalkResult(
        fallbackWalked,
        searchRoot,
        baseCwd,
        maxResults,
        query.sortBy,
        fallback.matchedNote
      );
    }
    if (fallbackWalked.timedOut || fallbackWalked.dirsTruncated) {
      return "(no files matched before scan budget reached \u2014 narrow 'path' or 'glob')";
    }
    return fallback.emptyMessage;
  }
  return "(no files matched)";
}
function relativeFile(baseCwd, file) {
  return toPosixPath(path12.relative(baseCwd, path12.resolve(baseCwd, file))) || path12.basename(file);
}
async function runFuzzyQuery(query, searchRoot, baseCwd, isFileTarget, budget) {
  const pattern = query.pattern.trim();
  if (!pattern) throw new Error("Fuzzy pattern must not be blank");
  const matchesType = fileTypeMatcher(query.fileType);
  const globNegated = Boolean(query.glob && query.glob.startsWith("!"));
  const rawGlob = query.glob ? globNegated ? query.glob.slice(1) : query.glob : null;
  const globRe = rawGlob ? globToRegExp(rawGlob) : null;
  const matchesCandidate = (relPosix) => {
    if (!matchesType(relPosix)) return false;
    if (!globRe) return true;
    const hit = globRe.test(relPosix) || !rawGlob.includes("/") && globRe.test(relPosix.split("/").pop() ?? relPosix);
    return globNegated ? !hit : hit;
  };
  const includeHidden = shouldIncludeHidden(searchRoot, baseCwd, pattern, query.glob);
  const maxResults = clampInt(query.maxResults, 1, 200, 30);
  const walkRemainingMs = getEffectiveWalkTimeoutMs(budget);
  if (!isFileTarget && walkRemainingMs <= 0) {
    return "(no files matched before scan budget reached \u2014 narrow 'path')";
  }
  const indexGen = getWorkspaceFileIndexGeneration();
  const unignoreGitignoreDir = rawGlob && !globNegated ? (dirName) => globTargetsDir(rawGlob, dirName) : void 0;
  const walked = isFileTarget ? { files: [searchRoot], truncated: false, timedOut: false, dirsTruncated: false } : await walkFiles(searchRoot, {
    maxFiles: 8e3,
    includeHidden,
    fileFilter: matchesCandidate,
    fileFilterOverridesIgnore: Boolean(rawGlob && !globNegated),
    timeoutMs: walkRemainingMs,
    maxDirs: budget.walkMaxDirs,
    dirCache: budget.dirCache,
    respectGitignore: true,
    ignoreCache: budget.ignoreCache,
    ignoreBoundaryRoot: baseCwd,
    unignoreGitignoreDir
  });
  if (!isFileTarget && !query.fileType && !query.glob && !walked.truncated && !walked.timedOut && !walked.dirsTruncated) {
    const realRootDir = await fs10.realpath(searchRoot).catch(() => searchRoot);
    storeWorkspaceFileIndex(
      {
        rootDir: searchRoot,
        realRootDir,
        includeHidden,
        respectGitignore: true,
        files: walked.files,
        truncated: false,
        timedOut: false,
        dirsTruncated: false,
        createdAtMs: Date.now()
      },
      indexGen
    );
  }
  const candidates = !isFileTarget && searchRoot === baseCwd ? walked.files : walked.files.map((file) => relativeFile(baseCwd, path12.resolve(searchRoot, file))).filter((rel) => !isFileTarget || matchesCandidate(rel));
  const { matches, totalMatched } = rankFuzzyPaths(pattern, candidates, maxResults);
  const budgetHit = Boolean(walked.timedOut || walked.dirsTruncated);
  if (matches.length === 0) {
    if (budgetHit) {
      return "(no files matched before scan budget reached \u2014 narrow 'path')";
    }
    return walked.truncated ? "(no files matched in first 8000 scanned files; narrow 'path' or 'fileType')" : "(no files matched)";
  }
  const body = matches.map((match) => match.path).join("\n");
  const budgetNote = budgetHit ? "; scan budget reached \u2014 narrow 'path'" : "";
  const footer = walked.truncated || totalMatched > maxResults ? `
... [truncated; showing ${matches.length} files${budgetNote}]` : "";
  return body + footer;
}
var SHORTLOG_VALUE_FLAGS = /* @__PURE__ */ new Set([
  "--group",
  "--format",
  "--since",
  "--after",
  "--until",
  "--before",
  "--author",
  "--committer",
  "--grep",
  "--max-count",
  "--skip"
]);
var SHORTLOG_REV_SELECTOR_FLAGS = /* @__PURE__ */ new Set([
  "--all",
  "--branches",
  "--tags",
  "--remotes",
  "--glob",
  "--stdin"
]);
function hardenGitExecArgs(validatedArgs) {
  const subcmd = validatedArgs[1];
  const rest = validatedArgs.slice(2);
  let subArgs = rest;
  if (subcmd === "diff" || subcmd === "log" || subcmd === "show" || subcmd === "rev-list") {
    subArgs = ["--no-ext-diff", "--no-textconv", ...rest];
  } else if (subcmd === "blame" || subcmd === "grep") {
    subArgs = ["--no-textconv", ...rest];
  } else if (subcmd === "remote") {
    const remoteSubIdx = rest.findIndex((a) => !a.startsWith("-"));
    if (remoteSubIdx !== -1 && rest[remoteSubIdx] === "show" && !rest.includes("-n")) {
      subArgs = [...rest.slice(0, remoteSubIdx + 1), "-n", ...rest.slice(remoteSubIdx + 1)];
    }
  } else if (subcmd === "shortlog") {
    let hasRev = false;
    let expectVal = false;
    let dashDashIdx = -1;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (expectVal) {
        expectVal = false;
        continue;
      }
      if (a === "--") {
        dashDashIdx = i;
        break;
      }
      if (a.startsWith("-")) {
        const flagName = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
        if (SHORTLOG_REV_SELECTOR_FLAGS.has(flagName)) {
          hasRev = true;
        } else if (!a.includes("=") && SHORTLOG_VALUE_FLAGS.has(flagName)) {
          expectVal = true;
        }
        continue;
      }
      hasRev = true;
    }
    if (!hasRev) {
      subArgs = dashDashIdx === -1 ? [...rest, "HEAD"] : [...rest.slice(0, dashDashIdx), "HEAD", ...rest.slice(dashDashIdx)];
    }
    subArgs = ["--no-ext-diff", "--no-textconv", ...subArgs];
  }
  return [
    "--no-optional-locks",
    "-c",
    "core.alternateRefsCommand=",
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
    "-c",
    "grep.fallbackToNoIndex=false",
    "--no-pager",
    ...subcmd ? [subcmd, ...subArgs] : subArgs
  ];
}
async function runGitQuery(query, searchRoot, budget) {
  const gitArgs = validateReadonlyGitArgs(query.pattern);
  const execArgs = hardenGitExecArgs(gitArgs);
  const remainingMs = getRemainingMs(budget.callDeadline);
  if (remainingMs <= 0) {
    throw new Error("git query timed out");
  }
  const res = await execBinaryAsync("git", execArgs, {
    cwd: searchRoot,
    timeoutMs: Math.max(250, Math.min(1e4, remainingMs)),
    maxOutputBytes: 512 * 1024,
    env: withNonInteractiveGitEnv()
  });
  if (res.error) {
    throw new Error(`git execution error: ${res.error}`);
  }
  if (res.timedOut) {
    throw new Error("git query timed out");
  }
  if (res.exitCode !== 0) {
    if (gitArgs[1] === "grep" && res.exitCode === 1 && !res.stderr.trim() && !res.stdout.trim()) {
      return "(no matches)";
    }
    const msg = (res.stderr || res.stdout).trim();
    throw new Error(msg || `git exited with code ${res.exitCode}`);
  }
  const out = res.stdout.trimEnd();
  return out || "(empty output)";
}
var MAX_SEARCH_LINE_CHARS = 240;
function isHighSurrogate(code) {
  return code >= 55296 && code <= 56319;
}
function isLowSurrogate(code) {
  return code >= 56320 && code <= 57343;
}
function formatLineSnippet(line, maxChars = MAX_SEARCH_LINE_CHARS) {
  const text = line.text;
  if (text.length <= maxChars) return text;
  if (!line.isMatch || line.matchStart === void 0) {
    return `${sliceSafeChars(text, maxChars)}...`;
  }
  const len = text.length;
  const mStart = clampInt(line.matchStart, 0, len);
  const mEnd = line.matchEnd !== void 0 ? clampInt(line.matchEnd, mStart, len) : mStart;
  const prefix = sliceSafeChars(text, maxChars);
  if (mStart < prefix.length && mEnd <= prefix.length) {
    return `${prefix}...`;
  }
  const matchLen = mEnd - mStart;
  const lead = matchLen >= maxChars ? Math.min(Math.floor(maxChars * 0.1), mStart) : Math.min(
    Math.min(80, Math.floor(maxChars * 0.35)),
    Math.floor((maxChars - matchLen) / 2)
  );
  let winStart = Math.max(0, mStart - lead);
  let winEnd = Math.min(len, winStart + maxChars);
  if (winEnd === len) {
    winStart = Math.max(0, winEnd - maxChars);
  }
  if (winStart > 0 && winStart < len && isLowSurrogate(text.charCodeAt(winStart))) {
    if (winStart === mStart && isHighSurrogate(text.charCodeAt(winStart - 1))) {
      winStart -= 1;
    } else {
      winStart += 1;
    }
  }
  if (winEnd < len && winEnd > winStart && isHighSurrogate(text.charCodeAt(winEnd - 1))) {
    winEnd -= 1;
  }
  if (winEnd < winStart) winEnd = winStart;
  const leadEllipsis = winStart > 0 ? "..." : "";
  const trailEllipsis = winEnd < len ? "..." : "";
  return `${leadEllipsis}${text.slice(winStart, winEnd)}${trailEllipsis}`;
}
function formatFileMatches(files, totalMatches, truncated) {
  if (files.length === 0) {
    return "(no matches)";
  }
  const blocks = [];
  for (const fm of files) {
    const lines = fm.lines.map((l) => {
      const sep = l.isMatch ? ":" : "-";
      return `  ${l.lineNumber}${sep} ${formatLineSnippet(l)}`;
    });
    blocks.push(`${formatMatchedFileHeader(fm)}
${lines.join("\n")}`);
  }
  const footer = truncated ? `
... [truncated at ${totalMatches} matches]` : "";
  return `${blocks.join("\n")}${footer}`;
}
function measureCost(text) {
  return { chars: text.length, bytes: Buffer.byteLength(text, "utf8") };
}
function fileOmissionMarker(omitted) {
  if (omitted <= 0) return "";
  return `
  ... (+${omitted} more ${omitted === 1 ? "match" : "matches"})`;
}
function buildTruncatedNotice(shownMatches, totalMatches, shownFiles, totalFiles, maxResultsTruncated, omittedContextOnly) {
  const totalLabel = maxResultsTruncated ? `${totalMatches}+` : `${totalMatches}`;
  const filesLabel = shownFiles < totalFiles ? `across ${shownFiles} of ${totalFiles} files` : totalFiles === 1 ? "in 1 file" : `across ${totalFiles} files`;
  if (omittedContextOnly) {
    return `
... [truncated: showed all ${shownMatches} ${shownMatches === 1 ? "match" : "matches"} ${filesLabel}; omitted context lines${maxResultsTruncated ? `; capped at ${totalMatches} ${totalMatches === 1 ? "match" : "matches"}` : ""}]`;
  }
  return `
... [truncated: showed ${shownMatches} of ${totalLabel} matches ${filesLabel}]`;
}
function fitShrunkMatchLine(line, maxChars, maxBytes) {
  const prefix = `  ${line.lineNumber}: `;
  const prefixBytes = Buffer.byteLength(prefix, "utf8");
  const availChars = maxChars - prefix.length;
  const availBytes = maxBytes - prefixBytes;
  if (availChars < 24 || availBytes < 24) return null;
  let winBudget = Math.min(
    MAX_SEARCH_LINE_CHARS,
    Math.max(16, Math.min(availChars, availBytes) - 6)
  );
  for (let attempt = 0; attempt < 6; attempt++) {
    const snippet = formatLineSnippet(line, winBudget);
    const full = `${prefix}${snippet}`;
    const fullBytes = Buffer.byteLength(full, "utf8");
    if (full.length <= maxChars && fullBytes <= maxBytes) {
      return full;
    }
    const ratio = Math.min(
      availChars / Math.max(1, snippet.length),
      availBytes / Math.max(1, fullBytes - prefixBytes)
    );
    const nextWin = Math.floor(Math.min(winBudget, snippet.length) * ratio) - 4;
    if (nextWin < 16 || nextWin >= winBudget) break;
    winBudget = nextWin;
  }
  return null;
}
function formatBudgetedContentSection(params) {
  const {
    header,
    files,
    totalMatches,
    maxResultsTruncated,
    contextLines,
    charBudget,
    byteBudget
  } = params;
  const headerCost = measureCost(header);
  if (charBudget <= headerCost.chars + 40 || byteBudget <= headerCost.bytes + 40) {
    return null;
  }
  const states = [];
  let totalContextCount = 0;
  for (const fm of files) {
    const matchEntries = [];
    const contextEntries = [];
    let firstMatchLine;
    for (const l of fm.lines) {
      const sep = l.isMatch ? ":" : "-";
      const formatted = `  ${l.lineNumber}${sep} ${formatLineSnippet(l)}`;
      const entry = {
        lineNumber: l.lineNumber,
        isMatch: l.isMatch,
        formatted,
        cost: {
          chars: 1 + formatted.length,
          bytes: 1 + Buffer.byteLength(formatted, "utf8")
        }
      };
      if (l.isMatch) {
        if (!firstMatchLine) firstMatchLine = l;
        matchEntries.push(entry);
      } else {
        contextEntries.push(entry);
        totalContextCount += 1;
      }
    }
    if (matchEntries.length === 0 || !firstMatchLine) continue;
    const displayFile = formatMatchedFileHeader(fm);
    states.push({
      file: displayFile,
      headerCost: {
        chars: 1 + displayFile.length,
        bytes: 1 + Buffer.byteLength(displayFile, "utf8")
      },
      matchEntries,
      contextEntries,
      firstMatchLine,
      shownMatches: 0,
      selectedContexts: [],
      selectedLineNums: /* @__PURE__ */ new Set()
    });
  }
  if (states.length === 0) return null;
  const totalFiles = states.length;
  const effectiveTotalMatches = states.reduce((acc, s) => acc + s.matchEntries.length, 0);
  const actualTotalMatches = Math.max(totalMatches, effectiveTotalMatches);
  let usedChars = headerCost.chars;
  let usedBytes = headerCost.bytes;
  let shownMatches = 0;
  let shownContexts = 0;
  let shownFiles = 0;
  let allFilesFirstChars = headerCost.chars;
  let allFilesFirstBytes = headerCost.bytes;
  for (const st of states) {
    const first = st.matchEntries[0];
    const markerCost = measureCost(fileOmissionMarker(st.matchEntries.length - 1));
    allFilesFirstChars += st.headerCost.chars + first.cost.chars + markerCost.chars;
    allFilesFirstBytes += st.headerCost.bytes + first.cost.bytes + markerCost.bytes;
  }
  const allShownInitialNotice = measureCost(
    buildTruncatedNotice(
      totalFiles,
      actualTotalMatches,
      totalFiles,
      totalFiles,
      maxResultsTruncated,
      totalFiles === actualTotalMatches
    )
  );
  if (allFilesFirstChars + allShownInitialNotice.chars <= charBudget && allFilesFirstBytes + allShownInitialNotice.bytes <= byteBudget) {
    for (const st of states) {
      const first = st.matchEntries[0];
      const markerCost = measureCost(fileOmissionMarker(st.matchEntries.length - 1));
      st.shownMatches = 1;
      st.selectedLineNums.add(first.lineNumber);
      usedChars += st.headerCost.chars + first.cost.chars + markerCost.chars;
      usedBytes += st.headerCost.bytes + first.cost.bytes + markerCost.bytes;
      shownMatches += 1;
      shownFiles += 1;
    }
  } else {
    const stdTruncNotice = measureCost(
      buildTruncatedNotice(
        actualTotalMatches,
        actualTotalMatches,
        totalFiles,
        totalFiles,
        maxResultsTruncated,
        false
      )
    );
    const ctxTruncNotice = totalContextCount > 0 ? measureCost(
      buildTruncatedNotice(
        actualTotalMatches,
        actualTotalMatches,
        totalFiles,
        totalFiles,
        maxResultsTruncated,
        true
      )
    ) : stdTruncNotice;
    const worstTruncNotice = {
      chars: Math.max(stdTruncNotice.chars, ctxTruncNotice.chars),
      bytes: Math.max(stdTruncNotice.bytes, ctxTruncNotice.bytes)
    };
    const minOmittedNotice = totalFiles > 1 ? measureCost(
      `
... [+${totalFiles} more files; use outputMode: "files_with_matches"]`
    ) : { chars: 0, bytes: 0 };
    const bodyChars = Math.max(0, charBudget - headerCost.chars - worstTruncNotice.chars);
    const bodyBytes = Math.max(0, byteBudget - headerCost.bytes - worstTruncNotice.bytes);
    const targetOmittedChars = totalFiles > 1 ? Math.max(minOmittedNotice.chars, Math.min(220, Math.floor(bodyChars * 0.25))) : 0;
    const targetOmittedBytes = totalFiles > 1 ? Math.max(minOmittedNotice.bytes, Math.min(220, Math.floor(bodyBytes * 0.25))) : 0;
    const tryAddFirstMatch = (st, reserveChars, reserveBytes) => {
      const first = st.matchEntries[0];
      const markerCost = measureCost(fileOmissionMarker(st.matchEntries.length - 1));
      const addChars = st.headerCost.chars + first.cost.chars + markerCost.chars;
      const addBytes = st.headerCost.bytes + first.cost.bytes + markerCost.bytes;
      if (usedChars + addChars + worstTruncNotice.chars + reserveChars <= charBudget && usedBytes + addBytes + worstTruncNotice.bytes + reserveBytes <= byteBudget) {
        st.shownMatches = 1;
        st.selectedLineNums.add(first.lineNumber);
        usedChars += addChars;
        usedBytes += addBytes;
        shownMatches += 1;
        shownFiles += 1;
        return true;
      }
      return false;
    };
    for (const st of states) {
      if (tryAddFirstMatch(st, targetOmittedChars, targetOmittedBytes)) {
        continue;
      }
      if (shownFiles === 0) {
        if (tryAddFirstMatch(st, minOmittedNotice.chars, minOmittedNotice.bytes)) {
          break;
        }
        const markerCost = measureCost(fileOmissionMarker(st.matchEntries.length - 1));
        const availLineChars = charBudget - usedChars - st.headerCost.chars - markerCost.chars - worstTruncNotice.chars - minOmittedNotice.chars - 1;
        const availLineBytes = byteBudget - usedBytes - st.headerCost.bytes - markerCost.bytes - worstTruncNotice.bytes - minOmittedNotice.bytes - 1;
        const shrunk = fitShrunkMatchLine(st.firstMatchLine, availLineChars, availLineBytes);
        if (shrunk) {
          const shrunkCost = {
            chars: 1 + shrunk.length,
            bytes: 1 + Buffer.byteLength(shrunk, "utf8")
          };
          st.matchEntries[0] = {
            ...st.matchEntries[0],
            formatted: shrunk,
            cost: shrunkCost
          };
          st.shownMatches = 1;
          st.selectedLineNums.add(st.matchEntries[0].lineNumber);
          usedChars += st.headerCost.chars + shrunkCost.chars + markerCost.chars;
          usedBytes += st.headerCost.bytes + shrunkCost.bytes + markerCost.bytes;
          shownMatches += 1;
          shownFiles += 1;
        }
      }
      break;
    }
    if (shownFiles === 0) {
      const minimalTruncNotice = measureCost("\n... [truncated]");
      const canOmitNoticeForSingleExactMatch = totalFiles === 1 && states[0].matchEntries.length === 1 && !maxResultsTruncated && totalContextCount > 0;
      const fallbackReserves = [];
      if (stdTruncNotice.chars < worstTruncNotice.chars || stdTruncNotice.bytes < worstTruncNotice.bytes) {
        fallbackReserves.push(stdTruncNotice);
      }
      if (minimalTruncNotice.chars < stdTruncNotice.chars || minimalTruncNotice.bytes < stdTruncNotice.bytes) {
        fallbackReserves.push(minimalTruncNotice);
      }
      if (canOmitNoticeForSingleExactMatch) {
        fallbackReserves.push({ chars: 0, bytes: 0 });
      }
      const st = states[0];
      const first = st.matchEntries[0];
      const markerCost = measureCost(fileOmissionMarker(st.matchEntries.length - 1));
      const omitReserves = totalFiles > 1 ? [minOmittedNotice, { chars: 0, bytes: 0 }] : [{ chars: 0, bytes: 0 }];
      outer: for (const truncRes of fallbackReserves) {
        for (const omitRes of omitReserves) {
          const addChars = st.headerCost.chars + first.cost.chars + markerCost.chars;
          const addBytes = st.headerCost.bytes + first.cost.bytes + markerCost.bytes;
          if (usedChars + addChars + truncRes.chars + omitRes.chars <= charBudget && usedBytes + addBytes + truncRes.bytes + omitRes.bytes <= byteBudget) {
            st.shownMatches = 1;
            st.selectedLineNums.add(first.lineNumber);
            usedChars += addChars;
            usedBytes += addBytes;
            shownMatches += 1;
            shownFiles += 1;
            break outer;
          }
          const availLineChars = charBudget - usedChars - st.headerCost.chars - markerCost.chars - truncRes.chars - omitRes.chars - 1;
          const availLineBytes = byteBudget - usedBytes - st.headerCost.bytes - markerCost.bytes - truncRes.bytes - omitRes.bytes - 1;
          const shrunk = fitShrunkMatchLine(
            st.firstMatchLine,
            availLineChars,
            availLineBytes
          );
          if (shrunk) {
            const shrunkCost = {
              chars: 1 + shrunk.length,
              bytes: 1 + Buffer.byteLength(shrunk, "utf8")
            };
            st.matchEntries[0] = {
              ...st.matchEntries[0],
              formatted: shrunk,
              cost: shrunkCost
            };
            st.shownMatches = 1;
            st.selectedLineNums.add(st.matchEntries[0].lineNumber);
            usedChars += st.headerCost.chars + shrunkCost.chars + markerCost.chars;
            usedBytes += st.headerCost.bytes + shrunkCost.bytes + markerCost.bytes;
            shownMatches += 1;
            shownFiles += 1;
            break outer;
          }
        }
      }
    }
    if (shownFiles === 0) {
      return null;
    }
  }
  if (shownFiles === totalFiles) {
    const matchExhausted = new Array(totalFiles).fill(false);
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (let f = 0; f < totalFiles; f++) {
        if (matchExhausted[f]) continue;
        const st = states[f];
        if (st.shownMatches >= st.matchEntries.length) {
          matchExhausted[f] = true;
          continue;
        }
        const entry = st.matchEntries[st.shownMatches];
        const prevMarkerCost = measureCost(
          fileOmissionMarker(st.matchEntries.length - st.shownMatches)
        );
        const nextMarkerCost = measureCost(
          fileOmissionMarker(st.matchEntries.length - (st.shownMatches + 1))
        );
        const deltaChars = entry.cost.chars + nextMarkerCost.chars - prevMarkerCost.chars;
        const deltaBytes = entry.cost.bytes + nextMarkerCost.bytes - prevMarkerCost.bytes;
        const nextShownMatches = shownMatches + 1;
        const nextNoticeCost = measureCost(
          buildTruncatedNotice(
            nextShownMatches,
            actualTotalMatches,
            shownFiles,
            totalFiles,
            maxResultsTruncated,
            nextShownMatches === actualTotalMatches
          )
        );
        if (usedChars + deltaChars + nextNoticeCost.chars <= charBudget && usedBytes + deltaBytes + nextNoticeCost.bytes <= byteBudget) {
          st.shownMatches += 1;
          st.selectedLineNums.add(entry.lineNumber);
          usedChars += deltaChars;
          usedBytes += deltaBytes;
          shownMatches = nextShownMatches;
          progressed = true;
        } else {
          matchExhausted[f] = true;
        }
      }
    }
    if (contextLines > 0 && totalContextCount > 0) {
      const eligibleByFile = states.map((st) => {
        if (st.contextEntries.length === 0) return [];
        const renderedMatches = st.matchEntries.slice(0, st.shownMatches).map((m) => m.lineNumber);
        const unrenderedSet = new Set(
          st.matchEntries.slice(st.shownMatches).map((m) => m.lineNumber)
        );
        const eligible = [];
        for (const ctx of st.contextEntries) {
          let bestDist = Number.POSITIVE_INFINITY;
          for (const mLn of renderedMatches) {
            const dist = Math.abs(ctx.lineNumber - mLn);
            if (dist > contextLines || dist >= bestDist) continue;
            const lo = Math.min(ctx.lineNumber, mLn);
            const hi = Math.max(ctx.lineNumber, mLn);
            let blocked = false;
            for (let ln = lo + 1; ln < hi; ln++) {
              if (unrenderedSet.has(ln)) {
                blocked = true;
                break;
              }
            }
            if (!blocked) {
              bestDist = dist;
            }
          }
          if (bestDist <= contextLines) {
            eligible.push({ entry: ctx, dist: bestDist });
          }
        }
        eligible.sort((a, b) => a.dist - b.dist || a.entry.lineNumber - b.entry.lineNumber);
        return eligible.map((e) => e.entry);
      });
      const noticeCost = measureCost(
        buildTruncatedNotice(
          shownMatches,
          actualTotalMatches,
          shownFiles,
          totalFiles,
          maxResultsTruncated,
          shownMatches === actualTotalMatches
        )
      );
      const pickedCtxIdx = states.map(() => /* @__PURE__ */ new Set());
      let ctxProgressed = true;
      while (ctxProgressed) {
        ctxProgressed = false;
        for (let f = 0; f < totalFiles; f++) {
          const candidates = eligibleByFile[f];
          if (candidates.length === 0) continue;
          const st = states[f];
          const picked = pickedCtxIdx[f];
          for (let cIdx = 0; cIdx < candidates.length; cIdx++) {
            if (picked.has(cIdx)) continue;
            const ctx = candidates[cIdx];
            if (!st.selectedLineNums.has(ctx.lineNumber - 1) && !st.selectedLineNums.has(ctx.lineNumber + 1)) {
              continue;
            }
            if (usedChars + ctx.cost.chars + noticeCost.chars <= charBudget && usedBytes + ctx.cost.bytes + noticeCost.bytes <= byteBudget) {
              picked.add(cIdx);
              st.selectedContexts.push(ctx);
              st.selectedLineNums.add(ctx.lineNumber);
              usedChars += ctx.cost.chars;
              usedBytes += ctx.cost.bytes;
              shownContexts += 1;
              ctxProgressed = true;
              break;
            }
          }
        }
      }
    }
  }
  const parts = [header];
  for (let f = 0; f < shownFiles; f++) {
    const st = states[f];
    parts.push(`
${st.file}`);
    const chosenLines = [
      ...st.matchEntries.slice(0, st.shownMatches),
      ...st.selectedContexts
    ].sort((a, b) => a.lineNumber - b.lineNumber);
    for (const line of chosenLines) {
      parts.push(`
${line.formatted}`);
    }
    const omittedInFile = st.matchEntries.length - st.shownMatches;
    if (omittedInFile > 0) {
      parts.push(fileOmissionMarker(omittedInFile));
    }
  }
  const omittedContextOnly = shownFiles === totalFiles && shownMatches === actualTotalMatches && shownContexts < totalContextCount;
  const truncLine = shownFiles < totalFiles || shownMatches < actualTotalMatches || shownContexts < totalContextCount ? buildTruncatedNotice(
    shownMatches,
    actualTotalMatches,
    shownFiles,
    totalFiles,
    maxResultsTruncated,
    omittedContextOnly
  ) : maxResultsTruncated ? `
... [truncated at ${totalMatches} matches]` : "";
  let omittedFilesLine = "";
  if (shownFiles < totalFiles) {
    const bodySoFar = parts.join("");
    const truncCost = measureCost(truncLine);
    const remChars = charBudget - bodySoFar.length - truncCost.chars;
    const remBytes = byteBudget - Buffer.byteLength(bodySoFar, "utf8") - truncCost.bytes;
    const unshown = states.slice(shownFiles);
    const allItems = unshown.map((st) => `${st.file} (${st.matchEntries.length})`);
    const allLine = `
... [more files: ${allItems.join(", ")}]`;
    if (allLine.length <= remChars && Buffer.byteLength(allLine, "utf8") <= remBytes) {
      omittedFilesLine = allLine;
    } else {
      const named = [];
      let bestLine = "";
      for (let i = 0; i < unshown.length; i++) {
        const item = allItems[i];
        const leftAfter = unshown.length - (i + 1);
        const list = named.length === 0 ? item : `${named.join(", ")}, ${item}`;
        const suffix = leftAfter > 0 ? `, +${leftAfter} more ${leftAfter === 1 ? "file" : "files"}; use outputMode: "files_with_matches"]` : "]";
        const candidate = `
... [more files: ${list}${suffix}`;
        if (candidate.length <= remChars && Buffer.byteLength(candidate, "utf8") <= remBytes) {
          named.push(item);
          bestLine = candidate;
        } else {
          break;
        }
      }
      if (bestLine) {
        omittedFilesLine = bestLine;
      } else {
        const fallback = `
... [+${unshown.length} more ${unshown.length === 1 ? "file" : "files"}; use outputMode: "files_with_matches"]`;
        const shortFallback = `
... [+${unshown.length} more ${unshown.length === 1 ? "file" : "files"}]`;
        if (fallback.length <= remChars && Buffer.byteLength(fallback, "utf8") <= remBytes) {
          omittedFilesLine = fallback;
        } else if (shortFallback.length <= remChars && Buffer.byteLength(shortFallback, "utf8") <= remBytes) {
          omittedFilesLine = shortFallback;
        }
      }
    }
  }
  const bodyText = parts.join("");
  const fitsBudget = (candidate) => candidate.length <= charBudget && Buffer.byteLength(candidate, "utf8") <= byteBudget;
  const result = `${bodyText}${omittedFilesLine}${truncLine}`;
  if (fitsBudget(result)) {
    return result;
  }
  if (omittedContextOnly) {
    const compactTrunc = buildTruncatedNotice(
      shownMatches,
      actualTotalMatches,
      shownFiles,
      totalFiles,
      maxResultsTruncated,
      false
    );
    const compactResult = `${bodyText}${omittedFilesLine}${compactTrunc}`;
    if (fitsBudget(compactResult)) {
      return compactResult;
    }
  }
  if (truncLine) {
    const minimalTrunc = "\n... [truncated]";
    const withOmitted = `${bodyText}${omittedFilesLine}${minimalTrunc}`;
    if (fitsBudget(withOmitted)) {
      return withOmitted;
    }
    if (omittedFilesLine) {
      const withoutOmitted = `${bodyText}${minimalTrunc}`;
      if (fitsBudget(withoutOmitted)) {
        return withoutOmitted;
      }
    }
  }
  if (omittedContextOnly && !maxResultsTruncated && fitsBudget(bodyText)) {
    return bodyText;
  }
  return null;
}
var VALID_SEARCH_QUERY_TYPES = /* @__PURE__ */ new Set([
  "text",
  "regex",
  "glob",
  "fuzzy",
  "git",
  "symbol",
  "related"
]);
var QuerySchemaError = class extends Error {
};
function wrapCustomFitWithPermNote(customFit, permNote) {
  if (!customFit || !permNote) return customFit;
  const noteBytes = Buffer.byteLength(permNote, "utf8");
  return (charBudget, byteBudget) => {
    if (charBudget <= permNote.length || byteBudget <= noteBytes) {
      return customFit(charBudget, byteBudget);
    }
    const fitted = customFit(charBudget - permNote.length, byteBudget - noteBytes);
    return fitted !== null ? `${fitted}${permNote}` : null;
  };
}
async function executeSingleQuery(rawQuery, index, baseCwd, useRg, budget) {
  const rawRecord = rawQuery;
  const query = {
    ...rawQuery,
    ...rawRecord.path === null ? { path: void 0 } : {},
    ...rawRecord.cwd === null ? { cwd: void 0 } : {},
    ...rawRecord.glob === null ? { glob: void 0 } : {},
    ...rawRecord.fileType === null ? { fileType: void 0 } : {},
    ...rawRecord.multiline === null ? { multiline: void 0 } : {},
    ...rawRecord.enclosing === null ? { enclosing: void 0 } : {},
    ...rawRecord.caseSensitive === null ? { caseSensitive: void 0 } : {},
    ...rawRecord.outputMode === null || rawRecord.outputMode === "" ? { outputMode: void 0 } : {},
    ...rawRecord.sortBy === null || rawRecord.sortBy === "" ? { sortBy: void 0 } : {},
    ...rawRecord.contextLines === null ? { contextLines: void 0 } : {},
    ...rawRecord.maxResults === null ? { maxResults: void 0 } : {}
  };
  const pathStr = typeof query.path === "string" && query.path.trim() ? query.path.trim() : "";
  const cwdStr = typeof query.cwd === "string" && query.cwd.trim() ? query.cwd.trim() : "";
  const effectivePath = pathStr || cwdStr || void 0;
  const header = `## Query ${index + 1} [${query.type}] ${query.pattern}${effectivePath ? ` (in ${effectivePath})` : ""}`;
  try {
    if (!query.pattern || typeof query.pattern !== "string") {
      throw new QuerySchemaError(
        withValidationExample(
          "Query 'pattern' must be a non-empty string",
          TOOL_VALIDATION_EXAMPLES.batch_search
        )
      );
    }
    if (query.path !== void 0 && typeof query.path !== "string") {
      throw new QuerySchemaError(
        withValidationExample(
          "Query 'path' must be a string path",
          TOOL_VALIDATION_EXAMPLES.batch_search
        )
      );
    }
    if (query.cwd !== void 0 && typeof query.cwd !== "string") {
      throw new QuerySchemaError(
        withValidationExample(
          "Query 'cwd' must be a string path",
          TOOL_VALIDATION_EXAMPLES.batch_search
        )
      );
    }
    if (query.glob !== void 0 && typeof query.glob !== "string") {
      throw new QuerySchemaError(
        withValidationExample(
          "Query 'glob' must be a string",
          TOOL_VALIDATION_EXAMPLES.batch_search
        )
      );
    }
    if (query.fileType !== void 0 && typeof query.fileType !== "string") {
      throw new QuerySchemaError(
        withValidationExample(
          "fileType must be a string",
          TOOL_VALIDATION_EXAMPLES.batch_search
        )
      );
    }
    if (query.multiline !== void 0 && typeof query.multiline !== "boolean") {
      throw new QuerySchemaError(
        withValidationExample(
          "multiline must be a boolean",
          TOOL_VALIDATION_EXAMPLES.batch_search
        )
      );
    }
    if (query.enclosing !== void 0 && typeof query.enclosing !== "boolean") {
      throw new QuerySchemaError(
        withValidationExample(
          "enclosing must be a boolean",
          TOOL_VALIDATION_EXAMPLES.batch_search
        )
      );
    }
    if (query.caseSensitive !== void 0 && typeof query.caseSensitive !== "boolean") {
      throw new QuerySchemaError(
        withValidationExample(
          "caseSensitive must be a boolean",
          TOOL_VALIDATION_EXAMPLES.batch_search
        )
      );
    }
    if (query.outputMode !== void 0 && !["content", "files_with_matches", "count"].includes(query.outputMode)) {
      throw new QuerySchemaError(
        withValidationExample(
          "Invalid outputMode",
          TOOL_VALIDATION_EXAMPLES.batch_search
        )
      );
    }
    if (query.sortBy !== void 0 && !["path", "mtime"].includes(query.sortBy)) {
      throw new QuerySchemaError(
        withValidationExample(
          "Invalid sortBy",
          TOOL_VALIDATION_EXAMPLES.batch_search
        )
      );
    }
    if (typeof query.type !== "string" || !VALID_SEARCH_QUERY_TYPES.has(query.type)) {
      throw new QuerySchemaError(
        withValidationExample(
          `Unsupported query type: ${String(query.type)}`,
          TOOL_VALIDATION_EXAMPLES.batch_search
        )
      );
    }
    if (query.type === "symbol" && !query.pattern.trim()) {
      throw new QuerySchemaError(
        withValidationExample(
          "Symbol 'pattern' must be a non-empty identifier",
          TOOL_VALIDATION_EXAMPLES.batch_search
        )
      );
    }
    const searchRoot = effectivePath ? resolvePath(effectivePath, baseCwd) : baseCwd;
    let targetStat;
    try {
      targetStat = await fs10.stat(searchRoot);
    } catch (err) {
      const hint = isEnoentError(err) ? await formatDidYouMeanSuffix(searchRoot, baseCwd, { allowDirs: true }) : "";
      throw new Error(`Path does not exist: ${effectivePath || baseCwd}${hint}`);
    }
    if (query.type === "git") {
      const gitCwd = targetStat.isFile() ? path12.dirname(searchRoot) : searchRoot;
      const out = await runGitQuery(query, gitCwd, budget);
      return { header, text: `${header}
${out}` };
    }
    if (query.type === "glob") {
      const out = await runGlobQuery(query, searchRoot, baseCwd, targetStat.isFile(), budget);
      return { header, text: `${header}
${out}` };
    }
    if (query.type === "fuzzy") {
      const out = await runFuzzyQuery(query, searchRoot, baseCwd, targetStat.isFile(), budget);
      return { header, text: `${header}
${out}` };
    }
    const runContentSearch = async (q, root) => {
      if (useRg) {
        try {
          return await runTextOrRegexWithRg(q, root, baseCwd, budget);
        } catch (err) {
          if (err instanceof Error && err.message.startsWith("rg spawn error:")) {
            return await runTextOrRegexWithNode(q, root, baseCwd, budget);
          } else if (err instanceof Error && q.type === "regex" && /unrecognized escape sequence/i.test(err.message)) {
            const analysis = analyzeRgIdentityEscapes(q.pattern);
            if (analysis.sanitized !== q.pattern) {
              try {
                return await runTextOrRegexWithRg(
                  q,
                  root,
                  baseCwd,
                  budget,
                  analysis.sanitized
                );
              } catch (retryErr) {
                if (retryErr instanceof Error && retryErr.message.startsWith("rg spawn error:")) {
                  return await runTextOrRegexWithNode(q, root, baseCwd, budget);
                } else if (retryErr instanceof Error && /unrecognized escape sequence/i.test(retryErr.message) && analysis.hasPreservedSafeIdentityEscape && !analysis.hasUnknownEscape) {
                  return await runTextOrRegexWithNode(
                    { ...q, pattern: analysis.sanitized },
                    root,
                    baseCwd,
                    budget
                  );
                } else {
                  throw retryErr;
                }
              }
            } else if (analysis.hasPreservedSafeIdentityEscape && !analysis.hasUnknownEscape) {
              return await runTextOrRegexWithNode(q, root, baseCwd, budget);
            } else {
              throw err;
            }
          } else {
            throw err;
          }
        }
      }
      return await runTextOrRegexWithNode(q, root, baseCwd, budget);
    };
    if (query.type === "related") {
      const related = await runRelatedQuery({
        header,
        pattern: query.pattern,
        baseCwd,
        searchRoot: targetStat.isDirectory() ? searchRoot : baseCwd,
        remainingMs: getRemainingMs(budget.callDeadline),
        searchText: async (needle, root, maxResults) => {
          const res = await runContentSearch(
            { type: "text", pattern: needle, maxResults, contextLines: 0 },
            root
          );
          return res.files;
        }
      });
      return { header, text: related.text, customFit: related.customFit };
    }
    if (query.type === "symbol" || query.type === "text" || query.type === "regex") {
      const isSymbol = query.type === "symbol";
      const symName = isSymbol ? query.pattern.trim() : "";
      if (isSymbol && !symName) {
        throw new Error(
          withValidationExample(
            "Symbol 'pattern' must be a non-empty identifier",
            TOOL_VALIDATION_EXAMPLES.batch_search
          )
        );
      }
      const summaryMode = query.outputMode === "count" || query.outputMode === "files_with_matches";
      const requestedMax = clampInt(query.maxResults, 1, 200, 40);
      const execQuery = isSymbol ? {
        ...query,
        type: "regex",
        pattern: buildSymbolRegexPattern(symName),
        multiline: false,
        maxResults: summaryMode ? requestedMax : Math.max(requestedMax, 200),
        contextLines: 0
      } : query.enclosing && !summaryMode ? { ...query, contextLines: 0 } : query;
      const res = await runContentSearch(execQuery, searchRoot);
      const budgetNote = res.budgetExceeded ? "; scan budget reached \u2014 narrow 'path' or 'glob'" : "";
      const permNote = res.permissionDenied ? PERMISSION_DENIED_WARNING : "";
      if (summaryMode) {
        const body = res.files.map((fm) => {
          const displayFile = formatMatchedFileHeader(fm);
          return query.outputMode === "count" ? `${displayFile}: ${fm.count} ${!isSymbol && query.multiline ? "matches" : "matching lines"}` : displayFile;
        }).join("\n") || (res.budgetExceeded ? "(no matches before scan budget reached \u2014 narrow 'path' or 'glob')" : "(no matches)");
        const footer = res.truncated && res.files.length > 0 ? `
... [truncated; showing ${res.files.length} files${budgetNote}]` : "";
        return { header, text: `${header}
${body}${footer}${permNote}` };
      }
      if (query.enclosing) {
        const sec = await buildEnclosingSection({
          header,
          baseCwd,
          files: res.files,
          extractSymbols,
          ...isSymbol ? {
            symbolMode: {
              symbol: symName,
              caseSensitive: query.caseSensitive !== false,
              maxResults: requestedMax
            }
          } : {},
          scanTruncated: res.truncated,
          budgetExceeded: res.budgetExceeded,
          useOutlineCache: true
        });
        return {
          header,
          text: `${sec.text}${permNote}`,
          customFit: wrapCustomFitWithPermNote(sec.customFit, permNote)
        };
      }
      if (isSymbol) {
        const sec = buildSymbolSection({
          header,
          files: res.files,
          symbol: symName,
          caseSensitive: query.caseSensitive !== false,
          maxResults: requestedMax,
          scanTruncated: res.truncated,
          budgetExceeded: res.budgetExceeded,
          formatSnippet: formatLineSnippet
        });
        return {
          header,
          text: `${sec.text}${permNote}`,
          customFit: wrapCustomFitWithPermNote(sec.customFit, permNote)
        };
      }
      const formattedBody = res.files.length === 0 && res.budgetExceeded ? "(no matches before scan budget reached \u2014 narrow 'path' or 'glob')" : formatFileMatches(res.files, res.totalMatches, res.truncated) + (res.budgetExceeded && res.files.length > 0 ? "\n... [scan budget reached \u2014 narrow 'path' or 'glob']" : "");
      const text = `${header}
${formattedBody}${permNote}`;
      return {
        header,
        text,
        contentResult: res.files.length > 0 ? {
          files: res.files,
          totalMatches: res.totalMatches,
          truncated: res.truncated,
          contextLines: clampInt(query.contextLines, 0, MAX_CONTEXT_LINES, 0),
          ...res.permissionDenied ? { permissionDenied: true } : {}
        } : void 0
      };
    }
    throw new QuerySchemaError(
      withValidationExample(
        `Unsupported query type: ${String(query.type)}`,
        TOOL_VALIDATION_EXAMPLES.batch_search
      )
    );
  } catch (err) {
    return {
      header,
      text: `${header}
ERROR: ${err instanceof Error ? err.message : String(err)}`,
      ...err instanceof QuerySchemaError ? { schemaError: true } : {}
    };
  }
}
function parseSearchEngineMode(raw) {
  const norm = (raw ?? "").trim().toLowerCase();
  if (norm === "node" || norm === "rg" || norm === "auto") {
    return norm;
  }
  return "auto";
}
async function runBatchSearch(input, options = {}) {
  const parsedQueries = parseMaybeJsonArray(input?.queries);
  if (!parsedQueries.ok) {
    if (parsedQueries.kind === "corrupted_literal" || parsedQueries.kind === "wrong_type" && (typeof input?.queries === "boolean" || input?.queries === null)) {
      return {
        text: formatCorruptedArrayError({
          header: "Validation failed",
          toolName: "batch_search",
          items: [
            {
              label: "queries",
              value: parsedQueries.kind === "corrupted_literal" ? parsedQueries.value : input.queries,
              expected: "an array of query objects"
            }
          ],
          fallbackAdvice: "split into smaller queries or use a single compound read-only run_command."
        }),
        isError: true
      };
    }
    return {
      text: withValidationExample(
        "Error: 'queries' must be a non-empty array of search queries.",
        TOOL_VALIDATION_EXAMPLES.batch_search
      ),
      isError: true
    };
  }
  const rawQueries = parsedQueries.value;
  if (rawQueries.length === 0) {
    return {
      text: withValidationExample(
        "Error: 'queries' must be a non-empty array of search queries.",
        TOOL_VALIDATION_EXAMPLES.batch_search
      ),
      isError: true
    };
  }
  if (rawQueries.length > 20) {
    return {
      text: "Error: 'queries' supports at most 20 queries per call.",
      isError: true
    };
  }
  const corruptedQueries = [];
  for (let i = 0; i < rawQueries.length; i++) {
    if (!isPlainObject(rawQueries[i])) {
      corruptedQueries.push({
        label: `queries[${i}]`,
        value: rawQueries[i],
        expected: "a query object ({ type, pattern, ... })"
      });
    }
  }
  if (corruptedQueries.length > 0) {
    return {
      text: formatCorruptedArrayError({
        header: "Validation failed",
        toolName: "batch_search",
        items: corruptedQueries,
        fallbackAdvice: "split into smaller queries or use a single compound read-only run_command."
      }),
      isError: true
    };
  }
  const queries = rawQueries;
  const baseCwd = resolvePath(input.cwd || process.cwd());
  try {
    const st = await fs10.stat(baseCwd);
    if (!st.isDirectory()) {
      return { text: `Error: cwd is not a directory: ${baseCwd}`, isError: true };
    }
  } catch {
    return { text: `Error: cwd does not exist: ${baseCwd}`, isError: true };
  }
  const maxChars = clampInt(input.maxChars, 500, DEFAULT_INLINE_MAX_BYTES, 8500);
  const maxBytes = DEFAULT_INLINE_MAX_BYTES;
  const needsTextSearch = queries.some(
    (q) => q.type === "text" || q.type === "regex" || q.type === "symbol" || q.type === "related"
  );
  const engineMode = parseSearchEngineMode(process.env.AGY_FAST_SEARCH_ENGINE);
  const useRg = engineMode !== "node" && needsTextSearch && !options.forceNodeFallback && await isRipgrepAvailable();
  const callTimeoutMs = options.callTimeoutMs !== void 0 && Number.isFinite(options.callTimeoutMs) && options.callTimeoutMs > 0 ? Math.max(1, Math.trunc(options.callTimeoutMs)) : DEFAULT_BATCH_SEARCH_CALL_TIMEOUT_MS;
  const walkTimeoutMs = options.walkTimeoutMs !== void 0 && Number.isFinite(options.walkTimeoutMs) && options.walkTimeoutMs > 0 ? Math.max(1, Math.trunc(options.walkTimeoutMs)) : DEFAULT_WALK_TIMEOUT_MS;
  const walkMaxDirs = options.walkMaxDirs !== void 0 && Number.isFinite(options.walkMaxDirs) && options.walkMaxDirs > 0 ? Math.max(1, Math.trunc(options.walkMaxDirs)) : DEFAULT_WALK_MAX_DIRS;
  const walkQueryCount = queries.reduce((count, q) => {
    if (q.type === "glob" || q.type === "fuzzy") return count + 1;
    if (!useRg && (q.type === "text" || q.type === "regex" || q.type === "symbol" || q.type === "related")) {
      return count + 1;
    }
    return count;
  }, 0);
  const hasGlobFallbackCandidate = walkQueryCount === 1 && queries.some(
    (q) => q.type === "glob" && typeof q.pattern === "string" && buildGlobFallbackPlan(q.pattern.trim() || "**/*") !== null
  );
  const budget = {
    callDeadline: Date.now() + callTimeoutMs,
    walkTimeoutMs,
    walkMaxDirs,
    ...walkQueryCount >= 2 || hasGlobFallbackCandidate ? { dirCache: /* @__PURE__ */ new Map() } : {},
    ...walkQueryCount >= 1 ? { ignoreCache: /* @__PURE__ */ new Map() } : {}
  };
  const executed = await Promise.all(
    queries.map((q, idx) => executeSingleQuery(q, idx, baseCwd, useRg, budget))
  );
  const separator = "\n\n";
  const rawSections = executed.map((e) => e.text);
  const joined = rawSections.join(separator);
  const joinedBytes = Buffer.byteLength(joined, "utf8");
  const sepChars = separator.length * Math.max(0, rawSections.length - 1);
  const sepBytes = Buffer.byteLength(separator, "utf8") * Math.max(0, rawSections.length - 1);
  const rawCharLens = rawSections.map((s) => s.length);
  const rawByteLens = rawSections.map((s) => Buffer.byteLength(s, "utf8"));
  const broadScanTip = '\n... [tip: for broad scans, use outputMode: "files_with_matches" or "count"]';
  const broadScanTipBytes = Buffer.byteLength(broadScanTip, "utf8");
  const overBaseChars = joined.length > maxChars;
  const overBaseBytes = joinedBytes > maxBytes;
  const hasBroadContentTruncation = executed.some(
    (ex) => Boolean(ex.contentResult) && (ex.contentResult.truncated && ex.contentResult.totalMatches >= 40 || (overBaseChars || overBaseBytes) && (ex.contentResult.totalMatches >= 10 || ex.contentResult.totalMatches >= 4 && ex.text.length >= 1200))
  );
  const renderFittedSections = (targetMaxChars, targetMaxBytes) => {
    const overChars = joined.length > targetMaxChars;
    const overBytes = joinedBytes > targetMaxBytes;
    let finalSections = rawSections;
    if (overChars || overBytes) {
      const byteBudgets = overBytes ? computeWaterFillBudgets(rawByteLens, Math.max(0, targetMaxBytes - sepBytes)) : rawByteLens.map(() => targetMaxBytes);
      const charBudgets = overChars ? computeWaterFillBudgets(rawCharLens, Math.max(0, targetMaxChars - sepChars)) : computeWaterFillBudgets(
        rawCharLens.map(
          (len, idx) => rawByteLens[idx] > byteBudgets[idx] ? targetMaxChars : len
        ),
        Math.max(0, targetMaxChars - sepChars)
      );
      finalSections = executed.map((ex, idx) => {
        const charBudget = charBudgets[idx] ?? 0;
        const byteBudget = byteBudgets[idx] ?? 0;
        if (rawCharLens[idx] <= charBudget && rawByteLens[idx] <= byteBudget) {
          return ex.text;
        }
        if (ex.customFit) {
          return ex.customFit(charBudget, byteBudget) ?? ex.text;
        }
        if (!ex.contentResult) {
          return ex.text;
        }
        const permNote = ex.contentResult.permissionDenied ? PERMISSION_DENIED_WARNING : "";
        const permNoteBytes = permNote ? Buffer.byteLength(permNote, "utf8") : 0;
        const reservePerm = Boolean(
          permNote && charBudget > permNote.length && byteBudget > permNoteBytes
        );
        const budgeted = formatBudgetedContentSection({
          header: ex.header,
          files: ex.contentResult.files,
          totalMatches: ex.contentResult.totalMatches,
          maxResultsTruncated: ex.contentResult.truncated,
          contextLines: ex.contentResult.contextLines,
          charBudget: reservePerm ? charBudget - permNote.length : charBudget,
          byteBudget: reservePerm ? byteBudget - permNoteBytes : byteBudget
        });
        if (budgeted !== null) return reservePerm ? `${budgeted}${permNote}` : budgeted;
        if (ex.contentResult.contextLines > 0) {
          const matchOnlyFiles = ex.contentResult.files.map((fm) => ({
            ...fm,
            lines: fm.lines.filter((l) => l.isMatch)
          })).filter((fm) => fm.lines.length > 0);
          if (matchOnlyFiles.length > 0) {
            return `${ex.header}
${formatFileMatches(
              matchOnlyFiles,
              ex.contentResult.totalMatches,
              ex.contentResult.truncated
            )}${permNote}`;
          }
        }
        return ex.text;
      });
    }
    return fitSectionsToByteBudget(finalSections, targetMaxChars, targetMaxBytes, separator);
  };
  const hasInlineFilesModeHint = (text) => text.includes('use outputMode: "files_with_matches"]');
  const renderWithOptionalTip = (targetMaxChars, targetMaxBytes, allowShrinkForTip) => {
    if (!allowShrinkForTip) {
      if (hasBroadContentTruncation && !hasInlineFilesModeHint(initialFitted) && initialFitted.length + broadScanTip.length <= targetMaxChars && Buffer.byteLength(initialFitted, "utf8") + broadScanTipBytes <= targetMaxBytes) {
        return `${initialFitted}${broadScanTip}`;
      }
      return initialFitted;
    }
    if (hasBroadContentTruncation && targetMaxChars >= 400 + broadScanTip.length && targetMaxBytes >= 400 + broadScanTipBytes) {
      const fitted = renderFittedSections(
        targetMaxChars - broadScanTip.length,
        targetMaxBytes - broadScanTipBytes
      );
      if (!hasInlineFilesModeHint(fitted) && fitted.length + broadScanTip.length <= targetMaxChars && Buffer.byteLength(fitted, "utf8") + broadScanTipBytes <= targetMaxBytes) {
        return `${fitted}${broadScanTip}`;
      }
    }
    return renderFittedSections(targetMaxChars, targetMaxBytes);
  };
  const allSchemaErrors = executed.length > 0 && executed.every((ex) => ex.schemaError === true);
  const initialFitted = renderFittedSections(maxChars, maxBytes);
  const wasTruncated = overBaseChars || overBaseBytes || initialFitted !== joined;
  if (wasTruncated) {
    const spillContent = joined.endsWith("\n") ? joined : `${joined}
`;
    const reservation = reserveSpill({
      tool: "batch_search",
      rawContent: spillContent,
      totalMaxChars: maxChars,
      totalMaxBytes: maxBytes,
      availableBodyChars: Math.max(0, maxChars - sepChars),
      availableBodyBytes: Math.max(0, maxBytes - sepBytes)
    });
    if (reservation) {
      const footer = reservation.commit();
      if (footer) {
        const reducedText = renderWithOptionalTip(
          maxChars - reservation.footerChars,
          maxBytes - reservation.footerBytes,
          true
        );
        const withFooter = `${reducedText}${footer}`;
        if (withFooter.length <= maxChars && Buffer.byteLength(withFooter, "utf8") <= maxBytes) {
          return { text: withFooter, isError: allSchemaErrors };
        }
      }
    }
  }
  return {
    text: renderWithOptionalTip(maxChars, maxBytes, wasTruncated),
    isError: allSchemaErrors
  };
}
function globTargetsDir(glob, dir) {
  const normalized = glob.replace(/\\/g, "/").replace(/(^|[,{])(?:\.\/)+/g, "$1");
  const escaped = dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[/,{])${escaped}(?:$|[/},])`).test(normalized);
}
function clampInt(val, min, max, fallback = min) {
  const num = typeof val === "number" ? val : typeof val === "string" && val.trim() !== "" ? Number(val) : NaN;
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(num)));
}

// src/tools/read-slices.ts
import { promises as fs11 } from "node:fs";
import path13 from "node:path";

// src/utils/symbol-shorthand.ts
function splitSymbolShorthandSpec(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const sepIdx = trimmed.indexOf("::");
  let splitAt = -1;
  let sepLen = 0;
  if (sepIdx !== -1) {
    const hashBeforeSep = trimmed.lastIndexOf("#", sepIdx - 1);
    const lastSlashBeforeSep = Math.max(
      trimmed.lastIndexOf("/", sepIdx - 1),
      trimmed.lastIndexOf("\\", sepIdx - 1)
    );
    if (hashBeforeSep >= 0 && hashBeforeSep > lastSlashBeforeSep) {
      const between = trimmed.slice(hashBeforeSep + 1, sepIdx).trim();
      const baseBeforeHash = trimmed.slice(lastSlashBeforeSep + 1, hashBeforeSep);
      const betweenStartsLikeIdent = /^(?:[A-Za-z_$]|[-+]\[(?:[A-Za-z_:]|$))/.test(between);
      const betweenHasDot = between.includes(".");
      const baseHasDot = baseBeforeHash.includes(".");
      if (betweenStartsLikeIdent && (!betweenHasDot || baseHasDot)) {
        splitAt = hashBeforeSep;
        sepLen = 1;
      } else {
        splitAt = sepIdx;
        sepLen = 2;
      }
    } else {
      splitAt = sepIdx;
      sepLen = 2;
    }
  } else {
    const hashIdx = trimmed.lastIndexOf("#");
    if (hashIdx >= 0) {
      splitAt = hashIdx;
      sepLen = 1;
    }
  }
  if (splitAt <= 0) return null;
  const filePath = trimmed.slice(0, splitAt).trim();
  if (!filePath) return null;
  return {
    filePath,
    namesPart: trimmed.slice(splitAt + sepLen)
  };
}

// src/tools/read-slices.ts
var MAX_OUTLINES = 40;
var MAX_SLICE_FILES = 30;
var SLICE_TRUNCATION_TIP = "\n[tip: MCP responses are hard-capped <=8.8KB inline; for >150 lines across files, use parallel read_file(StartLine, EndLine) (46KB/call, 0 remote check)]";
var OUTLINE_BATCH_TIP = 'batch <=5-8 files or use mode="skeleton"';
var SKELETON_BATCH_TIP = "batch <=5-8 files or use read_file/batch_search";
function formatOutlineTruncationFooter(omittedFiles, totalFiles, outlineMode, compact = false) {
  if (compact) {
    return `
[truncated: ${omittedFiles}/${totalFiles} files omitted symbols; budget reached]`;
  }
  const tip = outlineMode === "skeleton" ? SKELETON_BATCH_TIP : OUTLINE_BATCH_TIP;
  return `
[truncated: ${omittedFiles}/${totalFiles} files omitted symbols; budget reached \u2014 ${tip}]`;
}
function formatNestedOmissionFooter(omittedNested, compact = false) {
  return compact ? `
... (+${omittedNested} nested)` : `
... (+${omittedNested} nested symbols omitted)`;
}
function pickTopLevelOmissionFooter(omittedTop, minStart, maxEnd, hasOmittedNested, availChars, availBytes) {
  const candidates = [
    hasOmittedNested ? `
... (+${omittedTop} more top-level symbols in L${minStart}-L${maxEnd} omitted, plus nested; use batch_search or read_file)` : `
... (+${omittedTop} more top-level symbols in L${minStart}-L${maxEnd} omitted; use batch_search or read_file)`,
    `
... (+${omittedTop} more in L${minStart}-L${maxEnd} omitted)`,
    `
... (+${omittedTop} L${minStart}-L${maxEnd})`
  ];
  for (const cand of candidates) {
    if (cand.length <= availChars && Buffer.byteLength(cand, "utf8") <= availBytes) {
      return cand;
    }
  }
  return null;
}
function packOutlineToBudget(header, symbols, charBudget, byteBudget) {
  const items = symbols.map((sym) => {
    const line = formatSymbolLine(sym);
    return {
      line,
      chars: line.length + 1,
      // +1 for leading '\n'
      bytes: Buffer.byteLength(line, "utf8") + 1
    };
  });
  const headerChars = header.length;
  const headerBytes = Buffer.byteLength(header, "utf8");
  let fullChars = headerChars;
  let fullBytes = headerBytes;
  for (const item of items) {
    fullChars += item.chars;
    fullBytes += item.bytes;
  }
  if (fullChars <= charBudget && fullBytes <= byteBudget) {
    return {
      text: `${header}
${items.map((it) => it.line).join("\n")}`,
      truncated: false
    };
  }
  const byDepth = /* @__PURE__ */ new Map();
  for (let idx = 0; idx < symbols.length; idx++) {
    const d = symbols[idx].depth;
    let list = byDepth.get(d);
    if (!list) {
      list = [];
      byDepth.set(d, list);
    }
    list.push(idx);
  }
  const depths = [...byDepth.keys()].sort((a, b) => a - b);
  const topDepth = depths[0] ?? 0;
  const topIndices = byDepth.get(topDepth) ?? [];
  const nestedTotalCount = symbols.length - topIndices.length;
  let topChars = headerChars;
  let topBytes = headerBytes;
  for (const idx of topIndices) {
    topChars += items[idx].chars;
    topBytes += items[idx].bytes;
  }
  if (nestedTotalCount > 0) {
    const fullNestedFooterLen = formatNestedOmissionFooter(nestedTotalCount, false).length;
    const compactNestedFooterLen = formatNestedOmissionFooter(nestedTotalCount, true).length;
    const fitsFullNested = topChars + fullNestedFooterLen <= charBudget && topBytes + fullNestedFooterLen <= byteBudget;
    const fitsCompactNested = !fitsFullNested && topChars + compactNestedFooterLen <= charBudget && topBytes + compactNestedFooterLen <= byteBudget;
    if (fitsFullNested || fitsCompactNested) {
      const useCompact = !fitsFullNested;
      const selected = new Set(topIndices);
      let usedChars = topChars;
      let usedBytes = topBytes;
      let omittedNested = nestedTotalCount;
      let stopped = false;
      for (const d of depths) {
        if (d === topDepth) continue;
        if (stopped) break;
        const indices = byDepth.get(d);
        for (const idx of indices) {
          const item = items[idx];
          const nextOmitted = omittedNested - 1;
          const nextFooterLen = nextOmitted > 0 ? formatNestedOmissionFooter(nextOmitted, useCompact).length : 0;
          if (usedChars + item.chars + nextFooterLen <= charBudget && usedBytes + item.bytes + nextFooterLen <= byteBudget) {
            selected.add(idx);
            usedChars += item.chars;
            usedBytes += item.bytes;
            omittedNested = nextOmitted;
          } else {
            stopped = true;
            break;
          }
        }
      }
      const ordered = [...selected].sort((a, b) => a - b);
      const footer = omittedNested > 0 ? formatNestedOmissionFooter(omittedNested, useCompact) : "";
      if (ordered.length === 0) {
        return { text: `${header}${footer}`, truncated: omittedNested > 0 };
      }
      return {
        text: `${header}
${ordered.map((idx) => items[idx].line).join("\n")}${footer}`,
        truncated: omittedNested > 0
      };
    }
  }
  const m = topIndices.length;
  const suffixMinStart = new Array(m);
  const suffixMaxEnd = new Array(m);
  for (let k = m - 1; k >= 0; k--) {
    const sym = symbols[topIndices[k]];
    if (k === m - 1) {
      suffixMinStart[k] = sym.startLine;
      suffixMaxEnd[k] = sym.endLine;
    } else {
      suffixMinStart[k] = Math.min(sym.startLine, suffixMinStart[k + 1]);
      suffixMaxEnd[k] = Math.max(sym.endLine, suffixMaxEnd[k + 1]);
    }
  }
  const tryPackPrefixWithTier = (tier) => {
    let usedChars = headerChars;
    let usedBytes = headerBytes;
    let pickedCount = 0;
    let chosenFooter = "";
    for (let k = 0; k < m; k++) {
      const nextOmitted = m - (k + 1);
      const item = items[topIndices[k]];
      if (nextOmitted === 0) {
        if (usedChars + item.chars <= charBudget && usedBytes + item.bytes <= byteBudget) {
          pickedCount = k + 1;
          chosenFooter = "";
        }
        break;
      }
      const remChars = charBudget - (usedChars + item.chars);
      const remBytes = byteBudget - (usedBytes + item.bytes);
      const candFooter = tier === "full" ? (() => {
        const full = nestedTotalCount > 0 ? `
... (+${nextOmitted} more top-level symbols in L${suffixMinStart[k + 1]}-L${suffixMaxEnd[k + 1]} omitted, plus nested; use batch_search or read_file)` : `
... (+${nextOmitted} more top-level symbols in L${suffixMinStart[k + 1]}-L${suffixMaxEnd[k + 1]} omitted; use batch_search or read_file)`;
        return full.length <= remChars && Buffer.byteLength(full, "utf8") <= remBytes ? full : null;
      })() : pickTopLevelOmissionFooter(
        nextOmitted,
        suffixMinStart[k + 1],
        suffixMaxEnd[k + 1],
        nestedTotalCount > 0,
        remChars,
        remBytes
      );
      if (candFooter !== null) {
        usedChars += item.chars;
        usedBytes += item.bytes;
        pickedCount = k + 1;
        chosenFooter = candFooter;
      } else {
        break;
      }
    }
    return { pickedCount, footer: chosenFooter };
  };
  let packed = tryPackPrefixWithTier("full");
  if (packed.pickedCount === 0) {
    packed = tryPackPrefixWithTier("compact");
  }
  if (packed.pickedCount > 0) {
    const pickedLines = topIndices.slice(0, packed.pickedCount).map((idx) => items[idx].line);
    return {
      text: `${header}
${pickedLines.join("\n")}${packed.footer}`,
      truncated: packed.pickedCount < m || nestedTotalCount > 0
    };
  }
  const fallbackFooter = m > 0 ? pickTopLevelOmissionFooter(
    m,
    suffixMinStart[0],
    suffixMaxEnd[0],
    nestedTotalCount > 0,
    charBudget - headerChars,
    byteBudget - headerBytes
  ) : null;
  return {
    text: fallbackFooter ? `${header}${fallbackFooter}` : header,
    truncated: true
  };
}
async function runReadSlices(input, outlineMode = "outline") {
  const hasNonNullSelector = input?.outlines !== void 0 && input.outlines !== null || input?.slices !== void 0 && input.slices !== null || input?.lineRanges !== void 0 && input.lineRanges !== null || input?.symbols !== void 0 && input.symbols !== null;
  const corruptedItems = [];
  let outlines = [];
  let sliceFormatError = null;
  if (input?.outlines !== void 0 && (!hasNonNullSelector || input.outlines !== null)) {
    const parsedOutlines = parseMaybeStringOrJsonArray(input.outlines);
    if (!parsedOutlines.ok) {
      if (parsedOutlines.kind === "corrupted_literal" || input.outlines === null || typeof input.outlines === "boolean") {
        corruptedItems.push({
          label: "outlines",
          value: parsedOutlines.kind === "corrupted_literal" ? parsedOutlines.value : input.outlines,
          expected: "an array of file path strings"
        });
      } else {
        sliceFormatError = withValidationExample(
          `Error: 'outlines' must be an array of non-empty file path strings (${parsedOutlines.detail}).`,
          TOOL_VALIDATION_EXAMPLES.read_slices
        );
      }
    } else {
      for (let i = 0; i < parsedOutlines.value.length; i++) {
        const item = parsedOutlines.value[i];
        if (item === null || typeof item === "boolean") {
          corruptedItems.push({
            label: `outlines[${i}]`,
            value: item,
            expected: "a non-empty file path string"
          });
        } else if (typeof item !== "string" || !item.trim()) {
          if (sliceFormatError === null) {
            sliceFormatError = withValidationExample(
              `Error: outlines[${i}] must be a non-empty file path string.`,
              TOOL_VALIDATION_EXAMPLES.read_slices
            );
          }
        }
      }
      if (corruptedItems.length === 0 && sliceFormatError === null) {
        outlines = parsedOutlines.value;
      }
    }
  }
  let slices = [];
  const parseSliceShorthand = (raw, label) => {
    const trimmed = raw.trim();
    const match = /^(.+):(\d+(?:-\d+)?(?:\s*,\s*\d+(?:-\d+)?)*)$/.exec(trimmed);
    if (!match || !match[1].trim()) {
      if (sliceFormatError === null) {
        sliceFormatError = withValidationExample(
          `Error: ${label} must use 'path:start-end' or 'path:start1-end1,start2-end2' format (got ${JSON.stringify(raw)}).`,
          TOOL_VALIDATION_EXAMPLES.read_slices_line_range
        );
      }
      return null;
    }
    const filePath = match[1].trim();
    const ranges = match[2].split(",").map((part) => {
      const seg = part.trim();
      const dash = seg.indexOf("-");
      if (dash === -1) {
        const n = Number(seg);
        return [n, n];
      }
      return [Number(seg.slice(0, dash)), Number(seg.slice(dash + 1))];
    });
    return { path: filePath, ranges };
  };
  if (input?.slices !== void 0 && (!hasNonNullSelector || input.slices !== null)) {
    const parsedSlices = parseMaybeJsonArray(input.slices);
    if (!parsedSlices.ok) {
      if (parsedSlices.kind === "corrupted_literal" || input.slices === null || typeof input.slices === "boolean") {
        corruptedItems.push({
          label: "slices",
          value: parsedSlices.kind === "corrupted_literal" ? parsedSlices.value : input.slices,
          expected: "an array of slice objects ({ path, ranges }) or 'path:start-end' strings"
        });
      } else if (sliceFormatError === null) {
        sliceFormatError = withValidationExample(
          `Error: 'slices' must be an array of slice objects ({ path, ranges }) or 'path:start-end' strings (${parsedSlices.detail}).`,
          TOOL_VALIDATION_EXAMPLES.read_slices
        );
      }
    } else {
      const normalizedSlices = [];
      for (let i = 0; i < parsedSlices.value.length; i++) {
        const item = parsedSlices.value[i];
        if (typeof item === "string") {
          const parsed = parseSliceShorthand(item, `slices[${i}]`);
          if (parsed) normalizedSlices.push(parsed);
          continue;
        }
        if (item === null || typeof item === "boolean") {
          corruptedItems.push({
            label: `slices[${i}]`,
            value: item,
            expected: "a slice object ({ path, ranges }) or 'path:start-end' string"
          });
          continue;
        }
        if (!isPlainObject(item)) {
          if (sliceFormatError === null) {
            sliceFormatError = withValidationExample(
              `Error: slices[${i}] must be a slice object ({ path, ranges }) or 'path:start-end' string.`,
              TOOL_VALIDATION_EXAMPLES.read_slices
            );
          }
          continue;
        }
        if (item.ranges === null || typeof item.ranges === "boolean") {
          corruptedItems.push({
            label: `slices[${i}].ranges`,
            value: item.ranges,
            expected: "an array of [startLine, endLine] pairs"
          });
        } else if (item.ranges !== void 0 && !Array.isArray(item.ranges)) {
          if (sliceFormatError === null) {
            sliceFormatError = withValidationExample(
              `Error: slices[${i}].ranges must be an array of [startLine, endLine] pairs.`,
              TOOL_VALIDATION_EXAMPLES.read_slices
            );
          }
        } else if (Array.isArray(item.ranges)) {
          for (let j = 0; j < item.ranges.length; j++) {
            const r = item.ranges[j];
            if (typeof r === "boolean" || r === null) {
              corruptedItems.push({
                label: `slices[${i}].ranges[${j}]`,
                value: r,
                expected: "a [startLine, endLine] pair"
              });
            }
          }
        }
        normalizedSlices.push(item);
      }
      if (corruptedItems.length === 0) {
        slices.push(...normalizedSlices);
      }
    }
  }
  if (input?.lineRanges !== void 0 && (!hasNonNullSelector || input.lineRanges !== null)) {
    const parsedSpecs = parseMaybeStringOrJsonArray(input.lineRanges);
    if (!parsedSpecs.ok) {
      if (parsedSpecs.kind === "corrupted_literal" || input.lineRanges === null || typeof input.lineRanges === "boolean") {
        corruptedItems.push({
          label: "lineRanges",
          value: parsedSpecs.kind === "corrupted_literal" ? parsedSpecs.value : input.lineRanges,
          expected: "an array of 'path:start-end' strings"
        });
      } else if (sliceFormatError === null) {
        sliceFormatError = withValidationExample(
          `Error: 'lineRanges' must be an array of 'path:start-end' strings (${parsedSpecs.detail}).`,
          TOOL_VALIDATION_EXAMPLES.read_slices_line_range
        );
      }
    } else {
      const normalizedSpecs = [];
      for (let i = 0; i < parsedSpecs.value.length; i++) {
        const item = parsedSpecs.value[i];
        if (item === null || typeof item === "boolean") {
          corruptedItems.push({
            label: `lineRanges[${i}]`,
            value: item,
            expected: "a 'path:start-end' string"
          });
        } else if (typeof item !== "string" || !item.trim()) {
          if (sliceFormatError === null) {
            sliceFormatError = withValidationExample(
              `Error: lineRanges[${i}] must be a non-empty 'path:start-end' string.`,
              TOOL_VALIDATION_EXAMPLES.read_slices_line_range
            );
          }
        } else {
          const parsed = parseSliceShorthand(item, `lineRanges[${i}]`);
          if (parsed) normalizedSpecs.push(parsed);
        }
      }
      if (corruptedItems.length === 0) {
        slices.push(...normalizedSpecs);
      }
    }
  }
  const symbolRequests = [];
  const parseSymbolShorthand = (raw, label) => {
    const split = splitSymbolShorthandSpec(raw);
    if (!split) {
      if (sliceFormatError === null) {
        sliceFormatError = withValidationExample(
          `Error: ${label} must use 'path::sym1,sym2' or 'path#sym' format (got ${JSON.stringify(raw)}).`,
          TOOL_VALIDATION_EXAMPLES.read_slices_symbols
        );
      }
      return null;
    }
    const { filePath, namesPart } = split;
    const names = namesPart.split(",").map((s) => s.trim()).filter(Boolean);
    if (!filePath || names.length === 0) {
      if (sliceFormatError === null) {
        sliceFormatError = withValidationExample(
          `Error: ${label} must provide both file path and symbol name(s) (got ${JSON.stringify(raw)}).`,
          TOOL_VALIDATION_EXAMPLES.read_slices_symbols
        );
      }
      return null;
    }
    return { path: filePath, names };
  };
  if (input?.symbols !== void 0 && (!hasNonNullSelector || input.symbols !== null)) {
    const parsedSymbols = parseMaybeStringOrJsonArray(input.symbols);
    if (!parsedSymbols.ok) {
      if (parsedSymbols.kind === "corrupted_literal" || input.symbols === null || typeof input.symbols === "boolean") {
        corruptedItems.push({
          label: "symbols",
          value: parsedSymbols.kind === "corrupted_literal" ? parsedSymbols.value : input.symbols,
          expected: "an array of 'path::sym1,sym2' strings or { path, names } objects"
        });
      } else if (sliceFormatError === null) {
        sliceFormatError = withValidationExample(
          `Error: 'symbols' must be an array of 'path::sym1,sym2' strings or { path, names } objects (${parsedSymbols.detail}).`,
          TOOL_VALIDATION_EXAMPLES.read_slices_symbols
        );
      }
    } else {
      const normalizedSymReqs = [];
      for (let i = 0; i < parsedSymbols.value.length; i++) {
        const item = parsedSymbols.value[i];
        if (item === null || typeof item === "boolean") {
          corruptedItems.push({
            label: `symbols[${i}]`,
            value: item,
            expected: "a 'path::sym1,sym2' string or { path, names } object"
          });
          continue;
        }
        if (typeof item === "string") {
          if (!item.trim()) {
            if (sliceFormatError === null) {
              sliceFormatError = withValidationExample(
                `Error: symbols[${i}] must be a non-empty 'path::sym1,sym2' or 'path#sym' string.`,
                TOOL_VALIDATION_EXAMPLES.read_slices_symbols
              );
            }
            continue;
          }
          const parsed = parseSymbolShorthand(item, `symbols[${i}]`);
          if (parsed) normalizedSymReqs.push(parsed);
          continue;
        }
        if (!isPlainObject(item)) {
          if (sliceFormatError === null) {
            sliceFormatError = withValidationExample(
              `Error: symbols[${i}] must be a 'path::sym1,sym2' string or { path, names } object.`,
              TOOL_VALIDATION_EXAMPLES.read_slices_symbols
            );
          }
          continue;
        }
        let itemValid = true;
        if (item.path === null || typeof item.path === "boolean") {
          corruptedItems.push({
            label: `symbols[${i}].path`,
            value: item.path,
            expected: "a non-empty file path string"
          });
          itemValid = false;
        } else if (typeof item.path !== "string" || !item.path.trim()) {
          if (sliceFormatError === null) {
            sliceFormatError = withValidationExample(
              `Error: symbols[${i}].path must be a non-empty file path string.`,
              TOOL_VALIDATION_EXAMPLES.read_slices_symbols
            );
          }
          itemValid = false;
        }
        const parsedNames = parseMaybeStringOrJsonArray(item.names);
        const validNames = [];
        if (!parsedNames.ok) {
          if (parsedNames.kind === "corrupted_literal" || item.names === null || typeof item.names === "boolean") {
            corruptedItems.push({
              label: `symbols[${i}].names`,
              value: parsedNames.kind === "corrupted_literal" ? parsedNames.value : item.names,
              expected: "a non-empty array of symbol name strings"
            });
          } else if (sliceFormatError === null) {
            sliceFormatError = withValidationExample(
              `Error: symbols[${i}].names must be a non-empty array of symbol name strings (${parsedNames.detail}).`,
              TOOL_VALIDATION_EXAMPLES.read_slices_symbols
            );
          }
          itemValid = false;
        } else {
          for (let j = 0; j < parsedNames.value.length; j++) {
            const nameItem = parsedNames.value[j];
            if (nameItem === null || typeof nameItem === "boolean") {
              corruptedItems.push({
                label: `symbols[${i}].names[${j}]`,
                value: nameItem,
                expected: "a non-empty symbol name string"
              });
              itemValid = false;
            } else if (typeof nameItem !== "string" || !nameItem.trim()) {
              if (sliceFormatError === null) {
                sliceFormatError = withValidationExample(
                  `Error: symbols[${i}].names[${j}] must be a non-empty symbol name string.`,
                  TOOL_VALIDATION_EXAMPLES.read_slices_symbols
                );
              }
              itemValid = false;
            } else {
              validNames.push(nameItem.trim());
            }
          }
          if (itemValid && validNames.length === 0) {
            if (sliceFormatError === null) {
              sliceFormatError = withValidationExample(
                `Error: symbols[${i}].names must contain at least one symbol name.`,
                TOOL_VALIDATION_EXAMPLES.read_slices_symbols
              );
            }
            itemValid = false;
          }
        }
        if (itemValid && typeof item.path === "string") {
          normalizedSymReqs.push({ path: item.path.trim(), names: validNames });
        }
      }
      if (corruptedItems.length === 0) {
        symbolRequests.push(...normalizedSymReqs);
      }
    }
  }
  if (corruptedItems.length > 0) {
    return {
      text: formatCorruptedArrayError({
        header: "Validation failed",
        toolName: "read_slices",
        items: corruptedItems,
        fallbackAdvice: "immediately fall back to parallel built-in read_file(StartLine, EndLine) calls."
      }),
      isError: true
    };
  }
  if (sliceFormatError !== null) {
    return { text: sliceFormatError, isError: true };
  }
  if (outlines.length === 0 && slices.length === 0 && symbolRequests.length === 0) {
    return {
      text: withValidationExample(
        "Error: provide at least one entry in 'outlines', 'slices', 'lineRanges', or 'symbols'.",
        TOOL_VALIDATION_EXAMPLES.read_slices
      ),
      isError: true
    };
  }
  if (outlines.length > MAX_OUTLINES || slices.length + symbolRequests.length > MAX_SLICE_FILES) {
    return {
      text: `Error: limits exceeded (max ${MAX_OUTLINES} outlines and ${MAX_SLICE_FILES} slice/symbol files per call).`,
      isError: true
    };
  }
  const baseCwd = resolvePath(input.cwd || process.cwd());
  const rawMaxChars = Number(input.maxChars ?? 8500);
  const maxChars = Number.isFinite(rawMaxChars) ? Math.max(1e3, Math.min(DEFAULT_INLINE_MAX_BYTES, Math.trunc(rawMaxChars))) : 8500;
  const maxBytes = DEFAULT_INLINE_MAX_BYTES;
  const fileCache = /* @__PURE__ */ new Map();
  async function loadLines(absPath) {
    const cached = fileCache.get(absPath);
    if (cached) return cached;
    const data = await readTextFile(absPath, void 0, {
      decodeUtf16: true,
      allowLegacyEncoding: true
    });
    const lines = data.content.replace(/\r\n/g, "\n").split("\n");
    const entry = {
      lines,
      size: data.size,
      rawBytes: data.rawBuffer.byteLength,
      encoding: data.encoding,
      stat: data.stat
    };
    fileCache.set(absPath, entry);
    return entry;
  }
  let remainingSuggestHints = 5;
  const maybeDidYouMean = async (err, absPath) => {
    if (!isEnoentError(err) || remainingSuggestHints <= 0) return "";
    remainingSuggestHints--;
    return formatDidYouMeanSuffix(absPath, baseCwd);
  };
  const formatEncodingTag = (encoding) => encoding === "gb18030" ? " [encoding: gb18030 (read-only)]" : "";
  const sectionEntries = [];
  if (outlines.length > 0) {
    const outlineResults = await Promise.all(
      outlines.map(async (rawPath) => {
        const absPath = resolvePath(rawPath, baseCwd);
        const relPath = toPosixPath(path13.relative(baseCwd, absPath)) || path13.basename(absPath);
        try {
          let checkedOutlineCache = false;
          if (outlineMode === "outline" && !fileCache.has(absPath)) {
            checkedOutlineCache = true;
            const stat2 = await fs11.stat(absPath);
            if (!stat2.isFile()) {
              throw new Error(`Not a regular file: ${absPath}`);
            }
            const cachedOutline = getCachedOutline(absPath, stat2);
            if (cachedOutline) {
              return formatStandardOutlineSection(
                relPath,
                cachedOutline.lineCount,
                cachedOutline.symbols,
                formatEncodingTag(cachedOutline.encoding)
              );
            }
          }
          const { lines, encoding, stat, rawBytes: rawBytes2 } = await loadLines(absPath);
          const statConsistent = stat && await isStableOutlineRead(absPath, stat, rawBytes2);
          const cachedSymbols = !checkedOutlineCache && statConsistent && stat ? getCachedOutline(absPath, stat)?.symbols : void 0;
          const symbols = cachedSymbols ?? extractSymbolsFromLines(absPath, lines);
          if (!cachedSymbols && statConsistent && stat) {
            setCachedOutline(absPath, stat, {
              lineCount: lines.length,
              encoding,
              symbols
            });
          }
          const encodingTag = formatEncodingTag(encoding);
          if (outlineMode === "skeleton") {
            return buildSkeletonSection(relPath, absPath, lines, symbols, encodingTag);
          }
          return formatStandardOutlineSection(relPath, lines, symbols, encodingTag);
        } catch (err) {
          const heading = outlineMode === "skeleton" ? "Skeleton" : "Outline";
          const hint = await maybeDidYouMean(err, absPath);
          return {
            kind: "error",
            fullText: `## ${heading}: ${relPath}
ERROR: ${err instanceof Error ? err.message : String(err)}${hint}`
          };
        }
      })
    );
    sectionEntries.push(...outlineResults);
  }
  if (slices.length > 0) {
    const sliceResults = await Promise.all(
      slices.map(async (req) => {
        if (!req || typeof req.path !== "string" || !req.path.trim()) {
          return {
            kind: "error",
            fullText: "## Slice: (invalid)\nERROR: 'path' must be a non-empty string"
          };
        }
        const absPath = resolvePath(req.path, baseCwd);
        const relPath = toPosixPath(path13.relative(baseCwd, absPath)) || path13.basename(absPath);
        if (!Array.isArray(req.ranges) || req.ranges.length === 0) {
          return {
            kind: "error",
            fullText: `## Slice: ${relPath}
ERROR: 'ranges' must be a non-empty array of [startLine, endLine] pairs`
          };
        }
        try {
          const { lines, encoding } = await loadLines(absPath);
          const totalLines = lines.length;
          const blocks = [];
          let hasValidRange = false;
          for (const range of req.ranges) {
            if (!Array.isArray(range) || range.length < 2) {
              blocks.push("ERROR: each range must be [startLine, endLine]");
              continue;
            }
            const rawStart = Math.trunc(Number(range[0]));
            const rawEnd = Math.trunc(Number(range[1]));
            if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) {
              blocks.push(`ERROR: invalid range [${String(range[0])}, ${String(range[1])}]`);
              continue;
            }
            const start = Math.max(1, rawStart);
            const end = Math.min(totalLines, rawEnd);
            if (start > totalLines) {
              hasValidRange = true;
              blocks.push(
                `--- L${rawStart}-L${rawEnd} (out of bounds; file has ${totalLines} lines) ---`
              );
              continue;
            }
            if (end < start) {
              blocks.push(
                `ERROR: startLine (${rawStart}) > endLine (${rawEnd})`
              );
              continue;
            }
            hasValidRange = true;
            const width = String(end).length;
            const snippet = [`--- L${start}-L${end} (of ${totalLines}) ---`];
            for (let ln = start; ln <= end; ln++) {
              const num = String(ln).padStart(width, " ");
              snippet.push(`${num}: ${lines[ln - 1] ?? ""}`);
            }
            blocks.push(snippet.join("\n"));
          }
          return {
            kind: hasValidRange ? "static" : "error",
            fullText: `## Slice: ${relPath} (${totalLines} lines)${formatEncodingTag(encoding)}
${blocks.join("\n")}`
          };
        } catch (err) {
          const hint = await maybeDidYouMean(err, absPath);
          return {
            kind: "error",
            fullText: `## Slice: ${relPath}
ERROR: ${err instanceof Error ? err.message : String(err)}${hint}`
          };
        }
      })
    );
    sectionEntries.push(...sliceResults);
  }
  const normalizeContainerName = (kind, rawName) => {
    let name = rawName.trim();
    if (kind === "impl") {
      if (name.startsWith("<")) {
        let angle = 0;
        for (let k = 0; k < name.length; k++) {
          if (name[k] === "<") angle++;
          else if (name[k] === ">") {
            angle--;
            if (angle === 0) {
              name = name.slice(k + 1).trim();
              break;
            }
          }
        }
      }
      name = name.replace(/\s+where\b[\s\S]*$/, "").trim();
      const forMatch = /\s+for\s+([\s\S]+)$/.exec(name);
      if (forMatch?.[1]) {
        name = forMatch[1].trim();
      }
      name = name.replace(/^(?:&(?:\s*'[A-Za-z_]\w*)?(?:\s+mut\b)?\s*)+/, "").trim();
    }
    const ltIdx = name.indexOf("<");
    if (ltIdx > 0) {
      name = name.slice(0, ltIdx).trim();
    }
    return name;
  };
  const normalizeQualifiedSep = (name) => name.replace(/::/g, ".");
  const CONTAINER_SYMBOL_KINDS = /* @__PURE__ */ new Set([
    "class",
    "interface",
    "implementation",
    "protocol",
    "struct",
    "impl",
    "trait",
    "mod",
    "namespace",
    "module"
  ]);
  if (symbolRequests.length > 0) {
    const symbolResults = await Promise.all(
      symbolRequests.map(async (req) => {
        const absPath = resolvePath(req.path, baseCwd);
        const relPath = toPosixPath(path13.relative(baseCwd, absPath)) || path13.basename(absPath);
        try {
          const { lines, encoding, stat, rawBytes: rawBytes2 } = await loadLines(absPath);
          const totalLines = lines.length;
          const statConsistent = stat && await isStableOutlineRead(absPath, stat, rawBytes2);
          const cachedSymbols = statConsistent && stat ? getCachedOutline(absPath, stat)?.symbols : void 0;
          const allSymbols = cachedSymbols ?? extractSymbolsFromLines(absPath, lines);
          if (!cachedSymbols && statConsistent && stat) {
            setCachedOutline(absPath, stat, {
              lineCount: totalLines,
              encoding,
              symbols: allSymbols
            });
          }
          const qualified = [];
          const containerStack = [];
          for (const sym of allSymbols) {
            while (containerStack.length > 0 && (containerStack[containerStack.length - 1].endLine < sym.startLine || containerStack[containerStack.length - 1].depth >= sym.depth)) {
              containerStack.pop();
            }
            const immediateParent = containerStack.length > 0 ? containerStack[containerStack.length - 1].name : "";
            const baseImmediateParent = immediateParent.replace(/\([^()]*\)$/, "").trim();
            const fullChain = containerStack.map((c) => c.name).join(".");
            const alreadyPrefixed = immediateParent.length > 0 && (sym.name.startsWith(`${immediateParent}.`) || sym.name.startsWith(`${immediateParent}::`));
            const qualifiedName = alreadyPrefixed ? sym.name : fullChain ? `${fullChain}.${sym.name}` : sym.name;
            const immediateName = alreadyPrefixed ? sym.name : immediateParent ? `${immediateParent}.${sym.name}` : sym.name;
            const baseImmediateName = alreadyPrefixed ? sym.name : baseImmediateParent ? `${baseImmediateParent}.${sym.name}` : sym.name;
            qualified.push({
              sym,
              qualifiedName,
              immediateName,
              baseImmediateName,
              qualifiedNorm: normalizeQualifiedSep(qualifiedName),
              immediateNorm: normalizeQualifiedSep(immediateName),
              baseImmediateNorm: normalizeQualifiedSep(baseImmediateName),
              rawNorm: normalizeQualifiedSep(sym.name)
            });
            if (CONTAINER_SYMBOL_KINDS.has(sym.kind)) {
              const containerName = normalizeContainerName(sym.kind, sym.name);
              if (containerName) {
                containerStack.push({
                  name: containerName,
                  endLine: sym.endLine,
                  depth: sym.depth
                });
              }
            }
          }
          const blocks = [];
          let hasSymbolHit = false;
          for (const rawQuery of req.names) {
            const q = rawQuery.trim();
            const qNorm = normalizeQualifiedSep(q);
            const qLower = q.toLowerCase();
            const qNormLower = qNorm.toLowerCase();
            let hits = qualified.filter(
              (item) => item.qualifiedName === q || item.immediateName === q || item.baseImmediateName === q || item.sym.name === q || item.qualifiedNorm === qNorm || item.immediateNorm === qNorm || item.baseImmediateNorm === qNorm || item.rawNorm === qNorm
            );
            if (hits.length === 0) {
              hits = qualified.filter(
                (item) => item.qualifiedName.toLowerCase() === qLower || item.immediateName.toLowerCase() === qLower || item.baseImmediateName.toLowerCase() === qLower || item.sym.name.toLowerCase() === qLower || item.qualifiedNorm.toLowerCase() === qNormLower || item.immediateNorm.toLowerCase() === qNormLower || item.baseImmediateNorm.toLowerCase() === qNormLower || item.rawNorm.toLowerCase() === qNormLower
              );
            }
            if (hits.length === 0) {
              hits = qualified.filter(
                (item) => item.sym.detail && item.sym.detail.toLowerCase().includes(qLower)
              );
            }
            if (hits.length === 0) {
              const sample = qualified.slice(0, 12).map((x) => `${x.qualifiedName}(L${x.sym.startLine})`).join(", ");
              blocks.push(
                `--- Symbol '${q}' NOT FOUND ---
Available symbols: ${sample || "(none)"}`
              );
              continue;
            }
            hasSymbolHit = true;
            const shownHits = hits.slice(0, 3);
            for (const hit of shownHits) {
              const start = Math.max(1, hit.sym.startLine);
              const end = Math.min(totalLines, hit.sym.endLine);
              const width = String(end).length;
              const detailTag = hit.sym.detail ? ` ${hit.sym.detail}` : "";
              const snippet = [
                `--- [${hit.sym.kind}] ${hit.qualifiedName}${detailTag} L${start}-L${end} (of ${totalLines}) ---`
              ];
              for (let ln = start; ln <= end; ln++) {
                const num = String(ln).padStart(width, " ");
                snippet.push(`${num}: ${lines[ln - 1] ?? ""}`);
              }
              blocks.push(snippet.join("\n"));
            }
            if (hits.length > shownHits.length) {
              blocks.push(
                `... (+${hits.length - shownHits.length} more matches for '${q}')`
              );
            }
          }
          return {
            kind: hasSymbolHit ? "static" : "error",
            fullText: `## Symbols: ${relPath} (${totalLines} lines)${formatEncodingTag(encoding)}
${blocks.join("\n")}`
          };
        } catch (err) {
          const hint = await maybeDidYouMean(err, absPath);
          return {
            kind: "error",
            fullText: `## Symbols: ${relPath}
ERROR: ${err instanceof Error ? err.message : String(err)}${hint}`
          };
        }
      })
    );
    sectionEntries.push(...symbolResults);
  }
  const allSectionsFailed = sectionEntries.every((entry) => entry.kind === "error");
  const separator = "\n\n";
  const sepChars = separator.length * Math.max(0, sectionEntries.length - 1);
  const sepBytes = Buffer.byteLength(separator, "utf8") * Math.max(0, sectionEntries.length - 1);
  const charSizes = sectionEntries.map((s) => s.fullText.length);
  const byteSizes = sectionEntries.map(
    (s) => Buffer.byteLength(s.fullText, "utf8")
  );
  const rawChars = charSizes.reduce((sum, n) => sum + n, 0) + sepChars;
  const rawBytes = byteSizes.reduce((sum, n) => sum + n, 0) + sepBytes;
  const isOverBudget = rawChars > maxChars || rawBytes > maxBytes;
  if (!isOverBudget) {
    return {
      text: sectionEntries.map((s) => s.fullText).join(separator),
      isError: false,
      allSectionsFailed
    };
  }
  const hasSlicesOrSymbols = slices.length > 0 || symbolRequests.length > 0;
  const isMultiFileOutline = outlines.length > 1;
  const maxPossibleFooter = hasSlicesOrSymbols ? isMultiFileOutline ? `${formatOutlineTruncationFooter(outlines.length, outlines.length, outlineMode, true)}${SLICE_TRUNCATION_TIP}` : SLICE_TRUNCATION_TIP : isMultiFileOutline ? formatOutlineTruncationFooter(outlines.length, outlines.length, outlineMode) : null;
  const canReserveFooter = maxPossibleFooter !== null && maxChars > maxPossibleFooter.length + 200 && maxBytes > Buffer.byteLength(maxPossibleFooter, "utf8") + 200;
  const reservedChars = canReserveFooter ? maxPossibleFooter.length : 0;
  const reservedBytes = canReserveFooter ? Buffer.byteLength(maxPossibleFooter, "utf8") : 0;
  const bodyMaxChars = maxChars - reservedChars;
  const bodyMaxBytes = maxBytes - reservedBytes;
  const availChars = Math.max(0, bodyMaxChars - sepChars);
  const availBytes = Math.max(0, bodyMaxBytes - sepBytes);
  const charBudgets = computeWaterFillBudgets(charSizes, availChars);
  const byteBudgets = computeWaterFillBudgets(byteSizes, availBytes);
  let truncatedOutlineCount = 0;
  const sections = sectionEntries.map((entry, idx) => {
    const isOutlineSection = idx < outlines.length;
    const exceedsBudget = charSizes[idx] > charBudgets[idx] || byteSizes[idx] > byteBudgets[idx];
    if (entry.kind === "outline" && exceedsBudget) {
      const packed = packOutlineToBudget(
        entry.header,
        entry.symbols,
        charBudgets[idx],
        byteBudgets[idx]
      );
      if (isOutlineSection && (packed.truncated || packed.text.length > charBudgets[idx] || Buffer.byteLength(packed.text, "utf8") > byteBudgets[idx])) {
        truncatedOutlineCount++;
      }
      return packed.text;
    }
    if (entry.kind === "skeleton" && exceedsBudget) {
      const packed = packSkeletonToBudget(
        entry.header,
        entry.blocks,
        charBudgets[idx],
        byteBudgets[idx]
      );
      if (isOutlineSection && (packed.truncated || packed.text.length > charBudgets[idx] || Buffer.byteLength(packed.text, "utf8") > byteBudgets[idx])) {
        truncatedOutlineCount++;
      }
      return packed.text;
    }
    if (isOutlineSection && exceedsBudget) {
      truncatedOutlineCount++;
    }
    return entry.fullText;
  });
  const body = fitSectionsToByteBudget(
    sections,
    bodyMaxChars,
    bodyMaxBytes,
    separator
  );
  let actualFooter = "";
  if (canReserveFooter) {
    if (hasSlicesOrSymbols) {
      actualFooter = isMultiFileOutline && truncatedOutlineCount > 0 ? `${formatOutlineTruncationFooter(truncatedOutlineCount, outlines.length, outlineMode, true)}${SLICE_TRUNCATION_TIP}` : SLICE_TRUNCATION_TIP;
    } else if (isMultiFileOutline && truncatedOutlineCount > 0) {
      actualFooter = formatOutlineTruncationFooter(
        truncatedOutlineCount,
        outlines.length,
        outlineMode
      );
    }
  }
  if (actualFooter && body.length + actualFooter.length <= maxChars && Buffer.byteLength(body, "utf8") + Buffer.byteLength(actualFooter, "utf8") <= maxBytes) {
    return { text: `${body}${actualFooter}`, isError: false, allSectionsFailed };
  }
  return { text: body, isError: false, allSectionsFailed };
}
async function runQuickOutline(input) {
  const rawInput = input;
  const rawPaths = rawInput?.paths !== void 0 ? rawInput.paths : rawInput?.outlines !== void 0 ? rawInput.outlines : rawInput?.files;
  if (rawPaths === void 0) {
    return {
      text: withValidationExample(
        "Error: provide at least one file path in 'paths'.",
        TOOL_VALIDATION_EXAMPLES.quick_outline
      ),
      isError: true
    };
  }
  const parsedPaths = parseMaybeStringOrJsonArray(rawPaths);
  const corruptedItems = [];
  let firstInvalidError = null;
  if (!parsedPaths.ok) {
    if (parsedPaths.kind === "corrupted_literal" || rawPaths === null || typeof rawPaths === "boolean") {
      corruptedItems.push({
        label: "paths",
        value: parsedPaths.kind === "corrupted_literal" ? parsedPaths.value : rawPaths,
        expected: "an array of file path strings"
      });
    } else {
      firstInvalidError = withValidationExample(
        `Error: 'paths' must be an array of non-empty file path strings (${parsedPaths.detail}).`,
        TOOL_VALIDATION_EXAMPLES.quick_outline
      );
    }
  } else {
    for (let i = 0; i < parsedPaths.value.length; i++) {
      const item = parsedPaths.value[i];
      if (item === null || typeof item === "boolean") {
        corruptedItems.push({
          label: `paths[${i}]`,
          value: item,
          expected: "a non-empty file path string"
        });
      } else if (typeof item !== "string" || !item.trim()) {
        if (firstInvalidError === null) {
          firstInvalidError = withValidationExample(
            `Error: paths[${i}] must be a non-empty file path string.`,
            TOOL_VALIDATION_EXAMPLES.quick_outline
          );
        }
      }
    }
  }
  if (corruptedItems.length > 0) {
    return {
      text: formatCorruptedArrayError({
        header: "Validation failed",
        toolName: "quick_outline",
        items: corruptedItems,
        fallbackAdvice: "immediately fall back to parallel built-in read_file(StartLine, EndLine) calls."
      }),
      isError: true
    };
  }
  if (firstInvalidError !== null) {
    return { text: firstInvalidError, isError: true };
  }
  const paths = parsedPaths.value;
  if (paths.length === 0) {
    return {
      text: withValidationExample(
        "Error: provide at least one file path in 'paths'.",
        TOOL_VALIDATION_EXAMPLES.quick_outline
      ),
      isError: true
    };
  }
  if (paths.length > MAX_OUTLINES) {
    return {
      text: `Error: limit exceeded (max ${MAX_OUTLINES} paths per call).`,
      isError: true
    };
  }
  const rawMode = rawInput?.mode;
  let mode = "outline";
  if (rawMode !== void 0 && rawMode !== null && rawMode !== "") {
    if (rawMode !== "outline" && rawMode !== "skeleton") {
      return {
        text: withValidationExample(
          `Error: 'mode' must be "outline" or "skeleton" (got ${JSON.stringify(rawMode)}).`,
          TOOL_VALIDATION_EXAMPLES.quick_outline
        ),
        isError: true
      };
    }
    mode = rawMode;
  }
  return runReadSlices(
    {
      cwd: input?.cwd,
      outlines: paths,
      maxChars: input?.maxChars
    },
    mode
  );
}

// src/tools/run-checks.ts
import { promises as fs12 } from "node:fs";
import { performance } from "node:perf_hooks";
async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIdx = 0;
  async function runWorker() {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx]);
    }
  }
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}
function shrinkPassBlocks(passEntries, passPoolChars, passPoolBytes, blocks) {
  const noCmds = passEntries.map((p) => `${p.compactHeader}: ${p.body}`);
  const totalNoCmdChars = noCmds.reduce((sum, s) => sum + s.length, 0);
  const totalNoCmdBytes = noCmds.reduce(
    (sum, s) => sum + Buffer.byteLength(s, "utf8"),
    0
  );
  let passChars = 0;
  let passBytes = 0;
  let truncated = false;
  if (totalNoCmdChars <= passPoolChars && totalNoCmdBytes <= passPoolBytes) {
    const cmdOverheadChars = passEntries.map(
      (p, idx) => p.fullBlock.length - noCmds[idx].length
    );
    const cmdOverheadBytes = passEntries.map(
      (p, idx) => Buffer.byteLength(p.fullBlock, "utf8") - Buffer.byteLength(noCmds[idx], "utf8")
    );
    const extraCharShares = computeWaterFillBudgets(
      cmdOverheadChars,
      passPoolChars - totalNoCmdChars
    );
    const extraByteShares = computeWaterFillBudgets(
      cmdOverheadBytes,
      passPoolBytes - totalNoCmdBytes
    );
    for (let idx = 0; idx < passEntries.length; idx++) {
      const p = passEntries[idx];
      const keepFull = cmdOverheadChars[idx] <= (extraCharShares[idx] ?? 0) && cmdOverheadBytes[idx] <= (extraByteShares[idx] ?? 0);
      const chosen = keepFull ? p.fullBlock : noCmds[idx];
      if (chosen !== p.fullBlock) truncated = true;
      blocks[p.index] = chosen;
      passChars += chosen.length;
      passBytes += Buffer.byteLength(chosen, "utf8");
    }
    return { passChars, passBytes, truncated };
  }
  const passCharShares = computeWaterFillBudgets(
    noCmds.map((s) => s.length),
    passPoolChars
  );
  const passByteShares = computeWaterFillBudgets(
    noCmds.map((s) => Buffer.byteLength(s, "utf8")),
    passPoolBytes
  );
  for (let idx = 0; idx < passEntries.length; idx++) {
    const p = passEntries[idx];
    const noCmd = noCmds[idx];
    const shareChars = passCharShares[idx] ?? 0;
    const shareBytes = passByteShares[idx] ?? 0;
    let shrunk = noCmd;
    if (noCmd.length > shareChars || Buffer.byteLength(noCmd, "utf8") > shareBytes) {
      const hdrBytes = Buffer.byteLength(p.compactHeader, "utf8");
      const bodyCharsAvail = shareChars - p.compactHeader.length - 2;
      const bodyBytesAvail = shareBytes - hdrBytes - 2;
      if (bodyCharsAvail >= 8 && bodyBytesAvail >= 8) {
        const tag = p.signalTag;
        const tagBytes = tag ? Buffer.byteLength(tag, "utf8") : 0;
        const suffixWithSpace = tag ? ` ${tag}` : "";
        if (tag && p.body.endsWith(suffixWithSpace) && bodyCharsAvail >= tag.length + 12 && bodyBytesAvail >= tagBytes + 12) {
          const baseBody = p.body.slice(0, p.body.length - suffixWithSpace.length);
          const baseCharsAvail = bodyCharsAvail - suffixWithSpace.length;
          const baseBytesAvail = bodyBytesAvail - tagBytes - 1;
          const trimmedBase = sliceUtf8Bytes(
            sliceSafeChars(baseBody, baseCharsAvail - 3),
            baseBytesAvail - 3
          );
          shrunk = trimmedBase.length > 0 ? `${p.compactHeader}: ${trimmedBase}... ${tag}` : `${p.compactHeader}: ${tag}`;
        } else {
          const trimmedBody = sliceUtf8Bytes(
            sliceSafeChars(p.body, bodyCharsAvail - 3),
            bodyBytesAvail - 3
          );
          shrunk = trimmedBody.length > 0 ? `${p.compactHeader}: ${trimmedBody}...` : p.compactHeader;
        }
      } else if (p.compactHeader.length <= shareChars && hdrBytes <= shareBytes) {
        shrunk = p.compactHeader;
      } else {
        shrunk = sliceUtf8Bytes(
          sliceSafeChars(p.compactHeader, shareChars),
          shareBytes
        );
      }
    }
    if (shrunk !== p.fullBlock) truncated = true;
    blocks[p.index] = shrunk;
    passChars += shrunk.length;
    passBytes += Buffer.byteLength(shrunk, "utf8");
  }
  return { passChars, passBytes, truncated };
}
var JSON_OBJECT_KEY_PREFIX = /^\{\s*"[^"\r\n]*"\s*:/;
function decodeStringifiedCommandSpec(raw) {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    if (JSON_OBJECT_KEY_PREFIX.test(trimmed)) {
      return { kind: "corrupted", detail: "received truncated JSON object text" };
    }
    return { kind: "shell" };
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return JSON_OBJECT_KEY_PREFIX.test(trimmed) ? { kind: "corrupted", detail: "received malformed JSON object text" } : { kind: "shell" };
  }
  if (!isPlainObject(parsed)) {
    return { kind: "shell" };
  }
  if (typeof parsed.command === "string" && parsed.command.trim()) {
    return { kind: "spec", spec: parsed };
  }
  return { kind: "corrupted", detail: "received JSON object text without a 'command' string" };
}
async function runChecks(input, budgetMs = MCP_CALL_BUDGET_SEC * 1e3) {
  const parsedCommands = parseMaybeJsonArray(input?.commands);
  if (!parsedCommands.ok) {
    if (parsedCommands.kind === "corrupted_literal" || parsedCommands.kind === "wrong_type" && (typeof input?.commands === "boolean" || input?.commands === null)) {
      return {
        text: formatCorruptedArrayError({
          header: "Validation failed",
          toolName: "run_checks",
          items: [
            {
              label: "commands",
              value: parsedCommands.kind === "corrupted_literal" ? parsedCommands.value : input.commands,
              expected: "an array of command specs"
            }
          ],
          fallbackAdvice: "immediately fall back to a single compound run_command call."
        }),
        isError: true
      };
    }
    return {
      text: withValidationExample(
        "Error: 'commands' must be a non-empty array of check commands.",
        TOOL_VALIDATION_EXAMPLES.run_checks
      ),
      isError: true
    };
  }
  const rawCommands = parsedCommands.value;
  if (rawCommands.length === 0) {
    return {
      text: withValidationExample(
        "Error: 'commands' must be a non-empty array of check commands.",
        TOOL_VALIDATION_EXAMPLES.run_checks
      ),
      isError: true
    };
  }
  if (rawCommands.length > 12) {
    return {
      text: "Error: 'commands' supports at most 12 commands per call.",
      isError: true
    };
  }
  const corruptedCommands = [];
  const decodedSpecs = [];
  for (let i = 0; i < rawCommands.length; i++) {
    const raw = rawCommands[i];
    if (typeof raw !== "string" && !isPlainObject(raw)) {
      corruptedCommands.push({
        label: `commands[${i}]`,
        value: raw,
        expected: "a command string or object ({ name?, command, cwd?, timeoutSec? })"
      });
      continue;
    }
    if (typeof raw === "string") {
      const decoded = decodeStringifiedCommandSpec(raw);
      if (decoded.kind === "corrupted") {
        corruptedCommands.push({
          label: `commands[${i}]`,
          value: raw,
          expected: `a command object (${decoded.detail}; refusing to run JSON text as a shell command)`
        });
      } else if (decoded.kind === "spec") {
        decodedSpecs[i] = decoded.spec;
      }
    }
  }
  if (corruptedCommands.length > 0) {
    return {
      text: formatCorruptedArrayError({
        header: "Validation failed",
        toolName: "run_checks",
        items: corruptedCommands,
        fallbackAdvice: "immediately fall back to a single compound run_command call."
      }),
      isError: true
    };
  }
  const baseCwd = resolvePath(input.cwd || process.cwd());
  try {
    const st = await fs12.stat(baseCwd);
    if (!st.isDirectory()) {
      return { text: `Error: cwd is not a directory: ${baseCwd}`, isError: true };
    }
  } catch {
    return { text: `Error: cwd does not exist: ${baseCwd}`, isError: true };
  }
  if (input.failFast !== void 0 && input.failFast !== null && typeof input.failFast !== "boolean") {
    return {
      text: "Error: 'failFast' must be a boolean.",
      isError: true
    };
  }
  const failFast = input.failFast === true;
  const rawOutputMode = input.outputMode === null || input.outputMode === "" ? void 0 : input.outputMode;
  if (rawOutputMode !== void 0 && rawOutputMode !== "compact" && rawOutputMode !== "full") {
    return {
      text: withValidationExample(
        `Error: 'outputMode' must be "compact" or "full" (got ${JSON.stringify(rawOutputMode)}).`,
        TOOL_VALIDATION_EXAMPLES.run_checks
      ),
      isError: true
    };
  }
  const concurrency = clampInt2(input.concurrency, 1, 8, 4);
  const defaultTimeoutSec = clampInt2(input.timeoutSec, 1, MCP_CALL_BUDGET_SEC, 60);
  const outputMode = rawOutputMode === "full" ? "full" : "compact";
  const maxChars = clampInt2(input.maxChars, 500, DEFAULT_INLINE_MAX_BYTES, 8e3);
  const maxBytes = DEFAULT_INLINE_MAX_BYTES;
  const normalized = [];
  for (let i = 0; i < rawCommands.length; i++) {
    const raw = rawCommands[i];
    const spec = decodedSpecs[i] ?? (typeof raw === "string" ? { command: raw } : raw);
    if (!spec || typeof spec.command !== "string" || !spec.command.trim()) {
      return {
        text: withValidationExample(
          `Error: commands[${i}] must contain a non-empty 'command' string.`,
          TOOL_VALIDATION_EXAMPLES.run_checks
        ),
        isError: true
      };
    }
    if (spec.cwd !== void 0 && spec.cwd !== null && typeof spec.cwd !== "string") {
      return {
        text: `Error: commands[${i}].cwd must be a string path.`,
        isError: true
      };
    }
    const trimmedSpecCwd = spec.cwd?.trim() || "";
    const cmdCwd = trimmedSpecCwd ? resolvePath(trimmedSpecCwd, baseCwd) : baseCwd;
    if (trimmedSpecCwd) {
      try {
        const st = await fs12.stat(cmdCwd);
        if (!st.isDirectory()) {
          return {
            text: `Error: commands[${i}].cwd is not a directory: ${cmdCwd}`,
            isError: true
          };
        }
      } catch {
        return {
          text: `Error: commands[${i}].cwd does not exist: ${cmdCwd}`,
          isError: true
        };
      }
    }
    const cmdTimeoutSec = clampInt2(
      spec.timeoutSec,
      1,
      MCP_CALL_BUDGET_SEC,
      defaultTimeoutSec
    );
    normalized.push({
      index: i,
      name: (typeof spec.name === "string" ? spec.name.trim() : "") || `check-${i + 1}`,
      command: spec.command.trim(),
      cwd: cmdCwd,
      timeoutMs: cmdTimeoutSec * 1e3
    });
  }
  const safeBudgetMs = Number.isFinite(budgetMs) && budgetMs > 0 ? Math.max(100, Math.trunc(budgetMs)) : MCP_CALL_BUDGET_SEC * 1e3;
  const wallStart = performance.now();
  const deadline = wallStart + safeBudgetMs;
  const abortController = failFast ? new AbortController() : null;
  const checkEnv = buildNonInteractiveCheckEnv();
  const outcomes = await mapWithConcurrency(
    normalized,
    concurrency,
    async (spec) => {
      if (abortController?.signal.aborted) {
        return { spec, result: null, passed: false, skippedByFailFast: true };
      }
      const remainingMs = deadline - performance.now();
      if (remainingMs < 100) return { spec, result: null, passed: false };
      const result = await runShellCommandAsync(spec.command, {
        cwd: spec.cwd,
        timeoutMs: Math.min(spec.timeoutMs, remainingMs),
        env: checkEnv,
        ...abortController ? { signal: abortController.signal } : {}
      });
      if (result.aborted) {
        return { spec, result, passed: false, cancelledByFailFast: true };
      }
      const passed = !result.error && !result.timedOut && result.exitCode === 0;
      if (!passed && abortController && !abortController.signal.aborted) {
        abortController.abort();
      }
      return { spec, result, passed };
    }
  );
  const wallMs = Math.round(performance.now() - wallStart);
  const passedCount = outcomes.filter((o) => o.passed).length;
  const skippedCount = outcomes.filter((o) => o.skippedByFailFast).length;
  const cancelledCount = outcomes.filter((o) => o.cancelledByFailFast).length;
  const notRunCount = outcomes.filter((o) => !o.result && !o.skippedByFailFast).length;
  const failedCount = outcomes.length - passedCount - skippedCount - cancelledCount - notRunCount;
  const counts = [`${passedCount}/${outcomes.length} passed`];
  if (failedCount > 0) counts.push(`${failedCount} failed`);
  if (cancelledCount > 0 && skippedCount > 0) {
    counts.push(`${cancelledCount} cancelled, ${skippedCount} skipped (failFast)`);
  } else if (cancelledCount > 0) {
    counts.push(`${cancelledCount} cancelled (failFast)`);
  } else if (skippedCount > 0) {
    counts.push(`${skippedCount} skipped (failFast)`);
  }
  if (notRunCount > 0) {
    counts.push(
      `${notRunCount} not run (call time budget of ${Math.round(safeBudgetMs / 1e3)}s used up; run them in another call)`
    );
  }
  const summaryHeader = `Checks: ${counts.join(", ")} (wall: ${wallMs}ms)`;
  const separator = "\n\n";
  const capCmdDisplay = (cmd, maxCmdChars, maxCmdBytes) => {
    if (cmd.length <= maxCmdChars && Buffer.byteLength(cmd, "utf8") <= maxCmdBytes) {
      return cmd;
    }
    const charCap = Math.max(8, maxCmdChars - 3);
    const byteCap = Math.max(8, maxCmdBytes - 3);
    return `${sliceUtf8Bytes(sliceSafeChars(cmd, charCap), byteCap)}...`;
  };
  const flattenOneLineCmd = (cmd) => cmd.replace(/[\r\n\t]+/g, " ").trim();
  const sanitizeOneLineCmd = (cmd) => flattenOneLineCmd(cmd).replace(/`/g, "'");
  const MAX_CMD_ECHO_CHARS = 276;
  const MAX_CMD_ECHO_BYTES = 276;
  const formatNotRunBlock = (spec, availChars) => {
    const baseHeader = `## [NOT RUN] ${spec.name}`;
    const notRunBudgetTotal = failedCount > 0 ? Math.min(availChars, Math.floor(availChars * 0.35)) : availChars;
    const perNotRunShare = Math.floor(
      notRunBudgetTotal / Math.max(1, notRunCount)
    );
    const cmdRoom = perNotRunShare - baseHeader.length - 3;
    if (cmdRoom < 16) {
      return baseHeader.length <= perNotRunShare || perNotRunShare < 16 ? baseHeader : `${sliceSafeChars(baseHeader, perNotRunShare - 3)}...`;
    }
    const perNotRunCap = Math.min(180, cmdRoom);
    const shortCmd = capCmdDisplay(flattenOneLineCmd(spec.command), perNotRunCap, perNotRunCap);
    return `${baseHeader}
$ ${shortCmd}`;
  };
  const formatCmdHeaderPrefix = (headerLine, cmd, blockCharShare, blockByteShare) => {
    const singleLineCmd = flattenOneLineCmd(cmd);
    const fullPrefix = `${headerLine}
$ ${singleLineCmd}
`;
    const headerLineBytes = Buffer.byteLength(headerLine, "utf8");
    const fullPrefixBytes = Buffer.byteLength(fullPrefix, "utf8");
    const maxPrefixChars = Math.min(
      headerLine.length + 280,
      Math.max(headerLine.length + 24, Math.floor(blockCharShare * 0.35))
    );
    const maxPrefixBytes = Math.min(
      headerLineBytes + 280,
      Math.max(headerLineBytes + 24, Math.floor(blockByteShare * 0.35))
    );
    if (fullPrefix.length <= maxPrefixChars && fullPrefixBytes <= maxPrefixBytes) {
      return fullPrefix;
    }
    const remChars = blockCharShare - headerLine.length - 1;
    const remBytes = blockByteShare - headerLineBytes - 1;
    if (remChars < 48 || remBytes < 48) {
      return `${headerLine}
`;
    }
    const maxCmdChars = Math.max(20, maxPrefixChars - headerLine.length - 4);
    const maxCmdBytes = Math.max(20, maxPrefixBytes - headerLineBytes - 4);
    const displayCmd = capCmdDisplay(singleLineCmd, maxCmdChars, maxCmdBytes);
    return `${headerLine}
$ ${displayCmd}
`;
  };
  const fullModeTip = '\nTip: omit outputMode (defaults to "compact") for pass/fail checks to preserve failure logs.';
  const fullModeTipBytes = Buffer.byteLength(fullModeTip, "utf8");
  const rawTotalOutputBytes = outcomes.reduce(
    (sum, o) => sum + (o.result ? Buffer.byteLength(o.result.stdout, "utf8") + Buffer.byteLength(o.result.stderr, "utf8") : 0),
    0
  );
  const allPassedCleanly = outcomes.length > 0 && outcomes.every(
    (o) => o.passed && !o.skippedByFailFast && !o.cancelledByFailFast
  );
  const fullPreparedEntries = outputMode === "full" ? outcomes.map(({ spec, result, passed, skippedByFailFast, cancelledByFailFast }) => {
    if (skippedByFailFast) {
      const headerLine2 = `- [SKIPPED] ${spec.name}`;
      const safeCmd = capCmdDisplay(sanitizeOneLineCmd(spec.command), 120, 120);
      const rawBody2 = "skipped (failFast)";
      const fullBlock2 = `${headerLine2} (\`${safeCmd}\`): ${rawBody2}`;
      return {
        notRun: false,
        isFailFastStop: true,
        spec,
        headerLine: headerLine2,
        fullPrefix: "",
        rawBody: rawBody2,
        fullBlock: fullBlock2,
        charSize: fullBlock2.length,
        byteSize: Buffer.byteLength(fullBlock2, "utf8")
      };
    }
    if (cancelledByFailFast && result) {
      const headerLine2 = `- [CANCELLED ${result.durationMs}ms] ${spec.name}`;
      const safeCmd = capCmdDisplay(sanitizeOneLineCmd(spec.command), 120, 120);
      const rawBody2 = "cancelled (failFast)";
      const fullBlock2 = `${headerLine2} (\`${safeCmd}\`): ${rawBody2}`;
      return {
        notRun: false,
        isFailFastStop: true,
        spec,
        headerLine: headerLine2,
        fullPrefix: "",
        rawBody: rawBody2,
        fullBlock: fullBlock2,
        charSize: fullBlock2.length,
        byteSize: Buffer.byteLength(fullBlock2, "utf8")
      };
    }
    if (!result) {
      return { notRun: true, spec };
    }
    const badge = result.error ? "ERROR" : result.timedOut ? "TIMEOUT" : passed ? "PASS" : `FAIL (${formatExitFailureLabel(result.exitCode, result.signal)})`;
    const headerLine = `## [${badge}] ${spec.name} (${result.durationMs}ms)`;
    const echoCmd = capCmdDisplay(
      flattenOneLineCmd(spec.command),
      MAX_CMD_ECHO_CHARS,
      MAX_CMD_ECHO_BYTES
    );
    const fullPrefix = `${headerLine}
$ ${echoCmd}
`;
    const combined = [
      normalizeTerminalOutput(result.stdout),
      normalizeTerminalOutput(result.stderr)
    ].filter(Boolean).join("\n");
    const baseBody = result.error ? `spawn error: ${result.error}` : combined || "(no output)";
    const watchHint = result.timedOut ? detectWatchModeHint(spec.command) : null;
    const sqHint = !result.error && !result.timedOut && !passed ? detectWindowsCmdSingleQuoteHint(spec.command, result.exitCode, process.platform, {
      cwd: spec.cwd,
      env: checkEnv
    }) : null;
    const hints = [watchHint, sqHint].filter(Boolean);
    const rawBody = hints.length > 0 ? `${baseBody}
${hints.join("\n")}` : baseBody;
    const fullBlock = `${fullPrefix}${rawBody}`;
    return {
      notRun: false,
      isFailFastStop: false,
      isCollapsedPass: false,
      passed: Boolean(passed),
      spec,
      echoCmd,
      headerLine,
      fullPrefix,
      rawBody,
      fullBlock,
      charSize: fullBlock.length,
      byteSize: Buffer.byteLength(fullBlock, "utf8")
    };
  }) : null;
  const hasPassingOutputInFullMode = outputMode === "full" && fullPreparedEntries !== null && fullPreparedEntries.some(
    (entry, idx) => Boolean(outcomes[idx]?.passed) && !entry.notRun && entry.rawBody !== "(no output)"
  );
  const cleanUsageTip = !allPassedCleanly ? null : outcomes.length === 1 && outputMode === "full" && hasPassingOutputInFullMode ? '\nTip: use run_command for 1 command or stdout probes; omit outputMode ("compact") for pass/fail checks.' : outcomes.length > 1 && outputMode === "full" && hasPassingOutputInFullMode ? '\nTip: omit outputMode (defaults to "compact") for pass/fail checks; reserve "full" for exit-0 warnings.' : outcomes.length === 1 && outputMode !== "full" && rawTotalOutputBytes <= 10240 ? "\nTip: for 1 lightweight command, prefer run_command; reserve run_checks for >=2 commands or >10KB noisy logs." : null;
  const cleanTipBytes = cleanUsageTip ? Buffer.byteLength(cleanUsageTip, "utf8") : 0;
  let compactPassPrepared = null;
  let compactFailPrepared = null;
  if (outputMode !== "full") {
    compactPassPrepared = [];
    compactFailPrepared = [];
    for (let i = 0; i < outcomes.length; i++) {
      const { spec, result, passed, skippedByFailFast, cancelledByFailFast } = outcomes[i];
      if (skippedByFailFast) {
        const compactHeader = `- [SKIPPED] ${spec.name}`;
        const safeCmd = capCmdDisplay(sanitizeOneLineCmd(spec.command), 120, 120);
        const body = "skipped (failFast)";
        compactPassPrepared.push({
          index: i,
          compactHeader,
          body,
          fullBlock: `${compactHeader} (\`${safeCmd}\`): ${body}`,
          truncated: false
        });
        continue;
      }
      if (cancelledByFailFast && result) {
        const compactHeader = `- [CANCELLED ${result.durationMs}ms] ${spec.name}`;
        const safeCmd = capCmdDisplay(sanitizeOneLineCmd(spec.command), 120, 120);
        const body = "cancelled (failFast)";
        compactPassPrepared.push({
          index: i,
          compactHeader,
          body,
          fullBlock: `${compactHeader} (\`${safeCmd}\`): ${body}`,
          truncated: false
        });
        continue;
      }
      if (!result) continue;
      if (passed) {
        const preparedPass = prepareCompactCommandOutput({
          stdout: result.stdout,
          stderr: result.stderr,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          error: result.error
        });
        const meta = renderPreparedCompactCommandOutput(preparedPass, 300);
        const compactHeader = `- [PASS ${result.durationMs}ms] ${spec.name}`;
        const safePassCmd = capCmdDisplay(sanitizeOneLineCmd(spec.command), 120, 120);
        const fullBlock = `${compactHeader} (\`${safePassCmd}\`): ${meta.text}`;
        const signalTag = preparedPass.passSignals && meta.text.endsWith(`[${preparedPass.passSignals}]`) ? `[${preparedPass.passSignals}]` : void 0;
        compactPassPrepared.push({
          index: i,
          compactHeader,
          body: meta.text,
          ...signalTag ? { signalTag } : {},
          fullBlock,
          truncated: meta.truncated
        });
        continue;
      }
      const badge = result.error ? "ERROR" : result.timedOut ? "TIMEOUT" : `FAIL (${formatExitFailureLabel(result.exitCode, result.signal)})`;
      const badgeLine = `## [${badge} ${result.durationMs}ms] ${spec.name}`;
      const echoCmd = capCmdDisplay(
        flattenOneLineCmd(spec.command),
        MAX_CMD_ECHO_CHARS,
        MAX_CMD_ECHO_BYTES
      );
      const header = `${badgeLine}
$ ${echoCmd}
`;
      const rawPrepared = prepareCompactCommandOutput({
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.exitCode,
        signal: result.signal,
        timedOut: result.timedOut,
        error: result.error
      });
      const watchHint = result.timedOut ? detectWatchModeHint(spec.command) : null;
      const sqHint = !result.error && !result.timedOut && !passed ? detectWindowsCmdSingleQuoteHint(spec.command, result.exitCode, process.platform, {
        cwd: spec.cwd,
        env: checkEnv
      }) : null;
      const hints = [watchHint, sqHint].filter(Boolean);
      const prepared = hints.length > 0 ? { ...rawPrepared, bodyText: `${rawPrepared.bodyText}
${hints.join("\n")}` } : rawPrepared;
      const pass1Ceiling = Math.max(maxChars, prepared.bodyText.length + 256);
      const pass1Meta = renderPreparedCompactCommandOutput(prepared, pass1Ceiling);
      compactFailPrepared.push({
        index: i,
        spec,
        echoCmd,
        badgeLine,
        header,
        prepared,
        pass1Body: pass1Meta.text,
        pass1Block: `${header}${pass1Meta.text}`,
        pass1Truncated: pass1Meta.truncated
      });
    }
  }
  const renderOutput = (targetMaxChars, targetMaxBytes) => {
    const bodyBudget = Math.max(0, targetMaxChars - summaryHeader.length - separator.length);
    const bodyByteBudget = Math.max(
      0,
      targetMaxBytes - Buffer.byteLength(summaryHeader, "utf8") - Buffer.byteLength(separator, "utf8")
    );
    const totalSepChars = separator.length * Math.max(0, outcomes.length - 1);
    const totalSepBytes = Buffer.byteLength(separator, "utf8") * Math.max(0, outcomes.length - 1);
    const availChars = Math.max(0, bodyBudget - totalSepChars);
    const availBytes = Math.max(0, bodyByteBudget - totalSepBytes);
    let truncated = false;
    let fullModeTruncated = false;
    let blocks;
    const failRendered = [];
    if (outputMode === "full" && fullPreparedEntries) {
      const initialRawEntries = fullPreparedEntries.map((entry) => {
        if (entry.notRun) {
          const block = formatNotRunBlock(entry.spec, availChars);
          return {
            notRun: true,
            block,
            charSize: block.length,
            byteSize: Buffer.byteLength(block, "utf8")
          };
        }
        return entry;
      });
      const initialRawChars = initialRawEntries.reduce((sum, e) => sum + e.charSize, 0);
      const initialRawBytes = initialRawEntries.reduce((sum, e) => sum + e.byteSize, 0);
      const overflowChars = initialRawChars > availChars;
      const overflowBytes = initialRawBytes > availBytes;
      const needsFailFastCollapse = overflowChars || overflowBytes;
      const failures = initialRawEntries.map(
        (entry) => !entry.notRun && !entry.isFailFastStop && !entry.passed
      );
      const hasFullFailure = failures.some(Boolean);
      const rawEntries = needsFailFastCollapse ? initialRawEntries.map((entry) => {
        if (!entry.notRun && entry.isFailFastStop) {
          const compactLine = `${entry.headerLine}: ${entry.rawBody}`;
          if (compactLine !== entry.fullBlock) {
            truncated = true;
          }
          return {
            ...entry,
            fullBlock: compactLine,
            charSize: compactLine.length,
            byteSize: Buffer.byteLength(compactLine, "utf8")
          };
        }
        if (hasFullFailure && !entry.notRun && !entry.isFailFastStop && entry.passed) {
          const hasOutput = entry.rawBody !== "(no output)";
          const outputBytes = hasOutput ? Buffer.byteLength(entry.rawBody, "utf8") : 0;
          const compactBody = hasOutput ? `passed (${outputBytes} B output collapsed)` : "passed (no output)";
          const compactPass = `${entry.headerLine}: ${compactBody}`;
          const compactPassBytes = Buffer.byteLength(compactPass, "utf8");
          const shrinksChars = compactPass.length < entry.charSize;
          const shrinksBytes = compactPassBytes < entry.byteSize;
          if (shrinksChars || overflowBytes && !overflowChars && shrinksBytes) {
            truncated = true;
            if (hasOutput) {
              fullModeTruncated = true;
            }
            return {
              ...entry,
              isCollapsedPass: true,
              rawBody: compactBody,
              fullBlock: compactPass,
              charSize: compactPass.length,
              byteSize: compactPassBytes
            };
          }
        }
        return entry;
      }) : initialRawEntries;
      const totalRawFullChars = rawEntries.reduce((sum, e) => sum + e.charSize, 0);
      const totalRawFullBytes = rawEntries.reduce((sum, e) => sum + e.byteSize, 0);
      const willTruncateFull = fullModeTruncated || totalRawFullChars > availChars || totalRawFullBytes > availBytes;
      const canReserveFullTip = willTruncateFull && hasPassingOutputInFullMode && bodyBudget >= 400 + fullModeTip.length && bodyByteBudget >= 400 + fullModeTipBytes;
      const reserveTipChars = canReserveFullTip ? fullModeTip.length : 0;
      const reserveTipBytes = canReserveFullTip ? fullModeTipBytes : 0;
      const allocateFullBudget = (sizes, budget) => {
        if (!hasFullFailure || !needsFailFastCollapse) return computeWaterFillBudgets(sizes, budget);
        const demand = sizes.reduce((sum, size, i) => sum + (failures[i] ? size : 0), 0);
        const reserve = Math.min(demand, Math.floor(budget * 0.6));
        const otherCaps = computeWaterFillBudgets(
          sizes.map((size, i) => failures[i] ? 0 : size),
          budget - reserve
        );
        return computeWaterFillBudgets(
          sizes.map((size, i) => failures[i] ? size : otherCaps[i]),
          budget
        );
      };
      const fullCharBudgets = allocateFullBudget(
        rawEntries.map((e) => e.charSize),
        Math.max(0, availChars - reserveTipChars)
      );
      const fullByteBudgets = allocateFullBudget(
        rawEntries.map((e) => e.byteSize),
        Math.max(0, availBytes - reserveTipBytes)
      );
      blocks = rawEntries.map((entry, idx) => {
        const charShare = fullCharBudgets[idx] ?? 0;
        const byteShare = fullByteBudgets[idx] ?? 0;
        const fit = (text2) => sliceUtf8Bytes(sliceSafeChars(text2, charShare), byteShare);
        if (entry.notRun) return hasFullFailure ? fit(entry.block) : entry.block;
        if (entry.charSize <= charShare && entry.byteSize <= byteShare) {
          return entry.fullBlock;
        }
        truncated = true;
        fullModeTruncated = true;
        if (entry.isFailFastStop || entry.isCollapsedPass || hasFullFailure && entry.passed) {
          return fit(entry.headerLine);
        }
        let prefix = formatCmdHeaderPrefix(
          entry.headerLine,
          entry.echoCmd,
          charShare,
          byteShare
        );
        if (failures[idx]) {
          const headerChars = charShare - Math.min(entry.rawBody.length, Math.floor(charShare / 2), 120);
          const headerBytes = byteShare - Math.min(Buffer.byteLength(entry.rawBody), Math.floor(byteShare / 2), 120);
          if (prefix.length > headerChars || Buffer.byteLength(prefix) > headerBytes) {
            prefix = sliceUtf8Bytes(sliceSafeChars(entry.headerLine, headerChars - 1), headerBytes - 1) + "\n";
          }
        }
        const allowedChars = Math.max(0, charShare - prefix.length);
        const allowedBytes = Math.max(
          0,
          byteShare - Buffer.byteLength(prefix, "utf8")
        );
        let body = entry.rawBody;
        if (Buffer.byteLength(body, "utf8") > allowedBytes) {
          body = truncateHeadTailWithByteNotice(body, allowedBytes);
        }
        if (body.length > allowedChars) {
          body = truncateHeadTailWithNotice(body, allowedChars);
        }
        return `${prefix}${body}`;
      });
    } else {
      blocks = new Array(outcomes.length);
      const passEntries = compactPassPrepared ?? [];
      const failEntries = compactFailPrepared ?? [];
      let notRunChars = 0;
      let notRunBytes = 0;
      let passChars = 0;
      let passBytes = 0;
      for (let i = 0; i < outcomes.length; i++) {
        const { spec, result, skippedByFailFast } = outcomes[i];
        if (!result && !skippedByFailFast) {
          const block = formatNotRunBlock(spec, availChars);
          blocks[i] = block;
          notRunChars += block.length;
          notRunBytes += Buffer.byteLength(block, "utf8");
        }
      }
      for (const p of passEntries) {
        if (p.truncated) truncated = true;
        blocks[p.index] = p.fullBlock;
        passChars += p.fullBlock.length;
        passBytes += Buffer.byteLength(p.fullBlock, "utf8");
      }
      const availAfterNotRunChars = Math.max(0, availChars - notRunChars);
      const availAfterNotRunBytes = Math.max(0, availBytes - notRunBytes);
      if (failEntries.length > 0) {
        const rawFailPoolChars = Math.max(0, availAfterNotRunChars - passChars);
        const rawFailPoolBytes = Math.max(0, availAfterNotRunBytes - passBytes);
        if (passEntries.length > 0) {
          const totalFailDemandChars = failEntries.reduce(
            (sum, f) => sum + f.pass1Block.length,
            0
          );
          const totalFailDemandBytes = failEntries.reduce(
            (sum, f) => sum + Buffer.byteLength(f.pass1Block, "utf8"),
            0
          );
          const maxFailCeilingChars = Math.floor(availAfterNotRunChars * 0.85);
          const maxFailCeilingBytes = Math.floor(availAfterNotRunBytes * 0.85);
          const failFloorChars = Math.min(
            maxFailCeilingChars,
            Math.max(
              failEntries.reduce(
                (sum, f) => sum + Math.min(f.header.length, 120) + Math.min(f.pass1Body.length, 160),
                0
              ),
              Math.floor(availAfterNotRunChars * 0.6)
            )
          );
          const failFloorBytes = Math.min(
            maxFailCeilingBytes,
            Math.max(
              failEntries.reduce(
                (sum, f) => sum + Math.min(Buffer.byteLength(f.header, "utf8"), 120) + Math.min(Buffer.byteLength(f.pass1Body, "utf8"), 160),
                0
              ),
              Math.floor(availAfterNotRunBytes * 0.6)
            )
          );
          const desiredFailChars = Math.min(totalFailDemandChars, failFloorChars);
          const desiredFailBytes = Math.min(totalFailDemandBytes, failFloorBytes);
          if (rawFailPoolChars < desiredFailChars || rawFailPoolBytes < desiredFailBytes) {
            const passPoolChars = Math.max(
              0,
              availAfterNotRunChars - Math.max(rawFailPoolChars, desiredFailChars)
            );
            const passPoolBytes = Math.max(
              0,
              availAfterNotRunBytes - Math.max(rawFailPoolBytes, desiredFailBytes)
            );
            const passShrink = shrinkPassBlocks(
              passEntries,
              passPoolChars,
              passPoolBytes,
              blocks
            );
            passChars = passShrink.passChars;
            passBytes = passShrink.passBytes;
            if (passShrink.truncated) truncated = true;
          }
        }
        const failPoolChars = Math.max(0, availAfterNotRunChars - passChars);
        const failPoolBytes = Math.max(0, availAfterNotRunBytes - passBytes);
        const charBlockBudgets = computeWaterFillBudgets(
          failEntries.map((entry) => entry.pass1Block.length),
          failPoolChars
        );
        const byteBlockBudgets = computeWaterFillBudgets(
          failEntries.map((entry) => Buffer.byteLength(entry.pass1Block, "utf8")),
          failPoolBytes
        );
        for (let j = 0; j < failEntries.length; j++) {
          const entry = failEntries[j];
          if (entry.pass1Truncated) truncated = true;
          const blockCharBudget = charBlockBudgets[j] ?? 0;
          const blockByteBudget = byteBlockBudgets[j] ?? 0;
          if (entry.pass1Block.length <= blockCharBudget && Buffer.byteLength(entry.pass1Block, "utf8") <= blockByteBudget) {
            blocks[entry.index] = entry.pass1Block;
            failRendered.push({ entry, body: entry.pass1Body });
            continue;
          }
          const pass1BodyBytes = Buffer.byteLength(entry.pass1Body, "utf8");
          const effectiveHeader = formatCmdHeaderPrefix(
            entry.badgeLine,
            entry.echoCmd,
            blockCharBudget,
            blockByteBudget
          );
          const headerChars = effectiveHeader.length;
          const headerBytes = Buffer.byteLength(effectiveHeader, "utf8");
          const allowedBodyChars = Math.max(0, blockCharBudget - headerChars);
          const allowedBodyBytes = Math.max(0, blockByteBudget - headerBytes);
          if (entry.pass1Body.length <= allowedBodyChars && pass1BodyBytes <= allowedBodyBytes) {
            blocks[entry.index] = `${effectiveHeader}${entry.pass1Body}`;
            failRendered.push({ entry, body: entry.pass1Body });
            continue;
          }
          truncated = true;
          const bytesPerChar = pass1BodyBytes / Math.max(1, entry.pass1Body.length);
          let targetChars = Math.min(
            allowedBodyChars,
            Math.floor(allowedBodyBytes / Math.max(1, bytesPerChar))
          );
          let compactedBody = targetChars > 0 ? renderPreparedCompactCommandOutput(entry.prepared, targetChars).text : "";
          for (let iter = 0; iter < 4 && targetChars > 1; iter++) {
            const curBytes = Buffer.byteLength(compactedBody, "utf8");
            if (curBytes <= allowedBodyBytes) break;
            const basisChars = Math.min(targetChars, compactedBody.length);
            if (basisChars <= 1) {
              targetChars = 1;
              compactedBody = renderPreparedCompactCommandOutput(entry.prepared, 1).text;
              break;
            }
            targetChars = Math.max(
              1,
              Math.min(
                basisChars - 1,
                Math.floor(basisChars * (allowedBodyBytes / curBytes) * 0.98)
              )
            );
            compactedBody = renderPreparedCompactCommandOutput(
              entry.prepared,
              targetChars
            ).text;
          }
          if (Buffer.byteLength(compactedBody, "utf8") > allowedBodyBytes) {
            compactedBody = truncateHeadTailWithByteNotice(
              compactedBody,
              allowedBodyBytes
            );
          }
          if (compactedBody.length > allowedBodyChars) {
            compactedBody = truncateHeadTailWithNotice(
              compactedBody,
              allowedBodyChars
            );
          }
          blocks[entry.index] = `${effectiveHeader}${compactedBody}`;
          failRendered.push({ entry, body: compactedBody });
        }
      } else if (passEntries.length > 0 && (passChars > availAfterNotRunChars || passBytes > availAfterNotRunBytes)) {
        const passShrink = shrinkPassBlocks(
          passEntries,
          availAfterNotRunChars,
          availAfterNotRunBytes,
          blocks
        );
        passChars = passShrink.passChars;
        passBytes = passShrink.passBytes;
        if (passShrink.truncated) truncated = true;
      }
    }
    const appendFullTip = outputMode === "full" && fullModeTruncated && hasPassingOutputInFullMode && bodyBudget >= 400 + fullModeTip.length && bodyByteBudget >= 400 + fullModeTipBytes;
    const nonEmptyBlocks = blocks.filter((b) => b.length > 0);
    const rawJoined = nonEmptyBlocks.join(separator);
    const fittedBlocks = fitSectionsToByteBudget(
      nonEmptyBlocks,
      appendFullTip ? Math.max(0, bodyBudget - fullModeTip.length) : bodyBudget,
      appendFullTip ? Math.max(0, bodyByteBudget - fullModeTipBytes) : bodyByteBudget,
      separator,
      "head-tail"
    );
    if (fittedBlocks !== rawJoined) truncated = true;
    let assembled = `${summaryHeader}${separator}${fittedBlocks}`;
    if (appendFullTip && assembled.length + fullModeTip.length <= targetMaxChars && Buffer.byteLength(assembled, "utf8") + fullModeTipBytes <= targetMaxBytes) {
      assembled = `${assembled}${fullModeTip}`;
    } else if (cleanUsageTip !== null && !truncated && bodyBudget >= 400 + cleanUsageTip.length && bodyByteBudget >= 400 + cleanTipBytes && assembled.length + cleanUsageTip.length <= targetMaxChars && Buffer.byteLength(assembled, "utf8") + cleanTipBytes <= targetMaxBytes) {
      assembled = `${assembled}${cleanUsageTip}`;
    }
    let text = truncateWithNotice(assembled, targetMaxChars);
    if (text !== assembled) truncated = true;
    const byteCapped = truncateWithByteNotice(text, targetMaxBytes);
    if (byteCapped !== text) truncated = true;
    text = byteCapped;
    if (text.length > targetMaxChars) {
      const charClamped = truncateWithNotice(text, targetMaxChars);
      if (charClamped !== text) truncated = true;
      text = charClamped;
    }
    if (Buffer.byteLength(text, "utf8") > targetMaxBytes) {
      const hardByteClamped = sliceUtf8Bytes(text, targetMaxBytes);
      if (hardByteClamped !== text) truncated = true;
      text = hardByteClamped;
    }
    return {
      text,
      truncated,
      bodyBudget,
      bodyByteBudget,
      hydrateState: outputMode !== "full" && failRendered.length > 0 && fittedBlocks === rawJoined && text === assembled ? { blocks, failRendered, targetMaxChars, targetMaxBytes } : null
    };
  };
  const applyErrorHydration = (rendered) => {
    const state = rendered.hydrateState;
    if (!state) return rendered.text;
    let remainingChars = state.targetMaxChars - rendered.text.length;
    let remainingBytes = state.targetMaxBytes - Buffer.byteLength(rendered.text, "utf8");
    if (remainingChars < 140 || remainingBytes < 140) return rendered.text;
    const blocksCopy = [...state.blocks];
    let anyHydrated = false;
    for (let k = 0; k < state.failRendered.length; k++) {
      if (remainingChars < 140 || remainingBytes < 140) break;
      const { entry, body } = state.failRendered[k];
      const remainingFails = state.failRendered.length - k;
      const charCap = remainingFails > 1 ? Math.min(
        remainingChars - 1,
        Math.max(360, Math.floor((remainingChars - 1) / remainingFails))
      ) : remainingChars - 1;
      const byteCap = remainingFails > 1 ? Math.min(
        remainingBytes - 1,
        Math.max(360, Math.floor((remainingBytes - 1) / remainingFails))
      ) : remainingBytes - 1;
      const hydrated = hydrateErrorContext(body, {
        cwd: entry.spec.cwd || baseCwd,
        maxExtraChars: charCap,
        maxExtraBytes: byteCap
      });
      if (!hydrated) continue;
      const addChars = 1 + hydrated.length;
      const addBytes = 1 + Buffer.byteLength(hydrated, "utf8");
      if (addChars <= remainingChars && addBytes <= remainingBytes) {
        blocksCopy[entry.index] = `${blocksCopy[entry.index]}
${hydrated}`;
        remainingChars -= addChars;
        remainingBytes -= addBytes;
        anyHydrated = true;
      }
    }
    if (!anyHydrated) return rendered.text;
    const candidate = `${summaryHeader}${separator}${blocksCopy.filter((b) => b.length > 0).join(separator)}`;
    if (candidate.length <= state.targetMaxChars && Buffer.byteLength(candidate, "utf8") <= state.targetMaxBytes) {
      return candidate;
    }
    return rendered.text;
  };
  const initial = renderOutput(maxChars, maxBytes);
  if (initial.truncated) {
    const spillContent = buildRunChecksSpillContent(summaryHeader, outcomes);
    const reservation = reserveSpill({
      tool: "run_checks",
      rawContent: spillContent,
      totalMaxChars: maxChars,
      totalMaxBytes: maxBytes,
      availableBodyChars: initial.bodyBudget,
      availableBodyBytes: initial.bodyByteBudget
    });
    if (reservation) {
      const footer = reservation.commit();
      if (footer) {
        const reduced = renderOutput(
          maxChars - reservation.footerChars,
          maxBytes - reservation.footerBytes
        );
        const hydratedReduced = applyErrorHydration(reduced);
        const withFooter = `${hydratedReduced}${footer}`;
        if (withFooter.length <= maxChars && Buffer.byteLength(withFooter, "utf8") <= maxBytes) {
          return { text: withFooter, isError: false };
        }
      }
    }
  }
  return { text: applyErrorHydration(initial), isError: false };
}
function buildRunChecksSpillContent(summaryHeader, outcomes) {
  const sections = [summaryHeader];
  for (const { spec, result, passed, skippedByFailFast, cancelledByFailFast } of outcomes) {
    if (skippedByFailFast) {
      sections.push(`- [SKIPPED] ${spec.name} (\`${spec.command}\`): skipped (failFast)`);
      continue;
    }
    if (cancelledByFailFast && result) {
      sections.push(
        `- [CANCELLED ${result.durationMs}ms] ${spec.name} (\`${spec.command}\`): cancelled (failFast)`
      );
      continue;
    }
    if (!result) {
      sections.push(`## [NOT RUN] ${spec.name}
$ ${spec.command}`);
      continue;
    }
    const badge = result.error ? "ERROR" : result.timedOut ? "TIMEOUT" : passed ? "PASS" : `FAIL (${formatExitFailureLabel(result.exitCode, result.signal)})`;
    const headerLine = `## [${badge} ${result.durationMs}ms] ${spec.name}
$ ${spec.command}`;
    if (result.error) {
      sections.push(`${headerLine}
spawn error: ${result.error}`);
      continue;
    }
    const out = normalizeTerminalOutput(result.stdout);
    const err = normalizeTerminalOutput(result.stderr);
    const combined = [out, err].filter(Boolean).join("\n");
    const body = result.timedOut ? combined ? `TIMED OUT
${combined}` : "TIMED OUT (no output)" : combined || "(no output)";
    sections.push(`${headerLine}
${body}`);
  }
  return `${sections.join("\n\n")}
`;
}
function clampInt2(val, min, max, fallback) {
  if (typeof val !== "number" && typeof val !== "string") return fallback;
  if (typeof val === "string" && val.trim() === "") return fallback;
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(num)));
}

// src/cli-runner.ts
var MAX_CLI_STDIN_BYTES = 2 * 1024 * 1024;
var IMPLICIT_STDIN_FIRST_BYTE_TIMEOUT_MS = 500;
var TOOL_ALIASES = {
  search: "batch_search",
  batch_search: "batch_search",
  outline: "quick_outline",
  quick_outline: "quick_outline",
  slice: "read_slices",
  slices: "read_slices",
  read_slices: "read_slices",
  edit: "apply_edits",
  apply_edits: "apply_edits",
  check: "run_checks",
  checks: "run_checks",
  run_checks: "run_checks"
};
var UNKNOWN_COMMAND_HINTS = {
  grep: `Use 'search' instead (e.g. --cli search --regex "<pattern>" --path <dir>).`,
  rg: `Use 'search' instead (e.g. --cli search --regex "<pattern>" --path <dir>).`,
  ripgrep: `Use 'search' instead (e.g. --cli search --regex "<pattern>" --path <dir>).`,
  find: `Use 'search' instead (e.g. --cli search --glob "*.ts" --path <dir>).`
};
function resolveCliToolAlias(name) {
  if (!name) return null;
  return TOOL_ALIASES[name.trim().toLowerCase()] ?? null;
}
function formatCliUsage() {
  return [
    "agy-fast direct CLI mode (for Swarm workers, scripts, and non-MCP environments)",
    "",
    "Usage:",
    "  node <plugin>/dist/mcp-server.mjs --cli <command> [options] [args...]",
    "",
    "Commands (aliases):",
    "  outline | quick_outline <file...> [--skeleton] [--mode outline|skeleton] [--cwd <dir>] [--max-chars <N>]",
    "  slice   | read_slices   <path:start-end | path::sym1,sym2...> [--outline <file>] [--symbol <path::sym>] [--cwd <dir>] (positional path:s-e, not --lineRanges)",
    "  search  | batch_search  [--text <p>] [--regex <p>] [--symbol <id>] [--related <file>] [--glob <p>] [--fuzzy <p>] [--git <cmd>]",
    "                          [--pattern|--query <p>] [--type text|regex|symbol|related|glob|fuzzy|git]",
    "                          [--path|--paths <dir>] [--file-type <t>] [--glob-filter <g>] [--enclosing]",
    "                          [--output-mode content|files_with_matches|count] [--sort-by path|mtime]",
    "                          [--context <0..20>] [--max-results <N>] [-i|--ignore-case] [--multiline]",
    "                          (modifiers before a query scope only to that query; trailing modifiers apply to all; one --path per query scope)",
    "  check   | run_checks    <cmd...> [--compact|--full] [--output-mode compact|full] [--fail-fast] [--concurrency <N>] [--timeout <sec>] (defaults to --compact)",
    "  edit    | apply_edits   [--best-effort] [--dry-run] [--diff] [--verify <cmd>]",
    "                          [--verify-timeout <sec>] [--max-verify-chars <N>]",
    "                          --path <file> --old <target> --new <replacement> [--replace-all] [--start-line <N>] [--end-line <N>]",
    "                          | --from-file <edits.json> | --json '<json>' | --json-b64 <base64> | --stdin",
    "                          (e.g. --cli edit --path src/a.ts --old 'v1' --new 'v2')",
    "",
    "JSON input (works for every command using the exact MCP tool schema):",
    "  --json '<json>'         Pass tool arguments JSON object (or shorthand array) inline",
    "  --json-b64 <base64>     Pass Base64-encoded UTF-8 JSON payload inline (safe for Windows/PowerShell quoting)",
    "  --file|--from-file <p>  Read tool arguments JSON from a UTF-8 file",
    "  --stdin                 Read tool arguments JSON from stdin (or pipe/heredoc with no positional args)",
    "  --cwd <dir>             Override working directory (defaults to shell CWD)",
    "  --max-chars <N>         Override output character cap (hard UTF-8 ceiling <= 8800 bytes)"
  ].join("\n");
}
function parseIntFlag(flag, raw) {
  if (raw === void 0 || !/^-?\d+$/.test(raw.trim())) {
    throw new Error(`Expected integer value after ${flag}`);
  }
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(n)) {
    throw new Error(`Invalid integer value after ${flag}: ${raw}`);
  }
  return n;
}
async function readStdinText(stream, explicitStdin) {
  if (!explicitStdin && stream.isTTY) {
    return "";
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    let firstByteTimer;
    const cleanup = () => {
      if (firstByteTimer !== void 0) {
        clearTimeout(firstByteTimer);
        firstByteTimer = void 0;
      }
      stream.removeListener("data", onData);
      stream.removeListener("end", onEnd);
      stream.removeListener("error", onError);
    };
    const finish = (text) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(text);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (typeof stream.pause === "function") {
        stream.pause();
      }
      const maybeUnref = stream.unref;
      if (typeof maybeUnref === "function") {
        maybeUnref.call(stream);
      }
      reject(err);
    };
    const onData = (chunk) => {
      if (firstByteTimer !== void 0) {
        clearTimeout(firstByteTimer);
        firstByteTimer = void 0;
      }
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.length;
      if (totalBytes > MAX_CLI_STDIN_BYTES) {
        fail(new Error(`stdin payload exceeds ${MAX_CLI_STDIN_BYTES} bytes limit`));
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      finish(Buffer.concat(chunks).toString("utf8"));
    };
    const onError = (err) => {
      fail(err);
    };
    if (!explicitStdin) {
      firstByteTimer = setTimeout(() => {
        if (totalBytes === 0) {
          if (typeof stream.pause === "function") {
            stream.pause();
          }
          const maybeUnref = stream.unref;
          if (typeof maybeUnref === "function") {
            maybeUnref.call(stream);
          }
          finish("");
        }
      }, IMPLICIT_STDIN_FIRST_BYTE_TIMEOUT_MS);
    }
    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onError);
    if (typeof stream.resume === "function") {
      stream.resume();
    }
  });
}
function parseJsonPayload(rawText, tool) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(
      `Invalid JSON input for '${tool}': ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (Array.isArray(parsed)) {
    if (tool === "batch_search") return { queries: parsed };
    if (tool === "apply_edits") return { edits: parsed };
    if (tool === "quick_outline") return { paths: parsed };
    if (tool === "read_slices") {
      if (parsed.every((item) => typeof item === "string")) {
        return { lineRanges: parsed };
      }
      return { slices: parsed };
    }
    if (tool === "run_checks") {
      return {
        commands: parsed.map(
          (item) => typeof item === "string" ? { command: item } : item
        )
      };
    }
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return { ...parsed };
  }
  throw new Error(`JSON input for '${tool}' must be an object (or shorthand array).`);
}
function decodeJsonBase64Payload(raw, tool) {
  const cleaned = raw.replace(/\s+/g, "");
  if (!cleaned) {
    throw new Error("'--json-b64' payload cannot be empty.");
  }
  if (cleaned.length % 4 === 1 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(cleaned) || cleaned.includes("=") && cleaned.length % 4 !== 0) {
    throw new Error("Invalid base64 payload in '--json-b64'.");
  }
  const padCount = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
  const normalized = cleaned.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized.length % 4 === 0 ? normalized : normalized + "=".repeat(4 - normalized.length % 4);
  const expectedDecodedBytes = Math.floor(padded.length * 3 / 4) - padCount;
  if (expectedDecodedBytes > MAX_CLI_STDIN_BYTES) {
    throw new Error(`--json-b64 payload exceeds ${MAX_CLI_STDIN_BYTES} bytes limit`);
  }
  const buf = Buffer.from(padded, "base64");
  if (buf.length > MAX_CLI_STDIN_BYTES) {
    throw new Error(`--json-b64 payload exceeds ${MAX_CLI_STDIN_BYTES} bytes limit`);
  }
  const utf16 = detectUtf16Bom(buf);
  if (utf16) {
    throw new Error(
      `--json-b64 payload is encoded as ${utf16}; encode UTF-8 JSON instead.`
    );
  }
  let decodedText;
  try {
    decodedText = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    throw new Error("Invalid UTF-8 bytes inside '--json-b64' payload.");
  }
  const trimmed = decodedText.replace(/^\uFEFF/, "").trim();
  if (!trimmed) {
    throw new Error("'--json-b64' payload is empty.");
  }
  return parseJsonPayload(trimmed, tool);
}
function applySearchModifiers(q, mods) {
  return {
    ...q,
    ...mods.path !== void 0 && q.path === void 0 ? { path: mods.path } : {},
    ...mods.fileType !== void 0 && q.fileType === void 0 ? { fileType: mods.fileType } : {},
    ...mods.glob !== void 0 && q.glob === void 0 ? { glob: mods.glob } : {},
    ...mods.outputMode !== void 0 && q.outputMode === void 0 ? { outputMode: mods.outputMode } : {},
    ...mods.sortBy !== void 0 && q.sortBy === void 0 ? { sortBy: mods.sortBy } : {},
    ...mods.contextLines !== void 0 && q.contextLines === void 0 ? { contextLines: mods.contextLines } : {},
    ...mods.maxResults !== void 0 && q.maxResults === void 0 ? { maxResults: mods.maxResults } : {},
    ...mods.caseSensitive !== void 0 && q.caseSensitive === void 0 ? { caseSensitive: mods.caseSensitive } : {},
    ...mods.multiline !== void 0 && q.multiline === void 0 ? { multiline: mods.multiline } : {},
    ...mods.enclosing !== void 0 && q.enclosing === void 0 ? { enclosing: mods.enclosing } : {}
  };
}
var SEARCH_QUERY_TYPES = /* @__PURE__ */ new Set([
  "text",
  "regex",
  "glob",
  "fuzzy",
  "git",
  "symbol",
  "related"
]);
var BATCH_SEARCH_VALUE_LONG_FLAGS = /* @__PURE__ */ new Set([
  "--cwd",
  "--max-chars",
  "--json",
  "--json-b64",
  "--file",
  "--from-file",
  "--text",
  "--regex",
  "--symbol",
  "--related",
  "--glob",
  "--fuzzy",
  "--git",
  "--pattern",
  "--query",
  "--type",
  "--path",
  "--paths",
  "--file-type",
  "--glob-filter",
  "--output-mode",
  "--sort-by",
  "--context",
  "--max-results"
]);
var VALUE_LONG_FLAGS = /* @__PURE__ */ new Set([
  ...BATCH_SEARCH_VALUE_LONG_FLAGS,
  "--outline",
  "--mode",
  "--concurrency",
  "--timeout",
  "--verify",
  "--verify-timeout",
  "--max-verify-chars",
  "--old",
  "--new",
  "--start-line",
  "--end-line"
]);
var BATCH_SEARCH_SHORT_FLAGS = /* @__PURE__ */ new Set([
  "-h",
  "-t",
  "-r",
  "-s",
  "-g",
  "-f",
  "-q",
  "-p",
  "-C",
  "-i"
]);
var BATCH_SEARCH_BOOL_LONG_FLAGS = /* @__PURE__ */ new Set([
  "--help",
  "--ignore-case",
  "--multiline",
  "--enclosing",
  "--stdin"
]);
function isKnownBatchSearchFlagToken(token) {
  if (token === "--") return true;
  if (BATCH_SEARCH_SHORT_FLAGS.has(token) || BATCH_SEARCH_BOOL_LONG_FLAGS.has(token)) {
    return true;
  }
  if (BATCH_SEARCH_VALUE_LONG_FLAGS.has(token)) return true;
  if (token.startsWith("--")) {
    const eqIdx = token.indexOf("=");
    if (eqIdx > 2 && BATCH_SEARCH_VALUE_LONG_FLAGS.has(token.slice(0, eqIdx))) {
      return true;
    }
  }
  return false;
}
var MISUSED_FLAG_HINTS = {
  batch_search: {
    "--queries": "Pass queries via --text/--regex/--glob/--fuzzy/--git flags (or --symbol/--related) or UTF-8 JSON (--from-file / --json / --stdin).",
    "--rg": "Use --regex <pattern> (or -r) for regex search, or --text <pattern> for literal search.",
    "-e": "Use --regex <pattern> (or -r) instead.",
    "--regexp": "Use --regex <pattern> (or -r) instead.",
    "-n": "Line numbers are always included in search output; omit -n/--line-number.",
    "--line-number": "Line numbers are always included in search output; omit -n/--line-number.",
    "-l": "Use --output-mode files_with_matches instead.",
    "--files-with-matches": "Use --output-mode files_with_matches instead.",
    "-c": "Use --output-mode count instead.",
    "--count": "Use --output-mode count instead."
  },
  read_slices: {
    "--lineranges": "Pass ranges as positional args instead (e.g. --cli slice src/a.ts:1-60,90-120).",
    "--line-ranges": "Pass ranges as positional args instead (e.g. --cli slice src/a.ts:1-60,90-120).",
    "--slices": "Pass ranges as positional args instead (e.g. --cli slice src/a.ts:1-60,90-120).",
    "--range": "Pass ranges as positional args instead (e.g. --cli slice src/a.ts:1-60,90-120).",
    "--ranges": "Pass ranges as positional args instead (e.g. --cli slice src/a.ts:1-60,90-120).",
    "--outlines": "Use --outline <file> (repeatable) instead of --outlines."
  },
  quick_outline: {
    "--paths": "Pass file paths as positional args instead (e.g. --cli outline src/a.ts src/b.ts).",
    "--path": "Pass file paths as positional args instead (e.g. --cli outline src/a.ts src/b.ts).",
    "-p": "Pass file paths as positional args instead (e.g. --cli outline src/a.ts src/b.ts).",
    "--files": "Pass file paths as positional args instead (e.g. --cli outline src/a.ts src/b.ts)."
  },
  apply_edits: {
    "--edits": "Pass edits via UTF-8 JSON using --from-file <edits.json>, --json '<json>', --json-b64 <base64>, or --stdin (or inline --path <file> --old <target> --new <replacement>).",
    "--hunks": "Pass edits via UTF-8 JSON using --from-file <edits.json>, --json '<json>', --json-b64 <base64>, or --stdin (or inline --path <file> --old <target> --new <replacement>).",
    "--target": "Use --old <target> --new <replacement> after --path <file> (or pass JSON via --from-file / --json / --json-b64 / --stdin).",
    "--replacement": "Use --new <replacement> after --old <target> (or pass JSON via --from-file / --json / --json-b64 / --stdin)."
  },
  run_checks: {
    "--commands": 'Pass commands as positional args instead (e.g. --cli check --compact "cmd1" "cmd2").',
    "--cmd": 'Pass commands as positional args instead (e.g. --cli check --compact "cmd1" "cmd2").',
    "--cmds": 'Pass commands as positional args instead (e.g. --cli check --compact "cmd1" "cmd2").'
  }
};
function getMisusedFlagHint(tool, flag) {
  const eqIdx = flag.startsWith("--") ? flag.indexOf("=") : -1;
  const normalized = (eqIdx > 2 ? flag.slice(0, eqIdx) : flag).toLowerCase();
  const hint = MISUSED_FLAG_HINTS[tool]?.[normalized];
  return hint ? ` ${hint}` : "";
}
var VALID_FLAGS_HINT = {
  batch_search: "--cwd --text -t --regex -r --symbol -s --related --glob -g --fuzzy -f --git --pattern --query -q --type --path --paths -p --file-type --glob-filter --output-mode --sort-by --context -C --max-results -i --ignore-case --multiline --enclosing --max-chars --json --json-b64 --file --from-file --stdin",
  quick_outline: "--cwd --skeleton --mode --max-chars --json --json-b64 --file --from-file --stdin",
  read_slices: "--cwd --outline -o --symbol -s --max-chars --json --json-b64 --file --from-file --stdin",
  apply_edits: "--cwd --path --old --new --replace-all --start-line --end-line --best-effort --dry-run --diff --verify --verify-timeout --max-verify-chars --max-chars --json --json-b64 --file --from-file --stdin",
  run_checks: "--cwd --compact --full --output-mode --fail-fast --concurrency --timeout --max-chars --json --json-b64 --file --from-file --stdin"
};
function parseToolFlags(tool, rawArgs) {
  const opts = {
    showHelp: false,
    explicitStdin: false,
    positionals: [],
    searchQueries: [],
    implicitTypeQueryIndices: /* @__PURE__ */ new Set(),
    trailingSearchMods: {},
    outlineFiles: [],
    symbolSpecs: [],
    inlineEdits: []
  };
  let activeEditPath;
  let activeEditHunks = [];
  let pendingHunk = null;
  const flushPendingHunk = () => {
    if (!pendingHunk) return;
    if (pendingHunk.replacement === void 0) {
      throw new Error("'--old' requires a matching '--new <replacement>'.");
    }
    activeEditHunks.push({
      target: pendingHunk.target,
      replacement: pendingHunk.replacement,
      ...pendingHunk.replaceAll ? { replaceAll: true } : {},
      ...pendingHunk.startLine !== void 0 ? { startLine: pendingHunk.startLine } : {},
      ...pendingHunk.endLine !== void 0 ? { endLine: pendingHunk.endLine } : {}
    });
    pendingHunk = null;
  };
  const flushActiveEditFile = () => {
    flushPendingHunk();
    if (activeEditPath === void 0) return;
    if (activeEditHunks.length === 0) {
      throw new Error(
        `'--path ${activeEditPath}' requires at least one '--old <target> --new <replacement>' hunk.`
      );
    }
    const existing = opts.inlineEdits.find((e) => e.path === activeEditPath);
    if (existing) {
      existing.hunks.push(...activeEditHunks);
    } else {
      opts.inlineEdits.push({ path: activeEditPath, hunks: activeEditHunks });
    }
    activeEditPath = void 0;
    activeEditHunks = [];
  };
  let pendingMods = {};
  let pendingType;
  let pendingPathFlag;
  let dashDashMods = {};
  let dashDashType;
  let dashDashPathFlag;
  let dashDashConsumed = false;
  const pushScopedQuery = (base, explicitType) => {
    const idx = opts.searchQueries.length;
    opts.searchQueries.push(applySearchModifiers(base, pendingMods));
    if (!explicitType) {
      opts.implicitTypeQueryIndices.add(idx);
    }
    pendingMods = {};
    pendingType = void 0;
    pendingPathFlag = void 0;
  };
  let afterDoubleDash = false;
  for (let i = 0; i < rawArgs.length; i++) {
    const rawArg = rawArgs[i];
    if (afterDoubleDash) {
      if (tool === "batch_search") {
        dashDashConsumed = true;
        const explicit = dashDashType !== void 0;
        const idx = opts.searchQueries.length;
        opts.searchQueries.push(
          applySearchModifiers({ type: dashDashType ?? "text", pattern: rawArg }, dashDashMods)
        );
        if (!explicit) {
          opts.implicitTypeQueryIndices.add(idx);
        }
      } else {
        opts.positionals.push(rawArg);
      }
      continue;
    }
    if (rawArg === "--") {
      afterDoubleDash = true;
      dashDashType = pendingType;
      dashDashMods = pendingMods;
      dashDashPathFlag = pendingPathFlag;
      pendingType = void 0;
      pendingMods = {};
      pendingPathFlag = void 0;
      continue;
    }
    let arg = rawArg;
    let inlineValue;
    if (rawArg.startsWith("--")) {
      const eqIdx = rawArg.indexOf("=");
      if (eqIdx > 2) {
        const candidateFlag = rawArg.slice(0, eqIdx);
        if (VALUE_LONG_FLAGS.has(candidateFlag)) {
          arg = candidateFlag;
          inlineValue = rawArg.slice(eqIdx + 1);
        }
      }
    }
    const consumeValue = () => {
      if (inlineValue !== void 0) {
        return inlineValue;
      }
      const next = rawArgs[i + 1];
      if (next === void 0) {
        throw new Error(`Missing value after ${arg}`);
      }
      i += 1;
      return next;
    };
    if (arg === "--help" || arg === "-h") {
      opts.showHelp = true;
      continue;
    }
    if (arg === "--cwd") {
      opts.cwd = consumeValue();
      continue;
    }
    if (arg === "--max-chars") {
      opts.maxChars = parseIntFlag(arg, consumeValue());
      continue;
    }
    if (arg === "--json") {
      if (opts.jsonRaw !== void 0) {
        throw new Error("Cannot pass '--json' more than once.");
      }
      opts.jsonRaw = consumeValue();
      continue;
    }
    if (arg === "--json-b64") {
      if (opts.jsonB64Raw !== void 0) {
        throw new Error("Cannot pass '--json-b64' more than once.");
      }
      opts.jsonB64Raw = consumeValue();
      continue;
    }
    if (arg === "--file" || arg === "--from-file") {
      if (opts.inputFile !== void 0) {
        throw new Error("Cannot pass '--file'/'--from-file' more than once.");
      }
      const val = consumeValue();
      if (!val.trim()) {
        throw new Error(`Missing file path after ${arg}`);
      }
      opts.inputFile = val;
      continue;
    }
    if (arg === "--stdin") {
      opts.explicitStdin = true;
      continue;
    }
    if (tool === "batch_search") {
      const consumeSearchPattern = (queryType) => {
        if (inlineValue === void 0) {
          const next = rawArgs[i + 1];
          const afterNext = rawArgs[i + 2];
          const isExplicitPatternFlag = next === "--pattern" || next === "--query" || next === "-q";
          const isInlinePatternFlag = next !== void 0 && (next.startsWith("--pattern=") || next.startsWith("--query="));
          if (isInlinePatternFlag || isExplicitPatternFlag && afterNext !== void 0 && !isKnownBatchSearchFlagToken(afterNext)) {
            const dashDashEscape = queryType === "text" ? `-- ${next}` : `--type ${queryType} -- ${next}`;
            throw new Error(
              `'${arg}' already takes the pattern directly (e.g. ${arg} "<pattern>"); do not combine it with '${next}'. Use '${arg} "<pattern>"' or '--type ${queryType} --pattern "<pattern>"'. (To search literally for '${next}', pass '--${queryType}=${next}' or '${dashDashEscape}'.)`
            );
          }
        }
        return consumeValue();
      };
      if (arg === "--text" || arg === "-t") {
        pushScopedQuery({ type: "text", pattern: consumeSearchPattern("text") }, true);
        continue;
      }
      if (arg === "--regex" || arg === "-r") {
        pushScopedQuery({ type: "regex", pattern: consumeSearchPattern("regex") }, true);
        continue;
      }
      if (arg === "--symbol" || arg === "-s") {
        pushScopedQuery({ type: "symbol", pattern: consumeSearchPattern("symbol") }, true);
        continue;
      }
      if (arg === "--related") {
        pushScopedQuery({ type: "related", pattern: consumeSearchPattern("related") }, true);
        continue;
      }
      if (arg === "--glob" || arg === "-g") {
        pushScopedQuery({ type: "glob", pattern: consumeSearchPattern("glob") }, true);
        continue;
      }
      if (arg === "--fuzzy" || arg === "-f") {
        pushScopedQuery({ type: "fuzzy", pattern: consumeSearchPattern("fuzzy") }, true);
        continue;
      }
      if (arg === "--git") {
        pushScopedQuery({ type: "git", pattern: consumeSearchPattern("git") }, true);
        continue;
      }
      if (arg === "--type") {
        const rawType = consumeValue().trim().toLowerCase();
        if (!SEARCH_QUERY_TYPES.has(rawType)) {
          throw new Error(
            `Invalid --type: ${rawType} (expected text, regex, symbol, related, glob, fuzzy, or git)`
          );
        }
        pendingType = rawType;
        continue;
      }
      if (arg === "--pattern" || arg === "--query" || arg === "-q") {
        const explicit = pendingType !== void 0;
        pushScopedQuery({ type: pendingType ?? "text", pattern: consumeValue() }, explicit);
        continue;
      }
      if (arg === "--path" || arg === "--paths" || arg === "-p") {
        const val = consumeValue();
        if (pendingMods.path !== void 0) {
          throw new Error(
            `Cannot pass '${arg}' more than once in the same query scope (already set to '${pendingMods.path}', got '${val}'). Each query accepts a single path \u2014 either repeat the query with its own --path (e.g. --path src --text foo --path data --text foo) or omit --path to search the whole --cwd.`
          );
        }
        pendingMods.path = val;
        pendingPathFlag = arg;
        continue;
      }
      if (arg === "--file-type") {
        pendingMods.fileType = consumeValue();
        continue;
      }
      if (arg === "--glob-filter") {
        pendingMods.glob = consumeValue();
        continue;
      }
      if (arg === "--output-mode") {
        const mode = consumeValue().trim().toLowerCase();
        if (mode !== "content" && mode !== "files_with_matches" && mode !== "count") {
          throw new Error(`Invalid --output-mode: ${mode}`);
        }
        pendingMods.outputMode = mode;
        continue;
      }
      if (arg === "--sort-by") {
        const sortBy = consumeValue().trim().toLowerCase();
        if (sortBy !== "path" && sortBy !== "mtime") {
          throw new Error(`Invalid --sort-by: ${sortBy}`);
        }
        pendingMods.sortBy = sortBy;
        continue;
      }
      if (arg === "--context" || arg === "-C") {
        pendingMods.contextLines = parseIntFlag(arg, consumeValue());
        continue;
      }
      if (arg === "--max-results") {
        pendingMods.maxResults = parseIntFlag(arg, consumeValue());
        continue;
      }
      if (arg === "--ignore-case" || arg === "-i") {
        pendingMods.caseSensitive = false;
        continue;
      }
      if (arg === "--multiline") {
        pendingMods.multiline = true;
        continue;
      }
      if (arg === "--enclosing") {
        pendingMods.enclosing = true;
        continue;
      }
    } else if (tool === "quick_outline") {
      if (arg === "--skeleton") {
        opts.outlineMode = "skeleton";
        continue;
      }
      if (arg === "--mode") {
        const rawMode = consumeValue().trim().toLowerCase();
        if (rawMode !== "outline" && rawMode !== "skeleton") {
          throw new Error(`Invalid --mode: ${rawMode} (expected outline or skeleton)`);
        }
        opts.outlineMode = rawMode;
        continue;
      }
    } else if (tool === "read_slices") {
      if (arg === "--outline" || arg === "-o") {
        opts.outlineFiles.push(consumeValue());
        continue;
      }
      if (arg === "--symbol" || arg === "-s") {
        opts.symbolSpecs.push(consumeValue());
        continue;
      }
    } else if (tool === "run_checks") {
      if (arg === "--compact") {
        opts.outputMode = "compact";
        continue;
      }
      if (arg === "--full") {
        opts.outputMode = "full";
        continue;
      }
      if (arg === "--output-mode") {
        const mode = consumeValue().trim().toLowerCase();
        if (mode !== "compact" && mode !== "full") {
          throw new Error(`Invalid --output-mode for check: ${mode}`);
        }
        opts.outputMode = mode;
        continue;
      }
      if (arg === "--concurrency") {
        opts.concurrency = parseIntFlag(arg, consumeValue());
        continue;
      }
      if (arg === "--timeout") {
        opts.timeoutSec = parseIntFlag(arg, consumeValue());
        continue;
      }
      if (arg === "--fail-fast" || arg === "--fail-fast=true") {
        opts.failFast = true;
        continue;
      }
      if (arg === "--fail-fast=false") {
        opts.failFast = false;
        continue;
      }
    } else if (tool === "apply_edits") {
      if (arg === "--path") {
        flushActiveEditFile();
        const filePath = consumeValue();
        if (!filePath.trim()) {
          throw new Error("Missing file path after --path");
        }
        activeEditPath = filePath;
        continue;
      }
      if (arg === "--old") {
        if (activeEditPath === void 0) {
          throw new Error("'--old' requires a preceding '--path <file>'.");
        }
        flushPendingHunk();
        pendingHunk = { target: consumeValue() };
        continue;
      }
      if (arg === "--new") {
        if (!pendingHunk || pendingHunk.replacement !== void 0) {
          throw new Error("'--new' must follow '--old <target>'.");
        }
        pendingHunk.replacement = consumeValue();
        continue;
      }
      if (arg === "--replace-all") {
        if (!pendingHunk) {
          throw new Error("'--replace-all' requires an active '--old <target>' hunk.");
        }
        pendingHunk.replaceAll = true;
        continue;
      }
      if (arg === "--start-line") {
        if (!pendingHunk) {
          throw new Error("'--start-line' requires an active '--old <target>' hunk.");
        }
        pendingHunk.startLine = parseIntFlag(arg, consumeValue());
        continue;
      }
      if (arg === "--end-line") {
        if (!pendingHunk) {
          throw new Error("'--end-line' requires an active '--old <target>' hunk.");
        }
        pendingHunk.endLine = parseIntFlag(arg, consumeValue());
        continue;
      }
      if (arg === "--best-effort") {
        opts.bestEffort = true;
        continue;
      }
      if (arg === "--dry-run") {
        opts.dryRun = true;
        continue;
      }
      if (arg === "--diff") {
        opts.diff = true;
        continue;
      }
      if (arg === "--verify") {
        opts.verify = consumeValue();
        continue;
      }
      if (arg === "--verify-timeout") {
        opts.verifyTimeoutSec = parseIntFlag(arg, consumeValue());
        continue;
      }
      if (arg === "--max-verify-chars") {
        opts.maxVerifyChars = parseIntFlag(arg, consumeValue());
        continue;
      }
    }
    if (arg.startsWith("-")) {
      throw new Error(
        `Unknown option '${rawArg}' for '${tool}'.${getMisusedFlagHint(tool, arg)} Valid flags: ${VALID_FLAGS_HINT[tool]}. Run with '--cli --help' for usage.`
      );
    }
    if (tool === "batch_search") {
      const explicit = pendingType !== void 0;
      pushScopedQuery({ type: pendingType ?? "text", pattern: rawArg }, explicit);
    } else {
      opts.positionals.push(rawArg);
    }
  }
  if (tool === "apply_edits" && !opts.showHelp) {
    flushActiveEditFile();
  }
  opts.trailingSearchType = afterDoubleDash && !dashDashConsumed ? dashDashType : pendingType;
  opts.trailingSearchMods = afterDoubleDash && !dashDashConsumed ? dashDashMods : pendingMods;
  if (tool === "batch_search" && opts.trailingSearchMods.path !== void 0 && opts.searchQueries.length > 0 && opts.searchQueries.every((q) => q.path !== void 0)) {
    const trailingPathFlag = (afterDoubleDash && !dashDashConsumed ? dashDashPathFlag : pendingPathFlag) ?? "--path";
    const existingPaths = [...new Set(opts.searchQueries.map((q) => q.path))];
    const existingDesc = existingPaths.map((p) => `'${p}'`).join(", ");
    throw new Error(
      `Cannot pass '${trailingPathFlag}' more than once in the same query scope (already set to ${existingDesc}, got '${opts.trailingSearchMods.path}'). Each query accepts a single path \u2014 either repeat the query with its own --path (e.g. --path src --text foo --path data --text foo) or omit --path to search the whole --cwd.`
    );
  }
  return opts;
}
async function runAgyFastCli(argv, io = {}) {
  const stdin = io.stdin ?? process.stdin;
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const defaultCwd = io.cwd ?? process.cwd();
  const cmdArg = argv[0];
  if (!cmdArg || cmdArg === "--help" || cmdArg === "-h" || cmdArg === "help") {
    stdout.write(`${formatCliUsage()}
`);
    return 0;
  }
  const rest = argv.slice(1);
  const tool = resolveCliToolAlias(cmdArg);
  if (!tool) {
    const cmdHint = UNKNOWN_COMMAND_HINTS[cmdArg.trim().toLowerCase()];
    stderr.write(
      `Error: unknown --cli command '${cmdArg}'.${cmdHint ? ` ${cmdHint}` : ""} Expected one of: search, outline, slice, edit, check (or --help).
`
    );
    return 1;
  }
  let opts;
  try {
    opts = parseToolFlags(tool, rest);
  } catch (err) {
    stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}
`);
    return 1;
  }
  if (opts.showHelp) {
    stdout.write(`${formatCliUsage()}
`);
    return 0;
  }
  if (opts.cwd !== void 0 && !opts.cwd.trim()) {
    stderr.write("Error: '--cwd' must be a non-empty directory path.\n");
    return 1;
  }
  const hasShorthandArgs = opts.positionals.length > 0 || opts.searchQueries.length > 0 || opts.outlineFiles.length > 0 || opts.trailingSearchType !== void 0 || Object.keys(opts.trailingSearchMods).length > 0 || opts.symbolSpecs.length > 0 || opts.inlineEdits.length > 0;
  let jsonInput = null;
  try {
    const explicitJsonSources = [
      opts.jsonRaw !== void 0,
      opts.jsonB64Raw !== void 0,
      opts.inputFile !== void 0,
      opts.explicitStdin
    ].filter(Boolean).length;
    if (explicitJsonSources > 1) {
      throw new Error(
        "Cannot combine '--json', '--file'/'--from-file', and '--stdin' (or '--json-b64')."
      );
    }
    if (explicitJsonSources > 0 && hasShorthandArgs) {
      throw new Error(
        "Cannot combine JSON input ('--json'/'--json-b64'/'--file'/'--from-file'/'--stdin') with positional arguments or shorthand query/outline/edit flags."
      );
    }
    if (opts.jsonRaw !== void 0) {
      jsonInput = parseJsonPayload(opts.jsonRaw.replace(/^\uFEFF/, ""), tool);
    } else if (opts.jsonB64Raw !== void 0) {
      jsonInput = decodeJsonBase64Payload(opts.jsonB64Raw, tool);
    } else if (opts.inputFile !== void 0) {
      const trimmedInputFile = opts.inputFile.trim();
      const fileBaseDir = opts.cwd?.trim() ? resolvePath(opts.cwd.trim(), defaultCwd) : defaultCwd;
      let resolvedFile = resolvePath(trimmedInputFile, fileBaseDir);
      const fallbackFile = resolvePath(trimmedInputFile, defaultCwd);
      if (fallbackFile !== resolvedFile) {
        try {
          await fs13.access(resolvedFile);
        } catch (err) {
          const code = err?.code;
          if (code === "ENOENT") {
            try {
              await fs13.access(fallbackFile);
              resolvedFile = fallbackFile;
            } catch {
            }
          }
        }
      }
      const preStat = await fs13.stat(resolvedFile);
      if (!preStat.isFile()) {
        throw new Error(`--file path is not a regular file: ${opts.inputFile}`);
      }
      if (preStat.size > MAX_CLI_STDIN_BYTES) {
        throw new Error(`--file payload exceeds ${MAX_CLI_STDIN_BYTES} bytes limit`);
      }
      let fh;
      try {
        fh = await fs13.open(resolvedFile, "r");
      } catch (err) {
        if (err?.code === "EISDIR") {
          throw new Error(`--file path is not a regular file: ${opts.inputFile}`);
        }
        throw err;
      }
      let rawBuf;
      try {
        const st = await fh.stat();
        if (!st.isFile()) {
          throw new Error(`--file path is not a regular file: ${opts.inputFile}`);
        }
        if (st.size > MAX_CLI_STDIN_BYTES) {
          throw new Error(`--file payload exceeds ${MAX_CLI_STDIN_BYTES} bytes limit`);
        }
        const chunks = [];
        let total = 0;
        const chunkBuf = Buffer.allocUnsafe(65536);
        while (true) {
          const { bytesRead } = await fh.read(chunkBuf, 0, chunkBuf.length, null);
          if (bytesRead === 0) break;
          total += bytesRead;
          if (total > MAX_CLI_STDIN_BYTES) {
            throw new Error(`--file payload exceeds ${MAX_CLI_STDIN_BYTES} bytes limit`);
          }
          chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
        }
        rawBuf = Buffer.concat(chunks, total);
      } finally {
        await fh.close();
      }
      const utf16 = detectUtf16Bom(rawBuf);
      if (utf16) {
        throw new Error(
          `--file payload is encoded as ${utf16}; save as UTF-8 (e.g. Set-Content -Encoding utf8 in PowerShell): ${opts.inputFile}`
        );
      }
      const fileText = rawBuf.toString("utf8").replace(/^\uFEFF/, "").trim();
      if (!fileText) {
        throw new Error(`--file payload is empty: ${opts.inputFile}`);
      }
      jsonInput = parseJsonPayload(fileText, tool);
    } else if (opts.explicitStdin || !hasShorthandArgs) {
      const stdinText = (await readStdinText(stdin, opts.explicitStdin)).replace(/^\uFEFF/, "").trim();
      if (stdinText) {
        jsonInput = parseJsonPayload(stdinText, tool);
      } else if (opts.explicitStdin) {
        throw new Error("'--stdin' was specified but stdin is empty.");
      }
    }
  } catch (err) {
    stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}
`);
    return 1;
  }
  if (jsonInput && Object.prototype.hasOwnProperty.call(jsonInput, "cwd") && jsonInput.cwd !== void 0 && typeof jsonInput.cwd !== "string") {
    stderr.write("Error: 'cwd' in JSON input must be a string.\n");
    return 1;
  }
  let result;
  const jsonCwd = typeof jsonInput?.cwd === "string" && jsonInput.cwd.trim().length > 0 ? jsonInput.cwd.trim() : void 0;
  const rawCwd = opts.cwd?.trim() || jsonCwd;
  const effectiveCwd = rawCwd ? resolvePath(rawCwd, defaultCwd) : defaultCwd;
  if (tool === "batch_search") {
    let payload;
    if (jsonInput) {
      payload = {
        ...jsonInput,
        cwd: effectiveCwd,
        ...opts.maxChars !== void 0 ? { maxChars: opts.maxChars } : {}
      };
    } else {
      const queries = [
        ...opts.searchQueries.map(
          (q, idx) => opts.trailingSearchType !== void 0 && opts.implicitTypeQueryIndices.has(idx) ? { ...q, type: opts.trailingSearchType } : q
        ),
        ...opts.positionals.map(
          (pattern) => ({ type: opts.trailingSearchType ?? "text", pattern })
        )
      ].map((q) => applySearchModifiers(q, opts.trailingSearchMods));
      if (queries.length === 0) {
        stderr.write(
          "Error: 'search' requires at least one query (--text/--regex/--symbol/--related/--glob/--fuzzy/--git/--pattern, --json, --file, or JSON on stdin).\n"
        );
        return 1;
      }
      payload = {
        cwd: effectiveCwd,
        queries,
        ...opts.maxChars !== void 0 ? { maxChars: opts.maxChars } : {}
      };
    }
    result = await runBatchSearch(payload);
  } else if (tool === "quick_outline") {
    let payload;
    if (jsonInput) {
      payload = {
        ...jsonInput,
        cwd: effectiveCwd,
        ...opts.outlineMode !== void 0 ? { mode: opts.outlineMode } : {},
        ...opts.maxChars !== void 0 ? { maxChars: opts.maxChars } : {}
      };
    } else {
      if (opts.positionals.length === 0) {
        stderr.write(
          "Error: 'outline' requires one or more file paths (e.g. --cli outline src/a.ts src/b.ts) or JSON input.\n"
        );
        return 1;
      }
      payload = {
        cwd: effectiveCwd,
        paths: opts.positionals,
        ...opts.outlineMode !== void 0 ? { mode: opts.outlineMode } : {},
        ...opts.maxChars !== void 0 ? { maxChars: opts.maxChars } : {}
      };
    }
    result = await runQuickOutline(payload);
  } else if (tool === "read_slices") {
    let payload;
    if (jsonInput) {
      payload = {
        ...jsonInput,
        cwd: effectiveCwd,
        ...opts.maxChars !== void 0 ? { maxChars: opts.maxChars } : {}
      };
    } else {
      const autoSymbols = [...opts.symbolSpecs];
      const lineRanges = [];
      for (const pos of opts.positionals) {
        const trimmedPos = pos.trim();
        if (trimmedPos.includes("::") || trimmedPos.includes("#") && !/:\d+(?:-\d+)?(?:\s*,\s*\d+(?:-\d+)?)*$/.test(trimmedPos)) {
          autoSymbols.push(pos);
        } else {
          lineRanges.push(pos);
        }
      }
      if (lineRanges.length === 0 && opts.outlineFiles.length === 0 && autoSymbols.length === 0) {
        stderr.write(
          "Error: 'slice' requires lineRanges specs (e.g. src/a.ts:1-60), symbol specs (e.g. src/a.ts::fn), --outline <file>, --symbol <path::sym>, or JSON input.\n"
        );
        return 1;
      }
      payload = {
        cwd: effectiveCwd,
        ...opts.outlineFiles.length > 0 ? { outlines: opts.outlineFiles } : {},
        ...autoSymbols.length > 0 ? { symbols: autoSymbols } : {},
        ...lineRanges.length > 0 ? { lineRanges } : {},
        ...opts.maxChars !== void 0 ? { maxChars: opts.maxChars } : {}
      };
    }
    result = await runReadSlices(payload);
  } else if (tool === "apply_edits") {
    if (opts.inlineEdits.length > 0 && opts.positionals.length > 0) {
      stderr.write(
        `Error: Unexpected positional argument '${opts.positionals[0]}' for 'edit'. Pass target file via '--path <file>'.
`
      );
      return 1;
    }
    if (!jsonInput && opts.inlineEdits.length === 0) {
      stderr.write(
        `Error: 'edit' requires inline flags (--path <file> --old <target> --new <replacement>) or JSON input via --from-file <edits.json>, --json '<json>', --json-b64 <base64>, or --stdin (e.g. {"edits":[...],"bestEffort":true}).
`
      );
      return 1;
    }
    const effectiveMaxVerifyChars = opts.maxVerifyChars ?? (opts.maxChars !== void 0 ? Math.max(300, Math.min(7500, opts.maxChars)) : void 0);
    const payload = {
      ...jsonInput ? jsonInput : { edits: opts.inlineEdits },
      cwd: effectiveCwd,
      ...opts.bestEffort !== void 0 ? { bestEffort: opts.bestEffort } : {},
      ...opts.dryRun !== void 0 ? { dryRun: opts.dryRun } : {},
      ...opts.diff !== void 0 ? { diff: opts.diff } : {},
      ...opts.verify !== void 0 ? { verify: opts.verify } : {},
      ...opts.verifyTimeoutSec !== void 0 ? { verifyTimeoutSec: opts.verifyTimeoutSec } : {},
      ...effectiveMaxVerifyChars !== void 0 ? { maxVerifyChars: effectiveMaxVerifyChars } : {}
    };
    result = await runApplyEdits(payload);
  } else {
    let payload;
    if (jsonInput) {
      payload = {
        ...jsonInput,
        cwd: effectiveCwd,
        ...opts.outputMode !== void 0 ? { outputMode: opts.outputMode } : {},
        ...opts.concurrency !== void 0 ? { concurrency: opts.concurrency } : {},
        ...opts.timeoutSec !== void 0 ? { timeoutSec: opts.timeoutSec } : {},
        ...opts.failFast !== void 0 ? { failFast: opts.failFast } : {},
        ...opts.maxChars !== void 0 ? { maxChars: opts.maxChars } : {}
      };
    } else {
      if (opts.positionals.length === 0) {
        stderr.write(
          `Error: 'check' requires one or more shell command strings (e.g. --cli check "npm run typecheck" "npm test") or JSON input.
`
        );
        return 1;
      }
      payload = {
        cwd: effectiveCwd,
        commands: opts.positionals.map((command) => ({ command })),
        ...opts.outputMode !== void 0 ? { outputMode: opts.outputMode } : {},
        ...opts.concurrency !== void 0 ? { concurrency: opts.concurrency } : {},
        ...opts.timeoutSec !== void 0 ? { timeoutSec: opts.timeoutSec } : {},
        ...opts.failFast !== void 0 ? { failFast: opts.failFast } : {},
        ...opts.maxChars !== void 0 ? { maxChars: opts.maxChars } : {}
      };
    }
    result = await runChecks(payload);
  }
  stdout.write(result.text.endsWith("\n") ? result.text : `${result.text}
`);
  return shouldCliExitNonZero(tool, result) ? 1 : 0;
}
var GIT_QUERY_ERROR_LINE_RE = /^## Query \d+ \[git\] [^\n]*\nERROR: (?:Path does not exist:|Query 'pattern' must be |multiline must be |enclosing must be |Invalid |Unsupported |Unterminated quote in git query|Empty git query\.|Git (?:query must start with |subcommand ')|Shell operator '|Flag '|Expected commit ref |Positional (?:branch|tag) argument|Mutating |Remote target '|git (?:query timed out|execution error:|exited with code )|fatal:|error:|usage: git |致命错误：|错误：|用法：git )/;
var SLICE_VALID_BLOCK_RE = /\n--- L\d+-L\d+ \((?:of \d+|out of bounds; file has \d+ lines)\) ---/;
var SYMBOLS_VALID_BLOCK_RE = /\n--- \[[^\]]+\] [^\n]+ L\d+-L\d+ \(of \d+\) ---/;
function isOutlineOrSliceErrorSection(sec) {
  if (/^## (?:Outline|Skeleton|Symbols): [^\n]*\nERROR: /.test(sec)) {
    return true;
  }
  if (/^## Symbols: [^\n]*\n--- Symbol '[^\n]+' NOT FOUND ---/.test(sec) && !SYMBOLS_VALID_BLOCK_RE.test(sec)) {
    return true;
  }
  return /^## Slice: [^\n]*\nERROR: /.test(sec) && !SLICE_VALID_BLOCK_RE.test(sec);
}
function isBatchSearchErrorSection(sec) {
  if (/^## Query \d+ \[git\] /.test(sec)) {
    return GIT_QUERY_ERROR_LINE_RE.test(sec);
  }
  return /^## Query \d+ \[[^\n]*\nERROR: /.test(sec);
}
function shouldCliExitNonZero(tool, result) {
  if (result.isError) return true;
  if (tool === "run_checks") {
    return /^Checks:\s+\d+\/\d+\s+passed,\s+(?:[1-9]\d*\s+(?:failed|not run|cancelled|skipped))\b/.test(
      result.text
    );
  }
  if (tool === "apply_edits") {
    return /(?:^|\n)Verify \[(?:FAIL|TIMEOUT|ERROR)\b/.test(result.text);
  }
  if (tool === "quick_outline" || tool === "read_slices") {
    if (result.allSectionsFailed !== void 0) return result.allSectionsFailed;
    const sections = result.text.split(/(?=(?:^|\n)## (?:Outline|Skeleton|Slice|Symbols): )/).map((s) => s.replace(/^\n+/, "")).filter((s) => /^## (?:Outline|Skeleton|Slice|Symbols): /.test(s));
    if (sections.length === 0) return false;
    return sections.every(isOutlineOrSliceErrorSection);
  }
  if (tool === "batch_search") {
    const sections = result.text.split(/(?=(?:^|\n)## Query \d+ \[)/).map((s) => s.replace(/^\n+/, "")).filter((s) => /^## Query \d+ \[/.test(s));
    if (sections.length === 0) return false;
    return sections.every(isBatchSearchErrorSection);
  }
  return false;
}

// src/mcp-server-core.ts
import fs17 from "node:fs";
import path17 from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";

// src/protocol/mcp.ts
import { fileURLToPath } from "node:url";
var SUPPORTED_PROTOCOL_VERSIONS = /* @__PURE__ */ new Set([
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05"
]);
var DEFAULT_PROTOCOL_VERSION = "2025-03-26";
var ROOTS_REQUEST_TIMEOUT_MS = 1e3;
var MAX_KNOWN_ROOTS_IDS = 64;
var MAX_FRAME_BYTES = 64 * 1024 * 1024;
var McpStdioServer = class {
  tools = /* @__PURE__ */ new Map();
  serverName;
  serverVersion;
  inFlight = 0;
  stdinEnded = false;
  onDrainExit;
  onWorkspaceRoots;
  shouldRequestRoots;
  toolDefinitionMeta;
  onInitialize;
  sendToClient;
  clientSupportsRoots = false;
  rootsDirty = false;
  rootsRequestCount = 0;
  lastAppliedRootsSeq = 0;
  pendingRoots = /* @__PURE__ */ new Map();
  knownRootsIds = /* @__PURE__ */ new Map();
  rootsWaiters = /* @__PURE__ */ new Set();
  activeOutgoingQueue = null;
  initWriteInFlight = 0;
  postInitOutgoingQueue = [];
  rootsTimeoutMs;
  maxFrameBytes;
  constructor(options) {
    this.serverName = options.name;
    this.serverVersion = options.version;
    this.onWorkspaceRoots = options.onWorkspaceRoots;
    this.shouldRequestRoots = options.shouldRequestRoots;
    this.onInitialize = options.onInitialize;
    this.toolDefinitionMeta = options.toolDefinitionMeta;
    this.rootsTimeoutMs = typeof options.rootsTimeoutMs === "number" && Number.isFinite(options.rootsTimeoutMs) && options.rootsTimeoutMs > 0 ? Math.trunc(options.rootsTimeoutMs) : ROOTS_REQUEST_TIMEOUT_MS;
    this.maxFrameBytes = typeof options.maxFrameBytes === "number" && Number.isFinite(options.maxFrameBytes) && options.maxFrameBytes > 0 ? Math.trunc(options.maxFrameBytes) : MAX_FRAME_BYTES;
  }
  flushRootsWaiters() {
    for (const waiter of this.rootsWaiters) {
      let stillWaiting = false;
      for (const pending of this.pendingRoots.values()) {
        if (pending.seq <= waiter.minSeq) {
          stillWaiting = true;
          break;
        }
      }
      if (!stillWaiting) {
        this.rootsWaiters.delete(waiter);
        waiter.resolve();
      }
    }
  }
  settleAllPendingRoots() {
    for (const pending of this.pendingRoots.values()) {
      clearTimeout(pending.timer);
    }
    this.pendingRoots.clear();
    for (const waiter of this.rootsWaiters) {
      waiter.resolve();
    }
    this.rootsWaiters.clear();
  }
  waitForRoots() {
    if (this.pendingRoots.size === 0 || this.stdinEnded) {
      return Promise.resolve();
    }
    if (this.activeOutgoingQueue && this.activeOutgoingQueue.length > 0) {
      const tasks = this.activeOutgoingQueue.splice(0, this.activeOutgoingQueue.length);
      if (this.initWriteInFlight > 0) {
        this.postInitOutgoingQueue.push(...tasks);
      } else {
        for (const task of tasks) {
          try {
            task();
          } catch {
          }
        }
      }
    }
    const minSeq = this.rootsRequestCount;
    return new Promise((resolve) => {
      this.rootsWaiters.add({ minSeq, resolve });
    });
  }
  pruneKnownRootsIds() {
    if (this.knownRootsIds.size <= MAX_KNOWN_ROOTS_IDS) return;
    for (const key of this.knownRootsIds.keys()) {
      if (this.knownRootsIds.size <= MAX_KNOWN_ROOTS_IDS) break;
      if (!this.pendingRoots.has(key)) {
        this.knownRootsIds.delete(key);
      }
    }
  }
  // Tool calls wait for the pending answer (bounded by rootsTimeoutMs and stdin EOF),
  // so the first call already sees the workspace roots without ever deadlocking.
  requestRoots(useContentLength) {
    if (this.stdinEnded || !this.clientSupportsRoots || !this.onWorkspaceRoots || !this.sendToClient) {
      return;
    }
    this.rootsRequestCount += 1;
    const seq = this.rootsRequestCount;
    const id = `agy-fast-roots-${seq}`;
    const timer = setTimeout(() => {
      if (this.pendingRoots.delete(id)) {
        this.pruneKnownRootsIds();
        this.flushRootsWaiters();
      }
    }, this.rootsTimeoutMs);
    timer.unref();
    this.pendingRoots.set(id, { seq, timer });
    this.knownRootsIds.set(id, seq);
    this.pruneKnownRootsIds();
    const send = this.sendToClient;
    const sendTask = () => {
      if (this.stdinEnded) return;
      send({ jsonrpc: "2.0", id, method: "roots/list" }, useContentLength);
    };
    if (this.activeOutgoingQueue) {
      this.activeOutgoingQueue.push(sendTask);
    } else {
      sendTask();
    }
  }
  receiveRoots(result) {
    if (!result || typeof result !== "object") return;
    const rawRoots = result.roots;
    if (!Array.isArray(rawRoots)) return;
    const paths = [];
    for (const root of rawRoots) {
      if (!root || typeof root !== "object") continue;
      const uri = root.uri;
      if (typeof uri !== "string" || !/^file:/i.test(uri)) continue;
      try {
        paths.push(fileURLToPath(uri));
      } catch {
      }
    }
    try {
      this.onWorkspaceRoots?.(paths);
    } catch {
    }
  }
  registerTool(definition, handler) {
    const name = typeof definition === "function" ? definition().name : definition.name;
    this.tools.set(name, { definition, handler });
  }
  async handleMessage(raw, useContentLength = false) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" }
      };
    }
    const msg = raw;
    const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== void 0;
    const id = hasId ? msg.id ?? null : null;
    const method = typeof msg.method === "string" ? msg.method : "";
    if (!method && typeof id === "string" && this.knownRootsIds.has(id)) {
      const seq = this.knownRootsIds.get(id);
      this.knownRootsIds.delete(id);
      const pending = this.pendingRoots.get(id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingRoots.delete(id);
      }
      const errField = msg.error;
      const hasError = errField !== void 0 && errField !== null;
      try {
        if (!hasError && seq >= this.lastAppliedRootsSeq) {
          this.lastAppliedRootsSeq = seq;
          for (const [oldId, oldPending] of this.pendingRoots.entries()) {
            if (oldPending.seq < seq) {
              clearTimeout(oldPending.timer);
              this.pendingRoots.delete(oldId);
            }
          }
          this.receiveRoots(msg.result);
        }
      } finally {
        this.pruneKnownRootsIds();
        this.flushRootsWaiters();
      }
      return null;
    }
    if (!method) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32600, message: "Invalid Request: missing method" }
      };
    }
    if (!hasId) {
      if (method === "notifications/initialized" || method === "notifications/roots/list_changed") {
        if (this.clientSupportsRoots) {
          this.rootsDirty = true;
        }
      }
      return null;
    }
    if (method === "initialize") {
      const requested = typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion.trim() : "";
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
      const capabilities = msg.params?.capabilities;
      this.clientSupportsRoots = capabilities?.roots !== null && typeof capabilities?.roots === "object" && !Array.isArray(capabilities?.roots);
      this.rootsDirty = this.clientSupportsRoots;
      const rawClientInfo = msg.params?.clientInfo;
      let clientInfo;
      if (rawClientInfo !== null && typeof rawClientInfo === "object" && !Array.isArray(rawClientInfo)) {
        const ci = rawClientInfo;
        clientInfo = {
          name: typeof ci.name === "string" ? ci.name : void 0,
          version: typeof ci.version === "string" ? ci.version : void 0
        };
      }
      try {
        this.onInitialize?.({ clientInfo, protocolVersion });
      } catch {
      }
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: {}
          },
          serverInfo: {
            name: this.serverName,
            version: this.serverVersion
          }
        }
      };
    }
    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }
    if (method === "tools/list") {
      const extraMeta = this.toolDefinitionMeta?.();
      const definitions = [...this.tools.values()].map((t) => {
        const def = typeof t.definition === "function" ? t.definition() : t.definition;
        return extraMeta ? { ...def, _meta: { ...def._meta, ...extraMeta } } : def;
      });
      return { jsonrpc: "2.0", id, result: { tools: definitions } };
    }
    if (method === "resources/list") {
      return { jsonrpc: "2.0", id, result: { resources: [] } };
    }
    if (method === "resources/templates/list") {
      return { jsonrpc: "2.0", id, result: { resourceTemplates: [] } };
    }
    if (method === "prompts/list") {
      return { jsonrpc: "2.0", id, result: { prompts: [] } };
    }
    if (method === "tools/call") {
      const name = typeof msg.params?.name === "string" ? msg.params.name : "";
      const tool = this.tools.get(name);
      if (!tool) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown tool: ${name}` }
        };
      }
      const rawArgs = msg.params?.arguments;
      let args;
      if (rawArgs === void 0 || rawArgs === null) {
        args = {};
      } else if (typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
        args = rawArgs;
      } else if (typeof rawArgs === "string" && rawArgs.trim().startsWith("{")) {
        try {
          const parsedArgs = JSON.parse(rawArgs);
          if (parsedArgs && typeof parsedArgs === "object" && !Array.isArray(parsedArgs)) {
            args = parsedArgs;
          } else {
            return {
              jsonrpc: "2.0",
              id,
              error: {
                code: -32602,
                message: `Invalid params: 'arguments' for '${name}' must be a JSON object`
              }
            };
          }
        } catch {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: `Invalid params: malformed JSON string in 'arguments' for '${name}'`
            }
          };
        }
      } else {
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32602,
            message: `Invalid params: 'arguments' for '${name}' must be an object (received ${Array.isArray(rawArgs) ? "array" : typeof rawArgs})`
          }
        };
      }
      try {
        const needRoots = this.clientSupportsRoots && Boolean(this.onWorkspaceRoots) && (this.shouldRequestRoots ? this.shouldRequestRoots(name, args) : true);
        if (needRoots) {
          if (this.rootsDirty && !this.stdinEnded) {
            this.rootsDirty = false;
            this.requestRoots(useContentLength);
          }
          await this.waitForRoots();
        }
        const res = await tool.handler(args);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: res.text }],
            isError: Boolean(res.isError)
          }
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: `Tool error: ${message}` }],
            isError: true
          }
        };
      }
    }
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` }
    };
  }
  listen(input = process.stdin, output = process.stdout, onExit) {
    this.onDrainExit = onExit;
    const maxFrameBytes = this.maxFrameBytes;
    let buffer = Buffer.alloc(0);
    let discardingOversizedLine = false;
    const writeResponse = (payload, useContentLength) => {
      const serialized = JSON.stringify(payload);
      if (useContentLength) {
        const len = Buffer.byteLength(serialized, "utf8");
        output.write(`Content-Length: ${len}\r
\r
${serialized}`);
      } else {
        output.write(`${serialized}
`);
      }
    };
    this.sendToClient = (request, useContentLength) => writeResponse(request, useContentLength);
    let drainExitCalled = false;
    const triggerDrainExit = () => {
      if (drainExitCalled) return;
      drainExitCalled = true;
      this.onDrainExit?.();
    };
    const dispatchRawJson = (jsonText, useContentLength) => {
      let parsed;
      try {
        parsed = JSON.parse(jsonText);
      } catch {
        writeResponse(
          {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error" }
          },
          useContentLength
        );
        return;
      }
      this.inFlight += 1;
      const finish = () => {
        this.inFlight -= 1;
        if (this.stdinEnded && this.inFlight === 0) {
          triggerDrainExit();
        }
      };
      const outgoingForCall = [];
      const flushOutgoingForCall = () => {
        for (const task of outgoingForCall) {
          task();
        }
      };
      if (Array.isArray(parsed)) {
        if (parsed.length === 0) {
          writeResponse(
            {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32600, message: "Invalid Request: empty batch" }
            },
            useContentLength
          );
          finish();
          return;
        }
        const prevQueue2 = this.activeOutgoingQueue;
        this.activeOutgoingQueue = outgoingForCall;
        let promises;
        try {
          promises = parsed.map((item) => this.handleMessage(item, useContentLength));
        } finally {
          this.activeOutgoingQueue = prevQueue2;
        }
        const isInitOnlyBatch = parsed.some(
          (item) => item !== null && typeof item === "object" && item.method === "initialize"
        ) && !parsed.some(
          (item) => item !== null && typeof item === "object" && item.method === "tools/call"
        );
        if (isInitOnlyBatch) {
          this.initWriteInFlight += 1;
        }
        const releaseInitFlush = () => {
          if (!isInitOnlyBatch) return;
          this.initWriteInFlight = Math.max(0, this.initWriteInFlight - 1);
          if (this.initWriteInFlight === 0 && this.postInitOutgoingQueue.length > 0) {
            const queued = this.postInitOutgoingQueue.splice(0, this.postInitOutgoingQueue.length);
            for (const task of queued) {
              try {
                task();
              } catch {
              }
            }
          }
        };
        void Promise.all(promises).then((responses) => {
          const nonNull = responses.filter(
            (r) => r !== null
          );
          if (nonNull.length > 0) {
            writeResponse(nonNull, useContentLength);
          }
          flushOutgoingForCall();
          releaseInitFlush();
        }).catch(() => {
          releaseInitFlush();
        }).finally(finish);
        return;
      }
      const isSingleInit = parsed !== null && typeof parsed === "object" && parsed.method === "initialize";
      if (isSingleInit) {
        this.initWriteInFlight += 1;
      }
      const releaseSingleInitFlush = () => {
        if (!isSingleInit) return;
        this.initWriteInFlight = Math.max(0, this.initWriteInFlight - 1);
        if (this.initWriteInFlight === 0 && this.postInitOutgoingQueue.length > 0) {
          const queued = this.postInitOutgoingQueue.splice(0, this.postInitOutgoingQueue.length);
          for (const task of queued) {
            try {
              task();
            } catch {
            }
          }
        }
      };
      const prevQueue = this.activeOutgoingQueue;
      this.activeOutgoingQueue = outgoingForCall;
      let promise;
      try {
        promise = this.handleMessage(parsed, useContentLength);
      } finally {
        this.activeOutgoingQueue = prevQueue;
      }
      void promise.then((response) => {
        if (response !== null) {
          writeResponse(response, useContentLength);
        }
        flushOutgoingForCall();
        releaseSingleInitFlush();
      }).catch(() => {
        releaseSingleInitFlush();
      }).finally(finish);
    };
    const drainBuffer = () => {
      while (buffer.length > 0) {
        if (discardingOversizedLine) {
          const nlIdx = buffer.indexOf(10);
          if (nlIdx === -1) {
            buffer = Buffer.alloc(0);
            break;
          }
          discardingOversizedLine = false;
          buffer = nlIdx + 1 >= buffer.length ? Buffer.alloc(0) : Buffer.from(buffer.subarray(nlIdx + 1));
          continue;
        }
        let offset = 0;
        while (offset < buffer.length && (buffer[offset] === 10 || buffer[offset] === 13)) {
          offset++;
        }
        if (offset > 0) {
          buffer = buffer.subarray(offset);
          if (buffer.length === 0) break;
        }
        const headerProbe = buffer.subarray(0, 16).toString("latin1").toLowerCase();
        if (headerProbe.startsWith("content-length:") || headerProbe.startsWith("content-type:")) {
          const headerScan = buffer.subarray(0, Math.min(buffer.length, 16384)).toString("latin1");
          const sepMatch = /\r?\n\r?\n/.exec(headerScan);
          if (!sepMatch) {
            if (buffer.length >= 16384) {
              writeResponse(
                {
                  jsonrpc: "2.0",
                  id: null,
                  error: { code: -32600, message: "Invalid Request: header too large" }
                },
                true
              );
              buffer = Buffer.alloc(0);
            }
            break;
          }
          const sepIdx = sepMatch.index;
          const sepLen = sepMatch[0].length;
          const headerText = headerScan.slice(0, sepIdx);
          const clMatches = [...headerText.matchAll(/^content-length:[ \t]*(\d+)[ \t]*\r?$/gim)];
          if (clMatches.length !== 1) {
            writeResponse(
              {
                jsonrpc: "2.0",
                id: null,
                error: { code: -32600, message: "Invalid Request: invalid Content-Length header" }
              },
              true
            );
            buffer = buffer.subarray(sepIdx + sepLen);
            continue;
          }
          const contentLength = Number(clMatches[0][1]);
          if (!Number.isSafeInteger(contentLength) || contentLength < 0 || contentLength > maxFrameBytes) {
            writeResponse(
              {
                jsonrpc: "2.0",
                id: null,
                error: { code: -32600, message: "Invalid Request: Content-Length out of bounds" }
              },
              true
            );
            buffer = Buffer.alloc(0);
            break;
          }
          const bodyStart = sepIdx + sepLen;
          if (buffer.length < bodyStart + contentLength) {
            break;
          }
          const bodyText = buffer.subarray(bodyStart, bodyStart + contentLength).toString("utf8");
          buffer = buffer.subarray(bodyStart + contentLength);
          dispatchRawJson(bodyText, true);
          continue;
        }
        const newlineIdx = buffer.indexOf(10);
        if (newlineIdx === -1) {
          const pendingLen = buffer.length > 0 && buffer[buffer.length - 1] === 13 ? buffer.length - 1 : buffer.length;
          if (pendingLen > maxFrameBytes) {
            writeResponse(
              {
                jsonrpc: "2.0",
                id: null,
                error: {
                  code: -32600,
                  message: "Invalid Request: NDJSON message exceeds maximum allowed size"
                }
              },
              false
            );
            discardingOversizedLine = true;
            buffer = Buffer.alloc(0);
          }
          break;
        }
        const lineLen = newlineIdx > 0 && buffer[newlineIdx - 1] === 13 ? newlineIdx - 1 : newlineIdx;
        if (lineLen > maxFrameBytes) {
          writeResponse(
            {
              jsonrpc: "2.0",
              id: null,
              error: {
                code: -32600,
                message: "Invalid Request: NDJSON message exceeds maximum allowed size"
              }
            },
            false
          );
          buffer = newlineIdx + 1 >= buffer.length ? Buffer.alloc(0) : Buffer.from(buffer.subarray(newlineIdx + 1));
          continue;
        }
        const lineBuf = buffer.subarray(0, newlineIdx);
        buffer = buffer.subarray(newlineIdx + 1);
        const line = lineBuf.toString("utf8").trim();
        if (line.length > 0) {
          dispatchRawJson(line, false);
        }
      }
    };
    input.on("data", (chunk) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      buffer = buffer.length === 0 ? buf : Buffer.concat([buffer, buf]);
      drainBuffer();
    });
    const handleInputClosed = (flushTrailing) => {
      if (this.stdinEnded) return;
      const wasDiscarding = discardingOversizedLine;
      discardingOversizedLine = false;
      const remaining = flushTrailing && !wasDiscarding ? buffer.toString("utf8").trim() : "";
      buffer = Buffer.alloc(0);
      this.stdinEnded = true;
      if (flushTrailing && remaining.length > 0) {
        const lowerRem = remaining.toLowerCase();
        if (!lowerRem.startsWith("content-length:") && !lowerRem.startsWith("content-type:")) {
          dispatchRawJson(remaining, false);
        }
      }
      this.settleAllPendingRoots();
      if (this.inFlight === 0) {
        triggerDrainExit();
      }
    };
    input.on("end", () => handleInputClosed(true));
    input.on("close", () => handleInputClosed(false));
    input.on("error", () => handleInputClosed(false));
  }
};

// src/utils/mcp-cwd.ts
import fs15 from "node:fs";
import os4 from "node:os";
import path15 from "node:path";

// src/utils/session-workspace.ts
import fs14 from "node:fs";
import path14 from "node:path";

// src/utils/snapshot.ts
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
var DEFAULT_IGNORE_DIRS_LOWER = new Set(
  [...DEFAULT_IGNORE_DIRS].map((d) => d.toLowerCase())
);
var SNAPSHOT_COLLAPSE_DIRS_LOWER = new Set(
  [...SNAPSHOT_COLLAPSE_DIRS].map((d) => d.toLowerCase())
);
var TIMEOUT_SENTINEL = Symbol("snapshot-timeout");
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
var SNAPSHOT_IGNORE_MAX_BYTES = 64 * 1024;

// src/utils/session-workspace.ts
function canonicalizeDirSync(dirPath) {
  const resolved = path14.resolve(dirPath);
  try {
    return typeof fs14.realpathSync.native === "function" ? fs14.realpathSync.native(resolved) : fs14.realpathSync(resolved);
  } catch {
    return resolved;
  }
}
function isSameOrSubdir(candidate, root) {
  const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
  const normCandidate = caseInsensitive ? candidate.toLowerCase() : candidate;
  const normRoot = caseInsensitive ? root.toLowerCase() : root;
  const rel = path14.relative(normRoot, normCandidate);
  return rel === "" || rel !== ".." && !rel.startsWith(`..${path14.sep}`) && !path14.isAbsolute(rel);
}
function isInstalledPluginPath(dirPath) {
  const posix = dirPath.replace(/\\/g, "/");
  return /(?:^|\/)(?:\.gemini\/(?:config\/|antigravity[^/]*\/)?plugins|\.agents\/plugins)\/[^/]+(?:\/|$)/i.test(
    posix
  );
}
function detectPluginInstallDir(candidateDir, scriptPluginRoot, env = process.env, options = {}) {
  const allowLinkedDevCheckout = options.allowLinkedDevCheckout === true;
  const resolvedCandidate = path14.resolve(candidateDir);
  const canonCandidate = canonicalizeDirSync(resolvedCandidate);
  for (const envRoot of [env.PLUGIN_ROOT, env.AGY_PLUGIN_ROOT]) {
    if (typeof envRoot === "string" && envRoot.trim()) {
      const trimmedEnvRoot = envRoot.trim();
      const resolvedEnvRoot = path14.resolve(trimmedEnvRoot);
      const canonEnvRoot = canonicalizeDirSync(resolvedEnvRoot);
      if (isSameOrSubdir(canonCandidate, canonEnvRoot)) {
        if (!allowLinkedDevCheckout) {
          return trimmedEnvRoot;
        }
        const isDevCheckout = fs14.existsSync(
          path14.join(canonEnvRoot, "src", "mcp-server.ts")
        );
        if (!isDevCheckout || isSameOrSubdir(resolvedCandidate, resolvedEnvRoot) || isInstalledPluginPath(resolvedCandidate)) {
          return trimmedEnvRoot;
        }
      }
    }
  }
  const resolvedScriptRoot = path14.resolve(scriptPluginRoot);
  const canonScriptRoot = canonicalizeDirSync(resolvedScriptRoot);
  if (isSameOrSubdir(canonCandidate, canonScriptRoot)) {
    const isRuntimeOnlyInstall = fs14.existsSync(path14.join(canonScriptRoot, "plugin.json")) && !fs14.existsSync(path14.join(canonScriptRoot, "src", "mcp-server.ts"));
    if (isInstalledPluginPath(resolvedCandidate) || isInstalledPluginPath(canonScriptRoot) || isRuntimeOnlyInstall) {
      return scriptPluginRoot;
    }
  }
  return null;
}

// src/utils/mcp-cwd.ts
function isExplicitAbsolutePath(trimmed, platform = process.platform) {
  if (!trimmed) return false;
  if (platform === "win32") {
    return /^[A-Za-z]:[\\/]/.test(trimmed) || /^\\\\[^\\/]+\\[^\\/]+/.test(trimmed);
  }
  return path15.posix.isAbsolute(trimmed);
}
function isExplicitAbsoluteOrHomePath(raw, platform = process.platform) {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return true;
  }
  return isExplicitAbsolutePath(trimmed, platform);
}
function isSameDir(a, b, platform = process.platform) {
  const caseInsensitive = platform === "win32" || platform === "darwin";
  return caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b;
}
function isSameOrWithinDir(targetPath, containerDir, platform = process.platform) {
  const pathMod = platform === "win32" ? path15.win32 : path15.posix;
  const caseInsensitive = platform === "win32" || platform === "darwin";
  const normTarget = caseInsensitive ? targetPath.toLowerCase() : targetPath;
  const normContainer = caseInsensitive ? containerDir.toLowerCase() : containerDir;
  const rel = pathMod.relative(normContainer, normTarget);
  return rel === "" || rel !== ".." && !rel.startsWith(`..${pathMod.sep}`) && !pathMod.isAbsolute(rel);
}
function detectNonWorkspaceCwd(env, currentCwd, platform = process.platform) {
  const pathMod = platform === "win32" ? path15.win32 : path15.posix;
  const canonCwd = platform === process.platform ? canonicalizeDirSync(currentCwd) : pathMod.resolve(currentCwd);
  if (pathMod.parse(canonCwd).root === canonCwd) {
    return { dir: canonCwd, place: "the filesystem root" };
  }
  const driveHome = platform === "win32" && typeof env.HOMEDRIVE === "string" && typeof env.HOMEPATH === "string" && env.HOMEDRIVE.trim() && env.HOMEPATH.trim() ? `${env.HOMEDRIVE.trim()}${env.HOMEPATH.trim()}` : "";
  const homes = [env.HOME, env.USERPROFILE, driveHome].map((h) => typeof h === "string" ? h.trim() : "").filter((h) => h && isExplicitAbsolutePath(h, platform));
  if (homes.length === 0 && env === process.env && platform === process.platform) {
    try {
      const osHome = os4.homedir();
      if (isExplicitAbsolutePath(osHome, platform)) homes.push(osHome);
    } catch {
    }
  }
  for (const home of homes) {
    const canonHome = platform === process.platform ? canonicalizeDirSync(home) : pathMod.resolve(home);
    if (!home || pathMod.parse(canonHome).root === canonHome) continue;
    if (isSameDir(canonCwd, canonHome, platform)) {
      return { dir: canonCwd, place: "the home directory" };
    }
    if (isSameOrWithinDir(canonHome, canonCwd, platform)) {
      return { dir: canonCwd, place: "an ancestor of the home directory" };
    }
  }
  return null;
}
function expandHomeIfNeeded(rawPath, env = process.env, platform = process.platform) {
  const pathMod = platform === "win32" ? path15.win32 : path15.posix;
  const trimmed = rawPath.trim();
  if (trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    const driveHome = platform === "win32" && typeof env.HOMEDRIVE === "string" && typeof env.HOMEPATH === "string" && env.HOMEDRIVE.trim() && env.HOMEPATH.trim() ? `${env.HOMEDRIVE.trim()}${env.HOMEPATH.trim()}` : "";
    let home = (platform === "win32" ? env.USERPROFILE?.trim() || driveHome || env.HOME?.trim() : env.HOME?.trim() || env.USERPROFILE?.trim()) || "";
    if (!home) {
      try {
        home = os4.homedir().trim();
      } catch {
        home = "";
      }
    }
    if (!home || !isExplicitAbsolutePath(home, platform)) return null;
    return trimmed === "~" ? pathMod.resolve(home) : pathMod.resolve(pathMod.join(home, trimmed.slice(2)));
  }
  return pathMod.resolve(trimmed);
}
function extractLineRangeSpecPath(spec) {
  if (typeof spec !== "string") return null;
  const trimmed = spec.trim();
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx <= 0) return null;
  const suffix = trimmed.slice(colonIdx + 1);
  if (!/^\d+(?:-\d+)?(?:\s*,\s*\d+(?:-\d+)?)*$/.test(suffix)) return null;
  const prefix = trimmed.slice(0, colonIdx).trim();
  return prefix || null;
}
function parseArrayOrJsonString(raw, allowBareString = false) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        return Array.isArray(parsed) ? parsed : null;
      } catch {
        return null;
      }
    }
    if (allowBareString) return [trimmed];
  }
  return null;
}
function nearestExistingDirSync(targetPath, platform = process.platform) {
  const pathMod = platform === "win32" ? path15.win32 : path15.posix;
  let cur = pathMod.resolve(targetPath);
  for (let depth = 0; depth < 64; depth++) {
    try {
      const st = fs15.statSync(cur);
      if (st.isDirectory()) return cur;
    } catch {
    }
    const parent = pathMod.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
  return null;
}
function commonAncestorPath(dirs, platform) {
  if (dirs.length === 0) return null;
  const pathMod = platform === "win32" ? path15.win32 : path15.posix;
  const caseInsensitive = platform === "win32" || platform === "darwin";
  const splitSegments = (dir) => {
    const resolved = pathMod.resolve(dir);
    const root = pathMod.parse(resolved).root;
    const rest = resolved.slice(root.length);
    const segments = rest.split(/[\\/]+/).filter(Boolean);
    return { root, segments };
  };
  const first = splitSegments(dirs[0]);
  const firstRootCmp = caseInsensitive ? first.root.toLowerCase() : first.root;
  let sharedLen = first.segments.length;
  for (let i = 1; i < dirs.length; i++) {
    const cur = splitSegments(dirs[i]);
    const curRootCmp = caseInsensitive ? cur.root.toLowerCase() : cur.root;
    if (curRootCmp !== firstRootCmp) return null;
    const maxLen = Math.min(sharedLen, cur.segments.length);
    let j = 0;
    while (j < maxLen) {
      const a = caseInsensitive ? first.segments[j].toLowerCase() : first.segments[j];
      const b = caseInsensitive ? cur.segments[j].toLowerCase() : cur.segments[j];
      if (a !== b) break;
      j++;
    }
    sharedLen = j;
  }
  if (sharedLen === 0) {
    return first.root || null;
  }
  return pathMod.join(first.root, ...first.segments.slice(0, sharedLen));
}
var PROJECT_ROOT_MANIFESTS = [
  "package.json",
  "pyproject.toml",
  "Cargo.toml",
  "go.mod",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "composer.json",
  "Gemfile",
  "Package.swift",
  "CMakeLists.txt",
  "Makefile",
  ".hg",
  ".svn"
];
function inferProjectRootSync(targetPath, env, platform) {
  const pathMod = platform === "win32" ? path15.win32 : path15.posix;
  const startDir = nearestExistingDirSync(targetPath, platform);
  if (!startDir || detectNonWorkspaceCwd(env, startDir, platform) !== null) return null;
  let cur = startDir;
  let nearestManifestDir = null;
  for (let depth = 0; depth < 32; depth++) {
    if (detectNonWorkspaceCwd(env, cur, platform) !== null) break;
    try {
      if (fs15.existsSync(pathMod.join(cur, ".git"))) {
        return cur;
      }
      if (!nearestManifestDir) {
        for (const manifest of PROJECT_ROOT_MANIFESTS) {
          if (fs15.existsSync(pathMod.join(cur, manifest))) {
            nearestManifestDir = cur;
            break;
          }
        }
      }
    } catch {
    }
    const parent = pathMod.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return nearestManifestDir ?? startDir;
}
function inferCwdFromAllAbsoluteToolArgs(toolName, args, platform = process.platform, env = process.env) {
  const absTargets = [];
  const relatedRootTargets = [];
  const pushTarget = (list, raw) => {
    if (!isExplicitAbsoluteOrHomePath(raw, platform)) return false;
    const expanded = expandHomeIfNeeded(raw, env, platform);
    if (!expanded) return false;
    list.push(expanded);
    return true;
  };
  if (toolName === "quick_outline") {
    const rawPaths = args.paths !== void 0 ? args.paths : args.outlines !== void 0 ? args.outlines : args.files;
    const list = parseArrayOrJsonString(rawPaths, true);
    if (!list || list.length === 0) return null;
    for (const item of list) {
      if (!pushTarget(absTargets, item)) return null;
    }
  } else if (toolName === "read_slices") {
    const outlines = args.outlines !== void 0 ? parseArrayOrJsonString(args.outlines, true) : [];
    const slices = args.slices !== void 0 ? parseArrayOrJsonString(args.slices, false) : [];
    const lineRanges = args.lineRanges !== void 0 ? parseArrayOrJsonString(args.lineRanges, true) : [];
    const symbols = args.symbols !== void 0 ? parseArrayOrJsonString(args.symbols, true) : [];
    if (!outlines || !slices || !lineRanges || !symbols) return null;
    if (outlines.length === 0 && slices.length === 0 && lineRanges.length === 0 && symbols.length === 0) {
      return null;
    }
    for (const p of outlines) {
      if (!pushTarget(absTargets, p)) return null;
    }
    for (const s of slices) {
      if (typeof s === "string") {
        const sp = extractLineRangeSpecPath(s);
        if (!sp || !pushTarget(absTargets, sp)) return null;
      } else if (s && typeof s === "object" && !Array.isArray(s)) {
        const sp = s.path;
        if (!pushTarget(absTargets, sp)) return null;
      } else {
        return null;
      }
    }
    for (const lr of lineRanges) {
      const sp = extractLineRangeSpecPath(lr);
      if (!sp || !pushTarget(absTargets, sp)) return null;
    }
    for (const sym of symbols) {
      if (typeof sym === "string") {
        const split = splitSymbolShorthandSpec(sym);
        if (!split || !pushTarget(absTargets, split.filePath)) return null;
        continue;
      }
      if (!sym || typeof sym !== "object" || Array.isArray(sym)) return null;
      const sp = sym.path;
      if (!pushTarget(absTargets, sp)) return null;
    }
  } else if (toolName === "apply_edits") {
    const hasVerify = args.verify !== void 0 && args.verify !== null && (typeof args.verify !== "string" || args.verify.trim() !== "");
    if (hasVerify) {
      if (typeof args.verify === "object" && !Array.isArray(args.verify)) {
        const vCwd = args.verify.cwd;
        if (!pushTarget(absTargets, vCwd)) return null;
      } else {
        return null;
      }
    }
    const rawEdits = parseArrayOrJsonString(args.edits, false);
    if (!rawEdits || rawEdits.length === 0) return null;
    for (const item of rawEdits) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return null;
      const p = item.path;
      if (!pushTarget(absTargets, p)) return null;
    }
  } else if (toolName === "batch_search") {
    const queries = parseArrayOrJsonString(args.queries, false);
    if (!queries || queries.length === 0) return null;
    for (const q of queries) {
      if (!q || typeof q !== "object" || Array.isArray(q)) return null;
      const qObj = q;
      if (qObj.path !== void 0 && qObj.path !== null && typeof qObj.path !== "string") {
        return null;
      }
      if (qObj.cwd !== void 0 && qObj.cwd !== null && typeof qObj.cwd !== "string") {
        return null;
      }
      const pathStr = typeof qObj.path === "string" ? qObj.path.trim() : "";
      const cwdStr = typeof qObj.cwd === "string" ? qObj.cwd.trim() : "";
      const effectivePath = pathStr || cwdStr;
      if (effectivePath) {
        if (!pushTarget(absTargets, effectivePath)) return null;
      } else if (qObj.type === "related") {
        if (!pushTarget(relatedRootTargets, qObj.pattern)) return null;
      } else {
        return null;
      }
    }
  } else if (toolName === "run_checks") {
    const commands = parseArrayOrJsonString(args.commands, false);
    if (!commands || commands.length === 0) return null;
    for (const c of commands) {
      if (!c || typeof c !== "object" || Array.isArray(c)) return null;
      const cmdCwd = c.cwd;
      if (!pushTarget(absTargets, cmdCwd)) return null;
    }
  }
  if (relatedRootTargets.length > 0) {
    let inferredRoot = null;
    for (const target of relatedRootTargets) {
      const root = inferProjectRootSync(target, env, platform);
      if (!root) return null;
      if (!inferredRoot) inferredRoot = root;
    }
    return inferredRoot;
  }
  if (absTargets.length === 0) return null;
  if (toolName === "apply_edits") {
    const existingDirs = [];
    for (const target of absTargets) {
      const dir = nearestExistingDirSync(target, platform);
      if (!dir || detectNonWorkspaceCwd(env, dir, platform) !== null) {
        return null;
      }
      existingDirs.push(dir);
    }
    const ancestor = commonAncestorPath(existingDirs, platform);
    if (ancestor && detectNonWorkspaceCwd(env, ancestor, platform) === null) {
      return ancestor;
    }
    return null;
  }
  for (const target of absTargets) {
    const dir = nearestExistingDirSync(target, platform);
    if (dir && detectNonWorkspaceCwd(env, dir, platform) === null) {
      return dir;
    }
  }
  return null;
}

// src/utils/host-compat.ts
import fs16 from "node:fs";
import os5 from "node:os";
import path16 from "node:path";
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
function shouldAlwaysLoadTools(clientName, env = process.env) {
  const flag = env.AGY_FAST_ALWAYS_LOAD?.trim().toLowerCase();
  if (flag === "0" || flag === "false" || flag === "off" || flag === "no") return false;
  if (flag === "1" || flag === "true" || flag === "on" || flag === "yes") return true;
  return typeof clientName === "string" && /^claude[-_\s]?code$/i.test(clientName.trim());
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
function getConfigPath(env = process.env) {
  const custom = env.AGY_FAST_CACHE_DIR?.trim();
  const home = process.platform === "win32" ? env.USERPROFILE || env.HOME || os5.homedir() : env.HOME || env.USERPROFILE || os5.homedir();
  const cacheDir = custom ? path16.resolve(custom) : path16.join(home, ".gemini", "cache", "agy-fast");
  return path16.join(cacheDir, "config.json");
}
function readSavedEditsFormatSync(env = process.env) {
  try {
    const raw = fs16.readFileSync(getConfigPath(env), "utf8");
    const parsed = JSON.parse(raw);
    return parseEditsFormatMode(parsed?.editsFormat) ?? void 0;
  } catch {
    return void 0;
  }
}

// src/mcp-server-core.ts
var SERVER_VERSION = "0.4.1";
var DEFAULT_PLUGIN_ROOT = path17.resolve(
  path17.dirname(fileURLToPath2(import.meta.url)),
  ".."
);
var ALL_MCP_TOOLS = [
  "batch_search",
  "apply_edits",
  "read_slices",
  "quick_outline",
  "run_checks"
];
var ALL_MCP_TOOL_SET = new Set(ALL_MCP_TOOLS);
function parseToolFilter(raw, sourceLabel = "--tools") {
  const parts = raw.split(",").map((s) => s.trim());
  if (parts.length === 0 || parts.some((p) => p.length === 0)) {
    throw new Error(
      `Invalid ${sourceLabel} value "${raw}". Expected comma-separated tool names from: ${ALL_MCP_TOOLS.join(", ")}.`
    );
  }
  const invalid = parts.filter((p) => !ALL_MCP_TOOL_SET.has(p));
  if (invalid.length > 0) {
    throw new Error(
      `Unknown tool(s) in ${sourceLabel}: ${invalid.join(", ")}. Valid tools: ${ALL_MCP_TOOLS.join(", ")}.`
    );
  }
  return new Set(parts);
}
function normalizeProvidedTools(tools) {
  const list = [...tools];
  if (list.length === 0) {
    throw new Error(
      `Invalid options.tools value (empty). Expected at least one tool from: ${ALL_MCP_TOOLS.join(", ")}.`
    );
  }
  const invalid = list.filter((name) => !ALL_MCP_TOOL_SET.has(name));
  if (invalid.length > 0) {
    throw new Error(
      `Unknown tool(s) in options.tools: ${invalid.join(", ")}. Valid tools: ${ALL_MCP_TOOLS.join(", ")}.`
    );
  }
  return new Set(list);
}
var MINIMAL_SCHEMA_STRIPPED_KEYWORDS = /* @__PURE__ */ new Set([
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "pattern",
  "multipleOf"
]);
function parseSchemaCompatMode(raw) {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (v === "standard" || v === "minimal") return v;
  return null;
}
function sanitizeSchemaToMinimalSubset(node) {
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (MINIMAL_SCHEMA_STRIPPED_KEYWORDS.has(key)) continue;
    if (key === "properties" && value !== null && typeof value === "object" && !Array.isArray(value)) {
      const props = {};
      for (const [propName, propSchema] of Object.entries(
        value
      )) {
        props[propName] = propSchema !== null && typeof propSchema === "object" && !Array.isArray(propSchema) ? sanitizeSchemaToMinimalSubset(propSchema) : propSchema;
      }
      out.properties = props;
    } else if (key === "items" && value !== null && typeof value === "object" && !Array.isArray(value)) {
      out.items = sanitizeSchemaToMinimalSubset(value);
    } else if (Array.isArray(value)) {
      out[key] = value.map(
        (item) => item !== null && typeof item === "object" && !Array.isArray(item) ? sanitizeSchemaToMinimalSubset(item) : item
      );
    } else if (value !== null && typeof value === "object") {
      out[key] = sanitizeSchemaToMinimalSubset(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}
function parseMcpServerCliArgs(argv, env = process.env) {
  let schemaCompat;
  let tools;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      return { ok: true, help: true };
    }
    if (arg === "--tools" || arg.startsWith("--tools=")) {
      let rawTools;
      if (arg.startsWith("--tools=")) {
        rawTools = arg.slice("--tools=".length);
      } else {
        const next = argv[i + 1];
        if (next === void 0 || next.startsWith("-")) {
          return {
            ok: false,
            error: `Missing value after --tools. Valid tools: ${ALL_MCP_TOOLS.join(", ")}.`
          };
        }
        rawTools = next;
        i++;
      }
      try {
        tools = parseToolFilter(rawTools, "--tools");
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        };
      }
      continue;
    }
    if (arg === "--schema-compat" || arg.startsWith("--schema-compat=")) {
      const rawValue = arg.startsWith("--schema-compat=") ? arg.slice("--schema-compat=".length) : argv[++i];
      if (rawValue === void 0 || !rawValue.trim()) {
        return {
          ok: false,
          error: "Missing value for --schema-compat (expected: standard | minimal)."
        };
      }
      const parsed = parseSchemaCompatMode(rawValue);
      if (!parsed) {
        return {
          ok: false,
          error: `Invalid --schema-compat value ${JSON.stringify(rawValue)} (expected: standard | minimal).`
        };
      }
      schemaCompat = parsed;
      continue;
    }
    return {
      ok: false,
      error: `Unknown argument ${JSON.stringify(arg)}. Run with --help for usage.`
    };
  }
  if (tools === void 0) {
    const envTools = env.AGY_FAST_TOOLS?.trim();
    if (envTools) {
      try {
        tools = parseToolFilter(envTools, "AGY_FAST_TOOLS");
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        };
      }
    }
  }
  return { ok: true, help: false, schemaCompat, tools };
}
function parseServerCliArgs(argv, env = process.env) {
  const parsed = parseMcpServerCliArgs(argv, env);
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  if (parsed.help) {
    return { help: true };
  }
  return {
    help: false,
    schemaCompat: parsed.schemaCompat,
    tools: parsed.tools
  };
}
function printMcpServerHelp() {
  process.stdout.write(
    [
      "agy-fast MCP stdio server",
      "",
      "Usage:",
      "  agy-fast-mcp [--tools <tool1,tool2,...>] [--schema-compat <standard|minimal>]",
      "  agy-fast mcp [--tools <tool1,tool2,...>] [--schema-compat <standard|minimal>]",
      "  agy-fast-mcp --cli <search|outline|slice|edit|check> [args...]",
      "",
      "Options:",
      "  --tools <list>",
      "      Comma-separated subset of MCP tools to expose",
      `      (valid: ${ALL_MCP_TOOLS.join(", ")}; env: AGY_FAST_TOOLS).`,
      "  --schema-compat <standard|minimal>",
      "      Schema keyword profile for tools/list (env: AGY_FAST_SCHEMA_COMPAT).",
      "      'minimal' strips numeric/array range keywords (minimum/maximum/minItems/maxItems)",
      "      for strict JSON Schema subset hosts while keeping all runtime checks intact.",
      "  -h, --help",
      "      Show this help message.",
      ""
    ].join("\n")
  );
}
function detectPluginInstallCwd(env, currentCwd, scriptPluginRoot) {
  return detectPluginInstallDir(currentCwd, scriptPluginRoot, env);
}
function buildApplyEditsToolDefinition(compat) {
  const preferStringEdits = compat.editsFormat === "string";
  const editsSchema = preferStringEdits ? {
    type: "string",
    description: 'JSON array string (1-50 files): [{"path","hunks"?:[{"target","replacement","startLine"?,"endLine"?,"replaceAll"?}],"create"?,"overwrite"?}]. Exact target in 1-based window (all if replaceAll). Nonempty hunks XOR full-file create. overwrite allows replacing via create. Native arrays also work, but call_mcp_tool can turn long ones into [].'
  } : {
    type: "array",
    minItems: 1,
    maxItems: 50,
    items: {
      type: "object",
      properties: {
        path: { type: "string" },
        hunks: {
          type: "array",
          items: {
            type: "object",
            properties: {
              target: { type: "string" },
              replacement: { type: "string" },
              startLine: { type: "integer", minimum: 1 },
              endLine: { type: "integer", minimum: 1 },
              replaceAll: { type: "boolean" }
            },
            required: ["target", "replacement"]
          }
        },
        create: { type: "string" },
        overwrite: { type: "boolean" }
      },
      required: ["path"]
    }
  };
  const baseDesc = `Atomic edits. One edits entry per file. Copy exact target text. Omit line bounds for a unique target (1-based). bestEffort writes valid files. dryRun validates only. verify runs in cwd after writes (60s/4000 chars, ${MCP_CALL_BUDGET_SEC}s max, CI=1). diff shows +-2 lines. 8800B UTF-8 max. Absolute cwd if no roots/list.`;
  return {
    name: "apply_edits",
    description: preferStringEdits ? baseDesc : `${baseDesc} Use create XOR hunks; overwrite replaces files; replaceAll covers scope.`,
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string" },
        edits: editsSchema,
        dryRun: { type: "boolean" },
        bestEffort: { type: "boolean" },
        diff: { type: "boolean" },
        verify: { type: "string" },
        verifyTimeoutSec: {
          type: "integer",
          minimum: 1,
          maximum: MCP_CALL_BUDGET_SEC
        },
        maxVerifyChars: {
          type: "integer",
          minimum: 300,
          maximum: 7500
        }
      },
      required: ["edits"]
    }
  };
}
function createAgyFastServer(options = {}) {
  const env = options.env ?? process.env;
  const getProcessCwd = options.processCwd ?? (() => process.cwd());
  const scriptPluginRoot = options.pluginRoot ?? DEFAULT_PLUGIN_ROOT;
  const savedEditsFormat = options.configEditsFormat ?? readSavedEditsFormatSync(env);
  const selectedTools = options.tools !== void 0 ? normalizeProvidedTools(options.tools) : void 0;
  const shouldRegister = (name) => !selectedTools || selectedTools.has(name);
  const schemaCompat = options.schemaCompat ?? parseSchemaCompatMode(env.AGY_FAST_SCHEMA_COMPAT) ?? "standard";
  const applySchemaCompat = (def) => schemaCompat === "minimal" ? { ...def, inputSchema: sanitizeSchemaToMinimalSubset(def.inputSchema) } : def;
  let hostCompat = resolveHostCompat({
    env,
    configEditsFormat: savedEditsFormat
  });
  let defaultCwd;
  const resolveToolArgs = (toolName, args) => {
    if (args.cwd !== void 0 && args.cwd !== null && typeof args.cwd !== "string") {
      return {
        ok: false,
        error: `Error: 'cwd' must be a string path (received ${Array.isArray(args.cwd) ? "array" : typeof args.cwd}).`
      };
    }
    const rawCwd = typeof args.cwd === "string" ? args.cwd.trim() : "";
    if (!rawCwd) {
      if (defaultCwd) {
        return {
          ok: true,
          value: { ...args, cwd: defaultCwd }
        };
      }
      const pluginFallbackDir = detectPluginInstallCwd(
        env,
        getProcessCwd(),
        scriptPluginRoot
      );
      if (pluginFallbackDir) {
        const inferred = inferCwdFromAllAbsoluteToolArgs(
          toolName,
          args,
          process.platform,
          env
        );
        if (inferred) {
          return {
            ok: true,
            value: { ...args, cwd: inferred }
          };
        }
        return {
          ok: false,
          error: `Error: 'cwd' is required because this host did not report a workspace root via MCP roots/list and the MCP server started inside the plugin directory (${pluginFallbackDir}). Pass the active workspace root explicitly in 'cwd'.`
        };
      }
      const nonWorkspace = detectNonWorkspaceCwd(env, getProcessCwd());
      if (nonWorkspace) {
        const inferred = inferCwdFromAllAbsoluteToolArgs(
          toolName,
          args,
          process.platform,
          env
        );
        if (inferred) {
          return {
            ok: true,
            value: { ...args, cwd: inferred }
          };
        }
        return {
          ok: false,
          error: `Error: 'cwd' is required because this host did not report a workspace root via MCP roots/list and the MCP server started in ${nonWorkspace.place} (${nonWorkspace.dir}), which is not a workspace. Pass the active workspace root explicitly in 'cwd'.`
        };
      }
      return {
        ok: true,
        value: { ...args, cwd: void 0 }
      };
    }
    if (!isExplicitAbsoluteOrHomePath(rawCwd)) {
      if (defaultCwd) {
        return {
          ok: true,
          value: { ...args, cwd: path17.resolve(defaultCwd, rawCwd) }
        };
      }
      const pluginFallbackDir = detectPluginInstallCwd(
        env,
        getProcessCwd(),
        scriptPluginRoot
      );
      if (pluginFallbackDir) {
        return {
          ok: false,
          error: `Error: 'cwd' must be an absolute workspace path because this host did not report a workspace root via MCP roots/list and the MCP server started inside the plugin directory (${pluginFallbackDir}). Received relative cwd: ${JSON.stringify(rawCwd)}.`
        };
      }
      const nonWorkspace = detectNonWorkspaceCwd(env, getProcessCwd());
      if (nonWorkspace) {
        return {
          ok: false,
          error: `Error: 'cwd' must be an absolute workspace path because this host did not report a workspace root via MCP roots/list and the MCP server started in ${nonWorkspace.place} (${nonWorkspace.dir}), which is not a workspace. Received relative cwd: ${JSON.stringify(rawCwd)}.`
        };
      }
    }
    return { ok: true, value: { ...args, cwd: rawCwd } };
  };
  let alwaysLoadTools = shouldAlwaysLoadTools(void 0, env);
  const server = new McpStdioServer({
    name: "agy-fast",
    version: SERVER_VERSION,
    toolDefinitionMeta: () => alwaysLoadTools ? { "anthropic/alwaysLoad": true } : void 0,
    onInitialize: ({ clientInfo }) => {
      alwaysLoadTools = shouldAlwaysLoadTools(clientInfo?.name, env);
      hostCompat = resolveHostCompat({
        clientInfo,
        env,
        configEditsFormat: savedEditsFormat
      });
    },
    shouldRequestRoots: (_toolName, args) => {
      const rawCwd = args.cwd;
      if (rawCwd !== void 0 && rawCwd !== null && typeof rawCwd !== "string") {
        return false;
      }
      if (typeof rawCwd !== "string" || !rawCwd.trim()) return true;
      return !isExplicitAbsoluteOrHomePath(rawCwd);
    },
    onWorkspaceRoots: (paths) => {
      defaultCwd = void 0;
      for (const candidate of paths) {
        try {
          if (fs17.statSync(candidate).isDirectory()) {
            defaultCwd = candidate;
            return;
          }
        } catch {
        }
      }
    }
  });
  if (shouldRegister("batch_search")) {
    server.registerTool(
      applySchemaCompat({
        name: "batch_search",
        description: "Parallel text|regex|symbol|related|fuzzy|glob(*/{a,b}, no |)|git(read-only). outputMode (not type): content|files_with_matches|count. Query path (alias cwd). Abs cwd if no roots/list. symbol=def-first, related=imports/tests, enclosing=fn/class. Skips lockfiles, *.min.*, *.map. Defaults: content, contextLines=0(<=20), maxResults=40, maxChars=8500 (8800B).",
        inputSchema: {
          type: "object",
          properties: {
            cwd: { type: "string" },
            queries: {
              type: "array",
              minItems: 1,
              maxItems: 20,
              items: {
                type: "object",
                properties: {
                  type: {
                    type: "string",
                    enum: ["text", "regex", "glob", "fuzzy", "git", "symbol", "related"]
                  },
                  pattern: { type: "string" },
                  path: { type: "string" },
                  cwd: { type: "string" },
                  glob: { type: "string" },
                  multiline: { type: "boolean" },
                  outputMode: {
                    type: "string",
                    enum: ["content", "files_with_matches", "count"]
                  },
                  fileType: { type: "string" },
                  sortBy: { type: "string", enum: ["path", "mtime"] },
                  caseSensitive: { type: "boolean" },
                  contextLines: { type: "integer", minimum: 0 },
                  maxResults: { type: "integer", minimum: 1, maximum: 200 },
                  enclosing: { type: "boolean" }
                },
                required: ["type", "pattern"]
              }
            },
            maxChars: { type: "integer", minimum: 500, maximum: 8800 }
          },
          required: ["queries"]
        }
      }),
      async (args) => {
        const resolved = resolveToolArgs("batch_search", args);
        if (!resolved.ok) return { text: resolved.error, isError: true };
        return runBatchSearch(resolved.value);
      }
    );
  }
  if (shouldRegister("apply_edits")) {
    server.registerTool(
      () => applySchemaCompat(buildApplyEditsToolDefinition(hostCompat)),
      async (args) => {
        const resolved = resolveToolArgs("apply_edits", args);
        if (!resolved.ok) return { text: resolved.error, isError: true };
        return runApplyEdits(resolved.value);
      }
    );
  }
  if (shouldRegister("read_slices")) {
    server.registerTool(
      applySchemaCompat({
        name: "read_slices",
        description: "Batch outlines (TS/JS/HTML/Vue/Svelte/Astro/CSS/Py/GDScript/Go/Rust/C/C++/ObjC/C#/Java/Kt/Swift/Lua/Sh/Make/Docker/SQL/Proto/GQL/TF/MD/JSON/YAML; prefer 5-8 medium/large, max 40), symbol bodies, + tiny <=120-line slices. For >150 known lines total, prefer parallel read_file(StartLine, EndLine) if available (agy: 46KB/call, no remote check). Absolute cwd if no roots/list (Desktop 2.0 Hub). symbols: 'path::sym1,Cls.m'; lineRanges: 'path:start-end,s2-e2'; slices: 1-based [start,end]. maxChars 8500; 8800B cap.",
        inputSchema: {
          type: "object",
          properties: {
            cwd: { type: "string" },
            outlines: {
              type: "array",
              maxItems: 40,
              items: { type: "string" }
            },
            symbols: {
              type: "array",
              maxItems: 30,
              items: { type: "string" }
            },
            slices: {
              type: "array",
              maxItems: 30,
              items: {
                type: "object",
                properties: {
                  path: { type: "string" },
                  ranges: {
                    type: "array",
                    minItems: 1,
                    items: {
                      type: "array",
                      minItems: 2,
                      maxItems: 2,
                      items: { type: "integer", minimum: 1 }
                    }
                  }
                },
                required: ["path", "ranges"]
              }
            },
            lineRanges: {
              type: "array",
              maxItems: 30,
              items: { type: "string" }
            },
            maxChars: { type: "integer", minimum: 1e3, maximum: 8800 }
          }
        }
      }),
      async (args) => {
        const resolved = resolveToolArgs("read_slices", args);
        if (!resolved.ok) return { text: resolved.error, isError: true };
        return runReadSlices(resolved.value);
      }
    );
  }
  if (shouldRegister("quick_outline")) {
    server.registerTool(
      applySchemaCompat({
        name: "quick_outline",
        description: "Fast symbol/section outlines or signatures-only skeleton (mode='skeleton') for large files (TS/JS/HTML/Vue/Svelte/Astro/CSS/Py/GDScript/Go/Rust/C/C++/ObjC/C#/Java/Kt/Swift/Lua/Sh/Make/Docker/SQL/Proto/GQL/TF/MD/JSON/YAML; prefer 5-8 medium/large, more for small/skeleton, max 40) before ranged read_file. Absolute cwd if no roots/list (Desktop 2.0 Hub). maxChars default 8500; 8800B UTF-8 max.",
        inputSchema: {
          type: "object",
          properties: {
            cwd: { type: "string" },
            paths: {
              type: "array",
              minItems: 1,
              maxItems: 40,
              items: { type: "string" }
            },
            mode: { type: "string", enum: ["outline", "skeleton"] },
            maxChars: { type: "integer", minimum: 1e3, maximum: 8800 }
          },
          required: ["paths"]
        }
      }),
      async (args) => {
        const resolved = resolveToolArgs("quick_outline", args);
        if (!resolved.ok) return { text: resolved.error, isError: true };
        return runQuickOutline(resolved.value);
      }
    );
  }
  if (shouldRegister("run_checks")) {
    server.registerTool(
      applySchemaCompat({
        name: "run_checks",
        description: `Batch >=2 independent tests, builds, lints, or pass/fail checks concurrently (for 1 command or stdout inspection, use run_command; use parallel run_command for full-stdout CLI queries). Defaults CI=1 (override with empty CI=). outputMode='compact' default (1-line pass summary + failures); use 'full' ONLY to inspect passing (exit-0) warnings. concurrency=4; failFast aborts remaining cmds on first fail. timeoutSec=60; shared ${MCP_CALL_BUDGET_SEC}s budget (agy drops at 180s; unstarted marked not run). Abs cwd if no roots/list; command.cwd overrides; name is label. maxChars 8000; 8800B.`,
        inputSchema: {
          type: "object",
          properties: {
            cwd: { type: "string" },
            commands: {
              type: "array",
              minItems: 1,
              maxItems: 12,
              items: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  command: { type: "string" },
                  cwd: { type: "string" },
                  timeoutSec: { type: "integer", minimum: 1, maximum: MCP_CALL_BUDGET_SEC }
                },
                required: ["command"]
              }
            },
            concurrency: { type: "integer", minimum: 1, maximum: 8 },
            timeoutSec: { type: "integer", minimum: 1, maximum: MCP_CALL_BUDGET_SEC },
            outputMode: { type: "string", enum: ["compact", "full"] },
            failFast: { type: "boolean" },
            maxChars: { type: "integer", minimum: 500, maximum: 8800 }
          },
          required: ["commands"]
        }
      }),
      async (args) => {
        const resolved = resolveToolArgs("run_checks", args);
        if (!resolved.ok) return { text: resolved.error, isError: true };
        return runChecks(resolved.value);
      }
    );
  }
  return server;
}

// src/mcp-server.ts
function main() {
  if (process.argv[2] === "--cli") {
    void runAgyFastCli(process.argv.slice(3)).then((code) => {
      process.exitCode = code;
    }).catch((err) => {
      process.stderr.write(
        `Error: ${err instanceof Error ? err.message : String(err)}
`
      );
      process.exitCode = 1;
    });
    return;
  }
  const cliParsed = parseMcpServerCliArgs(process.argv.slice(2), process.env);
  if (!cliParsed.ok) {
    process.stderr.write(`Error: ${cliParsed.error}
`);
    process.exitCode = 1;
    return;
  }
  if (cliParsed.help) {
    printMcpServerHelp();
    return;
  }
  const server = createAgyFastServer({
    schemaCompat: cliParsed.schemaCompat,
    tools: cliParsed.tools
  });
  let flushing = false;
  const exitImmediately = () => {
    terminateActiveChildren();
    process.exit(0);
  };
  const flushAndExit = () => {
    if (flushing) return;
    flushing = true;
    const failsafe = setTimeout(() => {
      terminateActiveChildren();
      process.exit(0);
    }, 150);
    failsafe.unref();
    try {
      process.stdout.end(() => {
        terminateActiveChildren();
        process.exit(0);
      });
    } catch {
      terminateActiveChildren();
      process.exit(0);
    }
  };
  process.stdout.on("error", (err) => {
    if (flushing || err.code === "EPIPE" || err.code === "EOF" || err.code === "ECONNRESET" || err.code === "ERR_STREAM_DESTROYED" || err.code === "ERR_STREAM_WRITE_AFTER_END") {
      exitImmediately();
    }
  });
  process.on("SIGINT", exitImmediately);
  process.on("SIGTERM", exitImmediately);
  if (process.platform === "win32") {
    process.on("SIGBREAK", exitImmediately);
  }
  server.listen(process.stdin, process.stdout, flushAndExit);
}
main();
export {
  ALL_MCP_TOOLS,
  createAgyFastServer,
  parseMcpServerCliArgs,
  parseSchemaCompatMode,
  parseServerCliArgs,
  parseToolFilter,
  printMcpServerHelp,
  sanitizeSchemaToMinimalSubset
};
