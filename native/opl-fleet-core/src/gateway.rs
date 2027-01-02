//! Zero-dependency L2 Inference & Media Gateway (`opl-fleet-core gateway :18945`).
//!
//! Sits strictly on loopback (`127.0.0.1:18945`) between stateless L3 clients and the L1/L2
//! `gpu_arbiter` scheduler. Uses only Rust stdlib + `libc` + `serde_json` (no tokio/hyper/reqwest).
//!
//! Endpoints (v3.1):
//! - `GET  /healthz`
//! - `GET  /v1/status`
//! - `POST /v1/route`
//! - `POST /v1/batch/route`
//! - `POST /v1/tokens/{issue,revoke}` (direct loopback admin only)
//! - `POST /v1/leases/{acquire,heartbeat,release}`
//! - `ANY  /v1/cap/{capability}` & `ANY /v1/cap/{capability}/{*upstream_path}`
//! - `POST /v1/chat/completions` (alias: `POST /chat/completions`)
//! - `POST /v1/tts/synthesize-shard[?...]` (alias: `POST /synthesize-shard[?...]`)

use crate::cap_tokens;
use crate::gpu_arbiter::{self, GatewayState};
use crate::{DispatchOutcome, RuntimeContext};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::env;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

pub const GATEWAY_VERSION: &str = "3.1.0";
const DEFAULT_LISTEN: &str = "127.0.0.1:18945";
const DEFAULT_MAX_THREADS: usize = 64;
const MAX_BATCH_ROUTE_REQUESTS: usize = 64;
const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_REQ_BODY_BYTES: usize = 128 * 1024 * 1024;
const UPSTREAM_CONNECT_TIMEOUT_MS: u64 = 2_000;
const DEFAULT_STREAM_IO_TIMEOUT_MS: u64 = 600_000;

fn stream_io_timeout_ms() -> u64 {
    env::var("OPL_GATEWAY_STREAM_IO_TIMEOUT_MS")
        .ok()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .map(|v| v.max(1_000))
        .unwrap_or(DEFAULT_STREAM_IO_TIMEOUT_MS)
}

fn heartbeat_interval_duration(ttl_seconds: i64) -> Duration {
    if let Ok(raw) = env::var("OPL_GATEWAY_HEARTBEAT_SEC") {
        if let Ok(secs) = raw.trim().parse::<f64>() {
            if secs.is_finite() && secs >= 0.05 {
                return Duration::from_secs_f64(secs.clamp(0.05, 120.0));
            }
        }
    }
    let default_secs = (ttl_seconds / 3).clamp(10, 90) as u64;
    Duration::from_secs(default_secs)
}

#[derive(Clone, Debug)]
struct ActiveLeaseCreds {
    node_id: String,
    lease_id: String,
    generation: i64,
    nonce: String,
    owner_task: String,
}

struct GatewayHeartbeatGuard {
    gw: Arc<GatewayState>,
    creds: Arc<Mutex<Option<ActiveLeaseCreds>>>,
    stop_pair: Arc<(Mutex<bool>, Condvar)>,
    thread: Option<thread::JoinHandle<()>>,
}

impl GatewayHeartbeatGuard {
    fn from_acquire_body(
        gw: Arc<GatewayState>,
        body: &Value,
        ttl_seconds: i64,
    ) -> Option<Self> {
        let lease = body.get("lease")?.as_object()?;
        let node_id = body
            .get("node_id")
            .or_else(|| lease.get("node_id"))
            .and_then(|v| v.as_str())?
            .to_string();
        let lease_id = lease.get("lease_id").and_then(|v| v.as_str())?.to_string();
        let generation = lease.get("generation").and_then(|v| v.as_i64())?;
        let nonce = lease.get("nonce").and_then(|v| v.as_str())?.to_string();
        let owner_task = lease.get("owner_task").and_then(|v| v.as_str())?.to_string();

        let creds = Arc::new(Mutex::new(Some(ActiveLeaseCreds {
            node_id,
            lease_id,
            generation,
            nonce,
            owner_task,
        })));
        let stop_pair = Arc::new((Mutex::new(false), Condvar::new()));
        let interval = heartbeat_interval_duration(ttl_seconds);

        let gw_c = Arc::clone(&gw);
        let creds_c = Arc::clone(&creds);
        let stop_c = Arc::clone(&stop_pair);

        let handle = thread::Builder::new()
            .name("opl-gw-heartbeat".to_string())
            .spawn(move || loop {
                let (lock, cv) = &*stop_c;
                let guard = match lock.lock() {
                    Ok(g) => g,
                    Err(_) => return,
                };
                if *guard {
                    return;
                }
                let (guard, _) = match cv.wait_timeout_while(guard, interval, |s| !*s) {
                    Ok(res) => res,
                    Err(_) => return,
                };
                if *guard {
                    return;
                }
                drop(guard);

                let snap = match creds_c.lock() {
                    Ok(g) => g.clone(),
                    Err(_) => return,
                };
                let Some(cur) = snap else {
                    return;
                };
                match gpu_arbiter::renew_for_gateway_creds(
                    &gw_c,
                    &cur.node_id,
                    &cur.lease_id,
                    cur.generation,
                    &cur.nonce,
                    &cur.owner_task,
                    ttl_seconds,
                ) {
                    Ok((new_gen, new_nonce)) => {
                        if let Ok(mut g) = creds_c.lock() {
                            if let Some(ref mut c) = *g {
                                c.generation = new_gen;
                                c.nonce = new_nonce;
                            }
                        }
                    }
                    Err(_) => return,
                }
            })
            .ok();

        Some(Self {
            gw,
            creds,
            stop_pair,
            thread: handle,
        })
    }

    fn lease_id(&self) -> Option<String> {
        self.creds
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|c| c.lease_id.clone()))
    }
}

impl Drop for GatewayHeartbeatGuard {
    fn drop(&mut self) {
        let (lock, cv) = &*self.stop_pair;
        if let Ok(mut stopped) = lock.lock() {
            *stopped = true;
            cv.notify_all();
        }
        if let Some(h) = self.thread.take() {
            let _ = h.join();
        }
        let creds_opt = self.creds.lock().ok().and_then(|mut g| g.take());
        if let Some(cur) = creds_opt {
            let _ = gpu_arbiter::release_for_gateway_creds(
                &self.gw,
                &cur.node_id,
                &cur.lease_id,
                cur.generation,
                &cur.nonce,
                &cur.owner_task,
                false,
            );
        }
    }
}

struct ThreadPoolPermit {
    state: Arc<(Mutex<usize>, Condvar)>,
}

impl Drop for ThreadPoolPermit {
    fn drop(&mut self) {
        let (lock, cvar) = &*self.state;
        if let Ok(mut cnt) = lock.lock() {
            *cnt = cnt.saturating_sub(1);
            cvar.notify_one();
        }
    }
}

const MAX_KEEPALIVE_REQUESTS: usize = 128;
const KEEPALIVE_IDLE_TIMEOUT: Duration = Duration::from_secs(10);

struct HttpRequest {
    method: String,
    target: String,
    path: String,
    query: String,
    version: String,
    headers: HashMap<String, String>,
    raw_headers: Vec<(String, String)>,
    body: Vec<u8>,
}

fn should_keep_alive(req: &HttpRequest) -> bool {
    let conn = req
        .headers
        .get("connection")
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if conn.contains("close") {
        return false;
    }
    if req.version == "HTTP/1.0" {
        return conn.contains("keep-alive");
    }
    true
}

fn read_chunked_body<R: BufRead>(reader: &mut R, limit: usize) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    loop {
        let mut line = String::new();
        let n = reader
            .read_line(&mut line)
            .map_err(|e| format!("chunk_size_read_failed:{e}"))?;
        if n == 0 {
            return Err("truncated_chunked_body".to_string());
        }
        let size_hex = line.trim().split(';').next().unwrap_or("").trim();
        let sz = usize::from_str_radix(size_hex, 16)
            .map_err(|_| format!("invalid_chunk_size:{size_hex}"))?;
        if sz == 0 {
            loop {
                let mut tr = String::new();
                if reader.read_line(&mut tr).unwrap_or(0) == 0 || tr.trim().is_empty() {
                    break;
                }
            }
            break;
        }
        if sz > limit.saturating_sub(out.len()) {
            return Err("body_too_large".to_string());
        }
        let mut buf = vec![0u8; sz];
        reader
            .read_exact(&mut buf)
            .map_err(|e| format!("chunk_data_read_failed:{e}"))?;
        out.extend_from_slice(&buf);
        let mut crlf = String::new();
        let _ = reader.read_line(&mut crlf);
    }
    Ok(out)
}

