mod cap_tokens;
mod gateway;
mod gpu_arbiter;
mod sqlite_ffi;

use serde_json::{json, Map, Value};
use sqlite_ffi::{enforce_mode_0600, FileFlock, SqliteConn};
use std::env;
use std::ffi::CString;
use std::fs;
use std::io::Read;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const LEASE_SCHEMA_V2: &str = "codex_fleet_leases.v2";
const LEASE_SCHEMA_V3: &str = "codex_fleet_leases.v3";
const RUN_HISTORY_SCHEMA: &str = "opl_fleet_run_history.v2";
const LEGACY_RUN_HISTORY_SCHEMA: &str = "opl_fleet_run_history.v1";
const MAX_RETENTION_CAP: i64 = 100_000;

#[derive(Debug)]
enum DispatchOutcome {
    Fallback,
    FleetErr(String),
}

#[derive(Default, Clone, Debug)]
struct RootOpts {
    instance: Option<String>,
    instance_pointer: Option<PathBuf>,
    routes: Option<PathBuf>,
    state_root: Option<PathBuf>,
}

#[derive(Debug)]
enum FastCommand {
    LeaseShow {
        node_id: Option<String>,
    },
    LeaseRenew {
        node_id: String,
        lease_id: String,
        generation: i64,
        nonce: String,
        owner_task: String,
        ttl_seconds: i64,
        phase: Option<String>,
    },
    LeaseRelease {
        node_id: String,
        lease_id: String,
        generation: i64,
        nonce: String,
        owner_task: String,
    },
    LeaseReap {
        node_id: Option<String>,
    },
    LeaseCacheSnapshot,
    WorkloadProbe {
        endpoints_json: String,
        timeout_ms: u64,
    },
    WorkloadDrain {
        endpoint: String,
        timeout_ms: u64,
        undrain: bool,
    },
    WorkloadWol {
        mac: String,
        broadcast: String,
        port: u16,
    },
    Runs {
        limit: i64,
        node: Option<String>,
        category: Option<String>,
        status: Option<String>,
        since: Option<String>,
    },
    Gateway {
        listen: String,
        max_threads: usize,
        bridge_listen: Option<String>,
    },
    Gpu(gpu_arbiter::GpuCommand),
}

pub(crate) fn now_utc_micros() -> i64 {
    match SystemTime::now().duration_since(UNIX_EPOCH) {
        Ok(d) => d.as_micros() as i64,
        Err(_) => 0,
    }
}

fn days_to_ymd(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    (year, m as u32, d as u32)
}

fn is_leap_year(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)
}

fn ymd_to_days(year: i64, month: u32, day: u32) -> Result<i64, String> {
    if !(1..=12).contains(&month) || day < 1 {
        return Err("invalid calendar date".to_string());
    }
    let max_day = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(year) {
                29
            } else {
                28
            }
        }
        _ => return Err("invalid month".to_string()),
    };
    if day > max_day {
        return Err("invalid day of month".to_string());
    }
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = month as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + (day as u64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Ok(era * 146_097 + (doe as i64) - 719_468)
}

fn format_utc_micros(micros: i64, include_micros: bool) -> String {
    let total_secs = micros.div_euclid(1_000_000);
    let sub_micros = micros.rem_euclid(1_000_000);
    let days = total_secs.div_euclid(86_400);
    let sod = total_secs.rem_euclid(86_400);
    let (year, month, day) = days_to_ymd(days);
    let hour = sod / 3600;
    let minute = (sod % 3600) / 60;
    let second = sod % 60;
    if include_micros && sub_micros != 0 {
        format!(
            "{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{sub_micros:06}+00:00"
        )
    } else {
        format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}+00:00")
    }
}

fn parse_utc_micros(raw: &str) -> Result<i64, String> {
    let s = raw.trim();
    if s.len() < 20 {
        return Err("lease timestamp must include a timezone".to_string());
    }
    let bytes = s.as_bytes();
    if bytes[4] != b'-' || bytes[7] != b'-' || (bytes[10] != b'T' && bytes[10] != b't' && bytes[10] != b' ')
        || bytes[13] != b':' || bytes[16] != b':'
    {
        return Err(format!("invalid ISO-8601 timestamp: {raw:?}"));
    }
    let year: i64 = s[0..4].parse().map_err(|_| "invalid year".to_string())?;
    let month: u32 = s[5..7].parse().map_err(|_| "invalid month".to_string())?;
    let day: u32 = s[8..10].parse().map_err(|_| "invalid day".to_string())?;
    let hour: i64 = s[11..13].parse().map_err(|_| "invalid hour".to_string())?;
    let minute: i64 = s[14..16].parse().map_err(|_| "invalid minute".to_string())?;
    let second: i64 = s[17..19].parse().map_err(|_| "invalid second".to_string())?;
    if !(0..=23).contains(&hour) || !(0..=59).contains(&minute) || !(0..=59).contains(&second) {
        return Err("invalid time component".to_string());
    }

    let rest = &s[19..];
    let (frac_part, tz_part) = if let Some(stripped) = rest.strip_prefix('.') {
        let tz_pos = stripped
            .find(|c: char| c == 'Z' || c == 'z' || c == '+' || c == '-')
            .ok_or_else(|| "lease timestamp must include a timezone".to_string())?;
        (&stripped[..tz_pos], &stripped[tz_pos..])
    } else {
        ("", rest)
    };

    let mut micros_part: i64 = 0;
    if !frac_part.is_empty() {
        if !frac_part.bytes().all(|b| b.is_ascii_digit()) {
            return Err("invalid fractional seconds".to_string());
        }
        let mut padded = [b'0'; 6];
        for (i, b) in frac_part.bytes().take(6).enumerate() {
            padded[i] = b;
        }
        let frac_str = std::str::from_utf8(&padded).unwrap_or("000000");
        micros_part = frac_str.parse().unwrap_or(0);
    }

    let offset_secs: i64 = if tz_part == "Z" || tz_part == "z" {
        0
    } else if tz_part.starts_with('+') || tz_part.starts_with('-') {
        let sign: i64 = if tz_part.starts_with('-') { -1 } else { 1 };
        let body = &tz_part[1..];
        let (oh, om) = if body.len() == 5 && body.as_bytes()[2] == b':' {
            (&body[0..2], &body[3..5])
        } else if body.len() == 4 {
            (&body[0..2], &body[2..4])
        } else {
            return Err("invalid timezone offset".to_string());
        };
        let h: i64 = oh.parse().map_err(|_| "invalid tz hour".to_string())?;
        let m: i64 = om.parse().map_err(|_| "invalid tz min".to_string())?;
        if !(0..=23).contains(&h) || !(0..=59).contains(&m) {
            return Err("invalid tz bounds".to_string());
        }
        sign * (h * 3600 + m * 60)
    } else {
        return Err("lease timestamp must include a timezone".to_string());
    };

    let days = ymd_to_days(year, month, day)?;
    let utc_secs = days * 86_400 + hour * 3600 + minute * 60 + second - offset_secs;
    Ok(utc_secs * 1_000_000 + micros_part)
}

fn expand_tilde(path_str: &str, home: &Path) -> PathBuf {
    if path_str == "~" {
        return home.to_path_buf();
    }
    if let Some(rest) = path_str.strip_prefix("~/") {
        return home.join(rest);
    }
    PathBuf::from(path_str)
}

fn home_dir() -> Result<PathBuf, DispatchOutcome> {
    env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or(DispatchOutcome::Fallback)
}

