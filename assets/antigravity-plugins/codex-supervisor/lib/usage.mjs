import fs from "node:fs";

const fields = ["inputTokens", "cachedInputTokens", "outputTokens", "reasoningOutputTokens", "totalTokens"];
const dayKey = date => [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
const empty = () => ({
  inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0,
  cacheInput: 0, cacheSamples: 0, reasoningSamples: 0, partial: 0,
});
const count = value => Number.isSafeInteger(value) && value >= 0;

function add(bucket, values) {
  for (const key of Object.keys(bucket)) bucket[key] += values[key] ?? 0;
}

async function readLog(file, days, start, end) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || dayKey(new Date(stat.mtimeMs)) < start) return;
  const handle = await fs.promises.open(file, "r").catch(err => {
    if (err.code !== "ENOENT") throw err;
  });
  if (!handle) return;
  const seen = new Set();
  let previous, fresh = false;
  for await (const line of handle.readLines({ crlfDelay: Infinity })) {
    if (!line.includes('"tokenUsage"') && !line.includes('"thread_meta"')) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch (err) {
      // A concurrent append can leave a partial final line.
      if (err instanceof SyntaxError) continue;
      throw err;
    }
    if (row.kind === "thread_meta" && row.action === "start") {
      previous = undefined;
      fresh = true;
      seen.clear();
      continue;
    }
    const usage = row.kind === "token_usage" ? row.tokenUsage :
      row.kind === "event:turn_completed" ? row.data?.tokenUsage?.tokenUsage : null;
    const total = usage?.total;
    if (!count(total?.totalTokens)) continue;
    const signature = JSON.stringify([row.turnId, total.totalTokens]);
    if (seen.has(signature) || previous?.totalTokens === total.totalTokens) continue;
    seen.add(signature);
    const haveBaseline = previous && previous.totalTokens < total.totalTokens;
    const delta = haveBaseline ? Object.fromEntries(fields
      .filter(key => count(total[key]) && count(previous[key]) && total[key] >= previous[key])
      .map(key => [key, total[key] - previous[key]])) : fresh ? total : usage.last;
    const partial = !haveBaseline && !fresh && total.totalTokens !== delta?.totalTokens;
    previous = total;
    fresh = false;
    if (!count(delta?.totalTokens) || delta.totalTokens > total.totalTokens) continue;
    const date = new Date(row.ts);
    if (Number.isNaN(date.getTime())) continue;
    const key = dayKey(date);
    if (key < start || key > end || (!delta.totalTokens && !partial)) continue;
    const values = Object.fromEntries(fields.filter(key => count(delta[key])).map(key => [key, delta[key]]));
    const hasCache = count(delta.cachedInputTokens) && count(delta.inputTokens) && delta.cachedInputTokens <= delta.inputTokens;
    add(days[key] ??= empty(), {
      ...values,
      cacheInput: hasCache ? delta.inputTokens : 0,
      cachedInputTokens: hasCache ? delta.cachedInputTokens : 0,
      cacheSamples: Number(hasCache),
      reasoningSamples: Number(count(delta.reasoningOutputTokens)),
      partial: Number(partial),
    });
  }
}

export async function readUsage(files, now = new Date()) {
  const ago = n => dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - n));
  const today = ago(0);
  const start = ago(364);
  const monday = ago((now.getDay() + 6) % 7);
  const month = dayKey(new Date(now.getFullYear(), now.getMonth(), 1));
  const days = {};
  for (const file of files) await readLog(file, days, start, today);
  const periods = [today, monday, month, start].map(from => {
    const totals = empty();
    for (const [day, values] of Object.entries(days)) if (day >= from) add(totals, values);
    return { ...totals, hitRate: totals.cacheInput ? totals.cachedInputTokens / totals.cacheInput : null };
  });
  return { today, start, periods, days };
}