fn read_http_request_from_reader(
    reader: &mut BufReader<TcpStream>,
    stream: &mut TcpStream,
) -> Result<HttpRequest, String> {
    let mut req_line = String::new();
    let n = match reader.read_line(&mut req_line) {
        Ok(n) => n,
        Err(e)
            if matches!(
                e.kind(),
                std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
            ) =>
        {
            return Err("empty_connection".to_string());
        }
        Err(e) => return Err(format!("req_line_read_failed:{e}")),
    };
    if n == 0 {
        return Err("empty_connection".to_string());
    }
    let parts: Vec<&str> = req_line.trim().split_whitespace().collect();
    if parts.len() < 2 {
        return Err("invalid_request_line".to_string());
    }
    let method = parts[0].to_ascii_uppercase();
    let target = parts[1].to_string();
    let version = parts
        .get(2)
        .map(|s| s.to_ascii_uppercase())
        .unwrap_or_else(|| "HTTP/1.1".to_string());
    let (path, query) = match target.split_once('?') {
        Some((p, q)) => (p.to_string(), q.to_string()),
        None => (target.clone(), String::new()),
    };

    let mut headers = HashMap::new();
    let mut raw_headers = Vec::new();
    let mut header_bytes = req_line.len();
    loop {
        let mut line = String::new();
        let hn = reader
            .read_line(&mut line)
            .map_err(|e| format!("header_read_failed:{e}"))?;
        if hn == 0 {
            break;
        }
        header_bytes += hn;
        if header_bytes > MAX_HEADER_BYTES {
            return Err("headers_too_large".to_string());
        }
        let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            let key_clean = k.trim().to_string();
            let val_clean = v.trim().to_string();
            headers.insert(key_clean.to_ascii_lowercase(), val_clean.clone());
            raw_headers.push((key_clean, val_clean));
        }
    }

    if headers
        .get("expect")
        .map(|v| v.to_ascii_lowercase().contains("100-continue"))
        .unwrap_or(false)
    {
        let _ = stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n");
        let _ = stream.flush();
    }

    let is_chunked = headers
        .get("transfer-encoding")
        .map(|v| v.to_ascii_lowercase().contains("chunked"))
        .unwrap_or(false);
    let body = if is_chunked {
        read_chunked_body(reader, MAX_REQ_BODY_BYTES)?
    } else if let Some(cl_raw) = headers.get("content-length") {
        let cl = cl_raw
            .parse::<usize>()
            .map_err(|_| "invalid_content_length".to_string())?;
        if cl > MAX_REQ_BODY_BYTES {
            return Err("body_too_large".to_string());
        }
        let mut buf = vec![0u8; cl];
        if cl > 0 {
            reader
                .read_exact(&mut buf)
                .map_err(|e| format!("body_read_failed:{e}"))?;
        }
        buf
    } else {
        Vec::new()
    };

    Ok(HttpRequest {
        method,
        target,
        path,
        query,
        version,
        headers,
        raw_headers,
        body,
    })
}

#[cfg(test)]
fn read_http_request(stream: &mut TcpStream) -> Result<HttpRequest, String> {
    let mut reader = BufReader::new(stream.try_clone().map_err(|e| format!("clone_failed:{e}"))?);
    read_http_request_from_reader(&mut reader, stream)
}

fn reason_phrase(status: u16) -> &'static str {
    match status {
        200 => "OK",
        201 => "Created",
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        409 => "Conflict",
        429 => "Too Many Requests",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        _ => "OK",
    }
}

fn write_http_response_conn(
    stream: &mut TcpStream,
    status: u16,
    content_type: &str,
    extra_headers: &[(&str, &str)],
    body: &[u8],
    keep_alive: bool,
) {
    let conn_hdr = if keep_alive { "keep-alive" } else { "close" };
    let mut head = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: {}\r\n",
        status,
        reason_phrase(status),
        content_type,
        body.len(),
        conn_hdr,
    );
    for (k, v) in extra_headers {
        let clean_v = v.replace(&['\r', '\n'][..], " ");
        head.push_str(&format!("{k}: {clean_v}\r\n"));
    }
    head.push_str("\r\n");
    let _ = stream.write_all(head.as_bytes());
    if !body.is_empty() {
        let _ = stream.write_all(body);
    }
    let _ = stream.flush();
}

fn write_json_response_conn(stream: &mut TcpStream, status: u16, payload: &Value, keep_alive: bool) {
    let raw = serde_json::to_vec(payload).unwrap_or_else(|_| b"{}".to_vec());
    write_http_response_conn(stream, status, "application/json", &[], &raw, keep_alive);
}

fn write_json_response(stream: &mut TcpStream, status: u16, payload: &Value) {
    write_json_response_conn(stream, status, payload, false);
}

fn parse_bool_header(headers: &HashMap<String, String>, name: &str, default_val: bool) -> bool {
    headers
        .get(name)
        .map(|s| matches!(s.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on"))
        .unwrap_or(default_val)
}

fn infer_tts_routing_intent(
    headers: &HashMap<String, String>,
    body: &[u8],
) -> (String, Option<String>, String, Option<String>, i64, bool, u64) {
    let body_json: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
    let hdr_be = headers
        .get("x-opl-backend")
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let body_be = body_json
        .get("backend")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let lang = body_json
        .get("language")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_else(|| "zh".to_string());

    let hdr_cap = headers
        .get("x-opl-capability")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let inferred_from_lang = || -> (&'static str, &'static str) {
        if lang == "yue" || lang.starts_with("yue-") || lang.contains("cantonese") {
            ("tts.yue", "voxcpm_2")
        } else if lang == "en" || lang.starts_with("en-") {
            ("tts.en", "breeze_tts_2")
        } else if lang == "zh" || lang.starts_with("zh-") || lang == "cmn" || lang.is_empty() {
            ("tts.zh", "breeze_tts_2")
        } else {
            ("tts.polyglot", "polyglot_seedvc")
        }
    };
    let (def_cap, def_be) = inferred_from_lang();
    let backend = hdr_be
        .or(body_be)
        .map(|b| {
            if b == "voxcpm2" {
                "voxcpm_2".to_string()
            } else {
                b
            }
        })
        .or_else(|| Some(def_be.to_string()));

    let capability = hdr_cap.unwrap_or_else(|| match backend.as_deref() {
        Some("voxcpm_2") => "tts.yue".to_string(),
        Some("polyglot_seedvc") => "tts.polyglot".to_string(),
        Some("breeze_tts_2") if lang == "en" || lang.starts_with("en-") => "tts.en".to_string(),
        Some("breeze_tts_2") => "tts.zh".to_string(),
        _ => def_cap.to_string(),
    });

    let track = headers
        .get("x-opl-track")
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| s == "realtime" || s == "batch")
        .unwrap_or_else(|| "batch".to_string());
    let priority = headers
        .get("x-opl-priority")
        .and_then(|s| s.trim().parse::<i64>().ok())
        .unwrap_or(if track == "realtime" { 850 } else { 400 });
    let cohort = headers
        .get("x-opl-cohort")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let allow_mps_fallback = parse_bool_header(headers, "x-opl-allow-mps-fallback", false);
    let wait_sec = headers
        .get("x-opl-wait-timeout")
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(45)
        .clamp(1, 180);

    (
        capability,
        backend,
        track,
        cohort,
        priority,
        allow_mps_fallback,
        wait_sec,
    )
}

fn is_hop_by_hop_header(low_name: &str) -> bool {
    matches!(
        low_name,
        "connection"
            | "keep-alive"
            | "proxy-connection"
            | "transfer-encoding"
            | "te"
            | "trailer"
            | "upgrade"
    )
}

fn extract_caller_bearer(headers: &HashMap<String, String>) -> Option<String> {
    headers
        .get("authorization")
        .filter(|raw| !cap_tokens::is_cap_token_auth_header(raw))
        .and_then(|s| s.strip_prefix("Bearer ").or_else(|| s.strip_prefix("bearer ")))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && !s.contains('\r') && !s.contains('\n'))
}