fn normalize_node_id(raw: &str) -> Result<String, String> {
    if raw.contains('/') || raw.contains('\\') || raw.contains("..") {
        return Err(format!("invalid node id: {raw:?}"));
    }
    let lowered = raw.trim().to_ascii_lowercase();
    let mut out = String::with_capacity(lowered.len());
    let mut prev_dash = false;
    for ch in lowered.chars() {
        if ch.is_ascii_lowercase() || ch.is_ascii_digit() {
            out.push(ch);
            prev_dash = false;
        } else if !prev_dash {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_matches('-');
    let truncated = if trimmed.len() > 63 {
        trimmed[..63].trim_end_matches('-')
    } else {
        trimmed
    };
    let bytes = truncated.as_bytes();
    let valid = !bytes.is_empty()
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && (bytes[bytes.len() - 1].is_ascii_lowercase() || bytes[bytes.len() - 1].is_ascii_digit())
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-');
    if !valid {
        return Err(format!("invalid node id: {raw:?}"));
    }
    Ok(truncated.to_string())
}

fn validate_owner_task(raw: &str) -> Result<String, String> {
    if raw.is_empty() || raw.len() > 128 {
        return Err("owner task is invalid".to_string());
    }
    let bytes = raw.as_bytes();
    if !bytes[0].is_ascii_alphanumeric() {
        return Err("owner task is invalid".to_string());
    }
    if !bytes.iter().all(|b| {
        b.is_ascii_alphanumeric() || matches!(*b, b'.' | b'_' | b':' | b'@' | b'-')
    }) {
        return Err("owner task is invalid".to_string());
    }
    Ok(raw.to_string())
}

pub(crate) fn constant_time_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (x, y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub(crate) fn random_hex_bytes(byte_len: usize) -> Result<String, String> {
    let mut f = fs::File::open("/dev/urandom").map_err(|e| format!("urandom error: {e}"))?;
    let mut buf = vec![0u8; byte_len];
    f.read_exact(&mut buf)
        .map_err(|e| format!("urandom read error: {e}"))?;
    let mut out = String::with_capacity(byte_len * 2);
    for byte in buf {
        out.push_str(&format!("{byte:02x}"));
    }
    Ok(out)
}

fn random_hex_16() -> Result<String, String> {
    random_hex_bytes(16)
}

pub(crate) fn system_hostname_short() -> Result<String, String> {
    let mut buf = [0u8; 256];
    let rc = unsafe { libc::gethostname(buf.as_mut_ptr() as *mut libc::c_char, buf.len()) };
    if rc != 0 {
        return Err("failed to resolve hostname".to_string());
    }
    let nul_pos = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
    let host = String::from_utf8_lossy(&buf[..nul_pos]);
    let short = host.split('.').next().unwrap_or("");
    normalize_node_id(short)
}

#[cfg(target_os = "macos")]
pub(crate) fn last_os_errno() -> i32 {
    unsafe { *libc::__error() }
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn last_os_errno() -> i32 {
    unsafe { *libc::__errno_location() }
}

pub(crate) fn is_local_pid_dead(pid: i64) -> bool {
    if pid <= 1 || pid > i32::MAX as i64 {
        return false;
    }
    let rc = unsafe { libc::kill(pid as libc::pid_t, 0) };
    if rc == 0 {
        return false;
    }
    rc == -1 && last_os_errno() == libc::ESRCH
}

pub(crate) fn resolve_explicit_owner_pid(cli_pid: Option<i64>) -> Option<i64> {
    if let Some(v) = cli_pid {
        if v > 1 && v <= i32::MAX as i64 {
            return Some(v);
        }
        return None;
    }
    if let Ok(raw) = env::var("OPL_FLEET_OWNER_PID") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            if let Ok(v) = trimmed.parse::<i64>() {
                if v > 1 && v <= i32::MAX as i64 {
                    return Some(v);
                }
            }
        }
    }
    None
}

pub(crate) fn owner_host_matches_controller(owner_host: &str, controller_id: &str) -> bool {
    let oh = owner_host.trim();
    if oh.is_empty() {
        return false;
    }
    if oh.eq_ignore_ascii_case(controller_id) {
        return true;
    }
    if let Ok(norm) = normalize_node_id(oh) {
        if norm == controller_id {
            return true;
        }
    }
    if let Ok(sys_h) = system_hostname_short() {
        if !sys_h.is_empty()
            && (oh.eq_ignore_ascii_case(&sys_h)
                || normalize_node_id(oh).ok().as_deref() == Some(sys_h.as_str()))
        {
            return true;
        }
    }
    false
}

pub(crate) fn lease_has_dead_local_owner_pid(rec: &Map<String, Value>, controller_id: &str) -> bool {
    let owner_host = match rec.get("owner_host").and_then(|v| v.as_str()) {
        Some(h) if !h.trim().is_empty() => h,
        _ => return false,
    };
    let owner_pid = match rec.get("owner_pid").and_then(|v| v.as_i64()) {
        Some(p) if p > 1 => p,
        _ => return false,
    };
    owner_host_matches_controller(owner_host, controller_id) && is_local_pid_dead(owner_pid)
}

fn read_json_object(path: &Path) -> Result<Map<String, Value>, DispatchOutcome> {
    let raw = fs::read_to_string(path).map_err(|_| DispatchOutcome::Fallback)?;
    let val: Value = serde_json::from_str(&raw).map_err(|_| DispatchOutcome::Fallback)?;
    match val {
        Value::Object(map) => Ok(map),
        _ => Err(DispatchOutcome::Fallback),
    }
}

#[derive(Clone)]
struct RuntimeContext {
    fleet_root: PathBuf,
    state_root: PathBuf,
    node_id: String,
    routes_override: Option<PathBuf>,
    home: PathBuf,
}

fn resolve_runtime_context(opts: &RootOpts, writes_state: bool) -> Result<RuntimeContext, DispatchOutcome> {
    let home = home_dir()?;

    let (pointer_path, is_ext_pointer) = if let Some(ref p) = opts.instance_pointer {
        (p.clone(), true)
    } else if let Some(env_p) = env::var("OPL_FLEET_INSTANCE_POINTER")
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| env::var("OPL_FLOW_INSTANCE_POINTER").ok().filter(|s| !s.is_empty()))
    {
        (expand_tilde(&env_p, &home), true)
    } else {
        (home.join(".config/opl-flow/instance.json"), false)
    };

    let bound: Option<PathBuf> = match fs::symlink_metadata(&pointer_path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(DispatchOutcome::Fallback);
            }
            let obj = read_json_object(&pointer_path)?;
            let schema_ok = match obj.get("schema") {
                Some(Value::String(s)) => s == "opl_flow_instance_pointer.v1",
                None | Some(Value::Null) if is_ext_pointer => true,
                _ => false,
            };
            let raw_path = obj.get("path").and_then(|v| v.as_str()).unwrap_or("");
            if !schema_ok || raw_path.is_empty() {
                return Err(DispatchOutcome::Fallback);
            }
            let expanded = expand_tilde(raw_path, &home);
            if !expanded.is_absolute() {
                return Err(DispatchOutcome::Fallback);
            }
            Some(fs::canonicalize(&expanded).map_err(|_| DispatchOutcome::Fallback)?)
        }
        Err(_) => {
            if is_ext_pointer {
                return Err(DispatchOutcome::Fallback);
            }
            None
        }
    };

    let configured_raw: PathBuf = if let Some(ref inst) = opts.instance {
        expand_tilde(inst, &home)
    } else if let Some(env_inst) = env::var("OPL_INSTANCE").ok().filter(|s| !s.is_empty()) {
        expand_tilde(&env_inst, &home)
    } else if let Some(ref b) = bound {
        b.clone()
    } else {
        return Err(DispatchOutcome::Fallback);
    };

    let instance = fs::canonicalize(&configured_raw).map_err(|_| DispatchOutcome::Fallback)?;
    let fleet_root = instance.join("fleet");
    let fleet_json_path = fleet_root.join("fleet.json");
    let nodes_json_path = fleet_root.join("nodes.json");
    if !fleet_json_path.is_file() || !nodes_json_path.is_file() {
        return Err(DispatchOutcome::Fallback);
    }

    if let Some(ref b) = bound {
        if &instance != b {
            return Err(DispatchOutcome::Fallback);
        }
    } else if writes_state && !is_ext_pointer {
        // Let Python perform initial locked write_instance_pointer binding once.
        return Err(DispatchOutcome::Fallback);
    }

    let default_cfg = home.join(".config/opl-flow/fleet/node.json");
    let legacy_cfg = home.join(".config/codex-fleet/node.json");
    let active_cfg = if default_cfg.is_file() {
        Some(default_cfg)
    } else if legacy_cfg.is_file() {
        Some(legacy_cfg)
    } else {
        None
    };

    let mut resolved_node_id: Option<String> = None;
    if let Some(ref cfg_path) = active_cfg {
        let cfg_obj = read_json_object(cfg_path)?;
        let enrolled_repo = cfg_obj.get("repository").and_then(|v| v.as_str()).unwrap_or("");
        if !enrolled_repo.is_empty() {
            let fleet_obj = read_json_object(&fleet_json_path)?;
            let req_repo = fleet_obj.get("repository").and_then(|v| v.as_str()).unwrap_or("");
            if enrolled_repo != req_repo {
                return Err(DispatchOutcome::Fallback);
            }
        }
        if let Some(nid) = cfg_obj.get("node_id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
            resolved_node_id = Some(normalize_node_id(nid).map_err(|_| DispatchOutcome::Fallback)?);
        }
    }
    let node_id = match resolved_node_id {
        Some(n) => n,
        None => system_hostname_short().map_err(|_| DispatchOutcome::Fallback)?,
    };

    let state_root = if let Some(ref sr) = opts.state_root {
        sr.clone()
    } else if let Some(env_sr) = env::var("OPL_FLEET_STATE_ROOT").ok().filter(|s| !s.is_empty()) {
        expand_tilde(&env_sr, &home)
    } else {
        home.join(".local/state/opl-flow/fleet")
    };

    Ok(RuntimeContext {
        fleet_root,
        state_root,
        node_id,
        routes_override: opts.routes.clone(),
        home,
    })
}

fn check_controller_guard(ctx: &RuntimeContext) -> Result<String, DispatchOutcome> {
    let nodes_obj = read_json_object(&ctx.fleet_root.join("nodes.json"))?;
    let has_controller_label = nodes_obj
        .get("nodes")
        .and_then(|v| v.as_object())
        .and_then(|m| m.get(&ctx.node_id))
        .and_then(|v| v.as_object())
        .and_then(|p| p.get("labels"))
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().any(|item| item.as_str() == Some("controller")))
        .unwrap_or(false);

    let (routes_path, is_ext) = if let Some(ref r) = ctx.routes_override {
        (r.clone(), true)
    } else if let Some(env_r) = env::var("OPL_FLEET_ROUTES_PATH")
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| env::var("OPL_FLEET_ROUTES").ok().filter(|s| !s.is_empty()))
    {
        (expand_tilde(&env_r, &ctx.home), true)
    } else {
        let p1 = ctx.home.join(".config/opl-flow/fleet/routes.json");
        let p2 = ctx.home.join(".config/codex-fleet/routes.json");
        if p1.is_file() {
            (p1, false)
        } else if p2.is_file() {
            (p2, false)
        } else {
            (p1, false)
        }
    };

    let is_local_route = if !routes_path.is_file() {
        if is_ext {
            return Err(DispatchOutcome::Fallback);
        }
        false
    } else {
        if !is_ext {
            enforce_mode_0600(&routes_path);
        }
        let routes_obj = read_json_object(&routes_path)?;
        let schema_ok = match routes_obj.get("schema") {
            Some(Value::String(s)) => s == "codex_fleet_routes.v1",
            None | Some(Value::Null) if is_ext => true,
            _ => false,
        };
        if !schema_ok {
            return Err(DispatchOutcome::Fallback);
        }
        let routes_map = routes_obj
            .get("routes")
            .and_then(|v| v.as_object())
            .ok_or(DispatchOutcome::Fallback)?;
        routes_map
            .get(&ctx.node_id)
            .and_then(|v| v.as_object())
            .and_then(|r| r.get("local"))
            .and_then(|v| v.as_bool())
            == Some(true)
    };

    if !has_controller_label || !is_local_route {
        return Err(DispatchOutcome::FleetErr(
            "lease commands must run on the configured Fleet controller".to_string(),
        ));
    }
    Ok(ctx.node_id.clone())
}

struct LeaseStoreData {
    schema: String,
    generation: i64,
    records: Vec<Map<String, Value>>,
    audit: Vec<Value>,
    pending_audit: Vec<Value>,
    loaded_from_db: bool,
}

fn ensure_lease_defaults(rec: &mut Map<String, Value>) {
    if !rec.contains_key("slots") {
        rec.insert("slots".to_string(), json!(1));
    }
    if !rec.contains_key("exclusive_node") {
        rec.insert("exclusive_node".to_string(), json!(true));
    }
    if !rec.contains_key("exclusive_tags") {
        rec.insert("exclusive_tags".to_string(), json!([]));
    }
    if !rec.contains_key("dispatch_adapter") {
        rec.insert("dispatch_adapter".to_string(), json!("lease-only"));
    }
}

fn sort_lease_records(records: &mut [Map<String, Value>]) {
    records.sort_by(|a, b| {
        let na = a.get("node_id").and_then(|v| v.as_str()).unwrap_or("");
        let nb = b.get("node_id").and_then(|v| v.as_str()).unwrap_or("");
        let ga = a.get("generation").and_then(|v| v.as_i64()).unwrap_or(0);
        let gb = b.get("generation").and_then(|v| v.as_i64()).unwrap_or(0);
        let la = a.get("lease_id").and_then(|v| v.as_str()).unwrap_or("");
        let lb = b.get("lease_id").and_then(|v| v.as_str()).unwrap_or("");
        na.cmp(nb).then_with(|| ga.cmp(&gb)).then_with(|| la.cmp(lb))
    });
}

fn has_legacy_node_pk(conn: &SqliteConn) -> Result<bool, String> {
    let stmt = conn.prepare("PRAGMA table_info(leases)")?;
    while stmt.step_row()? {
        let name = stmt.col_str(1)?;
        let pk = stmt.col_i64(5);
        if name == "node_id" && pk == 1 {
            return Ok(true);
        }
    }
    Ok(false)
}

