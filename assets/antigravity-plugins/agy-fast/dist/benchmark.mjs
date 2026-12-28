#!/usr/bin/env node
// agy-fast Offline Transcript Benchmark CLI


// src/benchmark.ts
import { promises as fs3 } from "node:fs";
import path3 from "node:path";

// src/benchmark-core.ts
import { createReadStream, promises as fs } from "node:fs";
import path from "node:path";
import readline from "node:readline";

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

// src/benchmark-core.ts
var BLOCKING_TOOLS = /* @__PURE__ */ new Set([
  "ask_question",
  "swarm_wait",
  "schedule",
  "manage_subagents",
  "wait_for_subagents"
]);
var UI_PROGRESS_TOOLS = /* @__PURE__ */ new Set(["update_focus", "update_steps"]);
var NETWORK_DISCONNECT_ERROR_RE = /broken pipe|stream (?:was )?interrupted|tls handshake timeout|oauth2\.googleapis\.com\/token[^\n]*eof|stream reading error|connection reset by peer|\beconnreset\b|context deadline exceeded|i\/o timeout|socket hang up|use of closed network connection|\b(?:http2|http\/2)[^\n]*(?:goaway|rst_stream)|(?:stream|connection|http|api|network|request|response|transport|proxy|tls|read|write|client|server)[^\n]*(?:unexpected eof|:\s*eof\b)/i;
function serializeErrorField(value) {
  if (typeof value === "string") return value;
  if (value === void 0 || value === null) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
function hasNetworkDisconnectError(error, content) {
  const errStr = serializeErrorField(error).trim();
  const hasMeaningfulError = errStr.length > 0 && errStr !== "{}" && errStr !== "[]";
  const target = hasMeaningfulError ? errStr : serializeErrorField(content);
  return target.length > 0 && NETWORK_DISCONNECT_ERROR_RE.test(target);
}
var PLAN_MODE_TOOLS = /* @__PURE__ */ new Set(["enter_plan_mode", "exit_plan_mode"]);
var PLAN_MODE_NOTICE_RE = /\[plan review(?: due)?\]|Plan mode is (?:on|off):/i;
var READONLY_SIMPLE_CMDS = /* @__PURE__ */ new Set([
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "ls",
  "tree",
  "wc",
  "head",
  "tail",
  "cat",
  "stat",
  "file",
  "get-childitem",
  "gci",
  "select-string",
  "sls",
  "get-content",
  "gc",
  "test-path"
]);
var NULL_REDIRECT_TARGET_RE = /^(?:\/dev\/null|nul|\$null)$/i;
var BENIGN_GLUE_CMDS = /* @__PURE__ */ new Set([
  "cd",
  "true",
  ":",
  "echo",
  "printf",
  "pwd",
  "sort",
  "uniq",
  "cut",
  "tr",
  "nl",
  "column",
  "rev",
  "paste",
  "fold",
  "basename",
  "dirname",
  "less",
  "more"
]);
var FIND_MUTATING_ARGS = /* @__PURE__ */ new Set([
  "-delete",
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fls"
]);
var FD_MUTATING_ARGS = /* @__PURE__ */ new Set(["-x", "--exec", "-X", "--exec-batch"]);
var GIT_GLOBAL_VALUE_FLAGS = /* @__PURE__ */ new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env"
]);
var GIT_GLOBAL_BOOL_FLAGS = /* @__PURE__ */ new Set([
  "--no-pager",
  "-P",
  "--paginate",
  "-p",
  "--bare",
  "--no-replace-objects",
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
  "--no-optional-locks"
]);
var GIT_ALWAYS_READONLY_SUBCMDS = /* @__PURE__ */ new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "ls-files",
  "grep",
  "blame",
  "shortlog",
  "describe",
  "ls-tree",
  "cat-file",
  "rev-list",
  "show-ref",
  "for-each-ref",
  "name-rev",
  "merge-base",
  "check-ignore"
]);
var GIT_BRANCH_VALUE_FLAGS = /* @__PURE__ */ new Set([
  "--contains",
  "--no-contains",
  "--merged",
  "--no-merged",
  "--points-at",
  "--sort",
  "--format"
]);
var KNOWN_SYSTEM_BIN_PREFIXES = [
  "/bin/",
  "/usr/bin/",
  "/usr/local/bin/",
  "/opt/homebrew/bin/"
];
var AGY_FAST_TOOL_RE = /(?:^|[_:./-])(batch_search|apply_edits|read_slices|quick_outline|run_checks)$/;
function parseTimeMs(iso) {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}
function unwrapJsonString(val) {
  if (typeof val !== "string") return "";
  const trimmed = val.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
    }
  }
  if (trimmed.startsWith('"') && /<truncated \d+ bytes>/.test(trimmed)) {
    let inner = trimmed.slice(1);
    if (inner.endsWith('"')) inner = inner.slice(0, -1);
    const withoutMarkers = inner.replace(/\r?\n?<truncated \d+ bytes>\r?\n?/g, " ");
    return withoutMarkers.replace(
      /\\(?:u([0-9a-fA-F]{4})|(["\\/bfnrt]))/g,
      (_m, hex, ch) => {
        if (hex !== void 0) {
          return String.fromCharCode(Number.parseInt(hex, 16));
        }
        switch (ch) {
          case "n":
            return "\n";
          case "r":
            return "\r";
          case "t":
            return "	";
          case "b":
            return "\b";
          case "f":
            return "\f";
          default:
            return ch ?? "";
        }
      }
    );
  }
  return val;
}
function getCallArgs(call) {
  const raw = call.args ?? call.arguments;
  if (!raw) return void 0;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      return void 0;
    }
    return void 0;
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return raw;
  }
  return void 0;
}
function getCommandString(args) {
  if (!args) return "";
  const val = args.CommandLine ?? args.commandLine ?? args.command ?? args.cmd ?? "";
  return unwrapJsonString(val);
}
function getTargetPath(args) {
  if (!args) return "";
  const val = args.Path ?? args.path ?? args.TargetFile ?? args.targetFile ?? args.file_path ?? args.filePath ?? "";
  return unwrapJsonString(val);
}
function parseSafeShellSegments(cmd) {
  const segments = [];
  let current = [];
  const len = cmd.length;
  let i = 0;
  const pushSegment = () => {
    if (current.length > 0) {
      segments.push(current);
      current = [];
    }
  };
  const readWord = () => {
    let value = "";
    let quoted = false;
    let hasChars = false;
    let isEnvAssign = false;
    while (i < len) {
      const ch = cmd[i];
      if (ch === "'") {
        quoted = true;
        hasChars = true;
        i += 1;
        while (i < len && cmd[i] !== "'") {
          value += cmd[i];
          i += 1;
        }
        if (i < len) i += 1;
        continue;
      }
      if (ch === '"') {
        quoted = true;
        hasChars = true;
        i += 1;
        while (i < len && cmd[i] !== '"') {
          const inner = cmd[i];
          if (inner === "\\" && i + 1 < len) {
            const nxt = cmd[i + 1];
            if (nxt === "\n") {
              i += 2;
              continue;
            }
            if (nxt === '"' || nxt === "\\" || nxt === "$" || nxt === "`") {
              value += nxt;
              i += 2;
              continue;
            }
          }
          if (inner === "`" || inner === "$" && cmd[i + 1] === "(") {
            return null;
          }
          value += inner;
          i += 1;
        }
        if (i < len) i += 1;
        continue;
      }
      if (ch === "\\") {
        if (i + 1 < len) {
          const nxt = cmd[i + 1];
          if (nxt === "\n") {
            i += 2;
            continue;
          }
          if (nxt === "\r" && cmd[i + 2] === "\n") {
            i += 3;
            continue;
          }
          value += nxt;
          hasChars = true;
          i += 2;
          continue;
        }
        value += ch;
        hasChars = true;
        i += 1;
        continue;
      }
      if (ch === "`" || ch === "$" && cmd[i + 1] === "(") {
        return null;
      }
      if (ch === " " || ch === "	" || ch === "\r" || ch === "\n" || ch === "|" || ch === "&" || ch === ";" || ch === "<" || ch === ">" || ch === "(" || ch === ")") {
        break;
      }
      if (ch === "=" && !quoted && !isEnvAssign && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
        isEnvAssign = true;
      }
      value += ch;
      hasChars = true;
      i += 1;
    }
    return hasChars ? { value, quoted, isEnvAssign } : { value: "", quoted: false, isEnvAssign: false };
  };
  while (i < len) {
    const ch = cmd[i];
    if (ch === " " || ch === "	") {
      i += 1;
      continue;
    }
    if (ch === "\\" && (cmd[i + 1] === "\n" || cmd[i + 1] === "\r" && cmd[i + 2] === "\n")) {
      i += cmd[i + 1] === "\r" ? 3 : 2;
      continue;
    }
    if (ch === "#") {
      while (i < len && cmd[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "\n" || ch === "\r" || ch === ";") {
      pushSegment();
      i += 1;
      continue;
    }
    if (ch === "|") {
      pushSegment();
      i += cmd[i + 1] === "|" ? 2 : 1;
      continue;
    }
    if (ch === "&") {
      if (cmd[i + 1] === "&") {
        pushSegment();
        i += 2;
        continue;
      }
      if (cmd[i + 1] === ">") {
        i += cmd[i + 2] === ">" ? 3 : 2;
        while (i < len && (cmd[i] === " " || cmd[i] === "	")) i += 1;
        const target = readWord();
        if (!target || !NULL_REDIRECT_TARGET_RE.test(target.value)) return null;
        continue;
      }
      return null;
    }
    if (ch === "(" || ch === ")") {
      return null;
    }
    let savedPos = i;
    let hasFdPrefix = false;
    while (i < len && cmd[i] >= "0" && cmd[i] <= "9") {
      i += 1;
      hasFdPrefix = true;
    }
    if (hasFdPrefix && (cmd[i] === ">" || cmd[i] === "<")) {
    } else {
      i = savedPos;
    }
    const op = cmd[i];
    if (op === ">") {
      i += 1;
      if (cmd[i] === "&") {
        i += 1;
        while (i < len && (cmd[i] === " " || cmd[i] === "	")) i += 1;
        const target2 = readWord();
        if (!target2 || !/^(?:\d+|-)$/.test(target2.value)) return null;
        continue;
      }
      if (cmd[i] === ">" || cmd[i] === "|") i += 1;
      while (i < len && (cmd[i] === " " || cmd[i] === "	")) i += 1;
      const target = readWord();
      if (!target || !NULL_REDIRECT_TARGET_RE.test(target.value)) return null;
      continue;
    }
    if (op === "<") {
      if (cmd[i + 1] === "<") {
        if (cmd[i + 2] === "<") {
          i += 3;
          while (i < len && (cmd[i] === " " || cmd[i] === "	")) i += 1;
          const word = readWord();
          if (!word) return null;
          continue;
        }
        return null;
      }
      if (cmd[i + 1] === ">") {
        return null;
      }
      i += 1;
      if (cmd[i] === "&") i += 1;
      while (i < len && (cmd[i] === " " || cmd[i] === "	")) i += 1;
      const target = readWord();
      if (!target) return null;
      continue;
    }
    const tok = readWord();
    if (!tok) return null;
    if (tok.value.length > 0 || tok.quoted) {
      current.push(tok);
    }
  }
  pushSegment();
  return segments;
}
function normalizeCommandName(raw) {
  for (const prefix of KNOWN_SYSTEM_BIN_PREFIXES) {
    if (raw.startsWith(prefix)) {
      const rest = raw.slice(prefix.length);
      if (rest && !rest.includes("/")) return rest;
    }
  }
  return raw;
}
function isSedMutating(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") break;
    if (a === "--in-place" || a.startsWith("--in-place=")) return true;
    if (a === "-e" || a === "-f" || a === "--expression" || a === "--file") {
      i += 1;
      continue;
    }
    if (a.startsWith("-") && !a.startsWith("--") && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        const flag = a[j];
        if (flag === "e" || flag === "f") break;
        if (flag === "i") return true;
      }
    }
  }
  return false;
}
function isAwkMutating(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") break;
    if (a === "-i" && args[i + 1] === "inplace") return true;
    if (a === "-iinplace" || a === "--include=inplace") return true;
    if (a === "--include" && args[i + 1] === "inplace") return true;
  }
  return false;
}
function isReadonlyGitBranch(args) {
  let explicitList = false;
  let positionalCount = 0;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      positionalCount += args.length - i - 1;
      break;
    }
    if (a === "--list") {
      explicitList = true;
      continue;
    }
    if (a === "--delete" || a === "--move" || a === "--copy" || a === "--force" || a === "--unset-upstream" || a === "--edit-description" || a === "--create-reflog" || a === "--track" || a === "--no-track" || a === "--set-upstream-to" || a.startsWith("--set-upstream-to=")) {
      return false;
    }
    if (GIT_BRANCH_VALUE_FLAGS.has(a)) {
      if (a === "--contains" || a === "--no-contains" || a === "--merged" || a === "--no-merged" || a === "--points-at") {
        explicitList = true;
      }
      if (args[i + 1] && !args[i + 1].startsWith("-")) {
        i += 1;
      }
      continue;
    }
    if (a.startsWith("--")) {
      const flagName = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
      if (flagName === "--contains" || flagName === "--no-contains" || flagName === "--merged" || flagName === "--no-merged" || flagName === "--points-at") {
        explicitList = true;
      }
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      if (/[dDmMcCfu]/.test(a.slice(1))) return false;
      if (a.slice(1).includes("l")) explicitList = true;
      continue;
    }
    positionalCount += 1;
  }
  return explicitList || positionalCount === 0;
}
function isReadonlyGitRemote(args) {
  for (const a of args) {
    if (a === "-v" || a === "--verbose") continue;
    if (a === "show" || a === "get-url") return true;
    return false;
  }
  return true;
}
function isReadonlyGitTag(args) {
  let explicitList = false;
  let positionalCount = 0;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      positionalCount += args.length - i - 1;
      break;
    }
    if (a === "-l" || a === "--list" || a === "--verify") {
      explicitList = true;
      continue;
    }
    if (a === "--delete" || a === "--annotate" || a === "--sign" || a === "--force" || a === "--message" || a.startsWith("--message=") || a === "--file" || a.startsWith("--file=") || a === "--local-user" || a.startsWith("--local-user=")) {
      return false;
    }
    if (GIT_BRANCH_VALUE_FLAGS.has(a)) {
      if (a === "--contains" || a === "--no-contains" || a === "--merged" || a === "--no-merged" || a === "--points-at") {
        explicitList = true;
      }
      if (args[i + 1] && !args[i + 1].startsWith("-")) {
        i += 1;
      }
      continue;
    }
    if (a.startsWith("-") && !a.startsWith("--") && a.length > 1) {
      if (/^-n\d*$/.test(a)) {
        explicitList = true;
        continue;
      }
      if (/[dasufmF]/.test(a.slice(1))) return false;
      if (/[lv]/.test(a.slice(1))) explicitList = true;
      continue;
    }
    if (a.startsWith("--")) {
      const flagName = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
      if (flagName === "--contains" || flagName === "--no-contains" || flagName === "--merged" || flagName === "--no-merged" || flagName === "--points-at") {
        explicitList = true;
      }
      continue;
    }
    positionalCount += 1;
  }
  return explicitList || positionalCount === 0;
}
function isReadonlyGit(args) {
  let idx = 0;
  while (idx < args.length) {
    const a = args[idx];
    if (!a.startsWith("-")) break;
    if (GIT_GLOBAL_BOOL_FLAGS.has(a)) {
      idx += 1;
      continue;
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(a)) {
      idx += 2;
      continue;
    }
    if (a.startsWith("-C") && a.length > 2 || a.startsWith("-c") && a.length > 2 || a.startsWith("--git-dir=") || a.startsWith("--work-tree=") || a.startsWith("--namespace=") || a.startsWith("--super-prefix=") || a.startsWith("--config-env=")) {
      idx += 1;
      continue;
    }
    return false;
  }
  const subcmd = args[idx];
  if (!subcmd) return false;
  const subArgs = args.slice(idx + 1);
  if (GIT_ALWAYS_READONLY_SUBCMDS.has(subcmd)) {
    if (subArgs.some((a) => a === "--output" || a.startsWith("--output="))) {
      return false;
    }
    return true;
  }
  if (subcmd === "branch") return isReadonlyGitBranch(subArgs);
  if (subcmd === "remote") return isReadonlyGitRemote(subArgs);
  if (subcmd === "tag") return isReadonlyGitTag(subArgs);
  return false;
}
function classifyShellSegment(tokens) {
  let idx = 0;
  while (idx < tokens.length && tokens[idx].isEnvAssign) {
    idx += 1;
  }
  if (idx >= tokens.length) return "benign_glue";
  if (normalizeCommandName(tokens[idx].value) === "env") {
    idx += 1;
    while (idx < tokens.length) {
      const t = tokens[idx];
      if (t.value === "--") {
        idx += 1;
        break;
      }
      if (t.value === "-i") {
        idx += 1;
        continue;
      }
      if (t.value === "-u" && idx + 1 < tokens.length) {
        idx += 2;
        continue;
      }
      if (t.isEnvAssign) {
        idx += 1;
        continue;
      }
      if (t.value.startsWith("-")) return "other";
      break;
    }
    if (idx >= tokens.length) return "other";
  }
  const cmdName = normalizeCommandName(tokens[idx].value);
  const lowerCmd = cmdName.toLowerCase();
  const args = tokens.slice(idx + 1).map((t) => t.value);
  if (READONLY_SIMPLE_CMDS.has(cmdName) || READONLY_SIMPLE_CMDS.has(lowerCmd)) {
    return "readonly_search";
  }
  if (cmdName === "find") {
    return args.some((a) => FIND_MUTATING_ARGS.has(a)) ? "other" : "readonly_search";
  }
  if (cmdName === "fd") {
    return args.some(
      (a) => FD_MUTATING_ARGS.has(a) || a.startsWith("--exec=") || a.startsWith("--exec-batch=")
    ) ? "other" : "readonly_search";
  }
  if (cmdName === "sed") {
    return isSedMutating(args) ? "other" : "readonly_search";
  }
  if (cmdName === "awk" || cmdName === "gawk") {
    return isAwkMutating(args) ? "other" : "readonly_search";
  }
  if (cmdName === "git") {
    return isReadonlyGit(args) ? "readonly_search" : "other";
  }
  if (BENIGN_GLUE_CMDS.has(cmdName)) {
    return "benign_glue";
  }
  return "other";
}
function isReadonlySearchShell(cmd) {
  if (!cmd.trim()) return false;
  const segments = parseSafeShellSegments(cmd);
  if (!segments || segments.length === 0) return false;
  let hasReadonlySearch = false;
  for (const seg of segments) {
    const kind = classifyShellSegment(seg);
    if (kind === "other") return false;
    if (kind === "readonly_search") hasReadonlySearch = true;
  }
  return hasReadonlySearch;
}
function parseTranscriptJsonlLine(rawLine) {
  const trimmed = rawLine.trim();
  if (!trimmed) return { kind: "empty" };
  try {
    const parsed = JSON.parse(trimmed);
    if (isPlainRecord(parsed)) {
      return { kind: "step", step: parsed };
    }
    return { kind: "malformed" };
  } catch {
    return { kind: "malformed" };
  }
}
async function parseTranscriptJsonlFileDetailed(filePath) {
  const steps = [];
  let malformedLines = 0;
  const stream = createReadStream(filePath, { encoding: "utf8" });
  const rl = readline.createInterface({
    input: stream,
    crlfDelay: Infinity
  });
  try {
    for await (const line of rl) {
      const res = parseTranscriptJsonlLine(line);
      if (res.kind === "step") {
        steps.push(res.step);
      } else if (res.kind === "malformed") {
        malformedLines++;
      }
    }
  } finally {
    stream.on("error", () => {
    });
    rl.close();
    stream.destroy();
  }
  return { steps, malformedLines };
}
var AGY_FAST_CLI_ALIAS_MAP = {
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
function splitUnquotedShellSegments(cmd) {
  const out = [];
  let start = 0;
  let quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < cmd.length) {
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "\\" && i + 1 < cmd.length) {
      i += 1;
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "|" || ch === "&") {
      if (ch === "&" && (cmd[i + 1] === ">" || i > 0 && (cmd[i - 1] === ">" || cmd[i - 1] === "<"))) {
        continue;
      }
      out.push(cmd.slice(start, i));
      if ((ch === "|" || ch === "&") && cmd[i + 1] === ch) i += 1;
      start = i + 1;
    }
  }
  out.push(cmd.slice(start));
  return out;
}
function tokenizeCliSegment(seg) {
  const tokens = [];
  let i = 0;
  const len = seg.length;
  while (i < len) {
    while (i < len && (seg[i] === " " || seg[i] === "	" || seg[i] === "\r" || seg[i] === "\n")) {
      i++;
    }
    if (i >= len) break;
    const startsQuoted = seg[i] === "'" || seg[i] === '"';
    let value = "";
    while (i < len) {
      const ch = seg[i];
      if (ch === " " || ch === "	" || ch === "\r" || ch === "\n") break;
      if (ch === "'") {
        i++;
        while (i < len && seg[i] !== "'") {
          value += seg[i];
          i++;
        }
        if (i < len && seg[i] === "'") i++;
        continue;
      }
      if (ch === '"') {
        i++;
        while (i < len && seg[i] !== '"') {
          if (seg[i] === "\\" && i + 1 < len && (seg[i + 1] === '"' || seg[i + 1] === "\\")) {
            value += seg[i + 1];
            i += 2;
            continue;
          }
          value += seg[i];
          i++;
        }
        if (i < len && seg[i] === '"') i++;
        continue;
      }
      if (ch === "\\" && i + 1 < len && (seg[i + 1] === " " || seg[i + 1] === "	" || seg[i + 1] === '"' || seg[i + 1] === "'" || seg[i + 1] === "\\")) {
        value += seg[i + 1];
        i += 2;
        continue;
      }
      value += ch;
      i++;
    }
    tokens.push({ value, startsQuoted });
  }
  return tokens;
}
function baseNameAnySep(p) {
  const lastSlash = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return lastSlash >= 0 ? p.slice(lastSlash + 1) : p;
}
function stripBinExt(name) {
  return name.replace(/\.(?:exe|cmd|bat|ps1)$/i, "");
}
var BARE_REDIRECT_OP_RE = /^(?:\d*(?:>>?|<<-?|<>|<<<|[<>]&)|&>>?)$/;
var ANY_REDIRECT_TOKEN_RE = /^(?:\d*[<>]|&>)/;
var ENV_ASSIGN_TOKEN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
function stripShellRedirections(tokens) {
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok.startsQuoted && ANY_REDIRECT_TOKEN_RE.test(tok.value)) {
      if (BARE_REDIRECT_OP_RE.test(tok.value)) {
        i += 1;
      }
      continue;
    }
    out.push(tok.value);
  }
  return out;
}
function parseAgyFastCliSegment(seg) {
  if (!seg.includes("--cli")) return null;
  const tokens = tokenizeCliSegment(seg);
  if (tokens.length < 3) return null;
  let idx = 0;
  while (idx < tokens.length) {
    const t = tokens[idx];
    if (!t.startsQuoted && ENV_ASSIGN_TOKEN_RE.test(t.value)) {
      idx++;
      continue;
    }
    if (!t.startsQuoted && t.value === "env") {
      idx++;
      while (idx < tokens.length && !tokens[idx].startsQuoted && tokens[idx].value.startsWith("-")) {
        const flag = tokens[idx].value;
        if (flag === "-u" || flag === "--unset" || flag === "-C" || flag === "--chdir") {
          idx += 2;
        } else {
          idx++;
        }
      }
      continue;
    }
    break;
  }
  if (idx >= tokens.length) return null;
  let binBase = stripBinExt(baseNameAnySep(tokens[idx].value)).toLowerCase();
  if (binBase === "npx") {
    idx++;
    while (idx < tokens.length) {
      const flag = tokens[idx].value;
      if (flag === "-p" || flag === "--package") {
        idx += 2;
        continue;
      }
      if (flag.startsWith("-")) {
        idx++;
        continue;
      }
      break;
    }
    if (idx >= tokens.length) return null;
    binBase = stripBinExt(baseNameAnySep(tokens[idx].value)).toLowerCase();
  }
  let cliFlagIdx = -1;
  if (binBase === "node") {
    idx++;
    while (idx < tokens.length && tokens[idx].value.startsWith("--")) {
      idx++;
    }
    if (idx >= tokens.length) return null;
    const scriptBase = baseNameAnySep(tokens[idx].value).toLowerCase();
    if (scriptBase === "mcp-server.mjs") {
      cliFlagIdx = idx + 1;
    } else if (scriptBase === "install.mjs" && tokens[idx + 1]?.value === "mcp") {
      cliFlagIdx = idx + 2;
    } else {
      return null;
    }
  } else if (binBase === "agy-fast-mcp") {
    cliFlagIdx = idx + 1;
  } else if (binBase === "agy-fast" && tokens[idx + 1]?.value === "mcp") {
    cliFlagIdx = idx + 2;
  } else {
    return null;
  }
  if (tokens[cliFlagIdx]?.value !== "--cli") return null;
  const subcmd = tokens[cliFlagIdx + 1]?.value;
  if (!subcmd) return null;
  const canonical = AGY_FAST_CLI_ALIAS_MAP[subcmd.toLowerCase()];
  if (!canonical) return null;
  return {
    tool: canonical,
    args: stripShellRedirections(tokens.slice(cliFlagIdx + 2))
  };
}
function extractAgyFastCliInvocation(cmd) {
  if (!cmd || !cmd.includes("--cli")) return null;
  for (const seg of splitUnquotedShellSegments(cmd)) {
    const inv = parseAgyFastCliSegment(seg);
    if (inv) return inv;
  }
  return null;
}
function extractAgyFastCliToolName(cmd) {
  return extractAgyFastCliInvocation(cmd)?.tool ?? null;
}
function extractAgyFastToolName(call) {
  const name = call.name ?? "";
  if (name === "call_mcp_tool") {
    const callArgs = getCallArgs(call);
    const serverName = unwrapJsonString(
      callArgs?.ServerName ?? callArgs?.serverName ?? callArgs?.server_name ?? ""
    );
    const toolName = unwrapJsonString(
      callArgs?.ToolName ?? callArgs?.toolName ?? callArgs?.tool_name ?? ""
    );
    const isFastServer = !serverName || /(?:^|[_:/-])fast$/i.test(serverName) || /agy-fast/i.test(serverName);
    const m2 = isFastServer ? AGY_FAST_TOOL_RE.exec(toolName) : null;
    return m2?.[1] ?? null;
  }
  if (name === "run_command") {
    return extractAgyFastCliToolName(getCommandString(getCallArgs(call)));
  }
  const m = AGY_FAST_TOOL_RE.exec(name);
  return m?.[1] ?? null;
}
function sessionHasStartupSnapshot(steps) {
  const identitySteps = fullSessionStepsMap.get(steps) ?? steps;
  for (const step of identitySteps) {
    if (typeof step.content !== "string") continue;
    if (!step.content.includes("[agy-fast startup snapshot]")) continue;
    if (step.type === "SYSTEM_MESSAGE") return true;
    if (step.type === "USER_INPUT" && step.content.includes("SessionStart")) {
      return true;
    }
  }
  return false;
}
function isPlainRecord(val) {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}
function extractAgyFastInnerArgs(call) {
  const outer = getCallArgs(call);
  if (!outer) return null;
  if ((call.name ?? "") !== "call_mcp_tool") return outer;
  let inner = outer.Arguments ?? outer.arguments;
  for (let i = 0; i < 2 && typeof inner === "string"; i++) {
    try {
      inner = JSON.parse(inner);
    } catch {
      break;
    }
  }
  return isPlainRecord(inner) ? inner : null;
}
function maybeParseJsonValue(val) {
  let cur = val;
  for (let i = 0; i < 2 && typeof cur === "string"; i++) {
    const trimmed = cur.trim();
    if (trimmed.startsWith("[") || trimmed.startsWith("{") || trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"') || trimmed === "true" || trimmed === "false" || trimmed === "null") {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed === cur) break;
        cur = parsed;
        continue;
      } catch {
        return cur;
      }
    }
    break;
  }
  return cur;
}
function countLineRangeSpecOps(spec) {
  const trimmed = spec.trim();
  if (!trimmed) return 0;
  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon <= 0) return 1;
  const rangePart = trimmed.slice(lastColon + 1).trim();
  if (!/^L?\d+/i.test(rangePart)) return 1;
  const parts = rangePart.split(",").filter((p) => p.trim().length > 0);
  return Math.max(1, parts.length);
}
function isCliSymbolShorthand(spec) {
  const trimmed = spec.trim();
  return trimmed.includes("::") || trimmed.includes("#") && !/:\d+(?:-\d+)?(?:\s*,\s*\d+(?:-\d+)?)*$/.test(trimmed);
}
function countSymbolSpecOps(spec) {
  const trimmed = spec.trim();
  if (!trimmed) return 0;
  const split = splitSymbolShorthandSpec(trimmed);
  if (!split) return 1;
  const parts = split.namesPart.split(",").filter((p) => p.trim().length > 0);
  return Math.max(1, parts.length);
}
function countApplyEditsOps(inner, cliVerify) {
  const eds = maybeParseJsonValue(inner.edits);
  let editOps = 0;
  if (Array.isArray(eds)) {
    for (const item of eds) {
      if (!isPlainRecord(item)) return 1;
      const hunks = maybeParseJsonValue(item.hunks);
      editOps += Array.isArray(hunks) && hunks.length > 0 ? hunks.length : 1;
    }
  }
  if (editOps === 0) return 1;
  const dryRun = maybeParseJsonValue(inner.dryRun) === true;
  const rawVerify = cliVerify !== void 0 ? cliVerify : maybeParseJsonValue(inner.verify);
  const verifyStr = typeof rawVerify === "string" ? unwrapJsonString(rawVerify).trim() : "";
  return editOps + (!dryRun && verifyStr.length > 0 ? 1 : 0);
}
function countReadSlicesOps(inner) {
  let ops = 0;
  const outlines = maybeParseJsonValue(inner.outlines);
  if (Array.isArray(outlines)) {
    for (const item of outlines) {
      if (typeof item === "string" && item.trim().length > 0) ops += 1;
    }
  } else if (typeof outlines === "string" && outlines.trim().length > 0) {
    ops += 1;
  }
  const slices = maybeParseJsonValue(inner.slices);
  if (Array.isArray(slices)) {
    for (const item of slices) {
      if (typeof item === "string") {
        ops += countLineRangeSpecOps(item);
      } else if (isPlainRecord(item)) {
        const ranges = maybeParseJsonValue(item.ranges);
        ops += Array.isArray(ranges) && ranges.length > 0 ? ranges.length : 1;
      }
    }
  }
  const lineRanges = maybeParseJsonValue(inner.lineRanges);
  if (Array.isArray(lineRanges)) {
    for (const item of lineRanges) {
      if (typeof item === "string") ops += countLineRangeSpecOps(item);
    }
  } else if (typeof lineRanges === "string" && lineRanges.trim().length > 0) {
    ops += countLineRangeSpecOps(lineRanges);
  }
  const symbols = maybeParseJsonValue(inner.symbols);
  if (Array.isArray(symbols)) {
    for (const item of symbols) {
      if (typeof item === "string") {
        ops += countSymbolSpecOps(item);
      } else if (isPlainRecord(item)) {
        const names = maybeParseJsonValue(item.names);
        if (Array.isArray(names) && names.length > 0) {
          ops += names.length;
        } else if (typeof names === "string" && names.trim().length > 0) {
          ops += 1;
        } else {
          ops += 1;
        }
      }
    }
  } else if (typeof symbols === "string" && symbols.trim().length > 0) {
    ops += countSymbolSpecOps(symbols);
  }
  return Math.max(1, ops);
}
function countMcpLogicalOps(fastTool, inner, corrupted) {
  if (corrupted || !inner) return 1;
  if (fastTool === "batch_search") {
    const qs = maybeParseJsonValue(inner.queries);
    return Array.isArray(qs) && qs.length > 0 ? qs.length : 1;
  }
  if (fastTool === "apply_edits") {
    return countApplyEditsOps(inner);
  }
  if (fastTool === "quick_outline") {
    const raw = inner.paths !== void 0 ? inner.paths : inner.outlines !== void 0 ? inner.outlines : inner.files;
    const paths = maybeParseJsonValue(raw);
    return Array.isArray(paths) && paths.length > 0 ? paths.length : 1;
  }
  if (fastTool === "read_slices") {
    return countReadSlicesOps(inner);
  }
  if (fastTool === "run_checks") {
    const cmds = maybeParseJsonValue(inner.commands);
    return Array.isArray(cmds) && cmds.length > 0 ? cmds.length : 1;
  }
  return 1;
}
var RUN_CHECKS_BUILD_TEST_RE = /(?:^|[\s;&|()])(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+|exec\s+)?(?:test|build|typecheck|lint|check|smoke|validate|verify|bench\w*|pack\w*)\b|(?:npx|pnpm\s+exec|bunx)\s+(?:tsc|vue-tsc|vitest|jest|mocha|eslint|biome|oxlint|prettier|tsx|playwright|cypress)\b|(?:tsc|vue-tsc|vitest|jest|mocha|pytest|mypy|ruff|eslint|biome|oxlint|flake8|mvn|gradle|\.\/gradlew|xcodebuild)\b|cargo\s+(?:test|check|build|clippy|fmt)\b|go\s+(?:test|build|vet)\b|swift\s+(?:build|test)\b|dotnet\s+(?:build|test)\b|node\s+(?:--test|--check)\b|make\s+(?:test|check|build)\b)/i;
function extractCommandTextList(cmds) {
  const out = [];
  for (const item of cmds) {
    const unwrapped = typeof item === "string" && item.trim().startsWith("{") ? maybeParseJsonValue(item) : item;
    if (typeof unwrapped === "string") {
      const trimmed = unwrapped.trim();
      if (trimmed) out.push(trimmed);
    } else if (isPlainRecord(unwrapped)) {
      const cmdVal = maybeParseJsonValue(unwrapped.command);
      if (typeof cmdVal === "string") {
        const trimmed = unwrapJsonString(cmdVal).trim();
        if (trimmed) out.push(trimmed);
      }
    }
  }
  return out;
}
function classifyRunChecksFullMode(isFullMode, commandStrings) {
  if (!isFullMode || commandStrings.length === 0) return "unknown";
  for (const cmd of commandStrings) {
    if (RUN_CHECKS_BUILD_TEST_RE.test(cmd)) return "build-test";
  }
  return "readonly-info";
}
function inspectMcpRunChecks(inner, corrupted) {
  if (!inner) {
    return {
      isFullMode: false,
      fullModeKind: "unknown",
      isSingleCommand: false,
      commandCount: null
    };
  }
  const modeVal = maybeParseJsonValue(inner.outputMode);
  const modeStr = typeof modeVal === "string" ? unwrapJsonString(modeVal).trim() : "";
  const isFullMode = modeStr === "full";
  if (corrupted) {
    return {
      isFullMode,
      fullModeKind: "unknown",
      isSingleCommand: false,
      commandCount: null
    };
  }
  const cmds = maybeParseJsonValue(inner.commands);
  if (Array.isArray(cmds) && cmds.length > 0) {
    const commandStrings = extractCommandTextList(cmds);
    return {
      isFullMode,
      fullModeKind: classifyRunChecksFullMode(isFullMode, commandStrings),
      isSingleCommand: cmds.length === 1,
      commandCount: cmds.length
    };
  }
  return {
    isFullMode,
    fullModeKind: "unknown",
    isSingleCommand: false,
    commandCount: null
  };
}
function splitLongFlag(raw, valueFlags) {
  if (raw.startsWith("--")) {
    const eq = raw.indexOf("=");
    if (eq > 2) {
      const candidate = raw.slice(0, eq);
      if (valueFlags.has(candidate)) {
        return { flag: candidate, inlineVal: raw.slice(eq + 1) };
      }
    }
  }
  return { flag: raw, inlineVal: void 0 };
}
function parseCliJsonInput(jsonRaw, jsonB64Raw) {
  if (jsonRaw !== void 0) {
    try {
      return JSON.parse(jsonRaw.replace(/^\uFEFF/, ""));
    } catch {
      return void 0;
    }
  }
  if (jsonB64Raw !== void 0) {
    const cleaned = jsonB64Raw.replace(/\s+/g, "");
    if (!cleaned || cleaned.length % 4 === 1 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(cleaned) || cleaned.includes("=") && cleaned.length % 4 !== 0) {
      return void 0;
    }
    const normalized = cleaned.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.length % 4 === 0 ? normalized : normalized + "=".repeat(4 - normalized.length % 4);
    try {
      const decoded = new TextDecoder("utf-8", { fatal: true }).decode(
        Buffer.from(padded, "base64")
      );
      return JSON.parse(decoded.replace(/^\uFEFF/, ""));
    } catch {
      return void 0;
    }
  }
  return void 0;
}
var CLI_CHECK_VALUE_FLAGS = /* @__PURE__ */ new Set([
  "--cwd",
  "--max-chars",
  "--json",
  "--json-b64",
  "--file",
  "--from-file",
  "--output-mode",
  "--concurrency",
  "--timeout"
]);
function inspectCliRunChecks(args) {
  let cliOutputMode;
  let jsonRaw;
  let jsonB64Raw;
  const positionalCmds = [];
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i++) {
    const raw = args[i];
    if (afterDoubleDash) {
      positionalCmds.push(raw);
      continue;
    }
    if (raw === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (raw === "-h" || raw === "--help") {
      return {
        isFullMode: false,
        fullModeKind: "unknown",
        isSingleCommand: false,
        commandCount: null
      };
    }
    const { flag, inlineVal } = splitLongFlag(raw, CLI_CHECK_VALUE_FLAGS);
    const takeVal = () => {
      if (inlineVal !== void 0) return inlineVal;
      return args[++i];
    };
    if (flag === "--full") {
      cliOutputMode = "full";
      continue;
    }
    if (flag === "--compact") {
      cliOutputMode = "compact";
      continue;
    }
    if (flag === "--output-mode") {
      const val = takeVal()?.trim().toLowerCase();
      if (val === "full" || val === "compact") cliOutputMode = val;
      continue;
    }
    if (flag === "--json") {
      jsonRaw = takeVal();
      continue;
    }
    if (flag === "--json-b64") {
      jsonB64Raw = takeVal();
      continue;
    }
    if (CLI_CHECK_VALUE_FLAGS.has(flag)) {
      takeVal();
      continue;
    }
    if (flag === "--stdin" || flag.startsWith("-")) {
      continue;
    }
    positionalCmds.push(raw);
  }
  let jsonOutputMode;
  let jsonCmdCount = null;
  let jsonCmdStrings = [];
  const parsed = parseCliJsonInput(jsonRaw, jsonB64Raw);
  if (parsed !== void 0) {
    if (Array.isArray(parsed) && parsed.every((c) => typeof c === "string" || isPlainRecord(c))) {
      jsonCmdCount = parsed.length;
      jsonCmdStrings = extractCommandTextList(parsed);
    } else if (isPlainRecord(parsed)) {
      const modeVal = maybeParseJsonValue(parsed.outputMode);
      const modeStr = typeof modeVal === "string" ? unwrapJsonString(modeVal).trim().toLowerCase() : "";
      if (modeStr === "full" || modeStr === "compact") {
        jsonOutputMode = modeStr;
      }
      const cmds = maybeParseJsonValue(parsed.commands);
      if (Array.isArray(cmds) && cmds.every((c) => typeof c === "string" || isPlainRecord(c))) {
        jsonCmdCount = cmds.length;
        jsonCmdStrings = extractCommandTextList(cmds);
      }
    }
  }
  const effectiveMode = cliOutputMode ?? jsonOutputMode ?? "compact";
  const isFullMode = effectiveMode === "full";
  const commandStrings = jsonCmdCount !== null ? jsonCmdStrings : positionalCmds;
  const commandCount = jsonCmdCount !== null ? jsonCmdCount : positionalCmds.length > 0 ? positionalCmds.length : null;
  return {
    isFullMode,
    fullModeKind: classifyRunChecksFullMode(isFullMode, commandStrings),
    isSingleCommand: commandCount === 1,
    commandCount
  };
}
var CLI_SEARCH_QUERY_FLAGS = /* @__PURE__ */ new Set([
  "--text",
  "-t",
  "--regex",
  "-r",
  "--symbol",
  "-s",
  "--related",
  "--glob",
  "-g",
  "--fuzzy",
  "-f",
  "--git",
  "--pattern",
  "--query",
  "-q"
]);
var CLI_SEARCH_VALUE_FLAGS = /* @__PURE__ */ new Set([
  ...CLI_SEARCH_QUERY_FLAGS,
  "--cwd",
  "--max-chars",
  "--json",
  "--json-b64",
  "--file",
  "--from-file",
  "--type",
  "--path",
  "--paths",
  "-p",
  "--file-type",
  "--glob-filter",
  "--output-mode",
  "--sort-by",
  "--context",
  "-C",
  "--max-results"
]);
var CLI_EDIT_VALUE_FLAGS = /* @__PURE__ */ new Set([
  "--cwd",
  "--max-chars",
  "--json",
  "--json-b64",
  "--file",
  "--from-file",
  "--path",
  "--old",
  "--new",
  "--start-line",
  "--end-line",
  "--verify",
  "--verify-timeout",
  "--max-verify-chars"
]);
var CLI_SLICE_VALUE_FLAGS = /* @__PURE__ */ new Set([
  "--cwd",
  "--max-chars",
  "--json",
  "--json-b64",
  "--file",
  "--from-file",
  "--outline",
  "-o",
  "--symbol",
  "-s"
]);
var CLI_OUTLINE_VALUE_FLAGS = /* @__PURE__ */ new Set([
  "--cwd",
  "--max-chars",
  "--json",
  "--json-b64",
  "--file",
  "--from-file",
  "--mode"
]);
function countCliLogicalOps(inv, runChecksInfo) {
  const { tool, args } = inv;
  if (tool === "run_checks") {
    const info = runChecksInfo ?? inspectCliRunChecks(args);
    return info.commandCount !== null && info.commandCount > 0 ? info.commandCount : 1;
  }
  if (tool === "batch_search") {
    let queryCount = 0;
    let jsonRaw;
    let jsonB64Raw;
    let afterDoubleDash = false;
    for (let i = 0; i < args.length; i++) {
      const raw = args[i];
      if (afterDoubleDash) {
        queryCount++;
        continue;
      }
      if (raw === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (raw === "-h" || raw === "--help") return 1;
      const { flag, inlineVal } = splitLongFlag(raw, CLI_SEARCH_VALUE_FLAGS);
      const consumeVal = () => inlineVal !== void 0 ? inlineVal : args[++i];
      if (flag === "--json") {
        jsonRaw = consumeVal();
        continue;
      }
      if (flag === "--json-b64") {
        jsonB64Raw = consumeVal();
        continue;
      }
      if (CLI_SEARCH_QUERY_FLAGS.has(flag)) {
        consumeVal();
        queryCount++;
        continue;
      }
      if (CLI_SEARCH_VALUE_FLAGS.has(flag)) {
        consumeVal();
        continue;
      }
      if (flag.startsWith("-")) continue;
      queryCount++;
    }
    const parsedSearch = parseCliJsonInput(jsonRaw, jsonB64Raw);
    if (Array.isArray(parsedSearch) && parsedSearch.length > 0 && parsedSearch.every(isPlainRecord)) {
      return parsedSearch.length;
    }
    if (isPlainRecord(parsedSearch)) {
      const qs = maybeParseJsonValue(parsedSearch.queries);
      if (Array.isArray(qs) && qs.length > 0 && qs.every(isPlainRecord)) {
        return qs.length;
      }
    }
    return Math.max(1, queryCount);
  }
  if (tool === "quick_outline") {
    let pathCount = 0;
    let jsonRaw;
    let jsonB64Raw;
    let afterDoubleDash = false;
    for (let i = 0; i < args.length; i++) {
      const raw = args[i];
      if (afterDoubleDash) {
        pathCount++;
        continue;
      }
      if (raw === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (raw === "-h" || raw === "--help") return 1;
      const { flag, inlineVal } = splitLongFlag(raw, CLI_OUTLINE_VALUE_FLAGS);
      const consumeVal = () => inlineVal !== void 0 ? inlineVal : args[++i];
      if (flag === "--json") {
        jsonRaw = consumeVal();
        continue;
      }
      if (flag === "--json-b64") {
        jsonB64Raw = consumeVal();
        continue;
      }
      if (CLI_OUTLINE_VALUE_FLAGS.has(flag)) {
        consumeVal();
        continue;
      }
      if (flag.startsWith("-")) continue;
      pathCount++;
    }
    const parsedOutline = parseCliJsonInput(jsonRaw, jsonB64Raw);
    if (Array.isArray(parsedOutline) && parsedOutline.length > 0 && parsedOutline.every((p) => typeof p === "string")) {
      return parsedOutline.length;
    }
    if (isPlainRecord(parsedOutline)) {
      const ps = maybeParseJsonValue(parsedOutline.paths ?? parsedOutline.outlines ?? parsedOutline.files);
      if (Array.isArray(ps) && ps.length > 0 && ps.every((p) => typeof p === "string")) {
        return ps.length;
      }
    }
    return Math.max(1, pathCount);
  }
  if (tool === "read_slices") {
    let ops = 0;
    let jsonRaw;
    let jsonB64Raw;
    let afterDoubleDash = false;
    for (let i = 0; i < args.length; i++) {
      const raw = args[i];
      if (afterDoubleDash) {
        ops += isCliSymbolShorthand(raw) ? countSymbolSpecOps(raw) : countLineRangeSpecOps(raw);
        continue;
      }
      if (raw === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (raw === "-h" || raw === "--help") return 1;
      const { flag, inlineVal } = splitLongFlag(raw, CLI_SLICE_VALUE_FLAGS);
      const consumeVal = () => inlineVal !== void 0 ? inlineVal : args[++i];
      if (flag === "--json") {
        jsonRaw = consumeVal();
        continue;
      }
      if (flag === "--json-b64") {
        jsonB64Raw = consumeVal();
        continue;
      }
      if (flag === "--outline" || flag === "-o") {
        consumeVal();
        ops += 1;
        continue;
      }
      if (flag === "--symbol" || flag === "-s") {
        const val = consumeVal();
        ops += val !== void 0 ? countSymbolSpecOps(val) : 1;
        continue;
      }
      if (CLI_SLICE_VALUE_FLAGS.has(flag)) {
        consumeVal();
        continue;
      }
      if (flag.startsWith("-")) continue;
      ops += isCliSymbolShorthand(raw) ? countSymbolSpecOps(raw) : countLineRangeSpecOps(raw);
    }
    const parsedSlice = parseCliJsonInput(jsonRaw, jsonB64Raw);
    if (Array.isArray(parsedSlice) && parsedSlice.length > 0) {
      return parsedSlice.every((item) => typeof item === "string") ? countReadSlicesOps({ lineRanges: parsedSlice }) : countReadSlicesOps({ slices: parsedSlice });
    }
    if (isPlainRecord(parsedSlice)) {
      return countReadSlicesOps(parsedSlice);
    }
    return Math.max(1, ops);
  }
  if (tool === "apply_edits") {
    let jsonRaw;
    let jsonB64Raw;
    let cliVerify;
    let cliDryRun = false;
    let inlineHunkCount = 0;
    let afterDoubleDash = false;
    for (let i = 0; i < args.length; i++) {
      const raw = args[i];
      if (afterDoubleDash) continue;
      if (raw === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (raw === "-h" || raw === "--help") return 1;
      const { flag, inlineVal } = splitLongFlag(raw, CLI_EDIT_VALUE_FLAGS);
      const consumeVal = () => inlineVal !== void 0 ? inlineVal : args[++i];
      if (flag === "--json") {
        jsonRaw = consumeVal();
        continue;
      }
      if (flag === "--json-b64") {
        jsonB64Raw = consumeVal();
        continue;
      }
      if (flag === "--old") {
        consumeVal();
        inlineHunkCount += 1;
        continue;
      }
      if (flag === "--verify") {
        cliVerify = consumeVal();
        continue;
      }
      if (flag === "--dry-run") {
        cliDryRun = true;
        continue;
      }
      if (CLI_EDIT_VALUE_FLAGS.has(flag)) {
        consumeVal();
      }
    }
    const parsedEdit = parseCliJsonInput(jsonRaw, jsonB64Raw);
    if (Array.isArray(parsedEdit)) {
      return countApplyEditsOps(
        { edits: parsedEdit, ...cliDryRun ? { dryRun: true } : {} },
        cliVerify
      );
    }
    if (isPlainRecord(parsedEdit)) {
      return countApplyEditsOps(
        { ...parsedEdit, ...cliDryRun ? { dryRun: true } : {} },
        cliVerify
      );
    }
    return Math.max(1, inlineHunkCount) + (!cliDryRun && cliVerify && cliVerify.trim().length > 0 ? 1 : 0);
  }
  return 1;
}
function getCanonicalToolName(call) {
  const name = call.name ?? "";
  if (name === "run_command") {
    const cliTool = extractAgyFastCliToolName(getCommandString(getCallArgs(call)));
    return cliTool ? `agy-fast-cli:${cliTool}` : name;
  }
  if (name !== "call_mcp_tool") return name;
  const callArgs = getCallArgs(call);
  const serverName = unwrapJsonString(
    callArgs?.ServerName ?? callArgs?.serverName ?? callArgs?.server_name ?? ""
  );
  const toolName = unwrapJsonString(
    callArgs?.ToolName ?? callArgs?.toolName ?? callArgs?.tool_name ?? ""
  );
  if (toolName) {
    return serverName ? `call_mcp_tool:${serverName}/${toolName}` : `call_mcp_tool:${toolName}`;
  }
  return name;
}
function hasCorruptedAgyFastArgs(call, fastTool) {
  const inner = extractAgyFastInnerArgs(call);
  if (!inner) return false;
  if (fastTool === "apply_edits") {
    const eds = maybeParseJsonValue(inner.edits);
    if (typeof eds === "boolean" || eds === null) return true;
    if (Array.isArray(eds)) {
      if (eds.length === 0) return true;
      return eds.some((e) => {
        if (!isPlainRecord(e)) return true;
        if (e.hunks !== void 0) {
          const hunks = maybeParseJsonValue(e.hunks);
          if (!Array.isArray(hunks)) return true;
          if (hunks.some((h) => !isPlainRecord(h))) {
            return true;
          }
        }
        return false;
      });
    }
    return false;
  }
  if (fastTool === "batch_search") {
    const qs = maybeParseJsonValue(inner.queries);
    if (typeof qs === "boolean" || qs === null) return true;
    return Array.isArray(qs) && qs.some((q) => !isPlainRecord(q));
  }
  if (fastTool === "read_slices") {
    const outlines = maybeParseJsonValue(inner.outlines);
    if (typeof outlines === "boolean" || outlines === null) return true;
    if (Array.isArray(outlines) && outlines.some((p) => typeof p !== "string")) {
      return true;
    }
    const lineRanges = maybeParseJsonValue(inner.lineRanges);
    if (typeof lineRanges === "boolean" || lineRanges === null) return true;
    if (Array.isArray(lineRanges) && lineRanges.some((lr) => typeof lr !== "string" || lr.trim().length === 0)) {
      return true;
    }
    const slices = maybeParseJsonValue(inner.slices);
    if (typeof slices === "boolean" || slices === null) return true;
    if (Array.isArray(slices)) {
      return slices.some((s) => {
        if (typeof s === "string") return s.trim().length === 0;
        if (!isPlainRecord(s)) return true;
        if (s.ranges !== void 0) {
          const ranges = maybeParseJsonValue(s.ranges);
          if (!Array.isArray(ranges)) return true;
          if (ranges.some((r) => typeof r === "boolean" || r === null)) return true;
        }
        return false;
      });
    }
    return false;
  }
  if (fastTool === "quick_outline") {
    const raw = inner.paths !== void 0 ? inner.paths : inner.outlines !== void 0 ? inner.outlines : inner.files;
    const paths = maybeParseJsonValue(raw);
    if (typeof paths === "boolean" || paths === null) return true;
    return Array.isArray(paths) && paths.some((p) => typeof p !== "string");
  }
  if (fastTool === "run_checks") {
    const cmds = maybeParseJsonValue(inner.commands);
    if (typeof cmds === "boolean" || cmds === null) return true;
    return Array.isArray(cmds) && cmds.some((c) => typeof c !== "string" && !isPlainRecord(c));
  }
  return false;
}
var fullSessionStepsMap = /* @__PURE__ */ new WeakMap();
var SUBAGENT_MESSAGE_SENDER_RE = /\[Message\]\s[^\r\n]*\bsender=([^\s\]]+)/;
function classifySessionKind(steps) {
  const identitySteps = fullSessionStepsMap.get(steps) ?? steps;
  let hasUserRequest = false;
  let hasSwarmWorkerTool = false;
  let hasSubagentSignal = false;
  for (const step of identitySteps) {
    if (step.type === "USER_INPUT") {
      const text = typeof step.content === "string" ? step.content : "";
      const hasMedia = Array.isArray(step.media) && step.media.length > 0;
      if (text.includes("<USER_REQUEST>") || text.trim().length > 0 || hasMedia) {
        hasUserRequest = true;
      }
    }
    if (step.type === "SYSTEM_MESSAGE" && typeof step.content === "string") {
      const m = SUBAGENT_MESSAGE_SENDER_RE.exec(step.content);
      if (m?.[1] && !m[1].includes("/task-")) {
        hasSubagentSignal = true;
      }
    }
    if (step.type === "PLANNER_RESPONSE" && Array.isArray(step.tool_calls)) {
      for (const tc of step.tool_calls) {
        const n = tc.name ?? "";
        if (n === "read_board" || n === "post_message" || n === "swarm_wait") {
          hasSwarmWorkerTool = true;
        } else if (n === "send_message") {
          hasSubagentSignal = true;
        }
      }
    }
  }
  if (hasUserRequest) return "main";
  if (hasSwarmWorkerTool) return "swarm";
  if (hasSubagentSignal) return "subagent";
  return "main";
}
function sessionUsesAgyFast(steps) {
  for (const step of steps) {
    if (step.type !== "PLANNER_RESPONSE" || !Array.isArray(step.tool_calls)) {
      continue;
    }
    for (const call of step.tool_calls) {
      if (extractAgyFastToolName(call) !== null) return true;
    }
  }
  return false;
}
function filterStepsByTime(steps, sinceMs, untilMs) {
  if (sinceMs === void 0 && untilMs === void 0) return steps;
  const out = [];
  for (const step of steps) {
    const ms = parseTimeMs(step.created_at);
    if (ms === null) continue;
    if (sinceMs !== void 0 && ms < sinceMs) continue;
    if (untilMs !== void 0 && ms > untilMs) continue;
    out.push(step);
  }
  fullSessionStepsMap.set(out, fullSessionStepsMap.get(steps) ?? steps);
  return out;
}
var HOST_METADATA_PREFIX_RE = /^(?:(?:Created At|Completed At):[^\r\n]*(?:\r?\n|$)|\r?\n)+/;
var HOST_SPILL_FIRST_LINE_RE = /^(?:The output was large and was saved to:|(?:The (?:tool's |command's )?|Tool |Command )?output was truncated\b[^\r\n]*output\.txt)/i;
var HOST_SPILL_MULTILINE_HEAD_RE = /^(?:The (?:tool's |command's )?|Tool |Command )?output was truncated\b/i;
var AGY_BUDGET_TRUNCATED_RE = /(?:^|\n)\.\.\.\s*\[truncated:/;
var AGY_MAX_RESULTS_CAPPED_RE = /(?:^|\n)\.\.\.\s*\[truncated(?: at \d+|; showing )/;
var AGY_ERROR_HEAD_RE = /^(?:Encountered error in step execution|Error invalid tool call|Partial edit applied|Atomic edit aborted)\b/;
var AGY_VERIFY_FAILED_RE = /(?:^|\n)Verify \[(?:FAIL\b|TIMEOUT\b|ERROR\b)/;
function stripHostMetadataPrefix(resText) {
  return resText.replace(HOST_METADATA_PREFIX_RE, "");
}
function isHostSpillBody(body) {
  const headLines = body.split(/\r?\n/, 3);
  const firstLine = headLines[0] ?? "";
  if (HOST_SPILL_FIRST_LINE_RE.test(firstLine)) return true;
  if (HOST_SPILL_MULTILINE_HEAD_RE.test(firstLine) && headLines.join("\n").includes("output.txt")) {
    return true;
  }
  return false;
}
function getToolCallId(obj) {
  for (const val of [obj.tool_call_id, obj.call_id, obj.id]) {
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}
function pairToolCallResult(plannerStep, call, callIdx, totalCalls, genericSteps, genericById, genericByIndex, anyGenericHasToolCallId) {
  const callId = getToolCallId(call);
  if (callId !== null) {
    const byId = genericById.get(callId);
    if (byId) return byId;
    if (anyGenericHasToolCallId) return void 0;
  }
  const plannerIdx = plannerStep.step_index;
  if (typeof plannerIdx === "number" && Number.isInteger(plannerIdx)) {
    if (genericByIndex.size > 0) {
      return genericByIndex.get(plannerIdx + 1 + callIdx);
    }
    return void 0;
  }
  if (plannerIdx === void 0 && genericByIndex.size === 0 && genericSteps.length === totalCalls) {
    return genericSteps[callIdx];
  }
  return void 0;
}
function analyzeTranscriptSessions(sessions) {
  let validSessions = 0;
  let mainSessions = 0;
  let subagentSessions = 0;
  let sessionsWithAgyFast = 0;
  let sessionsWithSnapshot = 0;
  let llmTurns = 0;
  let toolTurns = 0;
  let singleToolTurns = 0;
  let totalToolCalls = 0;
  let totalLogicalOps = 0;
  let agyFastLogicalOps = 0;
  let consecutiveSingleChainsExtraTurns = 0;
  let activeTimeSec = 0;
  let llmTimeSec = 0;
  let streamWaitSec = 0;
  let toolExecTimeSec = 0;
  let totalOutputTokens = 0;
  let timedOutputTokens = 0;
  let editFileCalls = 0;
  let redundantSameTurnEditFileCalls = 0;
  let runCommandCalls = 0;
  let readonlySearchRunCommandCalls = 0;
  const agyFastToolCalls = {
    batch_search: 0,
    apply_edits: 0,
    read_slices: 0,
    quick_outline: 0,
    run_checks: 0
  };
  let agyEagerCalls = 0;
  let agyLazyCalls = 0;
  let agyCliCalls = 0;
  let runChecksFullModeCalls = 0;
  let runChecksFullModeBuildTestCalls = 0;
  let runChecksFullModeReadonlyCalls = 0;
  let runChecksSingleCommandCalls = 0;
  let mcpSpillCalls = 0;
  let agyTruncatedCalls = 0;
  let agyMaxResultsCappedCalls = 0;
  let agyErrorCalls = 0;
  let agyVerifyFailedCalls = 0;
  let agyUnpairedResultCalls = 0;
  let agyCorruptedArgCalls = 0;
  let agyCorruptedArgWastedSec = 0;
  let agyCorruptedArgWastedOutTokens = 0;
  let swarmWorkerSessions = 0;
  let swarmWorkerSessionsWithAgyFast = 0;
  let multiMcpTurns = 0;
  let multiSameMcpTurns = 0;
  let multiDiffMcpTurns = 0;
  let multiRunCommandTurns = 0;
  let mediaLoadedCount = 0;
  let userMediaCount = 0;
  let toolMediaCount = 0;
  let multimodalHighCtxTurns = 0;
  let multimodalHighCtxUserOnlyTurns = 0;
  let multimodalHighCtxToolTurns = 0;
  let contextSum = 0;
  let contextCount = 0;
  const firstTurnContextSamples = [];
  let over150kCount = 0;
  let over300kCount = 0;
  let thinkingMeasuredTurns = 0;
  let emptyThinkingSummaryTurns = 0;
  let emptySummaryWithHidden200Turns = 0;
  const estimatedThinkingSamples = [];
  let soloUiProgressTurns = 0;
  let cacheHitSum = 0;
  let cacheHitCount = 0;
  let turnGapsTotal = 0;
  let turnGapsOver60s = 0;
  let longSse60sTurns = 0;
  let longSse120sTurns = 0;
  let networkErrorCount = 0;
  const cacheMissAttribution = {
    total: 0,
    planModeSwitch: 0,
    modelSwitch: 0,
    errorRetry: 0,
    activeSlowGap: 0,
    idleOrWaitGap: 0,
    asyncWakeupFast: 0,
    fastReplicaOrPrefixMiss: 0,
    compactionResets: 0,
    contextDilutionTurns: 0,
    sustainedCollapseRuns: 0,
    sustainedCollapseTurns: 0,
    maxConsecutiveMisses: 0
  };
  for (const steps of sessions) {
    if (steps.length === 0) continue;
    let hasPlanner = false;
    let firstTurnCtxRecorded = false;
    const sessionKindEarly = classifySessionKind(steps);
    let sessionFastCalls = 0;
    let sessionMediaCount = 0;
    let sessionUserMediaCount = 0;
    let sessionToolMediaCount = 0;
    let prevSingleToolName = null;
    let prevPlannerMs = null;
    let prevTurnHadUserInputBetween = false;
    let prevTurnHadCalls = false;
    let prevCacheCtxTok = null;
    let prevCachePlannerMs = null;
    let prevCacheModel = null;
    let prevCacheHadCalls = false;
    let prevCacheHadBlockingTool = false;
    let prevCacheHadPlanSwitch = false;
    let betweenCacheUserInput = false;
    let betweenCacheSysMsg = false;
    let betweenCachePlanNotice = false;
    let betweenCacheError = false;
    let missStreak = 0;
    const flushMissStreak = () => {
      if (missStreak >= 3) {
        cacheMissAttribution.sustainedCollapseRuns += 1;
        cacheMissAttribution.sustainedCollapseTurns += missStreak;
      }
      missStreak = 0;
    };
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      if (Array.isArray(step.media) && step.media.length > 0) {
        sessionMediaCount += step.media.length;
        if (step.type === "USER_INPUT") {
          sessionUserMediaCount += step.media.length;
        } else {
          sessionToolMediaCount += step.media.length;
        }
      }
      if (step.type === "USER_INPUT") {
        prevSingleToolName = null;
        prevTurnHadUserInputBetween = true;
        prevTurnHadCalls = false;
        betweenCacheUserInput = true;
        continue;
      }
      if (step.type === "SYSTEM_MESSAGE") {
        betweenCacheSysMsg = true;
        if (typeof step.content === "string" && PLAN_MODE_NOTICE_RE.test(step.content)) {
          betweenCachePlanNotice = true;
        }
        if (!prevTurnHadCalls) {
          prevSingleToolName = null;
          prevTurnHadUserInputBetween = true;
        }
        continue;
      }
      if (step.type === "ERROR_MESSAGE") {
        betweenCacheError = true;
        if (hasNetworkDisconnectError(step.error, step.content)) {
          networkErrorCount += 1;
        }
        continue;
      }
      if (step.type !== "PLANNER_RESPONSE") continue;
      hasPlanner = true;
      llmTurns += 1;
      const tPlanner = parseTimeMs(step.created_at);
      if (prevPlannerMs !== null && tPlanner !== null && !prevTurnHadUserInputBetween) {
        const gapSec = (tPlanner - prevPlannerMs) / 1e3;
        if (gapSec >= 0 && gapSec <= 3600) {
          turnGapsTotal += 1;
          if (gapSec > 60) turnGapsOver60s += 1;
        }
      }
      prevTurnHadUserInputBetween = false;
      if (tPlanner !== null) prevPlannerMs = tPlanner;
      const outTok = Number(step.output_tokens ?? 0);
      const safeOutTok = Number.isFinite(outTok) && outTok > 0 ? outTok : 0;
      if (safeOutTok > 0) {
        totalOutputTokens += safeOutTok;
      }
      const inTok = Number(step.input_tokens ?? 0);
      const cacheTok = Number(step.cache_read_tokens ?? 0);
      const safeInTok = Number.isFinite(inTok) && inTok > 0 ? inTok : 0;
      const safeCacheTok = Number.isFinite(cacheTok) && cacheTok > 0 ? cacheTok : 0;
      const ctxTok = safeInTok + safeCacheTok;
      const curModel = typeof step.model === "string" && step.model.trim() ? step.model.trim() : null;
      const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      if (safeOutTok > 0) {
        thinkingMeasuredTurns += 1;
        const hasThinkingSummary = typeof step.thinking === "string" && step.thinking.trim().length > 0;
        const textLen = typeof step.response === "string" ? step.response.length : typeof step.content === "string" ? step.content.length : 0;
        const callsLen = calls.length > 0 ? JSON.stringify(calls).length : 0;
        const estHiddenThinking = Math.max(0, safeOutTok - (textLen + callsLen) / 3.5);
        estimatedThinkingSamples.push(estHiddenThinking);
        if (!hasThinkingSummary) {
          emptyThinkingSummaryTurns += 1;
          if (estHiddenThinking >= 200) {
            emptySummaryWithHidden200Turns += 1;
          }
        }
      }
      if (calls.length > 0 && calls.every((c) => typeof c.name === "string" && UI_PROGRESS_TOOLS.has(c.name))) {
        soloUiProgressTurns += 1;
      }
      if (!firstTurnCtxRecorded && sessionKindEarly === "main" && ctxTok > 0 && (typeof step.step_index !== "number" || step.step_index <= 4)) {
        firstTurnContextSamples.push(ctxTok);
        firstTurnCtxRecorded = true;
      }
      const hasBlockingTool = calls.some(
        (c) => typeof c.name === "string" && BLOCKING_TOOLS.has(c.name)
      );
      const hasPlanModeTool = calls.some(
        (c) => typeof c.name === "string" && PLAN_MODE_TOOLS.has(c.name)
      );
      if (ctxTok > 0) {
        contextSum += ctxTok;
        contextCount += 1;
        if (ctxTok >= 15e4) over150kCount += 1;
        if (ctxTok >= 3e5) over300kCount += 1;
        if (sessionMediaCount > 0 && ctxTok >= 18e4) {
          multimodalHighCtxTurns += 1;
          if (sessionToolMediaCount > 0) {
            multimodalHighCtxToolTurns += 1;
          } else if (sessionUserMediaCount > 0) {
            multimodalHighCtxUserOnlyTurns += 1;
          }
        }
        if (ctxTok >= 1e4) {
          cacheHitSum += safeCacheTok / ctxTok;
          cacheHitCount += 1;
        }
        if (prevCacheCtxTok !== null) {
          const isCompacted = prevCacheCtxTok >= 3e4 && ctxTok < prevCacheCtxTok * 0.78;
          if (isCompacted) {
            flushMissStreak();
            cacheMissAttribution.compactionResets += 1;
          } else if (prevCacheCtxTok >= 1e4 && ctxTok >= 1e4) {
            const hitRate = safeCacheTok / ctxTok;
            const retainedRatio = safeCacheTok / prevCacheCtxTok;
            if (hitRate < 0.5 && retainedRatio < 0.75) {
              cacheMissAttribution.total += 1;
              missStreak += 1;
              if (missStreak > cacheMissAttribution.maxConsecutiveMisses) {
                cacheMissAttribution.maxConsecutiveMisses = missStreak;
              }
              const rawGapSec = prevCachePlannerMs !== null && tPlanner !== null ? (tPlanner - prevCachePlannerMs) / 1e3 : null;
              const validGapSec = rawGapSec !== null && rawGapSec >= 0 ? rawGapSec : null;
              if (prevCacheHadPlanSwitch || betweenCachePlanNotice) {
                cacheMissAttribution.planModeSwitch += 1;
              } else if (prevCacheModel && curModel && prevCacheModel !== curModel) {
                cacheMissAttribution.modelSwitch += 1;
              } else if (betweenCacheError) {
                cacheMissAttribution.errorRetry += 1;
              } else if (validGapSec !== null && validGapSec >= 60) {
                if (betweenCacheUserInput || !prevCacheHadCalls || prevCacheHadBlockingTool) {
                  cacheMissAttribution.idleOrWaitGap += 1;
                } else {
                  cacheMissAttribution.activeSlowGap += 1;
                }
              } else if (!prevCacheHadCalls && (betweenCacheSysMsg || betweenCacheUserInput)) {
                cacheMissAttribution.asyncWakeupFast += 1;
              } else {
                cacheMissAttribution.fastReplicaOrPrefixMiss += 1;
              }
            } else {
              flushMissStreak();
              if (hitRate < 0.5 && retainedRatio >= 0.75) {
                cacheMissAttribution.contextDilutionTurns += 1;
              }
            }
          } else {
            flushMissStreak();
          }
        }
        prevCacheCtxTok = ctxTok;
        prevCachePlannerMs = tPlanner;
        prevCacheModel = curModel;
        prevCacheHadCalls = calls.length > 0;
        prevCacheHadBlockingTool = hasBlockingTool;
        prevCacheHadPlanSwitch = hasPlanModeTool;
        betweenCacheUserInput = false;
        betweenCacheSysMsg = false;
        betweenCachePlanNotice = false;
        betweenCacheError = step.status === "ERROR";
        if (step.status === "ERROR" && hasNetworkDisconnectError(step.error, step.content)) {
          networkErrorCount += 1;
        }
      } else if (step.status === "ERROR") {
        betweenCacheError = true;
        if (hasNetworkDisconnectError(step.error, step.content)) {
          networkErrorCount += 1;
        }
      } else {
        flushMissStreak();
        prevCacheCtxTok = null;
        prevCachePlannerMs = null;
        prevCacheModel = null;
        prevCacheHadCalls = false;
        prevCacheHadBlockingTool = false;
        prevCacheHadPlanSwitch = false;
        betweenCacheUserInput = false;
        betweenCacheSysMsg = false;
        betweenCachePlanNotice = false;
        betweenCacheError = false;
      }
      const agyCallsThisTurn = [];
      let turnCorruptedAgyCalls = 0;
      if (calls.length > 0) {
        toolTurns += 1;
        totalToolCalls += calls.length;
        if (calls.length === 1) {
          singleToolTurns += 1;
          const singleName = calls[0] ? getCanonicalToolName(calls[0]) : "";
          if (singleName && singleName === prevSingleToolName) {
            consecutiveSingleChainsExtraTurns += 1;
          }
          prevSingleToolName = singleName || null;
        } else {
          prevSingleToolName = null;
        }
        const editedFilesThisTurn = /* @__PURE__ */ new Map();
        const agyToolsThisTurn = /* @__PURE__ */ new Map();
        let mcpCallsThisTurn = 0;
        let runCmdCallsThisTurn = 0;
        for (let callIdx = 0; callIdx < calls.length; callIdx++) {
          const call = calls[callIdx];
          const name = call.name ?? "";
          const callArgs = getCallArgs(call);
          if (name === "edit_file") {
            editFileCalls += 1;
            const editsArr = Array.isArray(callArgs?.Edits) ? callArgs.Edits : null;
            totalLogicalOps += editsArr && editsArr.length > 0 ? editsArr.length : 1;
            const p = getTargetPath(callArgs);
            if (p) {
              const cnt = (editedFilesThisTurn.get(p) ?? 0) + 1;
              editedFilesThisTurn.set(p, cnt);
              if (cnt > 1) redundantSameTurnEditFileCalls += 1;
            }
          } else if (name === "run_command") {
            const cmd = getCommandString(callArgs);
            const cliInv = extractAgyFastCliInvocation(cmd);
            if (cliInv && agyFastToolCalls[cliInv.tool] !== void 0) {
              const cliFastTool = cliInv.tool;
              agyFastToolCalls[cliFastTool] = (agyFastToolCalls[cliFastTool] ?? 0) + 1;
              agyCliCalls += 1;
              sessionFastCalls += 1;
              mcpCallsThisTurn += 1;
              agyToolsThisTurn.set(
                cliFastTool,
                (agyToolsThisTurn.get(cliFastTool) ?? 0) + 1
              );
              agyCallsThisTurn.push({ callIdx, call, fastTool: cliFastTool });
              const rcInfo = cliFastTool === "run_checks" ? inspectCliRunChecks(cliInv.args) : void 0;
              if (rcInfo) {
                if (rcInfo.isFullMode) {
                  runChecksFullModeCalls += 1;
                  if (rcInfo.fullModeKind === "build-test") {
                    runChecksFullModeBuildTestCalls += 1;
                  } else if (rcInfo.fullModeKind === "readonly-info") {
                    runChecksFullModeReadonlyCalls += 1;
                  }
                }
                if (rcInfo.isSingleCommand) runChecksSingleCommandCalls += 1;
              }
              const cliOps = countCliLogicalOps(cliInv, rcInfo);
              agyFastLogicalOps += cliOps;
              totalLogicalOps += cliOps;
            } else {
              runCommandCalls += 1;
              runCmdCallsThisTurn += 1;
              totalLogicalOps += 1;
              if (isReadonlySearchShell(cmd)) {
                readonlySearchRunCommandCalls += 1;
              }
            }
          } else {
            const fastTool = extractAgyFastToolName(call);
            if (fastTool && agyFastToolCalls[fastTool] !== void 0) {
              agyFastToolCalls[fastTool] = (agyFastToolCalls[fastTool] ?? 0) + 1;
              if (name === "call_mcp_tool") {
                agyLazyCalls += 1;
              } else {
                agyEagerCalls += 1;
              }
              sessionFastCalls += 1;
              mcpCallsThisTurn += 1;
              agyToolsThisTurn.set(fastTool, (agyToolsThisTurn.get(fastTool) ?? 0) + 1);
              agyCallsThisTurn.push({ callIdx, call, fastTool });
              const corrupted = hasCorruptedAgyFastArgs(call, fastTool);
              if (corrupted) {
                agyCorruptedArgCalls += 1;
                turnCorruptedAgyCalls += 1;
              }
              const inner = extractAgyFastInnerArgs(call);
              if (fastTool === "run_checks") {
                const rcInfo = inspectMcpRunChecks(inner, corrupted);
                if (rcInfo.isFullMode) {
                  runChecksFullModeCalls += 1;
                  if (rcInfo.fullModeKind === "build-test") {
                    runChecksFullModeBuildTestCalls += 1;
                  } else if (rcInfo.fullModeKind === "readonly-info") {
                    runChecksFullModeReadonlyCalls += 1;
                  }
                }
                if (rcInfo.isSingleCommand) runChecksSingleCommandCalls += 1;
              }
              const ops = countMcpLogicalOps(fastTool, inner, corrupted);
              agyFastLogicalOps += ops;
              totalLogicalOps += ops;
            } else {
              totalLogicalOps += 1;
            }
          }
        }
        if (mcpCallsThisTurn >= 2) {
          multiMcpTurns += 1;
          let hasSameToolDuplicate = false;
          for (const cnt of agyToolsThisTurn.values()) {
            if (cnt >= 2) {
              hasSameToolDuplicate = true;
              break;
            }
          }
          if (hasSameToolDuplicate) {
            multiSameMcpTurns += 1;
          } else {
            multiDiffMcpTurns += 1;
          }
        }
        if (runCmdCallsThisTurn >= 2) multiRunCommandTurns += 1;
      } else {
        prevSingleToolName = null;
      }
      prevTurnHadCalls = calls.length > 0;
      const genericTimes = [];
      const genericSteps = [];
      let nextPlannerMs = null;
      let sawErrorBeforeNextPlanner = false;
      for (let j = i + 1; j < steps.length; j++) {
        const nxt = steps[j];
        if (nxt.type === "USER_INPUT") break;
        if (nxt.type === "SYSTEM_MESSAGE" && calls.length === 0) break;
        if (nxt.type === "ERROR_MESSAGE") {
          sawErrorBeforeNextPlanner = true;
          continue;
        }
        if (nxt.type === "PLANNER_RESPONSE") {
          nextPlannerMs = parseTimeMs(nxt.created_at);
          break;
        }
        if (nxt.type === "GENERIC") {
          genericSteps.push(nxt);
          const gt = parseTimeMs(nxt.created_at);
          if (gt !== null) genericTimes.push(gt);
        }
      }
      const hasUiProgressCall = calls.some(
        (c) => typeof c.name === "string" && UI_PROGRESS_TOOLS.has(c.name)
      );
      const uiProgressGenerics = /* @__PURE__ */ new Set();
      if (agyCallsThisTurn.length > 0 || hasUiProgressCall && genericSteps.length > 0) {
        const callIds = /* @__PURE__ */ new Set();
        for (const c of calls) {
          const cid = getToolCallId(c);
          if (cid !== null) callIds.add(cid);
        }
        const genericById = /* @__PURE__ */ new Map();
        const genericByIndex = /* @__PURE__ */ new Map();
        let anyGenericHasExplicitCallId = false;
        let anyGenericMatchesCallId = false;
        for (const gs of genericSteps) {
          if (typeof gs.tool_call_id === "string" && gs.tool_call_id.trim().length > 0 || typeof gs.call_id === "string" && gs.call_id.trim().length > 0) {
            anyGenericHasExplicitCallId = true;
          }
          const gid = getToolCallId(gs);
          if (gid !== null) {
            if (!genericById.has(gid)) genericById.set(gid, gs);
            if (callIds.has(gid)) anyGenericMatchesCallId = true;
          }
          if (typeof gs.step_index === "number" && Number.isInteger(gs.step_index)) {
            if (!genericByIndex.has(gs.step_index)) {
              genericByIndex.set(gs.step_index, gs);
            }
          }
        }
        const anyGenericHasToolCallId = anyGenericHasExplicitCallId || anyGenericMatchesCallId;
        if (hasUiProgressCall && genericSteps.length > 0) {
          for (let callIdx = 0; callIdx < calls.length; callIdx++) {
            const call = calls[callIdx];
            if (!UI_PROGRESS_TOOLS.has(call.name ?? "")) continue;
            const resStep = pairToolCallResult(
              step,
              call,
              callIdx,
              calls.length,
              genericSteps,
              genericById,
              genericByIndex,
              anyGenericHasToolCallId
            );
            if (resStep) uiProgressGenerics.add(resStep);
          }
        }
        for (const { callIdx, call, fastTool } of agyCallsThisTurn) {
          const resStep = pairToolCallResult(
            step,
            call,
            callIdx,
            calls.length,
            genericSteps,
            genericById,
            genericByIndex,
            anyGenericHasToolCallId
          );
          if (!resStep) {
            agyUnpairedResultCalls += 1;
            continue;
          }
          const resText = typeof resStep.content === "string" ? resStep.content : "";
          const rawBody = stripHostMetadataPrefix(resText);
          let cliExitCode = null;
          let body = rawBody;
          if ((call.name ?? "") === "run_command") {
            const exitMatch = /^Command exited with code (\d+)\.\s*(?:\r?\n)+(?:Command output:\r?\n)?/.exec(
              rawBody
            );
            if (exitMatch) {
              cliExitCode = Number.parseInt(exitMatch[1], 10);
              body = rawBody.slice(exitMatch[0].length);
            }
          }
          const isSpill = isHostSpillBody(body);
          if (isSpill) {
            mcpSpillCalls += 1;
          } else {
            if (AGY_BUDGET_TRUNCATED_RE.test(body)) {
              agyTruncatedCalls += 1;
            }
            if (AGY_MAX_RESULTS_CAPPED_RE.test(body)) {
              agyMaxResultsCappedCalls += 1;
            }
          }
          const isVerifyFailure = fastTool === "apply_edits" && !isSpill && AGY_VERIFY_FAILED_RE.test(body);
          const isNormalFailedCheckRun = fastTool === "run_checks" && cliExitCode !== null && cliExitCode !== 0 && /^Checks:\s+\d+\/\d+\s+passed,/.test(body);
          const isCliError = cliExitCode !== null && cliExitCode !== 0 && !isVerifyFailure && !isNormalFailedCheckRun;
          const isError = resStep.status === "ERROR" || resStep.status === "INVALID" || isCliError || AGY_ERROR_HEAD_RE.test(body) || (call.name ?? "") === "run_command" && !isVerifyFailure && !isNormalFailedCheckRun && /^Error:/.test(body);
          if (isError) {
            agyErrorCalls += 1;
          } else if (isVerifyFailure) {
            agyVerifyFailedCalls += 1;
          }
        }
      }
      let turnActiveSec = 0;
      let turnTimed = false;
      if (tPlanner !== null && !hasBlockingTool) {
        if (genericTimes.length > 0) {
          const execGenericTimes = [];
          for (const gs of genericSteps) {
            if (uiProgressGenerics.has(gs)) continue;
            const gt = parseTimeMs(gs.created_at);
            if (gt !== null) execGenericTimes.push(gt);
          }
          const startAnchorTimes = execGenericTimes.length > 0 ? execGenericTimes : genericTimes;
          let firstGeneric = startAnchorTimes[0];
          for (let k = 1; k < startAnchorTimes.length; k++) {
            const gt = startAnchorTimes[k];
            if (gt < firstGeneric) firstGeneric = gt;
          }
          let lastGeneric = genericTimes[0];
          for (let k = 1; k < genericTimes.length; k++) {
            const gt = genericTimes[k];
            if (gt > lastGeneric) lastGeneric = gt;
          }
          const llmSec = Math.max(0, (firstGeneric - tPlanner) / 1e3);
          const spreadSec = Math.max(0, (lastGeneric - firstGeneric) / 1e3);
          const execSec = nextPlannerMs !== null ? Math.max(0, (nextPlannerMs - lastGeneric) / 1e3) : 0;
          const sseDurSec = Math.max(0, (lastGeneric - tPlanner) / 1e3);
          if (sseDurSec <= 600) {
            if (sseDurSec >= 60) longSse60sTurns += 1;
            if (sseDurSec >= 120) longSse120sTurns += 1;
          }
          if (llmSec <= 600) {
            llmTimeSec += llmSec;
            activeTimeSec += llmSec;
            turnActiveSec += llmSec;
          }
          if (spreadSec <= 600) {
            streamWaitSec += spreadSec;
            activeTimeSec += spreadSec;
            turnActiveSec += spreadSec;
          }
          if (execSec <= 600) {
            toolExecTimeSec += execSec;
            activeTimeSec += execSec;
            turnActiveSec += execSec;
          }
          if (llmSec <= 600 && spreadSec <= 600) {
            turnTimed = true;
          }
        } else if (nextPlannerMs !== null && !sawErrorBeforeNextPlanner && step.status !== "ERROR" && calls.length === 0 && genericSteps.length === 0) {
          const spanSec = Math.max(0, (nextPlannerMs - tPlanner) / 1e3);
          if (spanSec <= 600) {
            if (spanSec >= 60) longSse60sTurns += 1;
            if (spanSec >= 120) longSse120sTurns += 1;
            llmTimeSec += spanSec;
            activeTimeSec += spanSec;
            turnActiveSec += spanSec;
            turnTimed = true;
          }
        }
      }
      if (turnTimed && safeOutTok > 0) {
        timedOutputTokens += safeOutTok;
      }
      if (turnCorruptedAgyCalls > 0) {
        agyCorruptedArgWastedSec += turnActiveSec;
        if (Number.isFinite(outTok) && outTok > 0) {
          agyCorruptedArgWastedOutTokens += outTok;
        }
      }
    }
    flushMissStreak();
    if (hasPlanner) {
      validSessions += 1;
      mediaLoadedCount += sessionMediaCount;
      userMediaCount += sessionUserMediaCount;
      toolMediaCount += sessionToolMediaCount;
      if (sessionFastCalls > 0) sessionsWithAgyFast += 1;
      if (sessionHasStartupSnapshot(steps)) sessionsWithSnapshot += 1;
      const sessionKind = classifySessionKind(steps);
      if (sessionKind === "swarm") {
        swarmWorkerSessions += 1;
        if (sessionFastCalls > 0) swarmWorkerSessionsWithAgyFast += 1;
      } else if (sessionKind === "subagent") {
        subagentSessions += 1;
      } else {
        mainSessions += 1;
      }
    }
  }
  const fastTotal = Object.values(agyFastToolCalls).reduce((a, b) => a + b, 0);
  const medianOf = (arr) => {
    if (arr.length === 0) return 0;
    const sorted = [...arr].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  };
  const firstTurnContextAvgTokens = firstTurnContextSamples.length > 0 ? Math.round(
    firstTurnContextSamples.reduce((a, b) => a + b, 0) / firstTurnContextSamples.length
  ) : 0;
  const firstTurnContextMedianTokens = Math.round(medianOf(firstTurnContextSamples));
  const estimatedThinkingMedianTokens = Math.round(medianOf(estimatedThinkingSamples));
  const estimatedThinkingMeanTokens = estimatedThinkingSamples.length > 0 ? Math.round(
    estimatedThinkingSamples.reduce((a, b) => a + b, 0) / estimatedThinkingSamples.length
  ) : 0;
  return {
    sessions: validSessions,
    mainSessions,
    subagentSessions,
    sessionsWithAgyFast,
    sessionsWithSnapshot,
    llmTurns,
    toolTurns,
    totalToolCalls,
    totalLogicalOps,
    agyFastLogicalOps,
    avgAgyFastPacking: fastTotal > 0 ? round2(agyFastLogicalOps / fastTotal) : 0,
    turnsPer10LogicalOps: totalLogicalOps > 0 ? round2(llmTurns / totalLogicalOps * 10) : 0,
    singleToolTurnRatio: toolTurns > 0 ? singleToolTurns / toolTurns : 0,
    consecutiveSingleChainsExtraTurns,
    activeTimeSec: round2(activeTimeSec),
    llmTimeSec: round2(llmTimeSec),
    streamWaitSec: round2(streamWaitSec),
    toolExecTimeSec: round2(toolExecTimeSec),
    totalOutputTokens,
    effectiveTps: activeTimeSec > 0 ? round2(timedOutputTokens / activeTimeSec) : 0,
    editFileCalls,
    redundantSameTurnEditFileCalls,
    runCommandCalls,
    readonlySearchRunCommandCalls,
    agyFastToolCalls,
    agyEagerCalls,
    agyLazyCalls,
    agyCliCalls,
    runChecksFullModeCalls,
    runChecksFullModeBuildTestCalls,
    runChecksFullModeReadonlyCalls,
    runChecksSingleCommandCalls,
    mcpSpillCalls,
    agyTruncatedCalls,
    agyMaxResultsCappedCalls,
    agyErrorCalls,
    agyVerifyFailedCalls,
    agyUnpairedResultCalls,
    agyCorruptedArgCalls,
    agyCorruptedArgWastedSec: round2(agyCorruptedArgWastedSec),
    agyCorruptedArgWastedOutTokens,
    swarmWorkerSessions,
    swarmWorkerSessionsWithAgyFast,
    multiMcpTurns,
    multiSameMcpTurns,
    multiDiffMcpTurns,
    multiRunCommandTurns,
    mediaLoadedCount,
    userMediaCount,
    toolMediaCount,
    multimodalHighCtxTurns,
    multimodalHighCtxUserOnlyTurns,
    multimodalHighCtxToolTurns,
    avgContextTokens: contextCount > 0 ? Math.round(contextSum / contextCount) : 0,
    firstTurnContextAvgTokens,
    firstTurnContextMedianTokens,
    over150kContextRatio: contextCount > 0 ? over150kCount / contextCount : 0,
    over300kContextRatio: contextCount > 0 ? over300kCount / contextCount : 0,
    emptyThinkingSummaryRatio: thinkingMeasuredTurns > 0 ? emptyThinkingSummaryTurns / thinkingMeasuredTurns : 0,
    estimatedThinkingMedianTokens,
    estimatedThinkingMeanTokens,
    emptySummaryWithHiddenThinkingRatio: emptyThinkingSummaryTurns > 0 ? emptySummaryWithHidden200Turns / emptyThinkingSummaryTurns : 0,
    soloUiProgressTurns,
    avgCacheHitRate: cacheHitCount > 0 ? cacheHitSum / cacheHitCount : 0,
    over60sGapRatio: turnGapsTotal > 0 ? turnGapsOver60s / turnGapsTotal : 0,
    longSse60sTurns,
    longSse120sTurns,
    networkErrorCount,
    cacheMissAttribution
  };
}
function round2(n) {
  return Math.round(n * 100) / 100;
}
function pct(ratio) {
  return `${(ratio * 100).toFixed(1)}%`;
}
var ALWAYS_SKIP_DIRS = /* @__PURE__ */ new Set(["chunks", "node_modules", ".git"]);
var BRAIN_SKIP_DIRS = /* @__PURE__ */ new Set([
  "scratch",
  "swarm",
  "media",
  ".tempmediaStorage",
  ".user_uploaded",
  "browser_sandbox",
  "browser_evidence"
]);
var SYSTEM_GENERATED_SKIP_DIRS = /* @__PURE__ */ new Set(["steps", "messages", "tasks"]);
function isBrainPath(target) {
  const parts = target.split(/[\\/]+/);
  return parts.includes(".system_generated") || parts.includes("brain");
}
async function collectTranscriptFiles(inputs, onSkipped) {
  const found = [];
  const seenRealFiles = /* @__PURE__ */ new Set();
  const visitedRealDirs = /* @__PURE__ */ new Set();
  const seenSkippedPaths = /* @__PURE__ */ new Set();
  const recordPermissionError = (targetPath, err) => {
    const code = extractErrorCode(err);
    if (code !== "EACCES" && code !== "EPERM") return;
    const resolved = path.resolve(targetPath);
    if (seenSkippedPaths.has(resolved)) return;
    seenSkippedPaths.add(resolved);
    onSkipped?.(makeSkippedEntry(targetPath, err));
  };
  async function recordFile(filePath) {
    let key;
    try {
      key = await fs.realpath(filePath);
    } catch {
      key = path.resolve(filePath);
    }
    if (seenRealFiles.has(key)) return;
    seenRealFiles.add(key);
    found.push(filePath);
  }
  async function walk(target, depth = 0, inBrainLayout = false) {
    if (depth > 10) return;
    let stat;
    try {
      stat = await fs.stat(target);
    } catch (err) {
      recordPermissionError(target, err);
      return;
    }
    if (stat.isFile()) {
      if (target.endsWith(".jsonl")) await recordFile(target);
      return;
    }
    if (!stat.isDirectory()) return;
    let realDir;
    try {
      realDir = await fs.realpath(target);
    } catch {
      realDir = path.resolve(target);
    }
    if (visitedRealDirs.has(realDir)) return;
    visitedRealDirs.add(realDir);
    let entries;
    try {
      entries = await fs.readdir(target, { withFileTypes: true });
    } catch (err) {
      recordPermissionError(target, err);
      return;
    }
    const resolvedEntries = [];
    for (const entry of entries) {
      const fullPath = path.join(target, entry.name);
      if (entry.isDirectory()) {
        resolvedEntries.push({
          name: entry.name,
          fullPath,
          isDir: true,
          isFile: false
        });
      } else if (entry.isFile()) {
        resolvedEntries.push({
          name: entry.name,
          fullPath,
          isDir: false,
          isFile: true
        });
      } else if (entry.isSymbolicLink()) {
        try {
          const linkStat = await fs.stat(fullPath);
          resolvedEntries.push({
            name: entry.name,
            fullPath,
            isDir: linkStat.isDirectory(),
            isFile: linkStat.isFile()
          });
        } catch (err) {
          recordPermissionError(fullPath, err);
        }
      }
    }
    const dirNames = new Set(
      resolvedEntries.filter((e) => e.isDir).map((e) => e.name)
    );
    const fileNames = new Set(
      resolvedEntries.filter((e) => e.isFile).map((e) => e.name)
    );
    const isSystemGeneratedDir = path.basename(target) === ".system_generated";
    const hasSystemGeneratedChild = dirNames.has(".system_generated");
    const brainContext = inBrainLayout || isSystemGeneratedDir || hasSystemGeneratedChild || isBrainPath(target);
    const hasFull = fileNames.has("transcript_full.jsonl");
    const hasBasic = fileNames.has("transcript.jsonl");
    if (hasFull) {
      await recordFile(path.join(target, "transcript_full.jsonl"));
    } else if (hasBasic) {
      await recordFile(path.join(target, "transcript.jsonl"));
    }
    for (const entry of resolvedEntries) {
      if (entry.isDir) {
        if (ALWAYS_SKIP_DIRS.has(entry.name)) continue;
        if (brainContext && BRAIN_SKIP_DIRS.has(entry.name)) continue;
        if (hasSystemGeneratedChild && entry.name !== ".system_generated") {
          continue;
        }
        if (isSystemGeneratedDir && SYSTEM_GENERATED_SKIP_DIRS.has(entry.name)) {
          continue;
        }
        await walk(entry.fullPath, depth + 1, brainContext);
      } else if (entry.isFile && entry.name.endsWith(".jsonl") && entry.name !== "transcript_full.jsonl" && entry.name !== "transcript.jsonl" && !brainContext && !hasFull && !hasBasic) {
        await recordFile(entry.fullPath);
      }
    }
  }
  for (const inp of inputs) {
    await walk(path.resolve(inp));
  }
  return found.sort();
}
var DEFAULT_TRANSCRIPT_READ_CONCURRENCY = 8;
var MAX_TRANSCRIPT_READ_CONCURRENCY = 32;
function extractErrorCode(err) {
  if (err && typeof err === "object" && "code" in err && typeof err.code === "string" && err.code) {
    return err.code;
  }
  return void 0;
}
function formatReadErrorReason(err) {
  if (err && typeof err === "object") {
    const code = extractErrorCode(err) ?? "";
    const msg = err instanceof Error ? err.message : String(err);
    if (code && !msg.includes(code)) return `${code}: ${msg}`;
    return msg;
  }
  return String(err);
}
function makeSkippedEntry(filePath, err) {
  const code = extractErrorCode(err);
  return {
    path: filePath,
    reason: formatReadErrorReason(err),
    ...code ? { code } : {}
  };
}
function normalizeReadConcurrency(concurrency) {
  if (concurrency === void 0) return DEFAULT_TRANSCRIPT_READ_CONCURRENCY;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new RangeError("concurrency must be a positive integer");
  }
  return Math.min(concurrency, MAX_TRANSCRIPT_READ_CONCURRENCY);
}
async function sortFilesByRecentMtime(files, onSkipped) {
  const withMtime = [];
  const batchSize = 64;
  for (let i = 0; i < files.length; i += batchSize) {
    const slice = files.slice(i, i + batchSize);
    const results = await Promise.all(
      slice.map(async (file) => {
        try {
          const stat = await fs.stat(file);
          return { ok: true, file, mtimeMs: stat.mtimeMs };
        } catch (err) {
          return {
            ok: false,
            skipped: makeSkippedEntry(file, err)
          };
        }
      })
    );
    for (const item of results) {
      if (item.ok) {
        withMtime.push({ file: item.file, mtimeMs: item.mtimeMs });
      } else {
        onSkipped?.(item.skipped);
      }
    }
  }
  withMtime.sort(
    (a, b) => b.mtimeMs - a.mtimeMs || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0)
  );
  return withMtime.map((x) => x.file);
}
async function loadSingleTranscriptFile(file, sinceMs, untilMs) {
  try {
    const { steps: rawSteps, malformedLines } = await parseTranscriptJsonlFileDetailed(file);
    if (rawSteps.length === 0 && malformedLines > 0) {
      return {
        kind: "skipped",
        skipped: {
          path: file,
          reason: `corrupted JSONL (0 valid steps, ${malformedLines} malformed line${malformedLines === 1 ? "" : "s"})`
        }
      };
    }
    const steps = filterStepsByTime(rawSteps, sinceMs, untilMs);
    if (!steps.some((s) => s.type === "PLANNER_RESPONSE")) {
      return { kind: "empty" };
    }
    return { kind: "session", steps, rawSteps };
  } catch (err) {
    return {
      kind: "skipped",
      skipped: makeSkippedEntry(file, err)
    };
  }
}
async function loadSessionsFromFiles(orderedFiles, options = {}) {
  const { recent, sinceMs, untilMs, skippedFiles, onSkippedFile } = options;
  const concurrency = normalizeReadConcurrency(options.concurrency);
  const sessions = [];
  const recordOutcome = (outcome) => {
    if (outcome.kind === "skipped") {
      skippedFiles?.push(outcome.skipped);
      onSkippedFile?.(outcome.skipped);
      return;
    }
    if (outcome.kind === "session") {
      if (outcome.steps !== outcome.rawSteps) {
        fullSessionStepsMap.set(outcome.steps, outcome.rawSteps);
      }
      sessions.push(outcome.steps);
    }
  };
  if (recent !== void 0) {
    let cursor = 0;
    while (cursor < orderedFiles.length && sessions.length < recent) {
      const remaining = recent - sessions.length;
      const batchLen = Math.min(
        concurrency,
        remaining,
        orderedFiles.length - cursor
      );
      const batch = orderedFiles.slice(cursor, cursor + batchLen);
      cursor += batchLen;
      const outcomes2 = await Promise.all(
        batch.map((file) => loadSingleTranscriptFile(file, sinceMs, untilMs))
      );
      for (const outcome of outcomes2) {
        recordOutcome(outcome);
        if (sessions.length >= recent) break;
      }
    }
    return sessions;
  }
  if (orderedFiles.length === 0) return sessions;
  const outcomes = new Array(orderedFiles.length);
  let nextIdx = 0;
  const workerCount = Math.min(concurrency, orderedFiles.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= orderedFiles.length) break;
        outcomes[idx] = await loadSingleTranscriptFile(
          orderedFiles[idx],
          sinceMs,
          untilMs
        );
      }
    })
  );
  for (const outcome of outcomes) {
    if (outcome) recordOutcome(outcome);
  }
  return sessions;
}
async function loadFilteredSessions(inputs, options = {}) {
  const { recent, sinceMs, untilMs, skippedFiles, onSkippedFile } = options;
  if (recent !== void 0 && (!Number.isSafeInteger(recent) || recent < 1)) {
    throw new RangeError("recent must be a positive integer");
  }
  if (sinceMs !== void 0 && !Number.isFinite(sinceMs)) {
    throw new RangeError("sinceMs must be a valid finite timestamp");
  }
  if (untilMs !== void 0 && !Number.isFinite(untilMs)) {
    throw new RangeError("untilMs must be a valid finite timestamp");
  }
  if (sinceMs !== void 0 && untilMs !== void 0 && sinceMs > untilMs) {
    throw new RangeError("sinceMs must be less than or equal to untilMs");
  }
  normalizeReadConcurrency(options.concurrency);
  const recordSkipped = (skipped) => {
    skippedFiles?.push(skipped);
    onSkippedFile?.(skipped);
  };
  const files = await collectTranscriptFiles(inputs, recordSkipped);
  const orderedFiles = recent !== void 0 ? await sortFilesByRecentMtime(files, recordSkipped) : files;
  return loadSessionsFromFiles(orderedFiles, options);
}
async function analyzePaths(inputs, options = {}) {
  const sessions = await loadFilteredSessions(inputs, options);
  return analyzeTranscriptSessions(sessions);
}
function splitSessionsByUsage(sessions) {
  const withFastSessions = [];
  const withoutFastSessions = [];
  for (const s of sessions) {
    if (sessionUsesAgyFast(s)) {
      withFastSessions.push(s);
    } else {
      withoutFastSessions.push(s);
    }
  }
  return {
    overall: analyzeTranscriptSessions(sessions),
    withAgyFast: analyzeTranscriptSessions(withFastSessions),
    withoutAgyFast: analyzeTranscriptSessions(withoutFastSessions)
  };
}
async function analyzePathsByUsage(inputs, options = {}) {
  const sessions = await loadFilteredSessions(inputs, options);
  const mainList = [];
  const subagentList = [];
  const swarmList = [];
  for (const s of sessions) {
    const kind = classifySessionKind(s);
    if (kind === "swarm") {
      swarmList.push(s);
    } else if (kind === "subagent") {
      subagentList.push(s);
    } else {
      mainList.push(s);
    }
  }
  return {
    ...splitSessionsByUsage(sessions),
    bySessionKind: {
      main: splitSessionsByUsage(mainList),
      subagent: splitSessionsByUsage(subagentList),
      swarm: splitSessionsByUsage(swarmList)
    }
  };
}
function evaluateBenchmarkDiagnostics(m, options) {
  const diagnostics = [];
  if (m.editFileCalls >= 4 && m.redundantSameTurnEditFileCalls >= 3 && m.redundantSameTurnEditFileCalls / m.editFileCalls >= 0.25) {
    const rate = m.redundantSameTurnEditFileCalls / m.editFileCalls;
    diagnostics.push({
      code: "redundant-edit-file",
      severity: "warn",
      message: `Redundant same-turn edit_file calls: ${m.redundantSameTurnEditFileCalls}/${m.editFileCalls} (${pct(rate)}); batch same-file hunks into edit_file(Edits) or multi-file edits into apply_edits (or --cli edit in Swarm workers).`
    });
  }
  const rcTotal = m.agyFastToolCalls.run_checks ?? 0;
  if (rcTotal >= 4 && m.runChecksFullModeBuildTestCalls >= 3 && m.runChecksFullModeBuildTestCalls / rcTotal >= 0.35) {
    const rate = m.runChecksFullModeBuildTestCalls / rcTotal;
    diagnostics.push({
      code: "run-checks-full-overuse",
      severity: "warn",
      message: `run_checks full-mode on build/test checks: ${m.runChecksFullModeBuildTestCalls}/${rcTotal} (${pct(rate)}); omit outputMode to default to "compact" unless inspecting exit-0 warnings.`
    });
  }
  if (rcTotal >= 4 && m.runChecksSingleCommandCalls >= 3 && m.runChecksSingleCommandCalls / rcTotal >= 0.5) {
    const rate = m.runChecksSingleCommandCalls / rcTotal;
    diagnostics.push({
      code: "run-checks-single-cmd",
      severity: "warn",
      message: `Single-command run_checks calls: ${m.runChecksSingleCommandCalls}/${rcTotal} (${pct(rate)}); route standalone single commands and stdout probes to run_command.`
    });
  }
  const cov = options?.coverageMetrics ?? m;
  if (cov.swarmWorkerSessions >= 3 && cov.swarmWorkerSessions - cov.swarmWorkerSessionsWithAgyFast >= 2 && cov.swarmWorkerSessionsWithAgyFast / cov.swarmWorkerSessions < 0.5) {
    const rate = cov.swarmWorkerSessionsWithAgyFast / cov.swarmWorkerSessions;
    diagnostics.push({
      code: "swarm-low-coverage",
      severity: "warn",
      message: `Swarm worker agy-fast coverage is ${cov.swarmWorkerSessionsWithAgyFast}/${cov.swarmWorkerSessions} (${pct(rate)}); include agy-fast swarm-brief --cli guidance in coordinator briefs.`
    });
  }
  return diagnostics;
}
function formatDiagnosticsMarkdown(diagnostics) {
  if (diagnostics.length === 0) return "";
  return [
    "## Actionable Diagnostics",
    "",
    ...diagnostics.map((d) => `- [${d.severity}] ${d.message}`)
  ].join("\n");
}
function formatRunChecksHygieneCell(m) {
  const rc = m.agyFastToolCalls.run_checks ?? 0;
  if (rc === 0) return "-";
  const hasFullSplit = m.runChecksFullModeCalls > 0 && (m.runChecksFullModeBuildTestCalls > 0 || m.runChecksFullModeReadonlyCalls > 0);
  const fullDetail = hasFullSplit ? `${pct(m.runChecksFullModeCalls / rc)}; check:${m.runChecksFullModeBuildTestCalls}, info:${m.runChecksFullModeReadonlyCalls}` : pct(m.runChecksFullModeCalls / rc);
  return `${m.runChecksFullModeCalls}/${rc} (${fullDetail}) / ${m.runChecksSingleCommandCalls}/${rc} (${pct(m.runChecksSingleCommandCalls / rc)})`;
}
function formatLogicalOpsCell(m) {
  const fastTotal = Object.values(m.agyFastToolCalls).reduce((a, b) => a + b, 0);
  return fastTotal > 0 ? `${m.totalLogicalOps} (agy-fast: ${m.agyFastLogicalOps}, ${m.avgAgyFastPacking.toFixed(2)}x avg)` : `${m.totalLogicalOps}`;
}
function formatMetricsMarkdown(m) {
  const fastTotal = Object.values(m.agyFastToolCalls).reduce((a, b) => a + b, 0);
  const rcTotal = m.agyFastToolCalls.run_checks ?? 0;
  const editRedundancy = m.editFileCalls > 0 ? pct(m.redundantSameTurnEditFileCalls / m.editFileCalls) : "0.0%";
  const readonlyShellRatio = m.runCommandCalls > 0 ? pct(m.readonlySearchRunCommandCalls / m.runCommandCalls) : "0.0%";
  const multimodalCell = m.mediaLoadedCount > 0 ? `${m.multimodalHighCtxTurns} (tool:${m.multimodalHighCtxToolTurns}, user-only:${m.multimodalHighCtxUserOnlyTurns}; ${m.mediaLoadedCount} media: user:${m.userMediaCount}, tool:${m.toolMediaCount})` : `${m.multimodalHighCtxTurns} (${m.mediaLoadedCount} media)`;
  const rows = [
    "# agy-fast Transcript Benchmark",
    "",
    "| Metric | Value |",
    "| :--- | ---: |",
    `| Sessions | ${m.sessions} |`,
    ...m.subagentSessions > 0 || m.swarmWorkerSessions > 0 ? [
      `| Session types (main / subagent / swarm) | ${m.mainSessions} / ${m.subagentSessions} / ${m.swarmWorkerSessions} |`
    ] : [],
    `| Sessions using agy-fast | ${m.sessionsWithAgyFast}/${m.sessions} (snapshot: ${m.sessionsWithSnapshot}) |`,
    `| LLM turns | ${m.llmTurns} |`,
    `| Tool calls | ${m.totalToolCalls} |`,
    `| Logical ops (agy-fast avg packing) | ${formatLogicalOpsCell(m)} |`,
    `| LLM turns / 10 logical ops | ${m.turnsPer10LogicalOps.toFixed(2)} |`,
    `| Active time (s) | ${m.activeTimeSec.toFixed(1)} |`,
    `| LLM wait & decode (s) | ${m.llmTimeSec.toFixed(1)} |`,
    `| Multi-tool stream buffer wait (s) | ${m.streamWaitSec.toFixed(1)} |`,
    `| Tool execution time (s) | ${m.toolExecTimeSec.toFixed(1)} |`,
    `| Effective throughput (tok/s) | ${m.effectiveTps.toFixed(1)} |`,
    `| Single-tool turn ratio | ${pct(m.singleToolTurnRatio)} |`,
    `| Consecutive same-tool extra turns | ${m.consecutiveSingleChainsExtraTurns} |`,
    `| Redundant same-turn edit_file ratio | ${editRedundancy} (${m.redundantSameTurnEditFileCalls}/${m.editFileCalls}) |`,
    `| Read-only search shell ratio | ${readonlyShellRatio} (${m.readonlySearchRunCommandCalls}/${m.runCommandCalls}) |`,
    `| Average context size (tokens) | ${m.avgContextTokens.toLocaleString("en-US")} |`,
    ...m.firstTurnContextMedianTokens > 0 ? [
      `| Turn-1 main baseline context (med / avg tokens) | ${m.firstTurnContextMedianTokens.toLocaleString("en-US")} / ${m.firstTurnContextAvgTokens.toLocaleString("en-US")} |`
    ] : [],
    `| Turns >= 150k context | ${pct(m.over150kContextRatio)} |`,
    ...m.over300kContextRatio > 0 ? [`| Turns >= 300k context | ${pct(m.over300kContextRatio)} |`] : [],
    ...m.estimatedThinkingMeanTokens > 0 ? [
      `| Thinking visibility vs. depth (empty-summary / est-hidden med/mean / empty>=200t) | ${pct(m.emptyThinkingSummaryRatio)} / ${m.estimatedThinkingMedianTokens}/${m.estimatedThinkingMeanTokens} tok / ${pct(m.emptySummaryWithHiddenThinkingRatio)} |`
    ] : [],
    ...m.soloUiProgressTurns > 0 ? [`| Solo UI-progress turns (update_focus/update_steps) | ${m.soloUiProgressTurns} |`] : [],
    `| Average Prompt Cache hit rate | ${pct(m.avgCacheHitRate)} |`,
    `| Turn gaps > 60s | ${pct(m.over60sGapRatio)} |`,
    ...m.longSse60sTurns > 0 ? [`| Long SSE turns (>=60s / >=120s) | ${m.longSse60sTurns} / ${m.longSse120sTurns} |`] : [],
    ...m.networkErrorCount > 0 ? [`| Network/SSE disconnect errors | ${m.networkErrorCount} |`] : [],
    ...formatCacheMissRows(m.cacheMissAttribution),
    `| agy-fast tool calls | ${fastTotal} (search:${m.agyFastToolCalls.batch_search}, edit:${m.agyFastToolCalls.apply_edits}, slice:${m.agyFastToolCalls.read_slices}, outline:${m.agyFastToolCalls.quick_outline ?? 0}, check:${rcTotal}; eager:${m.agyEagerCalls}, lazy:${m.agyLazyCalls}${m.agyCliCalls > 0 ? `, cli:${m.agyCliCalls}` : ""}) |`,
    `| agy-fast health (spills / budget-truncs / max-results / errs / verify-fails) | ${m.mcpSpillCalls} / ${m.agyTruncatedCalls} / ${m.agyMaxResultsCappedCalls} / ${m.agyErrorCalls} / ${m.agyVerifyFailedCalls} |`,
    ...rcTotal > 0 ? [`| run_checks hygiene (full-mode / single-cmd) | ${formatRunChecksHygieneCell(m)} |`] : [],
    ...m.agyUnpairedResultCalls > 0 ? [`| agy-fast unpaired results | ${m.agyUnpairedResultCalls} |`] : [],
    ...m.agyCorruptedArgCalls > 0 ? [
      `| agy-fast corrupted-arg calls | ${m.agyCorruptedArgCalls} (wasted ${m.agyCorruptedArgWastedSec.toFixed(1)}s, ${m.agyCorruptedArgWastedOutTokens.toLocaleString("en-US")} out tok) |`
    ] : [],
    ...m.swarmWorkerSessions > 0 ? [
      `| Swarm worker coverage | ${m.swarmWorkerSessionsWithAgyFast}/${m.swarmWorkerSessions} using agy-fast |`
    ] : [],
    `| Parallel batching leaks (same-MCP (diff-MCP) / multi-run_command) | ${m.multiSameMcpTurns} (${m.multiDiffMcpTurns}) / ${m.multiRunCommandTurns} |`,
    `| Multimodal >=180k turns (media loaded) | ${multimodalCell} |`
  ];
  const diagBlock = formatDiagnosticsMarkdown(evaluateBenchmarkDiagnostics(m));
  return (diagBlock ? [...rows, "", diagBlock] : rows).join("\n");
}
function formatCacheMissRows(a) {
  const rows = [];
  if (a.total > 0 || a.compactionResets > 0 || a.contextDilutionTurns > 0) {
    const extras = [];
    if (a.modelSwitch > 0) extras.push(`model:${a.modelSwitch}`);
    if (a.compactionResets > 0) extras.push(`compact:${a.compactionResets}`);
    if (a.contextDilutionTurns > 0) extras.push(`dilute:${a.contextDilutionTurns}`);
    const extraSuffix = extras.length > 0 ? `; ${extras.join(", ")}` : "";
    rows.push(
      `| Prompt Cache misses (active>=60s / idle>=60s / plan / err / async<60s / fast-other) | ${a.total} (${a.activeSlowGap} / ${a.idleOrWaitGap} / ${a.planModeSwitch} / ${a.errorRetry} / ${a.asyncWakeupFast} / ${a.fastReplicaOrPrefixMiss}${extraSuffix}) |`
    );
  }
  if (a.sustainedCollapseRuns > 0) {
    rows.push(
      `| Sustained cache collapse (>=3 consecutive misses) | ${a.sustainedCollapseRuns} runs (${a.sustainedCollapseTurns} turns, max streak: ${a.maxConsecutiveMisses}) |`
    );
  }
  return rows;
}
function formatDelta(before, after) {
  if (before === 0) return after === 0 ? "0.0%" : "n/a";
  const d = (after - before) / before * 100;
  return `${d >= 0 ? "+" : ""}${d.toFixed(1)}%`;
}
function formatCompareMarkdown(before, after, labels = {}) {
  const title = labels.title || "# agy-fast A/B Comparison";
  const beforeCol = labels.before || "Before";
  const afterCol = labels.after || "After";
  const showRunChecksHygiene = (before.agyFastToolCalls.run_checks ?? 0) > 0 || (after.agyFastToolCalls.run_checks ?? 0) > 0;
  const fmtCmpMultimodal = (m) => m.mediaLoadedCount > 0 ? `${m.multimodalHighCtxTurns} (tool:${m.multimodalHighCtxToolTurns}, user:${m.multimodalHighCtxUserOnlyTurns}; u${m.userMediaCount}/t${m.toolMediaCount})` : `${m.multimodalHighCtxTurns}`;
  return [
    title,
    "",
    `| Metric | ${beforeCol} | ${afterCol} | Change |`,
    "| :--- | ---: | ---: | ---: |",
    `| Sessions | ${before.sessions} | ${after.sessions} | - |`,
    `| LLM turns | ${before.llmTurns} | ${after.llmTurns} | ${formatDelta(before.llmTurns, after.llmTurns)} |`,
    `| Tool calls | ${before.totalToolCalls} | ${after.totalToolCalls} | ${formatDelta(before.totalToolCalls, after.totalToolCalls)} |`,
    `| Logical ops (agy-fast avg packing) | ${formatLogicalOpsCell(before)} | ${formatLogicalOpsCell(after)} | ${formatDelta(before.totalLogicalOps, after.totalLogicalOps)} |`,
    `| LLM turns / 10 logical ops | ${before.turnsPer10LogicalOps.toFixed(2)} | ${after.turnsPer10LogicalOps.toFixed(2)} | ${formatDelta(before.turnsPer10LogicalOps, after.turnsPer10LogicalOps)} |`,
    `| Active time (s) | ${before.activeTimeSec.toFixed(1)} | ${after.activeTimeSec.toFixed(1)} | ${formatDelta(before.activeTimeSec, after.activeTimeSec)} |`,
    `| Tool execution time (s) | ${before.toolExecTimeSec.toFixed(1)} | ${after.toolExecTimeSec.toFixed(1)} | ${formatDelta(before.toolExecTimeSec, after.toolExecTimeSec)} |`,
    `| Effective throughput (tok/s) | ${before.effectiveTps.toFixed(1)} | ${after.effectiveTps.toFixed(1)} | ${formatDelta(before.effectiveTps, after.effectiveTps)} |`,
    `| Single-tool turn ratio | ${pct(before.singleToolTurnRatio)} | ${pct(after.singleToolTurnRatio)} | ${formatDelta(before.singleToolTurnRatio, after.singleToolTurnRatio)} |`,
    `| Average context (tokens) | ${before.avgContextTokens} | ${after.avgContextTokens} | ${formatDelta(before.avgContextTokens, after.avgContextTokens)} |`,
    ...before.firstTurnContextMedianTokens > 0 || after.firstTurnContextMedianTokens > 0 ? [
      `| Turn-1 main baseline (med tokens) | ${before.firstTurnContextMedianTokens} | ${after.firstTurnContextMedianTokens} | ${formatDelta(before.firstTurnContextMedianTokens, after.firstTurnContextMedianTokens)} |`
    ] : [],
    ...before.over300kContextRatio > 0 || after.over300kContextRatio > 0 ? [
      `| Turns >= 300k context | ${pct(before.over300kContextRatio)} | ${pct(after.over300kContextRatio)} | ${formatDelta(before.over300kContextRatio, after.over300kContextRatio)} |`
    ] : [],
    ...before.estimatedThinkingMeanTokens > 0 || after.estimatedThinkingMeanTokens > 0 ? [
      `| Empty thinking summary % | ${pct(before.emptyThinkingSummaryRatio)} | ${pct(after.emptyThinkingSummaryRatio)} | ${formatDelta(before.emptyThinkingSummaryRatio, after.emptyThinkingSummaryRatio)} |`,
      `| Est. hidden thinking (med / mean tok) | ${before.estimatedThinkingMedianTokens} / ${before.estimatedThinkingMeanTokens} | ${after.estimatedThinkingMedianTokens} / ${after.estimatedThinkingMeanTokens} | ${formatDelta(before.estimatedThinkingMeanTokens, after.estimatedThinkingMeanTokens)} |`
    ] : [],
    ...before.soloUiProgressTurns > 0 || after.soloUiProgressTurns > 0 ? [
      `| Solo UI-progress turns | ${before.soloUiProgressTurns} | ${after.soloUiProgressTurns} | ${formatDelta(before.soloUiProgressTurns, after.soloUiProgressTurns)} |`
    ] : [],
    `| Prompt Cache hit rate | ${pct(before.avgCacheHitRate)} | ${pct(after.avgCacheHitRate)} | ${formatDelta(before.avgCacheHitRate, after.avgCacheHitRate)} |`,
    `| Turn gaps > 60s | ${pct(before.over60sGapRatio)} | ${pct(after.over60sGapRatio)} | ${formatDelta(before.over60sGapRatio, after.over60sGapRatio)} |`,
    ...before.longSse60sTurns > 0 || after.longSse60sTurns > 0 ? [
      `| Long SSE turns (>=60s / >=120s) | ${before.longSse60sTurns} / ${before.longSse120sTurns} | ${after.longSse60sTurns} / ${after.longSse120sTurns} | ${formatDelta(before.longSse60sTurns, after.longSse60sTurns)} / ${formatDelta(before.longSse120sTurns, after.longSse120sTurns)} |`
    ] : [],
    ...before.networkErrorCount > 0 || after.networkErrorCount > 0 ? [
      `| Network/SSE disconnect errors | ${before.networkErrorCount} | ${after.networkErrorCount} | ${formatDelta(before.networkErrorCount, after.networkErrorCount)} |`
    ] : [],
    ...before.cacheMissAttribution.total > 0 || after.cacheMissAttribution.total > 0 ? [
      `| Prompt Cache misses (non-compact) | ${before.cacheMissAttribution.total} | ${after.cacheMissAttribution.total} | ${formatDelta(before.cacheMissAttribution.total, after.cacheMissAttribution.total)} |`
    ] : [],
    ...before.cacheMissAttribution.sustainedCollapseRuns > 0 || after.cacheMissAttribution.sustainedCollapseRuns > 0 ? [
      `| Sustained cache collapse (>=3 misses) | ${before.cacheMissAttribution.sustainedCollapseRuns} runs (${before.cacheMissAttribution.sustainedCollapseTurns}t) | ${after.cacheMissAttribution.sustainedCollapseRuns} runs (${after.cacheMissAttribution.sustainedCollapseTurns}t) | - |`
    ] : [],
    `| agy-fast MCP spills (output.txt) | ${before.mcpSpillCalls} | ${after.mcpSpillCalls} | ${formatDelta(before.mcpSpillCalls, after.mcpSpillCalls)} |`,
    `| agy-fast budget truncations | ${before.agyTruncatedCalls} | ${after.agyTruncatedCalls} | ${formatDelta(before.agyTruncatedCalls, after.agyTruncatedCalls)} |`,
    `| agy-fast maxResults caps | ${before.agyMaxResultsCappedCalls} | ${after.agyMaxResultsCappedCalls} | ${formatDelta(before.agyMaxResultsCappedCalls, after.agyMaxResultsCappedCalls)} |`,
    `| agy-fast tool errors | ${before.agyErrorCalls} | ${after.agyErrorCalls} | ${formatDelta(before.agyErrorCalls, after.agyErrorCalls)} |`,
    `| agy-fast verify failures | ${before.agyVerifyFailedCalls} | ${after.agyVerifyFailedCalls} | ${formatDelta(before.agyVerifyFailedCalls, after.agyVerifyFailedCalls)} |`,
    ...showRunChecksHygiene ? [
      `| run_checks hygiene (full-mode / single-cmd) | ${formatRunChecksHygieneCell(before)} | ${formatRunChecksHygieneCell(after)} | - |`
    ] : [],
    before.agyCliCalls > 0 || after.agyCliCalls > 0 ? `| agy-fast dispatch (eager / lazy / cli) | ${before.agyEagerCalls} / ${before.agyLazyCalls} / ${before.agyCliCalls} | ${after.agyEagerCalls} / ${after.agyLazyCalls} / ${after.agyCliCalls} | - |` : `| agy-fast dispatch (eager / lazy) | ${before.agyEagerCalls} / ${before.agyLazyCalls} | ${after.agyEagerCalls} / ${after.agyLazyCalls} | - |`,
    `| Parallel leaks (same-MCP (diff-MCP) / multi-run_command) | ${before.multiSameMcpTurns} (${before.multiDiffMcpTurns}) / ${before.multiRunCommandTurns} | ${after.multiSameMcpTurns} (${after.multiDiffMcpTurns}) / ${after.multiRunCommandTurns} | - |`,
    `| Multimodal >=180k turns | ${fmtCmpMultimodal(before)} | ${fmtCmpMultimodal(after)} | ${formatDelta(before.multimodalHighCtxTurns, after.multimodalHighCtxTurns)} |`
  ].join("\n");
}
function formatUsageSplitMarkdown(split) {
  const { overall, withoutAgyFast: wo, withAgyFast: wf } = split;
  const editRed = (m) => m.editFileCalls > 0 ? m.redundantSameTurnEditFileCalls / m.editFileCalls : 0;
  const roShell = (m) => m.runCommandCalls > 0 ? m.readonlySearchRunCommandCalls / m.runCommandCalls : 0;
  const fastSum = (m) => Object.values(m.agyFastToolCalls).reduce((a, b) => a + b, 0);
  const hasMixedSessionKinds = overall.subagentSessions > 0 || overall.swarmWorkerSessions > 0;
  const fmtKinds = (m) => `${m.mainSessions} / ${m.subagentSessions} / ${m.swarmWorkerSessions}`;
  const fmtSplitMultimodal = (m) => m.mediaLoadedCount > 0 ? `${m.multimodalHighCtxTurns} (tool:${m.multimodalHighCtxToolTurns}, user:${m.multimodalHighCtxUserOnlyTurns}; u${m.userMediaCount}/t${m.toolMediaCount})` : `${m.multimodalHighCtxTurns} (${m.mediaLoadedCount})`;
  const topDelta = (before, after) => wo.sessions > 0 && wf.sessions > 0 ? formatDelta(before, after) : "-";
  const lines = [
    "# agy-fast Usage Split Benchmark",
    "",
    "| Metric | Overall | Without agy-fast | With agy-fast | With vs Without |",
    "| :--- | ---: | ---: | ---: | ---: |",
    `| Sessions | ${overall.sessions} | ${wo.sessions} | ${wf.sessions} | - |`,
    ...hasMixedSessionKinds ? [
      `| Session types (main / subagent / swarm) | ${fmtKinds(overall)} | ${fmtKinds(wo)} | ${fmtKinds(wf)} | - |`
    ] : [],
    `| Sessions with snapshot | ${overall.sessionsWithSnapshot} | ${wo.sessionsWithSnapshot} | ${wf.sessionsWithSnapshot} | - |`,
    `| LLM turns | ${overall.llmTurns} | ${wo.llmTurns} | ${wf.llmTurns} | - |`,
    `| Tool calls | ${overall.totalToolCalls} | ${wo.totalToolCalls} | ${wf.totalToolCalls} | - |`,
    `| Logical ops (agy-fast avg packing) | ${formatLogicalOpsCell(overall)} | ${wo.totalLogicalOps} | ${formatLogicalOpsCell(wf)} | - |`,
    `| LLM turns / 10 logical ops | ${overall.turnsPer10LogicalOps.toFixed(2)} | ${wo.turnsPer10LogicalOps.toFixed(2)} | ${wf.turnsPer10LogicalOps.toFixed(2)} | ${topDelta(wo.turnsPer10LogicalOps, wf.turnsPer10LogicalOps)} |`,
    `| Active time (s) | ${overall.activeTimeSec.toFixed(1)} | ${wo.activeTimeSec.toFixed(1)} | ${wf.activeTimeSec.toFixed(1)} | - |`,
    `| Multi-tool stream wait (s) | ${overall.streamWaitSec.toFixed(1)} | ${wo.streamWaitSec.toFixed(1)} | ${wf.streamWaitSec.toFixed(1)} | - |`,
    `| Effective throughput (tok/s) | ${overall.effectiveTps.toFixed(1)} | ${wo.effectiveTps.toFixed(1)} | ${wf.effectiveTps.toFixed(1)} | ${topDelta(wo.effectiveTps, wf.effectiveTps)} |`,
    `| Single-tool turn ratio | ${pct(overall.singleToolTurnRatio)} | ${pct(wo.singleToolTurnRatio)} | ${pct(wf.singleToolTurnRatio)} | ${topDelta(wo.singleToolTurnRatio, wf.singleToolTurnRatio)} |`,
    `| Redundant same-turn edit_file ratio | ${pct(editRed(overall))} | ${pct(editRed(wo))} | ${pct(editRed(wf))} | ${topDelta(editRed(wo), editRed(wf))} |`,
    `| Read-only search shell ratio | ${pct(roShell(overall))} | ${pct(roShell(wo))} | ${pct(roShell(wf))} | ${topDelta(roShell(wo), roShell(wf))} |`,
    `| Average context (tokens) | ${overall.avgContextTokens.toLocaleString("en-US")} | ${wo.avgContextTokens.toLocaleString("en-US")} | ${wf.avgContextTokens.toLocaleString("en-US")} | ${topDelta(wo.avgContextTokens, wf.avgContextTokens)} |`,
    ...overall.over300kContextRatio > 0 ? [
      `| Turns >= 300k context | ${pct(overall.over300kContextRatio)} | ${pct(wo.over300kContextRatio)} | ${pct(wf.over300kContextRatio)} | ${topDelta(wo.over300kContextRatio, wf.over300kContextRatio)} |`
    ] : [],
    `| Prompt Cache hit rate | ${pct(overall.avgCacheHitRate)} | ${pct(wo.avgCacheHitRate)} | ${pct(wf.avgCacheHitRate)} | ${topDelta(wo.avgCacheHitRate, wf.avgCacheHitRate)} |`,
    `| Turn gaps > 60s | ${pct(overall.over60sGapRatio)} | ${pct(wo.over60sGapRatio)} | ${pct(wf.over60sGapRatio)} | ${topDelta(wo.over60sGapRatio, wf.over60sGapRatio)} |`,
    ...overall.longSse60sTurns > 0 ? [
      `| Long SSE turns (>=60s / >=120s) | ${overall.longSse60sTurns} / ${overall.longSse120sTurns} | ${wo.longSse60sTurns} / ${wo.longSse120sTurns} | ${wf.longSse60sTurns} / ${wf.longSse120sTurns} | - |`
    ] : [],
    ...overall.networkErrorCount > 0 ? [
      `| Network/SSE disconnect errors | ${overall.networkErrorCount} | ${wo.networkErrorCount} | ${wf.networkErrorCount} | - |`
    ] : [],
    ...overall.cacheMissAttribution.total > 0 ? [
      `| Prompt Cache misses (non-compact) | ${overall.cacheMissAttribution.total} | ${wo.cacheMissAttribution.total} | ${wf.cacheMissAttribution.total} | ${topDelta(wo.cacheMissAttribution.total, wf.cacheMissAttribution.total)} |`
    ] : [],
    ...overall.cacheMissAttribution.sustainedCollapseRuns > 0 ? [
      `| Sustained cache collapse (>=3 misses) | ${overall.cacheMissAttribution.sustainedCollapseRuns} runs (${overall.cacheMissAttribution.sustainedCollapseTurns}t) | ${wo.cacheMissAttribution.sustainedCollapseRuns} runs (${wo.cacheMissAttribution.sustainedCollapseTurns}t) | ${wf.cacheMissAttribution.sustainedCollapseRuns} runs (${wf.cacheMissAttribution.sustainedCollapseTurns}t) | - |`
    ] : [],
    `| agy-fast tool calls | ${fastSum(overall)} (eager:${overall.agyEagerCalls}, lazy:${overall.agyLazyCalls}${overall.agyCliCalls > 0 ? `, cli:${overall.agyCliCalls}` : ""}) | 0 | ${fastSum(wf)} (search:${wf.agyFastToolCalls.batch_search}, edit:${wf.agyFastToolCalls.apply_edits}, slice:${wf.agyFastToolCalls.read_slices}, outline:${wf.agyFastToolCalls.quick_outline ?? 0}, check:${wf.agyFastToolCalls.run_checks}; eager:${wf.agyEagerCalls}, lazy:${wf.agyLazyCalls}${wf.agyCliCalls > 0 ? `, cli:${wf.agyCliCalls}` : ""}) | - |`,
    `| agy-fast health (spills / budget-truncs / max-results / errs / verify-fails) | ${overall.mcpSpillCalls} / ${overall.agyTruncatedCalls} / ${overall.agyMaxResultsCappedCalls} / ${overall.agyErrorCalls} / ${overall.agyVerifyFailedCalls} | 0 / 0 / 0 / 0 / 0 | ${wf.mcpSpillCalls} / ${wf.agyTruncatedCalls} / ${wf.agyMaxResultsCappedCalls} / ${wf.agyErrorCalls} / ${wf.agyVerifyFailedCalls} | - |`,
    ...(overall.agyFastToolCalls.run_checks ?? 0) > 0 ? [
      `| run_checks hygiene (full-mode / single-cmd) | ${formatRunChecksHygieneCell(overall)} | - | ${formatRunChecksHygieneCell(wf)} | - |`
    ] : [],
    ...overall.agyUnpairedResultCalls > 0 ? [
      `| agy-fast unpaired results | ${overall.agyUnpairedResultCalls} | 0 | ${wf.agyUnpairedResultCalls} | - |`
    ] : [],
    ...overall.agyCorruptedArgCalls > 0 ? [
      `| agy-fast corrupted-arg calls | ${overall.agyCorruptedArgCalls} (${overall.agyCorruptedArgWastedSec.toFixed(1)}s) | 0 | ${wf.agyCorruptedArgCalls} (${wf.agyCorruptedArgWastedSec.toFixed(1)}s) | - |`
    ] : [],
    ...overall.swarmWorkerSessions > 0 ? [
      `| Swarm worker sessions | ${overall.swarmWorkerSessions} | ${wo.swarmWorkerSessions} | ${wf.swarmWorkerSessions} | - |`
    ] : [],
    `| Parallel leaks (same-MCP (diff-MCP) / multi-run_command) | ${overall.multiSameMcpTurns} (${overall.multiDiffMcpTurns}) / ${overall.multiRunCommandTurns} | ${wo.multiSameMcpTurns} (${wo.multiDiffMcpTurns}) / ${wo.multiRunCommandTurns} | ${wf.multiSameMcpTurns} (${wf.multiDiffMcpTurns}) / ${wf.multiRunCommandTurns} | - |`,
    `| Multimodal >=180k turns (media) | ${fmtSplitMultimodal(overall)} | ${fmtSplitMultimodal(wo)} | ${fmtSplitMultimodal(wf)} | - |`
  ];
  const appendSessionKindTable = (heading, bucket) => {
    if (!hasMixedSessionKinds || !bucket || bucket.overall.sessions <= 0) return;
    const ko = bucket.overall;
    const kwo = bucket.withoutAgyFast;
    const kwf = bucket.withAgyFast;
    const delta = (before, after) => kwo.sessions > 0 && kwf.sessions > 0 ? formatDelta(before, after) : "-";
    lines.push(
      "",
      heading,
      "",
      "| Metric | Overall | Without agy-fast | With agy-fast | With vs Without |",
      "| :--- | ---: | ---: | ---: | ---: |",
      `| Sessions | ${ko.sessions} | ${kwo.sessions} | ${kwf.sessions} | - |`,
      `| LLM turns | ${ko.llmTurns} | ${kwo.llmTurns} | ${kwf.llmTurns} | - |`,
      `| Logical ops (agy-fast avg packing) | ${formatLogicalOpsCell(ko)} | ${kwo.totalLogicalOps} | ${formatLogicalOpsCell(kwf)} | - |`,
      `| LLM turns / 10 logical ops | ${ko.turnsPer10LogicalOps.toFixed(2)} | ${kwo.turnsPer10LogicalOps.toFixed(2)} | ${kwf.turnsPer10LogicalOps.toFixed(2)} | ${delta(kwo.turnsPer10LogicalOps, kwf.turnsPer10LogicalOps)} |`,
      `| Effective throughput (tok/s) | ${ko.effectiveTps.toFixed(1)} | ${kwo.effectiveTps.toFixed(1)} | ${kwf.effectiveTps.toFixed(1)} | ${delta(kwo.effectiveTps, kwf.effectiveTps)} |`,
      `| Average context (tokens) | ${ko.avgContextTokens.toLocaleString("en-US")} | ${kwo.avgContextTokens.toLocaleString("en-US")} | ${kwf.avgContextTokens.toLocaleString("en-US")} | ${delta(kwo.avgContextTokens, kwf.avgContextTokens)} |`,
      `| Prompt Cache hit rate | ${pct(ko.avgCacheHitRate)} | ${pct(kwo.avgCacheHitRate)} | ${pct(kwf.avgCacheHitRate)} | ${delta(kwo.avgCacheHitRate, kwf.avgCacheHitRate)} |`,
      `| Turn gaps > 60s | ${pct(ko.over60sGapRatio)} | ${pct(kwo.over60sGapRatio)} | ${pct(kwf.over60sGapRatio)} | ${delta(kwo.over60sGapRatio, kwf.over60sGapRatio)} |`
    );
  };
  appendSessionKindTable("## Main Sessions Only (Apples-to-Apples)", split.bySessionKind?.main);
  appendSessionKindTable("## Subagent Sessions Only", split.bySessionKind?.subagent);
  appendSessionKindTable("## Swarm Worker Sessions Only", split.bySessionKind?.swarm);
  if (wf.sessions > 0) {
    const wfDiagBlock = formatDiagnosticsMarkdown(
      evaluateBenchmarkDiagnostics(wf, { coverageMetrics: overall })
    );
    if (wfDiagBlock) {
      lines.push("", wfDiagBlock);
    }
  }
  return lines.join("\n");
}

