import fs from "node:fs";
import path from "node:path";

export const threadIdPattern = /^[A-Za-z0-9_-]{1,128}$/;

export function threadOwnerFile(stateDir, threadId) {
  return path.join(stateDir, "thread-owners", threadId + ".json");
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
  }
}

export function loadThreadOwners(stateDir) {
  const owners = new Map();
  for (const entry of fs.readdirSync(path.join(stateDir, "thread-owners"), { withFileTypes: true })) {
    const id = entry.name.slice(0, -5);
    if (!entry.isFile() || !entry.name.endsWith(".json") || !threadIdPattern.test(id)) continue;
    const saved = readJson(threadOwnerFile(stateDir, id));
    if (!saved || (saved.ownerConversationId !== null && typeof saved.ownerConversationId !== "string")) continue;
    owners.set(id, { ownerConversationId: saved.ownerConversationId });
  }
  return owners;
}