#[allow(clippy::too_many_arguments)]
fn proxy_streaming_request(
    down_stream: &mut TcpStream,
    endpoint_base: &str,
    method: &str,
    upstream_path_and_query: &str,
    raw_headers: &[(String, String)],
    req_body: &[u8],
    bearer_token: Option<&str>,
    strip_caller_auth: bool,
    routed_node_label: &str,
    capability: &str,
    lease_id_opt: Option<&str>,
) -> Result<(), String> {
    let io_ms = stream_io_timeout_ms();
    let io_dur = Duration::from_millis(io_ms);
    let _ = down_stream.set_write_timeout(Some(io_dur));

    let (host, port, base_path) =
        gpu_arbiter::parse_url_host_port_path_pub(endpoint_base, "127.0.0.1", 80);
    let host_port = format!("{host}:{port}");
    let addr = host_port
        .to_socket_addrs()
        .map_err(|e| format!("upstream_resolve_failed:{e}"))?
        .next()
        .ok_or_else(|| "upstream_no_addr".to_string())?;
    let mut up_stream = gpu_arbiter::connect_tcp_with_timeout_pub(&addr, UPSTREAM_CONNECT_TIMEOUT_MS)?;
    crate::set_tcp_keepalive(&up_stream);
    let _ = up_stream.set_read_timeout(Some(io_dur));
    let _ = up_stream.set_write_timeout(Some(io_dur));

    let base_trimmed = base_path.trim_end_matches('/');
    let full_path = if base_trimmed.is_empty() || base_trimmed == "/" {
        upstream_path_and_query.to_string()
    } else if upstream_path_and_query.starts_with('/') {
        format!("{base_trimmed}{upstream_path_and_query}")
    } else {
        format!("{base_trimmed}/{upstream_path_and_query}")
    };

    let mut req_head = format!("{method} {full_path} HTTP/1.1\r\nHost: {host_port}\r\n");
    let mut has_auth = false;
    for (k, v) in raw_headers {
        let low = k.to_ascii_lowercase();
        if is_hop_by_hop_header(&low)
            || low == "host"
            || low == "content-length"
            || low == "expect"
            || low == "x-opl-cap-token"
        {
            continue;
        }
        let clean_v = v.replace(&['\r', '\n'][..], " ");
        if low == "authorization" {
            if strip_caller_auth || cap_tokens::is_cap_token_auth_header(&clean_v) {
                continue;
            }
            has_auth = true;
        }
        req_head.push_str(&format!("{k}: {clean_v}\r\n"));
    }
    if !has_auth {
        if let Some(tok) = bearer_token {
            if !tok.is_empty() && !tok.contains('\r') && !tok.contains('\n') {
                req_head.push_str(&format!("Authorization: Bearer {tok}\r\n"));
            }
        }
    }
    if !req_body.is_empty() || matches!(method, "POST" | "PUT" | "PATCH") {
        req_head.push_str(&format!("Content-Length: {}\r\n", req_body.len()));
    }
    req_head.push_str("Connection: close\r\n\r\n");

    up_stream
        .write_all(req_head.as_bytes())
        .map_err(|e| format!("upstream_write_head_failed:{e}"))?;
    if !req_body.is_empty() {
        up_stream
            .write_all(req_body)
            .map_err(|e| format!("upstream_write_body_failed:{e}"))?;
    }
    up_stream
        .flush()
        .map_err(|e| format!("upstream_flush_failed:{e}"))?;

    let mut up_reader = BufReader::new(up_stream);
    let mut status_line = String::new();
    let sn = up_reader
        .read_line(&mut status_line)
        .map_err(|e| format!("upstream_read_status_failed:{e}"))?;
    if sn == 0 {
        return Err("upstream_empty_response".to_string());
    }
    let mut status_parts = status_line.trim_end_matches(&['\r', '\n'][..]).splitn(3, ' ');
    let _proto = status_parts.next().unwrap_or("HTTP/1.1");
    let status_code: u16 = status_parts
        .next()
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| format!("upstream_invalid_status:{status_line}"))?;
    let reason = status_parts
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| reason_phrase(status_code));

    let mut up_headers: Vec<(String, String)> = Vec::new();
    let mut is_chunked = false;
    let mut content_length: Option<u64> = None;
    loop {
        let mut line = String::new();
        let hn = up_reader
            .read_line(&mut line)
            .map_err(|e| format!("upstream_read_header_failed:{e}"))?;
        if hn == 0 {
            break;
        }
        let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            let ks = k.trim().to_string();
            let vs = v.trim().to_string();
            let kl = ks.to_ascii_lowercase();
            if kl == "transfer-encoding" && vs.to_ascii_lowercase().contains("chunked") {
                is_chunked = true;
            } else if kl == "content-length" {
                if let Ok(cl) = vs.parse::<u64>() {
                    content_length = Some(cl);
                }
            }
            up_headers.push((ks, vs));
        }
    }

    let mut down_head = format!("HTTP/1.1 {status_code} {reason}\r\n");
    for (k, v) in &up_headers {
        let kl = k.to_ascii_lowercase();
        if is_hop_by_hop_header(&kl) {
            continue;
        }
        // Strip conflicting Content-Length whenever Transfer-Encoding: chunked is active
        if is_chunked && kl == "content-length" {
            continue;
        }
        if matches!(
            kl.as_str(),
            "x-opl-routed-node" | "x-opl-capability" | "x-opl-lease-id" | "x-opl-cap-token"
        ) {
            continue;
        }
        let clean_v = v.replace(&['\r', '\n'][..], " ");
        down_head.push_str(&format!("{k}: {clean_v}\r\n"));
    }
    if is_chunked {
        down_head.push_str("Transfer-Encoding: chunked\r\n");
    }
    down_head.push_str("Connection: close\r\n");
    down_head.push_str(&format!(
        "X-Opl-Routed-Node: {}\r\n",
        routed_node_label.replace(&['\r', '\n'][..], " ")
    ));
    down_head.push_str(&format!(
        "X-Opl-Capability: {}\r\n",
        capability.replace(&['\r', '\n'][..], " ")
    ));
    if let Some(lid) = lease_id_opt {
        down_head.push_str(&format!(
            "X-Opl-Lease-Id: {}\r\n",
            lid.replace(&['\r', '\n'][..], " ")
        ));
    }
    down_head.push_str("\r\n");

    if down_stream.write_all(down_head.as_bytes()).is_err() || down_stream.flush().is_err() {
        return Ok(());
    }

    if method == "HEAD" || status_code == 204 || status_code == 304 {
        return Ok(());
    }

    // Zero-buffer 8 KiB stack-buffered streaming copy + immediate flush
    let mut buf = [0u8; 8192];
    if is_chunked {
        loop {
            let mut sz_line = String::new();
            let n = match up_reader.read_line(&mut sz_line) {
                Ok(n) => n,
                Err(_) => {
                    let _ = down_stream.shutdown(Shutdown::Both);
                    return Ok(());
                }
            };
            if n == 0 {
                // Upstream closed before `0\r\n\r\n` terminator: DO NOT fake terminator!
                let _ = down_stream.shutdown(Shutdown::Both);
                return Ok(());
            }
            let size_hex = sz_line.trim().split(';').next().unwrap_or("").trim();
            let Ok(chunk_sz) = usize::from_str_radix(size_hex, 16) else {
                let _ = down_stream.shutdown(Shutdown::Both);
                return Ok(());
            };
            if chunk_sz == 0 {
                // Verify trailer terminator line from upstream before writing `0\r\n\r\n`
                let mut trailer_ok = false;
                let mut trailers = String::new();
                loop {
                    let mut tr = String::new();
                    match up_reader.read_line(&mut tr) {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {
                            if tr.trim().is_empty() {
                                trailer_ok = true;
                                break;
                            }
                            trailers.push_str(&tr);
                        }
                    }
                }
                if trailer_ok {
                    let end_frame = format!("0\r\n{trailers}\r\n");
                    let _ = down_stream.write_all(end_frame.as_bytes());
                    let _ = down_stream.flush();
                } else {
                    let _ = down_stream.shutdown(Shutdown::Both);
                }
                return Ok(());
            }

            let hdr = format!("{chunk_sz:x}\r\n");
            if down_stream.write_all(hdr.as_bytes()).is_err() {
                return Ok(());
            }
            let mut rem = chunk_sz;
            while rem > 0 {
                let to_read = rem.min(buf.len());
                let rn = match up_reader.read(&mut buf[..to_read]) {
                    Ok(rn) => rn,
                    Err(_) => {
                        let _ = down_stream.shutdown(Shutdown::Both);
                        return Ok(());
                    }
                };
                if rn == 0 {
                    // Upstream truncated mid-chunk: close downstream without `0\r\n\r\n`
                    let _ = down_stream.shutdown(Shutdown::Both);
                    return Ok(());
                }
                if down_stream.write_all(&buf[..rn]).is_err() || down_stream.flush().is_err() {
                    return Ok(());
                }
                rem -= rn;
            }
            let mut crlf_line = String::new();
            match up_reader.read_line(&mut crlf_line) {
                Ok(0) | Err(_) => {
                    let _ = down_stream.shutdown(Shutdown::Both);
                    return Ok(());
                }
                Ok(_) => {
                    if down_stream.write_all(b"\r\n").is_err() || down_stream.flush().is_err() {
                        return Ok(());
                    }
                }
            }
        }
    } else if let Some(mut rem) = content_length {
        while rem > 0 {
            let to_read = (rem as usize).min(buf.len());
            let rn = match up_reader.read(&mut buf[..to_read]) {
                Ok(rn) => rn,
                Err(_) => break,
            };
            if rn == 0 {
                break;
            }
            if down_stream.write_all(&buf[..rn]).is_err() || down_stream.flush().is_err() {
                return Ok(());
            }
            rem -= rn as u64;
        }
    } else {
        loop {
            let rn = match up_reader.read(&mut buf) {
                Ok(rn) => rn,
                Err(_) => break,
            };
            if rn == 0 {
                break;
            }
            if down_stream.write_all(&buf[..rn]).is_err() || down_stream.flush().is_err() {
                return Ok(());
            }
        }
    }

    Ok(())
}

fn authorize_proxy_request(
    stream: &mut TcpStream,
    gw: &GatewayState,
    req: &HttpRequest,
    capability: &str,
    is_bridge_listener: bool,
) -> Result<Option<String>, ()> {
    let tok_opt = match cap_tokens::extract_cap_token(&req.headers) {
        Ok(v) => v,
        Err((st, body)) => {
            write_json_response(stream, st, &body);
            return Err(());
        }
    };
    let Some(token) = tok_opt else {
        if is_bridge_listener {
            write_json_response(
                stream,
                401,
                &json!({
                    "ok": false,
                    "error_code": "cap_token_required",
                    "message": "scoped capability token required on bridge listener",
                }),
            );
            return Err(());
        }
        return Ok(None);
    };
    match gw.cap_tokens.verify_and_consume(&token, capability) {
        Ok(token_id) => Ok(Some(token_id)),
        Err(err) => {
            let (st, body) = cap_tokens::map_check_error(err);
            write_json_response(stream, st, &body);
            Err(())
        }
    }
}