fn init_lease_schema(conn: &SqliteConn) -> Result<(), DispatchOutcome> {
    if has_legacy_node_pk(conn).map_err(|_| DispatchOutcome::Fallback)? {
        // Delegate legacy v2 table migration to Python state_store.
        return Err(DispatchOutcome::Fallback);
    }
    conn.exec_batch(
        "CREATE TABLE IF NOT EXISTS lease_meta (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            schema_version TEXT NOT NULL,
            generation INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS leases (
            lease_id TEXT PRIMARY KEY,
            node_id TEXT NOT NULL,
            generation INTEGER NOT NULL,
            slots INTEGER NOT NULL DEFAULT 1,
            exclusive_node INTEGER NOT NULL DEFAULT 1,
            exclusive_tags_json TEXT NOT NULL DEFAULT '[]',
            record_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_leases_node_gen ON leases(node_id, generation ASC);
        CREATE TABLE IF NOT EXISTS lease_audit (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            record_json TEXT NOT NULL
        );",
    )
    .map_err(|e| DispatchOutcome::FleetErr(format!("lease schema init failed: {e}")))
}

fn load_lease_store(state_root: &Path) -> Result<LeaseStoreData, DispatchOutcome> {
    let db_path = state_root.join("controller/leases.sqlite3");
    let legacy_path = state_root.join("controller/leases.json");
    if !db_path.is_file() {
        if legacy_path.is_file() {
            return Err(DispatchOutcome::Fallback);
        }
        return Ok(LeaseStoreData {
            schema: LEASE_SCHEMA_V3.to_string(),
            generation: 0,
            records: Vec::new(),
            audit: Vec::new(),
            pending_audit: Vec::new(),
            loaded_from_db: false,
        });
    }

    let mut conn = SqliteConn::open(&db_path, false, false)
        .map_err(|_| DispatchOutcome::FleetErr(format!("lease store is unreadable: {}", db_path.display())))?;
    init_lease_schema(&conn)?;
    conn.begin(false)
        .map_err(|_| DispatchOutcome::FleetErr(format!("lease store is unreadable: {}", db_path.display())))?;

    let (raw_schema, generation) = {
        let meta_stmt = conn
            .prepare("SELECT schema_version, generation FROM lease_meta WHERE id = 1")
            .map_err(|_| DispatchOutcome::FleetErr(format!("lease store is unreadable: {}", db_path.display())))?;
        if !meta_stmt
            .step_row()
            .map_err(|_| DispatchOutcome::FleetErr(format!("lease store is unreadable: {}", db_path.display())))?
        {
            drop(meta_stmt);
            let _ = conn.commit();
            return Ok(LeaseStoreData {
                schema: LEASE_SCHEMA_V3.to_string(),
                generation: 0,
                records: Vec::new(),
                audit: Vec::new(),
                pending_audit: Vec::new(),
                loaded_from_db: false,
            });
        }
        (
            meta_stmt
                .col_str(0)
                .map_err(|_| DispatchOutcome::FleetErr("lease store is invalid".to_string()))?,
            meta_stmt.col_i64(1),
        )
    };

    if raw_schema != LEASE_SCHEMA_V3 && raw_schema != LEASE_SCHEMA_V2 {
        return Err(DispatchOutcome::FleetErr("lease store is invalid".to_string()));
    }

    let mut records: Vec<Map<String, Value>> = Vec::new();
    {
        let stmt = conn
            .prepare("SELECT record_json FROM leases ORDER BY node_id ASC, generation ASC, lease_id ASC")
            .map_err(|_| DispatchOutcome::FleetErr(format!("lease store is unreadable: {}", db_path.display())))?;
        while stmt
            .step_row()
            .map_err(|_| DispatchOutcome::FleetErr(format!("lease store is unreadable: {}", db_path.display())))?
        {
            let raw_json = stmt
                .col_str(0)
                .map_err(|_| DispatchOutcome::FleetErr("lease store is invalid".to_string()))?;
            let val: Value = serde_json::from_str(&raw_json)
                .map_err(|_| DispatchOutcome::FleetErr(format!("lease store is unreadable: {}", db_path.display())))?;
            match val {
                Value::Object(mut obj) => {
                    ensure_lease_defaults(&mut obj);
                    records.push(obj);
                }
                _ => return Err(DispatchOutcome::FleetErr("lease store is invalid".to_string())),
            }
        }
    }

    let mut audit: Vec<Value> = Vec::new();
    {
        let stmt = conn
            .prepare("SELECT record_json FROM lease_audit ORDER BY seq ASC")
            .map_err(|_| DispatchOutcome::FleetErr(format!("lease store is unreadable: {}", db_path.display())))?;
        while stmt
            .step_row()
            .map_err(|_| DispatchOutcome::FleetErr(format!("lease store is unreadable: {}", db_path.display())))?
        {
            let raw_json = stmt
                .col_str(0)
                .map_err(|_| DispatchOutcome::FleetErr("lease store is invalid".to_string()))?;
            let val: Value = serde_json::from_str(&raw_json)
                .map_err(|_| DispatchOutcome::FleetErr(format!("lease store is unreadable: {}", db_path.display())))?;
            audit.push(val);
        }
    }

    let _ = conn.commit();
    sort_lease_records(&mut records);

    Ok(LeaseStoreData {
        schema: LEASE_SCHEMA_V3.to_string(),
        generation,
        records,
        audit,
        pending_audit: Vec::new(),
        loaded_from_db: true,
    })
}

fn load_lease_records_only(state_root: &Path) -> Result<Vec<Map<String, Value>>, DispatchOutcome> {
    let db_path = state_root.join("controller/leases.sqlite3");
    let legacy_path = state_root.join("controller/leases.json");
    if !db_path.is_file() {
        if legacy_path.is_file() {
            return Err(DispatchOutcome::Fallback);
        }
        return Ok(Vec::new());
    }
    let mut conn = SqliteConn::open(&db_path, false, true)
        .map_err(|_| DispatchOutcome::FleetErr(format!("lease store is unreadable: {}", db_path.display())))?;
    conn.begin(false)
        .map_err(|_| DispatchOutcome::FleetErr(format!("lease store is unreadable: {}", db_path.display())))?;
    let tbl_exists = {
        let chk = conn
            .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='leases'")
            .map_err(|_| DispatchOutcome::FleetErr(format!("lease store is unreadable: {}", db_path.display())))?;
        chk.step_row()
            .map_err(|_| DispatchOutcome::FleetErr(format!("lease store is unreadable: {}", db_path.display())))?
    };
    if !tbl_exists {
        let _ = conn.commit();
        return Ok(Vec::new());
    }
    if has_legacy_node_pk(&conn).map_err(|_| DispatchOutcome::Fallback)? {
        let _ = conn.commit();
        return Err(DispatchOutcome::Fallback);
    }
    let mut records: Vec<Map<String, Value>> = Vec::new();
    {
        let stmt = conn
            .prepare("SELECT record_json FROM leases ORDER BY node_id ASC, generation ASC, lease_id ASC")
            .map_err(|_| DispatchOutcome::FleetErr(format!("lease store is unreadable: {}", db_path.display())))?;
        while stmt
            .step_row()
            .map_err(|_| DispatchOutcome::FleetErr(format!("lease store is unreadable: {}", db_path.display())))?
        {
            let raw_json = stmt
                .col_str(0)
                .map_err(|_| DispatchOutcome::FleetErr("lease store is invalid".to_string()))?;
            let val: Value = serde_json::from_str(&raw_json)
                .map_err(|_| DispatchOutcome::FleetErr(format!("lease store is unreadable: {}", db_path.display())))?;
            match val {
                Value::Object(mut obj) => {
                    ensure_lease_defaults(&mut obj);
                    records.push(obj);
                }
                _ => return Err(DispatchOutcome::FleetErr("lease store is invalid".to_string())),
            }
        }
    }
    let _ = conn.commit();
    sort_lease_records(&mut records);
    Ok(records)
}

fn load_lease_meta_and_records(state_root: &Path) -> Result<(i64, Vec<Map<String, Value>>), DispatchOutcome> {
    let db_path = state_root.join("controller/leases.sqlite3");
    let legacy_path = state_root.join("controller/leases.json");
    if !db_path.is_file() {
        if legacy_path.is_file() {
            return Err(DispatchOutcome::Fallback);
        }
        return Ok((0, Vec::new()));
    }
    let mut conn = SqliteConn::open(&db_path, false, false)
        .map_err(|_| DispatchOutcome::FleetErr(format!("lease store is unreadable: {}", db_path.display())))?;
    conn.begin(false)
        .map_err(|_| DispatchOutcome::FleetErr(format!("lease store is unreadable: {}", db_path.display())))?;
    let tbl_exists = {
        let chk = conn
            .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='leases'")
            .map_err(|_| DispatchOutcome::FleetErr(format!("lease store is unreadable: {}", db_path.display())))?;
        chk.step_row()
            .map_err(|_| DispatchOutcome::FleetErr(format!("lease store is unreadable: {}", db_path.display())))?
    };
    if !tbl_exists {
        let _ = conn.commit();
        return Ok((0, Vec::new()));
    }
    if has_legacy_node_pk(&conn).map_err(|_| DispatchOutcome::Fallback)? {
        let _ = conn.commit();
        return Err(DispatchOutcome::Fallback);
    }
    let generation = {
        let meta_stmt = conn
            .prepare("SELECT generation FROM lease_meta WHERE id = 1")
            .map_err(|_| DispatchOutcome::FleetErr(format!("lease store is unreadable: {}", db_path.display())))?;
        if meta_stmt
            .step_row()
            .map_err(|_| DispatchOutcome::FleetErr(format!("lease store is unreadable: {}", db_path.display())))?
        {
            meta_stmt.col_i64(0)
        } else {
            0
        }
    };
    let mut records: Vec<Map<String, Value>> = Vec::new();
    {
        let stmt = conn
            .prepare("SELECT record_json FROM leases ORDER BY node_id ASC, generation ASC, lease_id ASC")
            .map_err(|_| DispatchOutcome::FleetErr(format!("lease store is unreadable: {}", db_path.display())))?;
        while stmt
            .step_row()
            .map_err(|_| DispatchOutcome::FleetErr(format!("lease store is unreadable: {}", db_path.display())))?
        {
            let raw_json = stmt
                .col_str(0)
                .map_err(|_| DispatchOutcome::FleetErr("lease store is invalid".to_string()))?;
            let val: Value = serde_json::from_str(&raw_json)
                .map_err(|_| DispatchOutcome::FleetErr(format!("lease store is unreadable: {}", db_path.display())))?;
            match val {
                Value::Object(mut obj) => {
                    ensure_lease_defaults(&mut obj);
                    records.push(obj);
                }
                _ => return Err(DispatchOutcome::FleetErr("lease store is invalid".to_string())),
            }
        }
    }
    let _ = conn.commit();
    sort_lease_records(&mut records);
    Ok((generation, records))
}

fn save_lease_store(state_root: &Path, store: &mut LeaseStoreData) -> Result<(), DispatchOutcome> {
    let db_path = state_root.join("controller/leases.sqlite3");
    sort_lease_records(&mut store.records);
    if store.audit.len() > 200 {
        let drop_count = store.audit.len() - 200;
        store.audit.drain(0..drop_count);
    }

    let mut conn = SqliteConn::open(&db_path, true, false)
        .map_err(|e| DispatchOutcome::FleetErr(format!("lease store write failed: {e}")))?;
    init_lease_schema(&conn)?;
    conn.begin(true)
        .map_err(|e| DispatchOutcome::FleetErr(format!("lease store begin failed: {e}")))?;

    {
        let meta_stmt = conn
            .prepare("INSERT OR REPLACE INTO lease_meta(id, schema_version, generation) VALUES(1, ?, ?)")
            .map_err(|e| DispatchOutcome::FleetErr(format!("lease meta write failed: {e}")))?;
        meta_stmt
            .bind_str(1, &store.schema)
            .map_err(|e| DispatchOutcome::FleetErr(e))?;
        meta_stmt
            .bind_i64(2, store.generation)
            .map_err(|e| DispatchOutcome::FleetErr(e))?;
        meta_stmt
            .step_row()
            .map_err(|e| DispatchOutcome::FleetErr(e))?;
    }

    conn.exec_batch("DELETE FROM leases")
        .map_err(|e| DispatchOutcome::FleetErr(e))?;

    for rec in &store.records {
        let lease_id = rec.get("lease_id").and_then(|v| v.as_str()).unwrap_or("");
        let node_id = rec.get("node_id").and_then(|v| v.as_str()).unwrap_or("");
        let gen = rec.get("generation").and_then(|v| v.as_i64()).unwrap_or(0);
        let slots = rec.get("slots").and_then(|v| v.as_i64()).unwrap_or(1);
        let excl = if rec.get("exclusive_node").and_then(|v| v.as_bool()).unwrap_or(true) {
            1_i64
        } else {
            0_i64
        };
        let mut tags: Vec<String> = rec
            .get("exclusive_tags")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default();
        tags.sort();
        tags.dedup();
        let tags_json = serde_json::to_string(&tags).unwrap_or_else(|_| "[]".to_string());
        let rec_json = serde_json::to_string(rec)
            .map_err(|e| DispatchOutcome::FleetErr(format!("serialize lease failed: {e}")))?;

        let ins = conn
            .prepare(
                "INSERT INTO leases(
                    lease_id, node_id, generation, slots, exclusive_node, exclusive_tags_json, record_json
                 ) VALUES (?, ?, ?, ?, ?, ?, ?)",
            )
            .map_err(|e| DispatchOutcome::FleetErr(e))?;
        ins.bind_str(1, lease_id).map_err(DispatchOutcome::FleetErr)?;
        ins.bind_str(2, node_id).map_err(DispatchOutcome::FleetErr)?;
        ins.bind_i64(3, gen).map_err(DispatchOutcome::FleetErr)?;
        ins.bind_i64(4, slots).map_err(DispatchOutcome::FleetErr)?;
        ins.bind_i64(5, excl).map_err(DispatchOutcome::FleetErr)?;
        ins.bind_str(6, &tags_json).map_err(DispatchOutcome::FleetErr)?;
        ins.bind_str(7, &rec_json).map_err(DispatchOutcome::FleetErr)?;
        ins.step_row().map_err(DispatchOutcome::FleetErr)?;
    }

    let to_insert: Vec<Value> = if !store.pending_audit.is_empty() {
        std::mem::take(&mut store.pending_audit)
    } else if !store.loaded_from_db && !store.audit.is_empty() {
        store.audit.clone()
    } else {
        Vec::new()
    };
    if !to_insert.is_empty() {
        for event in &to_insert {
            let ev_json = serde_json::to_string(event)
                .map_err(|e| DispatchOutcome::FleetErr(format!("serialize audit failed: {e}")))?;
            let ins = conn
                .prepare("INSERT INTO lease_audit(record_json) VALUES (?)")
                .map_err(DispatchOutcome::FleetErr)?;
            ins.bind_str(1, &ev_json).map_err(DispatchOutcome::FleetErr)?;
            ins.step_row().map_err(DispatchOutcome::FleetErr)?;
        }
        conn.exec_batch(
            "DELETE FROM lease_audit WHERE seq NOT IN (SELECT seq FROM lease_audit ORDER BY seq DESC LIMIT 200)",
        )
        .map_err(DispatchOutcome::FleetErr)?;
    }

    conn.commit().map_err(DispatchOutcome::FleetErr)?;
    store.loaded_from_db = true;
    Ok(())
}

