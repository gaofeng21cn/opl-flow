import fs from "node:fs";

const manifest = JSON.parse(fs.readFileSync(new URL("../plugin.json", import.meta.url), "utf8"));
const repository = /^https:\/\/github\.com\/([a-z\d-]+\/[a-z\d_.-]+?)(?:\.git)?\/?$/i.exec(manifest.repository)?.[1] ||
  "cxgit12138/codex-supervisor";
const releaseApi = "https://api.github.com/repos/" + repository + "/releases";
export const repositoryUrl = "https://github.com/" + repository;
export const pluginVersion = manifest.version;
const parts = value => /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(value)?.slice(1).map(BigInt);
export const isStableVersion = value => typeof value === "string" && Boolean(parts(value));

function newer(version, baseline) {
  const candidate = parts(version);
  const current = parts(baseline);
  const first = candidate.findIndex((value, index) => value !== current[index]);
  return first !== -1 && candidate[first] > current[first];
}

async function latestRelease(request) {
  let highest = pluginVersion;
  let latest = null;
  const signal = AbortSignal.timeout(8000);
  for (let page = 1; ; page++) {
    const response = await request(releaseApi + "?per_page=100&page=" + page, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "Codex-Supervisor" },
      redirect: "error",
      signal,
    });
    if (!response.ok) throw new Error("GitHub 发布列表读取失败（HTTP " + response.status + "）");
    const releases = await response.json();
    if (!Array.isArray(releases)) throw new Error("GitHub 返回了无效的发布列表。");
    for (const release of releases) {
      const tag = release.tag_name;
      if (release.draft || release.prerelease || typeof tag !== "string" || !tag.startsWith("v")) continue;
      const version = tag.slice(1);
      if (!isStableVersion(version) || !newer(version, highest)) continue;
      highest = version;
      latest = {
        version,
        notesUrl: repositoryUrl + "/releases/tag/" + tag,
        zipUrl: release.assets?.some(asset => asset.name === "codex-supervisor.zip")
          ? repositoryUrl + "/releases/download/" + tag + "/codex-supervisor.zip" : null,
      };
    }
    if (!response.headers.get("link")?.includes('rel="next"')) return latest;
  }
}

export function createUpdateChecker(request = fetch, now = Date.now) {
  let cached, nextCheck = 0, pending;
  return async function check({ force = false, ignoredVersion = "", includeRelease = false } = {}) {
    if (!pending && (force || now() >= nextCheck)) {
      pending = latestRelease(request).then(release => {
        cached = release;
        nextCheck = now() + 15 * 60 * 1000;
      }).finally(() => { pending = undefined; });
    }
    await pending;
    const ignored = Boolean(cached && cached.version === ignoredVersion);
    const result = { current: pluginVersion, next: (!ignored || force) ? cached : null, ignored };
    if (includeRelease) result.release = cached || null;
    return result;
  };
}