fn handle_batch_route(stream: &mut TcpStream, gw: &GatewayState, req: &HttpRequest, keep_alive: bool) {
    let body_json: Value = match serde_json::from_slice(&req.body) {
        Ok(v) => v,
        Err(e) => {
            write_json_response_conn(
                stream,
                400,
                &json!({"ok": false, "error_code": "invalid_json", "message": format!("invalid_json:{e}")}),
                keep_alive,
            );
            return;
        }
    };
    let Some(items) = body_json.get("requests").and_then(|v| v.as_array()) else {
        write_json_response_conn(
            stream,
            400,
            &json!({"ok": false, "error_code": "empty_batch_requests", "message": "requests must be a non-empty array"}),
            keep_alive,
        );
        return;
    };
    if items.is_empty() {
        write_json_response_conn(
            stream,
            400,
            &json!({"ok": false, "error_code": "empty_batch_requests", "message": "requests must contain 1..=64 items"}),
            keep_alive,
        );
        return;
    }
    if items.len() > MAX_BATCH_ROUTE_REQUESTS {
        write_json_response_conn(
            stream,
            400,
            &json!({
                "ok": false,
                "error_code": "batch_too_large",
                "max_requests": MAX_BATCH_ROUTE_REQUESTS,
                "message": format!("requests must not exceed {MAX_BATCH_ROUTE_REQUESTS} items"),
            }),
            keep_alive,
        );
        return;
    }

    let started = Instant::now();
    let mut route_cache = gpu_arbiter::BatchRouteCache::default();
    let mut results = Vec::with_capacity(items.len());
    let mut routable: usize = 0;
    let mut unavailable: usize = 0;
    let mut invalid: usize = 0;

    for (idx, item) in items.iter().enumerate() {
        let req_id = item.get("id").cloned().unwrap_or(Value::Null);
        let cap_val = item.get("capability").cloned().unwrap_or(Value::Null);
        if !item.is_object() {
            invalid += 1;
            results.push(json!({
                "id": req_id,
                "index": idx,
                "status_code": 400,
                "ok": false,
                "capability": cap_val,
                "service_id": Value::Null,
                "endpoints": [],
                "best_endpoint": Value::Null,
                "error_code": "invalid_request_item",
            }));
            continue;
        }
        match gpu_arbiter::route_capability_from_state_cached(gw, item, Some(&mut route_cache)) {
            Ok((st, doc)) => {
                let is_ok = st == 200 && doc.get("ok").and_then(|v| v.as_bool()) == Some(true);
                if is_ok {
                    routable += 1;
                } else if st >= 400 && st < 500 {
                    invalid += 1;
                } else {
                    unavailable += 1;
                }
                let endpoints = doc
                    .get("endpoints")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                let best_ep = endpoints.first().cloned().unwrap_or(Value::Null);
                let err_code = doc.get("error_code").cloned().unwrap_or(Value::Null);
                results.push(json!({
                    "id": req_id,
                    "index": idx,
                    "status_code": st,
                    "ok": is_ok,
                    "capability": doc.get("capability").cloned().unwrap_or(cap_val),
                    "service_id": doc.get("service_id").cloned().unwrap_or(Value::Null),
                    "endpoints": endpoints,
                    "best_endpoint": best_ep,
                    "error_code": err_code,
                }));
            }
            Err(DispatchOutcome::FleetErr(msg)) => {
                invalid += 1;
                results.push(json!({
                    "id": req_id,
                    "index": idx,
                    "status_code": 400,
                    "ok": false,
                    "capability": cap_val,
                    "service_id": Value::Null,
                    "endpoints": [],
                    "best_endpoint": Value::Null,
                    "error_code": msg,
                }));
            }
            Err(DispatchOutcome::Fallback) => {
                unavailable += 1;
                results.push(json!({
                    "id": req_id,
                    "index": idx,
                    "status_code": 503,
                    "ok": false,
                    "capability": cap_val,
                    "service_id": Value::Null,
                    "endpoints": [],
                    "best_endpoint": Value::Null,
                    "error_code": "route_unavailable",
                }));
            }
        }
    }

    let elapsed_us = started.elapsed().as_micros() as u64;
    write_json_response_conn(
        stream,
        200,
        &json!({
            "ok": true,
            "results": results,
            "summary": {
                "total": items.len(),
                "routable": routable,
                "unavailable": unavailable,
                "invalid": invalid,
                "elapsed_us": elapsed_us,
            },
        }),
        keep_alive,
    );
}

