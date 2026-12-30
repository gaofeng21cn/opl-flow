// Offline read-only final-answer reader for Codex Supervisor thread JSONL logs.
import fs from "node:fs";
import path from "node:path";
import { verifyPathAncestorsClean } from "./fs-security.mjs";
import { threadIdPattern } from "./thread-ownership.mjs";

export const DEFAULT_RESULT_LIMIT = 16_000;
export const MAX_RESULT_LIMIT = 200_000;
export const MAX_LOG_LINE_BYTES = 64 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const MAX_TURN_ID_LENGTH = 256;
const MAX_ERROR_TEXT_LENGTH = 500;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WINDOWS_RESERVED_BASENAME_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

function makeResultError(message, code, details = {}) {
  return Object.assign(new Error(message), { details: { code, ...details } });
}

function detachString(str) {
  return Buffer.from(str, "utf8").toString("utf8");
}

function extractErrorText(raw) {
  if (raw === null || raw === undefined) return null;
  let text = "";
  if (typeof raw === "string") {
    text = raw;
  } else if (typeof raw === "object" && typeof raw.message === "string") {
    text = raw.message;
  } else {
    try {
      text = JSON.stringify(raw);
    } catch {
      text = String(raw);
    }
  }
  const trimmed = text.trim();
  if (!trimmed || trimmed === "{}") return null;
  const page = sliceByCodePoints(trimmed, 0, MAX_ERROR_TEXT_LENGTH);
  return detachString(page.hasMore ? `${page.text}...` : page.text);
}

export function sliceByCodePoints(text, offset, limit) {
  let cpIndex = 0;
  let startUnit = text.length;
  let endUnit = text.length;
  let returnedLength = 0;
  for (let i = 0; i < text.length; ) {
    if (cpIndex === offset) {
      startUnit = i;
      endUnit = i;
    }
    const cp = text.codePointAt(i);
    const step = cp > 0xffff ? 2 : 1;
    i += step;
    cpIndex += 1;
    if (cpIndex > offset && returnedLength < limit) {
      returnedLength += 1;
      endUnit = i;
    }
  }
  const totalLength = cpIndex;
  const slice = returnedLength > 0 ? text.slice(startUnit, endUnit) : "";
  const hasMore = offset + returnedLength < totalLength;
  const nextOffset = hasMore ? offset + returnedLength : null;
  return { text: slice, totalLength, returnedLength, hasMore, nextOffset };
}

async function forEachJsonlLine(handle, maxLineBytes, { threadId, logPath }, onLine) {
  const chunkBuf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  let lineParts = [];
  let lineBytes = 0;

  const flushLine = (tailBuf) => {
    let full;
    if (lineParts.length === 0) {
      full = tailBuf;
    } else if (tailBuf.length === 0) {
      full = lineParts.length === 1 ? lineParts[0] : Buffer.concat(lineParts, lineBytes);
    } else {
      full = Buffer.concat([...lineParts, tailBuf], lineBytes + tailBuf.length);
    }
    lineParts = [];
    lineBytes = 0;

    if (full.length > 0 && full[full.length - 1] === 0x0d) {
      full = full.subarray(0, full.length - 1);
    }
    if (full.length > maxLineBytes) {
      throw makeResultError(
        `Thread log contains a line exceeding ${maxLineBytes} bytes.`,
        "LOG_LINE_TOO_LARGE",
        { threadId, logPath, maxLineBytes }
      );
    }
    if (full.length === 0) return;
    onLine(full.toString("utf8"));
  };

  while (true) {
    const { bytesRead } = await handle.read(chunkBuf, 0, READ_CHUNK_BYTES, null);
    if (bytesRead === 0) break;
    let start = 0;
    while (start < bytesRead) {
      const nlIdx = chunkBuf.indexOf(0x0a, start);
      if (nlIdx !== -1 && nlIdx < bytesRead) {
        const seg = chunkBuf.subarray(start, nlIdx);
        // Allow 1 extra byte for a trailing CR that flushLine strips before enforcing maxLineBytes
        if (lineBytes + seg.length > maxLineBytes + 1) {
          throw makeResultError(
            `Thread log contains a line exceeding ${maxLineBytes} bytes.`,
            "LOG_LINE_TOO_LARGE",
            { threadId, logPath, maxLineBytes }
          );
        }
        flushLine(seg);
        start = nlIdx + 1;
      } else {
        const rem = chunkBuf.subarray(start, bytesRead);
        if (lineBytes + rem.length > maxLineBytes + 1) {
          throw makeResultError(
            `Thread log contains a line exceeding ${maxLineBytes} bytes.`,
            "LOG_LINE_TOO_LARGE",
            { threadId, logPath, maxLineBytes }
          );
        }
        lineParts.push(Buffer.from(rem));
        lineBytes += rem.length;
        break;
      }
    }
  }

  if (lineParts.length > 0) {
    flushLine(Buffer.alloc(0));
  }
}

