//! Zero-dependency L2 Inference & Media Gateway (`opl-fleet-core gateway :18945`).
//!
//! Sits strictly on loopback (`127.0.0.1:18945`) between stateless L3 clients (`opl-autocast`,
//! `opl-content-matrix`) and the L1/L2 `gpu_arbiter` scheduler. Uses only Rust stdlib + `libc` +
//! `serde_json` (no tokio/hyper/reqwest).
//!
//! Endpoints:
//! - `GET  /healthz`
//! - `GET  /v1/status`
//! - `POST /v1/route`
//! - `POST /v1/tts/synthesize-shard[?...]` (alias: `POST /synthesize-shard[?...]`)

use crate::gpu_arbiter;
use crate::{DispatchOutcome, RuntimeContext};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::Duration;

pub const GATEWAY_VERSION: &str = "3.0.0";
const DEFAULT_LISTEN: &str = "127.0.0.1:18945";
const DEFAULT_MAX_THREADS: usize = 64;
const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_REQ_BODY_BYTES: usize = 32 * 1024 * 1024;
const UPSTREAM_CONNECT_TIMEOUT_MS: u64 = 2_000;
const UPSTREAM_IO_TIMEOUT_MS: u64 = 300_000;

struct LeaseGuard<'a> {
    ctx: &'a RuntimeContext,
    has_custom_state_root: bool,
    node_id: String,
    lease_id: String,
    generation: i64,
    nonce: String,
    owner_task: String,
    active: bool,
}

impl<'a> LeaseGuard<'a> {
    fn from_acquire_body(
        ctx: &'a RuntimeContext,
        has_custom_state_root: bool,
        body: &Value,
    ) -> Option<Self> {
        let lease = body.get("lease")?.as_object()?;
        let node_id = body.get("node_id").and_then(|v| v.as_str())?.to_string();
        let lease_id = lease.get("lease_id").and_then(|v| v.as_str())?.to_string();
        let generation = lease.get("generation").and_then(|v| v.as_i64())?;
        let nonce = lease.get("nonce").and_then(|v| v.as_str())?.to_string();
        let owner_task = lease.get("owner_task").and_then(|v| v.as_str())?.to_string();
        Some(Self {
            ctx,
            has_custom_state_root,
            node_id,
            lease_id,
            generation,
            nonce,
            owner_task,
            active: true,
        })
    }
}