fn handle_capability_proxy(
    stream: &mut TcpStream,
    gw: &Arc<GatewayState>,
    req: &HttpRequest,
    capability: &str,
    upstream_path_and_query: &str,
    is_bridge_listener: bool,
) {
    let cap_clean = capability.trim();
    if cap_clean.is_empty() {
        write_json_response(
            stream,
            400,
            &json!({"ok": false, "error_code": "missing_capability", "message": "capability is required"}),
        );
        return;
    }

    let Ok(cap_tok_id_opt) = authorize_proxy_request(stream, gw, req, cap_clean, is_bridge_listener) else {
        return;
    };
    let cap_token_used = cap_tok_id_opt.is_some();

    let local_port = req
        .headers
        .get("x-opl-local-port")
        .and_then(|s| s.trim().parse::<u16>().ok())
        .filter(|&p| p > 0);
    let lease_hdr = req
        .headers
        .get("x-opl-lease-id")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let node_hdr = req
        .headers
        .get("x-opl-node")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let mut _hb_guard: Option<GatewayHeartbeatGuard> = None;
    let (endpoint, routed_node_label, service_id, lease_id_out) = if let Some(lid) = lease_hdr {
        let Some(nid) = node_hdr else {
            write_json_response(
                stream,
                409,
                &json!({
                    "ok": false,
                    "error_code": "invalid_bound_lease",
                    "message": "X-Opl-Node is required alongside X-Opl-Lease-Id",
                }),
            );
            return;
        };
        match gpu_arbiter::validate_bound_lease_for_gateway(gw, cap_clean, &lid, &nid, local_port) {
            Ok((ep, label, sid)) => (ep, label, sid, Some(lid)),
            Err((code, err_body)) => {
                write_json_response(stream, code, &err_body);
                return;
            }
        }
    } else {
        let req_node = node_hdr.as_deref().unwrap_or("auto");
        let backend = req
            .headers
            .get("x-opl-backend")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let model = req
            .headers
            .get("x-opl-model")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let cohort = req
            .headers
            .get("x-opl-cohort")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let default_track = if cap_clean.starts_with("tts.") { "batch" } else { "realtime" };
        let track = req
            .headers
            .get("x-opl-track")
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| s == "realtime" || s == "batch")
            .unwrap_or_else(|| default_track.to_string());
        let default_prio = if track == "realtime" {
            850
        } else if cap_clean.starts_with("tts.") {
            400
        } else {
            800
        };
        let priority = req
            .headers
            .get("x-opl-priority")
            .and_then(|s| s.trim().parse::<i64>().ok())
            .unwrap_or(default_prio);
        let wait_sec = req
            .headers
            .get("x-opl-wait-timeout")
            .and_then(|s| s.trim().parse::<u64>().ok())
            .unwrap_or(45)
            .clamp(1, 180);
        let allow_wake = parse_bool_header(&req.headers, "x-opl-allow-wake", false);
        let allow_mps_fallback = parse_bool_header(&req.headers, "x-opl-allow-mps-fallback", false);
        let force_occupied = parse_bool_header(&req.headers, "x-opl-force-occupied", false);

        if cap_clean.starts_with("render.") {
            match gpu_arbiter::route_capability_from_state(
                gw,
                &json!({
                    "capability": cap_clean,
                    "node": req_node,
                    "require_coretext": cap_clean == "render.coretext",
                }),
            ) {
                Ok((200, doc)) => {
                    let first = doc
                        .get("endpoints")
                        .and_then(|v| v.as_array())
                        .and_then(|a| a.first());
                    let Some(ep_obj) = first else {
                        write_json_response(
                            stream,
                            503,
                            &json!({"ok": false, "error_code": "no_render_capacity"}),
                        );
                        return;
                    };
                    let ep = ep_obj.get("endpoint").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    let label = ep_obj
                        .get("logical_node_id")
                        .or_else(|| ep_obj.get("node_id"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("render")
                        .to_string();
                    (ep, label, "render".to_string(), None)
                }
                Ok((st, doc)) => {
                    write_json_response(stream, st, &doc);
                    return;
                }
                Err(DispatchOutcome::FleetErr(msg)) => {
                    write_json_response(stream, 400, &json!({"ok": false, "error": msg}));
                    return;
                }
                Err(DispatchOutcome::Fallback) => {
                    write_json_response(stream, 503, &json!({"ok": false, "error": "route_unavailable"}));
                    return;
                }
            }
        } else {
            let ttl_seconds: i64 = 300;
            let acq_res = gpu_arbiter::acquire_for_gateway_v3(
                gw,
                cap_clean,
                req_node,
                "wait",
                wait_sec,
                priority,
                ttl_seconds,
                None,
                None,
                true,
                allow_wake,
                force_occupied,
                local_port,
                model.as_deref(),
                backend.as_deref(),
                &track,
                cohort.as_deref(),
            );
            let final_payload = match acq_res {
                Ok(p) if p.code == 0 => p,
                Ok(p) if allow_mps_fallback && req_node != "local" => {
                    match gpu_arbiter::acquire_for_gateway_v3(
                        gw,
                        cap_clean,
                        "local",
                        "failover",
                        5,
                        priority,
                        ttl_seconds,
                        None,
                        None,
                        true,
                        false,
                        false,
                        local_port,
                        model.as_deref(),
                        backend.as_deref(),
                        &track,
                        cohort.as_deref(),
                    ) {
                        Ok(lp) if lp.code == 0 => lp,
                        _ => p,
                    }
                }
                Ok(p) => p,
                Err(DispatchOutcome::FleetErr(msg)) => {
                    write_json_response(stream, 503, &json!({"ok": false, "error": msg}));
                    return;
                }
                Err(DispatchOutcome::Fallback) => {
                    write_json_response(stream, 503, &json!({"ok": false, "error": "no_capacity"}));
                    return;
                }
            };

            if final_payload.code != 0 {
                let st = final_payload
                    .body
                    .get("code")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(503) as u16;
                write_json_response(stream, st.max(400), &final_payload.body);
                return;
            }
            let ep = final_payload
                .body
                .get("endpoint")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let label = final_payload
                .body
                .get("logical_node_id")
                .or_else(|| final_payload.body.get("node_id"))
                .and_then(|v| v.as_str())
                .unwrap_or("unknown")
                .to_string();
            let sid = final_payload
                .body
                .get("service_id")
                .and_then(|v| v.as_str())
                .unwrap_or("comfy")
                .to_string();
            _hb_guard = GatewayHeartbeatGuard::from_acquire_body(
                Arc::clone(gw),
                &final_payload.body,
                ttl_seconds,
            );
            let lid_out = _hb_guard.as_ref().and_then(|g| g.lease_id());
            (ep, label, sid, lid_out)
        }
    };

    let caller_bearer = if cap_token_used {
        None
    } else {
        extract_caller_bearer(&req.headers)
    };
    let bearer = caller_bearer.or_else(|| {
        gpu_arbiter::resolve_service_bearer_token(&gw.ctx.home, &gw.ctx.fleet_root, &service_id, cap_clean)
    });

    if let Err(err) = proxy_streaming_request(
        stream,
        &endpoint,
        &req.method,
        upstream_path_and_query,
        &req.raw_headers,
        &req.body,
        bearer.as_deref(),
        cap_token_used,
        &routed_node_label,
        cap_clean,
        lease_id_out.as_deref(),
    ) {
        write_json_response(
            stream,
            502,
            &json!({
                "ok": false,
                "error_code": "upstream_proxy_failed",
                "error": err,
                "routed_node": routed_node_label,
                "capability": cap_clean,
            }),
        );
    }
}

fn handle_connection(
    mut stream: TcpStream,
    gw: &Arc<GatewayState>,
    listen_addr: &str,
    active_requests: &AtomicUsize,
    is_bridge_listener: bool,
) {
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(120)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(stream_io_timeout_ms())));
    let peer_is_loopback = stream
        .peer_addr()
        .map(|a| a.ip().is_loopback())
        .unwrap_or(false);
    let reader_stream = match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    };
    let mut reader = BufReader::new(reader_stream);

    for req_idx in 0..MAX_KEEPALIVE_REQUESTS {
        if req_idx > 0 {
            let _ = stream.set_read_timeout(Some(KEEPALIVE_IDLE_TIMEOUT));
        }
        let req = match read_http_request_from_reader(&mut reader, &mut stream) {
            Ok(r) => r,
            Err(e) if e == "empty_connection" => return,
            Err(e) => {
                write_json_response_conn(&mut stream, 400, &json!({"ok": false, "error": e}), false);
                return;
            }
        };
        let keep_alive = (req_idx + 1 < MAX_KEEPALIVE_REQUESTS) && should_keep_alive(&req);

        if is_bridge_listener {
            let is_allowed_bridge_route = req.path.starts_with("/v1/cap/")
                || (req.method == "POST"
                    && matches!(
                        req.path.as_str(),
                        "/v1/chat/completions"
                            | "/chat/completions"
                            | "/v1/tts/synthesize-shard"
                            | "/synthesize-shard"
                    ));
            if !is_allowed_bridge_route {
                write_json_response_conn(
                    &mut stream,
                    403,
                    &json!({
                        "ok": false,
                        "error_code": "forbidden_on_bridge",
                        "message": "route is disabled on the container bridge listener",
                    }),
                    keep_alive,
                );
                if !keep_alive {
                    return;
                }
                continue;
            }
        }

        if req.method == "GET" && req.path == "/healthz" {
            let (probe_cycle, shared_cnt, pin_cnt) = gw.active_stats();
            write_json_response_conn(
                &mut stream,
                200,
                &json!({
                    "ok": true,
                    "engine": "opl-fleet-gateway",
                    "version": GATEWAY_VERSION,
                    "listen": listen_addr,
                    "probe_cycle": probe_cycle,
                    "active_requests": active_requests.load(Ordering::Relaxed),
                    "active_shared_tts_leases": shared_cnt,
                    "active_local_pins": pin_cnt,
                    "active_cap_tokens": gw.cap_tokens.active_count(),
                }),
                keep_alive,
            );
            if !keep_alive {
                return;
            }
            continue;
        }

        if req.method == "POST" && (req.path == "/v1/tokens/issue" || req.path == "/v1/tokens/revoke") {
            if let Err((st, err_body)) =
                cap_tokens::check_admin_surface(peer_is_loopback, is_bridge_listener, &req.headers, &gw.ctx.home)
            {
                write_json_response_conn(&mut stream, st, &err_body, keep_alive);
                if !keep_alive {
                    return;
                }
                continue;
            }
            let body_json: Value = match serde_json::from_slice(&req.body) {
                Ok(v) => v,
                Err(e) => {
                    write_json_response_conn(
                        &mut stream,
                        400,
                        &json!({"ok": false, "error_code": "invalid_json", "message": format!("invalid_json:{e}")}),
                        keep_alive,
                    );
                    if !keep_alive {
                        return;
                    }
                    continue;
                }
            };
            if req.path == "/v1/tokens/issue" {
                let issue_req = match cap_tokens::parse_issue_request(&body_json) {
                    Ok(r) => r,
                    Err((st, err_body)) => {
                        write_json_response_conn(&mut stream, st, &err_body, keep_alive);
                        if !keep_alive {
                            return;
                        }
                        continue;
                    }
                };
                match gw.cap_tokens.issue(issue_req) {
                    Ok(issued) => write_json_response_conn(&mut stream, 201, &issued.to_json(), keep_alive),
                    Err((st, err_body)) => write_json_response_conn(&mut stream, st, &err_body, keep_alive),
                }
            } else {
                match gw.cap_tokens.revoke(&body_json) {
                    Ok(resp) => write_json_response_conn(&mut stream, 200, &resp, keep_alive),
                    Err((st, err_body)) => write_json_response_conn(&mut stream, st, &err_body, keep_alive),
                }
            }
            if !keep_alive {
                return;
            }
            continue;
        }

        if req.method == "POST" && req.path == "/v1/batch/route" {
            handle_batch_route(&mut stream, gw, &req, keep_alive);
            if !keep_alive {
                return;
            }
            continue;
        }

        if req.method == "GET" && req.path == "/v1/status" {
            match gpu_arbiter::build_gateway_status_from_state(gw) {
                Ok(doc) => write_json_response_conn(&mut stream, 200, &doc, keep_alive),
                Err(DispatchOutcome::FleetErr(msg)) => {
                    write_json_response_conn(&mut stream, 500, &json!({"ok": false, "error": msg}), keep_alive);
                }
                Err(DispatchOutcome::Fallback) => {
                    write_json_response_conn(&mut stream, 503, &json!({"ok": false, "error": "status_unavailable"}), keep_alive);
                }
            }
            if !keep_alive {
                return;
            }
            continue;
        }

        if req.method == "POST" && req.path == "/v1/route" {
            let body_json: Value = match serde_json::from_slice(&req.body) {
                Ok(v) => v,
                Err(e) => {
                    write_json_response_conn(
                        &mut stream,
                        400,
                        &json!({"ok": false, "error": format!("invalid_json:{e}")}),
                        keep_alive,
                    );
                    if !keep_alive {
                        return;
                    }
                    continue;
                }
            };
            match gpu_arbiter::route_capability_from_state(gw, &body_json) {
                Ok((st, doc)) => write_json_response_conn(&mut stream, st, &doc, keep_alive),
                Err(DispatchOutcome::FleetErr(msg)) => {
                    write_json_response_conn(&mut stream, 400, &json!({"ok": false, "error": msg}), keep_alive);
                }
                Err(DispatchOutcome::Fallback) => {
                    write_json_response_conn(&mut stream, 503, &json!({"ok": false, "error": "route_unavailable"}), keep_alive);
                }
            }
            if !keep_alive {
                return;
            }
            continue;
        }

        if req.method == "POST"
            && matches!(
                req.path.as_str(),
                "/v1/leases/acquire" | "/v1/leases/heartbeat" | "/v1/leases/release"
            )
        {
            let body_json: Value = match serde_json::from_slice(&req.body) {
                Ok(v) => v,
                Err(e) => {
                    write_json_response_conn(
                        &mut stream,
                        400,
                        &json!({"ok": false, "error_code": "invalid_json", "message": format!("invalid_json:{e}")}),
                        keep_alive,
                    );
                    if !keep_alive {
                        return;
                    }
                    continue;
                }
            };
            let res = match req.path.as_str() {
                "/v1/leases/acquire" => gpu_arbiter::gateway_acquire_lease(gw, &body_json),
                "/v1/leases/heartbeat" => gpu_arbiter::gateway_heartbeat_lease(gw, &body_json),
                _ => gpu_arbiter::gateway_release_lease(gw, &body_json),
            };
            match res {
                Ok((st, doc)) => write_json_response_conn(&mut stream, st, &doc, keep_alive),
                Err(DispatchOutcome::FleetErr(msg)) => {
                    write_json_response_conn(&mut stream, 400, &json!({"ok": false, "error_code": "invalid_request", "message": msg}), keep_alive);
                }
                Err(DispatchOutcome::Fallback) => {
                    write_json_response_conn(&mut stream, 503, &json!({"ok": false, "error_code": "lease_unavailable"}), keep_alive);
                }
            }
            if !keep_alive {
                return;
            }
            continue;
        }

        if req.method == "POST"
            && matches!(
                req.path.as_str(),
                "/v1/tts/synthesize-shard" | "/synthesize-shard"
            )
        {
            let (capability, backend, track, cohort, priority, allow_mps_fallback, wait_sec) =
                infer_tts_routing_intent(&req.headers, &req.body);
            let Ok(cap_tok_id_opt) =
                authorize_proxy_request(&mut stream, gw, &req, &capability, is_bridge_listener)
            else {
                return;
            };
            let cap_token_used = cap_tok_id_opt.is_some();
            let fwd_path = if req.query.is_empty() {
                "/synthesize-shard".to_string()
            } else {
                format!("/synthesize-shard?{}", req.query)
            };
            let req_node = req
                .headers
                .get("x-opl-node")
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .unwrap_or("auto");
            let ttl_seconds: i64 = 360;
            let acq_res = gpu_arbiter::acquire_for_gateway_v3(
                gw,
                &capability,
                req_node,
                "wait",
                wait_sec,
                priority,
                ttl_seconds,
                None,
                None,
                true,
                false,
                false,
                None,
                None,
                backend.as_deref(),
                &track,
                cohort.as_deref(),
            );

            let mut _hb_guard: Option<GatewayHeartbeatGuard> = None;
            let (endpoint, routed_node_label, lease_id_out) = match acq_res {
                Ok(payload) if payload.code == 0 => {
                    let ep = payload
                        .body
                        .get("endpoint")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let label = payload
                        .body
                        .get("logical_node_id")
                        .or_else(|| payload.body.get("node_id"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("unknown")
                        .to_string();
                    _hb_guard = GatewayHeartbeatGuard::from_acquire_body(
                        Arc::clone(gw),
                        &payload.body,
                        ttl_seconds,
                    );
                    let lid = _hb_guard.as_ref().and_then(|g| g.lease_id());
                    (ep, label, lid)
                }
                Ok(payload) => {
                    if allow_mps_fallback {
                        (
                            gpu_arbiter::resolve_local_mps_tts_url(),
                            "local-mps".to_string(),
                            None,
                        )
                    } else {
                        let st = payload.body.get("code").and_then(|v| v.as_u64()).unwrap_or(503) as u16;
                        write_json_response(&mut stream, st.max(400), &payload.body);
                        return;
                    }
                }
                Err(DispatchOutcome::FleetErr(msg)) => {
                    if allow_mps_fallback {
                        (
                            gpu_arbiter::resolve_local_mps_tts_url(),
                            "local-mps".to_string(),
                            None,
                        )
                    } else {
                        write_json_response(&mut stream, 503, &json!({"ok": false, "error": msg}));
                        return;
                    }
                }
                Err(DispatchOutcome::Fallback) => {
                    if allow_mps_fallback {
                        (
                            gpu_arbiter::resolve_local_mps_tts_url(),
                            "local-mps".to_string(),
                            None,
                        )
                    } else {
                        write_json_response(
                            &mut stream,
                            503,
                            &json!({"ok": false, "error": "no_tts_capacity"}),
                        );
                        return;
                    }
                }
            };

            let caller_auth = if cap_token_used {
                None
            } else {
                extract_caller_bearer(&req.headers)
            };
            let bearer = caller_auth.or_else(|| {
                gpu_arbiter::resolve_service_bearer_token(&gw.ctx.home, &gw.ctx.fleet_root, "tts", &capability)
            });
            if let Err(e) = proxy_streaming_request(
                &mut stream,
                &endpoint,
                "POST",
                &fwd_path,
                &req.raw_headers,
                &req.body,
                bearer.as_deref(),
                cap_token_used,
                &routed_node_label,
                &capability,
                lease_id_out.as_deref(),
            ) {
                write_json_response(
                    &mut stream,
                    502,
                    &json!({
                        "ok": false,
                        "error": e,
                        "routed_node": routed_node_label,
                    }),
                );
            }
            return;
        }

        if req.method == "POST"
            && matches!(
                req.path.as_str(),
                "/v1/chat/completions" | "/chat/completions"
            )
        {
            let body_json: Value = serde_json::from_slice(&req.body).unwrap_or(Value::Null);
            let capability = req
                .headers
                .get("x-opl-capability")
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    body_json
                        .get("capability")
                        .and_then(|v| v.as_str())
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                })
                .unwrap_or_else(|| "llm.rp_local".to_string());
            let fwd_path = if req.query.is_empty() {
                "/v1/chat/completions".to_string()
            } else {
                format!("/v1/chat/completions?{}", req.query)
            };
            handle_capability_proxy(&mut stream, gw, &req, &capability, &fwd_path, is_bridge_listener);
            return;
        }

        if let Some(rest) = req.path.strip_prefix("/v1/cap/") {
            let (cap_raw, tail) = match rest.split_once('/') {
                Some((c, t)) => (c, if t.is_empty() { "/".to_string() } else { format!("/{t}") }),
                None => (rest, "/".to_string()),
            };
            if cap_raw.trim().is_empty() {
                write_json_response_conn(
                    &mut stream,
                    400,
                    &json!({"ok": false, "error_code": "missing_capability"}),
                    keep_alive,
                );
                if !keep_alive {
                    return;
                }
                continue;
            }
            let fwd_path = if req.query.is_empty() {
                tail
            } else {
                format!("{tail}?{}", req.query)
            };
            handle_capability_proxy(&mut stream, gw, &req, cap_raw, &fwd_path, is_bridge_listener);
            return;
        }

        write_json_response_conn(
            &mut stream,
            404,
            &json!({"ok": false, "error": "not_found", "path": req.target}),
            keep_alive,
        );
        if !keep_alive {
            return;
        }
    }
}

