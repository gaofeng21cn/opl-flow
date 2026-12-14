export function createThreadLocks() {
  const threads = new Map();

  function run(threadId, fn, { deadlineMs = Infinity, signal, opId } = {}) {
    return new Promise((resolve, reject) => {
      const state = threads.get(threadId) ?? { active: false, waiting: [] };
      const expired = () => Date.now() >= deadlineMs;
      const failure = () => Object.assign(new Error("Thread lock request ended before dispatch"), {
        statusCode: signal?.aborted ? 503 : 408, code: signal?.aborted ? "OP_CANCELLED" : "OP_DEADLINE", opId, outcome: "not_dispatched",
      });
      if (expired() || signal?.aborted) { reject(failure()); return; }
      threads.set(threadId, state);
      let timer;
      const cancel = () => {
        const index = state.waiting.indexOf(item);
        if (index < 0) return;
        state.waiting.splice(index, 1);
        clear();
        reject(failure());
      };
      const clear = () => { clearTimeout(timer); signal?.removeEventListener("abort", cancel); };
      const item = async () => {
        clear();
        try {
          if (expired() || signal?.aborted) throw failure();
          resolve(await fn());
        } catch (error) { reject(error); }
        finally {
          const next = state.waiting.shift();
          if (next) void next();
          else threads.delete(threadId);
        }
      };
      if (!state.active) { state.active = true; void item(); return; }
      state.waiting.push(item);
      if (Number.isFinite(deadlineMs)) timer = setTimeout(cancel, Math.max(0, deadlineMs - Date.now()));
      signal?.addEventListener("abort", cancel, { once: true });
    });
  }
  return { run, has: threadId => threads.has(threadId), get size() { return threads.size; } };
}