fn public_lease(rec: &Map<String, Value>, now_micros: i64) -> Result<Value, String> {
    let expires_str = rec
        .get("expires_at")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "lease expires_at missing".to_string())?;
    let expires_micros = parse_utc_micros(expires_str)?;
    let expired = expires_micros <= now_micros;
    let ttl_remaining = if expires_micros > now_micros {
        (expires_micros - now_micros) / 1_000_000
    } else {
        0
    };
    let mut out = rec.clone();
    out.remove("nonce");
    out.insert(
        "state".to_string(),
        json!(if expired { "expired" } else { "leased" }),
    );
    out.insert(
        "observed_at".to_string(),
        json!(format_utc_micros(now_micros, true)),
    );
    out.insert("ttl_remaining_seconds".to_string(), json!(ttl_remaining));
    Ok(Value::Object(out))
}

fn append_audit(store: &mut LeaseStoreData, event: &str, rec: &Map<String, Value>, now_micros: i64, reason: &str) {
    let truncated_reason: String = reason.chars().take(120).collect();
    let entry = json!({
        "at": format_utc_micros(now_micros, true),
        "event": event,
        "generation": rec.get("generation").cloned().unwrap_or(json!(0)),
        "lease_id": rec.get("lease_id").cloned().unwrap_or(json!("")),
        "node_id": rec.get("node_id").cloned().unwrap_or(json!("")),
        "reason": truncated_reason,
    });
    store.audit.push(entry.clone());
    if store.audit.len() > 200 {
        let drop_count = store.audit.len() - 200;
        store.audit.drain(0..drop_count);
    }
    store.pending_audit.push(entry);
    if store.pending_audit.len() > 200 {
        let drop_count = store.pending_audit.len() - 200;
        store.pending_audit.drain(0..drop_count);
    }
}

fn resolve_cas_index(
    records: &[Map<String, Value>],
    node_id: &str,
    lease_id: &str,
    owner_task: &str,
) -> Option<usize> {
    if let Some(idx) = records.iter().position(|r| {
        r.get("lease_id").and_then(|v| v.as_str()) == Some(lease_id)
            && r.get("node_id").and_then(|v| v.as_str()) == Some(node_id)
    }) {
        return Some(idx);
    }
    let on_node: Vec<usize> = records
        .iter()
        .enumerate()
        .filter_map(|(i, r)| {
            if r.get("node_id").and_then(|v| v.as_str()) == Some(node_id) {
                Some(i)
            } else {
                None
            }
        })
        .collect();
    if on_node.is_empty() {
        return None;
    }
    on_node
        .iter()
        .copied()
        .find(|&i| records[i].get("owner_task").and_then(|v| v.as_str()) == Some(owner_task))
        .or(Some(on_node[0]))
}

fn verify_cas_record(
    rec: &Map<String, Value>,
    lease_id: &str,
    generation: i64,
    nonce: &str,
    owner_task: &str,
    now_micros: i64,
) -> Result<(), String> {
    let expires_str = rec
        .get("expires_at")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "lease expires_at missing".to_string())?;
    if parse_utc_micros(expires_str)? <= now_micros {
        return Err("lease expired; run lease reap".to_string());
    }
    let expected_owner = validate_owner_task(owner_task)?;
    let cur_owner = rec.get("owner_task").and_then(|v| v.as_str()).unwrap_or("");
    if cur_owner != expected_owner {
        return Err("lease owner mismatch".to_string());
    }
    let cur_lid = rec.get("lease_id").and_then(|v| v.as_str()).unwrap_or("");
    let cur_gen = rec.get("generation").and_then(|v| v.as_i64()).unwrap_or(-1);
    let cur_nonce = rec.get("nonce").and_then(|v| v.as_str()).unwrap_or("");
    if cur_lid != lease_id || cur_gen != generation || !constant_time_eq(cur_nonce, nonce) {
        return Err("lease compare-and-swap mismatch".to_string());
    }
    Ok(())
}

fn exec_lease_show(state_root: &Path, controller: &str, node_id: Option<&str>) -> Result<Value, DispatchOutcome> {
    let target_node = match node_id {
        Some(raw) => Some(normalize_node_id(raw).map_err(DispatchOutcome::FleetErr)?),
        None => None,
    };
    let observed = now_utc_micros();
    let lock_path = state_root.join("controller/leases.lock");
    let store = {
        let _flock = FileFlock::acquire_exclusive(&lock_path, Duration::from_secs(30))
            .map_err(DispatchOutcome::FleetErr)?;
        load_lease_store(state_root)?
    };

    let mut leases_out = Vec::new();
    for rec in &store.records {
        if let Some(ref target) = target_node {
            if rec.get("node_id").and_then(|v| v.as_str()) != Some(target.as_str()) {
                continue;
            }
        }
        leases_out.push(public_lease(rec, observed).map_err(DispatchOutcome::FleetErr)?);
    }

    Ok(json!({
        "audit": store.audit,
        "controller": controller,
        "generation": store.generation,
        "leases": leases_out,
        "observed_at": format_utc_micros(observed, true),
        "schema": "codex_fleet_lease_readback.v2",
    }))
}

fn exec_lease_renew(
    state_root: &Path,
    controller: &str,
    raw_node_id: &str,
    lease_id: &str,
    generation: i64,
    nonce: &str,
    owner_task: &str,
    ttl_seconds: i64,
    phase: Option<&str>,
    observed_override: Option<i64>,
) -> Result<Value, DispatchOutcome> {
    let node_id = normalize_node_id(raw_node_id).map_err(DispatchOutcome::FleetErr)?;
    if !(60..=86_400).contains(&ttl_seconds) {
        return Err(DispatchOutcome::FleetErr(
            "lease ttl must be between 60 and 86400 seconds".to_string(),
        ));
    }
    let observed = observed_override.unwrap_or_else(now_utc_micros);
    let lock_path = state_root.join("controller/leases.lock");
    let _flock = FileFlock::acquire_exclusive(&lock_path, Duration::from_secs(30))
        .map_err(DispatchOutcome::FleetErr)?;
    let mut store = load_lease_store(state_root)?;
    store.schema = LEASE_SCHEMA_V3.to_string();

    let idx = resolve_cas_index(&store.records, &node_id, lease_id, owner_task)
        .ok_or_else(|| DispatchOutcome::FleetErr(format!("node has no active lease: {node_id}")))?;
    verify_cas_record(
        &store.records[idx],
        lease_id,
        generation,
        nonce,
        owner_task,
        observed,
    )
    .map_err(DispatchOutcome::FleetErr)?;

    let cur_phase = store.records[idx]
        .get("phase")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let next_phase = phase.unwrap_or(&cur_phase);
    if !matches!(next_phase, "interruptible" | "non-interruptible")
        || (cur_phase == "non-interruptible" && next_phase != "non-interruptible")
    {
        return Err(DispatchOutcome::FleetErr(
            "lease phase transition is invalid".to_string(),
        ));
    }

    store.generation += 1;
    let new_nonce = random_hex_16().map_err(DispatchOutcome::FleetErr)?;
    let new_expires = format_utc_micros(observed + ttl_seconds * 1_000_000, true);

    let mut renewed = store.records[idx].clone();
    renewed.insert("generation".to_string(), json!(store.generation));
    renewed.insert("nonce".to_string(), json!(new_nonce));
    renewed.insert("phase".to_string(), json!(next_phase));
    renewed.insert("expires_at".to_string(), json!(new_expires));

    store.records[idx] = renewed.clone();
    append_audit(&mut store, "renew", &renewed, observed, "owner-renewed");
    save_lease_store(state_root, &mut store)?;

    Ok(json!({
        "action": "renew",
        "controller": controller,
        "lease": Value::Object(renewed),
        "schema": "codex_fleet_lease_transaction.v2",
    }))
}

fn exec_lease_release(
    state_root: &Path,
    controller: &str,
    raw_node_id: &str,
    lease_id: &str,
    generation: i64,
    nonce: &str,
    owner_task: &str,
    observed_override: Option<i64>,
) -> Result<Value, DispatchOutcome> {
    let node_id = normalize_node_id(raw_node_id).map_err(DispatchOutcome::FleetErr)?;
    let observed = observed_override.unwrap_or_else(now_utc_micros);
    let lock_path = state_root.join("controller/leases.lock");
    let current = {
        let _flock = FileFlock::acquire_exclusive(&lock_path, Duration::from_secs(30))
            .map_err(DispatchOutcome::FleetErr)?;
        let mut store = load_lease_store(state_root)?;
        store.schema = LEASE_SCHEMA_V3.to_string();

        let idx = resolve_cas_index(&store.records, &node_id, lease_id, owner_task)
            .ok_or_else(|| DispatchOutcome::FleetErr(format!("node has no active lease: {node_id}")))?;
        verify_cas_record(
            &store.records[idx],
            lease_id,
            generation,
            nonce,
            owner_task,
            observed,
        )
        .map_err(DispatchOutcome::FleetErr)?;

        let removed = store.records.remove(idx);
        store.generation += 1;
        append_audit(&mut store, "release", &removed, observed, "owner-released");
        save_lease_store(state_root, &mut store)?;
        removed
    };

    let pub_now = observed_override.unwrap_or_else(now_utc_micros);
    let pub_released = public_lease(&current, pub_now).map_err(DispatchOutcome::FleetErr)?;
    Ok(json!({
        "action": "release",
        "controller": controller,
        "released": pub_released,
        "schema": "codex_fleet_lease_transaction.v2",
    }))
}