impl<'a> Drop for LeaseGuard<'a> {
    fn drop(&mut self) {
        if !self.active {
            return;
        }
        self.active = false;
        let _ = gpu_arbiter::release_for_gateway(
            self.ctx,
            self.has_custom_state_root,
            &self.node_id,
            &self.lease_id,
            self.generation,
            &self.nonce,
            &self.owner_task,
            false,
        );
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

struct HttpRequest {
    method: String,
    target: String,
    path: String,
    query: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

fn read_chunked_body<R: BufRead>(reader: &mut R, limit: usize) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    loop {
        let mut line = String::new();
        let n = reader
            .read_line(&mut line)
            .map_err(|e| format!("chunk_size_read_failed:{e}"))?;
        if n == 0 {
            break;
        }
        let size_hex = line
            .trim()
            .split(';')
            .next()
            .unwrap_or("")
            .trim();
        let sz = usize::from_str_radix(size_hex, 16)
            .map_err(|_| format!("invalid_chunk_size:{size_hex}"))?;
        if sz == 0 {
            // Drain trailing headers until empty line
            loop {
                let mut tr = String::new();
                if reader.read_line(&mut tr).unwrap_or(0) == 0 || tr.trim().is_empty() {
                    break;
                }
            }
            break;
        }
        if out.len() + sz > limit {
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

fn read_http_request(stream: &mut TcpStream) -> Result<HttpRequest, String> {
    let mut reader = BufReader::new(stream.try_clone().map_err(|e| format!("clone_failed:{e}"))?);
    let mut req_line = String::new();
    let n = reader
        .read_line(&mut req_line)
        .map_err(|e| format!("req_line_read_failed:{e}"))?;
    if n == 0 {
        return Err("empty_connection".to_string());
    }
    let parts: Vec<&str> = req_line.trim().split_whitespace().collect();
    if parts.len() < 2 {
        return Err("invalid_request_line".to_string());
    }
    let method = parts[0].to_ascii_uppercase();
    let target = parts[1].to_string();
    let (path, query) = match target.split_once('?') {
        Some((p, q)) => (p.to_string(), q.to_string()),
        None => (target.clone(), String::new()),
    };

    let mut headers = HashMap::new();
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
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    let is_chunked = headers
        .get("transfer-encoding")
        .map(|v| v.to_ascii_lowercase().contains("chunked"))
        .unwrap_or(false);
    let body = if is_chunked {
        read_chunked_body(&mut reader, MAX_REQ_BODY_BYTES)?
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
        headers,
        body,
    })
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
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        _ => "OK",
    }
}

fn write_http_response(
    stream: &mut TcpStream,
    status: u16,
    content_type: &str,
    extra_headers: &[(&str, &str)],
    body: &[u8],
) {
    let mut head = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n",
        status,
        reason_phrase(status),
        content_type,
        body.len()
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

fn write_json_response(stream: &mut TcpStream, status: u16, payload: &Value) {
    let raw = serde_json::to_vec(payload).unwrap_or_else(|_| b"{}".to_vec());
    write_http_response(stream, status, "application/json", &[], &raw);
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
    let backend = hdr_be.or(body_be).map(|b| {
        if b == "voxcpm2" {
            "voxcpm_2".to_string()
        } else {
            b
        }
    }).or_else(|| Some(def_be.to_string()));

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
    let allow_mps_fallback = headers
        .get("x-opl-allow-mps-fallback")
        .map(|s| matches!(s.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on"))
        .unwrap_or(false);
    let wait_sec = headers
        .get("x-opl-wait-timeout")
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(45)
        .clamp(1, 180);

    (capability, backend, track, cohort, priority, allow_mps_fallback, wait_sec)
}

struct UpstreamResponse {
    status: u16,
    content_type: String,
    receipt_hdr: Option<String>,
    body: Vec<u8>,
}

fn forward_raw_post(
    endpoint_base: &str,
    path_and_query: &str,
    body: &[u8],
    bearer_token: Option<&str>,
    extra_accept: Option<&str>,
) -> Result<UpstreamResponse, String> {
    let (host, port, _) = gpu_arbiter::parse_url_host_port_path_pub(endpoint_base, "127.0.0.1", 18940);
    let host_port = format!("{host}:{port}");
    let addr = host_port
        .to_socket_addrs()
        .map_err(|e| format!("upstream_resolve_failed:{e}"))?
        .next()
        .ok_or_else(|| "upstream_no_addr".to_string())?;
    let mut stream = gpu_arbiter::connect_tcp_with_timeout_pub(&addr, UPSTREAM_CONNECT_TIMEOUT_MS)?;
    crate::set_tcp_keepalive(&stream);
    let io_dur = Duration::from_millis(UPSTREAM_IO_TIMEOUT_MS);
    let _ = stream.set_read_timeout(Some(io_dur));
    let _ = stream.set_write_timeout(Some(io_dur));

    let mut req_head = format!(
        "POST {path_and_query} HTTP/1.1\r\nHost: {host_port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
        body.len()
    );
    if let Some(tok) = bearer_token {
        if !tok.is_empty() {
            req_head.push_str(&format!("Authorization: Bearer {tok}\r\n"));
        }
    }
    if let Some(acc) = extra_accept {
        req_head.push_str(&format!("Accept: {acc}\r\n"));
    }
    req_head.push_str("\r\n");
    stream
        .write_all(req_head.as_bytes())
        .map_err(|e| format!("upstream_write_head_failed:{e}"))?;
    if !body.is_empty() {
        stream
            .write_all(body)
            .map_err(|e| format!("upstream_write_body_failed:{e}"))?;
    }
    stream.flush().map_err(|e| format!("upstream_flush_failed:{e}"))?;

    let mut reader = BufReader::new(stream);
    let mut status_line = String::new();
    let sn = reader
        .read_line(&mut status_line)
        .map_err(|e| format!("upstream_read_status_failed:{e}"))?;
    if sn == 0 {
        return Err("upstream_empty_response".to_string());
    }
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| format!("upstream_invalid_status:{status_line}"))?;

    let mut content_type = "application/octet-stream".to_string();
    let mut receipt_hdr: Option<String> = None;
    let mut content_length: Option<usize> = None;
    let mut is_chunked = false;
    loop {
        let mut line = String::new();
        let hn = reader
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
            let kl = k.trim().to_ascii_lowercase();
            let vv = v.trim();
            match kl.as_str() {
                "content-type" => content_type = vv.to_string(),
                "x-opl-tts-receipt" => receipt_hdr = Some(vv.to_string()),
                "content-length" => content_length = vv.parse::<usize>().ok(),
                "transfer-encoding" if vv.to_ascii_lowercase().contains("chunked") => is_chunked = true,
                _ => {}
            }
        }
    }

    let resp_body = if is_chunked {
        read_chunked_body(&mut reader, 256 * 1024 * 1024)?
    } else if let Some(cl) = content_length {
        let mut buf = vec![0u8; cl];
        if cl > 0 {
            reader
                .read_exact(&mut buf)
                .map_err(|e| format!("upstream_read_body_failed:{e}"))?;
        }
        buf
    } else {
        let mut buf = Vec::new();
        reader
            .read_to_end(&mut buf)
            .map_err(|e| format!("upstream_read_eof_failed:{e}"))?;
        buf
    };

    Ok(UpstreamResponse {
        status,
        content_type,
        receipt_hdr,
        body: resp_body,
    })
}

fn handle_connection(
    mut stream: TcpStream,
    ctx: &RuntimeContext,
    has_custom_state_root: bool,
    listen_addr: &str,
    active_requests: &AtomicUsize,
) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(300)));

    let req = match read_http_request(&mut stream) {
        Ok(r) => r,
        Err(e) if e == "empty_connection" => return,
        Err(e) => {
            write_json_response(&mut stream, 400, &json!({"ok": false, "error": e}));
            return;
        }
    };

    match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/healthz") => {
            let shared_cnt = gpu_arbiter::count_active_shared_tts_leases(ctx);
            write_json_response(
                &mut stream,
                200,
                &json!({
                    "ok": true,
                    "engine": "opl-fleet-gateway",
                    "version": GATEWAY_VERSION,
                    "listen": listen_addr,
                    "active_requests": active_requests.load(Ordering::Relaxed),
                    "active_shared_tts_leases": shared_cnt,
                }),
            );
        }
        ("GET", "/v1/status") => match gpu_arbiter::build_gateway_status_payload(ctx, has_custom_state_root) {
            Ok(doc) => write_json_response(&mut stream, 200, &doc),
            Err(DispatchOutcome::FleetErr(msg)) => {
                write_json_response(&mut stream, 500, &json!({"ok": false, "error": msg}))
            }
            Err(DispatchOutcome::Fallback) => {
                write_json_response(&mut stream, 503, &json!({"ok": false, "error": "status_unavailable"}))
            }
        },
        ("POST", "/v1/route") => {
            let body_json: Value = match serde_json::from_slice(&req.body) {
                Ok(v) => v,
                Err(e) => {
                    write_json_response(&mut stream, 400, &json!({"ok": false, "error": format!("invalid_json:{e}")}));
                    return;
                }
            };
            match gpu_arbiter::route_capability_payload(ctx, has_custom_state_root, &body_json) {
                Ok(doc) => {
                    let st = if doc.get("ok").and_then(|v| v.as_bool()) == Some(true) {
                        200
                    } else {
                        503
                    };
                    write_json_response(&mut stream, st, &doc);
                }
                Err(DispatchOutcome::FleetErr(msg)) => {
                    write_json_response(&mut stream, 400, &json!({"ok": false, "error": msg}))
                }
                Err(DispatchOutcome::Fallback) => {
                    write_json_response(&mut stream, 503, &json!({"ok": false, "error": "route_unavailable"}))
                }
            }
        }
        ("POST", "/v1/tts/synthesize-shard") | ("POST", "/synthesize-shard") => {
            let (capability, backend, track, cohort, priority, allow_mps_fallback, wait_sec) =
                infer_tts_routing_intent(&req.headers, &req.body);
            let fwd_path = if req.query.is_empty() {
                "/synthesize-shard".to_string()
            } else {
                format!("/synthesize-shard?{}", req.query)
            };

            let acq_res = gpu_arbiter::acquire_for_gateway(
                ctx,
                has_custom_state_root,
                &capability,
                backend.as_deref(),
                &track,
                cohort.as_deref(),
                priority,
                wait_sec,
            );

            let (endpoint, routed_node_label, _guard) = match acq_res {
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
                    let guard = LeaseGuard::from_acquire_body(ctx, has_custom_state_root, &payload.body);
                    (ep, label, guard)
                }
                Ok(payload) => {
                    if allow_mps_fallback {
                        (gpu_arbiter::resolve_local_mps_tts_url(), "ws-m5-mps".to_string(), None)
                    } else {
                        let st = payload.body.get("code").and_then(|v| v.as_u64()).unwrap_or(503) as u16;
                        write_json_response(&mut stream, st.max(400), &payload.body);
                        return;
                    }
                }
                Err(DispatchOutcome::FleetErr(msg)) => {
                    if allow_mps_fallback {
                        (gpu_arbiter::resolve_local_mps_tts_url(), "ws-m5-mps".to_string(), None)
                    } else {
                        write_json_response(&mut stream, 503, &json!({"ok": false, "error": msg}));
                        return;
                    }
                }
                Err(DispatchOutcome::Fallback) => {
                    if allow_mps_fallback {
                        (gpu_arbiter::resolve_local_mps_tts_url(), "ws-m5-mps".to_string(), None)
                    } else {
                        write_json_response(&mut stream, 503, &json!({"ok": false, "error": "no_tts_capacity"}));
                        return;
                    }
                }
            };