// src/utils/benchmark-cli-helpers.ts
import { promises as fs2 } from "node:fs";
import os from "node:os";
import path2 from "node:path";
var MAX_RELATIVE_TIME_VALUE = 36500;
var MAX_DAYS_VALUE = 3650;
var MAX_TIME_FILTER_LENGTH = 64;
var POSITIVE_INT_RE = /^\d{1,16}$/;
var RELATIVE_TIME_RE = /^(\d{1,5})([mhdw])$/i;
var ISO_DATE_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](.+))?$/i;
var ISO_TIME_PART_RE = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?: ?(?:(z)|([+-])(\d{2}):?(\d{2})))?$/i;
function hasUnsafeControlChars(value) {
  return value.includes("\0") || value.includes("\r") || value.includes("\n");
}
function getEnvValue(env, key, platform) {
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
function getPathApi(platform) {
  if (platform === process.platform) return path2;
  return platform === "win32" ? path2.win32 : path2.posix;
}
function parsePositiveInt(raw, max = Number.MAX_SAFE_INTEGER) {
  if (!POSITIVE_INT_RE.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || n > max) return null;
  return n;
}
function isLeapYear(year) {
  return year % 4 === 0 && year % 100 !== 0 || year % 400 === 0;
}
function daysInMonth(year, month) {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}
function isValidCalendarDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  if (month < 1 || month > 12) return false;
  return day >= 1 && day <= daysInMonth(year, month);
}
function parseTimeFilter(raw, opts = {}) {
  if (typeof raw !== "string" || hasUnsafeControlChars(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_TIME_FILTER_LENGTH) return null;
  const nowMs = opts.nowMs ?? Date.now();
  if (!Number.isFinite(nowMs)) return null;
  const endOfDayIfDateOnly = opts.endOfDayIfDateOnly ?? false;
  const lower = trimmed.toLowerCase();
  if (lower === "now") {
    return nowMs;
  }
  if (lower === "today" || lower === "yesterday") {
    const d = new Date(nowMs);
    const year2 = d.getFullYear();
    const month2 = d.getMonth();
    const day2 = d.getDate() - (lower === "yesterday" ? 1 : 0);
    const boundary = endOfDayIfDateOnly ? new Date(year2, month2, day2, 23, 59, 59, 999) : new Date(year2, month2, day2, 0, 0, 0, 0);
    const ms2 = boundary.getTime();
    return Number.isFinite(ms2) ? ms2 : null;
  }
  const relMatch = RELATIVE_TIME_RE.exec(trimmed);
  if (relMatch) {
    const amount = Number(relMatch[1]);
    if (!Number.isSafeInteger(amount) || amount < 1 || amount > MAX_RELATIVE_TIME_VALUE) {
      return null;
    }
    const unit = relMatch[2].toLowerCase();
    const unitMs = unit === "m" ? 6e4 : unit === "h" ? 36e5 : unit === "d" ? 864e5 : 7 * 864e5;
    const ms2 = nowMs - amount * unitMs;
    return Number.isFinite(ms2) ? ms2 : null;
  }
  const isoMatch = ISO_DATE_PREFIX_RE.exec(trimmed);
  if (!isoMatch) return null;
  const yearStr = isoMatch[1];
  const monthStr = isoMatch[2];
  const dayStr = isoMatch[3];
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  if (!isValidCalendarDate(year, month, day)) return null;
  const timePart = isoMatch[4];
  if (timePart === void 0) {
    const normalized2 = endOfDayIfDateOnly ? `${yearStr}-${monthStr}-${dayStr}T23:59:59.999Z` : `${yearStr}-${monthStr}-${dayStr}T00:00:00.000Z`;
    const ms2 = Date.parse(normalized2);
    return Number.isFinite(ms2) ? ms2 : null;
  }
  const timeMatch = ISO_TIME_PART_RE.exec(timePart);
  if (!timeMatch) return null;
  const hourStr = timeMatch[1];
  const minStr = timeMatch[2];
  const secStr = timeMatch[3] ?? "00";
  const fracStr = timeMatch[4];
  const zFlag = timeMatch[5];
  const tzSign = timeMatch[6];
  const tzHourStr = timeMatch[7];
  const tzMinStr = timeMatch[8];
  const hour = Number(hourStr);
  const min = Number(minStr);
  const sec = Number(secStr);
  if (hour > 23 || min > 59 || sec > 59) return null;
  let tzPart = "";
  if (zFlag) {
    tzPart = "Z";
  } else if (tzSign && tzHourStr && tzMinStr) {
    const tzHour = Number(tzHourStr);
    const tzMin = Number(tzMinStr);
    if (tzHour > 23 || tzMin > 59) return null;
    tzPart = `${tzSign}${tzHourStr}:${tzMinStr}`;
  }
  const msPart = fracStr ? `.${fracStr.padEnd(3, "0").slice(0, 3)}` : "";
  const normalized = `${yearStr}-${monthStr}-${dayStr}T${hourStr}:${minStr}:${secStr}${msPart}${tzPart}`;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}
function getHomeDir(env = process.env, platform = process.platform) {
  if (platform === "win32") {
    const userProfile = getEnvValue(env, "USERPROFILE", platform)?.trim();
    if (userProfile) return userProfile;
    const drive = getEnvValue(env, "HOMEDRIVE", platform)?.trim();
    const homePath = getEnvValue(env, "HOMEPATH", platform)?.trim();
    if (drive && homePath) return `${drive}${homePath}`;
    const home = getEnvValue(env, "HOME", platform)?.trim();
    if (home) return home;
    return os.homedir();
  }
  return env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();
}
function expandHomePath(rawPath, env = process.env, platform = process.platform) {
  if (typeof rawPath !== "string" || hasUnsafeControlChars(rawPath)) {
    return null;
  }
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  if (trimmed === "~") {
    const home = getHomeDir(env, platform);
    return hasUnsafeControlChars(home) ? null : home;
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    const home = getHomeDir(env, platform);
    if (hasUnsafeControlChars(home)) return null;
    const rest = trimmed.slice(2);
    const pathApi = getPathApi(platform);
    return rest ? pathApi.join(home, rest) : home;
  }
  return trimmed;
}
async function discoverLocalBrainDirs(env = process.env, platform = process.platform) {
  const pathApi = getPathApi(platform);
  const home = getHomeDir(env, platform);
  const seen = /* @__PURE__ */ new Set();
  const dirs = [];
  const addDir = (p) => {
    const resolved = pathApi.resolve(p);
    const key = platform === "win32" || platform === "darwin" ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) return;
    seen.add(key);
    dirs.push(resolved);
  };
  if (home && !hasUnsafeControlChars(home)) {
    addDir(pathApi.join(home, ".gemini", "antigravity", "brain"));
    addDir(pathApi.join(home, ".gemini", "antigravity-acp", "brain"));
    addDir(pathApi.join(home, ".gemini", "antigravity-cli", "brain"));
    addDir(pathApi.join(home, ".gemini", "antigravity-ide", "brain"));
  }
  const addIfExistingDir = async (p) => {
    try {
      const st = await fs2.stat(p);
      if (st.isDirectory()) addDir(p);
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err && typeof err.code === "string" ? err.code : "";
      if (code === "EACCES" || code === "EPERM") {
        addDir(p);
      }
    }
  };
  if (home && !hasUnsafeControlChars(home)) {
    const t3ProvidersDir = pathApi.join(
      home,
      ".t3",
      "userdata",
      "providers",
      "antigravity"
    );
    try {
      const entries = await fs2.readdir(t3ProvidersDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        await addIfExistingDir(
          pathApi.join(t3ProvidersDir, entry.name, "antigravity-acp", "brain")
        );
      }
    } catch {
    }
  }
  const rawGeminiHome = getEnvValue(env, "GEMINI_HOME", platform);
  if (rawGeminiHome !== void 0) {
    const expandedGeminiHome = expandHomePath(rawGeminiHome, env, platform);
    if (expandedGeminiHome) {
      const resolvedGeminiHome = pathApi.resolve(expandedGeminiHome);
      await addIfExistingDir(
        pathApi.join(resolvedGeminiHome, "antigravity", "brain")
      );
      await addIfExistingDir(
        pathApi.join(resolvedGeminiHome, "antigravity-acp", "brain")
      );
      await addIfExistingDir(
        pathApi.join(resolvedGeminiHome, "antigravity-cli", "brain")
      );
      await addIfExistingDir(
        pathApi.join(resolvedGeminiHome, "antigravity-ide", "brain")
      );
    }
  }
  const rawAppDataDir = getEnvValue(env, "ANTIGRAVITY_APP_DATA_DIR", platform);
  if (rawAppDataDir !== void 0) {
    const expandedAppDataDir = expandHomePath(rawAppDataDir, env, platform);
    if (expandedAppDataDir) {
      const resolvedAppDataDir = pathApi.resolve(expandedAppDataDir);
      await addIfExistingDir(pathApi.join(resolvedAppDataDir, "brain"));
    }
  }
  return dirs;
}
function resolveSurfaceBrainDirs(env = process.env, platform = process.platform) {
  const pathApi = getPathApi(platform);
  const rawGeminiHome = getEnvValue(env, "GEMINI_HOME", platform);
  if (rawGeminiHome !== void 0) {
    if (hasUnsafeControlChars(rawGeminiHome)) {
      throw new Error("GEMINI_HOME contains invalid control characters");
    }
    const expanded = expandHomePath(rawGeminiHome, env, platform);
    if (expanded) {
      const geminiRoot2 = pathApi.resolve(expanded);
      return {
        desktopBrain: pathApi.join(geminiRoot2, "antigravity", "brain"),
        cliBrain: pathApi.join(geminiRoot2, "antigravity-cli", "brain"),
        fromGeminiHome: true
      };
    }
  }
  const home = getHomeDir(env, platform);
  if (hasUnsafeControlChars(home)) {
    throw new Error("Home directory path contains invalid control characters");
  }
  const geminiRoot = pathApi.join(home, ".gemini");
  return {
    desktopBrain: pathApi.join(geminiRoot, "antigravity", "brain"),
    cliBrain: pathApi.join(geminiRoot, "antigravity-cli", "brain"),
    fromGeminiHome: false
  };
}
function formatAnalyzeZeroSessionHint(opts) {
  const { targets, isLocal, hasTimeFilter } = opts;
  const maxPaths = 3;
  let line1;
  if (isLocal && targets.length > 0) {
    line1 = `Hint: no matching sessions found across ${targets.length} scanned local brain dir(s).`;
  } else if (targets.length <= maxPaths) {
    line1 = `Hint: no matching sessions found in ${targets.join(", ")}.`;
  } else {
    line1 = `Hint: no matching sessions found across ${targets.length} scanned path(s) (e.g. ${targets.slice(0, maxPaths).join(", ")}).`;
  }
  const line2 = hasTimeFilter ? "Active time filter (--since/--until/--days) may have excluded older sessions; try a wider window or omit it." : isLocal ? "Verify transcripts exist under ~/.gemini/*/brain (or pass an explicit transcript path)." : "Verify the target contains Antigravity transcript.jsonl or transcript_full.jsonl files.";
  return `${line1}
${line2}
`;
}
function formatSurfacesZeroSessionHint(opts) {
  const {
    desktopBrain,
    cliBrain,
    desktopSessions,
    cliSessions,
    hasTimeFilter,
    fromGeminiHome
  } = opts;
  if (desktopSessions > 0 && cliSessions > 0) return null;
  const missing = [];
  if (desktopSessions === 0) missing.push(`Desktop 2.0 (${desktopBrain})`);
  if (cliSessions === 0) missing.push(`CLI (${cliBrain})`);
  const line1 = `Hint: 0 matching sessions found for ${missing.join(" and ")}.`;
  const details = [];
  if (hasTimeFilter) {
    details.push(
      "Active time filter (--since/--until/--days) may have excluded older sessions"
    );
  }
  if (fromGeminiHome) {
    details.push(
      "GEMINI_HOME is explicitly set (unset GEMINI_HOME to scan ~/.gemini)"
    );
  }
  if (details.length === 0) {
    return `${line1}
`;
  }
  return `${line1}
${details.join("; ")}.
`;
}
function isPermissionDeniedSkipped(item) {
  if (item.code === "EACCES" || item.code === "EPERM") return true;
  return /\b(?:EACCES|EPERM)\b/.test(item.reason);
}
function formatSkippedFilesWarning(skippedFiles) {
  if (skippedFiles.length === 0) return null;
  const maxShown = 10;
  const lines = [
    `Warning: skipped ${skippedFiles.length} unreadable/corrupted transcript file(s):`
  ];
  for (const item of skippedFiles.slice(0, maxShown)) {
    lines.push(`  - ${item.path}: ${item.reason}`);
  }
  if (skippedFiles.length > maxShown) {
    lines.push(`  ... and ${skippedFiles.length - maxShown} more`);
  }
  const permissionDenied = skippedFiles.filter(isPermissionDeniedSkipped);
  if (permissionDenied.length > 0) {
    const codes = [
      ...new Set(
        permissionDenied.map((item) => {
          if (item.code === "EACCES" || item.code === "EPERM") return item.code;
          const match = /\b(EACCES|EPERM)\b/.exec(item.reason);
          return match ? match[1] : "EACCES/EPERM";
        })
      )
    ];
    const codeLabel = codes.length === 1 ? codes[0] : "EACCES/EPERM";
    lines.push(
      `Hint: ${permissionDenied.length} skipped path(s) blocked by permission denied (${codeLabel}) \u2014 check agent/OS sandbox read access to the brain directory or run outside sandbox.`
    );
  }
  return `${lines.join("\n")}
`;
}