fn exec_lease_reap(
    state_root: &Path,
    controller: &str,
    raw_node_id: Option<&str>,
    observed_override: Option<i64>,
) -> Result<Value, DispatchOutcome> {
    let target_node = match raw_node_id {
        Some(n) => Some(normalize_node_id(n).map_err(DispatchOutcome::FleetErr)?),
        None => None,
    };
    let observed = observed_override.unwrap_or_else(now_utc_micros);
    let lock_path = state_root.join("controller/leases.lock");
    let _flock = FileFlock::acquire_exclusive(&lock_path, Duration::from_secs(30))
        .map_err(DispatchOutcome::FleetErr)?;
    let mut store = load_lease_store(state_root)?;

    let mut retained = Vec::with_capacity(store.records.len());
    let mut reaped: Vec<(Map<String, Value>, &'static str)> = Vec::new();
    for rec in store.records.drain(..) {
        let matches_target = match target_node {
            Some(ref t) => rec.get("node_id").and_then(|v| v.as_str()) == Some(t.as_str()),
            None => true,
        };
        if matches_target {
            let exp_str = rec
                .get("expires_at")
                .and_then(|v| v.as_str())
                .ok_or_else(|| DispatchOutcome::FleetErr("lease expires_at missing".to_string()))?;
            let exp_micros = parse_utc_micros(exp_str).map_err(DispatchOutcome::FleetErr)?;
            if exp_micros <= observed {
                reaped.push((rec, "ttl-expired"));
                continue;
            }
            if lease_has_dead_local_owner_pid(&rec, controller) {
                reaped.push((rec, "owner-pid-dead"));
                continue;
            }
        }
        retained.push(rec);
    }
    store.records = retained;

    for (r, reason) in &reaped {
        append_audit(&mut store, "reap", r, observed, reason);
    }
    if !reaped.is_empty() {
        store.generation += 1;
        save_lease_store(state_root, &mut store)?;
    }

    let mut pub_reaped = Vec::with_capacity(reaped.len());
    for (r, _) in &reaped {
        pub_reaped.push(public_lease(r, observed).map_err(DispatchOutcome::FleetErr)?);
    }
    Ok(json!({
        "action": "reap",
        "controller": controller,
        "generation": store.generation,
        "reaped": pub_reaped,
        "schema": "codex_fleet_lease_transaction.v2",
    }))
}

fn exec_runs_query(
    state_root: &Path,
    limit: i64,
    node: Option<&str>,
    category: Option<&str>,
    status: Option<&str>,
    since: Option<&str>,
) -> Result<Value, DispatchOutcome> {
    if !(1..=10_000).contains(&limit) {
        return Err(DispatchOutcome::FleetErr(
            "runs limit must be between 1 and 10000".to_string(),
        ));
    }
    let db_path = state_root.join("controller/run_history.sqlite3");
    if !db_path.is_file() {
        return Ok(json!({
            "count": 0,
            "runs": [],
            "schema": RUN_HISTORY_SCHEMA,
        }));
    }

    let mut conn = SqliteConn::open(&db_path, false, true)
        .map_err(|_| DispatchOutcome::FleetErr(format!("run history store is unreadable: {}", db_path.display())))?;
    conn.begin(false)
        .map_err(|_| DispatchOutcome::FleetErr(format!("run history store is unreadable: {}", db_path.display())))?;

    {
        let tbl_check = conn
            .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='run_history'")
            .map_err(|_| DispatchOutcome::FleetErr(format!("run history store is unreadable: {}", db_path.display())))?;
        if !tbl_check
            .step_row()
            .map_err(|_| DispatchOutcome::FleetErr(format!("run history store is unreadable: {}", db_path.display())))?
        {
            drop(tbl_check);
            let _ = conn.commit();
            return Ok(json!({
                "count": 0,
                "runs": [],
                "schema": RUN_HISTORY_SCHEMA,
            }));
        }
    }

    {
        let meta_check = conn
            .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='run_history_meta'")
            .map_err(|_| DispatchOutcome::FleetErr(format!("run history store is unreadable: {}", db_path.display())))?;
        if meta_check
            .step_row()
            .map_err(|_| DispatchOutcome::FleetErr(format!("run history store is unreadable: {}", db_path.display())))?
        {
            let meta_stmt = conn
                .prepare("SELECT value FROM run_history_meta WHERE key = 'schema'")
                .map_err(|_| DispatchOutcome::FleetErr(format!("run history store is unreadable: {}", db_path.display())))?;
            if meta_stmt
                .step_row()
                .map_err(|_| DispatchOutcome::FleetErr(format!("run history store is unreadable: {}", db_path.display())))?
            {
                let ver = meta_stmt
                    .col_str(0)
                    .map_err(|_| DispatchOutcome::FleetErr(format!("run history store schema is invalid: {}", db_path.display())))?;
                if ver != RUN_HISTORY_SCHEMA && ver != LEGACY_RUN_HISTORY_SCHEMA {
                    return Err(DispatchOutcome::FleetErr(format!(
                        "run history store schema is invalid: {}",
                        db_path.display()
                    )));
                }
            }
        }
    }

    let mut clauses: Vec<&str> = Vec::new();
    let mut binds: Vec<&str> = Vec::new();
    if let Some(n) = node {
        clauses.push("executed_on = ?");
        binds.push(n);
    }
    if let Some(s) = status {
        clauses.push("status = ?");
        binds.push(s);
    }
    if let Some(sn) = since {
        clauses.push("started_at >= ?");
        binds.push(sn);
    }

    let where_sql = if clauses.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", clauses.join(" AND "))
    };
    let fetch_cap = if category.is_some() {
        MAX_RETENTION_CAP
    } else {
        limit
    };
    let sql = format!("SELECT record_json FROM run_history {where_sql} ORDER BY seq DESC LIMIT ?");

    let mut runs: Vec<Value> = Vec::new();
    {
        let stmt = conn
            .prepare(&sql)
            .map_err(|_| DispatchOutcome::FleetErr(format!("run history store is unreadable: {}", db_path.display())))?;
        for (i, val) in binds.iter().enumerate() {
            stmt.bind_str((i + 1) as i32, val)
                .map_err(|_| DispatchOutcome::FleetErr(format!("run history store is unreadable: {}", db_path.display())))?;
        }
        stmt.bind_i64((binds.len() + 1) as i32, fetch_cap)
            .map_err(|_| DispatchOutcome::FleetErr(format!("run history store is unreadable: {}", db_path.display())))?;

        while stmt
            .step_row()
            .map_err(|_| DispatchOutcome::FleetErr(format!("run history store is unreadable: {}", db_path.display())))?
        {
            let raw_json = stmt
                .col_str(0)
                .map_err(|_| DispatchOutcome::FleetErr(format!("run history store is unreadable: {}", db_path.display())))?;
            let parsed: Value = serde_json::from_str(&raw_json)
                .map_err(|_| DispatchOutcome::FleetErr(format!("run history store is unreadable: {}", db_path.display())))?;
            if let Some(cat) = category {
                let rec_cat = parsed
                    .get("task_category")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if rec_cat != cat {
                    continue;
                }
            }
            runs.push(parsed);
            if runs.len() as i64 >= limit {
                break;
            }
        }
    }
    let _ = conn.commit();

    Ok(json!({
        "count": runs.len(),
        "runs": runs,
        "schema": RUN_HISTORY_SCHEMA,
    }))
}

fn next_opt_val<'a>(args: &'a [String], idx: &mut usize, inline: Option<&'a str>) -> Result<String, DispatchOutcome> {
    if let Some(v) = inline {
        return Ok(v.to_string());
    }
    *idx += 1;
    args.get(*idx).cloned().ok_or(DispatchOutcome::Fallback)
}

fn split_flag(arg: &str) -> (&str, Option<&str>) {
    if let Some((k, v)) = arg.split_once('=') {
        (k, Some(v))
    } else {
        (arg, None)
    }
}

fn parse_fast_cli(args: &[String], home: &Path) -> Result<(RootOpts, FastCommand), DispatchOutcome> {
    if args.is_empty() || args.iter().any(|a| a == "-h" || a == "--help") {
        return Err(DispatchOutcome::Fallback);
    }
    let mut root = RootOpts::default();
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if !arg.starts_with('-') {
            break;
        }
        let (flag, inline) = split_flag(arg);
        match flag {
            "--instance" => root.instance = Some(next_opt_val(args, &mut i, inline)?),
            "--instance-pointer" => {
                let v = next_opt_val(args, &mut i, inline)?;
                root.instance_pointer = Some(expand_tilde(&v, home));
            }
            "--routes" => {
                let v = next_opt_val(args, &mut i, inline)?;
                root.routes = Some(expand_tilde(&v, home));
            }
            "--state-root" => {
                let v = next_opt_val(args, &mut i, inline)?;
                root.state_root = Some(expand_tilde(&v, home));
            }
            _ => return Err(DispatchOutcome::Fallback),
        }
        i += 1;
    }

    let cmd = args.get(i).map(|s| s.as_str()).ok_or(DispatchOutcome::Fallback)?;
    i += 1;

    match cmd {
        "runs" => {
            let mut limit: i64 = 20;
            let mut node: Option<String> = None;
            let mut category: Option<String> = None;
            let mut status: Option<String> = None;
            let mut since: Option<String> = None;
            while i < args.len() {
                let (flag, inline) = split_flag(&args[i]);
                match flag {
                    "--limit" => {
                        let v = next_opt_val(args, &mut i, inline)?;
                        limit = v.parse::<i64>().map_err(|_| DispatchOutcome::Fallback)?;
                    }
                    "--node" => node = Some(next_opt_val(args, &mut i, inline)?),
                    "--category" => category = Some(next_opt_val(args, &mut i, inline)?),
                    "--status" => status = Some(next_opt_val(args, &mut i, inline)?),
                    "--since" => since = Some(next_opt_val(args, &mut i, inline)?),
                    "--no-include-archive" => {}
                    "--include-archive" | _ => return Err(DispatchOutcome::Fallback),
                }
                i += 1;
            }
            Ok((
                root,
                FastCommand::Runs {
                    limit,
                    node,
                    category,
                    status,
                    since,
                },
            ))
        }
        "lease" => {
            let sub = args.get(i).map(|s| s.as_str()).ok_or(DispatchOutcome::Fallback)?;
            i += 1;
            match sub {
                "cache-snapshot" => {
                    if i < args.len() {
                        return Err(DispatchOutcome::Fallback);
                    }
                    Ok((root, FastCommand::LeaseCacheSnapshot))
                }
                "show" => {
                    let mut node_id: Option<String> = None;
                    while i < args.len() {
                        let a = &args[i];
                        if a.starts_with('-') || node_id.is_some() {
                            return Err(DispatchOutcome::Fallback);
                        }
                        node_id = Some(a.clone());
                        i += 1;
                    }
                    Ok((root, FastCommand::LeaseShow { node_id }))
                }
                "reap" => {
                    let mut node_id: Option<String> = None;
                    while i < args.len() {
                        let a = &args[i];
                        if a.starts_with('-') || node_id.is_some() {
                            return Err(DispatchOutcome::Fallback);
                        }
                        node_id = Some(a.clone());
                        i += 1;
                    }
                    Ok((root, FastCommand::LeaseReap { node_id }))
                }
                "renew" => {
                    let mut node_id: Option<String> = None;
                    let mut lease_id: Option<String> = None;
                    let mut generation: Option<i64> = None;
                    let mut nonce: Option<String> = None;
                    let mut owner_task: Option<String> = None;
                    let mut ttl_seconds: i64 = 3600;
                    let mut phase: Option<String> = None;
                    while i < args.len() {
                        let a = &args[i];
                        if !a.starts_with('-') {
                            if node_id.is_some() {
                                return Err(DispatchOutcome::Fallback);
                            }
                            node_id = Some(a.clone());
                        } else {
                            let (flag, inline) = split_flag(a);
                            match flag {
                                "--lease-id" => lease_id = Some(next_opt_val(args, &mut i, inline)?),
                                "--generation" => {
                                    let v = next_opt_val(args, &mut i, inline)?;
                                    generation = Some(v.parse::<i64>().map_err(|_| DispatchOutcome::Fallback)?);
                                }
                                "--nonce" => nonce = Some(next_opt_val(args, &mut i, inline)?),
                                "--owner-task" => owner_task = Some(next_opt_val(args, &mut i, inline)?),
                                "--ttl-seconds" => {
                                    let v = next_opt_val(args, &mut i, inline)?;
                                    ttl_seconds = v.parse::<i64>().map_err(|_| DispatchOutcome::Fallback)?;
                                }
                                "--phase" => {
                                    let p = next_opt_val(args, &mut i, inline)?;
                                    if !matches!(p.as_str(), "interruptible" | "non-interruptible") {
                                        return Err(DispatchOutcome::Fallback);
                                    }
                                    phase = Some(p);
                                }
                                _ => return Err(DispatchOutcome::Fallback),
                            }
                        }
                        i += 1;
                    }
                    Ok((
                        root,
                        FastCommand::LeaseRenew {
                            node_id: node_id.ok_or(DispatchOutcome::Fallback)?,
                            lease_id: lease_id.ok_or(DispatchOutcome::Fallback)?,
                            generation: generation.ok_or(DispatchOutcome::Fallback)?,
                            nonce: nonce.ok_or(DispatchOutcome::Fallback)?,
                            owner_task: owner_task.ok_or(DispatchOutcome::Fallback)?,
                            ttl_seconds,
                            phase,
                        },
                    ))
                }
                "release" => {
                    let mut node_id: Option<String> = None;
                    let mut lease_id: Option<String> = None;
                    let mut generation: Option<i64> = None;
                    let mut nonce: Option<String> = None;
                    let mut owner_task: Option<String> = None;
                    while i < args.len() {
                        let a = &args[i];
                        if !a.starts_with('-') {
                            if node_id.is_some() {
                                return Err(DispatchOutcome::Fallback);
                            }
                            node_id = Some(a.clone());
                        } else {
                            let (flag, inline) = split_flag(a);
                            match flag {
                                "--lease-id" => lease_id = Some(next_opt_val(args, &mut i, inline)?),
                                "--generation" => {
                                    let v = next_opt_val(args, &mut i, inline)?;
                                    generation = Some(v.parse::<i64>().map_err(|_| DispatchOutcome::Fallback)?);
                                }
                                "--nonce" => nonce = Some(next_opt_val(args, &mut i, inline)?),
                                "--owner-task" => owner_task = Some(next_opt_val(args, &mut i, inline)?),
                                _ => return Err(DispatchOutcome::Fallback),
                            }
                        }
                        i += 1;
                    }
                    Ok((
                        root,
                        FastCommand::LeaseRelease {
                            node_id: node_id.ok_or(DispatchOutcome::Fallback)?,
                            lease_id: lease_id.ok_or(DispatchOutcome::Fallback)?,
                            generation: generation.ok_or(DispatchOutcome::Fallback)?,
                            nonce: nonce.ok_or(DispatchOutcome::Fallback)?,
                            owner_task: owner_task.ok_or(DispatchOutcome::Fallback)?,
                        },
                    ))
                }
                _ => Err(DispatchOutcome::Fallback),
            }
        }
        "workload" => {
            let sub = args.get(i).map(|s| s.as_str()).ok_or(DispatchOutcome::Fallback)?;
            i += 1;
            match sub {
                "probe" => {
                    let mut endpoints_json: Option<String> = None;
                    let mut timeout_ms: u64 = 1500;
                    while i < args.len() {
                        let (flag, inline) = split_flag(&args[i]);
                        match flag {
                            "--endpoints-json" => endpoints_json = Some(next_opt_val(args, &mut i, inline)?),
                            "--timeout-ms" => {
                                let v = next_opt_val(args, &mut i, inline)?;
                                timeout_ms = v.parse::<u64>().map_err(|_| DispatchOutcome::Fallback)?;
                            }
                            _ => return Err(DispatchOutcome::Fallback),
                        }
                        i += 1;
                    }
                    Ok((
                        root,
                        FastCommand::WorkloadProbe {
                            endpoints_json: endpoints_json.ok_or(DispatchOutcome::Fallback)?,
                            timeout_ms,
                        },
                    ))
                }
                "drain" => {
                    let mut endpoint: Option<String> = None;
                    let mut timeout_ms: u64 = 120_000;
                    let mut undrain = false;
                    while i < args.len() {
                        let (flag, inline) = split_flag(&args[i]);
                        match flag {
                            "--endpoint" => endpoint = Some(next_opt_val(args, &mut i, inline)?),
                            "--timeout-ms" => {
                                let v = next_opt_val(args, &mut i, inline)?;
                                timeout_ms = v.parse::<u64>().map_err(|_| DispatchOutcome::Fallback)?;
                            }
                            "--undrain" => undrain = true,
                            _ => return Err(DispatchOutcome::Fallback),
                        }
                        i += 1;
                    }
                    Ok((
                        root,
                        FastCommand::WorkloadDrain {
                            endpoint: endpoint.ok_or(DispatchOutcome::Fallback)?,
                            timeout_ms,
                            undrain,
                        },
                    ))
                }
                "wol" => {
                    let mut mac: Option<String> = None;
                    let mut broadcast = "255.255.255.255".to_string();
                    let mut port: u16 = 9;
                    while i < args.len() {
                        let (flag, inline) = split_flag(&args[i]);
                        match flag {
                            "--mac" => mac = Some(next_opt_val(args, &mut i, inline)?),
                            "--broadcast" => broadcast = next_opt_val(args, &mut i, inline)?,
                            "--port" => {
                                let v = next_opt_val(args, &mut i, inline)?;
                                port = v.parse::<u16>().map_err(|_| DispatchOutcome::Fallback)?;
                            }
                            _ => return Err(DispatchOutcome::Fallback),
                        }
                        i += 1;
                    }
                    Ok((
                        root,
                        FastCommand::WorkloadWol {
                            mac: mac.ok_or(DispatchOutcome::Fallback)?,
                            broadcast,
                            port,
                        },
                    ))
                }
                _ => Err(DispatchOutcome::Fallback),
            }
        }
        "gpu" | "cap" => Ok((root, FastCommand::Gpu(gpu_arbiter::parse_gpu_or_cap_cli(cmd, args, i)?))),
        "gateway" => {
            let mut listen = "127.0.0.1:18945".to_string();
            let mut max_threads: usize = 64;
            let mut bridge_listen: Option<String> = None;
            while i < args.len() {
                let (flag, inline) = split_flag(&args[i]);
                match flag {
                    "--listen" => listen = next_opt_val(args, &mut i, inline)?,
                    "--gateway-bridge-listen" => {
                        let val = next_opt_val(args, &mut i, inline)?;
                        if !val.trim().is_empty() {
                            bridge_listen = Some(val.trim().to_string());
                        }
                    }
                    "--max-threads" => {
                        let v = next_opt_val(args, &mut i, inline)?;
                        max_threads = v
                            .parse::<usize>()
                            .map_err(|_| DispatchOutcome::FleetErr("invalid --max-threads".to_string()))?;
                    }
                    _ => return Err(DispatchOutcome::FleetErr(format!("unknown gateway option: {flag}"))),
                }
                i += 1;
            }
            Ok((root, FastCommand::Gateway { listen, max_threads, bridge_listen }))
        }
        _ => Err(DispatchOutcome::Fallback),
    }
}