            let caller_auth = req
                .headers
                .get("authorization")
                .and_then(|s| s.strip_prefix("Bearer ").or_else(|| s.strip_prefix("bearer ")))
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let bearer = caller_auth.or_else(|| gpu_arbiter::resolve_tts_bearer_token_for_gateway(&ctx.home));
            let accept_hdr = req.headers.get("accept").map(|s| s.as_str());

            match forward_raw_post(&endpoint, &fwd_path, &req.body, bearer.as_deref(), accept_hdr) {
                Ok(up) => {
                    let mut out_hdrs: Vec<(&str, &str)> = vec![("X-Opl-Routed-Node", routed_node_label.as_str())];
                    if let Some(ref rcpt) = up.receipt_hdr {
                        out_hdrs.push(("X-Opl-Tts-Receipt", rcpt.as_str()));
                    }
                    write_http_response(&mut stream, up.status, &up.content_type, &out_hdrs, &up.body);
                }
                Err(e) => {
                    write_json_response(
                        &mut stream,
                        502,
                        &json!({
                            "ok": false,
                            "error": e,
                            "routed_node": routed_node_label,
                            "target_endpoint": endpoint,
                        }),
                    );
                }
            }
        }
        _ => {
            write_json_response(
                &mut stream,
                404,
                &json!({"ok": false, "error": "not_found", "path": req.target}),
            );
        }
    }
}