// src/benchmark.ts
function warnSkippedFiles(skippedFiles) {
  const warning = formatSkippedFilesWarning(skippedFiles);
  if (warning) {
    process.stderr.write(warning);
  }
}
async function assertPathsExist(paths) {
  for (const p of paths) {
    try {
      await fs3.stat(path3.resolve(p));
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err && typeof err.code === "string" ? err.code : "";
      if (code === "EACCES" || code === "EPERM") {
        process.stderr.write(
          `Error: permission denied (${code}) accessing path: ${p} \u2014 check agent/OS sandbox read access to the brain directory or run outside sandbox
`
        );
      } else {
        process.stderr.write(`Error: path does not exist: ${p}
`);
      }
      return false;
    }
  }
  return true;
}
function warnInvalidEnvDirs(env = process.env) {
  const envVars = ["GEMINI_HOME", "ANTIGRAVITY_APP_DATA_DIR"];
  for (const name of envVars) {
    const val = env[name];
    if (typeof val === "string" && hasUnsafeControlChars(val)) {
      process.stderr.write(
        `Warning: ignoring ${name} because it contains invalid control characters
`
      );
    }
  }
}
function parseTimeOption(flagName, raw, fromEquals, endOfDayIfDateOnly, nowMs) {
  if (raw === void 0 || !fromEquals && raw.startsWith("--")) {
    process.stderr.write(
      `Error: ${flagName} requires a value (ISO-8601 date/timestamp or relative window like 7d, 24h, today, yesterday)
`
    );
    return null;
  }
  const parsed = parseTimeFilter(raw, { endOfDayIfDateOnly, nowMs });
  if (parsed === null) {
    process.stderr.write(
      `Error: ${flagName} must be a valid ISO-8601 date/timestamp or relative window (e.g. 2026-11-19, 7d, 24h, 30m, 2w, today, yesterday, now)
`
    );
    return null;
  }
  return parsed;
}
function createSharedWindowState() {
  return { hasSince: false, hasDays: false };
}
function tryConsumeSharedWindowFlag(args, index, state, nowMs) {
  const a = args[index];
  if (a === "--recent" || a.startsWith("--recent=")) {
    const fromEquals = a.startsWith("--recent=");
    const nextIndex = fromEquals ? index : index + 1;
    const raw = fromEquals ? a.slice("--recent=".length) : args[nextIndex];
    const parsed = raw !== void 0 ? parsePositiveInt(raw) : null;
    if (parsed === null) {
      process.stderr.write("Error: --recent must be a positive integer\n");
      return { kind: "error" };
    }
    state.recent = parsed;
    return { kind: "consumed", nextIndex };
  }
  if (a === "--since" || a.startsWith("--since=")) {
    const fromEquals = a.startsWith("--since=");
    const nextIndex = fromEquals ? index : index + 1;
    const raw = fromEquals ? a.slice("--since=".length) : args[nextIndex];
    const parsed = parseTimeOption("--since", raw, fromEquals, false, nowMs);
    if (parsed === null) return { kind: "error" };
    state.sinceMs = parsed;
    state.hasSince = true;
    return { kind: "consumed", nextIndex };
  }
  if (a === "--until" || a.startsWith("--until=")) {
    const fromEquals = a.startsWith("--until=");
    const nextIndex = fromEquals ? index : index + 1;
    const raw = fromEquals ? a.slice("--until=".length) : args[nextIndex];
    const parsed = parseTimeOption("--until", raw, fromEquals, true, nowMs);
    if (parsed === null) return { kind: "error" };
    state.untilMs = parsed;
    return { kind: "consumed", nextIndex };
  }
  if (a === "--days" || a.startsWith("--days=")) {
    const fromEquals = a.startsWith("--days=");
    const nextIndex = fromEquals ? index : index + 1;
    const raw = fromEquals ? a.slice("--days=".length) : args[nextIndex];
    const parsed = raw !== void 0 ? parsePositiveInt(raw, MAX_DAYS_VALUE) : null;
    if (parsed === null) {
      process.stderr.write(
        `Error: --days must be a positive integer between 1 and ${MAX_DAYS_VALUE}
`
      );
      return { kind: "error" };
    }
    state.days = parsed;
    state.hasDays = true;
    return { kind: "consumed", nextIndex };
  }
  return { kind: "unmatched" };
}
function finalizeTimeWindow(state, nowMs) {
  if (state.hasDays && state.hasSince) {
    process.stderr.write("Error: --days cannot be combined with --since\n");
    return null;
  }
  const sinceMs = state.days !== void 0 ? nowMs - state.days * 864e5 : state.sinceMs;
  const { recent, untilMs } = state;
  if (sinceMs !== void 0 && untilMs !== void 0 && sinceMs > untilMs) {
    process.stderr.write(
      state.hasDays ? "Error: --days window starts after --until\n" : "Error: --since must be earlier than or equal to --until\n"
    );
    return null;
  }
  const resolved = {};
  if (recent !== void 0) resolved.recent = recent;
  if (sinceMs !== void 0) resolved.sinceMs = sinceMs;
  if (untilMs !== void 0) resolved.untilMs = untilMs;
  return resolved;
}
function printUsage() {
  process.stdout.write(
    [
      "Usage:",
      "  node dist/benchmark.mjs analyze <path...> [--recent <N>] [--since <TIME>] [--until <TIME>] [--days <N>] [--split-usage] [--json]",
      "  node dist/benchmark.mjs analyze --local [--recent <N>] [--since <TIME>] [--until <TIME>] [--days <N>] [--split-usage] [--json]",
      "  node dist/benchmark.mjs compare --before <path> --after <path> [--recent <N>] [--since <TIME>] [--until <TIME>] [--days <N>] [--json]",
      "  node dist/benchmark.mjs compare --surfaces [--recent <N>] [--since <TIME>] [--until <TIME>] [--days <N>] [--json]",
      "",
      "Options:",
      "  --local         Scan local Antigravity brain dirs (Desktop 2.0, CLI, IDE, and ACP)",
      "  --surfaces      Compare local Desktop 2.0 (~/.gemini/antigravity/brain) vs. CLI (~/.gemini/antigravity-cli/brain)",
      "  --recent <N>    Analyze only the N most recently modified transcripts",
      "  --since <TIME>  Include only steps at or after an ISO-8601 date/timestamp or relative time",
      "                  (e.g. 2026-11-19T12:51:00+08:00, 2026-11-19, 7d, 24h, 30m, 2w, today, yesterday, now)",
      "  --until <TIME>  Include only steps at or before an ISO-8601 date/timestamp or relative time",
      "  --days <N>      Shorthand for --since <N>d (positive integer 1..3650; cannot combine with --since)",
      "  --split-usage   Split metrics into sessions with vs. without agy-fast tool calls",
      "  --json          Output raw JSON metrics"
    ].join("\n") + "\n"
  );
}
async function main(argv) {
  const args = argv.slice(2);
  if (args.length === 0 || args.includes("-h") || args.includes("--help")) {
    printUsage();
    return;
  }
  const cmd = args[0];
  const nowMs = Date.now();
  if (cmd === "analyze") {
    const explicitTargets = [];
    let useLocal = false;
    let splitUsage = false;
    let asJson = false;
    let afterDoubleDash = false;
    const windowState = createSharedWindowState();
    for (let i = 1; i < args.length; i++) {
      const a = args[i];
      if (!afterDoubleDash && a === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && a === "--json") {
        asJson = true;
        continue;
      }
      if (!afterDoubleDash && a === "--split-usage") {
        splitUsage = true;
        continue;
      }
      if (!afterDoubleDash && a === "--local") {
        useLocal = true;
        continue;
      }
      if (!afterDoubleDash) {
        const winRes = tryConsumeSharedWindowFlag(args, i, windowState, nowMs);
        if (winRes.kind === "error") {
          process.exitCode = 1;
          return;
        }
        if (winRes.kind === "consumed") {
          i = winRes.nextIndex;
          continue;
        }
      }
      if (!afterDoubleDash && a.startsWith("-")) {
        process.stderr.write(`Error: unknown option: ${a}
`);
        process.exitCode = 1;
        return;
      }
      explicitTargets.push(a);
    }
    const windowOpts = finalizeTimeWindow(windowState, nowMs);
    if (windowOpts === null) {
      process.exitCode = 1;
      return;
    }
    if (!useLocal && explicitTargets.length === 0) {
      printUsage();
      process.exitCode = 1;
      return;
    }
    if (explicitTargets.length > 0 && !await assertPathsExist(explicitTargets)) {
      process.exitCode = 1;
      return;
    }
    const targets = [];
    if (useLocal) {
      warnInvalidEnvDirs();
      targets.push(...await discoverLocalBrainDirs());
    }
    targets.push(...explicitTargets);
    if (targets.length === 0) {
      printUsage();
      process.exitCode = 1;
      return;
    }
    const skippedFiles = [];
    const opts = { ...windowOpts, skippedFiles };
    const hasTimeFilter = windowOpts.sinceMs !== void 0 || windowOpts.untilMs !== void 0;
    const isLocalOnly = useLocal && explicitTargets.length === 0;
    if (splitUsage) {
      const split = await analyzePathsByUsage(targets, opts);
      warnSkippedFiles(skippedFiles);
      if (split.overall.sessions === 0) {
        process.stderr.write(
          formatAnalyzeZeroSessionHint({
            targets,
            isLocal: isLocalOnly,
            hasTimeFilter
          })
        );
      }
      process.stdout.write(
        asJson ? `${JSON.stringify(split, null, 2)}
` : `${formatUsageSplitMarkdown(split)}
`
      );
      return;
    }
    const metrics = await analyzePaths(targets, opts);
    warnSkippedFiles(skippedFiles);
    if (metrics.sessions === 0) {
      process.stderr.write(
        formatAnalyzeZeroSessionHint({
          targets,
          isLocal: isLocalOnly,
          hasTimeFilter
        })
      );
    }
    process.stdout.write(
      asJson ? `${JSON.stringify(metrics, null, 2)}
` : `${formatMetricsMarkdown(metrics)}
`
    );
    return;
  }
  if (cmd === "compare") {
    let beforePath = "";
    let afterPath = "";
    let compareSurfaces = false;
    let asJson = false;
    const windowState = createSharedWindowState();
    for (let i = 1; i < args.length; i++) {
      const a = args[i];
      if (a === "--json") {
        asJson = true;
      } else if (a === "--surfaces") {
        compareSurfaces = true;
      } else if (a === "--before" || a.startsWith("--before=")) {
        const val = a === "--before" ? args[++i] : a.slice("--before=".length);
        if (!val || a === "--before" && val.startsWith("-")) {
          process.stderr.write("Error: --before requires a path\n");
          process.exitCode = 1;
          return;
        }
        beforePath = val;
      } else if (a === "--after" || a.startsWith("--after=")) {
        const val = a === "--after" ? args[++i] : a.slice("--after=".length);
        if (!val || a === "--after" && val.startsWith("-")) {
          process.stderr.write("Error: --after requires a path\n");
          process.exitCode = 1;
          return;
        }
        afterPath = val;
      } else {
        const winRes = tryConsumeSharedWindowFlag(args, i, windowState, nowMs);
        if (winRes.kind === "error") {
          process.exitCode = 1;
          return;
        }
        if (winRes.kind === "consumed") {
          i = winRes.nextIndex;
          continue;
        }
        process.stderr.write(`Error: unknown option: ${a}
`);
        process.exitCode = 1;
        return;
      }
    }
    const windowOpts = finalizeTimeWindow(windowState, nowMs);
    if (windowOpts === null) {
      process.exitCode = 1;
      return;
    }
    if (compareSurfaces) {
      if (beforePath || afterPath) {
        process.stderr.write("Error: --surfaces cannot be combined with --before/--after\n");
        process.exitCode = 1;
        return;
      }
      let surfaceDirs;
      try {
        surfaceDirs = resolveSurfaceBrainDirs();
      } catch (err) {
        process.stderr.write(
          `Error: ${err instanceof Error ? err.message : String(err)}
`
        );
        process.exitCode = 1;
        return;
      }
      const { desktopBrain, cliBrain, fromGeminiHome } = surfaceDirs;
      const desktopSkipped = [];
      const cliSkipped = [];
      const baseOpts2 = { ...windowOpts };
      const [desktop, cli] = await Promise.all([
        analyzePaths([desktopBrain], { ...baseOpts2, skippedFiles: desktopSkipped }),
        analyzePaths([cliBrain], { ...baseOpts2, skippedFiles: cliSkipped })
      ]);
      warnSkippedFiles([...desktopSkipped, ...cliSkipped]);
      const zeroHint = formatSurfacesZeroSessionHint({
        desktopBrain,
        cliBrain,
        desktopSessions: desktop.sessions,
        cliSessions: cli.sessions,
        hasTimeFilter: windowOpts.sinceMs !== void 0 || windowOpts.untilMs !== void 0,
        fromGeminiHome
      });
      if (zeroHint) {
        process.stderr.write(zeroHint);
      }
      process.stdout.write(
        asJson ? `${JSON.stringify({ desktop, cli }, null, 2)}
` : `${formatCompareMarkdown(desktop, cli, {
          title: "# Antigravity Surface Comparison (Desktop 2.0 vs CLI)",
          before: "Desktop 2.0",
          after: "CLI"
        })}
`
      );
      return;
    }
    if (!beforePath || !afterPath) {
      printUsage();
      process.exitCode = 1;
      return;
    }
    if (!await assertPathsExist([beforePath, afterPath])) {
      process.exitCode = 1;
      return;
    }
    const beforeSkipped = [];
    const afterSkipped = [];
    const baseOpts = { ...windowOpts };
    const [before, after] = await Promise.all([
      analyzePaths([beforePath], { ...baseOpts, skippedFiles: beforeSkipped }),
      analyzePaths([afterPath], { ...baseOpts, skippedFiles: afterSkipped })
    ]);
    warnSkippedFiles([...beforeSkipped, ...afterSkipped]);
    process.stdout.write(
      asJson ? `${JSON.stringify({ before, after }, null, 2)}
` : `${formatCompareMarkdown(before, after)}
`
    );
    return;
  }
  printUsage();
  process.exitCode = 1;
}
void main(process.argv);