fn locate_python_entry() -> Option<PathBuf> {
    if let Ok(flow_root) = env::var("OPL_FLOW_ROOT") {
        let candidate = PathBuf::from(flow_root).join("scripts/opl_fleet.py");
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    if let Ok(exe) = env::current_exe() {
        if let Ok(canon) = fs::canonicalize(&exe) {
            // <FLOW_ROOT>/native/opl-fleet-core/target/release/opl-fleet-core
            let mut cur = canon.as_path();
            for _ in 0..5 {
                if let Some(p) = cur.parent() {
                    cur = p;
                    let candidate = cur.join("scripts/opl_fleet.py");
                    if candidate.is_file() {
                        return Some(candidate);
                    }
                }
            }
        }
    }
    if let Ok(home) = home_dir() {
        let symlink = home.join(".local/bin/opl-fleet");
        if let Ok(canon) = fs::canonicalize(&symlink) {
            if canon.file_name().and_then(|n| n.to_str()) == Some("opl_fleet.py") && canon.is_file() {
                return Some(canon);
            }
        }
    }
    None
}

fn locate_python3_bin(flow_root: Option<&Path>) -> PathBuf {
    if let Some(root) = flow_root {
        let venv_py = root.join(".venv/bin/python3");
        if venv_py.is_file() {
            return venv_py;
        }
    }
    for cand in ["/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3"] {
        let p = Path::new(cand);
        if p.is_file() && (p.metadata().map(|m| m.mode() & 0o111 != 0).unwrap_or(false)) {
            return p.to_path_buf();
        }
    }
    PathBuf::from("python3")
}

fn exec_fallback_to_python(raw_args: &[String]) -> ! {
    env::set_var("OPL_FLEET_DISABLE_NATIVE", "1");
    if let Some(script) = locate_python_entry() {
        let flow_root = script.parent().and_then(|p| p.parent());
        let py = locate_python3_bin(flow_root);
        if let (Ok(c_py), Ok(c_script)) = (
            CString::new(py.to_string_lossy().as_bytes()),
            CString::new(script.to_string_lossy().as_bytes()),
        ) {
            let mut c_args: Vec<CString> = Vec::with_capacity(raw_args.len() + 2);
            c_args.push(c_py.clone());
            c_args.push(c_script);
            let mut all_valid = true;
            for a in raw_args {
                match CString::new(a.as_bytes()) {
                    Ok(cs) => c_args.push(cs),
                    Err(_) => {
                        all_valid = false;
                        break;
                    }
                }
            }
            if all_valid {
                let mut ptrs: Vec<*const libc::c_char> = c_args.iter().map(|s| s.as_ptr()).collect();
                ptrs.push(std::ptr::null());
                unsafe {
                    libc::execvp(c_py.as_ptr(), ptrs.as_ptr());
                }
            }
        }
    }
    let ts = format_utc_micros(now_utc_micros(), false);
    eprintln!("[{ts}] opl-fleet failed: python fallback entrypoint unavailable");
    process::exit(1);
}

fn run_fast(raw_args: &[String]) -> Result<(i32, Value), DispatchOutcome> {
    if matches!(
        env::var("OPL_FLEET_DISABLE_NATIVE")
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str(),
        "1" | "true" | "yes"
    ) {
        return Err(DispatchOutcome::Fallback);
    }

    let home = home_dir()?;
    let (root_opts, cmd) = parse_fast_cli(raw_args, &home)?;
    match &cmd {
        FastCommand::WorkloadProbe { endpoints_json, timeout_ms } => {
            let val = exec_workload_probe(endpoints_json, *timeout_ms).map_err(DispatchOutcome::FleetErr)?;
            return Ok((0, val));
        }
        FastCommand::WorkloadDrain { endpoint, timeout_ms, undrain } => {
            let val = exec_workload_drain(endpoint, *timeout_ms, *undrain).map_err(DispatchOutcome::FleetErr)?;
            return Ok((0, val));
        }
        FastCommand::WorkloadWol { mac, broadcast, port } => {
            let val = exec_workload_wol(mac, broadcast, *port).map_err(DispatchOutcome::FleetErr)?;
            return Ok((0, val));
        }
        _ => {}
    }
    let writes_state = match &cmd {
        FastCommand::LeaseRenew { .. } | FastCommand::LeaseRelease { .. } | FastCommand::LeaseReap { .. } => true,
        FastCommand::Gateway { .. } => true,
        FastCommand::Gpu(gcmd) => gpu_arbiter::gpu_command_writes_state(gcmd),
        _ => false,
    };
    let has_custom_state_root = root_opts.state_root.is_some();
    let ctx = resolve_runtime_context(&root_opts, writes_state)?;

    match cmd {
        FastCommand::Runs {
            limit,
            node,
            category,
            status,
            since,
        } => {
            let val = exec_runs_query(
                &ctx.state_root,
                limit,
                node.as_deref(),
                category.as_deref(),
                status.as_deref(),
                since.as_deref(),
            )?;
            Ok((0, val))
        }
        FastCommand::LeaseShow { node_id } => {
            let ctrl = check_controller_guard(&ctx)?;
            let val = exec_lease_show(&ctx.state_root, &ctrl, node_id.as_deref())?;
            Ok((0, val))
        }
        FastCommand::LeaseRenew {
            node_id,
            lease_id,
            generation,
            nonce,
            owner_task,
            ttl_seconds,
            phase,
        } => {
            let ctrl = check_controller_guard(&ctx)?;
            let res = exec_lease_renew(
                &ctx.state_root,
                &ctrl,
                &node_id,
                &lease_id,
                generation,
                &nonce,
                &owner_task,
                ttl_seconds,
                phase.as_deref(),
                None,
            )?;
            write_lease_cache_best_effort(&ctx.state_root, &ctrl);
            Ok((0, res))
        }
        FastCommand::LeaseRelease {
            node_id,
            lease_id,
            generation,
            nonce,
            owner_task,
        } => {
            let ctrl = check_controller_guard(&ctx)?;
            let res = exec_lease_release(
                &ctx.state_root,
                &ctrl,
                &node_id,
                &lease_id,
                generation,
                &nonce,
                &owner_task,
                None,
            )?;
            write_lease_cache_best_effort(&ctx.state_root, &ctrl);
            Ok((0, res))
        }
        FastCommand::LeaseCacheSnapshot => {
            let ctrl = check_controller_guard(&ctx)?;
            let snap = exec_lease_show(&ctx.state_root, &ctrl, None)?;
            let cache_path = ctx.state_root.join("controller/lease_snapshot.json");
            write_atomic_json_0600(&cache_path, &snap).map_err(DispatchOutcome::FleetErr)?;
            Ok((0, snap))
        }
        FastCommand::LeaseReap { node_id } => {
            let ctrl = check_controller_guard(&ctx)?;
            let res = exec_lease_reap(&ctx.state_root, &ctrl, node_id.as_deref(), None)?;
            write_lease_cache_best_effort(&ctx.state_root, &ctrl);
            Ok((0, res))
        }
        FastCommand::Gateway { listen, max_threads, bridge_listen } => {
            gateway::run_gateway_server(
                &ctx,
                has_custom_state_root,
                &listen,
                max_threads,
                bridge_listen.as_deref(),
            )?;
            Ok((0, json!({"ok": true})))
        }
        FastCommand::Gpu(gcmd) => {
            let out = gpu_arbiter::exec_gpu_or_cap_command(&ctx, has_custom_state_root, gcmd)?;
            Ok((out.code, out.body))
        }
        FastCommand::WorkloadProbe { .. } | FastCommand::WorkloadDrain { .. } | FastCommand::WorkloadWol { .. } => {
            Err(DispatchOutcome::Fallback)
        }
    }
}

fn main() {
    let raw_args: Vec<String> = env::args().skip(1).collect();
    match run_fast(&raw_args) {
        Ok((exit_code, payload)) => {
            match serde_json::to_string_pretty(&payload) {
                Ok(rendered) => {
                    println!("{rendered}");
                    if exit_code != 0 {
                        process::exit(exit_code);
                    }
                }
                Err(e) => {
                    let ts = format_utc_micros(now_utc_micros(), false);
                    eprintln!("[{ts}] opl-fleet failed: {e}");
                    process::exit(1);
                }
            }
        }
        Err(DispatchOutcome::Fallback) => {
            exec_fallback_to_python(&raw_args);
        }
        Err(DispatchOutcome::FleetErr(msg)) => {
            let ts = format_utc_micros(now_utc_micros(), false);
            eprintln!("[{ts}] opl-fleet failed: {msg}");
            process::exit(1);
        }
    }
}


// ============================================================================
// SSOT Rev 1.3 M-WP3 Native Extensions:
// 1. `<1ms` Atomic Read-Only Lease Snapshot Cache (`lease cache-snapshot`)
// 2. Concurrent Non-Blocking TCP+SO_KEEPALIVE `/healthz` Prober (`workload probe`)
// 3. Graceful Zero-Interruption `POST /drain` & `/undrain` Guard (`workload drain`)
// 4. Queue-Depth Auto-WoL UDP Broadcast Magic Packet (`workload wol`)
// ============================================================================

fn write_atomic_json_0600(target: &Path, val: &Value) -> Result<(), String> {
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir failed: {e}"))?;
    }
    let bytes = serde_json::to_vec_pretty(val).map_err(|e| format!("json serialize failed: {e}"))?;
    let nonce = random_hex_16().unwrap_or_else(|_| format!("{}", process::id()));
    let fname = target.file_name().and_then(|n| n.to_str()).unwrap_or("cache.json");
    let tmp = target.with_file_name(format!(".{fname}.{nonce}.tmp"));
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)
            .map_err(|e| format!("open tmp failed: {e}"))?;
        f.write_all(&bytes).map_err(|e| format!("write tmp failed: {e}"))?;
        f.flush().map_err(|e| format!("flush tmp failed: {e}"))?;
        f.sync_all().map_err(|e| format!("fsync tmp failed: {e}"))?;
    }
    fs::rename(&tmp, target).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("rename tmp failed: {e}")
    })?;
    enforce_mode_0600(target);
    Ok(())
}