pub fn run_gateway_server(
    ctx: &RuntimeContext,
    has_custom_state_root: bool,
    listen: &str,
    max_threads: usize,
) -> Result<(), DispatchOutcome> {
    let eff_listen = if listen.trim().is_empty() {
        DEFAULT_LISTEN
    } else {
        listen.trim()
    };
    let eff_max = max_threads.clamp(4, 256).max(if max_threads == 0 { DEFAULT_MAX_THREADS } else { 4 });
    let listener = TcpListener::bind(eff_listen)
        .map_err(|e| DispatchOutcome::FleetErr(format!("gateway_bind_failed:{eff_listen}:{e}")))?;
    let actual_addr = listener
        .local_addr()
        .map(|a| a.to_string())
        .unwrap_or_else(|_| eff_listen.to_string());
    eprintln!("[opl-fleet-gateway {GATEWAY_VERSION}] listening on {actual_addr} (max_threads={eff_max})");
    let stop = Arc::new(AtomicBool::new(false));
    serve_listener(listener, ctx.clone(), has_custom_state_root, actual_addr, eff_max, stop);
    Ok(())
}

pub(crate) fn serve_listener(
    listener: TcpListener,
    ctx: RuntimeContext,
    has_custom_state_root: bool,
    actual_addr: String,
    max_threads: usize,
    stop: Arc<AtomicBool>,
) {
    let inflight_state = Arc::new((Mutex::new(0usize), Condvar::new()));
    let active_requests = Arc::new(AtomicUsize::new(0));
    let _ = listener.set_nonblocking(false);

    for incoming in listener.incoming() {
        if stop.load(Ordering::Relaxed) {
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
        let ctx_c = ctx.clone();
        let addr_c = actual_addr.clone();
        let act_c = Arc::clone(&active_requests);
        thread::spawn(move || {
            let _permit = permit;
            act_c.fetch_add(1, Ordering::Relaxed);
            handle_connection(stream, &ctx_c, has_custom_state_root, &addr_c, &act_c);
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
        let (cap2, be2, tr2, _, prio2, mps2, _) = infer_tts_routing_intent(&h, br#"{"language":"zh"}"#);
        assert_eq!(cap2, "tts.zh");
        assert_eq!(be2.as_deref(), Some("breeze_tts_2"));
        assert_eq!(tr2, "realtime");
        assert_eq!(prio2, 850);
        assert!(mps2);
    }

    #[test]
    fn forward_raw_post_preserves_tar_and_receipt_header() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen_auth = Arc::new(Mutex::new(String::new()));
        let seen_auth_c = Arc::clone(&seen_auth);
        let srv = thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let req = read_http_request(&mut s).unwrap();
            *seen_auth_c.lock().unwrap() = req.headers.get("authorization").cloned().unwrap_or_default();
            let tar_bytes = b"MOCKTAR\x00\x01\x02";
            write_http_response(
                &mut s,
                200,
                "application/x-tar",
                &[("X-Opl-Tts-Receipt", "{\"ok\":true}")],
                tar_bytes,
            );
        });
        let up = forward_raw_post(
            &format!("http://127.0.0.1:{port}"),
            "/synthesize-shard?format=tar",
            br#"{"beats":[]}"#,
            Some("secret-tok"),
            Some("application/x-tar"),
        )
        .unwrap();
        srv.join().unwrap();
        assert_eq!(up.status, 200);
        assert_eq!(up.content_type, "application/x-tar");
        assert_eq!(up.receipt_hdr.as_deref(), Some("{\"ok\":true}"));
        assert_eq!(up.body, b"MOCKTAR\x00\x01\x02");
        assert_eq!(*seen_auth.lock().unwrap(), "Bearer secret-tok");
    }
}