pub fn run_gateway_server(
    ctx: &RuntimeContext,
    has_custom_state_root: bool,
    listen: &str,
    max_threads: usize,
    bridge_listen: Option<&str>,
) -> Result<(), DispatchOutcome> {
    let eff_listen = if listen.trim().is_empty() {
        DEFAULT_LISTEN
    } else {
        listen.trim()
    };
    let eff_max = max_threads
        .clamp(4, 256)
        .max(if max_threads == 0 { DEFAULT_MAX_THREADS } else { 4 });
    let listener = TcpListener::bind(eff_listen)
        .map_err(|e| DispatchOutcome::FleetErr(format!("gateway_bind_failed:{eff_listen}:{e}")))?;
    let actual_addr = listener
        .local_addr()
        .map(|a| a.to_string())
        .unwrap_or_else(|_| eff_listen.to_string());
    let bridge_listener_opt = if let Some(b_addr) = bridge_listen.map(str::trim).filter(|s| !s.is_empty()) {
        let bl = TcpListener::bind(b_addr)
            .map_err(|e| DispatchOutcome::FleetErr(format!("gateway_bridge_bind_failed:{b_addr}:{e}")))?;
        let b_actual = bl.local_addr().map(|a| a.to_string()).unwrap_or_else(|_| b_addr.to_string());
        Some((bl, b_actual))
    } else {
        None
    };
    let gw = GatewayState::new(ctx.clone(), has_custom_state_root, actual_addr.clone())?;
    let probe_handle = gpu_arbiter::start_probe_thread(&gw);
    gw.wait_initial_probe(Duration::from_millis(300));
    eprintln!(
        "[opl-fleet-gateway {GATEWAY_VERSION}] listening on {actual_addr} (max_threads={eff_max})"
    );
    if let Some((bl, b_actual)) = bridge_listener_opt {
        eprintln!(
            "[opl-fleet-gateway {GATEWAY_VERSION}] bridge listener on {b_actual} (cap-token-required)"
        );
        let gw_b = Arc::clone(&gw);
        thread::Builder::new()
            .name("opl-gw-bridge".to_string())
            .spawn(move || serve_listener(bl, gw_b, b_actual, eff_max, true))
            .ok();
    }
    serve_listener(listener, Arc::clone(&gw), actual_addr, eff_max, false);
    gw.stop.store(true, Ordering::Relaxed);
    gw.wake_probe_loop();
    let _ = probe_handle.join();
    Ok(())
}

