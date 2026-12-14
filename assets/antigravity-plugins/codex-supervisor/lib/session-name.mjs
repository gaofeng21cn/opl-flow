export function validateAndNormalizeSessionName(raw) {
  if (typeof raw !== "string" || /[\x00-\x1F\x7F]/.test(raw) || raw.length > 120 || !raw.trim()) {
    throw Object.assign(new Error("Invalid session name"), { statusCode: 400, code: "INVALID_SESSION_NAME" });
  }
  return raw.trim();
}
