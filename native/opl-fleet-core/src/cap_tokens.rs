//! In-memory scoped capability token store (`oplcap_<64-hex>`) for `:18945` Gateway.
//!
//! Zero extra dependencies: relies exclusively on Rust stdlib + `serde_json` + crate helpers
//! (`now_utc_micros`, `constant_time_eq`, `random_hex_bytes`).
//! Tokens NEVER touch disk, SQLite, snapshots, or logs.

use crate::{constant_time_eq, now_utc_micros, random_hex_bytes};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::Mutex;

pub const TOKEN_PREFIX: &str = "oplcap_";
pub const TOKEN_HEX_LEN: usize = 64;
pub const TOKEN_TOTAL_LEN: usize = TOKEN_PREFIX.len() + TOKEN_HEX_LEN;
pub const MAX_ACTIVE_CAP_TOKENS: usize = 4096;
pub const MAX_CAPABILITIES_PER_TOKEN: usize = 32;
pub const DEFAULT_MAX_REQUESTS: u64 = 64;
pub const MAX_REQUESTS_LIMIT: u64 = 10_000;
pub const DEFAULT_TTL_SECONDS: u64 = 600;
pub const MIN_TTL_SECONDS: u64 = 5;
pub const MAX_TTL_SECONDS: u64 = 3_600;

#[derive(Clone, Debug)]
pub struct CapTokenIssueRequest {
    pub allowed_capabilities: Vec<String>,
    pub max_requests: u64,
    pub ttl_seconds: u64,
    pub owner_run_id: String,
}

#[derive(Clone, Debug)]
pub struct CapTokenEntry {
    pub token_id: String, // "tok_<12-hex>" (independent random id)
    pub owner_run_id: String,
    pub allowed_capabilities: Vec<String>,
    pub max_requests: u64,
    pub used_requests: u64,
    #[allow(dead_code)]
    pub issued_at_us: i64,
    pub expires_at_us: i64,
    pub revoked: bool,
}

#[derive(Clone, Debug)]
pub struct CapTokenIssued {
    pub token_id: String,
    pub token: String,
    pub owner_run_id: String,
    pub allowed_capabilities: Vec<String>,
    pub max_requests: u64,
    pub used_requests: u64,
    pub ttl_seconds: u64,
    pub expires_at_us: i64,
}