fn write_lease_cache_best_effort(state_root: &Path, controller: &str) {
    if let Ok(snap) = exec_lease_show(state_root, controller, None) {
        let cache_path = state_root.join("controller/lease_snapshot.json");
        let _ = write_atomic_json_0600(&cache_path, &snap);
    }
}

fn set_tcp_keepalive(stream: &std::net::TcpStream) {
    use std::os::unix::io::AsRawFd;
    let fd = stream.as_raw_fd();
    let enable: libc::c_int = 1;
    unsafe {
        let _ = libc::setsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_KEEPALIVE,
            &enable as *const _ as *const libc::c_void,
            std::mem::size_of_val(&enable) as libc::socklen_t,
        );
    }
}

fn http_json_call(
    host_port: &str,
    method: &str,
    path: &str,
    timeout_ms: u64,
) -> Result<(u16, Value, u64), String> {
    use std::io::Write;
    use std::net::{TcpStream, ToSocketAddrs};
    use std::time::Instant;

    let t0 = Instant::now();
    let dur = Duration::from_millis(timeout_ms.max(50));
    let mut addrs = host_port
        .to_socket_addrs()
        .map_err(|e| format!("resolve_failed:{e}"))?;
    let addr = addrs.next().ok_or_else(|| "no_socket_addr".to_string())?;
    let mut stream = TcpStream::connect_timeout(&addr, dur)
        .map_err(|e| format!("connect_failed:{e}"))?;
    set_tcp_keepalive(&stream);
    let _ = stream.set_read_timeout(Some(dur));
    let _ = stream.set_write_timeout(Some(dur));

    let req = format!(
        "{method} {path} HTTP/1.0\r\nHost: {host_port}\r\nAccept: application/json\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    );
    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("write_failed:{e}"))?;
    let mut raw = String::new();
    stream
        .read_to_string(&mut raw)
        .map_err(|e| format!("read_failed:{e}"))?;
    let elapsed_ms = t0.elapsed().as_millis() as u64;

    let (head, body) = raw
        .split_once("\r\n\r\n")
        .or_else(|| raw.split_once("\n\n"))
        .ok_or_else(|| "malformed_http_response".to_string())?;
    let status_line = head.lines().next().unwrap_or("");
    let code: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| format!("invalid_http_status:{status_line}"))?;
    let parsed: Value = serde_json::from_str(body.trim()).unwrap_or_else(|_| json!({ "raw": body.trim() }));
    Ok((code, parsed, elapsed_ms))
}