export async function readThreadResult({
  stateDir,
  threadId,
  turnId = undefined,
  offset = 0,
  limit = DEFAULT_RESULT_LIMIT,
  maxLineBytes = MAX_LOG_LINE_BYTES,
}) {
  if (typeof stateDir !== "string" || !stateDir.trim()) {
    throw makeResultError("Missing state directory.", "UNSAFE_LOG_PATH");
  }
  if (
    typeof threadId !== "string" ||
    !threadIdPattern.test(threadId) ||
    (process.platform === "win32" && WINDOWS_RESERVED_BASENAME_RE.test(threadId))
  ) {
    throw makeResultError(`Invalid threadId: "${String(threadId ?? "")}"`, "INVALID_THREAD_ID");
  }

  let targetTurnId = null;
  if (turnId !== undefined && turnId !== null) {
    if (
      typeof turnId !== "string" ||
      turnId.length === 0 ||
      turnId.length > MAX_TURN_ID_LENGTH ||
      turnId !== turnId.trim() ||
      CONTROL_CHAR_RE.test(turnId)
    ) {
      throw makeResultError(`Invalid --turn-id: "${String(turnId)}"`, "INVALID_TURN_ID", { threadId });
    }
    targetTurnId = turnId;
  }

  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw makeResultError(`Invalid --offset: ${String(offset)} (expected non-negative integer)`, "INVALID_OFFSET", { threadId });
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_RESULT_LIMIT) {
    throw makeResultError(`Invalid --limit: ${String(limit)} (expected 1..${MAX_RESULT_LIMIT})`, "INVALID_LIMIT", { threadId });
  }
  if (!Number.isSafeInteger(maxLineBytes) || maxLineBytes < 1 || maxLineBytes > MAX_LOG_LINE_BYTES) {
    throw makeResultError(
      `Invalid maxLineBytes: ${String(maxLineBytes)} (expected 1..${MAX_LOG_LINE_BYTES})`,
      "INVALID_LIMIT",
      { threadId }
    );
  }

  const fileName = `${threadId}.jsonl`;
  const fallbackLogPath = path.join(path.resolve(stateDir), "logs", fileName);
  const wrapFsError = (err, fallbackMsg, targetLogPath = fallbackLogPath) => {
    if (err?.details?.code) return err;
    if (err && err.code === "ENOENT") {
      return makeResultError(`Thread log not found for "${threadId}".`, "LOG_NOT_FOUND", { threadId, logPath: targetLogPath });
    }
    if (err && (err.code === "UNSAFE_PATH" || err.code === "ELOOP" || err.code === "ENOTDIR" || err.code === "EISDIR")) {
      return makeResultError(err.message || `Refusing to read unsafe log path: ${targetLogPath}`, "UNSAFE_LOG_PATH", {
        threadId,
        logPath: targetLogPath,
      });
    }
    return makeResultError(err?.message || fallbackMsg, "LOG_READ_ERROR", {
      threadId,
      logPath: targetLogPath,
      ...(err?.code ? { errno: err.code } : {}),
    });
  };

  let canonicalStateDir;
  try {
    canonicalStateDir = verifyPathAncestorsClean(stateDir, "logs", fileName);
  } catch (err) {
    throw wrapFsError(err, `Failed to verify log path ancestors: ${fallbackLogPath}`, fallbackLogPath);
  }

  const logsDir = path.join(canonicalStateDir, "logs");
  const logPath = path.join(logsDir, fileName);
  if (path.dirname(logPath) !== logsDir) {
    throw makeResultError(`Unsafe thread log path: ${logPath}`, "UNSAFE_LOG_PATH", { threadId, logPath });
  }

  const lstatIdentity = (targetPath, expectedType) => {
    let st;
    try {
      st = fs.lstatSync(targetPath, { bigint: true });
    } catch (err) {
      throw wrapFsError(err, `Failed to inspect path: ${targetPath}`, logPath);
    }
    if (st.isSymbolicLink()) {
      throw makeResultError(`Refusing to read across symlink path: ${targetPath}`, "UNSAFE_LOG_PATH", { threadId, logPath });
    }
    if (expectedType === "dir" && !st.isDirectory()) {
      throw makeResultError(`Expected directory at path: ${targetPath}`, "UNSAFE_LOG_PATH", { threadId, logPath });
    }
    if (expectedType === "file" && !st.isFile()) {
      throw makeResultError(`Refusing to read non-regular log file: ${targetPath}`, "UNSAFE_LOG_PATH", { threadId, logPath });
    }
    if (typeof st.ino !== "bigint" || st.ino <= 0n || typeof st.dev !== "bigint") {
      throw makeResultError(`Unable to verify file identity for: ${targetPath}`, "UNSAFE_LOG_PATH", { threadId, logPath });
    }
    return st;
  };

  const stateLstat = lstatIdentity(canonicalStateDir, "dir");
  const logsLstat = lstatIdentity(logsDir, "dir");
  const logLstat = lstatIdentity(logPath, "file");

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let handle;
  try {
    handle = await fs.promises.open(logPath, openFlags);
  } catch (err) {
    throw wrapFsError(err, `Failed to open log file: ${logPath}`, logPath);
  }

  const turns = new Map();
  let latestTurnId = null;

  const ensureTurn = (id) => {
    const existing = turns.get(id);
    if (existing) return existing;
    if (targetTurnId === null && latestTurnId !== null) {
      const prev = turns.get(latestTurnId);
      if (prev) {
        prev.finalAnswer = null;
        prev.lastUnphased = null;
        prev.error = null;
      }
    }
    const entry = {
      turnId: id,
      status: "running",
      finalAnswer: null,
      lastUnphased: null,
      hadFinalAnswer: false,
      hadUnphased: false,
      lastAgentPhase: null,
      commentaryCount: 0,
      hasPlan: false,
      error: null,
    };
    turns.set(id, entry);
    latestTurnId = id;
    return entry;
  };

  const shouldCaptureText = (id) => (targetTurnId !== null ? id === targetTurnId : id === latestTurnId);

  try {
    let fstat;
    try {
      fstat = await handle.stat({ bigint: true });
    } catch (err) {
      throw wrapFsError(err, `Failed to stat open log handle: ${logPath}`, logPath);
    }
    if (!fstat.isFile() || typeof fstat.ino !== "bigint" || fstat.ino <= 0n || typeof fstat.dev !== "bigint") {
      throw makeResultError(`Refusing to read non-regular or unidentifiable file: ${logPath}`, "UNSAFE_LOG_PATH", { threadId, logPath });
    }
    if (fstat.dev !== logLstat.dev || fstat.ino !== logLstat.ino) {
      throw makeResultError(`Log file changed during open: ${logPath}`, "UNSAFE_LOG_PATH", { threadId, logPath });
    }

    // Re-verify full ancestor chain (including parents above stateDir) + directory/leaf identity after open
    let postCanonicalStateDir;
    try {
      postCanonicalStateDir = verifyPathAncestorsClean(stateDir, "logs", fileName);
    } catch (err) {
      throw wrapFsError(err, `Failed to re-verify log path ancestors: ${logPath}`, logPath);
    }
    if (postCanonicalStateDir !== canonicalStateDir) {
      throw makeResultError(`Ancestor path changed during open: ${logPath}`, "UNSAFE_LOG_PATH", { threadId, logPath });
    }

    const postStateLstat = lstatIdentity(canonicalStateDir, "dir");
    const postLogsLstat = lstatIdentity(logsDir, "dir");
    const postLogLstat = lstatIdentity(logPath, "file");
    if (
      postStateLstat.dev !== stateLstat.dev ||
      postStateLstat.ino !== stateLstat.ino ||
      postLogsLstat.dev !== logsLstat.dev ||
      postLogsLstat.ino !== logsLstat.ino ||
      postLogLstat.dev !== fstat.dev ||
      postLogLstat.ino !== fstat.ino
    ) {
      throw makeResultError(`Directory chain or log file changed during open: ${logPath}`, "UNSAFE_LOG_PATH", { threadId, logPath });
    }

    try {
      await forEachJsonlLine(handle, maxLineBytes, { threadId, logPath }, (line) => {
        if (!line.trim()) return;
        let rec;
        try {
          rec = JSON.parse(line);
        } catch (err) {
          if (err instanceof SyntaxError) return;
          throw err;
        }
        if (!rec || typeof rec !== "object" || Array.isArray(rec)) return;

        const kind = rec.kind;
        if (kind === "event:daemon_error") {
          const rawTid = typeof rec.turnId === "string" && rec.turnId.trim() ? rec.turnId.trim() : latestTurnId;
          if (rawTid && turns.has(rawTid)) {
            const t = turns.get(rawTid);
            if (t.status === "running") {
              t.status = "daemon_error";
              if (shouldCaptureText(rawTid)) {
                const errMsg = extractErrorText(rec.data?.error ?? rec.data?.message ?? rec.data);
                if (errMsg) t.error = errMsg;
              }
            }
          }
          return;
        }

        const recTurnId = typeof rec.turnId === "string" && rec.turnId.trim() ? rec.turnId.trim() : null;
        if (!recTurnId) return;

        if (kind === "supervisor_prompt") {
          if (rec.committed === false) return;
          ensureTurn(recTurnId);
          return;
        }

        if (
          kind === "event:turn_started" ||
          kind === "event:approval_request" ||
          kind === "event:user_input_request" ||
          kind === "event:supervisor_question" ||
          kind === "event:supervisor_message" ||
          kind === "message_supervisor_call"
        ) {
          ensureTurn(recTurnId);
          return;
        }

        if (kind === "plan_item") {
          if (typeof rec.text === "string" && rec.text.trim().length > 0) {
            ensureTurn(recTurnId).hasPlan = true;
          }
          return;
        }

        if (kind === "agentMessage_full") {
          if (typeof rec.text !== "string" || rec.text.trim().length === 0) return;
          const t = ensureTurn(recTurnId);
          const phase = typeof rec.phase === "string" && rec.phase.trim() ? rec.phase.trim() : null;
          t.lastAgentPhase = phase;
          if (phase === "final_answer") {
            t.hadFinalAnswer = true;
            t.finalAnswer = shouldCaptureText(recTurnId)
              ? { text: rec.text, itemId: typeof rec.itemId === "string" && rec.itemId ? rec.itemId : null, phase: "final_answer" }
              : null;
          } else {
            t.finalAnswer = null;
            t.hadFinalAnswer = false;
            if (phase === "commentary") {
              t.commentaryCount += 1;
              t.lastUnphased = null;
              t.hadUnphased = false;
            } else if (phase === null) {
              t.hadUnphased = true;
              t.lastUnphased = shouldCaptureText(recTurnId)
                ? { text: rec.text, itemId: typeof rec.itemId === "string" && rec.itemId ? rec.itemId : null, phase: null }
                : null;
            } else {
              t.lastUnphased = null;
              t.hadUnphased = false;
            }
          }
          return;
        }

        if (kind === "event:turn_completed") {
          const t = ensureTurn(recTurnId);
          const rawStatus = typeof rec.data?.status === "string" && rec.data.status.trim() ? rec.data.status.trim() : "completed";
          t.status = rawStatus === "completed" && rec.data?.error ? "failed" : rawStatus;
          if (rec.data?.error && shouldCaptureText(recTurnId)) {
            const errMsg = extractErrorText(rec.data.error);
            if (errMsg) t.error = errMsg;
          }
          return;
        }

        if (kind === "event:turn_error") {
          const t = ensureTurn(recTurnId);
          const rawStatus = typeof rec.data?.status === "string" && rec.data.status.trim() ? rec.data.status.trim() : "failed";
          t.status = rawStatus === "completed" ? "failed" : rawStatus;
          if (shouldCaptureText(recTurnId)) {
            const errMsg = extractErrorText(rec.data?.error ?? rec.data?.message);
            if (errMsg) t.error = errMsg;
          }
        }
      });
    } catch (err) {
      throw wrapFsError(err, `Failed while reading log file: ${logPath}`, logPath);
    }
  } finally {
    await handle.close().catch(() => {});
  }

  let target;
  if (targetTurnId === null) {
    if (!latestTurnId) {
      throw makeResultError(`No turns recorded in thread log for "${threadId}".`, "NO_TURNS", { threadId, logPath });
    }
    target = turns.get(latestTurnId);
  } else {
    target = turns.get(targetTurnId);
    if (!target) {
      throw makeResultError(`Turn "${targetTurnId}" not found in thread "${threadId}".`, "TURN_NOT_FOUND", {
        threadId,
        turnId: targetTurnId,
        logPath,
      });
    }
  }

  if (target.status === "running") {
    throw makeResultError(`Turn "${target.turnId}" is still in progress and has no completed final answer.`, "TURN_IN_PROGRESS", {
      threadId,
      turnId: target.turnId,
      turnStatus: "running",
      hasFinalAnswer: target.hadFinalAnswer,
      commentaryCount: target.commentaryCount,
      hasPlan: target.hasPlan,
      logPath,
    });
  }

  if (target.status !== "completed") {
    throw makeResultError(`Turn "${target.turnId}" did not complete cleanly (status=${target.status}).`, "TURN_NOT_COMPLETED", {
      threadId,
      turnId: target.turnId,
      turnStatus: target.status,
      hasFinalAnswer: target.hadFinalAnswer,
      hasUnphased: Boolean(target.hadUnphased && target.lastAgentPhase === null),
      hasPlan: target.hasPlan,
      commentaryCount: target.commentaryCount,
      ...(target.error ? { turnError: target.error } : {}),
      logPath,
    });
  }

  const chosen =
    target.finalAnswer !== null
      ? target.finalAnswer
      : target.lastUnphased !== null && target.lastAgentPhase === null
        ? target.lastUnphased
        : null;

  if (!chosen) {
    throw makeResultError(
      target.commentaryCount > 0
        ? `Turn "${target.turnId}" completed with commentary only (${target.commentaryCount}) and no final_answer.`
        : `Turn "${target.turnId}" completed with no final_answer message.`,
      "NO_FINAL_ANSWER",
      {
        threadId,
        turnId: target.turnId,
        turnStatus: target.status,
        commentaryCount: target.commentaryCount,
        hasPlan: target.hasPlan,
        logPath,
      }
    );
  }

  const page = sliceByCodePoints(chosen.text, offset, limit);
  return {
    threadId,
    turnId: target.turnId,
    turnStatus: target.status,
    phase: chosen.phase,
    itemId: chosen.itemId,
    text: page.text,
    offset,
    limit,
    totalLength: page.totalLength,
    returnedLength: page.returnedLength,
    hasMore: page.hasMore,
    nextOffset: page.nextOffset,
    logPath,
  };
}