impl CapTokenIssued {
    pub fn to_json(&self) -> Value {
        json!({
            "ok": true,
            "token_id": self.token_id,
            "token": self.token,
            "token_type": "opl_cap_token.v1",
            "owner_run_id": self.owner_run_id,
            "allowed_capabilities": self.allowed_capabilities,
            "max_requests": self.max_requests,
            "used_requests": self.used_requests,
            "ttl_seconds": self.ttl_seconds,
            "expires_at_us": self.expires_at_us,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CapTokenCheckError {
    Invalid,
    Revoked,
    Expired,
    ScopeDenied { capability: String },
    QuotaExceeded { max_requests: u64 },
}

pub fn map_check_error(err: CapTokenCheckError) -> (u16, Value) {
    match err {
        CapTokenCheckError::Invalid => (
            401,
            json!({
                "ok": false,
                "error_code": "invalid_cap_token",
                "message": "capability token is invalid or unknown",
            }),
        ),
        CapTokenCheckError::Revoked => (
            401,
            json!({
                "ok": false,
                "error_code": "cap_token_revoked",
                "message": "capability token has been revoked",
            }),
        ),
        CapTokenCheckError::Expired => (
            401,
            json!({
                "ok": false,
                "error_code": "cap_token_expired",
                "message": "capability token has expired",
            }),
        ),
        CapTokenCheckError::ScopeDenied { capability } => (
            403,
            json!({
                "ok": false,
                "error_code": "cap_token_scope_denied",
                "capability": capability,
                "message": "capability token is not authorized for this capability",
            }),
        ),
        CapTokenCheckError::QuotaExceeded { max_requests } => (
            429,
            json!({
                "ok": false,
                "error_code": "cap_token_quota_exceeded",
                "max_requests": max_requests,
                "message": "capability token request quota exceeded",
            }),
        ),
    }
}

pub struct CapabilityTokenStore {
    inner: Mutex<HashMap<String, CapTokenEntry>>,
}

impl Default for CapabilityTokenStore {
    fn default() -> Self {
        Self::new()
    }
}

fn is_valid_token_format(token: &str) -> bool {
    if token.len() != TOKEN_TOTAL_LEN || !token.starts_with(TOKEN_PREFIX) {
        return false;
    }
    token[TOKEN_PREFIX.len()..]
        .bytes()
        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn is_valid_run_id(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 128
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
}

fn is_valid_capability_name(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 128
        && raw != "*"
        && !raw.contains('*')
        && raw.bytes().all(|b| b > 0x20 && b < 0x7f)
}

pub fn parse_issue_request(body: &Value) -> Result<CapTokenIssueRequest, (u16, Value)> {
    let Some(obj) = body.as_object() else {
        return Err((
            400,
            json!({"ok": false, "error_code": "invalid_json", "message": "request body must be a JSON object"}),
        ));
    };
    let Some(caps_arr) = obj.get("allowed_capabilities").and_then(|v| v.as_array()) else {
        return Err((
            400,
            json!({"ok": false, "error_code": "invalid_allowed_capabilities", "message": "allowed_capabilities must be a non-empty array"}),
        ));
    };
    if caps_arr.is_empty() || caps_arr.len() > MAX_CAPABILITIES_PER_TOKEN {
        return Err((
            400,
            json!({
                "ok": false,
                "error_code": "invalid_allowed_capabilities",
                "message": format!("allowed_capabilities must contain 1..={MAX_CAPABILITIES_PER_TOKEN} entries"),
            }),
        ));
    }
    let mut allowed_capabilities = Vec::with_capacity(caps_arr.len());
    for item in caps_arr {
        let Some(s) = item.as_str() else {
            return Err((
                400,
                json!({"ok": false, "error_code": "invalid_allowed_capabilities", "message": "capability entries must be strings"}),
            ));
        };
        let cap = s.trim();
        if !is_valid_capability_name(cap) {
            return Err((
                400,
                json!({"ok": false, "error_code": "invalid_allowed_capabilities", "message": "invalid capability name or wildcard"}),
            ));
        }
        if !allowed_capabilities.iter().any(|existing: &String| existing == cap) {
            allowed_capabilities.push(cap.to_string());
        }
    }

    let max_requests = match obj.get("max_requests") {
        None | Some(Value::Null) => DEFAULT_MAX_REQUESTS,
        Some(v) => v.as_u64().filter(|&n| (1..=MAX_REQUESTS_LIMIT).contains(&n)).ok_or_else(|| {
            (
                400,
                json!({
                    "ok": false,
                    "error_code": "invalid_max_requests",
                    "message": format!("max_requests must be an integer in 1..={MAX_REQUESTS_LIMIT}"),
                }),
            )
        })?,
    };

    let ttl_seconds = match obj.get("ttl_seconds") {
        None | Some(Value::Null) => DEFAULT_TTL_SECONDS,
        Some(v) => v.as_u64().filter(|&n| (MIN_TTL_SECONDS..=MAX_TTL_SECONDS).contains(&n)).ok_or_else(|| {
            (
                400,
                json!({
                    "ok": false,
                    "error_code": "invalid_ttl_seconds",
                    "message": format!("ttl_seconds must be an integer in {MIN_TTL_SECONDS}..={MAX_TTL_SECONDS}"),
                }),
            )
        })?,
    };

    let owner_run_id = obj
        .get("owner_run_id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| is_valid_run_id(s))
        .ok_or_else(|| {
            (
                400,
                json!({
                    "ok": false,
                    "error_code": "invalid_owner_run_id",
                    "message": "owner_run_id must match [A-Za-z0-9._-]{1,128}",
                }),
            )
        })?
        .to_string();

    Ok(CapTokenIssueRequest {
        allowed_capabilities,
        max_requests,
        ttl_seconds,
        owner_run_id,
    })
}

pub fn is_cap_token_auth_header(raw_header_value: &str) -> bool {
    extract_bearer_token(raw_header_value)
        .map(|tok| tok.starts_with(TOKEN_PREFIX))
        .unwrap_or(false)
}

fn extract_bearer_token(raw_header_value: &str) -> Option<&str> {
    let trimmed = raw_header_value.trim();
    if trimmed.len() <= 7 {
        return None;
    }
    let (scheme, rest) = trimmed.split_at(7);
    if scheme.eq_ignore_ascii_case("bearer ") {
        let tok = rest.trim();
        if !tok.is_empty() {
            return Some(tok);
        }
    }
    None
}

pub fn extract_cap_token(headers: &HashMap<String, String>) -> Result<Option<String>, (u16, Value)> {
    let hdr_cap = headers
        .get("x-opl-cap-token")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    let hdr_auth_cap = headers
        .get("authorization")
        .and_then(|s| extract_bearer_token(s))
        .filter(|tok| tok.starts_with(TOKEN_PREFIX));

    match (hdr_cap, hdr_auth_cap) {
        (Some(a), Some(b)) => {
            if !constant_time_eq(a, b) {
                return Err((
                    401,
                    json!({
                        "ok": false,
                        "error_code": "cap_token_mismatch",
                        "message": "X-Opl-Cap-Token and Authorization bearer cap token do not match",
                    }),
                ));
            }
            Ok(Some(a.to_string()))
        }
        (Some(a), None) => Ok(Some(a.to_string())),
        (None, Some(b)) => Ok(Some(b.to_string())),
        (None, None) => Ok(None),
    }
}

pub fn check_admin_surface(
    peer_is_loopback: bool,
    is_bridge_listener: bool,
    headers: &HashMap<String, String>,
    home: &Path,
) -> Result<(), (u16, Value)> {
    let forbidden = || {
        (
            403,
            json!({
                "ok": false,
                "error_code": "forbidden_admin_surface",
                "message": "token management endpoints are restricted to direct loopback admin callers",
            }),
        )
    };
    if is_bridge_listener {
        return Err((
            403,
            json!({
                "ok": false,
                "error_code": "forbidden_on_bridge",
                "message": "admin endpoints are disabled on the container bridge listener",
            }),
        ));
    }
    if !peer_is_loopback {
        return Err(forbidden());
    }
    for proxy_hdr in ["x-forwarded-for", "forwarded", "x-real-ip", "x-opl-cap-token"] {
        if headers.contains_key(proxy_hdr) {
            return Err(forbidden());
        }
    }
    if headers
        .get("authorization")
        .map(|v| is_cap_token_auth_header(v))
        .unwrap_or(false)
    {
        return Err(forbidden());
    }

    let admin_tok_path = home.join(".config/opl/gateway-admin.token");
    if admin_tok_path.is_file() {
        let expected = fs::read_to_string(&admin_tok_path)
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        if let Some(exp_tok) = expected {
            let provided = headers
                .get("authorization")
                .and_then(|s| extract_bearer_token(s))
                .unwrap_or("");
            if !constant_time_eq(provided, &exp_tok) {
                return Err(forbidden());
            }
        }
    }
    Ok(())
}

impl CapabilityTokenStore {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(HashMap::new()),
        }
    }

    fn prune_expired_locked(map: &mut HashMap<String, CapTokenEntry>, now_us: i64) {
        map.retain(|_, entry| now_us < entry.expires_at_us);
    }

    pub fn issue(&self, req: CapTokenIssueRequest) -> Result<CapTokenIssued, (u16, Value)> {
        let hex = random_hex_bytes(32).map_err(|e| {
            (
                500,
                json!({"ok": false, "error_code": "token_entropy_error", "message": e}),
            )
        })?;
        let id_hex = random_hex_bytes(6).map_err(|e| {
            (
                500,
                json!({"ok": false, "error_code": "token_entropy_error", "message": e}),
            )
        })?;
        let token = format!("{TOKEN_PREFIX}{hex}");
        let token_id = format!("tok_{id_hex}");
        let now_us = now_utc_micros();
        let expires_at_us = now_us.saturating_add((req.ttl_seconds as i64).saturating_mul(1_000_000));

        let mut map = self.inner.lock().map_err(|_| {
            (
                500,
                json!({"ok": false, "error_code": "token_store_poisoned", "message": "token store lock poisoned"}),
            )
        })?;
        Self::prune_expired_locked(&mut map, now_us);
        if map.len() >= MAX_ACTIVE_CAP_TOKENS {
            return Err((
                429,
                json!({
                    "ok": false,
                    "error_code": "cap_token_store_full",
                    "message": "in-memory capability token store is full; revoke stale tokens first",
                }),
            ));
        }
        let entry = CapTokenEntry {
            token_id: token_id.clone(),
            owner_run_id: req.owner_run_id.clone(),
            allowed_capabilities: req.allowed_capabilities.clone(),
            max_requests: req.max_requests,
            used_requests: 0,
            issued_at_us: now_us,
            expires_at_us,
            revoked: false,
        };
        map.insert(token.clone(), entry);
        Ok(CapTokenIssued {
            token_id,
            token,
            owner_run_id: req.owner_run_id,
            allowed_capabilities: req.allowed_capabilities,
            max_requests: req.max_requests,
            used_requests: 0,
            ttl_seconds: req.ttl_seconds,
            expires_at_us,
        })
    }

    pub fn revoke(&self, body: &Value) -> Result<Value, (u16, Value)> {
        let Some(obj) = body.as_object() else {
            return Err((
                400,
                json!({"ok": false, "error_code": "invalid_json", "message": "request body must be a JSON object"}),
            ));
        };
        let sel_token_id = obj
            .get("token_id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let sel_token = obj
            .get("token")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let sel_run_id = obj
            .get("owner_run_id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());

        if sel_token_id.is_none() && sel_token.is_none() && sel_run_id.is_none() {
            return Err((
                400,
                json!({
                    "ok": false,
                    "error_code": "missing_revoke_selector",
                    "message": "provide at least one of token_id, token, or owner_run_id",
                }),
            ));
        }

        let now_us = now_utc_micros();
        let mut map = self.inner.lock().map_err(|_| {
            (
                500,
                json!({"ok": false, "error_code": "token_store_poisoned", "message": "token store lock poisoned"}),
            )
        })?;
        Self::prune_expired_locked(&mut map, now_us);

        let mut revoked_count: u64 = 0;
        let mut matched_token_id: Option<String> = sel_token_id.map(|s| s.to_string());
        let mut matched_run_id: Option<String> = sel_run_id.map(|s| s.to_string());

        for (tok_key, entry) in map.iter_mut() {
            let match_tid = sel_token_id
                .map(|tid| constant_time_eq(&entry.token_id, tid))
                .unwrap_or(false);
            let match_tok = sel_token
                .map(|raw| constant_time_eq(tok_key, raw))
                .unwrap_or(false);
            let match_run = sel_run_id
                .map(|rid| entry.owner_run_id == rid)
                .unwrap_or(false);
            if match_tid || match_tok || match_run {
                if matched_token_id.is_none() {
                    matched_token_id = Some(entry.token_id.clone());
                }
                if matched_run_id.is_none() {
                    matched_run_id = Some(entry.owner_run_id.clone());
                }
                if !entry.revoked {
                    entry.revoked = true;
                    revoked_count += 1;
                }
            }
        }

        Ok(json!({
            "ok": true,
            "revoked_count": revoked_count,
            "owner_run_id": matched_run_id,
            "token_id": matched_token_id,
        }))
    }

    /// Atomically verifies token validity, TTL, capability scope, and consumes 1 request slot.
    pub fn verify_and_consume(
        &self,
        token: &str,
        capability: &str,
    ) -> Result<String, CapTokenCheckError> {
        if !is_valid_token_format(token) {
            return Err(CapTokenCheckError::Invalid);
        }
        let now_us = now_utc_micros();
        let mut map = self.inner.lock().map_err(|_| CapTokenCheckError::Invalid)?;

        // Check expiration for the presented token before pruning so Expired vs Invalid stays distinct.
        let matched_key = map
            .keys()
            .find(|k| constant_time_eq(k, token))
            .cloned();
        let Some(key) = matched_key else {
            Self::prune_expired_locked(&mut map, now_us);
            return Err(CapTokenCheckError::Invalid);
        };
        let is_expired = map
            .get(&key)
            .map(|e| now_us >= e.expires_at_us)
            .unwrap_or(true);
        if is_expired {
            map.remove(&key);
            Self::prune_expired_locked(&mut map, now_us);
            return Err(CapTokenCheckError::Expired);
        }
        let Some(entry) = map.get_mut(&key) else {
            return Err(CapTokenCheckError::Invalid);
        };
        if entry.revoked {
            return Err(CapTokenCheckError::Revoked);
        }
        if !entry.allowed_capabilities.iter().any(|c| c == capability) {
            return Err(CapTokenCheckError::ScopeDenied {
                capability: capability.to_string(),
            });
        }
        if entry.used_requests >= entry.max_requests {
            return Err(CapTokenCheckError::QuotaExceeded {
                max_requests: entry.max_requests,
            });
        }
        entry.used_requests += 1;
        Ok(entry.token_id.clone())
    }

    #[cfg(test)]
    pub(crate) fn force_expire_for_test(&self, token: &str) {
        if let Ok(mut map) = self.inner.lock() {
            if let Some(entry) = map.get_mut(token) {
                entry.expires_at_us = now_utc_micros() - 1;
            }
        }
    }

    pub fn active_count(&self) -> usize {
        let now_us = now_utc_micros();
        if let Ok(mut map) = self.inner.lock() {
            Self::prune_expired_locked(&mut map, now_us);
            map.values().filter(|e| !e.revoked).count()
        } else {
            0
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::thread;

    fn sample_req(caps: &[&str], max_req: u64, ttl: u64, run_id: &str) -> CapTokenIssueRequest {
        CapTokenIssueRequest {
            allowed_capabilities: caps.iter().map(|s| s.to_string()).collect(),
            max_requests: max_req,
            ttl_seconds: ttl,
            owner_run_id: run_id.to_string(),
        }
    }

    #[test]
    fn issue_verify_scope_quota_revoke_and_expire() {
        let store = CapabilityTokenStore::new();
        let issued = store
            .issue(sample_req(&["tts.zh"], 2, 60, "run-test-1"))
            .unwrap();
        assert!(issued.token.starts_with(TOKEN_PREFIX));
        assert_eq!(issued.token.len(), TOKEN_TOTAL_LEN);
        assert!(issued.token_id.starts_with("tok_"));
        assert!(!issued.token.contains(&issued.token_id[4..]));

        // Scope denied must NOT consume quota
        assert_eq!(
            store.verify_and_consume(&issued.token, "llm.rp_local"),
            Err(CapTokenCheckError::ScopeDenied {
                capability: "llm.rp_local".to_string()
            })
        );
        assert_eq!(store.verify_and_consume(&issued.token, "tts.zh"), Ok(issued.token_id.clone()));
        assert_eq!(store.verify_and_consume(&issued.token, "tts.zh"), Ok(issued.token_id.clone()));
        assert_eq!(
            store.verify_and_consume(&issued.token, "tts.zh"),
            Err(CapTokenCheckError::QuotaExceeded { max_requests: 2 })
        );

        // Revoke is idempotent and yields Revoked on replay
        let rev1 = store.revoke(&json!({"token_id": issued.token_id})).unwrap();
        assert_eq!(rev1["revoked_count"], 1);
        let rev2 = store.revoke(&json!({"owner_run_id": "run-test-1"})).unwrap();
        assert_eq!(rev2["revoked_count"], 0);
        assert_eq!(
            store.verify_and_consume(&issued.token, "tts.zh"),
            Err(CapTokenCheckError::Revoked)
        );

        // Expired token yields Expired then gets purged
        let issued2 = store
            .issue(sample_req(&["tts.zh"], 5, 60, "run-test-2"))
            .unwrap();
        store.force_expire_for_test(&issued2.token);
        assert_eq!(
            store.verify_and_consume(&issued2.token, "tts.zh"),
            Err(CapTokenCheckError::Expired)
        );
        assert_eq!(
            store.verify_and_consume(&issued2.token, "tts.zh"),
            Err(CapTokenCheckError::Invalid)
        );
    }

    #[test]
    fn concurrent_quota_never_overshoots() {
        let store = Arc::new(CapabilityTokenStore::new());
        let issued = store
            .issue(sample_req(&["tts.zh"], 3, 60, "run-conc"))
            .unwrap();
        let handles: Vec<_> = (0..10)
            .map(|_| {
                let s = Arc::clone(&store);
                let t = issued.token.clone();
                thread::spawn(move || s.verify_and_consume(&t, "tts.zh"))
            })
            .collect();
        let mut ok_cnt = 0usize;
        let mut quota_cnt = 0usize;
        for h in handles {
            match h.join().unwrap() {
                Ok(_) => ok_cnt += 1,
                Err(CapTokenCheckError::QuotaExceeded { max_requests: 3 }) => quota_cnt += 1,
                other => panic!("unexpected result: {other:?}"),
            }
        }
        assert_eq!(ok_cnt, 3);
        assert_eq!(quota_cnt, 7);
    }

    #[test]
    fn header_extraction_mismatch_and_admin_guard() {
        let mut h = HashMap::new();
        let tok_a = format!("{TOKEN_PREFIX}{}", "a".repeat(64));
        let tok_b = format!("{TOKEN_PREFIX}{}", "b".repeat(64));
        h.insert("x-opl-cap-token".to_string(), tok_a.clone());
        h.insert("authorization".to_string(), format!("Bearer {tok_b}"));
        assert_eq!(extract_cap_token(&h).unwrap_err().0, 401);

        h.insert("authorization".to_string(), format!("bearer {tok_a}"));
        assert_eq!(extract_cap_token(&h).unwrap(), Some(tok_a.clone()));
        assert!(is_cap_token_auth_header(&format!("Bearer {tok_a}")));
        assert!(!is_cap_token_auth_header("Bearer regular-secret"));

        let tmp = std::env::temp_dir().join(format!("opl-cap-admin-{}", now_utc_micros()));
        let cfg_dir = tmp.join(".config/opl");
        fs::create_dir_all(&cfg_dir).unwrap();

        let empty_h = HashMap::new();
        assert!(check_admin_surface(true, false, &empty_h, &tmp).is_ok());
        assert_eq!(check_admin_surface(false, false, &empty_h, &tmp).unwrap_err().0, 403);
        assert_eq!(check_admin_surface(true, true, &empty_h, &tmp).unwrap_err().0, 403);

        let mut fwd_h = HashMap::new();
        fwd_h.insert("x-forwarded-for".to_string(), "127.0.0.1".to_string());
        assert_eq!(check_admin_surface(true, false, &fwd_h, &tmp).unwrap_err().0, 403);

        let mut cap_h = HashMap::new();
        cap_h.insert("authorization".to_string(), format!("Bearer {tok_a}"));
        assert_eq!(check_admin_surface(true, false, &cap_h, &tmp).unwrap_err().0, 403);

        fs::write(cfg_dir.join("gateway-admin.token"), "adm-secret-123\n").unwrap();
        assert_eq!(check_admin_surface(true, false, &empty_h, &tmp).unwrap_err().0, 403);
        let mut adm_h = HashMap::new();
        adm_h.insert("authorization".to_string(), "Bearer adm-secret-123".to_string());
        assert!(check_admin_surface(true, false, &adm_h, &tmp).is_ok());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn parse_issue_rejects_wildcards_and_bad_bounds() {
        assert!(parse_issue_request(&json!({"allowed_capabilities": ["*"], "owner_run_id": "r1"})).is_err());
        assert!(parse_issue_request(&json!({"allowed_capabilities": [], "owner_run_id": "r1"})).is_err());
        assert!(parse_issue_request(&json!({"allowed_capabilities": ["tts.zh"], "max_requests": 0, "owner_run_id": "r1"})).is_err());
        assert!(parse_issue_request(&json!({"allowed_capabilities": ["tts.zh"], "ttl_seconds": 1, "owner_run_id": "r1"})).is_err());
        assert!(parse_issue_request(&json!({"allowed_capabilities": ["tts.zh"], "owner_run_id": "bad id!"})).is_err());
        let ok = parse_issue_request(&json!({"allowed_capabilities": ["tts.zh", "tts.zh"], "owner_run_id": "run-ok"})).unwrap();
        assert_eq!(ok.allowed_capabilities, vec!["tts.zh"]);
        assert_eq!(ok.max_requests, DEFAULT_MAX_REQUESTS);
        assert_eq!(ok.ttl_seconds, DEFAULT_TTL_SECONDS);
    }
}