fn exec_workload_probe(endpoints_json: &str, timeout_ms: u64) -> Result<Value, String> {
    let items: Vec<Value> = serde_json::from_str(endpoints_json)
        .map_err(|e| format!("invalid endpoints_json: {e}"))?;
    let mut handles = Vec::with_capacity(items.len());
    for item in items {
        let node_id = item
            .get("node_id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let kind = item
            .get("kind")
            .and_then(|v| v.as_str())
            .unwrap_or("renderd")
            .to_string();
        let endpoint = item
            .get("endpoint")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        handles.push(std::thread::spawn(move || {
            if endpoint.is_empty() {
                return json!({
                    "node_id": node_id,
                    "kind": kind,
                    "endpoint": endpoint,
                    "online": false,
                    "error": "empty_endpoint"
                });
            }
            match http_json_call(&endpoint, "GET", "/healthz", timeout_ms) {
                Ok((code, body, ms)) => json!({
                    "node_id": node_id,
                    "kind": kind,
                    "endpoint": endpoint,
                    "online": code == 200 && body.get("ok").and_then(|v| v.as_bool()).unwrap_or(false),
                    "http_status": code,
                    "latency_ms": ms,
                    "health": body
                }),
                Err(err) => json!({
                    "node_id": node_id,
                    "kind": kind,
                    "endpoint": endpoint,
                    "online": false,
                    "error": err
                }),
            }
        }));
    }
    let mut results = Vec::with_capacity(handles.len());
    for h in handles {
        match h.join() {
            Ok(v) => results.push(v),
            Err(_) => results.push(json!({ "online": false, "error": "probe_thread_panicked" })),
        }
    }
    Ok(json!({
        "schema": "opl_fleet_workload_probe.v1",
        "observed_at": format_utc_micros(now_utc_micros(), true),
        "results": results
    }))
}

fn exec_workload_drain(endpoint: &str, timeout_ms: u64, undrain: bool) -> Result<Value, String> {
    let path = if undrain {
        "/undrain".to_string()
    } else {
        format!("/drain?timeout_ms={timeout_ms}")
    };
    let (code, body, elapsed_ms) = http_json_call(endpoint, "POST", &path, timeout_ms.saturating_add(3000))?;
    Ok(json!({
        "schema": "opl_fleet_workload_drain.v1",
        "endpoint": endpoint,
        "action": if undrain { "undrain" } else { "drain" },
        "http_status": code,
        "ok": code == 200 && body.get("ok").and_then(|v| v.as_bool()).unwrap_or(false),
        "elapsed_ms": elapsed_ms,
        "response": body
    }))
}

fn build_wol_magic_packet(mac_raw: &str) -> Result<[u8; 102], String> {
    let hex_only: String = mac_raw.chars().filter(|c| c.is_ascii_hexdigit()).collect();
    if hex_only.len() != 12 {
        return Err(format!("invalid MAC address: {mac_raw:?}"));
    }
    let mut mac = [0u8; 6];
    for i in 0..6 {
        mac[i] = u8::from_str_radix(&hex_only[i * 2..i * 2 + 2], 16)
            .map_err(|_| format!("invalid MAC byte in {mac_raw:?}"))?;
    }
    let mut pkt = [0xffu8; 102];
    for rep in 0..16 {
        let start = 6 + rep * 6;
        pkt[start..start + 6].copy_from_slice(&mac);
    }
    Ok(pkt)
}

fn exec_workload_wol(mac_raw: &str, broadcast: &str, port: u16) -> Result<Value, String> {
    use std::net::UdpSocket;
    let pkt = build_wol_magic_packet(mac_raw)?;
    let sock = UdpSocket::bind("0.0.0.0:0").map_err(|e| format!("udp_bind_failed:{e}"))?;
    sock.set_broadcast(true)
        .map_err(|e| format!("set_broadcast_failed:{e}"))?;
    let target = format!("{broadcast}:{port}");
    let sent = sock
        .send_to(&pkt, &target)
        .map_err(|e| format!("udp_send_failed:{e}"))?;
    Ok(json!({
        "schema": "opl_fleet_workload_wol.v1",
        "ok": sent == 102,
        "bytes_sent": sent,
        "target": target,
        "sent_at": format_utc_micros(now_utc_micros(), true)
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Barrier};
    use std::thread;

    fn temp_state_dir(tag: &str) -> PathBuf {
        let dir = env::temp_dir().join(format!(
            "opl-fleet-core-test-{tag}-{}-{}",
            process::id(),
            now_utc_micros()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("controller")).unwrap();
        dir
    }

    fn seed_single_lease(state_root: &Path, node_id: &str, lease_id: &str, nonce: &str, phase: &str, expires_at: &str) {
        let rec_obj: Map<String, Value> = serde_json::from_value(json!({
            "acquired_at": "2026-12-20T00:00:00+00:00",
            "admission": {
                "busy": false,
                "checked_at": "2026-12-20T00:00:00+00:00",
                "gpu_api": "any",
                "gpu_model": null,
                "interactive_busy": false,
                "inventory_age_seconds": 0,
                "min_gpu_memory_gb": 0,
                "min_memory_gb": 0,
                "power_ok": true,
                "requirements": [],
                "storage_ok": true,
                "thermal_ok": true,
                "work_volume_ready": true
            },
            "control_commit": "cccccccccccccccccccccccccccccccccccccccc",
            "dispatch_adapter": "lease-only",
            "exclusive_node": true,
            "exclusive_tags": [],
            "expires_at": expires_at,
            "generation": 1,
            "lease_id": lease_id,
            "node_id": node_id,
            "nonce": nonce,
            "owner_run": "run-1",
            "owner_task": "task-1",
            "owner_thread": "thread-1",
            "phase": phase,
            "preemptible": true,
            "priority": 300,
            "role": null,
            "slots": 1,
            "workload_class": "background"
        }))
        .unwrap();

        let mut store = LeaseStoreData {
            schema: LEASE_SCHEMA_V3.to_string(),
            generation: 1,
            records: vec![rec_obj.clone()],
            audit: vec![],
            pending_audit: vec![],
            loaded_from_db: false,
        };
        append_audit(
            &mut store,
            "acquire",
            &rec_obj,
            parse_utc_micros("2026-12-20T00:00:00+00:00").unwrap(),
            "controller-admitted",
        );
        save_lease_store(state_root, &mut store).ok().unwrap();
    }

    #[test]
    fn test_iso_utc_roundtrip_and_offsets() {
        let base = parse_utc_micros("2026-12-20T17:05:10.123456+00:00").unwrap();
        let with_z = parse_utc_micros("2026-12-20T17:05:10.123456Z").unwrap();
        let plus_8 = parse_utc_micros("2026-12-21T01:05:10.123456+08:00").unwrap();
        assert_eq!(base, with_z);
        assert_eq!(base, plus_8);
        assert_eq!(
            format_utc_micros(base, true),
            "2026-12-20T17:05:10.123456+00:00"
        );
        assert!(parse_utc_micros("2026-12-20T17:05:10").is_err());
    }

    #[test]
    fn test_happy_path_show_renew_release_and_nonce_redaction() {
        let root = temp_state_dir("happy");
        let now_us = parse_utc_micros("2026-12-20T00:01:00+00:00").unwrap();
        let lid = "11111111-2222-4333-8444-555555555555";
        let init_nonce = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        seed_single_lease(&root, "fictional-node", lid, init_nonce, "interruptible", "2026-12-20T00:10:00+00:00");

        let shown = exec_lease_show(&root, "ctrl-node", None).ok().unwrap();
        assert!(shown["leases"][0].get("nonce").is_none());

        let renewed = exec_lease_renew(
            &root,
            "ctrl-node",
            "fictional-node",
            lid,
            1,
            init_nonce,
            "task-1",
            600,
            Some("non-interruptible"),
            Some(now_us),
        )
        .ok()
        .unwrap();
        let new_gen = renewed["lease"]["generation"].as_i64().unwrap();
        let new_nonce = renewed["lease"]["nonce"].as_str().unwrap().to_string();
        assert_eq!(new_gen, 2);
        assert_ne!(new_nonce, init_nonce);
        assert_eq!(renewed["lease"]["phase"], "non-interruptible");

        let released = exec_lease_release(
            &root,
            "ctrl-node",
            "fictional-node",
            lid,
            new_gen,
            &new_nonce,
            "task-1",
            Some(now_us + 1_000_000),
        )
        .ok()
        .unwrap();
        assert!(released["released"].get("nonce").is_none());

        let after = exec_lease_show(&root, "ctrl-node", None).ok().unwrap();
        assert_eq!(after["leases"].as_array().unwrap().len(), 0);
        assert_eq!(after["generation"], 3);
        assert_eq!(after["audit"].as_array().unwrap().len(), 3);
        let _ = fs::remove_dir_all(&root);
    }

    // SM-R4(a): Concurrent write contention has exactly one CAS winner.
    #[test]
    fn test_sm_r4a_concurrent_cas_contention_single_winner() {
        let root = Arc::new(temp_state_dir("contention"));
        let now_us = parse_utc_micros("2026-12-20T00:01:00+00:00").unwrap();
        let lid = "22222222-2222-4333-8444-555555555555";
        let nonce = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        seed_single_lease(&root, "fictional-node", lid, nonce, "interruptible", "2026-12-20T00:10:00+00:00");

        let barrier = Arc::new(Barrier::new(4));
        let mut handles = Vec::new();
        for _ in 0..4 {
            let r = Arc::clone(&root);
            let b = Arc::clone(&barrier);
            handles.push(thread::spawn(move || {
                b.wait();
                exec_lease_renew(
                    &r,
                    "ctrl-node",
                    "fictional-node",
                    lid,
                    1,
                    nonce,
                    "task-1",
                    300,
                    None,
                    Some(now_us),
                )
                .is_ok()
            }));
        }
        let wins = handles.into_iter().map(|h| h.join().unwrap()).filter(|&ok| ok).count();
        assert_eq!(wins, 1);

        let store = load_lease_store(&root).ok().unwrap();
        assert_eq!(store.generation, 2);
        assert_eq!(store.records.len(), 1);
        let _ = fs::remove_dir_all(&*root);
    }

    // SM-R4(b): Expired lease rejects renew/release and reap is idempotent.
    #[test]
    fn test_sm_r4b_expired_lease_rejection_and_idempotent_reap() {
        let root = temp_state_dir("expired");
        let lid = "33333333-2222-4333-8444-555555555555";
        let nonce = "cccccccccccccccccccccccccccccccc";
        seed_single_lease(&root, "fictional-node", lid, nonce, "interruptible", "2026-12-20T00:05:00+00:00");

        let after_exp = parse_utc_micros("2026-12-20T00:05:01+00:00").unwrap();
        match exec_lease_renew(&root, "ctrl", "fictional-node", lid, 1, nonce, "task-1", 300, None, Some(after_exp)) {
            Err(DispatchOutcome::FleetErr(m)) => assert!(m.contains("lease expired")),
            _ => panic!("expected lease expired error"),
        }

        let reap1 = exec_lease_reap(&root, "ctrl", None, Some(after_exp)).ok().unwrap();
        assert_eq!(reap1["reaped"].as_array().unwrap().len(), 1);
        assert_eq!(reap1["generation"], 2);

        // Second reap must be idempotent and NOT advance generation.
        let reap2 = exec_lease_reap(&root, "ctrl", None, Some(after_exp + 1_000_000)).ok().unwrap();
        assert_eq!(reap2["reaped"].as_array().unwrap().len(), 0);
        assert_eq!(reap2["generation"], 2);
        let _ = fs::remove_dir_all(&root);
    }

    // SM-R4(c): Non-interruptible phase monotonicity and late post-release events fail closed.
    #[test]
    fn test_sm_r4c_phase_monotonicity_and_post_terminal_rejection() {
        let root = temp_state_dir("monotonic");
        let now_us = parse_utc_micros("2026-12-20T00:01:00+00:00").unwrap();
        let lid = "44444444-2222-4333-8444-555555555555";
        let nonce = "dddddddddddddddddddddddddddddddd";
        seed_single_lease(&root, "fictional-node", lid, nonce, "non-interruptible", "2026-12-20T00:10:00+00:00");

        // Downgrading non-interruptible -> interruptible must fail closed.
        match exec_lease_renew(
            &root,
            "ctrl",
            "fictional-node",
            lid,
            1,
            nonce,
            "task-1",
            300,
            Some("interruptible"),
            Some(now_us),
        ) {
            Err(DispatchOutcome::FleetErr(m)) => assert!(m.contains("phase transition is invalid")),
            _ => panic!("expected phase monotonicity error"),
        }

        // Release succeeds once.
        assert!(exec_lease_release(&root, "ctrl", "fictional-node", lid, 1, nonce, "task-1", Some(now_us)).is_ok());

        // Late out-of-order renew or duplicate release after terminal release leaves empty store intact.
        assert!(exec_lease_renew(&root, "ctrl", "fictional-node", lid, 1, nonce, "task-1", 300, None, Some(now_us)).is_err());
        assert!(exec_lease_release(&root, "ctrl", "fictional-node", lid, 1, nonce, "task-1", Some(now_us)).is_err());

        let store = load_lease_store(&root).ok().unwrap();
        assert!(store.records.is_empty());
        assert_eq!(store.generation, 2);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_wol_magic_packet_and_lease_cache_snapshot_and_probe() {
        let pkt = build_wol_magic_packet("AA:BB:CC:DD:EE:FF").unwrap();
        assert_eq!(&pkt[0..6], &[0xff; 6]);
        assert_eq!(&pkt[6..12], &[0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff]);
        assert_eq!(&pkt[96..102], &[0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff]);
        assert!(build_wol_magic_packet("invalid").is_err());

        let root = temp_state_dir("cache_snap");
        let lid = "55555555-2222-4333-8444-555555555555";
        seed_single_lease(&root, "fictional-node", lid, "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", "interruptible", "2099-12-20T00:10:00+00:00");
        write_lease_cache_best_effort(&root, "ctrl-node");
        let cache_file = root.join("controller/lease_snapshot.json");
        assert!(cache_file.is_file());
        let cached_val: Value = serde_json::from_str(&fs::read_to_string(&cache_file).unwrap()).unwrap();
        assert_eq!(cached_val["leases"].as_array().unwrap().len(), 1);
        assert!(cached_val["leases"][0].get("nonce").is_none());

        // Test concurrent HTTP /healthz prober + /drain against ephemeral loopback listener
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = thread::spawn(move || {
            for _ in 0..2 {
                if let Ok((mut s, _)) = listener.accept() {
                    let mut buf = [0u8; 512];
                    let _ = s.read(&mut buf);
                    let resp = "HTTP/1.0 200 OK\r\nContent-Type: application/json\r\n\r\n{\"ok\":true,\"busyJobs\":0,\"drained\":true}";
                    let _ = std::io::Write::write_all(&mut s, resp.as_bytes());
                }
            }
        });
        let ep_json = serde_json::to_string(&json!([{"node_id": "mock-1", "kind": "renderd", "endpoint": addr.to_string()}])).unwrap();
        let probe_res = exec_workload_probe(&ep_json, 1000).unwrap();
        assert_eq!(probe_res["results"][0]["online"], json!(true));
        let drain_res = exec_workload_drain(&addr.to_string(), 1000, false).unwrap();
        assert_eq!(drain_res["ok"], json!(true));
        let _ = srv.join();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_incremental_lease_audit_cap_200_and_dead_owner_pid_reap() {
        let root = temp_state_dir("p5_inc_audit_pid");
        let now_us = parse_utc_micros("2026-12-30T00:01:00+00:00").unwrap();
        let lid = "66666666-2222-4333-8444-555555555555";
        seed_single_lease(&root, "fictional-node", lid, "ffffffffffffffffffffffffffffffff", "interruptible", "2026-12-30T00:30:00+00:00");

        let mut st = load_lease_store(&root).ok().unwrap();
        let sample_rec = st.records[0].clone();
        for idx in 0..245 {
            append_audit(&mut st, "renew", &sample_rec, now_us + idx * 1000, &format!("inc-{idx}"));
            if idx % 50 == 49 {
                save_lease_store(&root, &mut st).ok().unwrap();
            }
        }
        save_lease_store(&root, &mut st).ok().unwrap();
        let reloaded = load_lease_store(&root).ok().unwrap();
        assert_eq!(reloaded.audit.len(), 200);
        assert_eq!(reloaded.audit.last().unwrap()["reason"], json!("inc-244"));
        assert_eq!(reloaded.audit.first().unwrap()["reason"], json!("inc-45"));

        let mut child = std::process::Command::new("true").spawn().unwrap();
        let dead_pid = child.id() as i64;
        let _ = child.wait();
        assert!(is_local_pid_dead(dead_pid));
        assert!(!is_local_pid_dead(std::process::id() as i64));
        assert!(!is_local_pid_dead(1));
        assert!(!is_local_pid_dead(0));

        let mut st2 = load_lease_store(&root).ok().unwrap();
        st2.records[0].insert("owner_pid".to_string(), json!(dead_pid));
        st2.records[0].insert("owner_host".to_string(), json!("remote-peer-host"));
        save_lease_store(&root, &mut st2).ok().unwrap();
        let no_reap = exec_lease_reap(&root, "ctrl-local", None, Some(now_us)).ok().unwrap();
        assert_eq!(no_reap["reaped"].as_array().unwrap().len(), 0);

        let mut st3 = load_lease_store(&root).ok().unwrap();
        st3.records[0].insert("owner_pid".to_string(), json!(std::process::id() as i64));
        st3.records[0].insert("owner_host".to_string(), json!("ctrl-local"));
        save_lease_store(&root, &mut st3).ok().unwrap();
        let alive_reap = exec_lease_reap(&root, "ctrl-local", None, Some(now_us)).ok().unwrap();
        assert_eq!(alive_reap["reaped"].as_array().unwrap().len(), 0);

        let mut st4 = load_lease_store(&root).ok().unwrap();
        let gen_before = st4.generation;
        st4.records[0].insert("owner_pid".to_string(), json!(dead_pid));
        st4.records[0].insert("owner_host".to_string(), json!("ctrl-local"));
        save_lease_store(&root, &mut st4).ok().unwrap();
        let dead_reap = exec_lease_reap(&root, "ctrl-local", None, Some(now_us)).ok().unwrap();
        assert_eq!(dead_reap["reaped"].as_array().unwrap().len(), 1);
        assert_eq!(dead_reap["generation"], json!(gen_before + 1));
        let post = load_lease_store(&root).ok().unwrap();
        assert!(post.records.is_empty());
        assert_eq!(post.audit.last().unwrap()["reason"], json!("owner-pid-dead"));
        let _ = fs::remove_dir_all(&root);
    }
}