pub(crate) fn serve_listener(
    listener: TcpListener,
    gw: Arc<GatewayState>,
    actual_addr: String,
    max_threads: usize,
    is_bridge_listener: bool,
) {
    let inflight_state = Arc::new((Mutex::new(0usize), Condvar::new()));
    let active_requests = Arc::new(AtomicUsize::new(0));
    let _ = listener.set_nonblocking(false);

    for incoming in listener.incoming() {
        if gw.stop.load(Ordering::Relaxed) {
            break;
        }
        let mut stream = match incoming {
            Ok(s) => s,
            Err(_) => continue,
        };
        let permit = {
            let (lock, _cvar) = &*inflight_state;
            let mut cnt = match lock.lock() {
                Ok(g) => g,
                Err(_) => continue,
            };
            if *cnt >= max_threads {
                drop(cnt);
                write_json_response(
                    &mut stream,
                    503,
                    &json!({"ok": false, "error": "gateway_overloaded", "max_threads": max_threads}),
                );
                continue;
            }
            *cnt += 1;
            ThreadPoolPermit {
                state: Arc::clone(&inflight_state),
            }
        };
        let gw_c = Arc::clone(&gw);
        let addr_c = actual_addr.clone();
        let act_c = Arc::clone(&active_requests);
        thread::spawn(move || {
            let _permit = permit;
            act_c.fetch_add(1, Ordering::Relaxed);
            handle_connection(stream, &gw_c, &addr_c, &act_c, is_bridge_listener);
            act_c.fetch_sub(1, Ordering::Relaxed);
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn infer_intent_from_headers_and_body() {
        let mut h = HashMap::new();
        let (cap, be, tr, co, prio, mps, w) =
            infer_tts_routing_intent(&h, br#"{"language":"yue","beats":[]}"#);
        assert_eq!(cap, "tts.yue");
        assert_eq!(be.as_deref(), Some("voxcpm_2"));
        assert_eq!(tr, "batch");
        assert!(co.is_none());
        assert_eq!(prio, 400);
        assert!(!mps);
        assert_eq!(w, 45);

        h.insert("x-opl-track".to_string(), "realtime".to_string());
        h.insert("x-opl-backend".to_string(), "breeze_tts_2".to_string());
        h.insert("x-opl-allow-mps-fallback".to_string(), "1".to_string());
        let (cap2, be2, tr2, _, prio2, mps2, _) =
            infer_tts_routing_intent(&h, br#"{"language":"zh"}"#);
        assert_eq!(cap2, "tts.zh");
        assert_eq!(be2.as_deref(), Some("breeze_tts_2"));
        assert_eq!(tr2, "realtime");
        assert_eq!(prio2, 850);
        assert!(mps2);
    }

    #[test]
    fn proxy_streaming_chunked_sse_and_truncated_chunked_abort() {
        // 1. Clean SSE chunked streaming strips Content-Length and forwards 0\r\n\r\n
        let up_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let up_port = up_listener.local_addr().unwrap().port();
        let up_srv = thread::spawn(move || {
            let (mut s, _) = up_listener.accept().unwrap();
            let req = read_http_request(&mut s).unwrap();
            assert_eq!(req.headers.get("authorization").map(|v| v.as_str()), Some("Bearer test-tok"));
            let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: 999\r\nTransfer-Encoding: chunked\r\n\r\n";
            s.write_all(head.as_bytes()).unwrap();
            let c1 = b"data: hello\n\n";
            s.write_all(format!("{:x}\r\n", c1.len()).as_bytes()).unwrap();
            s.write_all(c1).unwrap();
            s.write_all(b"\r\n").unwrap();
            s.flush().unwrap();
            let c2 = b"data: [DONE]\n\n";
            s.write_all(format!("{:x}\r\n", c2.len()).as_bytes()).unwrap();
            s.write_all(c2).unwrap();
            s.write_all(b"\r\n0\r\n\r\n").unwrap();
            s.flush().unwrap();
        });

        let down_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let down_port = down_listener.local_addr().unwrap().port();
        let client_thr = thread::spawn(move || {
            let mut cs = TcpStream::connect(format!("127.0.0.1:{down_port}")).unwrap();
            let mut raw = Vec::new();
            cs.read_to_end(&mut raw).unwrap();
            String::from_utf8_lossy(&raw).to_string()
        });
        let (mut down_srv_stream, _) = down_listener.accept().unwrap();
        proxy_streaming_request(
            &mut down_srv_stream,
            &format!("http://127.0.0.1:{up_port}"),
            "POST",
            "/v1/chat/completions",
            &[("Content-Type".to_string(), "application/json".to_string())],
            br#"{"stream":true}"#,
            Some("test-tok"),
            false,
            "gpu-a",
            "llm.rp_local",
            Some("lease-123"),
        )
        .unwrap();
        drop(down_srv_stream);
        up_srv.join().unwrap();
        let resp_str = client_thr.join().unwrap();
        assert!(!resp_str.to_ascii_lowercase().contains("content-length:"));
        assert!(resp_str.to_ascii_lowercase().contains("transfer-encoding: chunked"));
        assert!(resp_str.contains("X-Opl-Routed-Node: gpu-a"));
        assert!(resp_str.contains("X-Opl-Capability: llm.rp_local"));
        assert!(resp_str.contains("X-Opl-Lease-Id: lease-123"));
        assert!(resp_str.contains("data: hello\n\n"));
        assert!(resp_str.ends_with("0\r\n\r\n"));

        // 2. Truncated upstream chunked stream MUST NOT fake `0\r\n\r\n`!
        let trunc_up = TcpListener::bind("127.0.0.1:0").unwrap();
        let trunc_port = trunc_up.local_addr().unwrap().port();
        let trunc_srv = thread::spawn(move || {
            let (mut s, _) = trunc_up.accept().unwrap();
            let _ = read_http_request(&mut s).unwrap();
            let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n";
            s.write_all(head.as_bytes()).unwrap();
            let c1 = b"data: partial\n\n";
            s.write_all(format!("{:x}\r\n", c1.len()).as_bytes()).unwrap();
            s.write_all(c1).unwrap();
            s.write_all(b"\r\n").unwrap();
            // Drop immediately without sending `0\r\n\r\n`
        });

        let down2 = TcpListener::bind("127.0.0.1:0").unwrap();
        let down2_port = down2.local_addr().unwrap().port();
        let client2 = thread::spawn(move || {
            let mut cs = TcpStream::connect(format!("127.0.0.1:{down2_port}")).unwrap();
            let mut raw = Vec::new();
            let _ = cs.read_to_end(&mut raw);
            String::from_utf8_lossy(&raw).to_string()
        });
        let (mut down2_srv, _) = down2.accept().unwrap();
        proxy_streaming_request(
            &mut down2_srv,
            &format!("http://127.0.0.1:{trunc_port}"),
            "POST",
            "/v1/chat/completions",
            &[],
            b"{}",
            None,
            false,
            "gpu-a",
            "llm.rp_local",
            None,
        )
        .unwrap();
        drop(down2_srv);
        trunc_srv.join().unwrap();
        let trunc_resp = client2.join().unwrap();
        assert!(trunc_resp.contains("data: partial"));
        assert!(!trunc_resp.contains("0\r\n\r\n"), "gateway must NOT fake 0\\r\\n\\r\\n on truncated upstream");
    }

    #[test]
    fn expect_100_continue_sends_interim_response_before_body() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let cli = thread::spawn(move || {
            let mut s = TcpStream::connect(format!("127.0.0.1:{port}")).unwrap();
            s.write_all(b"POST /v1/cap/image.anime_nsfw/upload HTTP/1.1\r\nHost: localhost\r\nExpect: 100-continue\r\nContent-Length: 5\r\n\r\n").unwrap();
            s.flush().unwrap();
            let mut interim = [0u8; 64];
            let n = s.read(&mut interim).unwrap();
            let head_txt = String::from_utf8_lossy(&interim[..n]).to_string();
            assert!(head_txt.starts_with("HTTP/1.1 100 Continue\r\n\r\n"));
            s.write_all(b"hello").unwrap();
            s.flush().unwrap();
        });
        let (mut srv_s, _) = listener.accept().unwrap();
        let req = read_http_request(&mut srv_s).unwrap();
        assert_eq!(req.body, b"hello");
        cli.join().unwrap();
    }

    #[test]
    fn read_chunked_body_rejects_overflow_sizes_without_panic() {
        use std::io::Cursor;
        // Exact Z3 counterexample: out_len = 105242769, sz = usize::MAX - 105242768 (wraps to 1)
        let first_len = 105_242_769usize;
        let wrap_sz = usize::MAX - first_len + 2;
        assert_eq!(first_len.wrapping_add(wrap_sz), 1);

        let mut single_huge = Cursor::new(format!("{:x}\r\n", usize::MAX).into_bytes());
        assert_eq!(
            read_chunked_body(&mut single_huge, MAX_REQ_BODY_BYTES).unwrap_err(),
            "body_too_large"
        );

        let mut payload = format!("{:x}\r\n", 16usize).into_bytes();
        payload.extend_from_slice(&[b'a'; 16]);
        payload.extend_from_slice(b"\r\n");
        let second_wrap = usize::MAX - 16 + 2;
        payload.extend_from_slice(format!("{:x}\r\n", second_wrap).as_bytes());
        let mut cursor = Cursor::new(payload);
        assert_eq!(
            read_chunked_body(&mut cursor, MAX_REQ_BODY_BYTES).unwrap_err(),
            "body_too_large"
        );
    }

    #[test]
    fn reason_phrase_includes_429() {
        assert_eq!(reason_phrase(429), "Too Many Requests");
    }

    #[test]
    fn proxy_strips_cap_token_and_injects_real_bearer() {
        let up_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let up_port = up_listener.local_addr().unwrap().port();
        let up_srv = thread::spawn(move || {
            let (mut s, _) = up_listener.accept().unwrap();
            let req = read_http_request(&mut s).unwrap();
            assert!(!req.headers.contains_key("x-opl-cap-token"));
            let auth = req.headers.get("authorization").map(|v| v.as_str());
            assert_eq!(auth, Some("Bearer real-downstream-secret"));
            s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nX-Opl-Cap-Token: leak\r\n\r\nok").unwrap();
            s.flush().unwrap();
        });

        let down_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let down_port = down_listener.local_addr().unwrap().port();
        let client_thr = thread::spawn(move || {
            let mut cs = TcpStream::connect(format!("127.0.0.1:{down_port}")).unwrap();
            let mut raw = Vec::new();
            cs.read_to_end(&mut raw).unwrap();
            String::from_utf8_lossy(&raw).to_string()
        });
        let (mut down_srv_stream, _) = down_listener.accept().unwrap();
        let cap_tok = format!("{}{}", cap_tokens::TOKEN_PREFIX, "c".repeat(64));
        proxy_streaming_request(
            &mut down_srv_stream,
            &format!("http://127.0.0.1:{up_port}"),
            "POST",
            "/v1/chat/completions",
            &[
                ("X-Opl-Cap-Token".to_string(), cap_tok.clone()),
                ("Authorization".to_string(), format!("Bearer {cap_tok}")),
                ("Content-Type".to_string(), "application/json".to_string()),
            ],
            b"{}",
            Some("real-downstream-secret"),
            true,
            "gpu-node-a",
            "llm.rp_local",
            Some("lease-99"),
        )
        .unwrap();
        drop(down_srv_stream);
        up_srv.join().unwrap();
        let resp = client_thr.join().unwrap();
        assert!(resp.starts_with("HTTP/1.1 200 OK"));
        assert!(!resp.to_ascii_lowercase().contains("x-opl-cap-token"));
        assert!(!resp.contains(&cap_tok));
    }

    fn http_call(addr: &str, method: &str, path: &str, headers: &[(&str, &str)], body: &str) -> (u16, Value) {
        let mut s = TcpStream::connect(addr).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let mut req = format!(
            "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nContent-Length: {}\r\nConnection: close\r\n",
            body.len()
        );
        for (k, v) in headers {
            req.push_str(&format!("{k}: {v}\r\n"));
        }
        req.push_str("\r\n");
        req.push_str(body);
        s.write_all(req.as_bytes()).unwrap();
        s.flush().unwrap();
        let mut raw = String::new();
        let _ = s.read_to_string(&mut raw);
        let (head, payload) = raw.split_once("\r\n\r\n").unwrap_or((&raw, "{}"));
        let status = head
            .lines()
            .next()
            .unwrap_or("")
            .split_whitespace()
            .nth(1)
            .and_then(|v| v.parse::<u16>().ok())
            .unwrap_or(0);
        let json_val: Value = serde_json::from_str(payload).unwrap_or(Value::Null);
        (status, json_val)
    }

    #[test]
    fn loopback_token_lifecycle_bridge_guard_and_batch_route() {
        use std::fs;
        let base = std::env::temp_dir().join(format!("opl-gw-tok-test-{}", crate::now_utc_micros()));
        let home = base.join("home");
        let fleet_root = base.join("instance/fleet");
        let state_root = base.join("state");
        fs::create_dir_all(home.join(".config/opl")).unwrap();
        fs::create_dir_all(&fleet_root).unwrap();
        fs::create_dir_all(state_root.join("controller")).unwrap();
        let host = crate::system_hostname_short().unwrap_or_else(|_| "localhost".to_string());
        fs::write(
            fleet_root.join("nodes.json"),
            serde_json::to_vec(&json!({
                "nodes": {
                    "local-test": {
                        "labels": ["controller"],
                        "policy": {
                            "approved": true,
                            "node_name": "local-test",
                            "hostname": host,
                            "roles": ["controller"]
                        }
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(base.join("routes.json"), r#"{"routes":{"local-test":{"local":true}}}"#).unwrap();
        fs::write(
            fleet_root.join("capabilities.json"),
            serde_json::to_vec(&json!({
                "schema": "opl_fleet_capabilities.v1",
                "capabilities": {
                    "llm.rp_local": {"service_id": "rp-llm", "allowed_tiers": ["local"]},
                    "tts.zh": {"service_id": "tts", "allowed_tiers": ["lan"]}
                }
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(home.join(".config/opl/rp-llm.token"), "real-rp-secret\n").unwrap();

        let ctx = RuntimeContext {
            home: home.clone(),
            fleet_root,
            state_root,
            node_id: "local-test".to_string(),
            routes_override: Some(base.join("routes.json")),
        };
        let gw = GatewayState::new(ctx, true, "127.0.0.1:0".to_string()).unwrap();

        let admin_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let admin_addr = admin_listener.local_addr().unwrap().to_string();
        let gw_a = Arc::clone(&gw);
        let addr_a = admin_addr.clone();
        thread::spawn(move || serve_listener(admin_listener, gw_a, addr_a, 16, false));

        let bridge_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let bridge_addr = bridge_listener.local_addr().unwrap().to_string();
        let gw_b = Arc::clone(&gw);
        let addr_b = bridge_addr.clone();
        thread::spawn(move || serve_listener(bridge_listener, gw_b, addr_b, 16, true));

        // 1. Issue scoped token on loopback admin listener
        let (st, issued) = http_call(
            &admin_addr,
            "POST",
            "/v1/tokens/issue",
            &[("Content-Type", "application/json")],
            r#"{"allowed_capabilities":["tts.zh"],"max_requests":3,"ttl_seconds":60,"owner_run_id":"run-gw-1"}"#,
        );
        assert_eq!(st, 201, "issue failed: {issued}");
        let tok = issued["token"].as_str().unwrap().to_string();
        let tid = issued["token_id"].as_str().unwrap().to_string();
        assert!(tok.starts_with(cap_tokens::TOKEN_PREFIX));

        // 2. Admin surface rejects X-Forwarded-For and oplcap_ bearer tokens
        let (st_fwd, body_fwd) = http_call(
            &admin_addr,
            "POST",
            "/v1/tokens/issue",
            &[("Content-Type", "application/json"), ("X-Forwarded-For", "127.0.0.1")],
            r#"{"allowed_capabilities":["tts.zh"],"owner_run_id":"r2"}"#,
        );
        assert_eq!(st_fwd, 403);
        assert_eq!(body_fwd["error_code"], "forbidden_admin_surface");

        let auth_cap = format!("Bearer {tok}");
        let (st_self, body_self) = http_call(
            &admin_addr,
            "POST",
            "/v1/tokens/revoke",
            &[("Content-Type", "application/json"), ("Authorization", &auth_cap)],
            &json!({"token_id": tid}).to_string(),
        );
        assert_eq!(st_self, 403);
        assert_eq!(body_self["error_code"], "forbidden_admin_surface");

        // 3. Bridge listener rejects admin routes & missing cap tokens
        let (st_br_adm, body_br_adm) = http_call(&bridge_addr, "GET", "/v1/status", &[], "");
        assert_eq!(st_br_adm, 403);
        assert_eq!(body_br_adm["error_code"], "forbidden_on_bridge");

        let (st_br_notok, body_br_notok) = http_call(&bridge_addr, "POST", "/v1/chat/completions", &[], "{}");
        assert_eq!(st_br_notok, 401);
        assert_eq!(body_br_notok["error_code"], "cap_token_required");

        // 4. Scope denied on /v1/chat/completions (defaults to llm.rp_local) does NOT burn quota
        let (st_scope, body_scope) = http_call(
            &bridge_addr,
            "POST",
            "/v1/chat/completions",
            &[("X-Opl-Cap-Token", &tok)],
            "{}",
        );
        assert_eq!(st_scope, 403);
        assert_eq!(body_scope["error_code"], "cap_token_scope_denied");

        // 5. Mismatched dual headers fail closed with 401 cap_token_mismatch
        let other_tok = format!("Bearer {}{}", cap_tokens::TOKEN_PREFIX, "d".repeat(64));
        let (st_mis, body_mis) = http_call(
            &bridge_addr,
            "POST",
            "/v1/chat/completions",
            &[("X-Opl-Cap-Token", &tok), ("Authorization", &other_tok)],
            "{}",
        );
        assert_eq!(st_mis, 401);
        assert_eq!(body_mis["error_code"], "cap_token_mismatch");

        // 6. Revoke and confirm replay yields 401 cap_token_revoked
        let (st_rev, body_rev) = http_call(
            &admin_addr,
            "POST",
            "/v1/tokens/revoke",
            &[("Content-Type", "application/json")],
            &json!({"token_id": tid}).to_string(),
        );
        assert_eq!(st_rev, 200);
        assert_eq!(body_rev["revoked_count"], 1);
        let (st_rep, body_rep) = http_call(
            &bridge_addr,
            "POST",
            "/v1/cap/tts.zh/healthz",
            &[("X-Opl-Cap-Token", &tok)],
            "",
        );
        assert_eq!(st_rep, 401);
        assert_eq!(body_rep["error_code"], "cap_token_revoked");

        // 7. POST /v1/batch/route validation & mixed summary (< 2 ms in-memory check)
        let (st_empty, body_empty) = http_call(
            &admin_addr,
            "POST",
            "/v1/batch/route",
            &[("Content-Type", "application/json")],
            r#"{"requests":[]}"#,
        );
        assert_eq!(st_empty, 400);
        assert_eq!(body_empty["error_code"], "empty_batch_requests");

        let too_many: Vec<Value> = (0..65).map(|i| json!({"id": format!("r{i}"), "capability": "tts.zh"})).collect();
        let (st_big, body_big) = http_call(
            &admin_addr,
            "POST",
            "/v1/batch/route",
            &[("Content-Type", "application/json")],
            &json!({"requests": too_many}).to_string(),
        );
        assert_eq!(st_big, 400);
        assert_eq!(body_big["error_code"], "batch_too_large");

        let (st_batch, batch_resp) = http_call(
            &admin_addr,
            "POST",
            "/v1/batch/route",
            &[("Content-Type", "application/json")],
            r#"{"requests":[{"id":"a","capability":"tts.zh"},{"id":"b","capability":"no.such.cap"}]}"#,
        );
        assert_eq!(st_batch, 200, "batch failed: {batch_resp}");
        assert_eq!(batch_resp["summary"]["total"], 2);
        assert_eq!(batch_resp["summary"]["invalid"], 1);
        assert_eq!(batch_resp["summary"]["unavailable"], 1);
        assert!(batch_resp["summary"]["elapsed_us"].as_u64().unwrap() < 5_000);

        // 8. HTTP/1.1 Keep-Alive: 5 sequential requests reuse one TCP connection
        let mut ka_stream = TcpStream::connect(&admin_addr).unwrap();
        ka_stream.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        let mut ka_reader = BufReader::new(ka_stream.try_clone().unwrap());
        for _ in 0..5 {
            ka_stream
                .write_all(b"GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n")
                .unwrap();
            ka_stream.flush().unwrap();
            let mut status_line = String::new();
            ka_reader.read_line(&mut status_line).unwrap();
            assert!(status_line.contains("200"), "unexpected status line: {status_line:?}");
            let mut content_len = 0usize;
            let mut saw_keepalive = false;
            loop {
                let mut hline = String::new();
                ka_reader.read_line(&mut hline).unwrap();
                let t = hline.trim();
                if t.is_empty() {
                    break;
                }
                let tl = t.to_ascii_lowercase();
                if tl == "connection: keep-alive" {
                    saw_keepalive = true;
                }
                if let Some(cl) = tl.strip_prefix("content-length:") {
                    content_len = cl.trim().parse::<usize>().unwrap();
                }
            }
            assert!(saw_keepalive, "expected Connection: keep-alive header");
            let mut body_buf = vec![0u8; content_len];
            ka_reader.read_exact(&mut body_buf).unwrap();
            let parsed: Value = serde_json::from_slice(&body_buf).unwrap();
            assert_eq!(parsed["ok"], true);
        }

        gw.stop.store(true, Ordering::Relaxed);
        let _ = fs::remove_dir_all(&base);
    }
}
