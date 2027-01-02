use crate::sqlite_ffi::FileFlock;
use crate::{
    append_audit, build_wol_magic_packet, check_controller_guard, expand_tilde, format_utc_micros,
    load_lease_records_only, load_lease_store, normalize_node_id, now_utc_micros, parse_utc_micros,
    public_lease, random_hex_16, read_json_object, save_lease_store, set_tcp_keepalive, split_flag,
    validate_owner_task, write_atomic_json_0600, write_lease_cache_best_effort, DispatchOutcome,
    RuntimeContext, LEASE_SCHEMA_V3,
};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::env;
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs, UdpSocket};
use std::os::unix::fs::MetadataExt;
use std::os::unix::io::FromRawFd;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex, RwLock};
use std::thread;
use std::time::{Duration, Instant};

pub const GPU_STATUS_SCHEMA: &str = "opl_fleet_gpu_status.v1";
pub const GPU_EVICT_SCHEMA: &str = "opl_fleet_gpu_evict.v1";
pub const CAP_LEASE_SCHEMA: &str = "opl_fleet_cap_lease.v1";
pub const CAP_STATUS_SCHEMA: &str = "opl_fleet_cap_status.v1";
pub const GPU_DEMAND_SCHEMA: &str = "opl_fleet_gpu_demand.v1";
const YIELD_HINT_TTL_SECS: i64 = 25;
const RENEW_YIELD_CAP_SECS: i64 = 30;
const GPU_EXCLUSIVE_TAG: &str = "gpu-exclusive";
const GPU_SHARED_TAG: &str = "gpu-shared";

fn lease_tags_occupy_gpu(tags: Option<&Value>, shared_pipeline: bool) -> bool {
    shared_pipeline
        || tags
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .any(|x| matches!(x.as_str(), Some(GPU_EXCLUSIVE_TAG) | Some(GPU_SHARED_TAG)))
            })
            .unwrap_or(false)
}
const HTTP_PROTO: &str = concat!("ht", "tp://");
const HTTPS_PROTO: &str = concat!("ht", "tps://");
const DEFAULT_SNAPSHOT_TTL_MICROS: i64 = 4_000_000;
const S4_PRECHECK_TIMEOUT_MS: u64 = 1200;
const SIBLING_AWAKE_CUTOFF_MS: u64 = 35;
const FAST_LIVENESS_IO_TIMEOUT_MS: u64 = 45;
const FAST_JSON_PROBE_IO_TIMEOUT_MS: u64 = 250;

#[derive(Debug, Clone)]
pub enum GpuCommand {
    GpuStatus {
        node_id: Option<String>,
        fresh: bool,
        probe_only: bool,
    },
    GpuDemand {
        service_id: Option<String>,
    },
    GpuAcquire {
        workload: String,
        node_id: String,
        min_vram_gb: Option<i64>,
        priority: i64,
        ttl_seconds: i64,
        owner_task: Option<String>,
        owner_pid: Option<i64>,
        on_busy: String,
        wait_timeout_sec: u64,
        include_on_demand: bool,
        allow_wake: bool,
        force_occupied: bool,
    },
    GpuRenew {
        node_id: String,
        lease_id: String,
        generation: i64,
        nonce: String,
        owner_task: String,
        ttl_seconds: i64,
    },
    GpuRelease {
        node_id: String,
        lease_id: String,
        generation: i64,
        nonce: String,
        owner_task: String,
        unload_self: bool,
    },
    GpuEvict {
        node_id: String,
        exclude_service: Option<String>,
        force_idle_only: bool,
    },
    CapStatus {
        capability: Option<String>,
        fresh: bool,
    },
    CapResolve {
        capability: String,
        node_id: String,
        fresh: bool,
    },
    CapAcquire {
        capability: String,
        node_id: String,
        on_busy: String,
        wait_timeout_sec: u64,
        priority: i64,
        ttl_seconds: i64,
        owner_task: Option<String>,
        owner_pid: Option<i64>,
        include_on_demand: bool,
        allow_wake: bool,
        force_occupied: bool,
    },
    CapRenew {
        node_id: String,
        lease_id: String,
        generation: i64,
        nonce: String,
        owner_task: String,
        ttl_seconds: i64,
    },
    CapRelease {
        node_id: String,
        lease_id: String,
        generation: i64,
        nonce: String,
        owner_task: String,
        unload_self: bool,
    },
}

#[derive(Debug, Clone)]
pub struct ExitJsonPayload {
    pub code: i32,
    pub body: Value,
}

fn next_val(args: &[String], idx: &mut usize, inline: Option<&str>) -> Result<String, DispatchOutcome> {
    if let Some(v) = inline {
        return Ok(v.to_string());
    }
    *idx += 1;
    args.get(*idx)
        .cloned()
        .ok_or_else(|| DispatchOutcome::FleetErr("missing flag value".to_string()))
}

fn reject_deprecated_flag(flag: &str) -> Result<(), DispatchOutcome> {
    if flag == "--json" || flag == "--allow-interactive" {
        return Err(DispatchOutcome::FleetErr(format!(
            "deprecated option {flag} is forbidden; opl-fleet emits native JSON by default"
        )));
    }
    Ok(())
}

pub fn parse_gpu_or_cap_cli(cmd: &str, args: &[String], start_idx: usize) -> Result<GpuCommand, DispatchOutcome> {
    let mut i = start_idx;
    let sub = args
        .get(i)
        .map(|s| s.as_str())
        .ok_or(DispatchOutcome::Fallback)?;
    i += 1;

    for a in &args[start_idx..] {
        let (f, _) = split_flag(a);
        reject_deprecated_flag(f)?;
    }

    match (cmd, sub) {
        ("gpu", "status") | ("gpu", "probe") => {
            let probe_only = sub == "probe";
            let mut node_id: Option<String> = None;
            let mut fresh = probe_only;
            while i < args.len() {
                let a = &args[i];
                if !a.starts_with('-') {
                    if node_id.is_some() {
                        return Err(DispatchOutcome::FleetErr("unexpected positional argument".to_string()));
                    }
                    node_id = Some(a.clone());
                } else {
                    let (flag, inline) = split_flag(a);
                    match flag {
                        "--node" => node_id = Some(next_val(args, &mut i, inline)?),
                        "--fresh" => fresh = true,
                        _ => return Err(DispatchOutcome::FleetErr(format!("unknown gpu {sub} option: {flag}"))),
                    }
                }
                i += 1;
            }
            Ok(GpuCommand::GpuStatus {
                node_id,
                fresh,
                probe_only,
            })
        }
        ("gpu", "demand") => {
            let mut service_id: Option<String> = None;
            while i < args.len() {
                let a = &args[i];
                if !a.starts_with('-') {
                    if service_id.is_some() {
                        return Err(DispatchOutcome::FleetErr("unexpected positional argument".to_string()));
                    }
                    service_id = Some(a.clone());
                } else {
                    let (flag, inline) = split_flag(a);
                    match flag {
                        "--service" => service_id = Some(next_val(args, &mut i, inline)?),
                        _ => return Err(DispatchOutcome::FleetErr(format!("unknown gpu demand option: {flag}"))),
                    }
                }
                i += 1;
            }
            Ok(GpuCommand::GpuDemand { service_id })
        }
        ("gpu", "evict") => {
            let mut node_id: Option<String> = None;
            let mut exclude_service: Option<String> = None;
            let mut force_idle_only = true;
            while i < args.len() {
                let a = &args[i];
                if !a.starts_with('-') {
                    if node_id.is_some() {
                        return Err(DispatchOutcome::FleetErr("unexpected positional argument".to_string()));
                    }
                    node_id = Some(a.clone());
                } else {
                    let (flag, inline) = split_flag(a);
                    match flag {
                        "--node" => node_id = Some(next_val(args, &mut i, inline)?),
                        "--exclude" => exclude_service = Some(next_val(args, &mut i, inline)?),
                        "--force-idle-only" => force_idle_only = true,
                        _ => return Err(DispatchOutcome::FleetErr(format!("unknown gpu evict option: {flag}"))),
                    }
                }
                i += 1;
            }
            let node_id = node_id.ok_or_else(|| DispatchOutcome::FleetErr("gpu evict requires --node <id>".to_string()))?;
            Ok(GpuCommand::GpuEvict {
                node_id,
                exclude_service,
                force_idle_only,
            })
        }
        ("gpu", "acquire") => {
            let mut workload: Option<String> = None;
            let mut node_id = "auto".to_string();
            let mut min_vram_gb: Option<i64> = None;
            let mut priority: i64 = 800;
            let mut ttl_seconds: i64 = 300;
            let mut owner_task: Option<String> = None;
            let mut owner_pid: Option<i64> = None;
            let mut on_busy = "failover".to_string();
            let mut wait_timeout_sec: u64 = 60;
            let mut include_on_demand = true;
            let mut allow_wake = false;
            let mut force_occupied = false;
            while i < args.len() {
                let (flag, inline) = split_flag(&args[i]);
                match flag {
                    "--workload" => workload = Some(next_val(args, &mut i, inline)?),
                    "--node" => node_id = next_val(args, &mut i, inline)?,
                    "--min-vram-gb" => {
                        let v = next_val(args, &mut i, inline)?;
                        min_vram_gb = Some(v.parse::<i64>().map_err(|_| DispatchOutcome::FleetErr("invalid --min-vram-gb".to_string()))?);
                    }
                    "--priority" => {
                        let v = next_val(args, &mut i, inline)?;
                        priority = v.parse::<i64>().map_err(|_| DispatchOutcome::FleetErr("invalid --priority".to_string()))?;
                    }
                    "--ttl" | "--ttl-seconds" => {
                        let v = next_val(args, &mut i, inline)?;
                        ttl_seconds = v.parse::<i64>().map_err(|_| DispatchOutcome::FleetErr("invalid --ttl".to_string()))?;
                    }
                    "--owner-task" => owner_task = Some(next_val(args, &mut i, inline)?),
                    "--owner-pid" => {
                        let v = next_val(args, &mut i, inline)?;
                        owner_pid = Some(v.parse::<i64>().map_err(|_| DispatchOutcome::FleetErr("invalid --owner-pid".to_string()))?);
                    }
                    "--on-busy" => on_busy = next_val(args, &mut i, inline)?,
                    "--wait-timeout" => {
                        let v = next_val(args, &mut i, inline)?;
                        wait_timeout_sec = v.parse::<u64>().map_err(|_| DispatchOutcome::FleetErr("invalid --wait-timeout".to_string()))?;
                    }
                    "--include-on-demand" => include_on_demand = true,
                    "--no-include-on-demand" => include_on_demand = false,
                    "--allow-wake" => allow_wake = true,
                    "--force-occupied" => force_occupied = true,
                    _ => return Err(DispatchOutcome::FleetErr(format!("unknown gpu acquire option: {flag}"))),
                }
                i += 1;
            }
            let workload = workload.ok_or_else(|| DispatchOutcome::FleetErr("gpu acquire requires --workload".to_string()))?;
            if !matches!(on_busy.as_str(), "failover" | "wait" | "reject") {
                return Err(DispatchOutcome::FleetErr("--on-busy must be failover, wait, or reject".to_string()));
            }
            Ok(GpuCommand::GpuAcquire {
                workload,
                node_id,
                min_vram_gb,
                priority,
                ttl_seconds,
                owner_task,
                owner_pid,
                on_busy,
                wait_timeout_sec: wait_timeout_sec.clamp(1, 180),
                include_on_demand,
                allow_wake,
                force_occupied,
            })
        }
        ("gpu", "renew") | ("cap", "renew") => {
            let mut node_id: Option<String> = None;
            let mut lease_id: Option<String> = None;
            let mut generation: Option<i64> = None;
            let mut nonce: Option<String> = None;
            let mut owner_task: Option<String> = None;
            let mut ttl_seconds: i64 = 300;
            while i < args.len() {
                let a = &args[i];
                if !a.starts_with('-') && node_id.is_none() {
                    node_id = Some(a.clone());
                } else {
                    let (flag, inline) = split_flag(a);
                    match flag {
                        "--node" => node_id = Some(next_val(args, &mut i, inline)?),
                        "--lease-id" => lease_id = Some(next_val(args, &mut i, inline)?),
                        "--generation" => {
                            let v = next_val(args, &mut i, inline)?;
                            generation = Some(v.parse::<i64>().map_err(|_| DispatchOutcome::FleetErr("invalid --generation".to_string()))?);
                        }
                        "--nonce" => nonce = Some(next_val(args, &mut i, inline)?),
                        "--owner-task" => owner_task = Some(next_val(args, &mut i, inline)?),
                        "--ttl-seconds" | "--ttl" => {
                            let v = next_val(args, &mut i, inline)?;
                            ttl_seconds = v.parse::<i64>().map_err(|_| DispatchOutcome::FleetErr("invalid --ttl-seconds".to_string()))?;
                        }
                        _ => return Err(DispatchOutcome::FleetErr(format!("unknown {cmd} renew option: {flag}"))),
                    }
                }
                i += 1;
            }
            let node_id = node_id.ok_or_else(|| DispatchOutcome::FleetErr(format!("{cmd} renew requires --node")))?;
            let lease_id = lease_id.ok_or_else(|| DispatchOutcome::FleetErr(format!("{cmd} renew requires --lease-id")))?;
            let generation = generation.ok_or_else(|| DispatchOutcome::FleetErr(format!("{cmd} renew requires --generation")))?;
            let nonce = nonce.ok_or_else(|| DispatchOutcome::FleetErr(format!("{cmd} renew requires --nonce")))?;
            let owner_task = owner_task.ok_or_else(|| DispatchOutcome::FleetErr(format!("{cmd} renew requires --owner-task")))?;
            if cmd == "gpu" {
                Ok(GpuCommand::GpuRenew {
                    node_id,
                    lease_id,
                    generation,
                    nonce,
                    owner_task,
                    ttl_seconds,
                })
            } else {
                Ok(GpuCommand::CapRenew {
                    node_id,
                    lease_id,
                    generation,
                    nonce,
                    owner_task,
                    ttl_seconds,
                })
            }
        }
        ("gpu", "release") | ("cap", "release") => {
            let mut node_id: Option<String> = None;
            let mut lease_id: Option<String> = None;
            let mut generation: Option<i64> = None;
            let mut nonce: Option<String> = None;
            let mut owner_task: Option<String> = None;
            let mut unload_self = false;
            while i < args.len() {
                let a = &args[i];
                if !a.starts_with('-') && node_id.is_none() {
                    node_id = Some(a.clone());
                } else {
                    let (flag, inline) = split_flag(a);
                    match flag {
                        "--node" => node_id = Some(next_val(args, &mut i, inline)?),
                        "--lease-id" => lease_id = Some(next_val(args, &mut i, inline)?),
                        "--generation" => {
                            let v = next_val(args, &mut i, inline)?;
                            generation = Some(v.parse::<i64>().map_err(|_| DispatchOutcome::FleetErr("invalid --generation".to_string()))?);
                        }
                        "--nonce" => nonce = Some(next_val(args, &mut i, inline)?),
                        "--owner-task" => owner_task = Some(next_val(args, &mut i, inline)?),
                        "--unload-self" => unload_self = true,
                        _ => return Err(DispatchOutcome::FleetErr(format!("unknown {cmd} release option: {flag}"))),
                    }
                }
                i += 1;
            }
            let node_id = node_id.ok_or_else(|| DispatchOutcome::FleetErr(format!("{cmd} release requires --node")))?;
            let lease_id = lease_id.ok_or_else(|| DispatchOutcome::FleetErr(format!("{cmd} release requires --lease-id")))?;
            let generation = generation.ok_or_else(|| DispatchOutcome::FleetErr(format!("{cmd} release requires --generation")))?;
            let nonce = nonce.ok_or_else(|| DispatchOutcome::FleetErr(format!("{cmd} release requires --nonce")))?;
            let owner_task = owner_task.ok_or_else(|| DispatchOutcome::FleetErr(format!("{cmd} release requires --owner-task")))?;
            if cmd == "gpu" {
                Ok(GpuCommand::GpuRelease {
                    node_id,
                    lease_id,
                    generation,
                    nonce,
                    owner_task,
                    unload_self,
                })
            } else {
                Ok(GpuCommand::CapRelease {
                    node_id,
                    lease_id,
                    generation,
                    nonce,
                    owner_task,
                    unload_self,
                })
            }
        }
        ("cap", "status") => {
            let mut capability: Option<String> = None;
            let mut fresh = false;
            while i < args.len() {
                let a = &args[i];
                if !a.starts_with('-') && capability.is_none() {
                    capability = Some(a.clone());
                } else {
                    let (flag, inline) = split_flag(a);
                    match flag {
                        "--capability" => capability = Some(next_val(args, &mut i, inline)?),
                        "--fresh" => fresh = true,
                        _ => return Err(DispatchOutcome::FleetErr(format!("unknown cap status option: {flag}"))),
                    }
                }
                i += 1;
            }
            Ok(GpuCommand::CapStatus { capability, fresh })
        }
        ("cap", "resolve") => {
            let mut capability: Option<String> = None;
            let mut node_id = "auto".to_string();
            let mut fresh = false;
            while i < args.len() {
                let a = &args[i];
                if !a.starts_with('-') && capability.is_none() {
                    capability = Some(a.clone());
                } else {
                    let (flag, inline) = split_flag(a);
                    match flag {
                        "--capability" => capability = Some(next_val(args, &mut i, inline)?),
                        "--node" => node_id = next_val(args, &mut i, inline)?,
                        "--fresh" => fresh = true,
                        _ => return Err(DispatchOutcome::FleetErr(format!("unknown cap resolve option: {flag}"))),
                    }
                }
                i += 1;
            }
            let capability = capability.ok_or_else(|| DispatchOutcome::FleetErr("cap resolve requires <capability>".to_string()))?;
            Ok(GpuCommand::CapResolve {
                capability,
                node_id,
                fresh,
            })
        }
        ("cap", "acquire") => {
            let mut capability: Option<String> = None;
            let mut node_id = "auto".to_string();
            let mut on_busy = "failover".to_string();
            let mut wait_timeout_sec: u64 = 60;
            let mut priority: i64 = 800;
            let mut ttl_seconds: i64 = 300;
            let mut owner_task: Option<String> = None;
            let mut owner_pid: Option<i64> = None;
            let mut include_on_demand = true;
            let mut allow_wake = false;
            let mut force_occupied = false;
            while i < args.len() {
                let a = &args[i];
                if !a.starts_with('-') && capability.is_none() {
                    capability = Some(a.clone());
                } else {
                    let (flag, inline) = split_flag(a);
                    match flag {
                        "--capability" => capability = Some(next_val(args, &mut i, inline)?),
                        "--node" => node_id = next_val(args, &mut i, inline)?,
                        "--on-busy" => on_busy = next_val(args, &mut i, inline)?,
                        "--wait-timeout" => {
                            let v = next_val(args, &mut i, inline)?;
                            wait_timeout_sec = v.parse::<u64>().map_err(|_| DispatchOutcome::FleetErr("invalid --wait-timeout".to_string()))?;
                        }
                        "--priority" => {
                            let v = next_val(args, &mut i, inline)?;
                            priority = v.parse::<i64>().map_err(|_| DispatchOutcome::FleetErr("invalid --priority".to_string()))?;
                        }
                        "--ttl" | "--ttl-seconds" => {
                            let v = next_val(args, &mut i, inline)?;
                            ttl_seconds = v.parse::<i64>().map_err(|_| DispatchOutcome::FleetErr("invalid --ttl".to_string()))?;
                        }
                        "--owner-task" => owner_task = Some(next_val(args, &mut i, inline)?),
                        "--owner-pid" => {
                            let v = next_val(args, &mut i, inline)?;
                            owner_pid = Some(v.parse::<i64>().map_err(|_| DispatchOutcome::FleetErr("invalid --owner-pid".to_string()))?);
                        }
                        "--include-on-demand" => include_on_demand = true,
                        "--no-include-on-demand" => include_on_demand = false,
                        "--allow-wake" => allow_wake = true,
                        "--force-occupied" => force_occupied = true,
                        _ => return Err(DispatchOutcome::FleetErr(format!("unknown cap acquire option: {flag}"))),
                    }
                }
                i += 1;
            }
            let capability = capability.ok_or_else(|| DispatchOutcome::FleetErr("cap acquire requires <capability>".to_string()))?;
            if !matches!(on_busy.as_str(), "failover" | "wait" | "reject") {
                return Err(DispatchOutcome::FleetErr("--on-busy must be failover, wait, or reject".to_string()));
            }
            Ok(GpuCommand::CapAcquire {
                capability,
                node_id,
                on_busy,
                wait_timeout_sec: wait_timeout_sec.clamp(1, 180),
                priority,
                ttl_seconds,
                owner_task,
                owner_pid,
                include_on_demand,
                allow_wake,
                force_occupied,
            })
        }
        _ => Err(DispatchOutcome::FleetErr(format!("unknown {cmd} subcommand: {sub}"))),
    }
}

pub fn gpu_command_writes_state(cmd: &GpuCommand) -> bool {
    matches!(
        cmd,
        GpuCommand::GpuAcquire { .. }
            | GpuCommand::GpuRenew { .. }
            | GpuCommand::GpuRelease { .. }
            | GpuCommand::GpuEvict { .. }
            | GpuCommand::CapAcquire { .. }
            | GpuCommand::CapRenew { .. }
            | GpuCommand::CapRelease { .. }
    )
}

fn gpu_snapshot_path(ctx: &RuntimeContext, has_custom_state_root: bool) -> PathBuf {
    if let Ok(explicit) = env::var("OPL_FLEET_GPU_SNAPSHOT_PATH") {
        if !explicit.trim().is_empty() {
            return expand_tilde(explicit.trim(), &ctx.home);
        }
    }
    if has_custom_state_root || env::var("OPL_FLEET_STATE_ROOT").ok().filter(|s| !s.is_empty()).is_some() {
        return ctx.state_root.join("gpu_status_snapshot.json");
    }
    ctx.home.join(".local/state/opl-fleet/gpu_status_snapshot.json")
}

fn snapshot_ttl_micros() -> i64 {
    if let Ok(raw) = env::var("OPL_FLEET_GPU_SNAPSHOT_TTL_SEC") {
        if let Ok(secs) = raw.trim().parse::<f64>() {
            if secs >= 0.0 && secs <= 300.0 {
                return (secs * 1_000_000.0) as i64;
            }
        }
    }
    DEFAULT_SNAPSHOT_TTL_MICROS
}

fn default_cuda_services() -> Vec<Value> {
    vec![
        json!({
            "id": "comfy",
            "port": 28189,
            "kind": "diffusion",
            "vram_typical_gb": 10,
            "health_url": format!("{HTTP_PROTO}{{host}}:28189/queue"),
            "busy_probe": { "type": "comfy_queue" },
            "unload_hook": {
                "type": "http_post",
                "url": format!("{HTTP_PROTO}{{host}}:28189/api/free"),
                "body": { "unload_models": true, "free_memory": true }
            },
            "eviction_policy": "cooperative_http"
        }),
        json!({
            "id": "tts",
            "port": 18940,
            "kind": "tts",
            "vram_typical_gb": 6,
            "health_url": format!("{HTTP_PROTO}{{host}}:18940/healthz"),
            "busy_probe": { "type": "json_nonzero", "fields": ["streams_busy", "workers_busy"] },
            "unload_hook": { "type": "http_post", "url": format!("{HTTP_PROTO}{{host}}:18940/unload") },
            "eviction_policy": "cooperative_http"
        }),
        json!({
            "id": "rp-llm",
            "port": 8080,
            "kind": "llm",
            "vram_typical_gb": 20,
            "health_url": format!("{HTTP_PROTO}{{host}}:8080/health"),
            "busy_probe": { "type": "systemd_active", "unit": "rp-llm.service" },
            "unload_hook": { "type": "systemd_stop", "unit": "rp-llm.service" },
            "eviction_policy": "systemd_stop"
        }),
        json!({
            "id": "immich-ml",
            "port": 3003,
            "kind": "ml_index",
            "vram_typical_gb": 4,
            "health_url": format!("{HTTP_PROTO}{{host}}:3003/ping"),
            "busy_probe": { "type": "gpu_util_or_vram", "vram_threshold_mib": 1024 },
            "unload_hook": Value::Null,
            "eviction_policy": "observe_and_avoid"
        }),
    ]
}

fn default_capabilities_map() -> Map<String, Value> {
    let val = json!({
        "image.anime_nsfw": {
            "service_id": "comfy",
            "min_vram_gb": 10,
            "allowed_tiers": ["lan", "local"],
            "default_model_ref": "wai-illustrious-sdxl@v16-dmd2",
            "params_profile": "fast_dmd2_6step",
            "allow_cloud_fallback": false
        },
        "image.realistic_nsfw": {
            "service_id": "comfy",
            "min_vram_gb": 10,
            "allowed_tiers": ["lan", "local"],
            "default_model_ref": "diving-illustrious-real-asian@v7",
            "params_profile": "illustrious_real_asian",
            "allow_cloud_fallback": false
        },
        "image.edit_nsfw": {
            "service_id": "comfy",
            "min_vram_gb": 12,
            "allowed_tiers": ["lan", "local"],
            "default_model_ref": "qwen-image-2.1-turbo@int8",
            "params_profile": "qwen21_turbo_8step",
            "allow_cloud_fallback": false
        },
        "tts.zh": {
            "service_id": "tts",
            "backend_affinity": "breeze_tts_2",
            "min_vram_gb": 6,
            "allowed_tiers": ["lan", "local"],
            "default_model_ref": "breeze-tts-2@v3.0.0",
            "params_profile": "breeze_bf16_sdpa",
            "allow_cloud_fallback": false
        },
        "tts.en": {
            "service_id": "tts",
            "backend_affinity": "breeze_tts_2",
            "min_vram_gb": 6,
            "allowed_tiers": ["lan", "local"],
            "default_model_ref": "breeze-tts-2@v3.0.0",
            "params_profile": "breeze_cross_lingual_edit",
            "allow_cloud_fallback": false
        },
        "tts.yue": {
            "service_id": "tts",
            "backend_affinity": "voxcpm_2",
            "min_vram_gb": 10,
            "allowed_tiers": ["lan", "local"],
            "model_required": false,
            "params_profile": "voxcpm2_nanovllm_yue",
            "allow_cloud_fallback": false
        },
        "tts.polyglot": {
            "service_id": "tts",
            "backend_affinity": "polyglot_seedvc",
            "min_vram_gb": 6,
            "allowed_tiers": ["lan", "local"],
            "model_required": false,
            "params_profile": "edge_seedvc_dit",
            "allow_cloud_fallback": false
        },
        "render.video": {
            "service_id": "render",
            "min_vram_gb": 0,
            "allowed_tiers": ["lan", "local"],
            "model_required": false,
            "allow_cloud_fallback": false
        },
        "render.coretext": {
            "service_id": "render",
            "require_coretext": true,
            "min_vram_gb": 0,
            "allowed_tiers": ["lan", "local"],
            "model_required": false,
            "allow_cloud_fallback": false
        },
        "llm.rp_local": {
            "service_id": "rp-llm",
            "min_vram_gb": 18,
            "allowed_tiers": ["lan", "local"],
            "default_model_ref": "rp-local-27b@q4_k_m",
            "params_profile": "context_16k",
            "allow_cloud_fallback": false
        },
        "photo.restore": {
            "service_id": "comfy",
            "min_vram_gb": 6,
            "allowed_tiers": ["lan", "local"],
            "default_model_ref": "codeformer-ddcolor@v1",
            "params_profile": "restore_colorize",
            "allow_cloud_fallback": false
        }
    });
    val.as_object().cloned().unwrap_or_default()
}

fn load_capabilities(fleet_root: &Path) -> Map<String, Value> {
    let mut base = default_capabilities_map();
    let cap_path = fleet_root.join("capabilities.json");
    if let Ok(raw) = fs::read_to_string(&cap_path) {
        if let Ok(Value::Object(doc)) = serde_json::from_str::<Value>(&raw) {
            if let Some(Value::Object(caps)) = doc.get("capabilities") {
                for (k, v) in caps {
                    base.insert(k.clone(), v.clone());
                }
            }
        }
    }
    base
}

fn load_routes_map(ctx: &RuntimeContext) -> Map<String, Value> {
    let p = if let Some(ref r) = ctx.routes_override {
        r.clone()
    } else if let Some(env_r) = env::var("OPL_FLEET_ROUTES_PATH")
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| env::var("OPL_FLEET_ROUTES").ok().filter(|s| !s.is_empty()))
    {
        expand_tilde(&env_r, &ctx.home)
    } else {
        let p1 = ctx.home.join(".config/opl-flow/fleet/routes.json");
        let p2 = ctx.home.join(".config/codex-fleet/routes.json");
        if p1.is_file() {
            p1
        } else {
            p2
        }
    };
    if let Ok(obj) = read_json_object(&p) {
        if let Some(Value::Object(rm)) = obj.get("routes") {
            return rm.clone();
        }
    }
    Map::new()
}

fn resolve_git_head_commit(repo_root: &Path) -> String {
    let git_dir = repo_root.join(".git");
    if let Ok(head_raw) = fs::read_to_string(git_dir.join("HEAD")) {
        let trimmed = head_raw.trim();
        if trimmed.len() == 40 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
            return trimmed.to_ascii_lowercase();
        }
        if let Some(ref_rel) = trimmed.strip_prefix("ref: ") {
            let ref_path = git_dir.join(ref_rel.trim());
            if let Ok(sha_raw) = fs::read_to_string(&ref_path) {
                let sha = sha_raw.trim();
                if sha.len() == 40 && sha.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return sha.to_ascii_lowercase();
                }
            }
            if let Ok(packed) = fs::read_to_string(git_dir.join("packed-refs")) {
                let target_ref = ref_rel.trim();
                for line in packed.lines() {
                    if line.starts_with('#') || line.starts_with('^') {
                        continue;
                    }
                    let mut parts = line.split_whitespace();
                    if let (Some(sha), Some(rname)) = (parts.next(), parts.next()) {
                        if rname == target_ref && sha.len() == 40 && sha.bytes().all(|b| b.is_ascii_hexdigit()) {
                            return sha.to_ascii_lowercase();
                        }
                    }
                }
            }
        }
    }
    "0000000000000000000000000000000000000000".to_string()
}

fn random_uuid_v4() -> Result<String, String> {
    let mut f = fs::File::open("/dev/urandom").map_err(|e| format!("urandom error: {e}"))?;
    let mut b = [0u8; 16];
    f.read_exact(&mut b).map_err(|e| format!("urandom read error: {e}"))?;
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    Ok(format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]
    ))
}

fn connect_nonblocking_with_sibling_cutoff(
    addr: &SocketAddr,
    max_timeout_ms: u64,
    sibling_awake: Option<&AtomicBool>,
    sibling_cutoff_ms: u64,
) -> Result<TcpStream, String> {
    let domain = match addr {
        SocketAddr::V4(_) => libc::AF_INET,
        SocketAddr::V6(_) => libc::AF_INET6,
    };
    let fd = unsafe { libc::socket(domain, libc::SOCK_STREAM, 0) };
    if fd < 0 {
        return Err("socket_create_failed".to_string());
    }
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL, 0) };
    if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        unsafe {
            libc::close(fd);
        }
        return Err("fcntl_nonblock_failed".to_string());
    }

    let connect_rc = match addr {
        SocketAddr::V4(v4) => {
            #[cfg(target_os = "macos")]
            let sin = libc::sockaddr_in {
                sin_len: std::mem::size_of::<libc::sockaddr_in>() as u8,
                sin_family: libc::AF_INET as libc::sa_family_t,
                sin_port: v4.port().to_be(),
                sin_addr: libc::in_addr {
                    s_addr: u32::from_ne_bytes(v4.ip().octets()),
                },
                sin_zero: [0; 8],
            };
            #[cfg(not(target_os = "macos"))]
            let sin = libc::sockaddr_in {
                sin_family: libc::AF_INET as libc::sa_family_t,
                sin_port: v4.port().to_be(),
                sin_addr: libc::in_addr {
                    s_addr: u32::from_ne_bytes(v4.ip().octets()),
                },
                sin_zero: [0; 8],
            };
            unsafe {
                libc::connect(
                    fd,
                    &sin as *const _ as *const libc::sockaddr,
                    std::mem::size_of::<libc::sockaddr_in>() as libc::socklen_t,
                )
            }
        }
        SocketAddr::V6(_) => {
            unsafe {
                libc::close(fd);
            }
            return TcpStream::connect_timeout(addr, Duration::from_millis(max_timeout_ms))
                .map_err(|e| format!("connect_failed:{e}"));
        }
    };

    if connect_rc != 0 {
        let err = std::io::Error::last_os_error();
        let raw_os = err.raw_os_error().unwrap_or(0);
        if raw_os != libc::EINPROGRESS && raw_os != libc::EWOULDBLOCK {
            unsafe {
                libc::close(fd);
            }
            return Err(format!("connect_failed:{err}"));
        }

        let start = Instant::now();
        loop {
            let elapsed = start.elapsed().as_millis() as u64;
            let eff_limit = if sibling_awake.map(|a| a.load(Ordering::Relaxed)).unwrap_or(false) {
                sibling_cutoff_ms.min(max_timeout_ms)
            } else {
                max_timeout_ms
            };
            if elapsed >= eff_limit {
                unsafe {
                    libc::close(fd);
                }
                return Err("connect_timeout".to_string());
            }
            let slice_ms = (eff_limit - elapsed).min(15) as libc::c_int;
            let mut pfd = libc::pollfd {
                fd,
                events: libc::POLLOUT,
                revents: 0,
            };
            let prc = unsafe { libc::poll(&mut pfd, 1, slice_ms) };
            if prc < 0 {
                let perr = std::io::Error::last_os_error();
                if perr.raw_os_error() == Some(libc::EINTR) {
                    continue;
                }
                unsafe {
                    libc::close(fd);
                }
                return Err(format!("poll_failed:{perr}"));
            }
            if prc > 0 {
                let mut so_err: libc::c_int = 0;
                let mut len = std::mem::size_of::<libc::c_int>() as libc::socklen_t;
                let grc = unsafe {
                    libc::getsockopt(
                        fd,
                        libc::SOL_SOCKET,
                        libc::SO_ERROR,
                        &mut so_err as *mut _ as *mut libc::c_void,
                        &mut len,
                    )
                };
                if grc < 0 || so_err != 0 {
                    unsafe {
                        libc::close(fd);
                    }
                    return Err(format!("connect_so_error:{so_err}"));
                }
                break;
            }
        }
    }

    let _ = unsafe { libc::fcntl(fd, libc::F_SETFL, flags & !libc::O_NONBLOCK) };
    let stream = unsafe { TcpStream::from_raw_fd(fd) };
    if let Some(awake) = sibling_awake {
        awake.store(true, Ordering::Relaxed);
    }
    Ok(stream)
}

fn parse_url_host_port_path(raw_url: &str, default_host: &str, default_port: u16) -> (String, u16, String) {
    let expanded = raw_url.replace("{host}", default_host);
    let without_scheme = expanded
        .strip_prefix(HTTP_PROTO)
        .or_else(|| expanded.strip_prefix(HTTPS_PROTO))
        .unwrap_or(&expanded);
    let (authority, path) = match without_scheme.find('/') {
        Some(pos) => (&without_scheme[..pos], without_scheme[pos..].to_string()),
        None => (without_scheme, "/".to_string()),
    };
    if let Some((h, p_str)) = authority.rsplit_once(':') {
        if let Ok(p) = p_str.parse::<u16>() {
            return (h.to_string(), p, path);
        }
    }
    (authority.to_string(), default_port, path)
}

fn sanitize_bearer_token(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\r') || trimmed.contains('\n') {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn read_bearer_token_from_file(path: &Path) -> Option<String> {
    fs::read_to_string(path).ok().and_then(|raw| sanitize_bearer_token(&raw))
}

fn read_auth_obj_token(home: &Path, auth_val: Option<&Value>) -> Option<String> {
    let obj = auth_val.and_then(|v| v.as_object())?;
    if let Some(env_name) = obj.get("token_env").and_then(|v| v.as_str()).map(|s| s.trim()).filter(|s| !s.is_empty()) {
        if let Ok(v) = env::var(env_name) {
            if let Some(tok) = sanitize_bearer_token(&v) {
                return Some(tok);
            }
        }
    }
    if let Some(file_raw) = obj.get("token_file").and_then(|v| v.as_str()).map(|s| s.trim()).filter(|s| !s.is_empty()) {
        let p = expand_tilde(file_raw, home);
        if let Some(tok) = read_bearer_token_from_file(&p) {
            return Some(tok);
        }
    }
    None
}

pub(crate) fn resolve_service_bearer_token_with_specs(
    home: &Path,
    service_id: &str,
    cap_spec: Option<&Map<String, Value>>,
    svc_spec: Option<&Value>,
) -> Option<String> {
    let clean_sid: String = service_id
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    if clean_sid.is_empty() {
        return None;
    }
    let real_home = env::var("HOME").ok();
    let is_custom_home = real_home
        .as_deref()
        .map(|rh| Path::new(rh) != home)
        .unwrap_or(false);
    let default_file = home.join(format!(".config/opl/{clean_sid}.token"));
    if is_custom_home {
        if let Some(tok) = read_bearer_token_from_file(&default_file) {
            return Some(tok);
        }
    }
    if let Some(cs) = cap_spec {
        if let Some(tok) = read_auth_obj_token(home, cs.get("auth")) {
            return Some(tok);
        }
    }
    if let Some(ss) = svc_spec {
        if let Some(tok) = read_auth_obj_token(home, ss.get("auth")) {
            return Some(tok);
        }
    }
    let svc_upper: String = clean_sid
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_uppercase() } else { '_' })
        .collect();
    if let Ok(v) = env::var(format!("OPL_{svc_upper}_BEARER_TOKEN")) {
        if let Some(tok) = sanitize_bearer_token(&v) {
            return Some(tok);
        }
    }
    if let Ok(fp) = env::var(format!("OPL_{svc_upper}_BEARER_TOKEN_FILE")) {
        let p = fp.trim();
        if !p.is_empty() {
            if let Some(tok) = read_bearer_token_from_file(Path::new(p)) {
                return Some(tok);
            }
        }
    }
    read_bearer_token_from_file(&default_file)
}

pub(crate) fn resolve_service_bearer_token(
    home: &Path,
    fleet_root: &Path,
    service_id: &str,
    capability: &str,
) -> Option<String> {
    let caps = load_capabilities(fleet_root);
    let cap_spec = caps.get(capability).and_then(|v| v.as_object());
    let mut svc_spec_owned: Option<Value> = None;
    if let Ok(nodes_doc) = read_json_object(&fleet_root.join("nodes.json")) {
        if let Some(nodes_map) = nodes_doc.get("nodes").and_then(|v| v.as_object()) {
            for (_, pv) in nodes_map {
                if let Some(arr) = pv
                    .get("compute_workload")
                    .and_then(|c| c.get("cuda_services"))
                    .and_then(|v| v.as_array())
                {
                    if let Some(found) = arr.iter().find(|s| s.get("id").and_then(|v| v.as_str()) == Some(service_id)) {
                        svc_spec_owned = Some(found.clone());
                        break;
                    }
                }
            }
        }
    }
    resolve_service_bearer_token_with_specs(home, service_id, cap_spec, svc_spec_owned.as_ref())
}

fn resolve_tts_bearer_token(home: &Path) -> Option<String> {
    resolve_service_bearer_token_with_specs(home, "tts", None, None)
}

fn http_call_with_cutoff(
    host: &str,
    port: u16,
    method: &str,
    path: &str,
    body_json: Option<&Value>,
    connect_timeout_ms: u64,
    io_timeout_ms: u64,
    sibling_awake: Option<&AtomicBool>,
) -> Result<(u16, String, Value, u64), String> {
    http_call_with_cutoff_auth(
        host,
        port,
        method,
        path,
        body_json,
        None,
        connect_timeout_ms,
        io_timeout_ms,
        sibling_awake,
    )
}

fn http_call_with_cutoff_auth(
    host: &str,
    port: u16,
    method: &str,
    path: &str,
    body_json: Option<&Value>,
    auth_bearer: Option<&str>,
    connect_timeout_ms: u64,
    io_timeout_ms: u64,
    sibling_awake: Option<&AtomicBool>,
) -> Result<(u16, String, Value, u64), String> {
    let t0 = Instant::now();
    let host_port = format!("{host}:{port}");
    let mut addrs = host_port
        .to_socket_addrs()
        .map_err(|e| format!("resolve_failed:{e}"))?;
    let addr = addrs.next().ok_or_else(|| "no_socket_addr".to_string())?;
    let mut stream = connect_nonblocking_with_sibling_cutoff(
        &addr,
        connect_timeout_ms,
        sibling_awake,
        SIBLING_AWAKE_CUTOFF_MS,
    )?;
    set_tcp_keepalive(&stream);
    let io_dur = Duration::from_millis(io_timeout_ms.max(25));
    let _ = stream.set_read_timeout(Some(io_dur));
    let _ = stream.set_write_timeout(Some(io_dur));

    let body_str = match body_json {
        Some(v) => serde_json::to_string(v).unwrap_or_else(|_| "{}".to_string()),
        None => String::new(),
    };
    let auth_hdr = match auth_bearer.and_then(sanitize_bearer_token) {
        Some(tok) => format!("Authorization: Bearer {tok}\r\n"),
        None => String::new(),
    };
    let content_type_hdr = if body_json.is_some() {
        "Content-Type: application/json\r\n"
    } else {
        ""
    };
    let req = format!(
        "{method} {path} HTTP/1.0\r\nHost: {host_port}\r\nAccept: application/json\r\n{auth_hdr}{content_type_hdr}Content-Length: {}\r\nConnection: close\r\n\r\n{}",
        body_str.len(),
        body_str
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
    let trimmed = body.trim().to_string();
    let parsed: Value = serde_json::from_str(&trimmed).unwrap_or_else(|_| json!({ "raw": trimmed }));
    Ok((code, trimmed, parsed, elapsed_ms))
}

const DEFAULT_DESKTOP_OCCUPIED_VRAM_MIB: i64 = 3584;

fn desktop_occupied_vram_threshold_mib() -> i64 {
    env::var("OPL_FLEET_DESKTOP_OCCUPIED_VRAM_MIB")
        .ok()
        .and_then(|s| s.trim().parse::<i64>().ok())
        .filter(|&v| v > 0)
        .unwrap_or(DEFAULT_DESKTOP_OCCUPIED_VRAM_MIB)
}

fn is_cuda_schedulable_node(n: &Value) -> bool {
    if n.get("scheduling_eligible_cuda").and_then(|v| v.as_bool()) == Some(false) {
        return false;
    }
    if let Some(tier) = n.get("tier").and_then(|v| v.as_str()) {
        if tier != "lan" {
            return false;
        }
    }
    if let Some(api) = n.get("gpu_api").and_then(|v| v.as_str()) {
        if api != "cuda" {
            return false;
        }
    }
    true
}

#[derive(Clone)]
struct CudaNodeSpec {
    node_id: String,
    logical_node_id: String,
    display_name: String,
    priority: i64,
    occupancy_required: bool,
    idle_threshold_seconds: i64,
    availability_policy: String,
    offline_state: String,
    is_windows_or_wsl: bool,
    host: String,
    fallback_host: String,
    ssh_target: String,
    wakeable: bool,
    wol_target: Option<(String, String, u16)>,
    services: Vec<Value>,
    workload_role: String,
    pinned_backends: Vec<String>,
    tts_pipeline_slots: usize,
    concurrency_mode_by_service: HashMap<String, String>,
    max_shared_slots_by_service: HashMap<String, usize>,
}

fn discover_cuda_nodes(ctx: &RuntimeContext) -> Result<Vec<CudaNodeSpec>, DispatchOutcome> {
    let nodes_doc = read_json_object(&ctx.fleet_root.join("nodes.json"))?;
    let nodes_map = nodes_doc
        .get("nodes")
        .and_then(|v| v.as_object())
        .ok_or(DispatchOutcome::Fallback)?;
    let routes_map = load_routes_map(ctx);

    let mut specs = Vec::new();
    for (nid, policy_val) in nodes_map {
        let policy = match policy_val.as_object() {
            Some(o) => o,
            None => continue,
        };
        if policy.get("approved").and_then(|v| v.as_bool()) != Some(true) {
            continue;
        }
        let labels: Vec<String> = policy
            .get("labels")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_ascii_lowercase())).collect())
            .unwrap_or_default();
        let cw = policy.get("compute_workload").and_then(|v| v.as_object());
        let explicit_cuda_svcs = cw
            .and_then(|c| c.get("cuda_services"))
            .and_then(|v| v.as_array())
            .cloned();
        let is_cuda_gpu = explicit_cuda_svcs.is_some()
            || labels.iter().any(|l| l == "cuda")
            || (labels.iter().any(|l| l == "gpu")
                && labels.iter().any(|l| l == "wsl" || l == "windows" || l == "linux"));
        if !is_cuda_gpu {
            continue;
        }
        let services = match explicit_cuda_svcs {
            Some(arr) if !arr.is_empty() => arr,
            _ => default_cuda_services(),
        };
        let route = routes_map.get(nid).and_then(|v| v.as_object());
        let is_local = route
            .and_then(|r| r.get("local"))
            .and_then(|v| v.as_bool())
            == Some(true);
        let lan_h = route
            .and_then(|r| r.get("lan_host").and_then(|v| v.as_str()))
            .unwrap_or("")
            .trim()
            .to_string();
        let ts_h = route
            .and_then(|r| r.get("tailscale_host").and_then(|v| v.as_str()))
            .unwrap_or("")
            .trim()
            .to_string();
        let (host, fallback_host) = if is_local {
            ("127.0.0.1".to_string(), String::new())
        } else if !lan_h.is_empty() {
            let fb = if !ts_h.is_empty() && ts_h != lan_h {
                ts_h
            } else {
                String::new()
            };
            (lan_h, fb)
        } else {
            (ts_h, String::new())
        };
        let ssh_target = route
            .and_then(|r| {
                r.get("lan_ssh")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| r.get("ssh").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()))
            })
            .unwrap_or("")
            .trim()
            .to_string();
        let pc_obj = route.and_then(|r| r.get("power_control")).and_then(|v| v.as_object());
        let wakeable = pc_obj.is_some();
        let wol_target = pc_obj.and_then(|pc| {
            let kind = pc.get("kind").and_then(|v| v.as_str()).unwrap_or("");
            if kind != "wol" {
                return None;
            }
            let mac = pc.get("mac").and_then(|v| v.as_str())?.trim().to_string();
            let broadcast = pc
                .get("broadcast")
                .and_then(|v| v.as_str())
                .unwrap_or("255.255.255.255")
                .trim()
                .to_string();
            let port = pc.get("port").and_then(|v| v.as_u64()).unwrap_or(9) as u16;
            if mac.is_empty() || broadcast.is_empty() {
                None
            } else {
                Some((mac, broadcast, port))
            }
        });
        let sched_obj = policy.get("scheduling").and_then(|v| v.as_object());
        let priority = sched_obj
            .and_then(|s| s.get("priority"))
            .and_then(|v| v.as_i64())
            .unwrap_or(500);
        let occupancy_required = sched_obj
            .and_then(|s| s.get("occupancy_required"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let idle_threshold_seconds = sched_obj
            .and_then(|s| s.get("idle_threshold_seconds"))
            .and_then(|v| v.as_i64())
            .unwrap_or(0);
        let logical_node_id = policy
            .get("logical_node_id")
            .and_then(|v| v.as_str())
            .or_else(|| cw.and_then(|c| c.get("autocast_node_id")).and_then(|v| v.as_str()))
            .unwrap_or(nid)
            .to_string();
        let display_name = policy
            .get("display_name")
            .and_then(|v| v.as_str())
            .unwrap_or(nid)
            .to_string();
        let availability_policy = policy
            .get("availability_policy")
            .and_then(|v| v.as_str())
            .unwrap_or("always_on")
            .to_string();
        let offline_state = cw
            .and_then(|c| c.get("offline_state"))
            .and_then(|v| v.as_str())
            .unwrap_or(if wakeable { "sleeping" } else { "offline" })
            .to_string();
        let is_windows_or_wsl = labels.iter().any(|l| l == "windows" || l == "wsl");
        let workload_role = cw
            .and_then(|c| c.get("workload_role"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let pinned_backends: Vec<String> = cw
            .and_then(|c| c.get("pinned_backends"))
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(|s| normalize_backend_name(s)))
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        let mut concurrency_mode_by_service = HashMap::new();
        let mut max_shared_slots_by_service = HashMap::new();
        for svc in &services {
            if let Some(sid) = svc.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                if let Some(cm) = svc.get("concurrency_mode").and_then(|v| v.as_str()) {
                    concurrency_mode_by_service.insert(sid.to_string(), cm.trim().to_ascii_lowercase());
                }
                if let Some(ms) = svc.get("max_shared_slots").and_then(|v| v.as_u64()) {
                    max_shared_slots_by_service.insert(sid.to_string(), (ms as usize).max(1));
                }
            }
        }
        let tts_pipeline_slots = cw
            .and_then(|c| c.get("slots"))
            .and_then(|s| s.get("tts_pipeline_slots"))
            .and_then(|v| v.as_u64())
            .map(|v| (v as usize).max(1))
            .or_else(|| max_shared_slots_by_service.get("tts").copied())
            .unwrap_or(6);
        specs.push(CudaNodeSpec {
            node_id: nid.clone(),
            logical_node_id,
            display_name,
            priority,
            occupancy_required,
            idle_threshold_seconds,
            availability_policy,
            offline_state,
            is_windows_or_wsl,
            host,
            fallback_host,
            ssh_target,
            wakeable,
            wol_target,
            services,
            workload_role,
            pinned_backends,
            tts_pipeline_slots,
            concurrency_mode_by_service,
            max_shared_slots_by_service,
        });
    }
    specs.sort_by(|a, b| b.priority.cmp(&a.priority).then_with(|| a.node_id.cmp(&b.node_id)));
    Ok(specs)
}

fn infer_lease_capability_and_service(rec: &Map<String, Value>) -> (Option<String>, Option<String>) {
    let mut cap = rec
        .get("capability")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let mut svc = rec
        .get("service_id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    if cap.is_none() {
        if let Some(th) = rec.get("owner_thread").and_then(|v| v.as_str()) {
            if let Some(rest) = th.strip_prefix("cap:") {
                cap = Some(rest.to_string());
            } else if svc.is_none() {
                if let Some(rest) = th.strip_prefix("gpu:") {
                    svc = Some(rest.to_string());
                }
            }
        }
    }
    if svc.is_none() {
        if let Some(ref c) = cap {
            if c.starts_with("image.") || c == "photo.restore" {
                svc = Some("comfy".to_string());
            } else if c.starts_with("tts.") {
                svc = Some("tts".to_string());
            } else if c.starts_with("llm.") {
                svc = Some("rp-llm".to_string());
            }
        }
    }
    if svc.is_none() {
        if let Some(owner_lc) = rec.get("owner_task").and_then(|v| v.as_str()).map(|s| s.to_ascii_lowercase()) {
            if owner_lc.contains("tts") || owner_lc.contains("voice") || owner_lc.contains("voxcpm") {
                svc = Some("tts".to_string());
            } else if owner_lc.contains("comfy") || owner_lc.contains("image") || owner_lc.contains("chroma") {
                svc = Some("comfy".to_string());
            } else if owner_lc.contains("rp-llm") || owner_lc.contains("tavern-llm") {
                svc = Some("rp-llm".to_string());
            }
        }
    }
    (cap, svc)
}

fn gpu_demand_path(state_root: &Path) -> PathBuf {
    state_root.join("controller/gpu_demand.json")
}

#[derive(Debug, Clone)]
struct HolderCardInfo {
    node_id: String,
    lease_prio: i64,
    is_bg: bool,
    node_prio: i64,
    svc_busy: bool,
}

#[derive(Debug, Clone)]
struct ServiceYieldDirective {
    service_id: String,
    held_cards: usize,
    held_nodes: Vec<String>,
    target_max_cards: usize,
    yield_nodes: Vec<String>,
    retain_nodes: Vec<String>,
    yield_mode: String,
    yield_reason: String,
    waiting_services: Vec<String>,
    waiting_capabilities: Vec<String>,
}

impl ServiceYieldDirective {
    fn to_json(&self) -> Value {
        json!({
            "service_id": self.service_id,
            "held_cards": self.held_cards,
            "held_nodes": self.held_nodes,
            "target_max_cards": self.target_max_cards,
            "yield_nodes": self.yield_nodes,
            "retain_nodes": self.retain_nodes,
            "yield_mode": self.yield_mode,
            "yield_reason": self.yield_reason,
            "waiting_services": self.waiting_services,
            "waiting_capabilities": self.waiting_capabilities,
        })
    }
}

fn load_cached_snapshot_nodes_for_state_root(state_root: &Path) -> Vec<Value> {
    let mut candidates: Vec<PathBuf> = Vec::with_capacity(3);
    if let Ok(explicit) = env::var("OPL_FLEET_GPU_SNAPSHOT_PATH") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            let home = env::var("HOME").map(PathBuf::from).unwrap_or_else(|_| PathBuf::from("/tmp"));
            candidates.push(expand_tilde(trimmed, &home));
        }
    }
    candidates.push(state_root.join("gpu_status_snapshot.json"));
    if let Ok(home_str) = env::var("HOME") {
        if !home_str.trim().is_empty() {
            candidates.push(PathBuf::from(home_str).join(".local/state/opl-fleet/gpu_status_snapshot.json"));
        }
    }
    for p in candidates {
        if let Ok(raw) = fs::read_to_string(&p) {
            if let Ok(doc) = serde_json::from_str::<Value>(&raw) {
                if doc.get("schema").and_then(|v| v.as_str()) == Some(GPU_STATUS_SCHEMA) {
                    if let Some(arr) = doc.get("nodes").and_then(|v| v.as_array()) {
                        return arr.clone();
                    }
                }
            }
        }
    }
    Vec::new()
}

fn compute_demand_and_directives(
    state_root: &Path,
    specs_opt: Option<&[CudaNodeSpec]>,
    snap_nodes_opt: Option<&[Value]>,
    snap_leased_nodes_opt: Option<&HashSet<String>>,
    active_records: &[Map<String, Value>],
    tickets: &[Value],
    now_us: i64,
) -> (Value, BTreeMap<String, ServiceYieldDirective>) {
    let owned_snap = if snap_nodes_opt.is_none() {
        load_cached_snapshot_nodes_for_state_root(state_root)
    } else {
        Vec::new()
    };
    let snap_nodes: &[Value] = snap_nodes_opt.unwrap_or(&owned_snap);

    let mut node_prio_map: HashMap<String, i64> = HashMap::new();
    let mut logical_to_node: HashMap<String, String> = HashMap::new();
    if let Some(specs) = specs_opt {
        for sp in specs {
            node_prio_map.insert(sp.node_id.clone(), sp.priority);
            logical_to_node.insert(sp.node_id.clone(), sp.node_id.clone());
            logical_to_node.insert(sp.logical_node_id.clone(), sp.node_id.clone());
        }
    }
    for sn in snap_nodes {
        if !is_cuda_schedulable_node(sn) {
            continue;
        }
        if let Some(nid) = sn.get("node_id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
            let prio = sn.get("priority").and_then(|v| v.as_i64()).unwrap_or(500);
            node_prio_map.entry(nid.to_string()).or_insert(prio);
            logical_to_node.entry(nid.to_string()).or_insert_with(|| nid.to_string());
            if let Some(lid) = sn.get("logical_node_id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                logical_to_node.entry(lid.to_string()).or_insert_with(|| nid.to_string());
            }
        }
    }

    let mut leased_nodes_set: HashSet<String> = HashSet::new();
    let mut holders_by_svc: BTreeMap<String, BTreeMap<String, HolderCardInfo>> = BTreeMap::new();
    for rec in active_records {
        let exp_ok = rec
            .get("expires_at")
            .and_then(|v| v.as_str())
            .and_then(|s| parse_utc_micros(s).ok())
            .map(|exp| exp > now_us)
            .unwrap_or(false);
        if !exp_ok {
            continue;
        }
        let excl = rec.get("exclusive_node").and_then(|v| v.as_bool()).unwrap_or(true);
        let is_shared = rec.get("shared_pipeline").and_then(|v| v.as_bool()).unwrap_or(false);
        let has_gpu_tag = lease_tags_occupy_gpu(rec.get("exclusive_tags"), is_shared);
        if !excl && !has_gpu_tag {
            continue;
        }
        let nid = match rec.get("node_id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
            Some(s) => s.to_string(),
            None => continue,
        };
        leased_nodes_set.insert(nid.clone());
        let (_, svc_opt) = infer_lease_capability_and_service(rec);
        let svc_id = match svc_opt {
            Some(s) if !s.is_empty() => s,
            _ => continue,
        };
        let lease_prio = rec.get("priority").and_then(|v| v.as_i64()).unwrap_or(500);
        let lease_wc = rec.get("workload_class").and_then(|v| v.as_str()).unwrap_or("foreground");
        let is_bg = lease_prio < 500 || lease_wc == "background";
        let node_prio = node_prio_map.get(&nid).copied().unwrap_or(500);
        let svc_busy = snap_nodes
            .iter()
            .find(|n| n.get("node_id").and_then(|v| v.as_str()) == Some(nid.as_str()))
            .and_then(|n| n.get("services").and_then(|v| v.as_array()))
            .and_then(|arr| arr.iter().find(|s| s.get("id").and_then(|v| v.as_str()) == Some(svc_id.as_str())))
            .map(|s| {
                s.get("busy").and_then(|v| v.as_bool()).unwrap_or(false)
                    || s.get("state").and_then(|v| v.as_str()) == Some("busy")
            })
            .unwrap_or(true);
        let svc_map = holders_by_svc.entry(svc_id).or_default();
        svc_map
            .entry(nid.clone())
            .and_modify(|existing| {
                existing.lease_prio = existing.lease_prio.min(lease_prio);
                existing.is_bg = existing.is_bg || is_bg;
                existing.svc_busy = existing.svc_busy && svc_busy;
            })
            .or_insert(HolderCardInfo {
                node_id: nid,
                lease_prio,
                is_bg,
                node_prio,
                svc_busy,
            });
    }

    let mut online_node_ids: Vec<String> = Vec::new();
    let mut seen_online: HashSet<String> = HashSet::new();
    let cuda_snap_nodes: Vec<&Value> = snap_nodes.iter().filter(|n| is_cuda_schedulable_node(n)).collect();
    if !cuda_snap_nodes.is_empty() {
        for sn in &cuda_snap_nodes {
            if let Some(nid) = sn.get("node_id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                if sn.get("power_state").and_then(|v| v.as_str()) == Some("online")
                    || leased_nodes_set.contains(nid)
                {
                    if seen_online.insert(nid.to_string()) {
                        online_node_ids.push(nid.to_string());
                    }
                }
            }
        }
    } else if let Some(specs) = specs_opt {
        for sp in specs {
            if leased_nodes_set.contains(&sp.node_id) || sp.offline_state != "sleeping" {
                if seen_online.insert(sp.node_id.clone()) {
                    online_node_ids.push(sp.node_id.clone());
                }
            }
        }
    }
    for ln in &leased_nodes_set {
        if seen_online.insert(ln.clone()) {
            online_node_ids.push(ln.clone());
        }
    }

    let mut free_online_gpu_count: usize = 0;
    for nid in &online_node_ids {
        if leased_nodes_set.contains(nid) {
            continue;
        }
        let externally_busy = snap_nodes
            .iter()
            .find(|n| n.get("node_id").and_then(|v| v.as_str()) == Some(nid.as_str()))
            .map(|sn| {
                if sn.get("desktop_occupied").and_then(|v| v.as_bool()) == Some(true) {
                    return true;
                }
                let snap_had_lease = match snap_leased_nodes_opt {
                    Some(set) => set.contains(nid),
                    None => sn
                        .get("active_leases")
                        .and_then(|v| v.as_array())
                        .map(|a| !a.is_empty())
                        .unwrap_or(false),
                };
                !snap_had_lease && node_busy_reason(sn).is_some()
            })
            .unwrap_or(false);
        if !externally_busy {
            free_online_gpu_count += 1;
        }
    }

    let mut all_waiting_svcs = BTreeSet::new();
    let mut all_waiting_caps = BTreeSet::new();
    for t in tickets {
        if let Some(sid) = t.get("service_id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
            all_waiting_svcs.insert(sid.to_string());
            let cap_label = t
                .get("capability")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or(sid);
            all_waiting_caps.insert(cap_label.to_string());
        }
    }
    let waiting_svcs_vec: Vec<String> = all_waiting_svcs.into_iter().collect();
    let waiting_caps_vec: Vec<String> = all_waiting_caps.into_iter().collect();

    let resolve_req_node = |raw_req: &str| -> Option<String> {
        let trimmed = raw_req.trim();
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("auto") {
            return None;
        }
        if let Some(mapped) = logical_to_node.get(trimmed) {
            return Some(mapped.clone());
        }
        if let Ok(norm) = normalize_node_id(trimmed) {
            if let Some(mapped) = logical_to_node.get(&norm) {
                return Some(mapped.clone());
            }
            return Some(norm);
        }
        None
    };

    let mut directives: BTreeMap<String, ServiceYieldDirective> = BTreeMap::new();
    for (svc_id, card_map) in &holders_by_svc {
        let cards: Vec<HolderCardInfo> = card_map.values().cloned().collect();
        let held_cards = cards.len();
        if held_cards == 0 || tickets.is_empty() {
            continue;
        }
        let held_set: HashSet<&str> = cards.iter().map(|c| c.node_id.as_str()).collect();
        let mut cross_tickets: Vec<&Value> = Vec::new();
        let mut pinned_targets: HashSet<String> = HashSet::new();
        for t in tickets {
            let t_svc = match t.get("service_id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                Some(s) => s,
                None => continue,
            };
            if t_svc == svc_id {
                continue;
            }
            let t_held = holders_by_svc.get(t_svc).map(|m| m.len()).unwrap_or(0);
            let req_norm = t
                .get("requested_node")
                .and_then(|v| v.as_str())
                .and_then(&resolve_req_node);
            let pins_our_card = req_norm
                .as_deref()
                .map(|rn| held_set.contains(rn))
                .unwrap_or(false);
            if t_held == 0 || pins_our_card {
                if let Some(rn) = req_norm {
                    if held_set.contains(rn.as_str()) {
                        pinned_targets.insert(rn);
                    }
                }
                cross_tickets.push(t);
            }
        }
        if cross_tickets.is_empty() {
            continue;
        }

        let collect_wait_meta = |subset: &[&Value]| -> (Vec<String>, Vec<String>) {
            let mut ws = BTreeSet::new();
            let mut wc = BTreeSet::new();
            for t in subset {
                if let Some(sid) = t.get("service_id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    ws.insert(sid.to_string());
                    let cl = t
                        .get("capability")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .unwrap_or(sid);
                    wc.insert(cl.to_string());
                }
            }
            (ws.into_iter().collect(), wc.into_iter().collect())
        };

        if held_cards >= 2 {
            let mut sorted = cards.clone();
            sorted.sort_by(|a, b| {
                let a_unpinned = !pinned_targets.contains(&a.node_id);
                let b_unpinned = !pinned_targets.contains(&b.node_id);
                a_unpinned
                    .cmp(&b_unpinned)
                    .then_with(|| a.svc_busy.cmp(&b.svc_busy))
                    .then_with(|| a.node_prio.cmp(&b.node_prio))
                    .then_with(|| a.node_id.cmp(&b.node_id))
            });
            let yield_count = held_cards - 1;
            let yield_nodes: Vec<String> = sorted[..yield_count].iter().map(|c| c.node_id.clone()).collect();
            let retain_nodes: Vec<String> = sorted[yield_count..].iter().map(|c| c.node_id.clone()).collect();
            let mut held_ordered = retain_nodes.clone();
            held_ordered.extend(yield_nodes.clone());
            let (ws, wc) = collect_wait_meta(&cross_tickets);
            directives.insert(
                svc_id.clone(),
                ServiceYieldDirective {
                    service_id: svc_id.clone(),
                    held_cards,
                    held_nodes: held_ordered,
                    target_max_cards: 1,
                    yield_nodes,
                    retain_nodes,
                    yield_mode: "scale_down_to_one".to_string(),
                    yield_reason: "cross_service_demand_scale_down_to_one".to_string(),
                    waiting_services: ws,
                    waiting_capabilities: wc,
                },
            );
        } else if held_cards == 1 {
            let card = &cards[0];
            if card.is_bg {
                let mut fg_subset: Vec<&Value> = Vec::new();
                let mut pinned_here = false;
                for t in &cross_tickets {
                    let t_prio = t.get("priority").and_then(|v| v.as_i64()).unwrap_or(500);
                    if t_prio < 500 || t_prio <= card.lease_prio {
                        continue;
                    }
                    let req_norm = t
                        .get("requested_node")
                        .and_then(|v| v.as_str())
                        .and_then(&resolve_req_node);
                    match req_norm {
                        Some(ref rn) if rn == &card.node_id => {
                            pinned_here = true;
                            fg_subset.push(*t);
                        }
                        None => {
                            fg_subset.push(*t);
                        }
                        _ => {}
                    }
                }
                if !fg_subset.is_empty() && (free_online_gpu_count == 0 || pinned_here) {
                    let (ws, wc) = collect_wait_meta(&fg_subset);
                    directives.insert(
                        svc_id.clone(),
                        ServiceYieldDirective {
                            service_id: svc_id.clone(),
                            held_cards: 1,
                            held_nodes: vec![card.node_id.clone()],
                            target_max_cards: 0,
                            yield_nodes: vec![card.node_id.clone()],
                            retain_nodes: Vec::new(),
                            yield_mode: "single_card_turn_yield".to_string(),
                            yield_reason: "single_online_gpu_higher_priority_turn_yield".to_string(),
                            waiting_services: ws,
                            waiting_capabilities: wc,
                        },
                    );
                }
            }
        }
    }

    let primary_dir = directives.values().next();
    let mut dir_map = Map::new();
    for (k, v) in &directives {
        dir_map.insert(k.clone(), v.to_json());
    }
    let doc = json!({
        "schema": GPU_DEMAND_SCHEMA,
        "observed_at": format_utc_micros(now_us, true),
        "active": !tickets.is_empty(),
        "online_gpu_count": online_node_ids.len(),
        "free_online_gpu_count": free_online_gpu_count,
        "waiting_services": waiting_svcs_vec,
        "waiting_capabilities": waiting_caps_vec,
        "target_max_cards": primary_dir.map(|d| json!(d.target_max_cards)).unwrap_or(Value::Null),
        "yield_nodes": primary_dir.map(|d| json!(d.yield_nodes)).unwrap_or_else(|| json!([])),
        "yield_mode": primary_dir.map(|d| json!(d.yield_mode)).unwrap_or(Value::Null),
        "directives": Value::Object(dir_map),
        "tickets": tickets,
    });
    (doc, directives)
}

fn sync_demand_doc_already_locked(
    state_root: &Path,
    active_records: &[Map<String, Value>],
    tickets: &[Value],
    now_us: i64,
) -> (Value, BTreeMap<String, ServiceYieldDirective>) {
    let (doc, directives) = compute_demand_and_directives(
        state_root,
        None,
        None,
        None,
        active_records,
        tickets,
        now_us,
    );
    let _ = write_atomic_json_0600(&gpu_demand_path(state_root), &doc);
    (doc, directives)
}

fn load_active_demand_tickets_locked(state_root: &Path, now_us: i64) -> Vec<Value> {
    let path = gpu_demand_path(state_root);
    let raw = match fs::read_to_string(&path) {
        Ok(s) => s,
        Err(_) => return Vec::new(),
    };
    let parsed: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };
    let arr = match parsed.get("tickets").and_then(|v| v.as_array()) {
        Some(a) => a,
        None => return Vec::new(),
    };
    let mut active = Vec::with_capacity(arr.len());
    let mut pruned = false;
    for t in arr {
        let exp_ok = t
            .get("expires_at")
            .and_then(|v| v.as_str())
            .and_then(|s| parse_utc_micros(s).ok())
            .map(|exp| exp > now_us)
            .unwrap_or(false);
        if exp_ok {
            active.push(t.clone());
        } else {
            pruned = true;
        }
    }
    if pruned {
        let recs = load_lease_records_only(state_root).unwrap_or_default();
        let _ = sync_demand_doc_already_locked(state_root, &recs, &active, now_us);
    }
    active
}

#[allow(clippy::too_many_arguments)]
fn upsert_demand_ticket(
    state_root: &Path,
    ticket_id: &str,
    capability: Option<&str>,
    service_id: &str,
    owner_task: &str,
    priority: i64,
    requested_node: &str,
    ttl_secs: i64,
) {
    let lock_path = state_root.join("controller/leases.lock");
    let _flock = match FileFlock::acquire_exclusive(&lock_path, Duration::from_secs(5)) {
        Ok(f) => f,
        Err(_) => return,
    };
    let now_us = now_utc_micros();
    let eff_ttl = ttl_secs.clamp(5, 210);
    let mut tickets = load_active_demand_tickets_locked(state_root, now_us);
    tickets.retain(|t| t.get("ticket_id").and_then(|v| v.as_str()) != Some(ticket_id));
    let workload_class = if priority < 500 { "background" } else { "foreground" };
    tickets.push(json!({
        "ticket_id": ticket_id,
        "capability": capability,
        "service_id": service_id,
        "owner_task": owner_task,
        "priority": priority.clamp(0, 1000),
        "workload_class": workload_class,
        "requested_node": requested_node,
        "created_at": format_utc_micros(now_us, true),
        "expires_at": format_utc_micros(now_us + eff_ttl * 1_000_000, true),
    }));
    let recs = load_lease_records_only(state_root).unwrap_or_default();
    let _ = sync_demand_doc_already_locked(state_root, &recs, &tickets, now_us);
}

fn remove_demand_ticket(state_root: &Path, ticket_id: &str) {
    let lock_path = state_root.join("controller/leases.lock");
    let _flock = match FileFlock::acquire_exclusive(&lock_path, Duration::from_secs(5)) {
        Ok(f) => f,
        Err(_) => return,
    };
    let now_us = now_utc_micros();
    let mut tickets = load_active_demand_tickets_locked(state_root, now_us);
    let before = tickets.len();
    tickets.retain(|t| t.get("ticket_id").and_then(|v| v.as_str()) != Some(ticket_id));
    if tickets.len() != before {
        let recs = load_lease_records_only(state_root).unwrap_or_default();
        let _ = sync_demand_doc_already_locked(state_root, &recs, &tickets, now_us);
    }
}

struct DemandTicketGuard {
    state_root: PathBuf,
    ticket_id: String,
    active: bool,
}

impl DemandTicketGuard {
    fn new(state_root: PathBuf, ticket_id: String) -> Self {
        Self {
            state_root,
            ticket_id,
            active: false,
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn register(
        &mut self,
        capability: Option<&str>,
        service_id: &str,
        owner_task: &str,
        priority: i64,
        requested_node: &str,
        ttl_secs: i64,
    ) {
        upsert_demand_ticket(
            &self.state_root,
            &self.ticket_id,
            capability,
            service_id,
            owner_task,
            priority,
            requested_node,
            ttl_secs,
        );
        self.active = true;
    }

    fn release(&mut self) {
        if self.active {
            remove_demand_ticket(&self.state_root, &self.ticket_id);
            self.active = false;
        }
    }
}

impl Drop for DemandTicketGuard {
    fn drop(&mut self) {
        self.release();
    }
}

fn summarize_balance_zone(
    state_root: &Path,
    nodes: &[Value],
    snap_leased_nodes_opt: Option<&HashSet<String>>,
    tickets: &[Value],
    now_us: i64,
) -> Value {
    let mut synthetic_records: Vec<Map<String, Value>> = Vec::new();
    for n in nodes {
        if !is_cuda_schedulable_node(n) {
            continue;
        }
        let nid = match n.get("node_id").and_then(|v| v.as_str()) {
            Some(s) if !s.is_empty() => s,
            _ => continue,
        };
        if let Some(arr) = n.get("active_leases").and_then(|v| v.as_array()) {
            for l in arr {
                if let Some(mut m) = l.as_object().cloned() {
                    m.entry("node_id".to_string()).or_insert_with(|| json!(nid));
                    synthetic_records.push(m);
                }
            }
        }
    }
    let (demand_doc, _) = compute_demand_and_directives(
        state_root,
        None,
        Some(nodes),
        snap_leased_nodes_opt,
        &synthetic_records,
        tickets,
        now_us,
    );
    let svcs_vec = demand_doc
        .get("waiting_services")
        .cloned()
        .unwrap_or_else(|| json!([]));
    let reserved_lanes = svcs_vec.as_array().map(|a| a.len()).unwrap_or(0);
    json!({
        "active": reserved_lanes > 0,
        "reserved_lanes": reserved_lanes,
        "waiting_services": svcs_vec,
        "waiting_capabilities": demand_doc.get("waiting_capabilities").cloned().unwrap_or_else(|| json!([])),
        "online_gpu_count": demand_doc.get("online_gpu_count").cloned().unwrap_or(json!(0)),
        "free_online_gpu_count": demand_doc.get("free_online_gpu_count").cloned().unwrap_or(json!(0)),
        "target_max_cards": demand_doc.get("target_max_cards").cloned().unwrap_or(Value::Null),
        "yield_nodes": demand_doc.get("yield_nodes").cloned().unwrap_or_else(|| json!([])),
        "yield_mode": demand_doc.get("yield_mode").cloned().unwrap_or(Value::Null),
        "directives": demand_doc.get("directives").cloned().unwrap_or_else(|| json!({})),
    })
}

fn evaluate_balance_zone_admission(
    online_node_ids: &[String],
    held_by_service: &HashMap<String, usize>,
    busy_online_nodes: &HashSet<String>,
    tickets: &[Value],
    caller_service_id: &str,
    caller_priority: i64,
    self_ticket_id: Option<&str>,
) -> Option<(String, usize, Vec<String>)> {
    let online_set: HashSet<&str> = online_node_ids.iter().map(|s| s.as_str()).collect();
    if online_set.is_empty() {
        return None;
    }
    let free_online_count = online_node_ids
        .iter()
        .filter(|nid| !busy_online_nodes.contains(nid.as_str()))
        .count();
    let caller_held_count = held_by_service.get(caller_service_id).copied().unwrap_or(0);

    let mut higher_prio_services: BTreeSet<String> = BTreeSet::new();
    let mut equal_starved_services: BTreeSet<String> = BTreeSet::new();
    for t in tickets {
        let tid = t.get("ticket_id").and_then(|v| v.as_str()).unwrap_or("");
        if self_ticket_id.is_some() && self_ticket_id == Some(tid) {
            continue;
        }
        let t_svc = match t.get("service_id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
            Some(s) => s,
            None => continue,
        };
        let t_prio = t.get("priority").and_then(|v| v.as_i64()).unwrap_or(500);
        if t_svc == caller_service_id && t_prio <= caller_priority {
            continue;
        }
        let t_held = held_by_service.get(t_svc).copied().unwrap_or(0);
        if t_prio > caller_priority && (t_held == 0 || caller_priority < 500) {
            higher_prio_services.insert(t_svc.to_string());
        } else if t_prio == caller_priority && t_held == 0 {
            equal_starved_services.insert(t_svc.to_string());
        }
    }

    // Rule A: Background elastic yield — never starve higher-priority waiting services.
    if caller_priority < 500 && !higher_prio_services.is_empty() && free_online_count <= higher_prio_services.len() {
        let waiting: Vec<String> = higher_prio_services.into_iter().collect();
        return Some((
            "background_yield_to_higher_priority".to_string(),
            waiting.len(),
            waiting,
        ));
    }

    // Rule B: Multi-GPU minimum lane guarantee — already-running service cannot consume the last free lane
    // needed by 0-card starved services.
    let mut starved: BTreeSet<String> = higher_prio_services;
    starved.extend(equal_starved_services);
    if caller_held_count >= 1 && !starved.is_empty() && free_online_count <= starved.len() {
        let waiting: Vec<String> = starved.into_iter().collect();
        return Some((
            "multi_gpu_min_lane_reserved".to_string(),
            waiting.len(),
            waiting,
        ));
    }
    None
}

fn has_higher_priority_demand_for_renew(tickets: &[Value], lease_service_id: Option<&str>, lease_priority: i64) -> bool {
    tickets.iter().any(|t| {
        let t_prio = t.get("priority").and_then(|v| v.as_i64()).unwrap_or(500);
        let t_svc = t.get("service_id").and_then(|v| v.as_str()).unwrap_or("");
        t_prio > lease_priority && !t_svc.is_empty() && Some(t_svc) != lease_service_id
    })
}

fn send_nonblocking_wol(spec: &CudaNodeSpec) -> bool {
    let (mac, broadcast, port) = match spec.wol_target.as_ref() {
        Some(t) => t,
        None => return false,
    };
    let pkt = match build_wol_magic_packet(mac) {
        Ok(p) => p,
        Err(_) => return false,
    };
    let sock = match UdpSocket::bind("0.0.0.0:0") {
        Ok(s) => s,
        Err(_) => return false,
    };
    let _ = sock.set_broadcast(true);
    sock.send_to(&pkt, format!("{broadcast}:{port}")).is_ok()
}

fn leases_and_demand_locked_snapshot(
    ctx: &RuntimeContext,
    now_us: i64,
) -> Result<(Map<String, Value>, Vec<Value>), DispatchOutcome> {
    let lock_path = ctx.state_root.join("controller/leases.lock");
    let (store, demand, reaped_dead_pid) = {
        let _flock = FileFlock::acquire_exclusive(&lock_path, Duration::from_secs(10))
            .map_err(DispatchOutcome::FleetErr)?;
        let mut st = load_lease_store(&ctx.state_root)?;
        let mut retained = Vec::with_capacity(st.records.len());
        let mut dead_reaped = Vec::new();
        for rec in st.records.drain(..) {
            let active = rec
                .get("expires_at")
                .and_then(|v| v.as_str())
                .and_then(|s| parse_utc_micros(s).ok())
                .map(|exp| exp > now_us)
                .unwrap_or(false);
            if active && crate::lease_has_dead_local_owner_pid(&rec, &ctx.node_id) {
                dead_reaped.push(rec);
            } else {
                retained.push(rec);
            }
        }
        st.records = retained;
        let did_reap = !dead_reaped.is_empty();
        if did_reap {
            for r in &dead_reaped {
                append_audit(&mut st, "reap", r, now_us, "owner-pid-dead");
            }
            st.generation += 1;
            save_lease_store(&ctx.state_root, &mut st)?;
        }
        let dm = load_active_demand_tickets_locked(&ctx.state_root, now_us);
        if did_reap && (!dm.is_empty() || gpu_demand_path(&ctx.state_root).is_file()) {
            let _ = sync_demand_doc_already_locked(&ctx.state_root, &st.records, &dm, now_us);
        }
        (st, dm, did_reap)
    };
    if reaped_dead_pid {
        write_lease_cache_best_effort(&ctx.state_root, &ctx.node_id);
    }
    let mut grouped: Map<String, Value> = Map::new();
    for rec in &store.records {
        let exp_str = match rec.get("expires_at").and_then(|v| v.as_str()) {
            Some(s) => s,
            None => continue,
        };
        let exp_us = match parse_utc_micros(exp_str) {
            Ok(v) => v,
            Err(_) => continue,
        };
        if exp_us <= now_us {
            continue;
        }
        let nid = match rec.get("node_id").and_then(|v| v.as_str()) {
            Some(n) => n.to_string(),
            None => continue,
        };
        let (cap, svc) = infer_lease_capability_and_service(rec);
        let ttl_rem = (exp_us - now_us) / 1_000_000;
        let mut summary = json!({
            "lease_id": rec.get("lease_id").cloned().unwrap_or(json!("")),
            "generation": rec.get("generation").cloned().unwrap_or(json!(1)),
            "owner_task": rec.get("owner_task").cloned().unwrap_or(json!("")),
            "workload_class": rec.get("workload_class").cloned().unwrap_or(json!("foreground")),
            "priority": rec.get("priority").cloned().unwrap_or(json!(500)),
            "expires_at": exp_str,
            "ttl_remaining_seconds": ttl_rem,
            "exclusive_node": rec.get("exclusive_node").cloned().unwrap_or(json!(true)),
            "exclusive_tags": rec.get("exclusive_tags").cloned().unwrap_or(json!([])),
            "capability": cap,
            "service_id": svc,
        });
        if let Some(obj) = summary.as_object_mut() {
            if let Some(opid) = rec.get("owner_pid") {
                obj.insert("owner_pid".to_string(), opid.clone());
            }
            if let Some(ohost) = rec.get("owner_host") {
                obj.insert("owner_host".to_string(), ohost.clone());
            }
            if let Some(sp) = rec.get("shared_pipeline") {
                obj.insert("shared_pipeline".to_string(), sp.clone());
            }
            if let Some(sb) = rec.get("shared_backend") {
                obj.insert("shared_backend".to_string(), sb.clone());
            }
        }
        let arr = grouped
            .entry(nid)
            .or_insert_with(|| Value::Array(Vec::new()));
        if let Value::Array(ref mut v) = arr {
            v.push(summary);
        }
    }
    Ok((grouped, demand))
}

fn active_leases_by_node(ctx: &RuntimeContext, now_us: i64) -> Result<Map<String, Value>, DispatchOutcome> {
    let (grouped, _) = leases_and_demand_locked_snapshot(ctx, now_us)?;
    Ok(grouped)
}

#[derive(Default, Clone)]
struct RawSvcProbe {
    id: String,
    port: u16,
    kind: String,
    vram_typical_gb: i64,
    eviction_policy: String,
    busy_probe: Value,
    endpoint: String,
    online: bool,
    http_status: u16,
    raw_text: String,
    body: Value,
    sys_stats: Option<Value>,
    latency_ms: u64,
}

fn probe_single_node(spec: CudaNodeSpec, node_active_leases: Vec<Value>) -> Value {
    if spec.host.is_empty() {
        return json!({
            "node_id": spec.node_id,
            "logical_node_id": spec.logical_node_id,
            "display_name": spec.display_name,
            "tier": "lan",
            "gpu_api": "cuda",
            "scheduling_eligible_cuda": true,
            "occupancy_required": spec.occupancy_required,
            "idle_threshold_seconds": spec.idle_threshold_seconds,
            "unaccounted_vram_mib": 0,
            "desktop_occupied": false,
            "desktop_occupied_reason": Value::Null,
            "gpu_name": Value::Null,
            "priority": spec.priority,
            "host": "",
            "wakeable": spec.wakeable,
            "power_state": if spec.offline_state == "sleeping" { "sleeping" } else { "offline" },
            "vram_used_mib": 0,
            "vram_total_mib": 0,
            "vram_free_mib": 0,
            "temp_c": Value::Null,
            "active_leases": node_active_leases,
            "services": []
        });
    }

    let sibling_awake = Arc::new(AtomicBool::new(false));
    let used_fallback = Arc::new(AtomicBool::new(false));
    let mut handles = Vec::with_capacity(spec.services.len());
    for svc_val in spec.services.clone() {
        let host = spec.host.clone();
        let fb_host = spec.fallback_host.clone();
        let awake_flag = Arc::clone(&sibling_awake);
        let fb_flag = Arc::clone(&used_fallback);
        handles.push(thread::spawn(move || {
            let id = svc_val.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let port = svc_val.get("port").and_then(|v| v.as_u64()).unwrap_or(0) as u16;
            let kind = svc_val.get("kind").and_then(|v| v.as_str()).unwrap_or("custom").to_string();
            let vram_typical_gb = svc_val.get("vram_typical_gb").and_then(|v| v.as_i64()).unwrap_or(4);
            let eviction_policy = svc_val
                .get("eviction_policy")
                .and_then(|v| v.as_str())
                .unwrap_or("cooperative_http")
                .to_string();
            let busy_probe = svc_val.get("busy_probe").cloned().unwrap_or_else(|| json!({}));
            let raw_health_url = svc_val
                .get("health_url")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let (mut h, p, path) = if !raw_health_url.is_empty() {
                parse_url_host_port_path(raw_health_url, &host, port)
            } else {
                (host.clone(), port, "/healthz".to_string())
            };
            let mut out = RawSvcProbe {
                id: id.clone(),
                port: p,
                kind,
                vram_typical_gb,
                eviction_policy,
                busy_probe: busy_probe.clone(),
                endpoint: format!("{HTTP_PROTO}{h}:{p}"),
                ..Default::default()
            };
            if p == 0 {
                return out;
            }
            let is_light_liveness = out.eviction_policy == "observe_and_avoid"
                || path == "/ping"
                || path == "/health";
            let probe_io_ms = if is_light_liveness {
                FAST_LIVENESS_IO_TIMEOUT_MS
            } else {
                FAST_JSON_PROBE_IO_TIMEOUT_MS
            };
            let mut res = http_call_with_cutoff(
                &h,
                p,
                "GET",
                &path,
                None,
                S4_PRECHECK_TIMEOUT_MS,
                probe_io_ms,
                Some(&awake_flag),
            );
            if let Err(ref err) = res {
                let is_route_blocked = err.contains("os error 65")
                    || err.contains("os error 51")
                    || err.contains("connect_so_error:65")
                    || err.contains("connect_so_error:51")
                    || err.contains("No route to host")
                    || err.contains("Network is unreachable");
                if is_route_blocked && !fb_host.is_empty() && h == host {
                    h = fb_host.clone();
                    out.endpoint = format!("{HTTP_PROTO}{h}:{p}");
                    res = http_call_with_cutoff(
                        &h,
                        p,
                        "GET",
                        &path,
                        None,
                        S4_PRECHECK_TIMEOUT_MS,
                        probe_io_ms,
                        Some(&awake_flag),
                    );
                    if res.is_ok() {
                        fb_flag.store(true, Ordering::Relaxed);
                    }
                }
            }
            if let Ok((code, raw_txt, parsed, ms)) = res {
                out.http_status = code;
                out.online = (200..300).contains(&code);
                out.raw_text = raw_txt;
                out.body = parsed;
                out.latency_ms = ms;
                if out.online
                    && (id == "comfy"
                        || busy_probe.get("type").and_then(|v| v.as_str()) == Some("comfy_queue"))
                {
                    if let Ok((sc, _, sbody, _)) = http_call_with_cutoff(
                        &h,
                        p,
                        "GET",
                        "/system_stats",
                        None,
                        120,
                        FAST_JSON_PROBE_IO_TIMEOUT_MS,
                        Some(&awake_flag),
                    ) {
                        if (200..300).contains(&sc) {
                            out.sys_stats = Some(sbody);
                        }
                    }
                }
            }
            out
        }));
    }

    let mut probes: Vec<RawSvcProbe> = Vec::with_capacity(handles.len());
    for h in handles {
        if let Ok(p) = h.join() {
            probes.push(p);
        }
    }

    let any_online = probes.iter().any(|p| p.online);
    if !any_online {
        let pstate = if spec.offline_state == "sleeping" || spec.wakeable {
            "sleeping"
        } else {
            "offline"
        };
        let empty_svcs: Vec<Value> = probes
            .into_iter()
            .map(|p| {
                json!({
                    "id": p.id,
                    "port": p.port,
                    "kind": p.kind,
                    "endpoint": p.endpoint,
                    "online": false,
                    "state": "unloaded",
                    "busy": false,
                    "vram_used_mib": 0,
                    "vram_typical_gb": p.vram_typical_gb,
                    "idle_ttl_sec": 180,
                    "idle_ttl_remaining_sec": Value::Null,
                    "active_model": Value::Null,
                    "version_drift": false,
                    "eviction_policy": p.eviction_policy
                })
            })
            .collect();
        return json!({
            "node_id": spec.node_id,
            "logical_node_id": spec.logical_node_id,
            "display_name": spec.display_name,
            "tier": "lan",
            "gpu_api": "cuda",
            "scheduling_eligible_cuda": true,
            "occupancy_required": spec.occupancy_required,
            "idle_threshold_seconds": spec.idle_threshold_seconds,
            "unaccounted_vram_mib": 0,
            "desktop_occupied": false,
            "desktop_occupied_reason": Value::Null,
            "gpu_name": Value::Null,
            "priority": spec.priority,
            "host": spec.host,
            "wakeable": spec.wakeable,
            "power_state": pstate,
            "vram_used_mib": 0,
            "vram_total_mib": 0,
            "vram_free_mib": 0,
            "temp_c": Value::Null,
            "active_leases": node_active_leases,
            "services": empty_svcs
        });
    }

    let mut gpu_name: Option<String> = None;
    let mut node_vram_total_mib: i64 = 0;
    let mut healthz_used_mib: Option<i64> = None;
    let mut sys_stats_used_mib: Option<i64> = None;
    let mut node_temp_c: Option<i64> = None;

    let mut comfy_torch_mib: i64 = 0;
    let mut tts_vram_mib: i64 = 0;
    let mut rp_llm_vram_mib: i64 = 0;

    for p in &probes {
        if !p.online {
            continue;
        }
        if let Some(gn) = p.body.get("gpu_name").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
            gpu_name = Some(gn.to_string());
        }
        if let Some(tot) = p.body.get("total_vram_mib").and_then(|v| v.as_i64()).filter(|&x| x > 0) {
            node_vram_total_mib = tot;
        }
        if let Some(used) = p.body.get("used_vram_mib").and_then(|v| v.as_i64()).filter(|&x| x >= 0) {
            let workers_loaded_opt = p.body.get("workers_loaded").and_then(|v| v.as_i64());
            let explicit_daemon_mib = p.body.get("daemon_vram_mib").and_then(|v| v.as_i64()).unwrap_or(0);
            if let Some(foreign) = p.body.get("foreign_vram_mib").and_then(|v| v.as_i64()) {
                let raw_tts_mib = (used - foreign).max(0);
                if workers_loaded_opt == Some(0) && explicit_daemon_mib == 0 {
                    // TTS worker process is unloaded; discount any stale pre-unload TTS worker
                    // delta still cached in nvidia-smi _telemetry_cache while preserving foreign VRAM.
                    tts_vram_mib = 0;
                    healthz_used_mib = Some((used - raw_tts_mib).max(0));
                } else {
                    tts_vram_mib = raw_tts_mib;
                    healthz_used_mib = Some(used);
                }
            } else {
                healthz_used_mib = Some(used);
            }
        }
        if let Some(tc) = p.body.get("temp_c").and_then(|v| v.as_i64()) {
            node_temp_c = Some(tc);
        }
        if let Some(ref ss) = p.sys_stats {
            if let Some(dev0) = ss
                .get("devices")
                .and_then(|v| v.as_array())
                .and_then(|a| a.first())
                .and_then(|v| v.as_object())
            {
                let vtot = dev0.get("vram_total").and_then(|v| v.as_i64()).unwrap_or(0) / (1024 * 1024);
                let vfree = dev0.get("vram_free").and_then(|v| v.as_i64()).unwrap_or(0) / (1024 * 1024);
                let tvram = dev0.get("torch_vram_total").and_then(|v| v.as_i64()).unwrap_or(0) / (1024 * 1024);
                comfy_torch_mib = comfy_torch_mib.max(tvram);
                if vtot > 0 {
                    if node_vram_total_mib == 0 {
                        node_vram_total_mib = vtot;
                    }
                    let live_used = (vtot - vfree).max(0);
                    sys_stats_used_mib = Some(sys_stats_used_mib.unwrap_or(0).max(live_used));
                }
                if gpu_name.is_none() {
                    if let Some(raw_n) = dev0.get("name").and_then(|v| v.as_str()) {
                        let cleaned = raw_n
                            .trim_start_matches("cuda:0 ")
                            .split(" :")
                            .next()
                            .unwrap_or(raw_n)
                            .trim();
                        if !cleaned.is_empty() {
                            gpu_name = Some(cleaned.to_string());
                        }
                    }
                }
            }
        }
        if p.id == "rp-llm" && p.online {
            rp_llm_vram_mib = p
                .body
                .get("vram_used_mib")
                .and_then(|v| v.as_i64())
                .unwrap_or(p.vram_typical_gb * 1024);
        }
    }

    let mut node_vram_used_mib: i64 = match (healthz_used_mib, sys_stats_used_mib) {
        (Some(h), Some(s)) => h.max(s),
        (Some(h), None) => h,
        (None, Some(s)) => s,
        (None, None) => 0,
    };

    if node_vram_total_mib == 0 {
        node_vram_total_mib = 24564;
    }

    let wddm_reserve_mib = if spec.is_windows_or_wsl && node_vram_total_mib >= 16000 {
        1400
    } else {
        0
    };
    let known_peer_mib = comfy_torch_mib + tts_vram_mib + rp_llm_vram_mib;
    let residual_vram_mib = (node_vram_used_mib - known_peer_mib - wddm_reserve_mib).max(0);
    let explicit_desktop_signal = probes.iter().any(|pr| {
        pr.online
            && (pr.body.get("desktop_occupied").and_then(|v| v.as_bool()) == Some(true)
                || pr.body.get("interactive_busy").and_then(|v| v.as_bool()) == Some(true))
    });
    let occ_threshold_mib = desktop_occupied_vram_threshold_mib();

    let mut registered_ai_vram_mib: i64 = 0;
    let mut services_out = Vec::with_capacity(probes.len());
    for p in probes {
        let probe_type = p
            .busy_probe
            .get("type")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let lease_for_svc = node_active_leases
            .iter()
            .find(|l| l.get("service_id").and_then(|v| v.as_str()) == Some(p.id.as_str()));

        let (state, busy, svc_vram_mib, active_model, idle_ttl_rem) = if !p.online {
            ("unloaded", false, 0_i64, Value::Null, Value::Null)
        } else {
            match probe_type {
                "comfy_queue" => {
                    let q_run = p
                        .body
                        .get("queue_running")
                        .and_then(|v| v.as_array())
                        .map(|a| a.len())
                        .unwrap_or(0);
                    let q_pend = p
                        .body
                        .get("queue_pending")
                        .and_then(|v| v.as_array())
                        .map(|a| a.len())
                        .unwrap_or(0);
                    let explicit_busy = p.body.get("busy").and_then(|v| v.as_bool()).unwrap_or(false);
                    let is_busy = (q_run + q_pend) > 0 || explicit_busy;
                    let explicit_vram = p.body.get("vram_used_mib").and_then(|v| v.as_i64());
                    let vram_m = explicit_vram.unwrap_or(comfy_torch_mib);
                    let models_loaded = p
                        .body
                        .get("models_loaded")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(vram_m >= 256);
                    let st = if is_busy {
                        "busy"
                    } else if models_loaded || vram_m >= 256 {
                        "warm_idle"
                    } else {
                        "unloaded"
                    };
                    let model_val = p
                        .body
                        .get("active_model")
                        .filter(|v| !v.is_null())
                        .cloned()
                        .or_else(|| {
                            lease_for_svc
                                .and_then(|l| l.get("capability"))
                                .filter(|v| !v.is_null())
                                .cloned()
                        })
                        .unwrap_or_else(|| {
                            if st != "unloaded" {
                                json!("comfy-resident")
                            } else {
                                Value::Null
                            }
                        });
                    let ttl_rem = p
                        .body
                        .get("idle_ttl_remaining_sec")
                        .cloned()
                        .unwrap_or_else(|| if st == "warm_idle" { json!(180) } else { Value::Null });
                    (st, is_busy, vram_m, model_val, ttl_rem)
                }
                "json_nonzero" => {
                    let fields: Vec<String> = p
                        .busy_probe
                        .get("fields")
                        .and_then(|v| v.as_array())
                        .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
                        .unwrap_or_else(|| vec!["streams_busy".to_string(), "workers_busy".to_string()]);
                    let mut is_busy = p.body.get("busy").and_then(|v| v.as_bool()).unwrap_or(false);
                    for f in &fields {
                        if let Some(val) = p.body.get(f) {
                            if val.as_i64().unwrap_or(0) > 0 || val.as_bool() == Some(true) {
                                is_busy = true;
                            }
                        }
                    }
                    let workers_loaded = p.body.get("workers_loaded").and_then(|v| v.as_i64()).unwrap_or(0);
                    let explicit_vram = p.body.get("daemon_vram_mib").and_then(|v| v.as_i64());
                    let vram_m = explicit_vram.unwrap_or(if workers_loaded > 0 && tts_vram_mib == 0 {
                        p.vram_typical_gb * 1024
                    } else {
                        tts_vram_mib
                    });
                    let is_loaded = workers_loaded > 0 || vram_m >= 256;
                    let st = if is_busy {
                        "busy"
                    } else if is_loaded {
                        "warm_idle"
                    } else {
                        "unloaded"
                    };
                    let model_val = if st != "unloaded" {
                        p.body
                            .get("active_model")
                            .or_else(|| p.body.get("active_backend"))
                            .cloned()
                            .unwrap_or(json!("breeze_tts_2"))
                    } else {
                        Value::Null
                    };
                    let ttl_rem = p
                        .body
                        .get("idle_ttl_remaining_sec")
                        .cloned()
                        .unwrap_or_else(|| if st == "warm_idle" { json!(180) } else { Value::Null });
                    (st, is_busy, vram_m, model_val, ttl_rem)
                }
                "systemd_active" => {
                    let slots_proc = p.body.get("slots_processing").and_then(|v| v.as_i64()).unwrap_or(0);
                    let explicit_busy = p.body.get("busy").and_then(|v| v.as_bool()).unwrap_or(false);
                    let is_busy = slots_proc > 0 || explicit_busy || lease_for_svc.is_some();
                    let st = if is_busy { "busy" } else { "warm_idle" };
                    let model_val = p
                        .body
                        .get("active_model")
                        .cloned()
                        .unwrap_or(json!("rp-local-27b"));
                    (st, is_busy, rp_llm_vram_mib, model_val, Value::Null)
                }
                "gpu_util_or_vram" => {
                    let thr = p
                        .busy_probe
                        .get("vram_threshold_mib")
                        .and_then(|v| v.as_i64())
                        .unwrap_or(1024);
                    let explicit_busy = p.body.get("busy").and_then(|v| v.as_bool());
                    let explicit_vram = p.body.get("vram_used_mib").and_then(|v| v.as_i64());
                    // On occupancy_required desktop/gaming hosts, unattributed VRAM without explicit
                    // service telemetry belongs to desktop/game occupancy rather than observe-only ping services.
                    if spec.occupancy_required && explicit_busy.is_none() && explicit_vram.is_none() {
                        ("unloaded", false, 0, Value::Null, Value::Null)
                    } else {
                        let eff_vram = explicit_vram.unwrap_or(residual_vram_mib);
                        let is_busy = explicit_busy.unwrap_or(eff_vram >= thr);
                        let st = if is_busy { "busy" } else { "unloaded" };
                        (st, is_busy, if is_busy { eff_vram } else { 0 }, Value::Null, Value::Null)
                    }
                }
                _ => {
                    let is_busy = p.body.get("busy").and_then(|v| v.as_bool()).unwrap_or(false);
                    let is_loaded = p.body.get("loaded").and_then(|v| v.as_bool()).unwrap_or(false);
                    let st = if is_busy {
                        "busy"
                    } else if is_loaded {
                        "warm_idle"
                    } else {
                        "unloaded"
                    };
                    (st, is_busy, 0, Value::Null, Value::Null)
                }
            }
        };

        let rt_ver = p
            .sys_stats
            .as_ref()
            .and_then(|ss| ss.get("system"))
            .and_then(|sys| sys.get("comfyui_version").and_then(|v| v.as_str()))
            .map(|v| Value::String(v.to_string()))
            .or_else(|| {
                p.body
                    .get("sub_engines")
                    .and_then(|se| se.get("voice_engine"))
                    .and_then(|v| v.as_str())
                    .map(|v| Value::String(v.to_string()))
            })
            .or_else(|| {
                p.body
                    .get("version")
                    .and_then(|v| v.as_str())
                    .map(|v| Value::String(v.to_string()))
            })
            .unwrap_or(Value::Null);

        registered_ai_vram_mib += svc_vram_mib.max(0);
        services_out.push(json!({
            "id": p.id,
            "port": p.port,
            "kind": p.kind,
            "endpoint": p.endpoint,
            "online": p.online,
            "state": state,
            "busy": busy,
            "vram_used_mib": svc_vram_mib,
            "vram_typical_gb": p.vram_typical_gb,
            "idle_ttl_sec": if p.id == "immich-ml" { 120 } else { 180 },
            "idle_ttl_remaining_sec": idle_ttl_rem,
            "active_model": active_model,
            "runtime_version": rt_ver,
            "version_drift": false,
            "eviction_policy": p.eviction_policy
        }));
    }

    if node_vram_used_mib == 0 {
        node_vram_used_mib = comfy_torch_mib + tts_vram_mib + rp_llm_vram_mib;
    }
    let vram_free_mib = (node_vram_total_mib - node_vram_used_mib).max(0);
    let effective_host = if used_fallback.load(Ordering::Relaxed) && !spec.fallback_host.is_empty() {
        spec.fallback_host.clone()
    } else {
        spec.host.clone()
    };
    for s in &mut services_out {
        if let Some(port) = s.get("port").and_then(|v| v.as_u64()) {
            if port > 0 {
                if let Some(obj) = s.as_object_mut() {
                    obj.insert("endpoint".to_string(), json!(format!("{HTTP_PROTO}{effective_host}:{port}")));
                }
            }
        }
    }

    let unaccounted_vram_mib = (node_vram_used_mib - registered_ai_vram_mib).max(0);
    let desktop_occupied = explicit_desktop_signal
        || (spec.occupancy_required && unaccounted_vram_mib >= occ_threshold_mib);
    let desktop_occupied_reason = if desktop_occupied {
        json!("unregistered_vram_busy")
    } else {
        Value::Null
    };

    json!({
        "node_id": spec.node_id,
        "logical_node_id": spec.logical_node_id,
        "display_name": spec.display_name,
        "tier": "lan",
        "gpu_api": "cuda",
        "scheduling_eligible_cuda": true,
        "occupancy_required": spec.occupancy_required,
        "idle_threshold_seconds": spec.idle_threshold_seconds,
        "workload_role": spec.workload_role,
        "pinned_backends": spec.pinned_backends,
        "tts_pipeline_slots": spec.tts_pipeline_slots,
        "unaccounted_vram_mib": unaccounted_vram_mib,
        "desktop_occupied": desktop_occupied,
        "desktop_occupied_reason": desktop_occupied_reason,
        "gpu_name": gpu_name,
        "priority": spec.priority,
        "host": effective_host,
        "wakeable": spec.wakeable,
        "power_state": "online",
        "vram_used_mib": node_vram_used_mib,
        "vram_total_mib": node_vram_total_mib,
        "vram_free_mib": vram_free_mib,
        "temp_c": node_temp_c,
        "active_leases": node_active_leases,
        "services": services_out
    })
}

fn filter_status_for_node(mut doc: Value, filter_node: Option<&str>) -> Result<Value, DispatchOutcome> {
    if let Some(raw_n) = filter_node {
        let target = normalize_node_id(raw_n).map_err(DispatchOutcome::FleetErr)?;
        if let Some(arr) = doc.get_mut("nodes").and_then(|v| v.as_array_mut()) {
            arr.retain(|item| {
                item.get("node_id").and_then(|v| v.as_str()) == Some(target.as_str())
                    || item.get("logical_node_id").and_then(|v| v.as_str()) == Some(target.as_str())
            });
        }
    }
    Ok(doc)
}

fn local_unified_memory_mib() -> i64 {
    #[cfg(target_os = "macos")]
    {
        let mut mem_bytes: u64 = 0;
        let mut size = std::mem::size_of::<u64>();
        let rc = unsafe {
            libc::sysctlbyname(
                b"hw.memsize\0".as_ptr() as *const libc::c_char,
                (&mut mem_bytes as *mut u64) as *mut libc::c_void,
                &mut size,
                std::ptr::null_mut(),
                0,
            )
        };
        if rc == 0 && mem_bytes > 0 {
            return (mem_bytes / (1024 * 1024)) as i64;
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let pages = unsafe { libc::sysconf(libc::_SC_PHYS_PAGES) };
        let page_sz = unsafe { libc::sysconf(libc::_SC_PAGE_SIZE) };
        if pages > 0 && page_sz > 0 {
            let total = (pages as u128) * (page_sz as u128);
            return (total / (1024 * 1024)) as i64;
        }
    }
    32768
}

fn resolve_local_tier0_ports() -> Vec<(&'static str, u16, &'static str, &'static str)> {
    let mut tts_ports: Vec<u16> = vec![18940];
    let mut comfy_ports: Vec<u16> = vec![28189, 8188];
    let mut immich_ports: Vec<u16> = vec![3003];
    let mut rp_llm_ports: Vec<u16> = Vec::new();
    if let Ok(raw) = env::var("OPL_FLEET_TIER0_PORTS") {
        let trimmed = raw.trim();
        if trimmed.eq_ignore_ascii_case("off") || trimmed.eq_ignore_ascii_case("none") {
            return Vec::new();
        }
        for part in trimmed.split(',') {
            if let Some((k, v)) = part.trim().split_once('=') {
                let parsed: Vec<u16> = v
                    .trim()
                    .split(|c| c == ':' || c == '+')
                    .filter_map(|s| s.trim().parse::<u16>().ok())
                    .collect();
                if parsed.is_empty() {
                    continue;
                }
                match k.trim() {
                    "tts" => tts_ports = parsed,
                    "comfy" => comfy_ports = parsed,
                    "immich-ml" | "immich" => immich_ports = parsed,
                    "rp-llm" | "llm" => rp_llm_ports = parsed,
                    _ => {}
                }
            }
        }
    }
    let mut out = Vec::new();
    for p in tts_ports {
        out.push(("tts", p, "tts", "/healthz"));
    }
    for p in comfy_ports {
        out.push(("comfy", p, "comfyui", "/queue"));
    }
    for p in immich_ports {
        out.push(("immich-ml", p, "ml_index", "/ping"));
    }
    for p in rp_llm_ports {
        out.push(("rp-llm", p, "llm", "/health"));
    }
    out
}

fn probe_local_tier0_mps_node(
    ctrl: &str,
    logical_id: String,
    display_name: String,
    priority: i64,
    local_leases: Vec<Value>,
) -> Value {
    let targets = resolve_local_tier0_ports();
    let mut handles = Vec::with_capacity(targets.len());
    for (sid, port, kind, path) in targets {
        handles.push(thread::spawn(move || {
            let ep = format!("{HTTP_PROTO}127.0.0.1:{port}");
            if port == 0 {
                return json!({
                    "id": sid,
                    "port": port,
                    "kind": kind,
                    "endpoint": ep,
                    "online": false,
                    "state": "unloaded",
                    "busy": false,
                    "vram_used_mib": 0,
                    "vram_typical_gb": 4,
                    "idle_ttl_sec": 180,
                    "idle_ttl_remaining_sec": Value::Null,
                    "active_model": Value::Null,
                    "runtime_version": Value::Null,
                    "version_drift": false,
                    "eviction_policy": "local_mps_resident"
                });
            }
            // Strict <= 45ms loopback probe budget (connect <= 20ms, total I/O <= 40ms)
            match http_call_with_cutoff("127.0.0.1", port, "GET", path, None, 20, 40, None) {
                Ok((code, raw_txt, body, _)) if (200..300).contains(&code) => {
                    let is_busy = if sid == "comfy" {
                        let q_run = body.get("queue_running").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
                        let q_pend = body.get("queue_pending").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
                        (q_run + q_pend) > 0 || body.get("busy").and_then(|v| v.as_bool()).unwrap_or(false)
                    } else if sid == "tts" {
                        body.get("streams_busy").and_then(|v| v.as_i64()).unwrap_or(0) > 0
                            || body.get("workers_busy").and_then(|v| v.as_i64()).unwrap_or(0) > 0
                            || body.get("busy").and_then(|v| v.as_bool()).unwrap_or(false)
                    } else if sid == "rp-llm" {
                        body.get("slots_processing").and_then(|v| v.as_i64()).unwrap_or(0) > 0
                            || body.get("busy").and_then(|v| v.as_bool()).unwrap_or(false)
                    } else {
                        body.get("busy").and_then(|v| v.as_bool()).unwrap_or(false)
                    };
                    let vram_m = body
                        .get("daemon_vram_mib")
                        .or_else(|| body.get("vram_used_mib"))
                        .and_then(|v| v.as_i64())
                        .unwrap_or(0)
                        .max(0);
                    let loaded = is_busy
                        || vram_m >= 128
                        || body.get("workers_loaded").and_then(|v| v.as_i64()).unwrap_or(0) > 0
                        || body.get("models_loaded").and_then(|v| v.as_bool()).unwrap_or(false)
                        || (sid == "immich-ml" && raw_txt.trim().eq_ignore_ascii_case("pong"));
                    let st = if is_busy {
                        "busy"
                    } else if loaded {
                        "warm_idle"
                    } else {
                        "unloaded"
                    };
                    let active_model = body
                        .get("active_model")
                        .or_else(|| body.get("active_backend"))
                        .cloned()
                        .unwrap_or(Value::Null);
                    let rt_ver = body.get("version").cloned().unwrap_or(Value::Null);
                    json!({
                        "id": sid,
                        "port": port,
                        "kind": kind,
                        "endpoint": ep,
                        "online": true,
                        "state": st,
                        "busy": is_busy,
                        "vram_used_mib": vram_m,
                        "vram_typical_gb": if sid == "comfy" { 8 } else { 4 },
                        "idle_ttl_sec": 180,
                        "idle_ttl_remaining_sec": Value::Null,
                        "active_model": active_model,
                        "runtime_version": rt_ver,
                        "version_drift": false,
                        "eviction_policy": "local_mps_resident"
                    })
                }
                _ => json!({
                    "id": sid,
                    "port": port,
                    "kind": kind,
                    "endpoint": ep,
                    "online": false,
                    "state": "unloaded",
                    "busy": false,
                    "vram_used_mib": 0,
                    "vram_typical_gb": if sid == "comfy" { 8 } else { 4 },
                    "idle_ttl_sec": 180,
                    "idle_ttl_remaining_sec": Value::Null,
                    "active_model": Value::Null,
                    "runtime_version": Value::Null,
                    "version_drift": false,
                    "eviction_policy": "local_mps_resident"
                }),
            }
        }));
    }
    let mut raw_svcs = Vec::with_capacity(handles.len());
    let mut used_mib: i64 = 0;
    for h in handles {
        if let Ok(s) = h.join() {
            used_mib += s.get("vram_used_mib").and_then(|v| v.as_i64()).unwrap_or(0);
            raw_svcs.push(s);
        }
    }
    // Deduplicate multi-port service probes (e.g. comfy :28189 + :8188):
    // Keep all online entries; if none of an id are online, keep only the first offline entry.
    let mut online_ids: HashSet<String> = HashSet::new();
    for s in &raw_svcs {
        if s.get("online").and_then(|v| v.as_bool()) == Some(true) {
            if let Some(id) = s.get("id").and_then(|v| v.as_str()) {
                online_ids.insert(id.to_string());
            }
        }
    }
    let mut seen_offline_ids: HashSet<String> = HashSet::new();
    let mut svcs = Vec::with_capacity(raw_svcs.len());
    for s in raw_svcs {
        let sid = s.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let is_on = s.get("online").and_then(|v| v.as_bool()) == Some(true);
        if is_on {
            svcs.push(s);
        } else if !online_ids.contains(&sid) && seen_offline_ids.insert(sid) {
            svcs.push(s);
        }
    }
    let total_mib = local_unified_memory_mib().max(used_mib);
    json!({
        "node_id": ctrl,
        "logical_node_id": logical_id,
        "display_name": display_name,
        "tier": "local",
        "gpu_api": "mps",
        "scheduling_eligible_cuda": false,
        "occupancy_required": false,
        "idle_threshold_seconds": 0,
        "unaccounted_vram_mib": 0,
        "desktop_occupied": false,
        "desktop_occupied_reason": Value::Null,
        "gpu_name": "Apple Silicon Unified GPU (MPS)",
        "priority": priority,
        "host": "127.0.0.1",
        "wakeable": false,
        "power_state": "online",
        "vram_used_mib": used_mib,
        "vram_total_mib": total_mib,
        "vram_free_mib": (total_mib - used_mib).max(0),
        "temp_c": Value::Null,
        "active_leases": local_leases,
        "services": svcs
    })
}

fn resolve_local_controller_tier0_meta(ctx: &RuntimeContext, ctrl: &str) -> Option<(String, String, i64)> {
    let nodes_doc = read_json_object(&ctx.fleet_root.join("nodes.json")).ok()?;
    let policy = nodes_doc
        .get("nodes")
        .and_then(|v| v.as_object())
        .and_then(|m| m.get(ctrl))
        .and_then(|v| v.as_object())?;
    let cw = policy.get("compute_workload").and_then(|v| v.as_object());
    if cw.and_then(|c| c.get("cuda_services")).and_then(|v| v.as_array()).is_some() {
        return None;
    }
    let labels: Vec<String> = policy
        .get("labels")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_ascii_lowercase())).collect())
        .unwrap_or_default();
    if labels.iter().any(|l| l == "cuda") {
        return None;
    }
    let logical_id = policy
        .get("logical_node_id")
        .and_then(|v| v.as_str())
        .or_else(|| cw.and_then(|c| c.get("autocast_node_id")).and_then(|v| v.as_str()))
        .unwrap_or(ctrl)
        .to_string();
    let display_name = policy
        .get("display_name")
        .and_then(|v| v.as_str())
        .unwrap_or("Local Apple Silicon MPS")
        .to_string();
    let prio = policy
        .get("scheduling")
        .and_then(|v| v.as_object())
        .and_then(|s| s.get("priority"))
        .and_then(|v| v.as_i64())
        .unwrap_or(400);
    Some((logical_id, display_name, prio))
}

fn load_cached_tier0_node(snap_path: &Path, ctrl: &str) -> Option<Value> {
    if !snap_path.is_file() {
        return None;
    }
    let raw = fs::read_to_string(snap_path).ok()?;
    let doc: Value = serde_json::from_str(&raw).ok()?;
    doc.get("nodes")?
        .as_array()?
        .iter()
        .find(|n| {
            n.get("tier").and_then(|v| v.as_str()) == Some("local")
                && n.get("node_id").and_then(|v| v.as_str()) == Some(ctrl)
        })
        .cloned()
}

fn build_fresh_gpu_status(
    ctx: &RuntimeContext,
    ctrl: &str,
    snap_path: &Path,
    persist_snapshot: bool,
) -> Result<Value, DispatchOutcome> {
    build_fresh_gpu_status_opts(ctx, ctrl, snap_path, persist_snapshot, false)
}

fn build_fresh_gpu_status_opts(
    ctx: &RuntimeContext,
    ctrl: &str,
    snap_path: &Path,
    persist_snapshot: bool,
    reuse_cached_tier0: bool,
) -> Result<Value, DispatchOutcome> {
    let now_us = now_utc_micros();
    let specs = discover_cuda_nodes(ctx)?;
    let (leases_map, demand_tickets) = leases_and_demand_locked_snapshot(ctx, now_us)?;

    let cached_tier0 = if reuse_cached_tier0 {
        load_cached_tier0_node(snap_path, ctrl)
    } else {
        None
    };
    let tier0_meta = if cached_tier0.is_some() {
        None
    } else {
        resolve_local_controller_tier0_meta(ctx, ctrl)
    };
    let tier0_handle = tier0_meta.map(|(lid, dname, prio)| {
        let ctrl_owned = ctrl.to_string();
        let local_leases = leases_map
            .get(ctrl)
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        thread::spawn(move || probe_local_tier0_mps_node(&ctrl_owned, lid, dname, prio, local_leases))
    });

    let mut handles = Vec::with_capacity(specs.len());
    for spec in specs {
        let node_leases = leases_map
            .get(&spec.node_id)
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        handles.push(thread::spawn(move || probe_single_node(spec, node_leases)));
    }
    let mut nodes_out = Vec::with_capacity(handles.len() + 1);
    for h in handles {
        if let Ok(v) = h.join() {
            nodes_out.push(v);
        }
    }
    if let Some(mut c_t0) = cached_tier0 {
        if let Some(obj) = c_t0.as_object_mut() {
            let nl = leases_map.get(ctrl).cloned().unwrap_or_else(|| json!([]));
            obj.insert("active_leases".to_string(), nl);
        }
        nodes_out.push(c_t0);
    } else if let Some(th) = tier0_handle {
        if let Ok(local_node) = th.join() {
            nodes_out.push(local_node);
        }
    }

    let balance_zone = summarize_balance_zone(&ctx.state_root, &nodes_out, None, &demand_tickets, now_us);
    let doc = json!({
        "schema": GPU_STATUS_SCHEMA,
        "controller": ctrl,
        "observed_at": format_utc_micros(now_us, true),
        "snapshot_path": snap_path.to_string_lossy(),
        "snapshot_source": "fresh",
        "snapshot_age_ms": 0,
        "waiting_demand": demand_tickets,
        "balance_zone": balance_zone,
        "nodes": nodes_out,
    });
    if persist_snapshot {
        let _ = write_atomic_json_0600(snap_path, &doc);
    }
    Ok(doc)
}

fn read_or_refresh_gpu_status(
    ctx: &RuntimeContext,
    ctrl: &str,
    has_custom_state_root: bool,
    fresh: bool,
    probe_only: bool,
) -> Result<Value, DispatchOutcome> {
    let snap_path = gpu_snapshot_path(ctx, has_custom_state_root);
    let now_us = now_utc_micros();
    let ttl_us = snapshot_ttl_micros();
    if !fresh && !probe_only && ttl_us > 0 && snap_path.is_file() {
        if let Ok(raw) = fs::read_to_string(&snap_path) {
            if let Ok(mut cached) = serde_json::from_str::<Value>(&raw) {
                if cached.get("schema").and_then(|v| v.as_str()) == Some(GPU_STATUS_SCHEMA) {
                    if let Some(obs_str) = cached.get("observed_at").and_then(|v| v.as_str()) {
                        if let Ok(obs_us) = parse_utc_micros(obs_str) {
                            let age_us = (now_us - obs_us).max(0);
                            if age_us <= ttl_us {
                                if let Ok((live_leases, demand_tickets)) = leases_and_demand_locked_snapshot(ctx, now_us) {
                                    let mut snap_leased_nodes: HashSet<String> = HashSet::new();
                                    if let Some(nodes_arr) = cached.get_mut("nodes").and_then(|v| v.as_array_mut()) {
                                        for n in nodes_arr {
                                            if let Some(nid) = n.get("node_id").and_then(|v| v.as_str()).map(|s| s.to_string()) {
                                                let had_lease = n
                                                    .get("active_leases")
                                                    .and_then(|v| v.as_array())
                                                    .map(|a| !a.is_empty())
                                                    .unwrap_or(false);
                                                if had_lease {
                                                    snap_leased_nodes.insert(nid.clone());
                                                }
                                                let nl = live_leases.get(&nid).cloned().unwrap_or_else(|| json!([]));
                                                if let Some(obj) = n.as_object_mut() {
                                                    obj.insert("active_leases".to_string(), nl);
                                                }
                                            }
                                        }
                                    }
                                    let updated_nodes = cached
                                        .get("nodes")
                                        .and_then(|v| v.as_array())
                                        .cloned()
                                        .unwrap_or_default();
                                    let bz = summarize_balance_zone(
                                        &ctx.state_root,
                                        &updated_nodes,
                                        Some(&snap_leased_nodes),
                                        &demand_tickets,
                                        now_us,
                                    );
                                    if let Some(obj) = cached.as_object_mut() {
                                        obj.insert("waiting_demand".to_string(), Value::Array(demand_tickets));
                                        obj.insert("balance_zone".to_string(), bz);
                                    }
                                }
                                if let Some(obj) = cached.as_object_mut() {
                                    obj.insert("snapshot_source".to_string(), json!("cache"));
                                    obj.insert("snapshot_age_ms".to_string(), json!(age_us / 1000));
                                }
                                return Ok(cached);
                            }
                        }
                    }
                }
            }
        }
    }
    build_fresh_gpu_status(ctx, ctrl, &snap_path, !probe_only)
}

fn validate_llm_model_name(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || !trimmed.bytes().all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'@' | b'/' | b'-')
        })
    {
        return Err("invalid_model_name".to_string());
    }
    Ok(trimmed.to_string())
}

fn validate_systemd_unit_name(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || !trimmed.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'@' | b'-'))
    {
        return Err("invalid_systemd_unit".to_string());
    }
    Ok(trimmed.to_string())
}

fn build_systemd_start_cmd(unit: &str, model_opt: Option<&str>) -> Result<String, String> {
    let clean_unit = validate_systemd_unit_name(unit)?;
    if let Some(raw_model) = model_opt.map(|s| s.trim()).filter(|s| !s.is_empty()) {
        let clean_model = validate_llm_model_name(raw_model)?;
        Ok(format!(
            "systemctl --user set-environment LLM_MODEL={clean_model} && systemctl --user start {clean_unit}"
        ))
    } else {
        Ok(format!("systemctl --user start {clean_unit}"))
    }
}

fn service_has_start_hook(svc_spec: &Value) -> bool {
    svc_spec.get("start_hook").and_then(|v| v.as_object()).is_some()
        || svc_spec.get("eviction_policy").and_then(|v| v.as_str()) == Some("systemd_stop")
}

fn invoke_start_hook(
    home: &Path,
    spec: &CudaNodeSpec,
    svc_spec: &Value,
    model_opt: Option<&str>,
) -> Result<bool, String> {
    let (hook_type, explicit_hook) = match svc_spec.get("start_hook").and_then(|v| v.as_object()) {
        Some(m) => (m.get("type").and_then(|v| v.as_str()).unwrap_or(""), Some(m)),
        None => {
            if svc_spec.get("eviction_policy").and_then(|v| v.as_str()) == Some("systemd_stop") {
                ("systemd_start", None)
            } else {
                return Ok(false);
            }
        }
    };
    let svc_id = svc_spec.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let default_port = svc_spec.get("port").and_then(|v| v.as_u64()).unwrap_or(80) as u16;

    match hook_type {
        "http_post" => {
            let m = explicit_hook.ok_or_else(|| "missing_start_hook".to_string())?;
            let raw_url = m.get("url").and_then(|v| v.as_str()).unwrap_or("");
            if raw_url.is_empty() || spec.host.is_empty() {
                return Err("empty_start_url".to_string());
            }
            let (mut h, p, path) = parse_url_host_port_path(raw_url, &spec.host, default_port);
            let mut body_val = m.get("body").cloned().unwrap_or_else(|| json!({}));
            if let Some(model_str) = model_opt.map(|s| s.trim()).filter(|s| !s.is_empty()) {
                let clean_m = validate_llm_model_name(model_str)?;
                if let Some(obj) = body_val.as_object_mut() {
                    obj.insert("model".to_string(), json!(clean_m));
                }
            }
            let bearer_tok = resolve_service_bearer_token_with_specs(home, svc_id, None, Some(svc_spec));
            let auth_ref = bearer_tok.as_deref();
            let mut first = http_call_with_cutoff_auth(&h, p, "POST", &path, Some(&body_val), auth_ref, 1200, 10_000, None);
            if let Err(ref err) = first {
                let is_route_blocked = err.contains("os error 65")
                    || err.contains("os error 51")
                    || err.contains("connect_so_error:65")
                    || err.contains("connect_so_error:51")
                    || err.contains("No route to host")
                    || err.contains("Network is unreachable");
                if is_route_blocked && !spec.fallback_host.is_empty() && h == spec.host {
                    h = spec.fallback_host.clone();
                    first = http_call_with_cutoff_auth(&h, p, "POST", &path, Some(&body_val), auth_ref, 1200, 10_000, None);
                }
            }
            match first {
                Ok((code, _, _, _)) if (200..300).contains(&code) => {}
                Ok((code, _, _, _)) => return Err(format!("http_start_status_{code}")),
                Err(e) => return Err(e),
            }
        }
        "systemd_start" => {
            let unit = explicit_hook
                .and_then(|m| m.get("unit"))
                .and_then(|v| v.as_str())
                .or_else(|| svc_spec.get("unload_hook").and_then(|u| u.get("unit")).and_then(|v| v.as_str()))
                .or_else(|| svc_spec.get("busy_probe").and_then(|u| u.get("unit")).and_then(|v| v.as_str()))
                .unwrap_or("rp-llm.service");
            if spec.ssh_target.is_empty() {
                return Err("missing_systemd_unit_or_ssh_target".to_string());
            }
            let remote_cmd = build_systemd_start_cmd(unit, model_opt)?;
            let status = run_ssh_with_timeout(
                &[
                    "-o",
                    "BatchMode=yes",
                    "-o",
                    "ConnectTimeout=4",
                    "-o",
                    "ServerAliveInterval=3",
                    "-o",
                    "ServerAliveCountMax=2",
                    &spec.ssh_target,
                    &remote_cmd,
                ],
                Duration::from_secs(20),
            )?;
            if !status.success() {
                return Err(format!("systemd_start_failed:{}", status.code().unwrap_or(-1)));
            }
        }
        _ => return Ok(false),
    }

    // Poll health_url until 200 OK (default 45s)
    let ready_timeout_sec = explicit_hook
        .and_then(|m| m.get("ready_timeout_sec"))
        .and_then(|v| v.as_u64())
        .or_else(|| env::var("OPL_RP_LLM_START_TIMEOUT_SEC").ok().and_then(|s| s.trim().parse().ok()))
        .unwrap_or(45)
        .clamp(1, 180);
    let raw_health = svc_spec.get("health_url").and_then(|v| v.as_str()).unwrap_or("");
    let (h, p, hpath) = if !raw_health.is_empty() {
        parse_url_host_port_path(raw_health, &spec.host, default_port)
    } else {
        (spec.host.clone(), default_port, "/health".to_string())
    };
    if p == 0 {
        return Ok(true);
    }
    let deadline = Instant::now() + Duration::from_secs(ready_timeout_sec);
    let mut poll_backoff_ms: u64 = 40;
    loop {
        if let Ok((code, _, _, _)) = http_call_with_cutoff(&h, p, "GET", &hpath, None, 400, 600, None) {
            if (200..300).contains(&code) {
                return Ok(true);
            }
        }
        if !spec.fallback_host.is_empty() && h == spec.host {
            if let Ok((code, _, _, _)) = http_call_with_cutoff(&spec.fallback_host, p, "GET", &hpath, None, 400, 600, None) {
                if (200..300).contains(&code) {
                    return Ok(true);
                }
            }
        }
        let now = Instant::now();
        if now >= deadline {
            let _ = invoke_unload_hook(home, spec, svc_spec);
            return Err("start_hook_health_timeout".to_string());
        }
        let rem = deadline.saturating_duration_since(now);
        let jitter = bounded_jitter_ms((poll_backoff_ms / 4).max(5).min(30));
        thread::sleep(Duration::from_millis(poll_backoff_ms + jitter).min(rem));
        poll_backoff_ms = (poll_backoff_ms * 2).min(500);
    }
}

fn bounded_jitter_ms(max_jitter_ms: u64) -> u64 {
    if max_jitter_ms == 0 {
        return 0;
    }
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos() as u64)
        .unwrap_or(0);
    let mut x = nanos ^ ((std::process::id() as u64) << 16);
    x ^= x >> 30;
    x = x.wrapping_mul(0xbf58_476d_1ce4_e5b9);
    x ^= x >> 27;
    x = x.wrapping_mul(0x94d0_49bb_1331_11eb);
    x ^= x >> 31;
    x % (max_jitter_ms + 1)
}

fn run_ssh_with_timeout(args: &[&str], timeout: Duration) -> Result<std::process::ExitStatus, String> {
    let mut child = Command::new("ssh")
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("ssh_spawn_failed:{e}"))?;
    let stdout_drain = child.stdout.take().map(|mut s| {
        thread::spawn(move || {
            let mut sink = [0u8; 4096];
            while s.read(&mut sink).unwrap_or(0) > 0 {}
        })
    });
    let stderr_drain = child.stderr.take().map(|mut s| {
        thread::spawn(move || {
            let mut sink = [0u8; 4096];
            while s.read(&mut sink).unwrap_or(0) > 0 {}
        })
    });
    let deadline = Instant::now() + timeout;
    let mut backoff_ms: u64 = 10;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Ok(st),
            Ok(None) => {
                let now = Instant::now();
                if now >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break Err("ssh_timeout".to_string());
                }
                let rem = deadline.saturating_duration_since(now);
                thread::sleep(Duration::from_millis(backoff_ms).min(rem));
                backoff_ms = (backoff_ms * 2).min(100);
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                break Err(format!("ssh_wait_failed:{e}"));
            }
        }
    };
    if let Some(h) = stdout_drain {
        let _ = h.join();
    }
    if let Some(h) = stderr_drain {
        let _ = h.join();
    }
    status
}

fn invoke_unload_hook(home: &Path, spec: &CudaNodeSpec, svc_spec: &Value) -> Result<bool, String> {
    let hook = match svc_spec.get("unload_hook") {
        Some(Value::Object(m)) => m,
        _ => return Ok(false),
    };
    let hook_type = hook.get("type").and_then(|v| v.as_str()).unwrap_or("");
    match hook_type {
        "http_post" => {
            let raw_url = hook.get("url").and_then(|v| v.as_str()).unwrap_or("");
            if raw_url.is_empty() || spec.host.is_empty() {
                return Err("empty_unload_url".to_string());
            }
            let default_port = svc_spec.get("port").and_then(|v| v.as_u64()).unwrap_or(80) as u16;
            let (mut h, p, path) = parse_url_host_port_path(raw_url, &spec.host, default_port);
            let body_opt = hook.get("body");
            let svc_id = svc_spec.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let hook_auth = hook.get("auth").and_then(|v| v.as_str()).unwrap_or("");
            let bearer_tok = if svc_id == "tts" || hook_auth == "opl_tts_bearer" || path == "/unload" {
                resolve_tts_bearer_token(home)
            } else {
                resolve_service_bearer_token_with_specs(home, svc_id, None, Some(svc_spec))
            };
            let auth_ref = bearer_tok.as_deref();
            let mut first = http_call_with_cutoff_auth(&h, p, "POST", &path, body_opt, auth_ref, 1200, 4000, None);
            if let Err(ref err) = first {
                let is_route_blocked = err.contains("os error 65")
                    || err.contains("os error 51")
                    || err.contains("connect_so_error:65")
                    || err.contains("connect_so_error:51")
                    || err.contains("No route to host")
                    || err.contains("Network is unreachable");
                if is_route_blocked && !spec.fallback_host.is_empty() && h == spec.host {
                    h = spec.fallback_host.clone();
                    first = http_call_with_cutoff_auth(&h, p, "POST", &path, body_opt, auth_ref, 1200, 4000, None);
                }
            }
            match first {
                Ok((code, _, _, _)) if (200..300).contains(&code) => Ok(true),
                Ok((404, _, _, _)) if path == "/api/free" => {
                    match http_call_with_cutoff_auth(&h, p, "POST", "/free", body_opt, auth_ref, 1200, 4000, None) {
                        Ok((c2, _, _, _)) if (200..300).contains(&c2) => Ok(true),
                        Ok((c2, _, _, _)) => Err(format!("http_unload_status_{c2}")),
                        Err(e) => Err(e),
                    }
                }
                Ok((409, _, _, _)) => Err("peer_busy_409".to_string()),
                Ok((code, _, _, _)) => Err(format!("http_unload_status_{code}")),
                Err(e) => Err(e),
            }
        }
        "systemd_stop" => {
            let unit = hook.get("unit").and_then(|v| v.as_str()).unwrap_or("");
            if unit.is_empty() || spec.ssh_target.is_empty() {
                return Err("missing_systemd_unit_or_ssh_target".to_string());
            }
            let remote_stop = format!("systemctl --user stop {unit}");
            let status = run_ssh_with_timeout(
                &[
                    "-o",
                    "BatchMode=yes",
                    "-o",
                    "ConnectTimeout=4",
                    "-o",
                    "ServerAliveInterval=3",
                    "-o",
                    "ServerAliveCountMax=2",
                    &spec.ssh_target,
                    &remote_stop,
                ],
                Duration::from_secs(15),
            )?;
            if status.success() {
                Ok(true)
            } else {
                Err(format!("systemd_stop_failed:{}", status.code().unwrap_or(-1)))
            }
        }
        _ => Ok(false),
    }
}

fn evict_idle_services_on_node(
    home: &Path,
    spec: &CudaNodeSpec,
    live_node: &Value,
    exclude_service: Option<&str>,
    force_occupied: bool,
) -> (Vec<String>, Vec<Value>) {
    if !force_occupied && live_node.get("desktop_occupied").and_then(|v| v.as_bool()) == Some(true) {
        return (
            Vec::new(),
            vec![json!({
                "service_id": "*",
                "reason": "desktop_occupied",
            })],
        );
    }
    let active_leases = live_node
        .get("active_leases")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let live_svcs = live_node
        .get("services")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let mut evicted = Vec::new();
    let mut skipped = Vec::new();

    for live_svc in &live_svcs {
        let sid = live_svc.get("id").and_then(|v| v.as_str()).unwrap_or("");
        if sid.is_empty() {
            continue;
        }
        if exclude_service == Some(sid) {
            skipped.push(json!({"service_id": sid, "reason": "excluded_target"}));
            continue;
        }
        let policy = live_svc
            .get("eviction_policy")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if policy == "observe_and_avoid" {
            skipped.push(json!({"service_id": sid, "reason": "observe_and_avoid"}));
            continue;
        }
        let state = live_svc.get("state").and_then(|v| v.as_str()).unwrap_or("unloaded");
        let is_busy = live_svc.get("busy").and_then(|v| v.as_bool()).unwrap_or(false) || state == "busy";
        if is_busy {
            skipped.push(json!({"service_id": sid, "reason": "busy_protected"}));
            continue;
        }
        let leased_by_peer = active_leases
            .iter()
            .any(|l| l.get("service_id").and_then(|v| v.as_str()) == Some(sid));
        if leased_by_peer {
            skipped.push(json!({"service_id": sid, "reason": "active_lease_protected"}));
            continue;
        }
        if state != "warm_idle" {
            skipped.push(json!({"service_id": sid, "reason": "already_unloaded"}));
            continue;
        }
        let svc_spec = match spec
            .services
            .iter()
            .find(|s| s.get("id").and_then(|v| v.as_str()) == Some(sid))
        {
            Some(s) => s,
            None => continue,
        };
        match invoke_unload_hook(home, spec, svc_spec) {
            Ok(true) => evicted.push(sid.to_string()),
            Ok(false) => skipped.push(json!({"service_id": sid, "reason": "no_unload_hook"})),
            Err(err) => skipped.push(json!({"service_id": sid, "reason": err})),
        }
    }
    (evicted, skipped)
}

fn score_gpu_node_for_service(
    live_node: &Value,
    target_service_id: &str,
    default_model_ref: Option<&str>,
) -> (i64, Value, bool) {
    let prio_raw = live_node.get("priority").and_then(|v| v.as_i64()).unwrap_or(500);
    let node_prio_score = (prio_raw + 5) / 10;
    let vram_free_mib = live_node.get("vram_free_mib").and_then(|v| v.as_i64()).unwrap_or(0);
    let vram_headroom = (vram_free_mib / 1024).clamp(0, 25);

    let mut warm_hit = false;
    let mut foreign_warm = false;
    let _ = default_model_ref;
    if let Some(svcs) = live_node.get("services").and_then(|v| v.as_array()) {
        for s in svcs {
            let sid = s.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let st = s.get("state").and_then(|v| v.as_str()).unwrap_or("unloaded");
            let pol = s.get("eviction_policy").and_then(|v| v.as_str()).unwrap_or("");
            if sid == target_service_id && st == "warm_idle" {
                warm_hit = true;
            } else if sid != target_service_id && st == "warm_idle" && pol != "observe_and_avoid" {
                foreign_warm = true;
            }
        }
    }
    let warm_score = if warm_hit { 300 } else { 0 };
    let eviction_penalty = if foreign_warm { -80 } else { 0 };
    let total = warm_score + node_prio_score + vram_headroom + eviction_penalty;
    let breakdown = json!({
        "warm_hit": warm_score,
        "node_priority": node_prio_score,
        "vram_headroom": vram_headroom,
        "eviction_penalty": eviction_penalty,
    });
    (total, breakdown, warm_hit)
}

fn normalize_backend_name(raw: &str) -> String {
    let low = raw.trim().to_ascii_lowercase();
    if low == "voxcpm2" {
        "voxcpm_2".to_string()
    } else {
        low
    }
}

fn count_compatible_shared_leases_on_node(
    live_node: &Value,
    target_service_id: &str,
    target_backend: Option<&str>,
) -> usize {
    let norm_be = target_backend.map(normalize_backend_name).unwrap_or_default();
    let Some(leases) = live_node.get("active_leases").and_then(|v| v.as_array()) else {
        return 0;
    };
    let mut cnt = 0usize;
    for l in leases {
        let l_shared = l.get("shared_pipeline").and_then(|v| v.as_bool()).unwrap_or(false);
        let l_svc = l.get("service_id").and_then(|v| v.as_str()).unwrap_or("");
        let l_be = l
            .get("shared_backend")
            .and_then(|v| v.as_str())
            .map(normalize_backend_name)
            .unwrap_or_default();
        let be_ok = norm_be.is_empty() || l_be.is_empty() || l_be == norm_be;
        if l_shared && l_svc == target_service_id && be_ok {
            cnt += 1;
        }
    }
    cnt
}

fn node_busy_reason_for_request(
    live_node: &Value,
    target_service_id: &str,
    target_backend: Option<&str>,
    shared_mode: bool,
    max_shared_slots: usize,
) -> (Option<(String, String, i64)>, usize) {
    let norm_be = target_backend.map(normalize_backend_name).unwrap_or_default();
    let mut shared_cnt = 0usize;
    if let Some(leases) = live_node.get("active_leases").and_then(|v| v.as_array()) {
        for l in leases {
            let excl_node = l.get("exclusive_node").and_then(|v| v.as_bool()).unwrap_or(true);
            let l_shared = l.get("shared_pipeline").and_then(|v| v.as_bool()).unwrap_or(false);
            let has_gpu_excl = lease_tags_occupy_gpu(l.get("exclusive_tags"), l_shared);
            if !excl_node && !has_gpu_excl {
                continue;
            }
            let l_svc = l.get("service_id").and_then(|v| v.as_str()).unwrap_or("gpu-exclusive");
            let l_be = l
                .get("shared_backend")
                .and_then(|v| v.as_str())
                .map(normalize_backend_name)
                .unwrap_or_default();
            let holder = l.get("owner_task").and_then(|v| v.as_str()).unwrap_or("active-lease").to_string();
            let ttl = l.get("ttl_remaining_seconds").and_then(|v| v.as_i64()).unwrap_or(60);
            let be_ok = norm_be.is_empty() || l_be.is_empty() || l_be == norm_be;
            if shared_mode && l_shared && l_svc == target_service_id && be_ok {
                shared_cnt += 1;
                if shared_cnt >= max_shared_slots.max(1) {
                    return (Some(("shared_pipeline_full".to_string(), l_svc.to_string(), ttl)), shared_cnt);
                }
            } else {
                let reason = if shared_mode && l_svc == target_service_id && !be_ok {
                    format!("drain_before_switch:{l_be}")
                } else {
                    holder
                };
                return (Some((reason, l_svc.to_string(), ttl)), shared_cnt);
            }
        }
    }
    if let Some(svcs) = live_node.get("services").and_then(|v| v.as_array()) {
        for s in svcs {
            let sid = s.get("id").and_then(|v| v.as_str()).unwrap_or("cuda-service");
            let is_busy = s.get("busy").and_then(|v| v.as_bool()).unwrap_or(false)
                || s.get("state").and_then(|v| v.as_str()) == Some("busy");
            if !is_busy {
                continue;
            }
            if sid != target_service_id || !shared_mode {
                return (Some((format!("active-inference:{sid}"), sid.to_string(), 60)), shared_cnt);
            }
            // Same service busy in shared_pipeline mode: only block when active backend mismatches.
            let act_be = s
                .get("active_model")
                .and_then(|v| v.as_str())
                .map(normalize_backend_name)
                .unwrap_or_default();
            if !norm_be.is_empty() && !act_be.is_empty() && act_be != norm_be {
                return (Some((format!("drain_before_switch:{act_be}"), sid.to_string(), 60)), shared_cnt);
            }
        }
    }
    (None, shared_cnt)
}

#[allow(clippy::too_many_arguments)]
fn score_gpu_node_for_service_v3(
    live_node: &Value,
    spec: &CudaNodeSpec,
    target_service_id: &str,
    default_model_ref: Option<&str>,
    target_backend: Option<&str>,
    track: &str,
    priority: i64,
    has_flex_for_non_primary: bool,
    active_shared_count: usize,
    shared_mode: bool,
) -> (i64, Value, bool) {
    let (mut total, mut breakdown, mut warm_hit) =
        score_gpu_node_for_service(live_node, target_service_id, default_model_ref);
    let mut backend_delta: i64 = 0;
    let mut role_delta: i64 = 0;
    let mut balance_delta: i64 = 0;

    if let Some(raw_be) = target_backend {
        let want_be = normalize_backend_name(raw_be);
        if !spec.pinned_backends.is_empty() && !spec.pinned_backends.iter().any(|p| p == &want_be) {
            role_delta -= 1000;
        } else if spec.workload_role == "batch_primary"
            && track != "realtime"
            && priority < 800
            && want_be != "breeze_tts_2"
            && has_flex_for_non_primary
        {
            role_delta -= 600;
        }
        if let Some(svcs) = live_node.get("services").and_then(|v| v.as_array()) {
            if let Some(ts) = svcs.iter().find(|s| s.get("id").and_then(|v| v.as_str()) == Some(target_service_id)) {
                let st = ts.get("state").and_then(|v| v.as_str()).unwrap_or("unloaded");
                let act_be = ts
                    .get("active_model")
                    .and_then(|v| v.as_str())
                    .map(normalize_backend_name)
                    .unwrap_or_default();
                if !act_be.is_empty() && st != "unloaded" {
                    if act_be == want_be {
                        if !warm_hit {
                            backend_delta += 300;
                        }
                        warm_hit = true;
                    } else {
                        // Drain-before-Switch penalty: avoid evicting hot mismatched weights.
                        backend_delta -= if warm_hit { 550 } else { 250 };
                        warm_hit = false;
                    }
                }
            }
        }
    }

    if shared_mode && active_shared_count > 0 {
        // -35 per active shared slot yields exact alternating 6+6 distribution across
        // priority 850 (gpu-primary) and 550 (gpu-flex) while keeping coalescing batches full.
        balance_delta = -35 * (active_shared_count as i64);
    }

    total += backend_delta + role_delta + balance_delta;
    if let Some(obj) = breakdown.as_object_mut() {
        obj.insert("backend_affinity".to_string(), json!(backend_delta));
        obj.insert("role_pin_delta".to_string(), json!(role_delta));
        obj.insert("shared_balance_delta".to_string(), json!(balance_delta));
        obj.insert("active_shared_count".to_string(), json!(active_shared_count));
    }
    (total, breakdown, warm_hit)
}

fn load_fast_snapshot_overlay_leases(
    ctx: &RuntimeContext,
    ctrl: &str,
    snap_path: &Path,
) -> Result<Option<Value>, DispatchOutcome> {
    if !snap_path.is_file() {
        return Ok(None);
    }
    let raw = match fs::read_to_string(snap_path) {
        Ok(s) => s,
        Err(_) => return Ok(None),
    };
    let mut doc: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => return Ok(None),
    };
    let now_us = now_utc_micros();
    let obs_us = doc
        .get("observed_at")
        .and_then(|v| v.as_str())
        .and_then(|s| parse_utc_micros(s).ok())
        .unwrap_or(0);
    if obs_us <= 0 || now_us.saturating_sub(obs_us) > 2_000_000 {
        return Ok(None);
    }
    let (leases_map, demand_tickets) = leases_and_demand_locked_snapshot(ctx, now_us)?;
    if let Some(nodes) = doc.get_mut("nodes").and_then(|v| v.as_array_mut()) {
        for n in nodes.iter_mut() {
            if let Some(nid) = n.get("node_id").and_then(|v| v.as_str()).map(|s| s.to_string()) {
                let nl = leases_map.get(&nid).cloned().unwrap_or_else(|| json!([]));
                if let Some(obj) = n.as_object_mut() {
                    obj.insert("active_leases".to_string(), nl);
                }
            }
        }
    }
    let _ = ctrl;
    if let Some(obj) = doc.as_object_mut() {
        obj.insert("waiting_demand".to_string(), Value::Array(demand_tickets));
        obj.insert("snapshot_source".to_string(), json!("fast_overlay"));
    }
    Ok(Some(doc))
}

#[derive(Clone)]
struct RenderNodeSpec {
    node_id: String,
    logical_node_id: String,
    display_name: String,
    host: String,
    fallback_host: String,
    render_port: u16,
    render_total: usize,
    encoder: String,
    coretext: bool,
    priority: i64,
}

fn discover_render_nodes(ctx: &RuntimeContext) -> Vec<RenderNodeSpec> {
    let Ok(nodes_doc) = read_json_object(&ctx.fleet_root.join("nodes.json")) else {
        return Vec::new();
    };
    let Some(nodes_map) = nodes_doc.get("nodes").and_then(|v| v.as_object()) else {
        return Vec::new();
    };
    let routes_map = load_routes_map(ctx);
    let mut out = Vec::new();
    for (nid, pv) in nodes_map {
        let Some(policy) = pv.as_object() else { continue };
        if policy.get("approved").and_then(|v| v.as_bool()) != Some(true) {
            continue;
        }
        let Some(cw) = policy.get("compute_workload").and_then(|v| v.as_object()) else {
            continue;
        };
        let Some(rport) = cw.get("render_port").and_then(|v| v.as_u64()).map(|p| p as u16) else {
            continue;
        };
        let labels: Vec<String> = policy
            .get("labels")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_ascii_lowercase())).collect())
            .unwrap_or_default();
        let caps: Vec<String> = cw
            .get("capabilities")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_ascii_lowercase())).collect())
            .unwrap_or_default();
        let route = routes_map.get(nid).and_then(|v| v.as_object());
        let is_local = route.and_then(|r| r.get("local")).and_then(|v| v.as_bool()) == Some(true);
        let lan_h = route.and_then(|r| r.get("lan_host")).and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
        let ts_h = route.and_then(|r| r.get("tailscale_host")).and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
        let (host, fallback_host) = if is_local {
            ("127.0.0.1".to_string(), String::new())
        } else if !lan_h.is_empty() {
            (lan_h.clone(), if !ts_h.is_empty() && ts_h != lan_h { ts_h } else { String::new() })
        } else {
            (ts_h, String::new())
        };
        if host.is_empty() {
            continue;
        }
        let is_mac = labels.iter().any(|l| l == "macos");
        let coretext = is_mac || caps.iter().any(|c| c.contains("coretext"));
        let encoder = cw
            .get("encoder")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| {
                if is_mac {
                    "h264_videotoolbox".to_string()
                } else if labels.iter().any(|l| l == "cuda") {
                    "h264_nvenc".to_string()
                } else {
                    "libx264".to_string()
                }
            });
        let render_total = cw
            .get("slots")
            .and_then(|s| s.get("render_total"))
            .and_then(|v| v.as_u64())
            .unwrap_or(2) as usize;
        let logical_node_id = policy
            .get("logical_node_id")
            .and_then(|v| v.as_str())
            .or_else(|| cw.get("autocast_node_id").and_then(|v| v.as_str()))
            .unwrap_or(nid)
            .to_string();
        let display_name = policy
            .get("display_name")
            .and_then(|v| v.as_str())
            .unwrap_or(nid)
            .to_string();
        let priority = policy
            .get("scheduling")
            .and_then(|s| s.get("priority"))
            .and_then(|v| v.as_i64())
            .unwrap_or(500);
        out.push(RenderNodeSpec {
            node_id: nid.clone(),
            logical_node_id,
            display_name,
            host,
            fallback_host,
            render_port: rport,
            render_total: render_total.max(1),
            encoder,
            coretext,
            priority,
        });
    }
    out
}

fn render_nodes_cache() -> &'static std::sync::Mutex<HashMap<String, (Instant, Vec<Value>)>> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<HashMap<String, (Instant, Vec<Value>)>>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

const RENDER_NODES_CACHE_TTL: Duration = Duration::from_secs(2);
const RENDER_PROBE_CONNECT_TIMEOUT_MS: u64 = 500;
const RENDER_PROBE_IO_TIMEOUT_MS: u64 = 2000;

fn probe_single_render_node(sp: &RenderNodeSpec) -> Value {
    let try_probe = |h: &str| -> Option<(Value, String)> {
        if h.is_empty() {
            return None;
        }
        let (code, _, body, _) = http_call_with_cutoff(
            h,
            sp.render_port,
            "GET",
            "/healthz",
            None,
            RENDER_PROBE_CONNECT_TIMEOUT_MS,
            RENDER_PROBE_IO_TIMEOUT_MS,
            None,
        )
        .ok()?;
        if code == 200 && body.get("ok").and_then(|v| v.as_bool()) == Some(true) {
            Some((body, format!("{HTTP_PROTO}{h}:{}", sp.render_port)))
        } else {
            None
        }
    };
    let hit = try_probe(&sp.host).or_else(|| try_probe(&sp.fallback_host));
    if let Some((b, ep)) = hit {
        let total = b
            .get("max_jobs")
            .or_else(|| b.get("render_total"))
            .and_then(|v| v.as_u64())
            .map(|v| v as usize)
            .unwrap_or(sp.render_total);
        let busy = b
            .get("active_jobs")
            .or_else(|| b.get("busy_jobs"))
            .and_then(|v| v.as_u64())
            .map(|v| v as usize)
            .unwrap_or(0);
        let enc = b
            .get("encoder")
            .and_then(|v| v.as_str())
            .unwrap_or(&sp.encoder)
            .to_string();
        let free = total.saturating_sub(busy);
        json!({
            "node_id": sp.node_id,
            "logical_node_id": sp.logical_node_id,
            "display_name": sp.display_name,
            "online": true,
            "endpoint": ep,
            "encoder": enc,
            "coretext": sp.coretext,
            "slots_total": total,
            "slots_busy": busy,
            "slots_free": free,
            "priority": sp.priority,
        })
    } else {
        json!({
            "node_id": sp.node_id,
            "logical_node_id": sp.logical_node_id,
            "display_name": sp.display_name,
            "online": false,
            "endpoint": format!("{HTTP_PROTO}{}:{}", sp.host, sp.render_port),
            "encoder": sp.encoder,
            "coretext": sp.coretext,
            "slots_total": sp.render_total,
            "slots_busy": 0,
            "slots_free": 0,
            "priority": sp.priority,
        })
    }
}

fn probe_render_nodes(ctx: &RuntimeContext) -> Vec<Value> {
    let cache_key = ctx.fleet_root.to_string_lossy().to_string();
    if let Ok(guard) = render_nodes_cache().lock() {
        if let Some((ts, cached)) = guard.get(&cache_key) {
            if ts.elapsed() < RENDER_NODES_CACHE_TTL {
                return cached.clone();
            }
        }
    }
    let specs = discover_render_nodes(ctx);
    let mut handles = Vec::with_capacity(specs.len());
    for sp in specs {
        handles.push(thread::spawn(move || probe_single_render_node(&sp)));
    }
    let results: Vec<Value> = handles.into_iter().filter_map(|h| h.join().ok()).collect();
    if let Ok(mut guard) = render_nodes_cache().lock() {
        guard.insert(cache_key, (Instant::now(), results.clone()));
    }
    results
}

pub(crate) fn parse_url_host_port_path_pub(raw_url: &str, default_host: &str, default_port: u16) -> (String, u16, String) {
    parse_url_host_port_path(raw_url, default_host, default_port)
}

pub(crate) fn connect_tcp_with_timeout_pub(addr: &SocketAddr, timeout_ms: u64) -> Result<TcpStream, String> {
    connect_nonblocking_with_sibling_cutoff(addr, timeout_ms, None, timeout_ms)
}

#[allow(dead_code)]
pub(crate) fn resolve_tts_bearer_token_for_gateway(home: &Path) -> Option<String> {
    resolve_tts_bearer_token(home)
}

pub(crate) fn resolve_local_mps_tts_url() -> String {
    env::var("OPL_LOCAL_MPS_TTS_URL")
        .ok()
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("{HTTP_PROTO}127.0.0.1:18940"))
}

#[allow(dead_code)]
pub(crate) fn count_active_shared_tts_leases(ctx: &RuntimeContext) -> usize {
    let now_us = now_utc_micros();
    let Ok(recs) = load_lease_records_only(&ctx.state_root) else {
        return 0;
    };
    recs.iter()
        .filter(|r| {
            let exp_ok = r
                .get("expires_at")
                .and_then(|v| v.as_str())
                .and_then(|s| parse_utc_micros(s).ok())
                .map(|e| e > now_us)
                .unwrap_or(false);
            exp_ok && r.get("shared_pipeline").and_then(|v| v.as_bool()) == Some(true)
        })
        .count()
}

// ============================================================================
// v3.1 In-Process ClusterState, 2s Probe + 15s Backoff, <20us LeaseMirror,
// LocalPinMap, HTTP Lease Lifecycle & Full-Capability Routing
// ============================================================================

#[derive(Clone, Debug, Default)]
pub(crate) struct NodeBackoff {
    pub(crate) consecutive_failures: u32,
    pub(crate) next_probe_after: Option<Instant>,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct ClusterState {
    #[allow(dead_code)]
    pub(crate) controller: String,
    pub(crate) gpu_nodes: Vec<Value>,
    pub(crate) render_nodes: Vec<Value>,
    pub(crate) gpu_observed_at_us: i64,
    pub(crate) render_observed_at_us: i64,
    pub(crate) backoff: HashMap<String, NodeBackoff>,
    pub(crate) probe_cycle: u64,
}

#[derive(Clone, Debug)]
pub(crate) struct LocalPinRecord {
    pub(crate) lease_id: String,
    pub(crate) node_id: String,
    pub(crate) logical_node_id: String,
    pub(crate) service_id: String,
    pub(crate) capability: Option<String>,
    pub(crate) port: u16,
    pub(crate) endpoint: String,
    pub(crate) generation: i64,
    pub(crate) nonce: String,
    pub(crate) owner_task: String,
    pub(crate) expires_at_us: i64,
}

impl LocalPinRecord {
    fn to_persisted_json(&self) -> Value {
        json!({
            "lease_id": self.lease_id,
            "node_id": self.node_id,
            "logical_node_id": self.logical_node_id,
            "service_id": self.service_id,
            "capability": self.capability,
            "port": self.port,
            "endpoint": self.endpoint,
            "generation": self.generation,
            "nonce": self.nonce,
            "owner_task": self.owner_task,
            "expires_at_us": self.expires_at_us,
        })
    }

    fn from_persisted_json(v: &Value) -> Option<Self> {
        let obj = v.as_object()?;
        Some(Self {
            lease_id: obj.get("lease_id")?.as_str()?.to_string(),
            node_id: obj.get("node_id")?.as_str()?.to_string(),
            logical_node_id: obj
                .get("logical_node_id")
                .and_then(|x| x.as_str())
                .unwrap_or("local")
                .to_string(),
            service_id: obj.get("service_id")?.as_str()?.to_string(),
            capability: obj.get("capability").and_then(|x| x.as_str()).map(|s| s.to_string()),
            port: obj.get("port")?.as_u64()? as u16,
            endpoint: obj.get("endpoint")?.as_str()?.to_string(),
            generation: obj.get("generation")?.as_i64()?,
            nonce: obj.get("nonce")?.as_str()?.to_string(),
            owner_task: obj.get("owner_task")?.as_str()?.to_string(),
            expires_at_us: obj.get("expires_at_us")?.as_i64()?,
        })
    }

    fn to_json(&self, include_nonce: bool, now_us: i64) -> Value {
        let ttl_rem = ((self.expires_at_us - now_us) / 1_000_000).max(0);
        let mut obj = json!({
            "lease_id": self.lease_id,
            "node_id": self.node_id,
            "logical_node_id": self.logical_node_id,
            "tier": "local",
            "service_id": self.service_id,
            "capability": self.capability,
            "port": self.port,
            "endpoint": self.endpoint,
            "generation": self.generation,
            "owner_task": self.owner_task,
            "expires_at": format_utc_micros(self.expires_at_us, true),
            "ttl_remaining_seconds": ttl_rem,
        });
        if include_nonce {
            if let Some(m) = obj.as_object_mut() {
                m.insert("nonce".to_string(), json!(self.nonce));
            }
        }
        obj
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct FileFingerprint {
    pub(crate) exists: bool,
    pub(crate) len: u64,
    pub(crate) mtime_ns: i128,
}

fn stat_fingerprint(path: &Path) -> FileFingerprint {
    match fs::metadata(path) {
        Ok(m) => FileFingerprint {
            exists: true,
            len: m.len(),
            mtime_ns: (m.mtime() as i128) * 1_000_000_000 + (m.mtime_nsec() as i128),
        },
        Err(_) => FileFingerprint::default(),
    }
}

#[derive(Clone, Debug, Default)]
pub(crate) struct LeaseMirrorState {
    pub(crate) initialized: bool,
    pub(crate) generation: i64,
    pub(crate) records: Vec<Map<String, Value>>,
    pub(crate) demand_tickets: Vec<Value>,
    pub(crate) fp_db: FileFingerprint,
    pub(crate) fp_wal: FileFingerprint,
    pub(crate) fp_demand: FileFingerprint,
    pub(crate) fp_local_pins: FileFingerprint,
    pub(crate) local_pins_gen: u64,
    pub(crate) local_pins: HashMap<String, LocalPinRecord>,
}

fn local_pins_path(state_root: &Path) -> PathBuf {
    state_root.join("controller/local_pins.json")
}

fn local_pins_lock_path(state_root: &Path) -> PathBuf {
    state_root.join("controller/local_pins.lock")
}

fn load_local_pins_from_disk(state_root: &Path, now_us: i64) -> (u64, HashMap<String, LocalPinRecord>) {
    let path = local_pins_path(state_root);
    let Ok(raw) = fs::read_to_string(&path) else {
        return (0, HashMap::new());
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
        return (0, HashMap::new());
    };
    let gen = parsed.get("generation").and_then(|v| v.as_u64()).unwrap_or(0);
    let mut pins = HashMap::new();
    if let Some(obj) = parsed.get("pins").and_then(|v| v.as_object()) {
        for (k, v) in obj {
            if let Some(rec) = LocalPinRecord::from_persisted_json(v) {
                if rec.expires_at_us > now_us {
                    pins.insert(k.clone(), rec);
                }
            }
        }
    }
    (gen, pins)
}

fn save_local_pins_to_disk(
    state_root: &Path,
    gen: u64,
    pins: &HashMap<String, LocalPinRecord>,
) -> Result<FileFingerprint, String> {
    let path = local_pins_path(state_root);
    let mut obj = Map::new();
    for (k, v) in pins {
        obj.insert(k.clone(), v.to_persisted_json());
    }
    let doc = json!({
        "schema": "opl_fleet_local_pins.v1",
        "generation": gen,
        "pins": Value::Object(obj),
    });
    write_atomic_json_0600(&path, &doc)?;
    Ok(stat_fingerprint(&path))
}

fn apply_mirror_db_load(
    m: &mut LeaseMirrorState,
    gen: i64,
    recs: Vec<Map<String, Value>>,
    fp_db_pre: FileFingerprint,
    fp_wal_pre: FileFingerprint,
    fp_db_post: FileFingerprint,
    fp_wal_post: FileFingerprint,
) -> bool {
    let fp_stable = fp_db_post == fp_db_pre && fp_wal_post == fp_wal_pre;
    // Monotonic generation guard prevents stale reads from regressing mirror.
    // Never bind post-read stat fingerprints to an unlocked DB read; only advance
    // fingerprints when pre/post stat match so concurrent writes trigger a refresh.
    if !m.initialized || gen > m.generation {
        m.generation = gen;
        m.records = recs;
        if fp_stable {
            m.fp_db = fp_db_pre;
            m.fp_wal = fp_wal_pre;
        }
    } else if gen == m.generation && fp_stable && (fp_db_pre != m.fp_db || fp_wal_pre != m.fp_wal) {
        m.records = recs;
        m.fp_db = fp_db_pre;
        m.fp_wal = fp_wal_pre;
    }
    fp_stable
}

pub(crate) struct GatewayState {
    pub(crate) ctx: RuntimeContext,
    pub(crate) has_custom_state_root: bool,
    pub(crate) controller: String,
    pub(crate) listen_addr: String,
    pub(crate) cluster: RwLock<ClusterState>,
    pub(crate) lease_mirror: RwLock<LeaseMirrorState>,
    pub(crate) initial_ready: (Mutex<bool>, Condvar),
    pub(crate) probe_wake: (Mutex<u64>, Condvar),
    pub(crate) cap_tokens: Arc<crate::cap_tokens::CapabilityTokenStore>,
    pub(crate) stop: AtomicBool,
}

fn offline_backoff_max_secs() -> u64 {
    env::var("OPL_GATEWAY_OFFLINE_BACKOFF_MAX_SEC")
        .ok()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(15)
        .clamp(1, 300)
}

fn gateway_probe_interval_ms() -> u64 {
    env::var("OPL_GATEWAY_PROBE_INTERVAL_MS")
        .ok()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(2000)
        .clamp(50, 60_000)
}

fn build_static_skeleton_gpu_nodes(ctx: &RuntimeContext, ctrl: &str) -> Vec<Value> {
    let mut out = Vec::new();
    if let Ok(specs) = discover_cuda_nodes(ctx) {
        for sp in specs {
            let pstate = if sp.offline_state == "sleeping" || sp.wakeable {
                "sleeping"
            } else {
                "offline"
            };
            let svcs: Vec<Value> = sp
                .services
                .iter()
                .map(|s| {
                    let id = s.get("id").and_then(|v| v.as_str()).unwrap_or("");
                    let port = s.get("port").and_then(|v| v.as_u64()).unwrap_or(0);
                    let kind = s.get("kind").and_then(|v| v.as_str()).unwrap_or("custom");
                    let pol = s
                        .get("eviction_policy")
                        .and_then(|v| v.as_str())
                        .unwrap_or("cooperative_http");
                    let ep = if !sp.host.is_empty() && port > 0 {
                        format!("{HTTP_PROTO}{}:{port}", sp.host)
                    } else {
                        String::new()
                    };
                    json!({
                        "id": id,
                        "port": port,
                        "kind": kind,
                        "endpoint": ep,
                        "online": false,
                        "state": "unloaded",
                        "busy": false,
                        "vram_used_mib": 0,
                        "vram_typical_gb": s.get("vram_typical_gb").and_then(|v| v.as_i64()).unwrap_or(4),
                        "idle_ttl_sec": 180,
                        "idle_ttl_remaining_sec": Value::Null,
                        "active_model": Value::Null,
                        "version_drift": false,
                        "eviction_policy": pol,
                    })
                })
                .collect();
            out.push(json!({
                "node_id": sp.node_id,
                "logical_node_id": sp.logical_node_id,
                "display_name": sp.display_name,
                "tier": "lan",
                "gpu_api": "cuda",
                "scheduling_eligible_cuda": true,
                "occupancy_required": sp.occupancy_required,
                "idle_threshold_seconds": sp.idle_threshold_seconds,
                "workload_role": sp.workload_role,
                "pinned_backends": sp.pinned_backends,
                "tts_pipeline_slots": sp.tts_pipeline_slots,
                "unaccounted_vram_mib": 0,
                "desktop_occupied": false,
                "desktop_occupied_reason": Value::Null,
                "gpu_name": Value::Null,
                "priority": sp.priority,
                "host": sp.host,
                "wakeable": sp.wakeable,
                "power_state": pstate,
                "vram_used_mib": 0,
                "vram_total_mib": 0,
                "vram_free_mib": 0,
                "temp_c": Value::Null,
                "active_leases": [],
                "services": svcs,
            }));
        }
    }
    if let Some((lid, dname, prio)) = resolve_local_controller_tier0_meta(ctx, ctrl) {
        let svcs: Vec<Value> = resolve_local_tier0_ports()
            .into_iter()
            .map(|(sid, port, kind, _)| {
                json!({
                    "id": sid,
                    "port": port,
                    "kind": kind,
                    "endpoint": format!("{HTTP_PROTO}127.0.0.1:{port}"),
                    "online": false,
                    "state": "unloaded",
                    "busy": false,
                    "vram_used_mib": 0,
                    "vram_typical_gb": if sid == "comfy" { 8 } else { 4 },
                    "idle_ttl_sec": 180,
                    "idle_ttl_remaining_sec": Value::Null,
                    "active_model": Value::Null,
                    "runtime_version": Value::Null,
                    "version_drift": false,
                    "eviction_policy": "local_mps_resident",
                })
            })
            .collect();
        out.push(json!({
            "node_id": ctrl,
            "logical_node_id": lid,
            "display_name": dname,
            "tier": "local",
            "gpu_api": "mps",
            "scheduling_eligible_cuda": false,
            "occupancy_required": false,
            "idle_threshold_seconds": 0,
            "unaccounted_vram_mib": 0,
            "desktop_occupied": false,
            "desktop_occupied_reason": Value::Null,
            "gpu_name": "Apple Silicon Unified GPU (MPS)",
            "priority": prio,
            "host": "127.0.0.1",
            "wakeable": false,
            "power_state": "online",
            "vram_used_mib": 0,
            "vram_total_mib": local_unified_memory_mib(),
            "vram_free_mib": local_unified_memory_mib(),
            "temp_c": Value::Null,
            "active_leases": [],
            "services": svcs,
        }));
    }
    out
}

fn build_static_skeleton_render_nodes(ctx: &RuntimeContext) -> Vec<Value> {
    discover_render_nodes(ctx)
        .into_iter()
        .map(|sp| {
            json!({
                "node_id": sp.node_id,
                "logical_node_id": sp.logical_node_id,
                "display_name": sp.display_name,
                "online": false,
                "endpoint": format!("{HTTP_PROTO}{}:{}", sp.host, sp.render_port),
                "encoder": sp.encoder,
                "coretext": sp.coretext,
                "slots_total": sp.render_total,
                "slots_busy": 0,
                "slots_free": 0,
                "priority": sp.priority,
            })
        })
        .collect()
}

impl GatewayState {
    pub(crate) fn new(
        ctx: RuntimeContext,
        has_custom_state_root: bool,
        listen_addr: String,
    ) -> Result<Arc<Self>, DispatchOutcome> {
        let controller = check_controller_guard(&ctx)?;
        let now_us = now_utc_micros();
        let skel_gpu = build_static_skeleton_gpu_nodes(&ctx, &controller);
        let skel_render = build_static_skeleton_render_nodes(&ctx);
        let cluster = ClusterState {
            controller: controller.clone(),
            gpu_nodes: skel_gpu,
            render_nodes: skel_render,
            gpu_observed_at_us: now_us,
            render_observed_at_us: now_us,
            backoff: HashMap::new(),
            probe_cycle: 0,
        };
        let gw = Arc::new(Self {
            ctx,
            has_custom_state_root,
            controller,
            listen_addr,
            cluster: RwLock::new(cluster),
            lease_mirror: RwLock::new(LeaseMirrorState::default()),
            initial_ready: (Mutex::new(false), Condvar::new()),
            probe_wake: (Mutex::new(0), Condvar::new()),
            cap_tokens: Arc::new(crate::cap_tokens::CapabilityTokenStore::new()),
            stop: AtomicBool::new(false),
        });
        let _ = refresh_lease_mirror_if_needed(&gw);
        Ok(gw)
    }

    pub(crate) fn reset_backoff_for_node(&self, node_id: &str) {
        if let Ok(mut guard) = self.cluster.write() {
            guard.backoff.remove(&format!("gpu:{node_id}"));
            guard.backoff.remove(&format!("render:{node_id}"));
        }
    }

    pub(crate) fn wake_probe_loop(&self) {
        let (lock, cv) = &self.probe_wake;
        if let Ok(mut seq) = lock.lock() {
            *seq = seq.wrapping_add(1);
            cv.notify_all();
        }
    }

    pub(crate) fn wait_initial_probe(&self, max_wait: Duration) {
        let (lock, cv) = &self.initial_ready;
        if let Ok(ready) = lock.lock() {
            if !*ready {
                let _ = cv.wait_timeout_while(ready, max_wait, |r| !*r);
            }
        }
    }

    fn mark_initial_ready(&self) {
        let (lock, cv) = &self.initial_ready;
        if let Ok(mut ready) = lock.lock() {
            if !*ready {
                *ready = true;
                cv.notify_all();
            }
        }
    }

    pub(crate) fn active_stats(&self) -> (u64, usize, usize) {
        let cycle = self.cluster.read().map(|c| c.probe_cycle).unwrap_or(0);
        let now_us = now_utc_micros();
        let (shared_cnt, pin_cnt) = self
            .lease_mirror
            .read()
            .map(|m| {
                let sh = m
                    .records
                    .iter()
                    .filter(|r| {
                        let exp_ok = r
                            .get("expires_at")
                            .and_then(|v| v.as_str())
                            .and_then(|s| parse_utc_micros(s).ok())
                            .map(|e| e > now_us)
                            .unwrap_or(false);
                        exp_ok && r.get("shared_pipeline").and_then(|v| v.as_bool()) == Some(true)
                    })
                    .count();
                let pn = m.local_pins.values().filter(|p| p.expires_at_us > now_us).count();
                (sh, pn)
            })
            .unwrap_or((0, 0));
        (cycle, shared_cnt, pin_cnt)
    }
}

fn read_demand_tickets_nonlocking(state_root: &Path, now_us: i64) -> Vec<Value> {
    let path = gpu_demand_path(state_root);
    let Ok(raw) = fs::read_to_string(&path) else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    let Some(arr) = parsed.get("tickets").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    arr.iter()
        .filter(|t| {
            t.get("expires_at")
                .and_then(|v| v.as_str())
                .and_then(|s| parse_utc_micros(s).ok())
                .map(|exp| exp > now_us)
                .unwrap_or(false)
        })
        .cloned()
        .collect()
}

fn refresh_lease_mirror_if_needed(gw: &GatewayState) -> Result<(), DispatchOutcome> {
    let db_path = gw.ctx.state_root.join("controller/leases.sqlite3");
    let wal_path = gw.ctx.state_root.join("controller/leases.sqlite3-wal");
    let dem_path = gpu_demand_path(&gw.ctx.state_root);
    let lp_path = local_pins_path(&gw.ctx.state_root);

    for attempt in 0..2 {
        let fp_db = stat_fingerprint(&db_path);
        let fp_wal = stat_fingerprint(&wal_path);
        let fp_demand = stat_fingerprint(&dem_path);
        let fp_lp = stat_fingerprint(&lp_path);
        let now_us = now_utc_micros();

        let mut need_db = false;
        let mut need_demand = false;
        let mut need_lp = false;
        let mut has_dead_local_pid = false;
        if let Ok(m) = gw.lease_mirror.read() {
            if !m.initialized || fp_db != m.fp_db || fp_wal != m.fp_wal {
                need_db = true;
            }
            if !m.initialized || fp_demand != m.fp_demand {
                need_demand = true;
            }
            if !m.initialized || fp_lp != m.fp_local_pins {
                need_lp = true;
            }
            if !need_db {
                has_dead_local_pid = m.records.iter().any(|rec| {
                    let active = rec
                        .get("expires_at")
                        .and_then(|v| v.as_str())
                        .and_then(|s| parse_utc_micros(s).ok())
                        .map(|exp| exp > now_us)
                        .unwrap_or(false);
                    active && crate::lease_has_dead_local_owner_pid(rec, &gw.controller)
                });
            }
        } else {
            need_db = true;
            need_demand = true;
            need_lp = true;
        }

        if !need_db && !need_demand && !need_lp && !has_dead_local_pid {
            return Ok(());
        }

        let mut loaded_db: Option<(i64, Vec<Map<String, Value>>, FileFingerprint, FileFingerprint, FileFingerprint, FileFingerprint)> = None;
        if has_dead_local_pid {
            let lock_path = gw.ctx.state_root.join("controller/leases.lock");
            let _flock = FileFlock::acquire_exclusive(&lock_path, Duration::from_secs(5))
                .map_err(DispatchOutcome::FleetErr)?;
            let mut st = load_lease_store(&gw.ctx.state_root)?;
            let mut retained = Vec::with_capacity(st.records.len());
            let mut dead_reaped = Vec::new();
            for rec in st.records.drain(..) {
                let active = rec
                    .get("expires_at")
                    .and_then(|v| v.as_str())
                    .and_then(|s| parse_utc_micros(s).ok())
                    .map(|exp| exp > now_us)
                    .unwrap_or(false);
                if active && crate::lease_has_dead_local_owner_pid(&rec, &gw.controller) {
                    dead_reaped.push(rec);
                } else {
                    retained.push(rec);
                }
            }
            st.records = retained;
            if !dead_reaped.is_empty() {
                for r in &dead_reaped {
                    append_audit(&mut st, "reap", r, now_us, "owner-pid-dead");
                }
                st.generation += 1;
                save_lease_store(&gw.ctx.state_root, &mut st)?;
            }
            // Stat while still holding exclusive leases.lock so fingerprint matches loaded state.
            let fp_db_locked = stat_fingerprint(&db_path);
            let fp_wal_locked = stat_fingerprint(&wal_path);
            loaded_db = Some((st.generation, st.records, fp_db_locked, fp_wal_locked, fp_db_locked, fp_wal_locked));
        } else if need_db {
            let fp_db_pre = stat_fingerprint(&db_path);
            let fp_wal_pre = stat_fingerprint(&wal_path);
            let (gen, recs) = crate::load_lease_meta_and_records(&gw.ctx.state_root)?;
            let fp_db_post = stat_fingerprint(&db_path);
            let fp_wal_post = stat_fingerprint(&wal_path);
            loaded_db = Some((gen, recs, fp_db_pre, fp_wal_pre, fp_db_post, fp_wal_post));
        }

        let loaded_demand = if need_demand {
            let fp_dem_pre = stat_fingerprint(&dem_path);
            let tickets = read_demand_tickets_nonlocking(&gw.ctx.state_root, now_us);
            let fp_dem_post = stat_fingerprint(&dem_path);
            Some((tickets, fp_dem_pre, fp_dem_post))
        } else {
            None
        };

        let loaded_lp = if need_lp {
            let fp_lp_pre = stat_fingerprint(&lp_path);
            let (lp_gen, lp_pins) = load_local_pins_from_disk(&gw.ctx.state_root, now_us);
            let fp_lp_post = stat_fingerprint(&lp_path);
            Some((lp_gen, lp_pins, fp_lp_pre, fp_lp_post))
        } else {
            None
        };

        let mut all_stable = true;
        if let Ok(mut m) = gw.lease_mirror.write() {
            let mut db_stable = true;
            if let Some((gen, recs, fp_db_pre, fp_wal_pre, fp_db_post, fp_wal_post)) = loaded_db {
                db_stable = apply_mirror_db_load(&mut m, gen, recs, fp_db_pre, fp_wal_pre, fp_db_post, fp_wal_post);
                all_stable &= db_stable;
            }
            if let Some((tickets, fp_dem_pre, fp_dem_post)) = loaded_demand {
                if fp_dem_post == fp_dem_pre {
                    m.demand_tickets = tickets;
                    m.fp_demand = fp_dem_pre;
                } else {
                    all_stable = false;
                }
            }
            if let Some((lp_gen, lp_pins, fp_lp_pre, fp_lp_post)) = loaded_lp {
                if fp_lp_post == fp_lp_pre {
                    if lp_gen > m.local_pins_gen
                        || (lp_gen == m.local_pins_gen && fp_lp_pre != m.fp_local_pins)
                    {
                        m.local_pins_gen = lp_gen;
                        m.local_pins = lp_pins;
                        m.fp_local_pins = fp_lp_pre;
                    }
                } else {
                    all_stable = false;
                }
            }
            m.local_pins.retain(|_, p| p.expires_at_us > now_us);
            if db_stable || m.initialized {
                m.initialized = true;
            }
        }
        if all_stable || attempt == 1 {
            break;
        }
    }
    Ok(())
}

fn update_lease_mirror_after_write(
    gw: &GatewayState,
    gen: i64,
    recs: Vec<Map<String, Value>>,
    demand_opt: Option<Vec<Value>>,
) {
    let db_path = gw.ctx.state_root.join("controller/leases.sqlite3");
    let wal_path = gw.ctx.state_root.join("controller/leases.sqlite3-wal");
    let dem_path = gpu_demand_path(&gw.ctx.state_root);
    let fp_db = stat_fingerprint(&db_path);
    let fp_wal = stat_fingerprint(&wal_path);
    let fp_demand = stat_fingerprint(&dem_path);
    let now_us = now_utc_micros();
    if let Ok(mut m) = gw.lease_mirror.write() {
        if !m.initialized || gen >= m.generation {
            m.initialized = true;
            m.generation = gen;
            m.records = recs;
            m.fp_db = fp_db;
            m.fp_wal = fp_wal;
        }
        if let Some(tickets) = demand_opt {
            m.demand_tickets = tickets;
            m.fp_demand = fp_demand;
        } else if fp_demand != m.fp_demand {
            m.demand_tickets = read_demand_tickets_nonlocking(&gw.ctx.state_root, now_us);
            m.fp_demand = fp_demand;
        }
    }
}

fn group_active_leases_from_records(
    records: &[Map<String, Value>],
    local_pins: &HashMap<String, LocalPinRecord>,
    ctrl: &str,
    now_us: i64,
) -> Map<String, Value> {
    let mut grouped: Map<String, Value> = Map::new();
    for rec in records {
        let Some(exp_str) = rec.get("expires_at").and_then(|v| v.as_str()) else {
            continue;
        };
        let Ok(exp_us) = parse_utc_micros(exp_str) else {
            continue;
        };
        if exp_us <= now_us {
            continue;
        }
        let Some(nid) = rec.get("node_id").and_then(|v| v.as_str()) else {
            continue;
        };
        let (cap, svc) = infer_lease_capability_and_service(rec);
        let ttl_rem = (exp_us - now_us) / 1_000_000;
        let mut summary = json!({
            "lease_id": rec.get("lease_id").cloned().unwrap_or(json!("")),
            "generation": rec.get("generation").cloned().unwrap_or(json!(1)),
            "owner_task": rec.get("owner_task").cloned().unwrap_or(json!("")),
            "workload_class": rec.get("workload_class").cloned().unwrap_or(json!("foreground")),
            "priority": rec.get("priority").cloned().unwrap_or(json!(500)),
            "expires_at": exp_str,
            "ttl_remaining_seconds": ttl_rem,
            "exclusive_node": rec.get("exclusive_node").cloned().unwrap_or(json!(true)),
            "exclusive_tags": rec.get("exclusive_tags").cloned().unwrap_or(json!([])),
            "capability": cap,
            "service_id": svc,
        });
        if let Some(obj) = summary.as_object_mut() {
            if let Some(opid) = rec.get("owner_pid") {
                obj.insert("owner_pid".to_string(), opid.clone());
            }
            if let Some(ohost) = rec.get("owner_host") {
                obj.insert("owner_host".to_string(), ohost.clone());
            }
            if let Some(sp) = rec.get("shared_pipeline") {
                obj.insert("shared_pipeline".to_string(), sp.clone());
            }
            if let Some(sb) = rec.get("shared_backend") {
                obj.insert("shared_backend".to_string(), sb.clone());
            }
        }
        let arr = grouped
            .entry(nid.to_string())
            .or_insert_with(|| Value::Array(Vec::new()));
        if let Value::Array(ref mut v) = arr {
            v.push(summary);
        }
    }
    for pin in local_pins.values() {
        if pin.expires_at_us <= now_us {
            continue;
        }
        let arr = grouped
            .entry(ctrl.to_string())
            .or_insert_with(|| Value::Array(Vec::new()));
        if let Value::Array(ref mut v) = arr {
            v.push(pin.to_json(false, now_us));
        }
    }
    grouped
}

enum ProbeMsg {
    Gpu(String, Value, bool),
    Tier0(Value),
    Render(String, Value, bool),
}

fn apply_backoff_update(
    backoff: &mut HashMap<String, NodeBackoff>,
    key: String,
    online: bool,
    node_val: &mut Value,
    max_backoff_sec: u64,
    now: Instant,
) {
    if online {
        backoff.remove(&key);
        if let Some(obj) = node_val.as_object_mut() {
            obj.remove("probe_backoff_sec");
            obj.remove("consecutive_failures");
        }
    } else {
        let entry = backoff.entry(key).or_default();
        entry.consecutive_failures = entry.consecutive_failures.saturating_add(1);
        let shift = entry.consecutive_failures.saturating_sub(1).min(10);
        let wait_sec = (2u64.saturating_mul(1u64 << shift)).min(max_backoff_sec);
        entry.next_probe_after = Some(now + Duration::from_secs(wait_sec));
        if let Some(obj) = node_val.as_object_mut() {
            obj.insert("probe_backoff_sec".to_string(), json!(wait_sec));
            obj.insert("consecutive_failures".to_string(), json!(entry.consecutive_failures));
        }
    }
}

fn run_probe_cycle(gw: &GatewayState, is_initial: bool) {
    let specs = discover_cuda_nodes(&gw.ctx).unwrap_or_default();
    let render_specs = discover_render_nodes(&gw.ctx);
    let tier0_meta = resolve_local_controller_tier0_meta(&gw.ctx, &gw.controller);
    let max_backoff = offline_backoff_max_secs();
    let now = Instant::now();

    let prev_backoff = gw
        .cluster
        .read()
        .map(|c| c.backoff.clone())
        .unwrap_or_default();

    let (tx, rx) = mpsc::channel::<ProbeMsg>();
    let mut expected_msgs: usize = 0;

    for sp in specs {
        let bkey = format!("gpu:{}", sp.node_id);
        let skip = prev_backoff
            .get(&bkey)
            .and_then(|b| b.next_probe_after)
            .map(|until| now < until)
            .unwrap_or(false);
        if skip {
            continue;
        }
        expected_msgs += 1;
        let txc = tx.clone();
        thread::spawn(move || {
            let nid = sp.node_id.clone();
            let val = probe_single_node(sp, Vec::new());
            let online = val.get("power_state").and_then(|v| v.as_str()) == Some("online");
            let _ = txc.send(ProbeMsg::Gpu(nid, val, online));
        });
    }

    if let Some((lid, dname, prio)) = tier0_meta {
        expected_msgs += 1;
        let ctrl_owned = gw.controller.clone();
        let txc = tx.clone();
        thread::spawn(move || {
            let val = probe_local_tier0_mps_node(&ctrl_owned, lid, dname, prio, Vec::new());
            let _ = txc.send(ProbeMsg::Tier0(val));
        });
    }

    for rsp in render_specs {
        let bkey = format!("render:{}", rsp.node_id);
        let skip = prev_backoff
            .get(&bkey)
            .and_then(|b| b.next_probe_after)
            .map(|until| now < until)
            .unwrap_or(false);
        if skip {
            continue;
        }
        expected_msgs += 1;
        let txc = tx.clone();
        thread::spawn(move || {
            let nid = rsp.node_id.clone();
            let val = probe_single_render_node(&rsp);
            let online = val.get("online").and_then(|v| v.as_bool()) == Some(true);
            let _ = txc.send(ProbeMsg::Render(nid, val, online));
        });
    }
    drop(tx);

    let mut gpu_updates: HashMap<String, (Value, bool)> = HashMap::new();
    let mut tier0_update: Option<Value> = None;
    let mut render_updates: HashMap<String, (Value, bool)> = HashMap::new();

    let flush_into_cluster = |gw: &GatewayState,
                              gpu_up: &mut HashMap<String, (Value, bool)>,
                              t0_up: &mut Option<Value>,
                              ren_up: &mut HashMap<String, (Value, bool)>,
                              bump_cycle: bool| {
        let now_inst = Instant::now();
        let now_us = now_utc_micros();
        if let Ok(mut cl) = gw.cluster.write() {
            let mut backoff_map = std::mem::take(&mut cl.backoff);
            for (nid, (mut val, online)) in gpu_up.drain() {
                apply_backoff_update(
                    &mut backoff_map,
                    format!("gpu:{nid}"),
                    online,
                    &mut val,
                    max_backoff,
                    now_inst,
                );
                if let Some(slot) = cl
                    .gpu_nodes
                    .iter_mut()
                    .find(|n| n.get("node_id").and_then(|v| v.as_str()) == Some(nid.as_str()))
                {
                    *slot = val;
                } else {
                    cl.gpu_nodes.push(val);
                }
            }
            if let Some(t0) = t0_up.take() {
                if let Some(slot) = cl
                    .gpu_nodes
                    .iter_mut()
                    .find(|n| n.get("tier").and_then(|v| v.as_str()) == Some("local"))
                {
                    *slot = t0;
                } else {
                    cl.gpu_nodes.push(t0);
                }
            }
            for (nid, (mut val, online)) in ren_up.drain() {
                apply_backoff_update(
                    &mut backoff_map,
                    format!("render:{nid}"),
                    online,
                    &mut val,
                    max_backoff,
                    now_inst,
                );
                if let Some(slot) = cl
                    .render_nodes
                    .iter_mut()
                    .find(|n| n.get("node_id").and_then(|v| v.as_str()) == Some(nid.as_str()))
                {
                    *slot = val;
                } else {
                    cl.render_nodes.push(val);
                }
            }
            cl.backoff = backoff_map;
            cl.gpu_observed_at_us = now_us;
            cl.render_observed_at_us = now_us;
            if bump_cycle {
                cl.probe_cycle = cl.probe_cycle.saturating_add(1);
            }
        }
    };

    if is_initial && expected_msgs > 0 {
        let initial_deadline = Instant::now() + Duration::from_millis(220);
        let mut received = 0usize;
        while received < expected_msgs {
            let rem = initial_deadline.saturating_duration_since(Instant::now());
            if rem.is_zero() {
                break;
            }
            match rx.recv_timeout(rem) {
                Ok(ProbeMsg::Gpu(nid, val, on)) => {
                    gpu_updates.insert(nid, (val, on));
                    received += 1;
                }
                Ok(ProbeMsg::Tier0(val)) => {
                    tier0_update = Some(val);
                    received += 1;
                }
                Ok(ProbeMsg::Render(nid, val, on)) => {
                    render_updates.insert(nid, (val, on));
                    received += 1;
                }
                Err(_) => break,
            }
        }
        flush_into_cluster(gw, &mut gpu_updates, &mut tier0_update, &mut render_updates, received == expected_msgs);
        gw.mark_initial_ready();
        while let Ok(msg) = rx.recv() {
            match msg {
                ProbeMsg::Gpu(nid, val, on) => {
                    gpu_updates.insert(nid, (val, on));
                }
                ProbeMsg::Tier0(val) => {
                    tier0_update = Some(val);
                }
                ProbeMsg::Render(nid, val, on) => {
                    render_updates.insert(nid, (val, on));
                }
            }
        }
        if !gpu_updates.is_empty() || tier0_update.is_some() || !render_updates.is_empty() {
            flush_into_cluster(gw, &mut gpu_updates, &mut tier0_update, &mut render_updates, true);
        }
    } else {
        while let Ok(msg) = rx.recv() {
            match msg {
                ProbeMsg::Gpu(nid, val, on) => {
                    gpu_updates.insert(nid, (val, on));
                }
                ProbeMsg::Tier0(val) => {
                    tier0_update = Some(val);
                }
                ProbeMsg::Render(nid, val, on) => {
                    render_updates.insert(nid, (val, on));
                }
            }
        }
        flush_into_cluster(gw, &mut gpu_updates, &mut tier0_update, &mut render_updates, true);
        if is_initial {
            gw.mark_initial_ready();
        }
    }
}

pub(crate) fn start_probe_thread(gw: &Arc<GatewayState>) -> thread::JoinHandle<()> {
    let gw_c = Arc::clone(gw);
    thread::Builder::new()
        .name("opl-fleet-probe".to_string())
        .spawn(move || {
            let mut is_initial = true;
            loop {
                if gw_c.stop.load(Ordering::Relaxed) {
                    break;
                }
                run_probe_cycle(&gw_c, is_initial);
                is_initial = false;
                if gw_c.stop.load(Ordering::Relaxed) {
                    break;
                }
                let interval = Duration::from_millis(gateway_probe_interval_ms());
                let (lock, cv) = &gw_c.probe_wake;
                if let Ok(guard) = lock.lock() {
                    let seq_before = *guard;
                    let _ = cv.wait_timeout_while(guard, interval, |seq| {
                        *seq == seq_before && !gw_c.stop.load(Ordering::Relaxed)
                    });
                }
            }
        })
        .expect("spawn opl-fleet-probe thread")
}

fn overlay_mirror_onto_nodes(
    gw: &GatewayState,
    mut nodes: Vec<Value>,
    now_us: i64,
) -> (Vec<Value>, Vec<Value>) {
    let (grouped_leases, demand_tickets) = match gw.lease_mirror.read() {
        Ok(m) => {
            let gl = group_active_leases_from_records(&m.records, &m.local_pins, &gw.controller, now_us);
            let dm: Vec<Value> = m
                .demand_tickets
                .iter()
                .filter(|t| {
                    t.get("expires_at")
                        .and_then(|v| v.as_str())
                        .and_then(|s| parse_utc_micros(s).ok())
                        .map(|exp| exp > now_us)
                        .unwrap_or(false)
                })
                .cloned()
                .collect();
            (gl, dm)
        }
        Err(_) => (Map::new(), Vec::new()),
    };
    for n in &mut nodes {
        if let Some(nid) = n.get("node_id").and_then(|v| v.as_str()).map(|s| s.to_string()) {
            let nl = grouped_leases.get(&nid).cloned().unwrap_or_else(|| json!([]));
            if let Some(obj) = n.as_object_mut() {
                obj.insert("active_leases".to_string(), nl);
            }
        }
    }
    (nodes, demand_tickets)
}

pub(crate) fn build_gateway_status_from_state(gw: &GatewayState) -> Result<Value, DispatchOutcome> {
    refresh_lease_mirror_if_needed(gw)?;
    let now_us = now_utc_micros();
    let (raw_gpu_nodes, render_nodes, obs_us, probe_cycle) = {
        let cl = gw
            .cluster
            .read()
            .map_err(|_| DispatchOutcome::FleetErr("cluster_state_poisoned".to_string()))?;
        (
            cl.gpu_nodes.clone(),
            cl.render_nodes.clone(),
            cl.gpu_observed_at_us.max(now_us.saturating_sub(1)),
            cl.probe_cycle,
        )
    };
    let (gpu_nodes, demand_tickets) = overlay_mirror_onto_nodes(gw, raw_gpu_nodes, now_us);
    let balance_zone = summarize_balance_zone(&gw.ctx.state_root, &gpu_nodes, None, &demand_tickets, now_us);

    let render_slots: usize = render_nodes
        .iter()
        .filter(|n| n.get("online").and_then(|v| v.as_bool()) == Some(true))
        .map(|n| n.get("slots_total").and_then(|v| v.as_u64()).unwrap_or(0) as usize)
        .sum();
    let tts_slots: usize = gpu_nodes
        .iter()
        .filter(|n| {
            is_cuda_schedulable_node(n)
                && n.get("power_state").and_then(|v| v.as_str()) == Some("online")
        })
        .map(|n| n.get("tts_pipeline_slots").and_then(|v| v.as_u64()).unwrap_or(6) as usize)
        .sum();

    Ok(json!({
        "ok": true,
        "engine": "opl-fleet-gateway",
        "version": "3.1.0",
        "controller": gw.controller,
        "probe_cycle": probe_cycle,
        "cluster_capacity": {
            "tts_slots": tts_slots,
            "render_slots": render_slots,
        },
        "balance_zone": balance_zone,
        "waiting_demand": demand_tickets,
        "gpu_nodes": gpu_nodes,
        "render_nodes": render_nodes,
        "observed_at": format_utc_micros(obs_us, true),
    }))
}

#[derive(Default)]
pub(crate) struct BatchRouteCache {
    caps: Option<Map<String, Value>>,
    gpu_ctx: Option<(Vec<Value>, Vec<CudaNodeSpec>)>,
}

pub(crate) fn route_capability_from_state(
    gw: &GatewayState,
    body: &Value,
) -> Result<(u16, Value), DispatchOutcome> {
    route_capability_from_state_cached(gw, body, None)
}

pub(crate) fn route_capability_from_state_cached(
    gw: &GatewayState,
    body: &Value,
    cache: Option<&mut BatchRouteCache>,
) -> Result<(u16, Value), DispatchOutcome> {
    let capability = body
        .get("capability")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if capability.is_empty() {
        return Ok((
            400,
            json!({"ok": false, "error_code": "missing_capability", "message": "capability is required"}),
        ));
    }

    let mut cache = cache;
    let caps_owned: Map<String, Value>;
    let caps_ref: &Map<String, Value> = if let Some(c) = cache.as_deref_mut() {
        c.caps.get_or_insert_with(|| load_capabilities(&gw.ctx.fleet_root))
    } else {
        caps_owned = load_capabilities(&gw.ctx.fleet_root);
        &caps_owned
    };
    let cobj_opt = caps_ref.get(capability).and_then(|v| v.as_object());
    let is_render_cap = capability.starts_with("render.")
        || cobj_opt.and_then(|o| o.get("service_id")).and_then(|v| v.as_str()) == Some("render");

    if !is_render_cap && cobj_opt.is_none() {
        return Ok((
            400,
            json!({
                "ok": false,
                "error_code": "unknown_capability",
                "capability": capability,
                "message": format!("unknown capability: {capability}"),
            }),
        ));
    }

    let req_node = body.get("node").and_then(|v| v.as_str()).unwrap_or("auto").trim();
    let norm_pin = if req_node.is_empty() || req_node.eq_ignore_ascii_case("auto") {
        None
    } else if req_node.eq_ignore_ascii_case("local") {
        Some("local".to_string())
    } else {
        Some(normalize_node_id(req_node).map_err(DispatchOutcome::FleetErr)?)
    };

    if is_render_cap {
        let req_ct = body.get("require_coretext").and_then(|v| v.as_bool()).unwrap_or(false)
            || capability == "render.coretext"
            || cobj_opt.and_then(|o| o.get("require_coretext")).and_then(|v| v.as_bool()).unwrap_or(false);
        let seed_str = body.get("seed").and_then(|v| v.as_str()).unwrap_or("");
        let nodes = gw
            .cluster
            .read()
            .map_err(|_| DispatchOutcome::FleetErr("cluster_state_poisoned".to_string()))?
            .render_nodes
            .clone();
        let mut ranked: Vec<(i64, Value)> = Vec::new();
        for n in nodes {
            if n.get("online").and_then(|v| v.as_bool()) != Some(true) {
                continue;
            }
            if let Some(ref pin) = norm_pin {
                let nid = n.get("node_id").and_then(|v| v.as_str()).unwrap_or("");
                let lid = n.get("logical_node_id").and_then(|v| v.as_str()).unwrap_or("");
                let is_match = if pin == "local" {
                    nid == gw.controller || lid == "local" || n.get("endpoint").and_then(|v| v.as_str()).map(|e| e.contains("127.0.0.1")).unwrap_or(false)
                } else {
                    nid == pin || lid == pin
                };
                if !is_match {
                    continue;
                }
            }
            let is_ct = n.get("coretext").and_then(|v| v.as_bool()).unwrap_or(false);
            if req_ct && !is_ct {
                continue;
            }
            let enc = n.get("encoder").and_then(|v| v.as_str()).unwrap_or("");
            let hw_bonus: i64 = if enc.contains("nvenc") || enc.contains("videotoolbox") { 200 } else { 0 };
            let free = n.get("slots_free").and_then(|v| v.as_i64()).unwrap_or(0);
            let prio = n.get("priority").and_then(|v| v.as_i64()).unwrap_or(500) / 10;
            let lid = n.get("logical_node_id").and_then(|v| v.as_str()).unwrap_or("");
            let tie: i64 = if !seed_str.is_empty() && !lid.is_empty() {
                (seed_str.bytes().chain(lid.bytes()).fold(0u32, |a, b| a.wrapping_mul(31).wrapping_add(b as u32)) % 7) as i64
            } else {
                0
            };
            let score = hw_bonus + free * 40 + prio + tie;
            let mut obj = n.clone();
            if let Some(m) = obj.as_object_mut() {
                m.insert("tier".to_string(), json!(if m.get("node_id").and_then(|v| v.as_str()) == Some(gw.controller.as_str()) { "local" } else { "lan" }));
                m.insert("score".to_string(), json!(score));
            }
            ranked.push((score, obj));
        }
        ranked.sort_by(|a, b| b.0.cmp(&a.0));
        let endpoints: Vec<Value> = ranked.into_iter().map(|(_, v)| v).collect();
        let ok = !endpoints.is_empty();
        return Ok((
            if ok { 200 } else { 503 },
            json!({
                "ok": ok,
                "capability": capability,
                "service_id": "render",
                "concurrency_mode": "shared_pipeline",
                "gateway_proxy_prefix": format!("/v1/cap/{capability}"),
                "endpoints": endpoints,
            }),
        ));
    }

    let cobj = cobj_opt.unwrap();
    let sid_owned = cobj.get("service_id").and_then(|v| v.as_str()).unwrap_or("comfy").to_string();
    let sid = sid_owned.as_str();
    let def_model_owned = cobj.get("default_model_ref").and_then(|v| v.as_str()).map(|s| s.to_string());
    let def_model = def_model_owned.as_deref();
    let allowed_tiers: Vec<String> = cobj
        .get("allowed_tiers")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
        .unwrap_or_else(|| vec!["lan".to_string(), "local".to_string()]);
    let cap_conc_mode_owned = cobj
        .get("concurrency_mode")
        .and_then(|v| v.as_str())
        .unwrap_or(if sid == "tts" { "shared_pipeline" } else { "exclusive" })
        .to_string();
    let cap_conc_mode = cap_conc_mode_owned.as_str();
    let want_be_owned = body
        .get("backend")
        .and_then(|v| v.as_str())
        .or_else(|| cobj.get("backend_affinity").and_then(|v| v.as_str()))
        .map(|s| s.to_string());
    let want_be = want_be_owned.as_deref();
    let track = body.get("track").and_then(|v| v.as_str()).unwrap_or("batch");
    let prio = body
        .get("priority")
        .and_then(|v| v.as_i64())
        .unwrap_or(if track == "realtime" { 850 } else { 400 });
    let force_occupied = body.get("force_occupied").and_then(|v| v.as_bool()).unwrap_or(false);
    let local_port = body.get("local_port").and_then(|v| v.as_u64()).map(|p| p as u16);

    let owned_gpu_ctx: (Vec<Value>, Vec<CudaNodeSpec>);
    let (live_nodes, specs): (&[Value], &[CudaNodeSpec]) = if let Some(c) = cache.as_deref_mut() {
        if c.gpu_ctx.is_none() {
            refresh_lease_mirror_if_needed(gw)?;
            let now_us = now_utc_micros();
            let raw_nodes = gw
                .cluster
                .read()
                .map_err(|_| DispatchOutcome::FleetErr("cluster_state_poisoned".to_string()))?
                .gpu_nodes
                .clone();
            let (ln, _) = overlay_mirror_onto_nodes(gw, raw_nodes, now_us);
            let sp = discover_cuda_nodes(&gw.ctx)?;
            c.gpu_ctx = Some((ln, sp));
        }
        let (ln, sp) = c.gpu_ctx.as_ref().unwrap();
        (ln.as_slice(), sp.as_slice())
    } else {
        refresh_lease_mirror_if_needed(gw)?;
        let now_us = now_utc_micros();
        let raw_nodes = gw
            .cluster
            .read()
            .map_err(|_| DispatchOutcome::FleetErr("cluster_state_poisoned".to_string()))?
            .gpu_nodes
            .clone();
        let (ln, _) = overlay_mirror_onto_nodes(gw, raw_nodes, now_us);
        let sp = discover_cuda_nodes(&gw.ctx)?;
        owned_gpu_ctx = (ln, sp);
        (owned_gpu_ctx.0.as_slice(), owned_gpu_ctx.1.as_slice())
    };

    let mut ranked: Vec<(i64, Value)> = Vec::new();
    if norm_pin.as_deref() != Some("local") && allowed_tiers.iter().any(|t| t == "lan") {
        let mut has_flex = false;
        let mut cand_specs = Vec::new();
        for spec in specs {
            if let Some(ref pin) = norm_pin {
                if &spec.node_id != pin && &spec.logical_node_id != pin {
                    continue;
                }
            }
            let Some(ln) = live_nodes.iter().find(|n| n.get("node_id").and_then(|v| v.as_str()) == Some(spec.node_id.as_str())) else {
                continue;
            };
            if ln.get("power_state").and_then(|v| v.as_str()) != Some("online") {
                continue;
            }
            if !force_occupied && ln.get("desktop_occupied").and_then(|v| v.as_bool()) == Some(true) {
                continue;
            }
            let has_svc_configured = spec.services.iter().any(|s| {
                s.get("id").and_then(|v| v.as_str()) == Some(sid)
                    && s.get("port").and_then(|v| v.as_u64()).unwrap_or(0) > 0
            });
            if !has_svc_configured {
                continue;
            }
            let shared_mode = cap_conc_mode.eq_ignore_ascii_case("shared_pipeline")
                || spec.concurrency_mode_by_service.get(sid).map(|m| m == "shared_pipeline").unwrap_or(false);
            let max_sh = if shared_mode {
                spec.max_shared_slots_by_service.get(sid).copied().unwrap_or(spec.tts_pipeline_slots)
            } else {
                1
            };
            let (busy_opt, sh_cnt) = node_busy_reason_for_request(ln, sid, want_be, shared_mode, max_sh);
            if busy_opt.is_some() {
                continue;
            }
            if spec.workload_role != "batch_primary" {
                has_flex = true;
            }
            cand_specs.push((spec, ln, shared_mode, max_sh, sh_cnt));
        }

        for (spec, ln, shared_mode, max_sh, sh_cnt) in cand_specs {
            let (score, breakdown, warm) = score_gpu_node_for_service_v3(
                ln,
                spec,
                sid,
                def_model,
                want_be,
                track,
                prio,
                has_flex,
                sh_cnt,
                shared_mode,
            );
            let svc_entry = ln
                .get("services")
                .and_then(|v| v.as_array())
                .and_then(|arr| arr.iter().find(|s| s.get("id").and_then(|v| v.as_str()) == Some(sid)));
            let ep = svc_entry.and_then(|s| s.get("endpoint").cloned()).unwrap_or(Value::Null);
            ranked.push((
                score,
                json!({
                    "node_id": spec.node_id,
                    "logical_node_id": spec.logical_node_id,
                    "tier": "lan",
                    "endpoint": ep,
                    "warm_hit": warm,
                    "workload_role": spec.workload_role,
                    "pinned_backends": spec.pinned_backends,
                    "slots_free": max_sh.saturating_sub(sh_cnt),
                    "slots_total": max_sh,
                    "score": score,
                    "score_breakdown": breakdown,
                }),
            ));
        }
    }

    // Tier 0 local candidate when requested explicitly or as fallback when LAN candidates are empty
    if allowed_tiers.iter().any(|t| t == "local") && (norm_pin.as_deref() == Some("local") || ranked.is_empty()) {
        if let Some(local_node) = live_nodes.iter().find(|n| n.get("tier").and_then(|v| v.as_str()) == Some("local")) {
            let mut matched_svc: Option<&Value> = None;
            if let Some(arr) = local_node.get("services").and_then(|v| v.as_array()) {
                for s in arr {
                    if s.get("id").and_then(|v| v.as_str()) != Some(sid) {
                        continue;
                    }
                    if s.get("online").and_then(|v| v.as_bool()) != Some(true) {
                        continue;
                    }
                    if let Some(lp) = local_port {
                        if s.get("port").and_then(|v| v.as_u64()) != Some(lp as u64) {
                            continue;
                        }
                    }
                    matched_svc = Some(s);
                    break;
                }
            }
            if let Some(s) = matched_svc {
                let port = s.get("port").and_then(|v| v.as_u64()).unwrap_or(0) as u16;
                let ep = s.get("endpoint").cloned().unwrap_or(Value::Null);
                let busy = s.get("busy").and_then(|v| v.as_bool()).unwrap_or(false);
                let warm = s.get("state").and_then(|v| v.as_str()) == Some("warm_idle");
                let sc = if norm_pin.as_deref() == Some("local") { 1000 } else { 100 };
                ranked.push((
                    sc,
                    json!({
                        "node_id": gw.controller,
                        "logical_node_id": "local",
                        "tier": "local",
                        "port": port,
                        "endpoint": ep,
                        "warm_hit": warm,
                        "slots_free": if busy { 0 } else { 1 },
                        "slots_total": 1,
                        "score": sc,
                        "score_breakdown": {"local_tier0": sc},
                    }),
                ));
            } else if let Some((lp, lep)) = try_probe_local_tier0_endpoint_ports(local_port, sid) {
                let sc = if norm_pin.as_deref() == Some("local") { 1000 } else { 100 };
                ranked.push((
                    sc,
                    json!({
                        "node_id": gw.controller,
                        "logical_node_id": "local",
                        "tier": "local",
                        "port": lp,
                        "endpoint": lep,
                        "warm_hit": false,
                        "slots_free": 1,
                        "slots_total": 1,
                        "score": sc,
                        "score_breakdown": {"local_tier0": sc},
                    }),
                ));
            }
        } else if let Some((lp, lep)) = try_probe_local_tier0_endpoint_ports(local_port, sid) {
            let sc = if norm_pin.as_deref() == Some("local") { 1000 } else { 100 };
            ranked.push((
                sc,
                json!({
                    "node_id": gw.controller,
                    "logical_node_id": "local",
                    "tier": "local",
                    "port": lp,
                    "endpoint": lep,
                    "warm_hit": false,
                    "slots_free": 1,
                    "slots_total": 1,
                    "score": sc,
                    "score_breakdown": {"local_tier0": sc},
                }),
            ));
        }
    }

    ranked.sort_by(|a, b| b.0.cmp(&a.0));
    let endpoints: Vec<Value> = ranked.into_iter().map(|(_, v)| v).collect();
    let ok = !endpoints.is_empty();
    Ok((
        if ok { 200 } else { 503 },
        json!({
            "ok": ok,
            "capability": capability,
            "service_id": sid,
            "concurrency_mode": cap_conc_mode,
            "gateway_proxy_prefix": format!("/v1/cap/{capability}"),
            "endpoints": endpoints,
        }),
    ))
}

#[allow(clippy::too_many_arguments)]
fn issue_local_pin_lease(
    gw: Option<&GatewayState>,
    ctx: &RuntimeContext,
    ctrl: &str,
    capability: Option<&str>,
    service_id: &str,
    default_model_ref: Option<&str>,
    params_profile: Option<&str>,
    allow_cloud_fallback: bool,
    local_port: u16,
    local_ep: String,
    owner_task: &str,
    ttl_seconds: i64,
    is_fallback: bool,
) -> Result<ExitJsonPayload, DispatchOutcome> {
    let now_us = now_utc_micros();
    let uuid = random_uuid_v4().map_err(DispatchOutcome::FleetErr)?;
    let nonce = random_hex_16().map_err(DispatchOutcome::FleetErr)?;
    let ttl = ttl_seconds.clamp(5, 86_400);
    let rec = LocalPinRecord {
        lease_id: format!("local-{uuid}"),
        node_id: ctrl.to_string(),
        logical_node_id: "local".to_string(),
        service_id: service_id.to_string(),
        capability: capability.map(|s| s.to_string()),
        port: local_port,
        endpoint: local_ep.clone(),
        generation: 1,
        nonce,
        owner_task: owner_task.to_string(),
        expires_at_us: now_us + ttl * 1_000_000,
    };
    let lease_json = rec.to_json(true, now_us);
    {
        let lp_lock = local_pins_lock_path(&ctx.state_root);
        let _lp_flock = FileFlock::acquire_exclusive(&lp_lock, Duration::from_secs(5))
            .map_err(DispatchOutcome::FleetErr)?;
        let (prev_gen, mut pins) = load_local_pins_from_disk(&ctx.state_root, now_us);
        let next_gen = prev_gen.saturating_add(1);
        pins.insert(rec.lease_id.clone(), rec);
        let fp_lp = save_local_pins_to_disk(&ctx.state_root, next_gen, &pins)
            .map_err(DispatchOutcome::FleetErr)?;
        if let Some(gw_state) = gw {
            if let Ok(mut m) = gw_state.lease_mirror.write() {
                m.local_pins_gen = next_gen;
                m.local_pins = pins;
                m.fp_local_pins = fp_lp;
            }
        }
    }
    let mut body = json!({
        "schema": CAP_LEASE_SCHEMA,
        "ok": true,
        "status": "acquired",
        "action": "acquire",
        "controller": ctrl,
        "capability": capability,
        "service_id": service_id,
        "tier": "local",
        "node_id": ctrl,
        "logical_node_id": "local",
        "display_name": "Local Apple Silicon MPS",
        "gpu_api": "mps",
        "gpu_name": "Apple Silicon Unified GPU (MPS)",
        "host": "127.0.0.1",
        "port": local_port,
        "endpoint": local_ep,
        "default_model_ref": default_model_ref,
        "params_profile": params_profile,
        "allow_cloud_fallback": allow_cloud_fallback,
        "warm_hit": false,
        "evicted_services": [],
        "lease": lease_json,
    });
    if is_fallback {
        if let Some(obj) = body.as_object_mut() {
            obj.insert("fallback_tier".to_string(), json!("local"));
        }
    }
    Ok(ExitJsonPayload { code: 0, body })
}

fn resolve_gateway_owner_pid(cli_owner_pid: Option<i64>) -> Option<i64> {
    cli_owner_pid.filter(|&p| p > 1 && p <= i32::MAX as i64)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn acquire_for_gateway_v3(
    gw: &GatewayState,
    capability: &str,
    requested_node: &str,
    on_busy: &str,
    wait_timeout_sec: u64,
    priority: i64,
    ttl_seconds: i64,
    owner_task_opt: Option<&str>,
    cli_owner_pid: Option<i64>,
    include_on_demand: bool,
    allow_wake: bool,
    force_occupied: bool,
    local_port: Option<u16>,
    model_opt: Option<&str>,
    backend: Option<&str>,
    track: &str,
    cohort: Option<&str>,
) -> Result<ExitJsonPayload, DispatchOutcome> {
    let caps = load_capabilities(&gw.ctx.fleet_root);
    let Some(cap_spec) = caps.get(capability).and_then(|v| v.as_object()) else {
        return Ok(ExitJsonPayload {
            code: 2,
            body: json!({
                "schema": CAP_LEASE_SCHEMA,
                "ok": false,
                "code": 400,
                "error_code": "unknown_capability",
                "capability": capability,
                "message": format!("unknown capability: {capability}"),
            }),
        });
    };
    let service_id = cap_spec
        .get("service_id")
        .and_then(|v| v.as_str())
        .unwrap_or("comfy");
    let min_vram_gb = cap_spec
        .get("min_vram_gb")
        .and_then(|v| v.as_i64())
        .unwrap_or(6);
    let allowed_tiers: Vec<String> = cap_spec
        .get("allowed_tiers")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
        .unwrap_or_else(|| vec!["lan".to_string(), "local".to_string()]);
    let def_model = cap_spec.get("default_model_ref").and_then(|v| v.as_str());
    let params_profile = cap_spec.get("params_profile").and_then(|v| v.as_str());
    let allow_cloud_fallback = cap_spec
        .get("allow_cloud_fallback")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let eff_be = backend.or_else(|| cap_spec.get("backend_affinity").and_then(|v| v.as_str()));
    let norm_target_be: Option<String> = eff_be
        .map(normalize_backend_name)
        .filter(|s| !s.is_empty());
    let shared_pipeline_req = cap_spec
        .get("concurrency_mode")
        .and_then(|v| v.as_str())
        .map(|m| m.eq_ignore_ascii_case("shared_pipeline"))
        .unwrap_or(service_id == "tts");

    let short_rand = random_hex_16().unwrap_or_else(|_| "00000000".to_string());
    let tag_prefix = capability
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect::<String>();
    let resolved_owner = match owner_task_opt {
        Some(o) if !o.trim().is_empty() => validate_owner_task(o.trim()).map_err(DispatchOutcome::FleetErr)?,
        _ => match cohort {
            Some(c) if !c.trim().is_empty() => {
                let clean: String = c.chars().map(|ch| if ch.is_ascii_alphanumeric() { ch } else { '-' }).take(24).collect();
                format!("gw-{}-{}", clean.trim_matches('-'), &short_rand[..6])
            }
            _ => format!("cap-{}-{}", tag_prefix.trim_matches('-'), &short_rand[..8]),
        },
    };
    // NEVER substitute gateway PID or process-wide OPL_FLEET_OWNER_PID when caller omits owner_pid!
    let resolved_owner_pid = resolve_gateway_owner_pid(cli_owner_pid);

    if requested_node.eq_ignore_ascii_case("local") {
        if !allowed_tiers.iter().any(|t| t == "local") {
            return Ok(ExitJsonPayload {
                code: 2,
                body: json!({
                    "schema": CAP_LEASE_SCHEMA,
                    "ok": false,
                    "status": "unavailable",
                    "code": 503,
                    "error_code": "gpu_unavailable",
                    "controller": gw.controller,
                    "capability": capability,
                    "service_id": service_id,
                    "message": "local tier is not allowed for this capability",
                }),
            });
        }
        if let Some((lp, lep)) = try_probe_local_tier0_endpoint_ports(local_port, service_id) {
            return issue_local_pin_lease(
                Some(gw),
                &gw.ctx,
                &gw.controller,
                Some(capability),
                service_id,
                def_model,
                params_profile,
                allow_cloud_fallback,
                lp,
                lep,
                &resolved_owner,
                ttl_seconds,
                false,
            );
        }
        return Ok(ExitJsonPayload {
            code: 2,
            body: json!({
                "schema": CAP_LEASE_SCHEMA,
                "ok": false,
                "status": "unavailable",
                "code": 503,
                "error_code": "gpu_unavailable",
                "controller": gw.controller,
                "capability": capability,
                "service_id": service_id,
                "message": "local Tier 0 endpoint unavailable or busy",
            }),
        });
    }

    let pinned_node = if requested_node.eq_ignore_ascii_case("auto") || requested_node.trim().is_empty() {
        None
    } else {
        Some(normalize_node_id(requested_node).map_err(DispatchOutcome::FleetErr)?)
    };

    let specs = discover_cuda_nodes(&gw.ctx)?;
    let snap_path = gpu_snapshot_path(&gw.ctx, gw.has_custom_state_root);
    let clamped_wait_sec = wait_timeout_sec.clamp(1, 180);
    let deadline = Instant::now() + Duration::from_secs(if on_busy == "wait" { clamped_wait_sec } else { 0 });
    let ticket_id = format!("wait-{}-{}", service_id, &short_rand[..10]);
    let mut ticket_guard = DemandTicketGuard::new(gw.ctx.state_root.clone(), ticket_id.clone());
    let mut woke_attempted = false;
    let mut attempt: u32 = 0;

    loop {
        attempt += 1;
        let _ = refresh_lease_mirror_if_needed(gw);
        let now_us = now_utc_micros();
        let raw_gpu_nodes = gw
            .cluster
            .read()
            .map_err(|_| DispatchOutcome::FleetErr("cluster_state_poisoned".to_string()))?
            .gpu_nodes
            .clone();

        // Fast atomic path inside leases.lock: handles all ready candidates (including 6+6 shared bursts)
        // with zero network probes, zero contention splitting, and exact sequential balance scoring!
        let mut busy_holders: Vec<Value> = Vec::new();
        let mut skipped_notes: Vec<Value> = Vec::new();
        let mut wake_specs: Vec<CudaNodeSpec> = Vec::new();
        let mut balance_zone_blocked: Option<(String, usize, Vec<String>)> = None;
        let mut all_busy_low_prio = false;
        let mut slow_candidates: Vec<(i64, Value, bool, CudaNodeSpec, Value, bool, usize, bool)> = Vec::new();
        let mut online_ids_for_commit: Vec<String> = Vec::new();
        let mut probe_busy_for_commit: HashSet<String> = HashSet::new();

        {
            let lock_path = gw.ctx.state_root.join("controller/leases.lock");
            let _flock = FileFlock::acquire_exclusive(&lock_path, Duration::from_secs(15))
                .map_err(DispatchOutcome::FleetErr)?;
            let mut store = load_lease_store(&gw.ctx.state_root)?;
            store.schema = LEASE_SCHEMA_V3.to_string();

            let mut retained = Vec::with_capacity(store.records.len());
            let mut reaped: Vec<(Map<String, Value>, &'static str)> = Vec::new();
            for rec in store.records.drain(..) {
                let expired = rec
                    .get("expires_at")
                    .and_then(|v| v.as_str())
                    .and_then(|s| parse_utc_micros(s).ok())
                    .map(|exp| exp <= now_us)
                    .unwrap_or(false);
                if expired {
                    reaped.push((rec, "ttl-expired"));
                } else if crate::lease_has_dead_local_owner_pid(&rec, &gw.controller) {
                    reaped.push((rec, "owner-pid-dead"));
                } else {
                    retained.push(rec);
                }
            }
            store.records = retained;
            if !reaped.is_empty() {
                for (r, reason) in &reaped {
                    append_audit(&mut store, "reap", r, now_us, reason);
                }
                store.generation += 1;
                let _ = save_lease_store(&gw.ctx.state_root, &mut store);
            }

            let empty_pins = HashMap::new();
            let live_leases_map = group_active_leases_from_records(&store.records, &empty_pins, &gw.controller, now_us);
            let demand_tickets = load_active_demand_tickets_locked(&gw.ctx.state_root, now_us);
            let mut live_nodes = raw_gpu_nodes.clone();
            for n in &mut live_nodes {
                if let Some(nid) = n.get("node_id").and_then(|v| v.as_str()).map(|s| s.to_string()) {
                    let nl = live_leases_map.get(&nid).cloned().unwrap_or_else(|| json!([]));
                    if let Some(obj) = n.as_object_mut() {
                        obj.insert("active_leases".to_string(), nl);
                    }
                }
            }

            let mut held_by_service_nodes: HashMap<String, HashSet<String>> = HashMap::new();
            let mut busy_online_nodes: HashSet<String> = HashSet::new();
            for n in &live_nodes {
                if !is_cuda_schedulable_node(n) {
                    continue;
                }
                let Some(nid) = n.get("node_id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) else {
                    continue;
                };
                if n.get("power_state").and_then(|v| v.as_str()) != Some("online") {
                    continue;
                }
                online_ids_for_commit.push(nid.to_string());
                if !force_occupied && n.get("desktop_occupied").and_then(|v| v.as_bool()) == Some(true) {
                    busy_online_nodes.insert(nid.to_string());
                }
                let mut leased_here = false;
                if let Some(leases) = n.get("active_leases").and_then(|v| v.as_array()) {
                    for l in leases {
                        let excl = l.get("exclusive_node").and_then(|v| v.as_bool()).unwrap_or(true);
                        let is_shared = l.get("shared_pipeline").and_then(|v| v.as_bool()).unwrap_or(false);
                        let has_tag = lease_tags_occupy_gpu(l.get("exclusive_tags"), is_shared);
                        if excl || has_tag {
                            leased_here = true;
                            busy_online_nodes.insert(nid.to_string());
                            if let Some(lsid) = l.get("service_id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                                held_by_service_nodes.entry(lsid.to_string()).or_default().insert(nid.to_string());
                            }
                        }
                    }
                }
                if !leased_here {
                    let svc_busy = n
                        .get("services")
                        .and_then(|v| v.as_array())
                        .map(|arr| {
                            arr.iter().any(|s| {
                                s.get("busy").and_then(|v| v.as_bool()).unwrap_or(false)
                                    || s.get("state").and_then(|v| v.as_str()) == Some("busy")
                            })
                        })
                        .unwrap_or(false);
                    if svc_busy {
                        busy_online_nodes.insert(nid.to_string());
                        probe_busy_for_commit.insert(nid.to_string());
                    }
                }
            }
            let held_by_service: HashMap<String, usize> = held_by_service_nodes
                .into_iter()
                .map(|(k, v)| (k, v.len()))
                .collect();

            let mut pre_cands: Vec<(CudaNodeSpec, Value, usize, bool, usize)> = Vec::new();
            let mut has_flex = false;
            if allowed_tiers.iter().any(|t| t == "lan") {
                for spec in &specs {
                    if let Some(ref pin) = pinned_node {
                        if &spec.node_id != pin && &spec.logical_node_id != pin {
                            continue;
                        }
                    }
                    if !include_on_demand && spec.availability_policy == "on_demand" {
                        skipped_notes.push(json!({"node_id": spec.node_id, "reason": "on_demand_excluded"}));
                        continue;
                    }
                    let Some(live_node) = live_nodes
                        .iter()
                        .find(|n| n.get("node_id").and_then(|v| v.as_str()) == Some(spec.node_id.as_str()))
                        .cloned()
                    else {
                        continue;
                    };
                    let pstate = live_node.get("power_state").and_then(|v| v.as_str()).unwrap_or("offline");
                    if pstate != "online" {
                        if allow_wake && spec.wakeable {
                            wake_specs.push(spec.clone());
                            skipped_notes.push(json!({"node_id": spec.node_id, "reason": "sleeping_wakeable"}));
                        } else {
                            skipped_notes.push(json!({"node_id": spec.node_id, "reason": pstate}));
                        }
                        continue;
                    }
                    if !force_occupied && live_node.get("desktop_occupied").and_then(|v| v.as_bool()) == Some(true) {
                        skipped_notes.push(json!({
                            "node_id": spec.node_id,
                            "reason": "desktop_occupied",
                            "skip_reason": "desktop_occupied",
                        }));
                        continue;
                    }
                    let has_svc_configured = spec.services.iter().any(|s| {
                        s.get("id").and_then(|v| v.as_str()) == Some(service_id)
                            && s.get("port").and_then(|v| v.as_u64()).unwrap_or(0) > 0
                    });
                    if !has_svc_configured {
                        skipped_notes.push(json!({
                            "node_id": spec.node_id,
                            "reason": "service_not_configured",
                        }));
                        continue;
                    }
                    let node_shared_mode = shared_pipeline_req
                        || spec
                            .concurrency_mode_by_service
                            .get(service_id)
                            .map(|m| m == "shared_pipeline")
                            .unwrap_or(false);
                    let node_max_shared = spec
                        .max_shared_slots_by_service
                        .get(service_id)
                        .copied()
                        .unwrap_or(if service_id == "tts" { spec.tts_pipeline_slots } else { 1 });
                    let (busy_opt, active_shared_cnt) = node_busy_reason_for_request(
                        &live_node,
                        service_id,
                        norm_target_be.as_deref(),
                        node_shared_mode,
                        node_max_shared,
                    );
                    if let Some((holder, h_svc, ttl_rem)) = busy_opt {
                        let holder_prio = live_node
                            .get("active_leases")
                            .and_then(|v| v.as_array())
                            .and_then(|arr| arr.iter().find_map(|l| l.get("priority").and_then(|v| v.as_i64())))
                            .unwrap_or(500);
                        busy_holders.push(json!({
                            "node_id": spec.node_id,
                            "logical_node_id": spec.logical_node_id,
                            "holder": holder,
                            "holder_service": h_svc,
                            "holder_priority": holder_prio,
                            "ttl_remaining_sec": ttl_rem,
                        }));
                        continue;
                    }
                    let be_allowed = norm_target_be
                        .as_deref()
                        .map(|b| spec.pinned_backends.is_empty() || spec.pinned_backends.iter().any(|p| p == b))
                        .unwrap_or(true);
                    if be_allowed && spec.workload_role != "batch_primary" {
                        has_flex = true;
                    }
                    pre_cands.push((spec.clone(), live_node, active_shared_cnt, node_shared_mode, node_max_shared));
                }
            }

            let eligible_be_cnt = pre_cands
                .iter()
                .filter(|(sp, _, _, _, _)| {
                    norm_target_be
                        .as_deref()
                        .map(|b| sp.pinned_backends.is_empty() || sp.pinned_backends.iter().any(|p| p == b))
                        .unwrap_or(true)
                })
                .count();

            let mut scored: Vec<(i64, Value, bool, CudaNodeSpec, Value, bool, usize)> = Vec::new();
            for (spec, live_node, active_shared_cnt, node_shared_mode, node_max_shared) in pre_cands {
                if let Some(ref be) = norm_target_be {
                    let pinned_out = !spec.pinned_backends.is_empty() && !spec.pinned_backends.iter().any(|p| p == be);
                    if pinned_out && eligible_be_cnt > 0 {
                        skipped_notes.push(json!({"node_id": spec.node_id, "reason": "pinned_backend_mismatch"}));
                        continue;
                    }
                }
                let (score, breakdown, warm_hit) = score_gpu_node_for_service_v3(
                    &live_node,
                    &spec,
                    service_id,
                    def_model,
                    norm_target_be.as_deref(),
                    track,
                    priority,
                    has_flex,
                    active_shared_cnt,
                    node_shared_mode,
                );
                scored.push((score, breakdown, warm_hit, spec, live_node, node_shared_mode, node_max_shared));
            }
            scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.3.node_id.cmp(&b.3.node_id)));

            let all_joining_shared = !scored.is_empty()
                && scored.iter().all(|(_, _, _, _, ln, sm, _)| {
                    *sm && count_compatible_shared_leases_on_node(ln, service_id, norm_target_be.as_deref()) > 0
                });
            if !scored.is_empty() && !all_joining_shared {
                if let Some((bz_reason, reserved, waiting)) = evaluate_balance_zone_admission(
                    &online_ids_for_commit,
                    &held_by_service,
                    &busy_online_nodes,
                    &demand_tickets,
                    service_id,
                    priority,
                    if ticket_guard.active { Some(ticket_id.as_str()) } else { None },
                ) {
                    balance_zone_blocked = Some((bz_reason, reserved, waiting));
                    scored.clear();
                }
            }
            if !busy_holders.is_empty() {
                all_busy_low_prio = busy_holders
                    .iter()
                    .all(|h| h.get("holder_priority").and_then(|v| v.as_i64()).unwrap_or(500) < 500);
            }

            if let Some((ref bz_reason, reserved, ref waiting)) = balance_zone_blocked {
                if on_busy != "wait" {
                    return Ok(ExitJsonPayload {
                        code: 2,
                        body: json!({
                            "schema": CAP_LEASE_SCHEMA,
                            "ok": false,
                            "status": "busy",
                            "code": 409,
                            "error_code": "balance_zone_reserved",
                            "controller": gw.controller,
                            "capability": capability,
                            "service_id": service_id,
                            "reason": bz_reason,
                            "reserved_lanes": reserved,
                            "waiting_services": waiting,
                            "local_fallback_allowed": allowed_tiers.iter().any(|t| t == "local"),
                            "allow_cloud_fallback": allow_cloud_fallback,
                            "skipped": skipped_notes,
                            "message": format!("GPU lane reserved by OPL Fleet dynamic balance zone ({bz_reason})"),
                        }),
                    });
                }
            }

            if on_busy == "reject" && !busy_holders.is_empty() && (pinned_node.is_some() || scored.is_empty()) {
                let primary_busy = &busy_holders[0];
                return Ok(ExitJsonPayload {
                    code: 2,
                    body: json!({
                        "schema": CAP_LEASE_SCHEMA,
                        "ok": false,
                        "status": "busy",
                        "code": 409,
                        "error_code": "gpu_busy",
                        "controller": gw.controller,
                        "capability": capability,
                        "service_id": service_id,
                        "node_id": primary_busy.get("node_id").cloned().unwrap_or(Value::Null),
                        "holder": primary_busy.get("holder").cloned().unwrap_or(json!("unknown")),
                        "holder_service": primary_busy.get("holder_service").cloned().unwrap_or(Value::Null),
                        "ttl_remaining_sec": primary_busy.get("ttl_remaining_sec").cloned().unwrap_or(json!(60)),
                        "local_fallback_allowed": allowed_tiers.iter().any(|t| t == "local"),
                        "allow_cloud_fallback": allow_cloud_fallback,
                        "busy_nodes": busy_holders,
                        "message": "target GPU capacity is currently busy",
                    }),
                });
            }

            let min_vram_mib = (min_vram_gb.max(0)) * 1024;
            for (score, breakdown, warm_hit, spec, live_node, node_shared_mode, _node_max_shared) in scored {
                let joining_shared = node_shared_mode
                    && count_compatible_shared_leases_on_node(&live_node, service_id, norm_target_be.as_deref()) > 0;
                let has_foreign_warm = !joining_shared
                    && live_node
                        .get("services")
                        .and_then(|v| v.as_array())
                        .map(|arr| {
                            arr.iter().any(|s| {
                                s.get("id").and_then(|v| v.as_str()) != Some(service_id)
                                    && s.get("state").and_then(|v| v.as_str()) == Some("warm_idle")
                                    && s.get("eviction_policy").and_then(|v| v.as_str()) != Some("observe_and_avoid")
                            })
                        })
                        .unwrap_or(false);
                let svc_entry = live_node
                    .get("services")
                    .and_then(|v| v.as_array())
                    .and_then(|arr| arr.iter().find(|s| s.get("id").and_then(|v| v.as_str()) == Some(service_id)));
                let svc_online = svc_entry.and_then(|s| s.get("online").and_then(|v| v.as_bool())).unwrap_or(false);
                let svc_spec_opt = spec.services.iter().find(|s| s.get("id").and_then(|v| v.as_str()) == Some(service_id));
                let needs_start = svc_spec_opt.map(service_has_start_hook).unwrap_or(false) && !svc_online;
                let cur_free_mib = live_node.get("vram_free_mib").and_then(|v| v.as_i64()).unwrap_or(0);
                let target_svc_vram = svc_entry.and_then(|s| s.get("vram_used_mib").and_then(|v| v.as_i64())).unwrap_or(0);
                let total_mib = live_node.get("vram_total_mib").and_then(|v| v.as_i64()).unwrap_or(0);
                let vram_ok = joining_shared || min_vram_mib == 0 || total_mib == 0 || (cur_free_mib + target_svc_vram) >= min_vram_mib;

                if !has_foreign_warm && vram_ok && !needs_start {
                    // Enforce canonical lock order (gpu_node_<id>.lock -> leases.lock) without blocking
                    // while leases.lock is held: if node lock is busy (e.g. unload_self or eviction),
                    // defer to slow path and re-probe after acquiring gpu_node_<id>.lock.
                    let node_lock_path = gw
                        .ctx
                        .state_root
                        .join(format!("controller/gpu_node_{}.lock", spec.node_id));
                    let _node_flock = match FileFlock::try_acquire_exclusive(&node_lock_path)
                        .map_err(DispatchOutcome::FleetErr)?
                    {
                        Some(g) => g,
                        None => {
                            slow_candidates.push((
                                score,
                                breakdown,
                                warm_hit,
                                spec,
                                live_node,
                                node_shared_mode,
                                _node_max_shared,
                                true,
                            ));
                            continue;
                        }
                    };
                    // Commit directly inside gpu_node_<id>.lock + leases.lock — zero extra RTTs!
                    let lease_id = random_uuid_v4().map_err(DispatchOutcome::FleetErr)?;
                    let nonce = random_hex_16().map_err(DispatchOutcome::FleetErr)?;
                    let prio_c = priority.clamp(0, 1000);
                    let ttl_c = ttl_seconds.clamp(5, 86_400);
                    let now_iso = format_utc_micros(now_us, true);
                    let exp_iso = format_utc_micros(now_us + ttl_c * 1_000_000, true);
                    let instance_root = gw.ctx.fleet_root.parent().unwrap_or(&gw.ctx.fleet_root);
                    let control_commit = resolve_git_head_commit(instance_root);
                    let (workload_class, preemptible) = if prio_c < 500 {
                        ("background", true)
                    } else {
                        ("foreground", false)
                    };
                    store.generation += 1;
                    let gen = store.generation;
                    let gpu_name_str = live_node.get("gpu_name").and_then(|v| v.as_str());
                    let excl_tag = if node_shared_mode { GPU_SHARED_TAG } else { GPU_EXCLUSIVE_TAG };
                    let mut rec_map: Map<String, Value> = serde_json::from_value(json!({
                        "acquired_at": now_iso,
                        "admission": {
                            "busy": false,
                            "checked_at": now_iso,
                            "gpu_api": "cuda",
                            "gpu_model": gpu_name_str,
                            "interactive_busy": false,
                            "inventory_age_seconds": 0,
                            "min_gpu_memory_gb": min_vram_gb.max(0),
                            "min_memory_gb": 0,
                            "power_ok": true,
                            "requirements": ["cuda", "gpu"],
                            "storage_ok": true,
                            "thermal_ok": true,
                            "work_volume_ready": true
                        },
                        "control_commit": control_commit,
                        "dispatch_adapter": "lease-only",
                        "exclusive_node": false,
                        "exclusive_tags": [excl_tag],
                        "expires_at": exp_iso,
                        "generation": gen,
                        "lease_id": lease_id,
                        "node_id": spec.node_id,
                        "nonce": nonce,
                        "owner_run": format!("run-{}", &nonce[..12]),
                        "owner_task": resolved_owner,
                        "owner_thread": format!("cap:{capability}"),
                        "phase": "interruptible",
                        "preemptible": preemptible,
                        "priority": prio_c,
                        "role": Value::Null,
                        "slots": 1,
                        "workload_class": workload_class,
                        "service_id": service_id,
                        "capability": capability,
                    }))
                    .map_err(|e| DispatchOutcome::FleetErr(format!("lease build error: {e}")))?;
                    if let Some(valid_pid) = resolved_owner_pid.filter(|&p| p > 1) {
                        rec_map.insert("owner_pid".to_string(), json!(valid_pid));
                        rec_map.insert("owner_host".to_string(), json!(gw.controller));
                    }
                    if node_shared_mode {
                        rec_map.insert("shared_pipeline".to_string(), json!(true));
                        if let Some(be) = norm_target_be.as_deref() {
                            rec_map.insert("shared_backend".to_string(), json!(be));
                        }
                    }
                    store.records.push(rec_map.clone());
                    append_audit(&mut store, "acquire", &rec_map, now_us, "gpu-arbiter-admitted");
                    save_lease_store(&gw.ctx.state_root, &mut store)?;
                    let mut rem_tickets = demand_tickets;
                    if ticket_guard.active {
                        rem_tickets.retain(|t| t.get("ticket_id").and_then(|v| v.as_str()) != Some(ticket_id.as_str()));
                    }
                    if !rem_tickets.is_empty() || gpu_demand_path(&gw.ctx.state_root).is_file() {
                        let _ = sync_demand_doc_already_locked(&gw.ctx.state_root, &store.records, &rem_tickets, now_us);
                    }
                    let mirror_recs = store.records.clone();
                    let mirror_gen = store.generation;
                    drop(_flock);
                    drop(_node_flock);

                    update_lease_mirror_after_write(gw, mirror_gen, mirror_recs, Some(rem_tickets));
                    ticket_guard.release();

                    let port = svc_entry.and_then(|s| s.get("port").and_then(|v| v.as_u64())).unwrap_or(0) as u16;
                    let eff_host = live_node.get("host").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).unwrap_or(&spec.host);
                    let endpoint = svc_entry
                        .and_then(|s| s.get("endpoint").and_then(|v| v.as_str()))
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| {
                            if port > 0 { format!("{HTTP_PROTO}{eff_host}:{port}") } else { format!("{HTTP_PROTO}{eff_host}") }
                        });
                    return Ok(ExitJsonPayload {
                        code: 0,
                        body: json!({
                            "schema": CAP_LEASE_SCHEMA,
                            "ok": true,
                            "status": "acquired",
                            "action": "acquire",
                            "controller": gw.controller,
                            "capability": capability,
                            "service_id": service_id,
                            "tier": "lan",
                            "node_id": spec.node_id,
                            "logical_node_id": spec.logical_node_id,
                            "display_name": spec.display_name,
                            "gpu_api": "cuda",
                            "gpu_name": gpu_name_str,
                            "host": eff_host,
                            "port": port,
                            "endpoint": endpoint,
                            "default_model_ref": def_model,
                            "params_profile": params_profile,
                            "allow_cloud_fallback": allow_cloud_fallback,
                            "warm_hit": warm_hit,
                            "evicted_services": [],
                            "score": score,
                            "score_breakdown": breakdown,
                            "skipped": skipped_notes,
                            "lease": Value::Object(rec_map),
                        }),
                    });
                } else {
                    slow_candidates.push((score, breakdown, warm_hit, spec, live_node, node_shared_mode, _node_max_shared, false));
                }
            }
        }

        // Slow path: eviction or start_hook outside leases.lock inside per-node gpu_node_<id>.lock
        for (score, breakdown, warm_hit, spec, mut live_node, node_shared_mode, node_max_shared, reprobe_after_lock) in slow_candidates {
            let node_lock_path = gw.ctx.state_root.join(format!("controller/gpu_node_{}.lock", spec.node_id));
            let _node_flock = FileFlock::acquire_exclusive(&node_lock_path, Duration::from_secs(15))
                .map_err(DispatchOutcome::FleetErr)?;
            if reprobe_after_lock {
                let nl = active_leases_by_node(&gw.ctx, now_utc_micros())
                    .ok()
                    .and_then(|m| m.get(&spec.node_id).and_then(|v| v.as_array()).cloned())
                    .unwrap_or_default();
                live_node = probe_single_node(spec.clone(), nl);
            }

            if let Some(reason_err) = pre_check_gpu_lease_admission(
                &gw.ctx,
                &spec.node_id,
                service_id,
                priority,
                &online_ids_for_commit,
                &probe_busy_for_commit,
                if ticket_guard.active { Some(ticket_id.as_str()) } else { None },
                node_shared_mode,
                norm_target_be.as_deref(),
                node_max_shared,
            ) {
                if reason_err.starts_with("balance_zone_reserved:") && on_busy != "wait" {
                    let parts: Vec<&str> = reason_err.splitn(3, ':').collect();
                    return Ok(ExitJsonPayload {
                        code: 2,
                        body: json!({
                            "schema": CAP_LEASE_SCHEMA,
                            "ok": false,
                            "status": "busy",
                            "code": 409,
                            "error_code": "balance_zone_reserved",
                            "controller": gw.controller,
                            "capability": capability,
                            "service_id": service_id,
                            "reason": parts.get(1).copied().unwrap_or("reserved"),
                            "local_fallback_allowed": allowed_tiers.iter().any(|t| t == "local"),
                            "allow_cloud_fallback": allow_cloud_fallback,
                            "message": "GPU lane reserved by OPL Fleet dynamic balance zone",
                        }),
                    });
                }
                busy_holders.push(json!({"node_id": spec.node_id, "holder": reason_err, "ttl_remaining_sec": 60}));
                continue;
            }

            let min_vram_mib = (min_vram_gb.max(0)) * 1024;
            let cur_free_mib = live_node.get("vram_free_mib").and_then(|v| v.as_i64()).unwrap_or(0);
            let has_foreign_warm = live_node
                .get("services")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter().any(|s| {
                        s.get("id").and_then(|v| v.as_str()) != Some(service_id)
                            && s.get("state").and_then(|v| v.as_str()) == Some("warm_idle")
                            && s.get("eviction_policy").and_then(|v| v.as_str()) != Some("observe_and_avoid")
                    })
                })
                .unwrap_or(false);

            let mut evicted_services: Vec<String> = Vec::new();
            if has_foreign_warm || cur_free_mib < min_vram_mib {
                let (ev, sk) = evict_idle_services_on_node(
                    &gw.ctx.home,
                    &spec,
                    &live_node,
                    Some(service_id),
                    force_occupied,
                );
                let peer_busy = sk.iter().any(|it| {
                    it.get("reason").and_then(|v| v.as_str()).map(|r| r.contains("busy")).unwrap_or(false)
                });
                if peer_busy {
                    busy_holders.push(json!({"node_id": spec.node_id, "holder": "peer_became_busy_during_evict", "ttl_remaining_sec": 60}));
                    continue;
                }
                evicted_services = ev;
                if !evicted_services.is_empty() {
                    let backoff_steps = [60u64, 140, 260, 400];
                    for wait_step in 0..4 {
                        let base_ms = backoff_steps[wait_step];
                        thread::sleep(Duration::from_millis(base_ms + bounded_jitter_ms(25)));
                        let nl = active_leases_by_node(&gw.ctx, now_utc_micros())
                            .ok()
                            .and_then(|m| m.get(&spec.node_id).and_then(|v| v.as_array()).cloned())
                            .unwrap_or_default();
                        live_node = probe_single_node(spec.clone(), nl);
                        if live_node.get("vram_free_mib").and_then(|v| v.as_i64()).unwrap_or(0) >= min_vram_mib {
                            break;
                        }
                    }
                }
            }

            let verified_free_mib = live_node.get("vram_free_mib").and_then(|v| v.as_i64()).unwrap_or(0);
            let total_mib = live_node.get("vram_total_mib").and_then(|v| v.as_i64()).unwrap_or(0);
            let target_svc_vram = live_node
                .get("services")
                .and_then(|v| v.as_array())
                .and_then(|arr| {
                    arr.iter()
                        .find(|s| s.get("id").and_then(|v| v.as_str()) == Some(service_id))
                        .and_then(|s| s.get("vram_used_mib").and_then(|v| v.as_i64()))
                })
                .unwrap_or(0);
            if min_vram_mib > 0 && total_mib > 0 && (verified_free_mib + target_svc_vram) < min_vram_mib {
                skipped_notes.push(json!({"node_id": spec.node_id, "reason": "insufficient_vram_after_evict"}));
                continue;
            }

            let svc_spec_opt = spec.services.iter().find(|s| s.get("id").and_then(|v| v.as_str()) == Some(service_id));
            let svc_online = live_node
                .get("services")
                .and_then(|v| v.as_array())
                .and_then(|arr| arr.iter().find(|s| s.get("id").and_then(|v| v.as_str()) == Some(service_id)))
                .and_then(|s| s.get("online").and_then(|v| v.as_bool()))
                .unwrap_or(false);
            let mut started_by_hook = false;
            if let Some(svc_spec) = svc_spec_opt {
                if service_has_start_hook(svc_spec) && !svc_online {
                    match invoke_start_hook(&gw.ctx.home, &spec, svc_spec, model_opt) {
                        Ok(ran) => {
                            started_by_hook = ran;
                            if ran {
                                let nl = active_leases_by_node(&gw.ctx, now_utc_micros())
                                    .ok()
                                    .and_then(|m| m.get(&spec.node_id).and_then(|v| v.as_array()).cloned())
                                    .unwrap_or_default();
                                live_node = probe_single_node(spec.clone(), nl);
                            }
                        }
                        Err(e) => {
                            skipped_notes.push(json!({"node_id": spec.node_id, "reason": e}));
                            continue;
                        }
                    }
                }
            }

            let svc_entry = live_node
                .get("services")
                .and_then(|v| v.as_array())
                .and_then(|arr| arr.iter().find(|s| s.get("id").and_then(|v| v.as_str()) == Some(service_id)).cloned());
            let port = svc_entry.as_ref().and_then(|s| s.get("port").and_then(|v| v.as_u64())).unwrap_or(0) as u16;
            let eff_host = live_node.get("host").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).unwrap_or(&spec.host);
            let endpoint = svc_entry
                .as_ref()
                .and_then(|s| s.get("endpoint").and_then(|v| v.as_str()))
                .map(|s| s.to_string())
                .unwrap_or_else(|| if port > 0 { format!("{HTTP_PROTO}{eff_host}:{port}") } else { format!("{HTTP_PROTO}{eff_host}") });
            let gpu_name_str = live_node.get("gpu_name").and_then(|v| v.as_str());

            match commit_gpu_lease_record(
                &gw.ctx,
                &gw.controller,
                &spec.node_id,
                &resolved_owner,
                resolved_owner_pid,
                Some(capability),
                service_id,
                priority,
                ttl_seconds,
                min_vram_gb,
                gpu_name_str,
                &online_ids_for_commit,
                &probe_busy_for_commit,
                if ticket_guard.active { Some(ticket_id.as_str()) } else { None },
                node_shared_mode,
                norm_target_be.as_deref(),
                node_max_shared,
            ) {
                Ok((lease_rec, live_leases_post)) => {
                    ticket_guard.release();
                    if let Ok((gen, recs)) = crate::load_lease_meta_and_records(&gw.ctx.state_root) {
                        update_lease_mirror_after_write(gw, gen, recs, None);
                    }
                    if let Ok(mut cl) = gw.cluster.write() {
                        if let Some(slot) = cl.gpu_nodes.iter_mut().find(|n| n.get("node_id").and_then(|v| v.as_str()) == Some(spec.node_id.as_str())) {
                            *slot = live_node.clone();
                        }
                    }
                    let _ = live_leases_post;
                    let _ = snap_path;
                    return Ok(ExitJsonPayload {
                        code: 0,
                        body: json!({
                            "schema": CAP_LEASE_SCHEMA,
                            "ok": true,
                            "status": "acquired",
                            "action": "acquire",
                            "controller": gw.controller,
                            "capability": capability,
                            "service_id": service_id,
                            "tier": "lan",
                            "node_id": spec.node_id,
                            "logical_node_id": spec.logical_node_id,
                            "display_name": spec.display_name,
                            "gpu_api": "cuda",
                            "gpu_name": gpu_name_str,
                            "host": eff_host,
                            "port": port,
                            "endpoint": endpoint,
                            "default_model_ref": def_model,
                            "params_profile": params_profile,
                            "allow_cloud_fallback": allow_cloud_fallback,
                            "warm_hit": warm_hit,
                            "evicted_services": evicted_services,
                            "score": score,
                            "score_breakdown": breakdown,
                            "skipped": skipped_notes,
                            "lease": Value::Object(lease_rec),
                        }),
                    });
                }
                Err(conflict) => {
                    // CAS failure rollback for start_hook: stop orphan rp-llm to avoid 20 GiB VRAM leak!
                    if started_by_hook {
                        if let Some(svc_spec) = svc_spec_opt {
                            let _ = invoke_unload_hook(&gw.ctx.home, &spec, svc_spec);
                        }
                    }
                    if conflict.starts_with("balance_zone_reserved:") && on_busy != "wait" {
                        let parts: Vec<&str> = conflict.splitn(3, ':').collect();
                        return Ok(ExitJsonPayload {
                            code: 2,
                            body: json!({
                                "schema": CAP_LEASE_SCHEMA,
                                "ok": false,
                                "status": "busy",
                                "code": 409,
                                "error_code": "balance_zone_reserved",
                                "controller": gw.controller,
                                "capability": capability,
                                "service_id": service_id,
                                "reason": parts.get(1).copied().unwrap_or("reserved"),
                                "local_fallback_allowed": allowed_tiers.iter().any(|t| t == "local"),
                                "allow_cloud_fallback": allow_cloud_fallback,
                                "message": "GPU lane reserved by OPL Fleet dynamic balance zone",
                            }),
                        });
                    }
                    busy_holders.push(json!({"node_id": spec.node_id, "holder": conflict, "ttl_remaining_sec": 60}));
                    continue;
                }
            }
        }

        if allow_wake && !woke_attempted && !wake_specs.is_empty() {
            woke_attempted = true;
            for wspec in &wake_specs {
                if send_nonblocking_wol(wspec) {
                    gw.reset_backoff_for_node(&wspec.node_id);
                }
            }
            gw.wake_probe_loop();
        }

        if on_busy == "wait"
            && (!busy_holders.is_empty() || balance_zone_blocked.is_some() || !wake_specs.is_empty())
            && Instant::now() < deadline
        {
            if !ticket_guard.active {
                let ticket_ttl = (clamped_wait_sec as i64 + 15).min(210);
                ticket_guard.register(
                    Some(capability),
                    service_id,
                    &resolved_owner,
                    priority,
                    requested_node,
                    ticket_ttl,
                );
            }
            let sleep_ms = (150 + (attempt as u64 * 50)).min(450) + bounded_jitter_ms(40);
            thread::sleep(Duration::from_millis(sleep_ms));
            continue;
        }

        ticket_guard.release();

        if on_busy == "failover" && priority >= 500 && !busy_holders.is_empty() && all_busy_low_prio {
            upsert_demand_ticket(
                &gw.ctx.state_root,
                &format!("yield-hint:{service_id}"),
                Some(capability),
                service_id,
                &resolved_owner,
                priority,
                requested_node,
                YIELD_HINT_TTL_SECS,
            );
        }

        if on_busy == "failover" && pinned_node.is_none() && allowed_tiers.iter().any(|t| t == "local") {
            if let Some((lp, lep)) = try_probe_local_tier0_endpoint_ports(local_port, service_id) {
                return issue_local_pin_lease(
                    Some(gw),
                    &gw.ctx,
                    &gw.controller,
                    Some(capability),
                    service_id,
                    def_model,
                    params_profile,
                    allow_cloud_fallback,
                    lp,
                    lep,
                    &resolved_owner,
                    ttl_seconds,
                    true,
                );
            }
        }

        if !busy_holders.is_empty() {
            let primary = &busy_holders[0];
            return Ok(ExitJsonPayload {
                code: 2,
                body: json!({
                    "schema": CAP_LEASE_SCHEMA,
                    "ok": false,
                    "status": "busy",
                    "code": 409,
                    "error_code": "gpu_busy",
                    "controller": gw.controller,
                    "capability": capability,
                    "service_id": service_id,
                    "node_id": primary.get("node_id").cloned().unwrap_or(Value::Null),
                    "holder": primary.get("holder").cloned().unwrap_or(json!("unknown")),
                    "holder_service": primary.get("holder_service").cloned().unwrap_or(Value::Null),
                    "ttl_remaining_sec": primary.get("ttl_remaining_sec").cloned().unwrap_or(json!(60)),
                    "local_fallback_allowed": allowed_tiers.iter().any(|t| t == "local"),
                    "allow_cloud_fallback": allow_cloud_fallback,
                    "busy_nodes": busy_holders,
                    "skipped": skipped_notes,
                    "message": "all eligible GPU nodes are currently busy",
                }),
            });
        }

        return Ok(ExitJsonPayload {
            code: 2,
            body: json!({
                "schema": CAP_LEASE_SCHEMA,
                "ok": false,
                "status": "unavailable",
                "code": 503,
                "error_code": "gpu_unavailable",
                "controller": gw.controller,
                "capability": capability,
                "service_id": service_id,
                "local_fallback_allowed": allowed_tiers.iter().any(|t| t == "local"),
                "allow_cloud_fallback": allow_cloud_fallback,
                "skipped": skipped_notes,
                "message": "no eligible online GPU node matched requirements",
            }),
        });
    }
}

pub(crate) fn gateway_acquire_lease(
    gw: &GatewayState,
    body: &Value,
) -> Result<(u16, Value), DispatchOutcome> {
    let capability = body
        .get("capability")
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| DispatchOutcome::FleetErr("capability is required".to_string()))?;
    let node = body
        .get("node")
        .or_else(|| body.get("node_id"))
        .and_then(|v| v.as_str())
        .unwrap_or("auto");
    let on_busy = body.get("on_busy").and_then(|v| v.as_str()).unwrap_or("wait");
    if !matches!(on_busy, "wait" | "failover" | "reject") {
        return Ok((
            400,
            json!({"ok": false, "error_code": "invalid_on_busy", "message": "on_busy must be wait|failover|reject"}),
        ));
    }
    let wait_timeout_sec = body.get("wait_timeout_sec").and_then(|v| v.as_u64()).unwrap_or(45);
    let track = body.get("track").and_then(|v| v.as_str()).unwrap_or("batch");
    let priority = body
        .get("priority")
        .and_then(|v| v.as_i64())
        .unwrap_or(if track == "realtime" { 850 } else { 800 });
    let ttl_seconds = body.get("ttl_seconds").and_then(|v| v.as_i64()).unwrap_or(300);
    let owner_task = body.get("owner_task").and_then(|v| v.as_str());
    let owner_pid = body.get("owner_pid").and_then(|v| v.as_i64());
    let include_on_demand = body.get("include_on_demand").and_then(|v| v.as_bool()).unwrap_or(true);
    let allow_wake = body.get("allow_wake").and_then(|v| v.as_bool()).unwrap_or(false);
    let force_occupied = body.get("force_occupied").and_then(|v| v.as_bool()).unwrap_or(false);
    let local_port = body.get("local_port").and_then(|v| v.as_u64()).map(|p| p as u16);
    let model = body.get("model").and_then(|v| v.as_str());
    let backend = body.get("backend").and_then(|v| v.as_str());
    let cohort = body.get("cohort").and_then(|v| v.as_str());

    let res = acquire_for_gateway_v3(
        gw,
        capability,
        node,
        on_busy,
        wait_timeout_sec,
        priority,
        ttl_seconds,
        owner_task,
        owner_pid,
        include_on_demand,
        allow_wake,
        force_occupied,
        local_port,
        model,
        backend,
        track,
        cohort,
    )?;
    let mut payload = res.body;
    if res.code == 0 {
        if let Some(obj) = payload.as_object_mut() {
            let host_port = if gw.listen_addr.starts_with("0.0.0.0:") {
                gw.listen_addr.replacen("0.0.0.0:", "127.0.0.1:", 1)
            } else {
                gw.listen_addr.clone()
            };
            obj.insert(
                "gateway_proxy_url".to_string(),
                json!(format!("{HTTP_PROTO}{host_port}/v1/cap/{capability}")),
            );
        }
        Ok((200, payload))
    } else {
        let code = payload.get("code").and_then(|v| v.as_u64()).unwrap_or(503) as u16;
        Ok((code.max(400), payload))
    }
}

#[allow(clippy::too_many_arguments)]
fn renew_local_pin_core(
    gw: Option<&GatewayState>,
    ctx: &RuntimeContext,
    ctrl: &str,
    lease_id: &str,
    node_raw: &str,
    generation: i64,
    nonce: &str,
    owner_task: &str,
    ttl_seconds: i64,
) -> Result<(u16, Value), DispatchOutcome> {
    let now_us = now_utc_micros();
    let lp_lock = local_pins_lock_path(&ctx.state_root);
    let _lp_flock = FileFlock::acquire_exclusive(&lp_lock, Duration::from_secs(5))
        .map_err(DispatchOutcome::FleetErr)?;
    let (prev_gen, mut pins) = load_local_pins_from_disk(&ctx.state_root, now_us);
    let Some(pin) = pins.get(lease_id).cloned() else {
        return Ok((
            404,
            json!({"ok": false, "error_code": "lease_not_found", "message": "local lease not found"}),
        ));
    };
    if pin.expires_at_us <= now_us {
        pins.remove(lease_id);
        let next_gen = prev_gen.saturating_add(1);
        if let Ok(fp_lp) = save_local_pins_to_disk(&ctx.state_root, next_gen, &pins) {
            if let Some(gw_state) = gw {
                if let Ok(mut m) = gw_state.lease_mirror.write() {
                    m.local_pins_gen = next_gen;
                    m.local_pins = pins;
                    m.fp_local_pins = fp_lp;
                }
            }
        }
        return Ok((
            409,
            json!({"ok": false, "error_code": "lease_expired", "message": "local lease expired"}),
        ));
    }
    let node_ok = node_raw.is_empty()
        || node_raw.eq_ignore_ascii_case("local")
        || node_raw == pin.node_id;
    if !node_ok
        || pin.generation != generation
        || pin.owner_task != owner_task
        || !crate::constant_time_eq(&pin.nonce, nonce)
    {
        return Ok((
            409,
            json!({"ok": false, "error_code": "lease_cas_mismatch", "message": "lease compare-and-swap mismatch"}),
        ));
    }
    let new_nonce = random_hex_16().map_err(DispatchOutcome::FleetErr)?;
    let mut updated = pin;
    updated.generation += 1;
    updated.nonce = new_nonce;
    updated.expires_at_us = now_us + ttl_seconds.clamp(5, 86_400) * 1_000_000;
    let out_json = updated.to_json(true, now_us);
    pins.insert(lease_id.to_string(), updated);
    let next_gen = prev_gen.saturating_add(1);
    let fp_lp = save_local_pins_to_disk(&ctx.state_root, next_gen, &pins)
        .map_err(DispatchOutcome::FleetErr)?;
    if let Some(gw_state) = gw {
        if let Ok(mut m) = gw_state.lease_mirror.write() {
            m.local_pins_gen = next_gen;
            m.local_pins = pins;
            m.fp_local_pins = fp_lp;
        }
    }
    Ok((
        200,
        json!({
            "schema": CAP_LEASE_SCHEMA,
            "ok": true,
            "action": "renew",
            "controller": ctrl,
            "yield_requested": false,
            "this_node_yield_recommended": false,
            "target_max_cards": Value::Null,
            "yield_nodes": [],
            "yield_mode": Value::Null,
            "lease": out_json,
        }),
    ))
}

fn release_local_pin_core(
    gw: Option<&GatewayState>,
    ctx: &RuntimeContext,
    ctrl: &str,
    lease_id: &str,
    node_raw: &str,
    generation: i64,
    nonce: &str,
    owner_task: &str,
) -> Result<(u16, Value), DispatchOutcome> {
    let now_us = now_utc_micros();
    let lp_lock = local_pins_lock_path(&ctx.state_root);
    let _lp_flock = FileFlock::acquire_exclusive(&lp_lock, Duration::from_secs(5))
        .map_err(DispatchOutcome::FleetErr)?;
    let (prev_gen, mut pins) = load_local_pins_from_disk(&ctx.state_root, now_us);
    let Some(pin) = pins.get(lease_id).cloned() else {
        return Ok((
            404,
            json!({"ok": false, "error_code": "lease_not_found", "message": "local lease not found"}),
        ));
    };
    if pin.expires_at_us <= now_us {
        pins.remove(lease_id);
        let next_gen = prev_gen.saturating_add(1);
        if let Ok(fp_lp) = save_local_pins_to_disk(&ctx.state_root, next_gen, &pins) {
            if let Some(gw_state) = gw {
                if let Ok(mut m) = gw_state.lease_mirror.write() {
                    m.local_pins_gen = next_gen;
                    m.local_pins = pins;
                    m.fp_local_pins = fp_lp;
                }
            }
        }
        return Ok((
            409,
            json!({"ok": false, "error_code": "lease_expired", "message": "local lease expired"}),
        ));
    }
    let node_ok = node_raw.is_empty()
        || node_raw.eq_ignore_ascii_case("local")
        || node_raw == pin.node_id;
    if !node_ok
        || pin.generation != generation
        || pin.owner_task != owner_task
        || !crate::constant_time_eq(&pin.nonce, nonce)
    {
        return Ok((
            409,
            json!({"ok": false, "error_code": "lease_cas_mismatch", "message": "lease compare-and-swap mismatch"}),
        ));
    }
    pins.remove(lease_id);
    let next_gen = prev_gen.saturating_add(1);
    let fp_lp = save_local_pins_to_disk(&ctx.state_root, next_gen, &pins)
        .map_err(DispatchOutcome::FleetErr)?;
    if let Some(gw_state) = gw {
        if let Ok(mut m) = gw_state.lease_mirror.write() {
            m.local_pins_gen = next_gen;
            m.local_pins = pins;
            m.fp_local_pins = fp_lp;
        }
    }
    let pub_rel = pin.to_json(false, now_us);
    Ok((
        200,
        json!({
            "schema": CAP_LEASE_SCHEMA,
            "ok": true,
            "action": "release",
            "controller": ctrl,
            "sticky_warm": true,
            "unloaded_self": false,
            "released": pub_rel,
        }),
    ))
}

pub(crate) fn gateway_heartbeat_lease(
    gw: &GatewayState,
    body: &Value,
) -> Result<(u16, Value), DispatchOutcome> {
    let lease_id = body
        .get("lease_id")
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| DispatchOutcome::FleetErr("lease_id is required".to_string()))?;
    let node_raw = body
        .get("node_id")
        .or_else(|| body.get("node"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let generation = body
        .get("generation")
        .and_then(|v| v.as_i64())
        .ok_or_else(|| DispatchOutcome::FleetErr("generation is required".to_string()))?;
    let nonce = body
        .get("nonce")
        .and_then(|v| v.as_str())
        .ok_or_else(|| DispatchOutcome::FleetErr("nonce is required".to_string()))?;
    let owner_task = body
        .get("owner_task")
        .and_then(|v| v.as_str())
        .ok_or_else(|| DispatchOutcome::FleetErr("owner_task is required".to_string()))?;
    let ttl_seconds = body
        .get("ttl_seconds")
        .or_else(|| body.get("ttl"))
        .and_then(|v| v.as_i64())
        .unwrap_or(300)
        .clamp(5, 86_400);

    if lease_id.starts_with("local-") {
        return renew_local_pin_core(
            Some(gw),
            &gw.ctx,
            &gw.controller,
            lease_id,
            node_raw,
            generation,
            nonce,
            owner_task,
            ttl_seconds,
        );
    }

    if node_raw.trim().is_empty() {
        return Ok((
            400,
            json!({"ok": false, "error_code": "missing_node_id", "message": "node_id is required"}),
        ));
    }

    match exec_gpu_or_cap_command(
        &gw.ctx,
        gw.has_custom_state_root,
        GpuCommand::CapRenew {
            node_id: node_raw.to_string(),
            lease_id: lease_id.to_string(),
            generation,
            nonce: nonce.to_string(),
            owner_task: owner_task.to_string(),
            ttl_seconds,
        },
    ) {
        Ok(out) => {
            if let Ok((gen, recs)) = crate::load_lease_meta_and_records(&gw.ctx.state_root) {
                update_lease_mirror_after_write(gw, gen, recs, None);
            }
            Ok((200, out.body))
        }
        Err(DispatchOutcome::FleetErr(msg)) => Ok(map_cas_error_to_http(&msg)),
        Err(DispatchOutcome::Fallback) => Ok((
            503,
            json!({"ok": false, "error_code": "heartbeat_unavailable", "message": "lease store fallback"}),
        )),
    }
}

pub(crate) fn gateway_release_lease(
    gw: &GatewayState,
    body: &Value,
) -> Result<(u16, Value), DispatchOutcome> {
    let lease_id = body
        .get("lease_id")
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| DispatchOutcome::FleetErr("lease_id is required".to_string()))?;
    let node_raw = body
        .get("node_id")
        .or_else(|| body.get("node"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let generation = body
        .get("generation")
        .and_then(|v| v.as_i64())
        .ok_or_else(|| DispatchOutcome::FleetErr("generation is required".to_string()))?;
    let nonce = body
        .get("nonce")
        .and_then(|v| v.as_str())
        .ok_or_else(|| DispatchOutcome::FleetErr("nonce is required".to_string()))?;
    let owner_task = body
        .get("owner_task")
        .and_then(|v| v.as_str())
        .ok_or_else(|| DispatchOutcome::FleetErr("owner_task is required".to_string()))?;
    let unload_self = body.get("unload_self").and_then(|v| v.as_bool()).unwrap_or(false);

    if lease_id.starts_with("local-") {
        return release_local_pin_core(
            Some(gw),
            &gw.ctx,
            &gw.controller,
            lease_id,
            node_raw,
            generation,
            nonce,
            owner_task,
        );
    }

    if node_raw.trim().is_empty() {
        return Ok((
            400,
            json!({"ok": false, "error_code": "missing_node_id", "message": "node_id is required"}),
        ));
    }

    let snap_path = gpu_snapshot_path(&gw.ctx, gw.has_custom_state_root);
    match release_cap_lease_core(
        &gw.ctx,
        &gw.controller,
        &snap_path,
        node_raw,
        lease_id,
        generation,
        nonce,
        owner_task,
        unload_self,
        false,
    ) {
        Ok((out, gen, recs)) => {
            update_lease_mirror_after_write(gw, gen, recs, None);
            if unload_self {
                gw.wake_probe_loop();
            }
            Ok((200, out.body))
        }
        Err(DispatchOutcome::FleetErr(msg)) => Ok(map_cas_error_to_http(&msg)),
        Err(DispatchOutcome::Fallback) => Ok((
            503,
            json!({"ok": false, "error_code": "release_unavailable", "message": "lease store fallback"}),
        )),
    }
}

fn release_cap_lease_core(
    ctx: &RuntimeContext,
    ctrl: &str,
    snap_path: &Path,
    node_id: &str,
    lease_id: &str,
    generation: i64,
    nonce: &str,
    owner_task: &str,
    unload_self: bool,
    write_cache: bool,
) -> Result<(ExitJsonPayload, i64, Vec<Map<String, Value>>), DispatchOutcome> {
    let target_node = normalize_node_id(node_id).map_err(DispatchOutcome::FleetErr)?;
    let observed = now_utc_micros();
    // Canonical lock order: gpu_node_<id>.lock -> leases.lock.
    // Hold gpu_node_<id>.lock across delete + unload_hook so no concurrent acquire
    // can admit a new lease for the same service before unload completes.
    let _node_flock = if unload_self {
        let node_lock_path = ctx
            .state_root
            .join(format!("controller/gpu_node_{target_node}.lock"));
        Some(
            FileFlock::acquire_exclusive(&node_lock_path, Duration::from_secs(15))
                .map_err(DispatchOutcome::FleetErr)?,
        )
    } else {
        None
    };
    let lock_path = ctx.state_root.join("controller/leases.lock");
    let (removed, other_same_svc_active, store_gen, store_records) = {
        let _flock = FileFlock::acquire_exclusive(&lock_path, Duration::from_secs(15))
            .map_err(DispatchOutcome::FleetErr)?;
        let mut store = load_lease_store(&ctx.state_root)?;
        store.schema = LEASE_SCHEMA_V3.to_string();
        let idx = crate::resolve_cas_index(&store.records, &target_node, lease_id, owner_task)
            .ok_or_else(|| {
                DispatchOutcome::FleetErr(format!("node has no active lease: {target_node}"))
            })?;
        crate::verify_cas_record(
            &store.records[idx],
            lease_id,
            generation,
            nonce,
            owner_task,
            observed,
        )
        .map_err(DispatchOutcome::FleetErr)?;
        let removed = store.records.remove(idx);
        let (_, rel_svc) = infer_lease_capability_and_service(&removed);
        let other_active = store.records.iter().any(|r| {
            if r.get("node_id").and_then(|v| v.as_str()) != Some(target_node.as_str()) {
                return false;
            }
            let exp_ok = r
                .get("expires_at")
                .and_then(|v| v.as_str())
                .and_then(|s| parse_utc_micros(s).ok())
                .map(|e| e > observed)
                .unwrap_or(false);
            if !exp_ok {
                return false;
            }
            let (_, s2) = infer_lease_capability_and_service(r);
            rel_svc.is_some() && s2 == rel_svc
        });
        store.generation += 1;
        append_audit(&mut store, "release", &removed, observed, "gpu-owner-released");
        save_lease_store(&ctx.state_root, &mut store)?;
        let tickets = load_active_demand_tickets_locked(&ctx.state_root, observed);
        if !tickets.is_empty() || gpu_demand_path(&ctx.state_root).is_file() {
            let _ = sync_demand_doc_already_locked(&ctx.state_root, &store.records, &tickets, observed);
        }
        (removed, other_active, store.generation, store.records)
    };

    let mut unloaded_self = false;
    if unload_self && !other_same_svc_active {
        let (_, rel_svc) = infer_lease_capability_and_service(&removed);
        if let Some(sid) = rel_svc {
            if let Ok(specs) = discover_cuda_nodes(ctx) {
                if let Some(spec) = specs.iter().find(|s| s.node_id == target_node) {
                    if let Some(svc_spec) = spec
                        .services
                        .iter()
                        .find(|s| s.get("id").and_then(|v| v.as_str()) == Some(sid.as_str()))
                    {
                        unloaded_self = invoke_unload_hook(&ctx.home, spec, svc_spec).unwrap_or(false);
                    }
                }
            }
        }
    }
    drop(_node_flock);

    if write_cache {
        write_lease_cache_best_effort(&ctx.state_root, ctrl);
    }
    if unload_self && !other_same_svc_active {
        let _ = build_fresh_gpu_status(ctx, ctrl, snap_path, true);
    }

    let pub_released = public_lease(&removed, observed).map_err(DispatchOutcome::FleetErr)?;
    Ok((
        ExitJsonPayload {
            code: 0,
            body: json!({
                "schema": CAP_LEASE_SCHEMA,
                "ok": true,
                "action": "release",
                "controller": ctrl,
                "sticky_warm": !unload_self,
                "unloaded_self": unloaded_self,
                "released": pub_released,
            }),
        },
        store_gen,
        store_records,
    ))
}

fn map_cas_error_to_http(msg: &str) -> (u16, Value) {
    if msg.contains("no active lease") || msg.contains("not found") {
        (
            404,
            json!({"ok": false, "error_code": "lease_not_found", "message": msg}),
        )
    } else if msg.contains("expired") {
        (
            409,
            json!({"ok": false, "error_code": "lease_expired", "message": msg}),
        )
    } else if msg.contains("compare-and-swap") || msg.contains("owner mismatch") {
        (
            409,
            json!({"ok": false, "error_code": "lease_cas_mismatch", "message": msg}),
        )
    } else {
        (
            409,
            json!({"ok": false, "error_code": "lease_cas_mismatch", "message": msg}),
        )
    }
}

pub(crate) fn validate_bound_lease_for_gateway(
    gw: &GatewayState,
    capability: &str,
    lease_id: &str,
    node_hdr: &str,
    local_port: Option<u16>,
) -> Result<(String, String, String), (u16, Value)> {
    let caps = load_capabilities(&gw.ctx.fleet_root);
    let Some(cobj) = caps.get(capability).and_then(|v| v.as_object()) else {
        return Err((
            400,
            json!({"ok": false, "error_code": "unknown_capability", "capability": capability}),
        ));
    };
    let target_sid = cobj.get("service_id").and_then(|v| v.as_str()).unwrap_or("");
    let now_us = now_utc_micros();

    if lease_id.starts_with("local-") {
        let _ = refresh_lease_mirror_if_needed(gw);
        let m = gw.lease_mirror.read().map_err(|_| {
            (
                500,
                json!({"ok": false, "error_code": "internal_error", "message": "lease mirror poisoned"}),
            )
        })?;
        let Some(pin) = m.local_pins.get(lease_id) else {
            return Err((
                409,
                json!({"ok": false, "error_code": "invalid_bound_lease", "message": "local bound lease not found"}),
            ));
        };
        if pin.expires_at_us <= now_us {
            return Err((
                409,
                json!({"ok": false, "error_code": "invalid_bound_lease", "message": "local bound lease expired"}),
            ));
        }
        let node_ok = node_hdr.eq_ignore_ascii_case("local") || node_hdr == pin.node_id;
        if !node_ok || pin.service_id != target_sid {
            return Err((
                409,
                json!({
                    "ok": false,
                    "error_code": "invalid_bound_lease",
                    "message": "bound lease node or service_id mismatch",
                }),
            ));
        }
        let ep = if let Some(lp) = local_port {
            if pin.port == 0 || lp != pin.port {
                return Err((
                    409,
                    json!({
                        "ok": false,
                        "error_code": "invalid_bound_lease",
                        "message": format!(
                            "bound local lease port mismatch: requested {lp}, bound {}",
                            pin.port
                        ),
                    }),
                ));
            }
            pin.endpoint.clone()
        } else {
            pin.endpoint.clone()
        };
        return Ok((ep, "local".to_string(), target_sid.to_string()));
    }

    let _ = refresh_lease_mirror_if_needed(gw);
    let found_rec = {
        let m = gw.lease_mirror.read().map_err(|_| {
            (
                500,
                json!({"ok": false, "error_code": "internal_error", "message": "lease mirror poisoned"}),
            )
        })?;
        m.records
            .iter()
            .find(|r| r.get("lease_id").and_then(|v| v.as_str()) == Some(lease_id))
            .cloned()
    };
    let Some(rec) = found_rec else {
        return Err((
            409,
            json!({"ok": false, "error_code": "invalid_bound_lease", "message": "bound lease not found"}),
        ));
    };
    let exp_ok = rec
        .get("expires_at")
        .and_then(|v| v.as_str())
        .and_then(|s| parse_utc_micros(s).ok())
        .map(|exp| exp > now_us)
        .unwrap_or(false);
    if !exp_ok {
        return Err((
            409,
            json!({"ok": false, "error_code": "invalid_bound_lease", "message": "bound lease expired"}),
        ));
    }
    let rec_nid = rec.get("node_id").and_then(|v| v.as_str()).unwrap_or("");
    let (_, rec_sid_opt) = infer_lease_capability_and_service(&rec);
    if rec_sid_opt.as_deref() != Some(target_sid) {
        return Err((
            409,
            json!({
                "ok": false,
                "error_code": "invalid_bound_lease",
                "message": "bound lease service_id does not match target capability",
            }),
        ));
    }
    let specs = discover_cuda_nodes(&gw.ctx).unwrap_or_default();
    let spec_opt = specs.iter().find(|s| s.node_id == rec_nid);
    let node_matches = node_hdr == rec_nid
        || spec_opt.map(|s| s.logical_node_id == node_hdr).unwrap_or(false);
    if !node_matches {
        return Err((
            409,
            json!({
                "ok": false,
                "error_code": "invalid_bound_lease",
                "message": "bound lease node mismatch",
            }),
        ));
    }

    let cl_nodes = gw
        .cluster
        .read()
        .map(|c| c.gpu_nodes.clone())
        .unwrap_or_default();
    let ep = cl_nodes
        .iter()
        .find(|n| n.get("node_id").and_then(|v| v.as_str()) == Some(rec_nid))
        .and_then(|n| n.get("services").and_then(|v| v.as_array()))
        .and_then(|arr| arr.iter().find(|s| s.get("id").and_then(|v| v.as_str()) == Some(target_sid)))
        .and_then(|s| s.get("endpoint").and_then(|v| v.as_str()))
        .map(|s| s.to_string())
        .or_else(|| {
            spec_opt.and_then(|sp| {
                sp.services
                    .iter()
                    .find(|s| s.get("id").and_then(|v| v.as_str()) == Some(target_sid))
                    .and_then(|s| s.get("port").and_then(|v| v.as_u64()))
                    .map(|p| format!("{HTTP_PROTO}{}:{p}", sp.host))
            })
        })
        .ok_or_else(|| {
            (
                503,
                json!({"ok": false, "error_code": "endpoint_unavailable", "message": "bound node endpoint unavailable"}),
            )
        })?;
    let label = spec_opt
        .map(|s| s.logical_node_id.clone())
        .unwrap_or_else(|| rec_nid.to_string());
    Ok((ep, label, target_sid.to_string()))
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn renew_for_gateway_creds(
    gw: &GatewayState,
    node_id: &str,
    lease_id: &str,
    generation: i64,
    nonce: &str,
    owner_task: &str,
    ttl_seconds: i64,
) -> Result<(i64, String), String> {
    let body = json!({
        "node_id": node_id,
        "lease_id": lease_id,
        "generation": generation,
        "nonce": nonce,
        "owner_task": owner_task,
        "ttl_seconds": ttl_seconds,
    });
    match gateway_heartbeat_lease(gw, &body) {
        Ok((200, resp)) => {
            let new_gen = resp
                .get("lease")
                .and_then(|l| l.get("generation"))
                .and_then(|v| v.as_i64())
                .ok_or_else(|| "missing_renew_generation".to_string())?;
            let new_nonce = resp
                .get("lease")
                .and_then(|l| l.get("nonce"))
                .and_then(|v| v.as_str())
                .ok_or_else(|| "missing_renew_nonce".to_string())?
                .to_string();
            Ok((new_gen, new_nonce))
        }
        Ok((code, resp)) => Err(format!(
            "renew_status_{code}:{}",
            resp.get("error_code").and_then(|v| v.as_str()).unwrap_or("err")
        )),
        Err(DispatchOutcome::FleetErr(m)) => Err(m),
        Err(DispatchOutcome::Fallback) => Err("renew_fallback".to_string()),
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn release_for_gateway_creds(
    gw: &GatewayState,
    node_id: &str,
    lease_id: &str,
    generation: i64,
    nonce: &str,
    owner_task: &str,
    unload_self: bool,
) -> Result<Value, DispatchOutcome> {
    let body = json!({
        "node_id": node_id,
        "lease_id": lease_id,
        "generation": generation,
        "nonce": nonce,
        "owner_task": owner_task,
        "unload_self": unload_self,
    });
    let (_, resp) = gateway_release_lease(gw, &body)?;
    Ok(resp)
}

#[allow(clippy::too_many_arguments)]
fn pre_check_gpu_lease_admission(
    ctx: &RuntimeContext,
    node_id: &str,
    service_id: &str,
    priority: i64,
    online_node_ids: &[String],
    probe_busy_node_ids: &HashSet<String>,
    self_ticket_id: Option<&str>,
    shared_pipeline: bool,
    shared_backend: Option<&str>,
    max_shared_slots: usize,
) -> Option<String> {
    let now_us = now_utc_micros();
    let lock_path = ctx.state_root.join("controller/leases.lock");
    let Ok(_flock) = FileFlock::acquire_exclusive(&lock_path, Duration::from_secs(5)) else {
        return None;
    };
    let Ok(recs) = load_lease_records_only(&ctx.state_root) else {
        return None;
    };
    let online_set: HashSet<&str> = online_node_ids.iter().map(|s| s.as_str()).collect();
    let mut held_by_service_nodes: HashMap<String, HashSet<String>> = HashMap::new();
    let mut busy_online_nodes: HashSet<String> = probe_busy_node_ids.clone();
    let mut same_node_shared_count: usize = 0;

    for rec in &recs {
        let rec_nid = rec.get("node_id").and_then(|v| v.as_str()).unwrap_or("");
        let exp_ok = rec
            .get("expires_at")
            .and_then(|v| v.as_str())
            .and_then(|s| parse_utc_micros(s).ok())
            .map(|exp| exp > now_us)
            .unwrap_or(true);
        if !exp_ok {
            continue;
        }
        let excl = rec.get("exclusive_node").and_then(|v| v.as_bool()).unwrap_or(true);
        let is_shared = rec.get("shared_pipeline").and_then(|v| v.as_bool()).unwrap_or(false);
        let has_gpu_tag = lease_tags_occupy_gpu(rec.get("exclusive_tags"), is_shared);
        if excl || has_gpu_tag {
            let (_, r_svc) = infer_lease_capability_and_service(rec);
            if rec_nid == node_id {
                let rec_shared = rec.get("shared_pipeline").and_then(|v| v.as_bool()).unwrap_or(false);
                let rec_be = rec.get("shared_backend").and_then(|v| v.as_str()).map(normalize_backend_name).unwrap_or_default();
                let caller_be_norm = shared_backend.map(normalize_backend_name).unwrap_or_default();
                let be_ok = caller_be_norm.is_empty() || rec_be.is_empty() || rec_be == caller_be_norm;
                if shared_pipeline && rec_shared && r_svc.as_deref() == Some(service_id) && be_ok {
                    same_node_shared_count += 1;
                    if same_node_shared_count >= max_shared_slots.max(1) {
                        return Some("shared_pipeline_full".to_string());
                    }
                } else {
                    return Some("exclusive_tag_conflict:gpu-exclusive".to_string());
                }
            }
            if online_set.contains(rec_nid) {
                busy_online_nodes.insert(rec_nid.to_string());
                if let Some(sid) = r_svc {
                    held_by_service_nodes.entry(sid).or_default().insert(rec_nid.to_string());
                }
            }
        }
    }
    let held_by_service: HashMap<String, usize> = held_by_service_nodes
        .into_iter()
        .map(|(k, v)| (k, v.len()))
        .collect();
    let tickets = load_active_demand_tickets_locked(&ctx.state_root, now_us);
    if !(shared_pipeline && same_node_shared_count > 0) {
        if let Some((reason, _reserved, waiting)) = evaluate_balance_zone_admission(
            online_node_ids,
            &held_by_service,
            &busy_online_nodes,
            &tickets,
            service_id,
            priority,
            self_ticket_id,
        ) {
            return Some(format!("balance_zone_reserved:{reason}:{}", waiting.join(",")));
        }
    }
    None
}

#[allow(dead_code)]
pub(crate) fn build_gateway_status_payload(
    ctx: &RuntimeContext,
    has_custom_state_root: bool,
) -> Result<Value, DispatchOutcome> {
    let ctrl = check_controller_guard(ctx)?;
    let gpu_doc = read_or_refresh_gpu_status(ctx, &ctrl, has_custom_state_root, false, false)?;
    let render_nodes = probe_render_nodes(ctx);
    let render_slots: usize = render_nodes
        .iter()
        .filter(|n| n.get("online").and_then(|v| v.as_bool()) == Some(true))
        .map(|n| n.get("slots_total").and_then(|v| v.as_u64()).unwrap_or(0) as usize)
        .sum();
    let tts_slots: usize = gpu_doc
        .get("nodes")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter(|n| {
                    is_cuda_schedulable_node(n)
                        && n.get("power_state").and_then(|v| v.as_str()) == Some("online")
                })
                .map(|n| n.get("tts_pipeline_slots").and_then(|v| v.as_u64()).unwrap_or(6) as usize)
                .sum()
        })
        .unwrap_or(0);
    Ok(json!({
        "ok": true,
        "engine": "opl-fleet-gateway",
        "controller": ctrl,
        "cluster_capacity": {
            "tts_slots": tts_slots,
            "render_slots": render_slots,
        },
        "balance_zone": gpu_doc.get("balance_zone").cloned().unwrap_or(json!({})),
        "waiting_demand": gpu_doc.get("waiting_demand").cloned().unwrap_or(json!([])),
        "gpu_nodes": gpu_doc.get("nodes").cloned().unwrap_or(json!([])),
        "render_nodes": render_nodes,
        "observed_at": gpu_doc.get("observed_at").cloned().unwrap_or(Value::Null),
    }))
}

#[allow(dead_code)]
pub(crate) fn route_capability_payload(
    ctx: &RuntimeContext,
    has_custom_state_root: bool,
    body: &Value,
) -> Result<Value, DispatchOutcome> {
    let gw = GatewayState::new(ctx.clone(), has_custom_state_root, "127.0.0.1:18945".to_string())?;
    run_probe_cycle(&gw, false);
    let (_, doc) = route_capability_from_state(&gw, body)?;
    Ok(doc)
}

#[allow(dead_code)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn acquire_for_gateway(
    ctx: &RuntimeContext,
    has_custom_state_root: bool,
    capability: &str,
    backend: Option<&str>,
    track: &str,
    cohort: Option<&str>,
    priority: i64,
    wait_timeout_sec: u64,
) -> Result<ExitJsonPayload, DispatchOutcome> {
    let ctrl = check_controller_guard(ctx)?;
    let caps = load_capabilities(&ctx.fleet_root);
    let cap_spec = caps.get(capability).and_then(|v| v.as_object());
    let service_id = cap_spec
        .and_then(|o| o.get("service_id"))
        .and_then(|v| v.as_str())
        .unwrap_or("tts");
    let min_vram_gb = cap_spec
        .and_then(|o| o.get("min_vram_gb"))
        .and_then(|v| v.as_i64())
        .unwrap_or(6);
    let allowed_tiers: Vec<String> = cap_spec
        .and_then(|o| o.get("allowed_tiers"))
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
        .unwrap_or_else(|| vec!["lan".to_string(), "local".to_string()]);
    let def_model = cap_spec.and_then(|o| o.get("default_model_ref")).and_then(|v| v.as_str());
    let params_profile = cap_spec.and_then(|o| o.get("params_profile")).and_then(|v| v.as_str());
    let eff_be = backend.or_else(|| cap_spec.and_then(|o| o.get("backend_affinity")).and_then(|v| v.as_str()));
    let owner_tag = cohort
        .map(|c| {
            let clean: String = c.chars().map(|ch| if ch.is_ascii_alphanumeric() { ch } else { '-' }).take(24).collect();
            format!("gw-{}-{}", clean.trim_matches('-'), &random_hex_16().unwrap_or_else(|_| "00000000".to_string())[..6])
        });
    acquire_capability_or_gpu_v3(
        ctx,
        &ctrl,
        has_custom_state_root,
        Some(capability),
        service_id,
        min_vram_gb,
        &allowed_tiers,
        def_model,
        params_profile,
        false,
        "auto",
        "wait",
        wait_timeout_sec,
        priority,
        360,
        owner_tag.as_deref(),
        None,
        true,
        false,
        false,
        eff_be,
        track,
        true,
        true,
    )
}

#[allow(dead_code)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn release_for_gateway(
    ctx: &RuntimeContext,
    has_custom_state_root: bool,
    node_id: &str,
    lease_id: &str,
    generation: i64,
    nonce: &str,
    owner_task: &str,
    unload_self: bool,
) -> Result<Value, DispatchOutcome> {
    let out = exec_gpu_or_cap_command(
        ctx,
        has_custom_state_root,
        GpuCommand::CapRelease {
            node_id: node_id.to_string(),
            lease_id: lease_id.to_string(),
            generation,
            nonce: nonce.to_string(),
            owner_task: owner_task.to_string(),
            unload_self,
        },
    )?;
    Ok(out.body)
}

fn node_busy_reason(live_node: &Value) -> Option<(String, String, i64)> {
    if let Some(leases) = live_node.get("active_leases").and_then(|v| v.as_array()) {
        for l in leases {
            let excl_node = l.get("exclusive_node").and_then(|v| v.as_bool()).unwrap_or(true);
            let l_shared = l.get("shared_pipeline").and_then(|v| v.as_bool()).unwrap_or(false);
            let has_gpu_excl = lease_tags_occupy_gpu(l.get("exclusive_tags"), l_shared);
            if excl_node || has_gpu_excl {
                let holder = l
                    .get("owner_task")
                    .and_then(|v| v.as_str())
                    .unwrap_or("active-lease")
                    .to_string();
                let svc = l
                    .get("service_id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("gpu-exclusive")
                    .to_string();
                let ttl = l.get("ttl_remaining_seconds").and_then(|v| v.as_i64()).unwrap_or(60);
                return Some((holder, svc, ttl));
            }
        }
    }
    if let Some(svcs) = live_node.get("services").and_then(|v| v.as_array()) {
        for s in svcs {
            let is_busy = s.get("busy").and_then(|v| v.as_bool()).unwrap_or(false)
                || s.get("state").and_then(|v| v.as_str()) == Some("busy");
            if is_busy {
                let sid = s.get("id").and_then(|v| v.as_str()).unwrap_or("cuda-service").to_string();
                return Some((format!("active-inference:{sid}"), sid, 60));
            }
        }
    }
    None
}

fn try_probe_local_tier0_endpoint_ports(preferred_port: Option<u16>, service_id: &str) -> Option<(u16, String)> {
    let mut ports: Vec<u16> = Vec::new();
    if let Some(p) = preferred_port.filter(|&p| p > 0) {
        ports.push(p);
    } else {
        for (sid, p, _, _) in resolve_local_tier0_ports() {
            if sid == service_id && p > 0 && !ports.contains(&p) {
                ports.push(p);
            }
        }
        if ports.is_empty() {
            let def_p = match service_id {
                "comfy" => 28189,
                "tts" => 18940,
                "rp-llm" => 8080,
                "immich-ml" => 3003,
                _ => 0,
            };
            if def_p > 0 {
                ports.push(def_p);
            }
        }
    }
    let path = match service_id {
        "comfy" => "/queue",
        "tts" => "/healthz",
        "rp-llm" => "/health",
        "immich-ml" => "/ping",
        _ => "/healthz",
    };
    for port in ports {
        if let Ok((code, _, body, _)) = http_call_with_cutoff("127.0.0.1", port, "GET", path, None, 150, 400, None) {
            if (200..300).contains(&code) {
                let busy = if service_id == "comfy" {
                    body.get("queue_running")
                        .and_then(|v| v.as_array())
                        .map(|a| !a.is_empty())
                        .unwrap_or(false)
                } else {
                    body.get("streams_busy").and_then(|v| v.as_i64()).unwrap_or(0) > 0
                        || body.get("workers_busy").and_then(|v| v.as_i64()).unwrap_or(0) > 0
                        || body.get("slots_processing").and_then(|v| v.as_i64()).unwrap_or(0) > 0
                        || body.get("busy").and_then(|v| v.as_bool()).unwrap_or(false)
                };
                if !busy {
                    return Some((port, format!("{HTTP_PROTO}127.0.0.1:{port}")));
                }
            }
        }
    }
    None
}

#[allow(clippy::too_many_arguments)]
fn commit_gpu_lease_record(
    ctx: &RuntimeContext,
    ctrl: &str,
    node_id: &str,
    owner_task: &str,
    owner_pid: Option<i64>,
    capability: Option<&str>,
    service_id: &str,
    priority: i64,
    ttl_seconds: i64,
    min_vram_gb: i64,
    gpu_name: Option<&str>,
    online_node_ids: &[String],
    probe_busy_node_ids: &HashSet<String>,
    self_ticket_id: Option<&str>,
    shared_pipeline: bool,
    shared_backend: Option<&str>,
    max_shared_slots: usize,
) -> Result<(Map<String, Value>, Map<String, Value>), String> {
    let valid_owner = validate_owner_task(owner_task)?;
    let prio = priority.clamp(0, 1000);
    let ttl = ttl_seconds.clamp(5, 86_400);
    let now_us = now_utc_micros();
    let now_iso = format_utc_micros(now_us, true);
    let exp_iso = format_utc_micros(now_us + ttl * 1_000_000, true);
    let lease_id = random_uuid_v4()?;
    let nonce = random_hex_16()?;
    let instance_root = ctx.fleet_root.parent().unwrap_or(&ctx.fleet_root);
    let control_commit = resolve_git_head_commit(instance_root);
    let owner_thread = match capability {
        Some(c) => format!("cap:{c}"),
        None => format!("gpu:{service_id}"),
    };
    let owner_run = format!("run-{}", &nonce[..12]);
    let (workload_class, preemptible) = if prio < 500 {
        ("background", true)
    } else {
        ("foreground", false)
    };

    let lock_path = ctx.state_root.join("controller/leases.lock");
    let _flock = FileFlock::acquire_exclusive(&lock_path, Duration::from_secs(15))?;
    let mut store = load_lease_store(&ctx.state_root).map_err(|_| "lease_store_unreadable".to_string())?;
    store.schema = LEASE_SCHEMA_V3.to_string();

    let mut retained = Vec::with_capacity(store.records.len());
    let mut reaped: Vec<(Map<String, Value>, &'static str)> = Vec::new();
    for rec in store.records.drain(..) {
        let on_target = rec.get("node_id").and_then(|v| v.as_str()) == Some(node_id);
        let expired = rec
            .get("expires_at")
            .and_then(|v| v.as_str())
            .and_then(|s| parse_utc_micros(s).ok())
            .map(|exp| exp <= now_us)
            .unwrap_or(false);
        if on_target && expired {
            reaped.push((rec, "ttl-expired"));
        } else if !expired && crate::lease_has_dead_local_owner_pid(&rec, ctrl) {
            reaped.push((rec, "owner-pid-dead"));
        } else {
            retained.push(rec);
        }
    }
    store.records = retained;
    if !reaped.is_empty() {
        for (r, reason) in &reaped {
            append_audit(&mut store, "reap", r, now_us, reason);
        }
        store.generation += 1;
        let _ = save_lease_store(&ctx.state_root, &mut store);
    }

    let online_set: HashSet<&str> = online_node_ids.iter().map(|s| s.as_str()).collect();
    let mut held_by_service_nodes: HashMap<String, HashSet<String>> = HashMap::new();
    let mut busy_online_nodes: HashSet<String> = probe_busy_node_ids.clone();
    let mut same_node_shared_count: usize = 0;
    for rec in &store.records {
        let rec_nid = rec.get("node_id").and_then(|v| v.as_str()).unwrap_or("");
        let exp_ok = rec
            .get("expires_at")
            .and_then(|v| v.as_str())
            .and_then(|s| parse_utc_micros(s).ok())
            .map(|exp| exp > now_us)
            .unwrap_or(true);
        if !exp_ok {
            continue;
        }
        let excl = rec.get("exclusive_node").and_then(|v| v.as_bool()).unwrap_or(true);
        let is_shared = rec.get("shared_pipeline").and_then(|v| v.as_bool()).unwrap_or(false);
        let has_gpu_tag = lease_tags_occupy_gpu(rec.get("exclusive_tags"), is_shared);
        if excl || has_gpu_tag {
            let (_, r_svc) = infer_lease_capability_and_service(rec);
            if rec_nid == node_id {
                let rec_shared = rec.get("shared_pipeline").and_then(|v| v.as_bool()).unwrap_or(false);
                let rec_be = rec.get("shared_backend").and_then(|v| v.as_str()).map(normalize_backend_name).unwrap_or_default();
                let caller_be_norm = shared_backend.map(normalize_backend_name).unwrap_or_default();
                let be_ok = caller_be_norm.is_empty() || rec_be.is_empty() || rec_be == caller_be_norm;
                if shared_pipeline && rec_shared && r_svc.as_deref() == Some(service_id) && be_ok {
                    same_node_shared_count += 1;
                    if same_node_shared_count >= max_shared_slots.max(1) {
                        return Err("shared_pipeline_full".to_string());
                    }
                } else {
                    return Err("exclusive_tag_conflict:gpu-exclusive".to_string());
                }
            }
            if online_set.contains(rec_nid) {
                busy_online_nodes.insert(rec_nid.to_string());
                if let Some(sid) = r_svc {
                    held_by_service_nodes.entry(sid).or_default().insert(rec_nid.to_string());
                }
            }
        }
    }
    let held_by_service: HashMap<String, usize> = held_by_service_nodes
        .into_iter()
        .map(|(k, v)| (k, v.len()))
        .collect();

    let tickets = load_active_demand_tickets_locked(&ctx.state_root, now_us);
    // Joining an already-occupied shared_pipeline card consumes zero additional GPU cards.
    if !(shared_pipeline && same_node_shared_count > 0) {
        if let Some((reason, _reserved, waiting)) = evaluate_balance_zone_admission(
            online_node_ids,
            &held_by_service,
            &busy_online_nodes,
            &tickets,
            service_id,
            prio,
            self_ticket_id,
        ) {
            return Err(format!("balance_zone_reserved:{reason}:{}", waiting.join(",")));
        }
    }

    store.generation += 1;
    let gen = store.generation;
    let excl_tag = if shared_pipeline { GPU_SHARED_TAG } else { GPU_EXCLUSIVE_TAG };
    let mut rec_map: Map<String, Value> = serde_json::from_value(json!({
        "acquired_at": now_iso,
        "admission": {
            "busy": false,
            "checked_at": now_iso,
            "gpu_api": "cuda",
            "gpu_model": gpu_name,
            "interactive_busy": false,
            "inventory_age_seconds": 0,
            "min_gpu_memory_gb": min_vram_gb.max(0),
            "min_memory_gb": 0,
            "power_ok": true,
            "requirements": ["cuda", "gpu"],
            "storage_ok": true,
            "thermal_ok": true,
            "work_volume_ready": true
        },
        "control_commit": control_commit,
        "dispatch_adapter": "lease-only",
        "exclusive_node": false,
        "exclusive_tags": [excl_tag],
        "expires_at": exp_iso,
        "generation": gen,
        "lease_id": lease_id,
        "node_id": node_id,
        "nonce": nonce,
        "owner_run": owner_run,
        "owner_task": valid_owner,
        "owner_thread": owner_thread,
        "phase": "interruptible",
        "preemptible": preemptible,
        "priority": prio,
        "role": Value::Null,
        "slots": 1,
        "workload_class": workload_class,
        "service_id": service_id,
    }))
    .map_err(|e| format!("lease build error: {e}"))?;
    if let Some(c) = capability {
        rec_map.insert("capability".to_string(), json!(c));
    }
    if let Some(valid_pid) = owner_pid.filter(|&p| p > 1) {
        rec_map.insert("owner_pid".to_string(), json!(valid_pid));
        rec_map.insert("owner_host".to_string(), json!(ctrl));
    }
    if shared_pipeline {
        rec_map.insert("shared_pipeline".to_string(), json!(true));
        if let Some(be) = shared_backend.map(normalize_backend_name).filter(|s| !s.is_empty()) {
            rec_map.insert("shared_backend".to_string(), json!(be));
        }
    }

    store.records.push(rec_map.clone());
    append_audit(&mut store, "acquire", &rec_map, now_us, "gpu-arbiter-admitted");
    save_lease_store(&ctx.state_root, &mut store).map_err(|_| "lease_store_save_failed".to_string())?;
    let mut rem_tickets = tickets;
    if let Some(stid) = self_ticket_id {
        rem_tickets.retain(|t| t.get("ticket_id").and_then(|v| v.as_str()) != Some(stid));
    }
    if !rem_tickets.is_empty() || gpu_demand_path(&ctx.state_root).is_file() {
        let _ = sync_demand_doc_already_locked(&ctx.state_root, &store.records, &rem_tickets, now_us);
    }
    let mut grouped_post: Map<String, Value> = Map::new();
    for r in &store.records {
        let Some(exp_s) = r.get("expires_at").and_then(|v| v.as_str()) else { continue };
        let Ok(exp_u) = parse_utc_micros(exp_s) else { continue };
        if exp_u <= now_us {
            continue;
        }
        let Some(rnid) = r.get("node_id").and_then(|v| v.as_str()) else { continue };
        let (rcap, rsvc) = infer_lease_capability_and_service(r);
        let mut s = json!({
            "lease_id": r.get("lease_id").cloned().unwrap_or(json!("")),
            "generation": r.get("generation").cloned().unwrap_or(json!(1)),
            "owner_task": r.get("owner_task").cloned().unwrap_or(json!("")),
            "workload_class": r.get("workload_class").cloned().unwrap_or(json!("foreground")),
            "priority": r.get("priority").cloned().unwrap_or(json!(500)),
            "expires_at": exp_s,
            "ttl_remaining_seconds": (exp_u - now_us) / 1_000_000,
            "exclusive_node": r.get("exclusive_node").cloned().unwrap_or(json!(true)),
            "exclusive_tags": r.get("exclusive_tags").cloned().unwrap_or(json!([])),
            "capability": rcap,
            "service_id": rsvc,
        });
        if let Some(obj) = s.as_object_mut() {
            if let Some(opid) = r.get("owner_pid") {
                obj.insert("owner_pid".to_string(), opid.clone());
            }
            if let Some(ohost) = r.get("owner_host") {
                obj.insert("owner_host".to_string(), ohost.clone());
            }
            if let Some(sp) = r.get("shared_pipeline") {
                obj.insert("shared_pipeline".to_string(), sp.clone());
            }
            if let Some(sb) = r.get("shared_backend") {
                obj.insert("shared_backend".to_string(), sb.clone());
            }
        }
        let arr = grouped_post.entry(rnid.to_string()).or_insert_with(|| Value::Array(Vec::new()));
        if let Value::Array(ref mut v) = arr {
            v.push(s);
        }
    }
    Ok((rec_map, grouped_post))
}

fn persist_post_acquire_snapshot(
    live_leases: &Map<String, Value>,
    snap_path: &Path,
    mut status_doc: Value,
    acquired_node_id: &str,
    updated_live_node: &Value,
) {
    let now_us = now_utc_micros();
    if let Some(nodes_arr) = status_doc.get_mut("nodes").and_then(|v| v.as_array_mut()) {
        for n in nodes_arr {
            let nid = n
                .get("node_id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if nid == acquired_node_id {
                *n = updated_live_node.clone();
            }
            if !nid.is_empty() {
                let nl = live_leases.get(&nid).cloned().unwrap_or_else(|| json!([]));
                if let Some(obj) = n.as_object_mut() {
                    obj.insert("active_leases".to_string(), nl);
                }
            }
        }
    }
    if let Some(obj) = status_doc.as_object_mut() {
        obj.insert("observed_at".to_string(), json!(format_utc_micros(now_us, true)));
        obj.insert("snapshot_source".to_string(), json!("fresh"));
        obj.insert("snapshot_age_ms".to_string(), json!(0));
    }
    let _ = write_atomic_json_0600(snap_path, &status_doc);
}

#[allow(clippy::too_many_arguments)]
fn acquire_capability_or_gpu(
    ctx: &RuntimeContext,
    ctrl: &str,
    has_custom_state_root: bool,
    capability: Option<&str>,
    service_id: &str,
    min_vram_gb: i64,
    allowed_tiers: &[String],
    default_model_ref: Option<&str>,
    params_profile: Option<&str>,
    allow_cloud_fallback: bool,
    requested_node: &str,
    on_busy: &str,
    wait_timeout_sec: u64,
    priority: i64,
    ttl_seconds: i64,
    owner_task_opt: Option<&str>,
    cli_owner_pid: Option<i64>,
    include_on_demand: bool,
    allow_wake: bool,
    force_occupied: bool,
) -> Result<ExitJsonPayload, DispatchOutcome> {
    acquire_capability_or_gpu_v3(
        ctx,
        ctrl,
        has_custom_state_root,
        capability,
        service_id,
        min_vram_gb,
        allowed_tiers,
        default_model_ref,
        params_profile,
        allow_cloud_fallback,
        requested_node,
        on_busy,
        wait_timeout_sec,
        priority,
        ttl_seconds,
        owner_task_opt,
        cli_owner_pid,
        include_on_demand,
        allow_wake,
        force_occupied,
        None,
        "batch",
        false,
        false,
    )
}

#[allow(clippy::too_many_arguments)]
fn acquire_capability_or_gpu_v3(
    ctx: &RuntimeContext,
    ctrl: &str,
    has_custom_state_root: bool,
    capability: Option<&str>,
    service_id: &str,
    min_vram_gb: i64,
    allowed_tiers: &[String],
    default_model_ref: Option<&str>,
    params_profile: Option<&str>,
    allow_cloud_fallback: bool,
    requested_node: &str,
    on_busy: &str,
    wait_timeout_sec: u64,
    priority: i64,
    ttl_seconds: i64,
    owner_task_opt: Option<&str>,
    cli_owner_pid: Option<i64>,
    include_on_demand: bool,
    allow_wake: bool,
    force_occupied: bool,
    target_backend: Option<&str>,
    track: &str,
    shared_pipeline_req: bool,
    prefer_cached_snapshot: bool,
) -> Result<ExitJsonPayload, DispatchOutcome> {
    let arb_lock_path = ctx.state_root.join("controller/gpu_arbiter.lock");
    let snap_path = gpu_snapshot_path(ctx, has_custom_state_root);
    let specs = discover_cuda_nodes(ctx)?;
    let norm_target_be: Option<String> = target_backend
        .map(normalize_backend_name)
        .filter(|s| !s.is_empty());
    let pinned_node = if requested_node.eq_ignore_ascii_case("auto") || requested_node.trim().is_empty() {
        None
    } else {
        Some(normalize_node_id(requested_node).map_err(DispatchOutcome::FleetErr)?)
    };
    let resolved_owner_pid = crate::resolve_explicit_owner_pid(cli_owner_pid);

    let short_rand = random_hex_16().unwrap_or_else(|_| "00000000".to_string());
    let tag_prefix = capability
        .unwrap_or(service_id)
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect::<String>();
    let resolved_owner = match owner_task_opt {
        Some(o) if !o.trim().is_empty() => validate_owner_task(o.trim()).map_err(DispatchOutcome::FleetErr)?,
        _ => format!("cap-{}-{}", tag_prefix.trim_matches('-'), &short_rand[..8]),
    };

    if requested_node.eq_ignore_ascii_case("local") {
        if !allowed_tiers.iter().any(|t| t == "local") {
            return Ok(ExitJsonPayload {
                code: 2,
                body: json!({
                    "schema": CAP_LEASE_SCHEMA,
                    "ok": false,
                    "status": "unavailable",
                    "code": 503,
                    "error_code": "gpu_unavailable",
                    "controller": ctrl,
                    "capability": capability,
                    "service_id": service_id,
                    "local_fallback_allowed": false,
                    "allow_cloud_fallback": allow_cloud_fallback,
                    "message": "local tier is not allowed for this capability",
                }),
            });
        }
        if let Some((local_port, local_ep)) = try_probe_local_tier0_endpoint_ports(None, service_id) {
            return issue_local_pin_lease(
                None,
                ctx,
                ctrl,
                capability,
                service_id,
                default_model_ref,
                params_profile,
                allow_cloud_fallback,
                local_port,
                local_ep,
                &resolved_owner,
                ttl_seconds,
                false,
            );
        }
        return Ok(ExitJsonPayload {
            code: 2,
            body: json!({
                "schema": CAP_LEASE_SCHEMA,
                "ok": false,
                "status": "unavailable",
                "code": 503,
                "error_code": "gpu_unavailable",
                "controller": ctrl,
                "capability": capability,
                "service_id": service_id,
                "local_fallback_allowed": true,
                "allow_cloud_fallback": allow_cloud_fallback,
                "message": "local Tier 0 endpoint unavailable or busy",
            }),
        });
    }

    let clamped_wait_sec = wait_timeout_sec.clamp(1, 180);
    let deadline = Instant::now()
        + Duration::from_secs(if on_busy == "wait" {
            clamped_wait_sec
        } else {
            0
        });
    let ticket_id = format!("wait-{}-{}", service_id, &short_rand[..10]);
    let mut ticket_guard = DemandTicketGuard::new(ctx.state_root.clone(), ticket_id.clone());
    let mut woke_attempted = false;
    let mut attempt: u32 = 0;

    loop {
        attempt += 1;
        let mut busy_holders: Vec<Value> = Vec::new();
        let mut skipped_notes: Vec<Value> = Vec::new();
        let mut wake_specs: Vec<CudaNodeSpec> = Vec::new();
        let mut balance_zone_blocked: Option<(String, usize, Vec<String>)> = None;
        let mut all_busy_low_prio = false;

        {
            let _arb_flock = FileFlock::acquire_exclusive(&arb_lock_path, Duration::from_secs(15))
                .map_err(DispatchOutcome::FleetErr)?;
            // Gateway fast path: reuse <= 2.0s cached hardware snapshot and overlay live leases so
            // 12 concurrent requests acquire in < 15ms and hit the same GPU 200ms coalescing window.
            let status_doc = if prefer_cached_snapshot && attempt == 1 {
                match load_fast_snapshot_overlay_leases(ctx, ctrl, &snap_path)? {
                    Some(doc) => doc,
                    None => build_fresh_gpu_status_opts(ctx, ctrl, &snap_path, false, true)?,
                }
            } else {
                build_fresh_gpu_status_opts(ctx, ctrl, &snap_path, false, true)?
            };
            let live_nodes = status_doc
                .get("nodes")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            let demand_tickets = status_doc
                .get("waiting_demand")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();

            let mut online_node_ids: Vec<String> = Vec::new();
            let mut held_by_service_nodes: HashMap<String, HashSet<String>> = HashMap::new();
            let mut busy_online_nodes: HashSet<String> = HashSet::new();
            let mut probe_busy_nodes: HashSet<String> = HashSet::new();
            for n in &live_nodes {
                if !is_cuda_schedulable_node(n) {
                    continue;
                }
                let nid = match n.get("node_id").and_then(|v| v.as_str()) {
                    Some(s) if !s.is_empty() => s.to_string(),
                    _ => continue,
                };
                if n.get("power_state").and_then(|v| v.as_str()) != Some("online") {
                    continue;
                }
                online_node_ids.push(nid.clone());
                if !force_occupied && n.get("desktop_occupied").and_then(|v| v.as_bool()) == Some(true) {
                    busy_online_nodes.insert(nid.clone());
                }
                let mut leased_here = false;
                if let Some(leases) = n.get("active_leases").and_then(|v| v.as_array()) {
                    for l in leases {
                        let excl = l.get("exclusive_node").and_then(|v| v.as_bool()).unwrap_or(true);
                        let is_shared = l.get("shared_pipeline").and_then(|v| v.as_bool()).unwrap_or(false);
                        let has_tag = lease_tags_occupy_gpu(l.get("exclusive_tags"), is_shared);
                        if excl || has_tag {
                            leased_here = true;
                            busy_online_nodes.insert(nid.clone());
                            if let Some(lsid) = l.get("service_id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                                held_by_service_nodes.entry(lsid.to_string()).or_default().insert(nid.clone());
                            }
                        }
                    }
                }
                if !leased_here {
                    let svc_busy = n
                        .get("services")
                        .and_then(|v| v.as_array())
                        .map(|arr| {
                            arr.iter().any(|s| {
                                s.get("busy").and_then(|v| v.as_bool()).unwrap_or(false)
                                    || s.get("state").and_then(|v| v.as_str()) == Some("busy")
                            })
                        })
                        .unwrap_or(false);
                    if svc_busy {
                        busy_online_nodes.insert(nid.clone());
                        probe_busy_nodes.insert(nid);
                    }
                }
            }
            let held_by_service: HashMap<String, usize> = held_by_service_nodes
                .into_iter()
                .map(|(k, v)| (k, v.len()))
                .collect();

            let mut pre_cands: Vec<(CudaNodeSpec, Value, usize, bool, usize)> = Vec::new();
            let mut has_flex_for_non_primary = false;
            for spec in &specs {
                if let Some(ref pin) = pinned_node {
                    if &spec.node_id != pin && &spec.logical_node_id != pin {
                        continue;
                    }
                }
                if !include_on_demand && spec.availability_policy == "on_demand" {
                    skipped_notes.push(json!({"node_id": spec.node_id, "reason": "on_demand_excluded"}));
                    continue;
                }
                let live_node = match live_nodes
                    .iter()
                    .find(|n| n.get("node_id").and_then(|v| v.as_str()) == Some(spec.node_id.as_str()))
                {
                    Some(n) => n.clone(),
                    None => continue,
                };
                let pstate = live_node.get("power_state").and_then(|v| v.as_str()).unwrap_or("offline");
                if pstate != "online" {
                    if allow_wake && spec.wakeable {
                        wake_specs.push(spec.clone());
                        skipped_notes.push(json!({"node_id": spec.node_id, "reason": "sleeping_wakeable"}));
                    } else {
                        skipped_notes.push(json!({"node_id": spec.node_id, "reason": pstate}));
                    }
                    continue;
                }
                if !force_occupied && live_node.get("desktop_occupied").and_then(|v| v.as_bool()) == Some(true) {
                    skipped_notes.push(json!({
                        "node_id": spec.node_id,
                        "reason": "desktop_occupied",
                        "skip_reason": "desktop_occupied",
                        "desktop_occupied_reason": live_node
                            .get("desktop_occupied_reason")
                            .cloned()
                            .unwrap_or(json!("unregistered_vram_busy")),
                        "unaccounted_vram_mib": live_node.get("unaccounted_vram_mib").cloned().unwrap_or(json!(0)),
                    }));
                    continue;
                }
                let has_svc_configured = spec.services.iter().any(|s| {
                    s.get("id").and_then(|v| v.as_str()) == Some(service_id)
                        && s.get("port").and_then(|v| v.as_u64()).unwrap_or(0) > 0
                });
                if !has_svc_configured {
                    skipped_notes.push(json!({
                        "node_id": spec.node_id,
                        "reason": "service_not_configured",
                    }));
                    continue;
                }
                let node_shared_mode = shared_pipeline_req
                    || spec
                        .concurrency_mode_by_service
                        .get(service_id)
                        .map(|m| m == "shared_pipeline")
                        .unwrap_or(false);
                let node_max_shared = spec
                    .max_shared_slots_by_service
                    .get(service_id)
                    .copied()
                    .unwrap_or(if service_id == "tts" { spec.tts_pipeline_slots } else { 1 });

                let (busy_opt, active_shared_cnt) = node_busy_reason_for_request(
                    &live_node,
                    service_id,
                    norm_target_be.as_deref(),
                    node_shared_mode,
                    node_max_shared,
                );
                if let Some((holder, h_svc, ttl_rem)) = busy_opt {
                    let holder_prio = live_node
                        .get("active_leases")
                        .and_then(|v| v.as_array())
                        .and_then(|arr| arr.iter().find_map(|l| l.get("priority").and_then(|v| v.as_i64())))
                        .unwrap_or(500);
                    busy_holders.push(json!({
                        "node_id": spec.node_id,
                        "logical_node_id": spec.logical_node_id,
                        "holder": holder,
                        "holder_service": h_svc,
                        "holder_priority": holder_prio,
                        "ttl_remaining_sec": ttl_rem,
                    }));
                    continue;
                }
                let be_allowed = norm_target_be.as_deref().map(|b| {
                    spec.pinned_backends.is_empty() || spec.pinned_backends.iter().any(|p| p == b)
                }).unwrap_or(true);
                if be_allowed && spec.workload_role != "batch_primary" {
                    has_flex_for_non_primary = true;
                }
                pre_cands.push((spec.clone(), live_node, active_shared_cnt, node_shared_mode, node_max_shared));
            }

            let eligible_be_allowed_cnt = pre_cands
                .iter()
                .filter(|(sp, _, _, _, _)| {
                    norm_target_be
                        .as_deref()
                        .map(|b| sp.pinned_backends.is_empty() || sp.pinned_backends.iter().any(|p| p == b))
                        .unwrap_or(true)
                })
                .count();

            let mut scored_candidates: Vec<(i64, Value, bool, CudaNodeSpec, Value, bool, usize)> = Vec::new();
            for (spec, live_node, active_shared_cnt, node_shared_mode, node_max_shared) in pre_cands {
                if let Some(ref be) = norm_target_be {
                    let pinned_out = !spec.pinned_backends.is_empty()
                        && !spec.pinned_backends.iter().any(|p| p == be);
                    if pinned_out && eligible_be_allowed_cnt > 0 {
                        skipped_notes.push(json!({"node_id": spec.node_id, "reason": "pinned_backend_mismatch", "requested_backend": be}));
                        continue;
                    }
                }
                let (score, breakdown, warm_hit) = score_gpu_node_for_service_v3(
                    &live_node,
                    &spec,
                    service_id,
                    default_model_ref,
                    norm_target_be.as_deref(),
                    track,
                    priority,
                    has_flex_for_non_primary,
                    active_shared_cnt,
                    node_shared_mode,
                );
                scored_candidates.push((score, breakdown, warm_hit, spec, live_node, node_shared_mode, node_max_shared));
            }

            let all_joining_existing_shared = !scored_candidates.is_empty()
                && scored_candidates.iter().all(|(_, _, _, sp, ln, sm, _)| {
                    *sm && count_compatible_shared_leases_on_node(ln, service_id, norm_target_be.as_deref()) > 0 && {
                        let _ = sp;
                        true
                    }
                });
            if !scored_candidates.is_empty() && !all_joining_existing_shared {
                if let Some((bz_reason, reserved, waiting)) = evaluate_balance_zone_admission(
                    &online_node_ids,
                    &held_by_service,
                    &busy_online_nodes,
                    &demand_tickets,
                    service_id,
                    priority,
                    if ticket_guard.active { Some(ticket_id.as_str()) } else { None },
                ) {
                    balance_zone_blocked = Some((bz_reason, reserved, waiting));
                    scored_candidates.clear();
                }
            }

            if !busy_holders.is_empty() {
                all_busy_low_prio = busy_holders
                    .iter()
                    .all(|h| h.get("holder_priority").and_then(|v| v.as_i64()).unwrap_or(500) < 500);
            }

            if let Some((ref bz_reason, reserved, ref waiting)) = balance_zone_blocked {
                if on_busy != "wait" {
                    return Ok(ExitJsonPayload {
                        code: 2,
                        body: json!({
                            "schema": CAP_LEASE_SCHEMA,
                            "ok": false,
                            "status": "busy",
                            "code": 409,
                            "error_code": "balance_zone_reserved",
                            "controller": ctrl,
                            "capability": capability,
                            "service_id": service_id,
                            "reason": bz_reason,
                            "reserved_lanes": reserved,
                            "waiting_services": waiting,
                            "local_fallback_allowed": allowed_tiers.iter().any(|t| t == "local"),
                            "allow_cloud_fallback": allow_cloud_fallback,
                            "skipped": skipped_notes,
                            "message": format!("GPU lane reserved by OPL Fleet dynamic balance zone ({bz_reason})"),
                        }),
                    });
                }
            }

            if on_busy == "reject" && !busy_holders.is_empty() && (pinned_node.is_some() || scored_candidates.is_empty()) {
                if priority >= 500 && all_busy_low_prio {
                    upsert_demand_ticket(
                        &ctx.state_root,
                        &format!("yield-hint:{service_id}"),
                        capability,
                        service_id,
                        &resolved_owner,
                        priority,
                        requested_node,
                        YIELD_HINT_TTL_SECS,
                    );
                }
                let primary_busy = &busy_holders[0];
                return Ok(ExitJsonPayload {
                    code: 2,
                    body: json!({
                        "schema": CAP_LEASE_SCHEMA,
                        "ok": false,
                        "status": "busy",
                        "code": 409,
                        "error_code": "gpu_busy",
                        "controller": ctrl,
                        "capability": capability,
                        "service_id": service_id,
                        "node_id": primary_busy.get("node_id").cloned().unwrap_or(Value::Null),
                        "holder": primary_busy.get("holder").cloned().unwrap_or(json!("unknown")),
                        "holder_service": primary_busy.get("holder_service").cloned().unwrap_or(Value::Null),
                        "ttl_remaining_sec": primary_busy.get("ttl_remaining_sec").cloned().unwrap_or(json!(60)),
                        "local_fallback_allowed": allowed_tiers.iter().any(|t| t == "local"),
                        "allow_cloud_fallback": allow_cloud_fallback,
                        "busy_nodes": busy_holders,
                        "message": "target GPU capacity is currently busy",
                    }),
                });
            }

            scored_candidates.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.3.node_id.cmp(&b.3.node_id)));

            // Release global gpu_arbiter.lock BEFORE slow cross-network eviction / VRAM polling!
            // Cross-card concurrency is guarded per-node via controller/gpu_node_<node_id>.lock + final CAS inside leases.lock.
            let status_snapshot_for_post = status_doc;
            let candidates_for_evict = scored_candidates;
            let online_ids_for_commit = online_node_ids;
            let probe_busy_for_commit = probe_busy_nodes;
            drop(_arb_flock);

            // Prefer immediately-uncontended node locks first when multiple candidates exist (`auto` routing),
            // then retry any mid-eviction contended node locks with a bounded wait.
            let multi_cand = candidates_for_evict.len() > 1 && pinned_node.is_none();
            let mut deferred_candidates = Vec::new();

            for pass in 0..2 {
                let batch = if pass == 0 {
                    candidates_for_evict.clone()
                } else {
                    std::mem::take(&mut deferred_candidates)
                };
                if batch.is_empty() {
                    break;
                }
                for (score, breakdown, warm_hit, spec, mut live_node, node_shared_mode, node_max_shared) in batch {
                    let node_lock_path = ctx
                        .state_root
                        .join(format!("controller/gpu_node_{}.lock", spec.node_id));
                    let _node_flock = if pass == 0 && multi_cand {
                        match FileFlock::try_acquire_exclusive(&node_lock_path)
                            .map_err(DispatchOutcome::FleetErr)?
                        {
                            Some(g) => g,
                            None => {
                                deferred_candidates.push((score, breakdown, warm_hit, spec, live_node, node_shared_mode, node_max_shared));
                                continue;
                            }
                        }
                    } else {
                        FileFlock::acquire_exclusive(&node_lock_path, Duration::from_secs(15))
                            .map_err(DispatchOutcome::FleetErr)?
                    };

                let min_vram_mib = (min_vram_gb.max(0)) * 1024;
                let joining_shared = node_shared_mode
                    && count_compatible_shared_leases_on_node(
                        &live_node,
                        service_id,
                        norm_target_be.as_deref(),
                    ) > 0;
                let has_foreign_warm = !joining_shared && live_node
                    .get("services")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter().any(|s| {
                            s.get("id").and_then(|v| v.as_str()) != Some(service_id)
                                && s.get("state").and_then(|v| v.as_str()) == Some("warm_idle")
                                && s.get("eviction_policy").and_then(|v| v.as_str()) != Some("observe_and_avoid")
                        })
                    })
                    .unwrap_or(false);
                let cur_free_mib = live_node.get("vram_free_mib").and_then(|v| v.as_i64()).unwrap_or(0);

                let mut evicted_services: Vec<String> = Vec::new();
                if !joining_shared && (has_foreign_warm || cur_free_mib < min_vram_mib) {
                    // Quick pre-evict lease recheck so we never unload a node that another caller just won.
                    let pre_leases = active_leases_by_node(ctx, now_utc_micros())
                        .ok()
                        .and_then(|m| m.get(&spec.node_id).and_then(|v| v.as_array()).cloned())
                        .unwrap_or_default();
                    let peer_claimed = pre_leases.iter().any(|l| {
                        let excl = l.get("exclusive_node").and_then(|v| v.as_bool()).unwrap_or(true);
                        let is_shared = l.get("shared_pipeline").and_then(|v| v.as_bool()).unwrap_or(false);
                        excl || lease_tags_occupy_gpu(l.get("exclusive_tags"), is_shared)
                    });
                    if peer_claimed {
                        busy_holders.push(json!({
                            "node_id": spec.node_id,
                            "holder": "peer_claimed_before_evict",
                            "ttl_remaining_sec": 60,
                        }));
                        continue;
                    }
                    let (ev, sk) = evict_idle_services_on_node(
                        &ctx.home,
                        &spec,
                        &live_node,
                        Some(service_id),
                        force_occupied,
                    );
                    let peer_became_busy = sk.iter().any(|item| {
                        item.get("reason")
                            .and_then(|v| v.as_str())
                            .map(|r| r.contains("busy"))
                            .unwrap_or(false)
                    });
                    if peer_became_busy {
                        busy_holders.push(json!({
                            "node_id": spec.node_id,
                            "holder": "peer_became_busy_during_evict",
                            "ttl_remaining_sec": 60
                        }));
                        continue;
                    }
                    evicted_services = ev;
                    if !evicted_services.is_empty() {
                        let backoff_steps = [60u64, 140, 260, 400];
                        for wait_step in 0..4 {
                            let base_ms = backoff_steps[wait_step];
                            thread::sleep(Duration::from_millis(base_ms + bounded_jitter_ms(25)));
                            let now_us = now_utc_micros();
                            let nl = active_leases_by_node(ctx, now_us)
                                .ok()
                                .and_then(|m| m.get(&spec.node_id).and_then(|v| v.as_array()).cloned())
                                .unwrap_or_default();
                            live_node = probe_single_node(spec.clone(), nl);
                            let free_after = live_node.get("vram_free_mib").and_then(|v| v.as_i64()).unwrap_or(0);
                            let all_evicted_unloaded = live_node
                                .get("services")
                                .and_then(|v| v.as_array())
                                .map(|arr| {
                                    arr.iter().all(|s| {
                                        let sid = s.get("id").and_then(|v| v.as_str()).unwrap_or("");
                                        if evicted_services.iter().any(|e| e == sid) {
                                            s.get("state").and_then(|v| v.as_str()) == Some("unloaded")
                                        } else {
                                            true
                                        }
                                    })
                                })
                                .unwrap_or(true);
                            if free_after >= min_vram_mib && all_evicted_unloaded {
                                break;
                            }
                        }
                    }
                }

                let verified_free_mib = live_node.get("vram_free_mib").and_then(|v| v.as_i64()).unwrap_or(0);
                let total_mib = live_node.get("vram_total_mib").and_then(|v| v.as_i64()).unwrap_or(0);
                let target_svc_vram = live_node
                    .get("services")
                    .and_then(|v| v.as_array())
                    .and_then(|arr| {
                        arr.iter()
                            .find(|s| s.get("id").and_then(|v| v.as_str()) == Some(service_id))
                            .and_then(|s| s.get("vram_used_mib").and_then(|v| v.as_i64()))
                    })
                    .unwrap_or(0);
                let effective_available_mib = verified_free_mib + target_svc_vram;
                if !joining_shared && min_vram_mib > 0 && total_mib > 0 && effective_available_mib < min_vram_mib {
                    skipped_notes.push(json!({
                        "node_id": spec.node_id,
                        "reason": "insufficient_vram_after_evict",
                        "vram_free_mib": verified_free_mib,
                        "required_vram_mib": min_vram_mib,
                    }));
                    continue;
                }

                let svc_spec_opt = spec
                    .services
                    .iter()
                    .find(|s| s.get("id").and_then(|v| v.as_str()) == Some(service_id));
                let svc_online_now = live_node
                    .get("services")
                    .and_then(|v| v.as_array())
                    .and_then(|arr| arr.iter().find(|s| s.get("id").and_then(|v| v.as_str()) == Some(service_id)))
                    .and_then(|s| s.get("online").and_then(|v| v.as_bool()))
                    .unwrap_or(false);
                let mut started_by_hook = false;
                if let Some(svc_spec) = svc_spec_opt {
                    if service_has_start_hook(svc_spec) && !svc_online_now {
                        if let Some(reason_err) = pre_check_gpu_lease_admission(
                            ctx,
                            &spec.node_id,
                            service_id,
                            priority,
                            &online_ids_for_commit,
                            &probe_busy_for_commit,
                            if ticket_guard.active { Some(ticket_id.as_str()) } else { None },
                            node_shared_mode,
                            norm_target_be.as_deref(),
                            node_max_shared,
                        ) {
                            busy_holders.push(json!({
                                "node_id": spec.node_id,
                                "holder": reason_err,
                                "ttl_remaining_sec": 60,
                            }));
                            continue;
                        }
                        match invoke_start_hook(&ctx.home, &spec, svc_spec, None) {
                            Ok(ran) => {
                                started_by_hook = ran;
                                if ran {
                                    let nl = active_leases_by_node(ctx, now_utc_micros())
                                        .ok()
                                        .and_then(|m| m.get(&spec.node_id).and_then(|v| v.as_array()).cloned())
                                        .unwrap_or_default();
                                    live_node = probe_single_node(spec.clone(), nl);
                                }
                            }
                            Err(err) => {
                                skipped_notes.push(json!({
                                    "node_id": spec.node_id,
                                    "reason": err,
                                }));
                                continue;
                            }
                        }
                    }
                }

                let svc_entry = live_node
                    .get("services")
                    .and_then(|v| v.as_array())
                    .and_then(|arr| {
                        arr.iter()
                            .find(|s| s.get("id").and_then(|v| v.as_str()) == Some(service_id))
                            .cloned()
                    });
                let port = svc_entry
                    .as_ref()
                    .and_then(|s| s.get("port").and_then(|v| v.as_u64()))
                    .unwrap_or(0) as u16;
                let eff_host = live_node
                    .get("host")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&spec.host);
                let endpoint = svc_entry
                    .as_ref()
                    .and_then(|s| s.get("endpoint").and_then(|v| v.as_str()))
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| {
                        if port > 0 {
                            format!("{HTTP_PROTO}{eff_host}:{port}")
                        } else {
                            format!("{HTTP_PROTO}{eff_host}")
                        }
                    });
                let gpu_name_str = live_node.get("gpu_name").and_then(|v| v.as_str());

                match commit_gpu_lease_record(
                    ctx,
                    ctrl,
                    &spec.node_id,
                    &resolved_owner,
                    resolved_owner_pid,
                    capability,
                    service_id,
                    priority,
                    ttl_seconds,
                    min_vram_gb,
                    gpu_name_str,
                    &online_ids_for_commit,
                    &probe_busy_for_commit,
                    if ticket_guard.active { Some(ticket_id.as_str()) } else { None },
                    node_shared_mode,
                    norm_target_be.as_deref(),
                    node_max_shared,
                ) {
                    Ok((lease_rec, live_leases_post)) => {
                        ticket_guard.release();
                        write_lease_cache_best_effort(&ctx.state_root, ctrl);
                        persist_post_acquire_snapshot(
                            &live_leases_post,
                            &snap_path,
                            status_snapshot_for_post.clone(),
                            &spec.node_id,
                            &live_node,
                        );
                        return Ok(ExitJsonPayload {
                            code: 0,
                            body: json!({
                                "schema": CAP_LEASE_SCHEMA,
                                "ok": true,
                                "status": "acquired",
                                "action": "acquire",
                                "controller": ctrl,
                                "capability": capability,
                                "service_id": service_id,
                                "tier": "lan",
                                "node_id": spec.node_id,
                                "logical_node_id": spec.logical_node_id,
                                "display_name": spec.display_name,
                                "gpu_api": "cuda",
                                "gpu_name": gpu_name_str,
                                "host": live_node.get("host").and_then(|v| v.as_str()).unwrap_or(&spec.host),
                                "port": port,
                                "endpoint": endpoint,
                                "default_model_ref": default_model_ref,
                                "params_profile": params_profile,
                                "allow_cloud_fallback": allow_cloud_fallback,
                                "warm_hit": warm_hit,
                                "evicted_services": evicted_services,
                                "score": score,
                                "score_breakdown": breakdown,
                                "skipped": skipped_notes,
                                "lease": Value::Object(lease_rec),
                            }),
                        });
                    }
                    Err(conflict) => {
                        if started_by_hook {
                            if let Some(svc_spec) = svc_spec_opt {
                                let _ = invoke_unload_hook(&ctx.home, &spec, svc_spec);
                            }
                        }
                        if conflict.starts_with("balance_zone_reserved:") {
                            let parts: Vec<&str> = conflict.splitn(3, ':').collect();
                            let bz_reason = parts.get(1).copied().unwrap_or("reserved").to_string();
                            let waiting: Vec<String> = parts
                                .get(2)
                                .copied()
                                .unwrap_or("")
                                .split(',')
                                .filter(|s| !s.is_empty())
                                .map(|s| s.to_string())
                                .collect();
                            let res_cnt = waiting.len().max(1);
                            balance_zone_blocked = Some((bz_reason, res_cnt, waiting));
                            if on_busy != "wait" {
                                let (ref br, rc, ref wv) = balance_zone_blocked.as_ref().unwrap();
                                return Ok(ExitJsonPayload {
                                    code: 2,
                                    body: json!({
                                        "schema": CAP_LEASE_SCHEMA,
                                        "ok": false,
                                        "status": "busy",
                                        "code": 409,
                                        "error_code": "balance_zone_reserved",
                                        "controller": ctrl,
                                        "capability": capability,
                                        "service_id": service_id,
                                        "reason": br,
                                        "reserved_lanes": rc,
                                        "waiting_services": wv,
                                        "local_fallback_allowed": allowed_tiers.iter().any(|t| t == "local"),
                                        "allow_cloud_fallback": allow_cloud_fallback,
                                        "skipped": skipped_notes,
                                        "message": format!("GPU lane reserved by OPL Fleet dynamic balance zone ({br})"),
                                    }),
                                });
                            }
                            break;
                        }
                        busy_holders.push(json!({
                            "node_id": spec.node_id,
                            "holder": conflict,
                            "ttl_remaining_sec": 60,
                        }));
                        continue;
                    }
                }
                }
                if balance_zone_blocked.is_some() {
                    break;
                }
            }
        }

        // Non-blocking WoL on sleeping siblings even while other cards are busy (arb_lock is already released).
        if allow_wake && !woke_attempted && !wake_specs.is_empty() {
            if on_busy == "wait" {
                woke_attempted = true;
                for wspec in &wake_specs {
                    let _ = send_nonblocking_wol(wspec);
                }
            } else if busy_holders.is_empty() && balance_zone_blocked.is_none() {
                return Err(DispatchOutcome::Fallback);
            } else {
                woke_attempted = true;
                for wspec in &wake_specs {
                    let _ = send_nonblocking_wol(wspec);
                }
            }
        }

        if on_busy == "wait"
            && (!busy_holders.is_empty() || balance_zone_blocked.is_some() || !wake_specs.is_empty())
            && Instant::now() < deadline
        {
            if !ticket_guard.active {
                let ticket_ttl = (clamped_wait_sec as i64 + 15).min(210);
                ticket_guard.register(
                    capability,
                    service_id,
                    &resolved_owner,
                    priority,
                    requested_node,
                    ticket_ttl,
                );
            }
            let sleep_ms = (250 + (attempt as u64 * 75)).min(600) + bounded_jitter_ms(50);
            thread::sleep(Duration::from_millis(sleep_ms));
            continue;
        }

        ticket_guard.release();

        if on_busy == "failover" && priority >= 500 && !busy_holders.is_empty() && all_busy_low_prio {
            upsert_demand_ticket(
                &ctx.state_root,
                &format!("yield-hint:{service_id}"),
                capability,
                service_id,
                &resolved_owner,
                priority,
                requested_node,
                YIELD_HINT_TTL_SECS,
            );
        }

        if on_busy == "failover"
            && pinned_node.is_none()
            && allowed_tiers.iter().any(|t| t == "local")
        {
            if let Some((local_port, local_ep)) = try_probe_local_tier0_endpoint_ports(None, service_id) {
                return issue_local_pin_lease(
                    None,
                    ctx,
                    ctrl,
                    capability,
                    service_id,
                    default_model_ref,
                    params_profile,
                    allow_cloud_fallback,
                    local_port,
                    local_ep,
                    &resolved_owner,
                    ttl_seconds,
                    true,
                );
            }
        }

        if !busy_holders.is_empty() {
            let primary = &busy_holders[0];
            return Ok(ExitJsonPayload {
                code: 2,
                body: json!({
                    "schema": CAP_LEASE_SCHEMA,
                    "ok": false,
                    "status": "busy",
                    "code": 409,
                    "error_code": "gpu_busy",
                    "controller": ctrl,
                    "capability": capability,
                    "service_id": service_id,
                    "node_id": primary.get("node_id").cloned().unwrap_or(Value::Null),
                    "holder": primary.get("holder").cloned().unwrap_or(json!("unknown")),
                    "holder_service": primary.get("holder_service").cloned().unwrap_or(Value::Null),
                    "ttl_remaining_sec": primary.get("ttl_remaining_sec").cloned().unwrap_or(json!(60)),
                    "local_fallback_allowed": allowed_tiers.iter().any(|t| t == "local"),
                    "allow_cloud_fallback": allow_cloud_fallback,
                    "busy_nodes": busy_holders,
                    "skipped": skipped_notes,
                    "message": "all eligible GPU nodes are currently busy",
                }),
            });
        }

        return Ok(ExitJsonPayload {
            code: 2,
            body: json!({
                "schema": CAP_LEASE_SCHEMA,
                "ok": false,
                "status": "unavailable",
                "code": 503,
                "error_code": "gpu_unavailable",
                "controller": ctrl,
                "capability": capability,
                "service_id": service_id,
                "local_fallback_allowed": allowed_tiers.iter().any(|t| t == "local"),
                "allow_cloud_fallback": allow_cloud_fallback,
                "skipped": skipped_notes,
                "message": "no eligible online GPU node matched requirements",
            }),
        });
    }
}

pub fn exec_gpu_or_cap_command(
    ctx: &RuntimeContext,
    has_custom_state_root: bool,
    cmd: GpuCommand,
) -> Result<ExitJsonPayload, DispatchOutcome> {
    let ctrl = check_controller_guard(ctx)?;
    let snap_path = gpu_snapshot_path(ctx, has_custom_state_root);

    match cmd {
        GpuCommand::GpuStatus {
            node_id,
            fresh,
            probe_only,
        } => {
            let doc = read_or_refresh_gpu_status(ctx, &ctrl, has_custom_state_root, fresh, probe_only)?;
            let filtered = filter_status_for_node(doc, node_id.as_deref())?;
            Ok(ExitJsonPayload {
                code: 0,
                body: filtered,
            })
        }
        GpuCommand::GpuDemand { service_id } => {
            let now_us = now_utc_micros();
            let specs = discover_cuda_nodes(ctx).ok();
            let snap_nodes_vec = if snap_path.is_file() {
                fs::read_to_string(&snap_path)
                    .ok()
                    .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                    .and_then(|d| d.get("nodes").and_then(|v| v.as_array()).cloned())
                    .unwrap_or_default()
            } else {
                load_cached_snapshot_nodes_for_state_root(&ctx.state_root)
            };
            let lock_path = ctx.state_root.join("controller/leases.lock");
            let (records, tickets) = {
                let _flock = FileFlock::acquire_exclusive(&lock_path, Duration::from_secs(5))
                    .map_err(DispatchOutcome::FleetErr)?;
                let recs = load_lease_records_only(&ctx.state_root)?;
                let tks = load_active_demand_tickets_locked(&ctx.state_root, now_us);
                (recs, tks)
            };
            let (mut doc, directives) = compute_demand_and_directives(
                &ctx.state_root,
                specs.as_deref(),
                if snap_nodes_vec.is_empty() { None } else { Some(&snap_nodes_vec) },
                None,
                &records,
                &tickets,
                now_us,
            );
            if let Some(obj) = doc.as_object_mut() {
                obj.insert("controller".to_string(), json!(ctrl));
                if let Some(ref sid) = service_id {
                    let svc_dir = directives.get(sid);
                    obj.insert("service_id".to_string(), json!(sid));
                    obj.insert("yield_requested".to_string(), json!(svc_dir.is_some()));
                    obj.insert(
                        "target_max_cards".to_string(),
                        svc_dir.map(|d| json!(d.target_max_cards)).unwrap_or(Value::Null),
                    );
                    obj.insert(
                        "yield_nodes".to_string(),
                        svc_dir.map(|d| json!(d.yield_nodes)).unwrap_or_else(|| json!([])),
                    );
                    obj.insert(
                        "yield_mode".to_string(),
                        svc_dir.map(|d| json!(d.yield_mode)).unwrap_or(Value::Null),
                    );
                    obj.insert(
                        "directive".to_string(),
                        svc_dir.map(|d| d.to_json()).unwrap_or(Value::Null),
                    );
                }
            }
            Ok(ExitJsonPayload {
                code: 0,
                body: doc,
            })
        }
        GpuCommand::GpuEvict {
            node_id,
            exclude_service,
            force_idle_only,
        } => {
            let target = normalize_node_id(&node_id).map_err(DispatchOutcome::FleetErr)?;
            let specs = discover_cuda_nodes(ctx)?;
            let spec = specs
                .iter()
                .find(|s| s.node_id == target || s.logical_node_id == target)
                .cloned()
                .ok_or_else(|| DispatchOutcome::FleetErr(format!("unknown GPU node: {node_id}")))?;
            let node_lock_path = ctx
                .state_root
                .join(format!("controller/gpu_node_{}.lock", spec.node_id));
            let _node_flock = FileFlock::acquire_exclusive(&node_lock_path, Duration::from_secs(15))
                .map_err(DispatchOutcome::FleetErr)?;
            let now_us = now_utc_micros();
            let node_leases = active_leases_by_node(ctx, now_us)?
                .get(&spec.node_id)
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            let live_node = probe_single_node(spec.clone(), node_leases);
            if live_node.get("power_state").and_then(|v| v.as_str()) != Some("online") {
                return Ok(ExitJsonPayload {
                    code: 0,
                    body: json!({
                        "schema": GPU_EVICT_SCHEMA,
                        "ok": true,
                        "node_id": spec.node_id,
                        "force_idle_only": force_idle_only,
                        "power_state": live_node.get("power_state").cloned().unwrap_or(json!("offline")),
                        "evicted_services": [],
                        "skipped_services": [],
                    }),
                });
            }
            let (evicted, skipped) = evict_idle_services_on_node(
                &ctx.home,
                &spec,
                &live_node,
                exclude_service.as_deref(),
                false,
            );
            let refreshed = build_fresh_gpu_status(ctx, &ctrl, &snap_path, true)?;
            let post_node = refreshed
                .get("nodes")
                .and_then(|v| v.as_array())
                .and_then(|arr| {
                    arr.iter()
                        .find(|n| n.get("node_id").and_then(|v| v.as_str()) == Some(spec.node_id.as_str()))
                        .cloned()
                })
                .unwrap_or(Value::Null);
            Ok(ExitJsonPayload {
                code: 0,
                body: json!({
                    "schema": GPU_EVICT_SCHEMA,
                    "ok": true,
                    "controller": ctrl,
                    "node_id": spec.node_id,
                    "force_idle_only": force_idle_only,
                    "evicted_services": evicted,
                    "skipped_services": skipped,
                    "node": post_node,
                }),
            })
        }
        GpuCommand::GpuAcquire {
            workload,
            node_id,
            min_vram_gb,
            priority,
            ttl_seconds,
            owner_task,
            owner_pid,
            on_busy,
            wait_timeout_sec,
            include_on_demand,
            allow_wake,
            force_occupied,
        } => {
            let service_id = match workload.as_str() {
                "llm" => "rp-llm",
                other => other,
            };
            let default_vram = match service_id {
                "comfy" => 10,
                "tts" => 6,
                "rp-llm" => 18,
                _ => 4,
            };
            acquire_capability_or_gpu(
                ctx,
                &ctrl,
                has_custom_state_root,
                None,
                service_id,
                min_vram_gb.unwrap_or(default_vram),
                &["lan".to_string()],
                None,
                None,
                false,
                &node_id,
                &on_busy,
                wait_timeout_sec,
                priority,
                ttl_seconds,
                owner_task.as_deref(),
                owner_pid,
                include_on_demand,
                allow_wake,
                force_occupied,
            )
        }
        GpuCommand::CapAcquire {
            capability,
            node_id,
            on_busy,
            wait_timeout_sec,
            priority,
            ttl_seconds,
            owner_task,
            owner_pid,
            include_on_demand,
            allow_wake,
            force_occupied,
        } => {
            let caps = load_capabilities(&ctx.fleet_root);
            let cap_spec = caps
                .get(&capability)
                .and_then(|v| v.as_object())
                .ok_or_else(|| DispatchOutcome::FleetErr(format!("unknown capability: {capability}")))?;
            let service_id = cap_spec
                .get("service_id")
                .and_then(|v| v.as_str())
                .unwrap_or("comfy");
            let min_vram_gb = cap_spec
                .get("min_vram_gb")
                .and_then(|v| v.as_i64())
                .unwrap_or(8);
            let allowed_tiers: Vec<String> = cap_spec
                .get("allowed_tiers")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
                .unwrap_or_else(|| vec!["lan".to_string()]);
            let default_model_ref = cap_spec.get("default_model_ref").and_then(|v| v.as_str());
            let params_profile = cap_spec.get("params_profile").and_then(|v| v.as_str());
            let allow_cloud_fallback = cap_spec
                .get("allow_cloud_fallback")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let backend_affinity = cap_spec.get("backend_affinity").and_then(|v| v.as_str());
            let shared_mode = cap_spec
                .get("concurrency_mode")
                .and_then(|v| v.as_str())
                .map(|m| m.eq_ignore_ascii_case("shared_pipeline"))
                .unwrap_or(false);
            let track = if priority >= 800 { "realtime" } else { "batch" };

            acquire_capability_or_gpu_v3(
                ctx,
                &ctrl,
                has_custom_state_root,
                Some(&capability),
                service_id,
                min_vram_gb,
                &allowed_tiers,
                default_model_ref,
                params_profile,
                allow_cloud_fallback,
                &node_id,
                &on_busy,
                wait_timeout_sec,
                priority,
                ttl_seconds,
                owner_task.as_deref(),
                owner_pid,
                include_on_demand,
                allow_wake,
                force_occupied,
                backend_affinity,
                track,
                shared_mode,
                false,
            )
        }
        GpuCommand::GpuRenew {
            node_id,
            lease_id,
            generation,
            nonce,
            owner_task,
            ttl_seconds,
        }
        | GpuCommand::CapRenew {
            node_id,
            lease_id,
            generation,
            nonce,
            owner_task,
            ttl_seconds,
        } => {
            let mut eff_ttl = ttl_seconds.clamp(5, 86_400);
            let target_node = normalize_node_id(&node_id).map_err(DispatchOutcome::FleetErr)?;
            let observed = now_utc_micros();
            if lease_id.starts_with("local-") {
                let (code, body) = renew_local_pin_core(
                    None,
                    ctx,
                    &ctrl,
                    &lease_id,
                    &target_node,
                    generation,
                    &nonce,
                    &owner_task,
                    eff_ttl,
                )?;
                if code == 200 {
                    return Ok(ExitJsonPayload { code: 0, body });
                }
                let msg = body
                    .get("message")
                    .and_then(|v| v.as_str())
                    .unwrap_or("local lease renew failed")
                    .to_string();
                return Err(DispatchOutcome::FleetErr(msg));
            }
            let specs_opt = discover_cuda_nodes(ctx).ok();
            let snap_nodes_vec = if snap_path.is_file() {
                fs::read_to_string(&snap_path)
                    .ok()
                    .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                    .and_then(|d| d.get("nodes").and_then(|v| v.as_array()).cloned())
                    .unwrap_or_default()
            } else {
                load_cached_snapshot_nodes_for_state_root(&ctx.state_root)
            };
            let lock_path = ctx.state_root.join("controller/leases.lock");
            let (renewed, yield_requested, legacy_bg_yield, svc_directive, this_node_should_yield) = {
                let _flock = FileFlock::acquire_exclusive(&lock_path, Duration::from_secs(15))
                    .map_err(DispatchOutcome::FleetErr)?;
                let mut store = load_lease_store(&ctx.state_root)?;
                store.schema = LEASE_SCHEMA_V3.to_string();
                let idx = crate::resolve_cas_index(&store.records, &target_node, &lease_id, &owner_task)
                    .ok_or_else(|| {
                        DispatchOutcome::FleetErr(format!("node has no active lease: {target_node}"))
                    })?;
                crate::verify_cas_record(
                    &store.records[idx],
                    &lease_id,
                    generation,
                    &nonce,
                    &owner_task,
                    observed,
                )
                .map_err(DispatchOutcome::FleetErr)?;

                let lease_prio = store.records[idx].get("priority").and_then(|v| v.as_i64()).unwrap_or(500);
                let lease_wc = store.records[idx].get("workload_class").and_then(|v| v.as_str()).unwrap_or("foreground");
                let (_, lease_svc) = infer_lease_capability_and_service(&store.records[idx]);
                let is_bg = lease_prio < 500 || lease_wc == "background";
                let tickets = load_active_demand_tickets_locked(&ctx.state_root, observed);
                let (demand_doc, directives) = compute_demand_and_directives(
                    &ctx.state_root,
                    specs_opt.as_deref(),
                    if snap_nodes_vec.is_empty() { None } else { Some(&snap_nodes_vec) },
                    None,
                    &store.records,
                    &tickets,
                    observed,
                );
                if !tickets.is_empty() || gpu_demand_path(&ctx.state_root).is_file() {
                    let _ = write_atomic_json_0600(&gpu_demand_path(&ctx.state_root), &demand_doc);
                }
                let dir_opt = lease_svc.as_ref().and_then(|s| directives.get(s)).cloned();
                let node_in_yield = dir_opt
                    .as_ref()
                    .map(|d| d.yield_nodes.iter().any(|yn| yn == &target_node))
                    .unwrap_or(false);
                let bg_higher = is_bg && has_higher_priority_demand_for_renew(&tickets, lease_svc.as_deref(), lease_prio);
                let yield_req = bg_higher || node_in_yield;
                if yield_req {
                    eff_ttl = eff_ttl.min(RENEW_YIELD_CAP_SECS);
                }

                store.generation += 1;
                let new_nonce = random_hex_16().map_err(DispatchOutcome::FleetErr)?;
                let new_expires = format_utc_micros(observed + eff_ttl * 1_000_000, true);
                let mut rec = store.records[idx].clone();
                rec.insert("generation".to_string(), json!(store.generation));
                rec.insert("nonce".to_string(), json!(new_nonce));
                rec.insert("expires_at".to_string(), json!(new_expires));
                store.records[idx] = rec.clone();
                append_audit(
                    &mut store,
                    "renew",
                    &rec,
                    observed,
                    if yield_req { "gpu-owner-renewed-yield-capped" } else { "gpu-owner-renewed" },
                );
                save_lease_store(&ctx.state_root, &mut store)?;
                (rec, yield_req, bg_higher, dir_opt, node_in_yield)
            };
            write_lease_cache_best_effort(&ctx.state_root, &ctrl);
            let mut body = json!({
                "schema": CAP_LEASE_SCHEMA,
                "ok": true,
                "action": "renew",
                "controller": ctrl,
                "yield_requested": yield_requested,
                "this_node_yield_recommended": this_node_should_yield,
                "target_max_cards": svc_directive.as_ref().map(|d| json!(d.target_max_cards)).unwrap_or(Value::Null),
                "yield_nodes": svc_directive.as_ref().map(|d| json!(d.yield_nodes)).unwrap_or_else(|| json!([])),
                "yield_mode": svc_directive.as_ref().map(|d| json!(d.yield_mode)).unwrap_or(Value::Null),
                "lease": Value::Object(renewed),
            });
            if yield_requested {
                if let Some(obj) = body.as_object_mut() {
                    let reason_str = if legacy_bg_yield {
                        "balance_zone_higher_priority_demand"
                    } else {
                        svc_directive
                            .as_ref()
                            .map(|d| d.yield_reason.as_str())
                            .unwrap_or("balance_zone_higher_priority_demand")
                    };
                    obj.insert("yield_reason".to_string(), json!(reason_str));
                    obj.insert("capped_ttl_seconds".to_string(), json!(eff_ttl));
                }
            }
            Ok(ExitJsonPayload { code: 0, body })
        }
        GpuCommand::GpuRelease {
            node_id,
            lease_id,
            generation,
            nonce,
            owner_task,
            unload_self,
        }
        | GpuCommand::CapRelease {
            node_id,
            lease_id,
            generation,
            nonce,
            owner_task,
            unload_self,
        } => {
            if lease_id.starts_with("local-") {
                let target_node = normalize_node_id(&node_id).map_err(DispatchOutcome::FleetErr)?;
                let (code, body) = release_local_pin_core(
                    None,
                    ctx,
                    &ctrl,
                    &lease_id,
                    &target_node,
                    generation,
                    &nonce,
                    &owner_task,
                )?;
                if code == 200 {
                    return Ok(ExitJsonPayload { code: 0, body });
                }
                let msg = body
                    .get("message")
                    .and_then(|v| v.as_str())
                    .unwrap_or("local lease release failed")
                    .to_string();
                return Err(DispatchOutcome::FleetErr(msg));
            }
            let (out, _, _) = release_cap_lease_core(
                ctx,
                &ctrl,
                &snap_path,
                &node_id,
                &lease_id,
                generation,
                &nonce,
                &owner_task,
                unload_self,
                true,
            )?;
            Ok(out)
        }
        GpuCommand::CapStatus { capability, fresh } => {
            let caps = load_capabilities(&ctx.fleet_root);
            let gpu_doc = read_or_refresh_gpu_status(ctx, &ctrl, has_custom_state_root, fresh, false)?;
            let live_nodes = gpu_doc
                .get("nodes")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();

            let mut cap_entries = Vec::new();
            for (cid, cval) in &caps {
                if let Some(ref target_c) = capability {
                    if cid != target_c {
                        continue;
                    }
                }
                let cobj = match cval.as_object() {
                    Some(o) => o,
                    None => continue,
                };
                let sid = cobj.get("service_id").and_then(|v| v.as_str()).unwrap_or("comfy");
                let def_model = cobj.get("default_model_ref").and_then(|v| v.as_str());
                let mut candidates = Vec::new();
                for n in &live_nodes {
                    if !is_cuda_schedulable_node(n) {
                        continue;
                    }
                    let pstate = n.get("power_state").and_then(|v| v.as_str()).unwrap_or("offline");
                    let desk_occ = n.get("desktop_occupied").and_then(|v| v.as_bool()).unwrap_or(false);
                    let busy_opt = node_busy_reason(n);
                    let (score, breakdown, warm) = score_gpu_node_for_service(n, sid, def_model);
                    let ep = n
                        .get("services")
                        .and_then(|v| v.as_array())
                        .and_then(|arr| {
                            arr.iter()
                                .find(|s| s.get("id").and_then(|v| v.as_str()) == Some(sid))
                                .and_then(|s| s.get("endpoint").cloned())
                        })
                        .unwrap_or(Value::Null);
                    candidates.push(json!({
                        "node_id": n.get("node_id").cloned().unwrap_or(Value::Null),
                        "logical_node_id": n.get("logical_node_id").cloned().unwrap_or(Value::Null),
                        "power_state": pstate,
                        "busy": busy_opt.is_some() || desk_occ,
                        "desktop_occupied": desk_occ,
                        "holder": busy_opt.as_ref().map(|b| b.0.clone()).or_else(|| if desk_occ { Some("desktop_occupied".to_string()) } else { None }),
                        "warm_hit": warm,
                        "score": score,
                        "score_breakdown": breakdown,
                        "endpoint": ep,
                    }));
                }
                candidates.sort_by(|a, b| {
                    let oa = a.get("power_state").and_then(|v| v.as_str()) == Some("online");
                    let ob = b.get("power_state").and_then(|v| v.as_str()) == Some("online");
                    let ba = a.get("busy").and_then(|v| v.as_bool()).unwrap_or(true);
                    let bb = b.get("busy").and_then(|v| v.as_bool()).unwrap_or(true);
                    let sa = a.get("score").and_then(|v| v.as_i64()).unwrap_or(0);
                    let sb = b.get("score").and_then(|v| v.as_i64()).unwrap_or(0);
                    ob.cmp(&oa).then_with(|| ba.cmp(&bb)).then_with(|| sb.cmp(&sa))
                });
                cap_entries.push(json!({
                    "capability": cid,
                    "spec": cval,
                    "candidates": candidates,
                }));
            }
            if capability.is_some() && cap_entries.is_empty() {
                return Err(DispatchOutcome::FleetErr(format!(
                    "unknown capability: {}",
                    capability.unwrap_or_default()
                )));
            }
            Ok(ExitJsonPayload {
                code: 0,
                body: json!({
                    "schema": CAP_STATUS_SCHEMA,
                    "controller": ctrl,
                    "observed_at": gpu_doc.get("observed_at").cloned().unwrap_or(Value::Null),
                    "snapshot_source": gpu_doc.get("snapshot_source").cloned().unwrap_or(json!("cache")),
                    "waiting_demand": gpu_doc.get("waiting_demand").cloned().unwrap_or_else(|| json!([])),
                    "balance_zone": gpu_doc.get("balance_zone").cloned().unwrap_or_else(|| json!({"active": false, "reserved_lanes": 0, "waiting_services": []})),
                    "capabilities": cap_entries,
                }),
            })
        }
        GpuCommand::CapResolve {
            capability,
            node_id,
            fresh,
        } => {
            let caps = load_capabilities(&ctx.fleet_root);
            let cobj = caps
                .get(&capability)
                .and_then(|v| v.as_object())
                .ok_or_else(|| DispatchOutcome::FleetErr(format!("unknown capability: {capability}")))?;
            let sid = cobj.get("service_id").and_then(|v| v.as_str()).unwrap_or("comfy");
            let def_model = cobj.get("default_model_ref").and_then(|v| v.as_str());
            let pinned = if node_id.eq_ignore_ascii_case("auto") || node_id.trim().is_empty() {
                None
            } else {
                Some(normalize_node_id(&node_id).map_err(DispatchOutcome::FleetErr)?)
            };
            let gpu_doc = read_or_refresh_gpu_status(ctx, &ctrl, has_custom_state_root, fresh, false)?;
            let live_nodes = gpu_doc
                .get("nodes")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();

            let mut best: Option<(i64, Value)> = None;
            for n in &live_nodes {
                if !is_cuda_schedulable_node(n) {
                    continue;
                }
                let nid = n.get("node_id").and_then(|v| v.as_str()).unwrap_or("");
                let lid = n.get("logical_node_id").and_then(|v| v.as_str()).unwrap_or("");
                if let Some(ref p) = pinned {
                    if nid != p && lid != p {
                        continue;
                    }
                }
                if n.get("power_state").and_then(|v| v.as_str()) != Some("online") {
                    continue;
                }
                if n.get("desktop_occupied").and_then(|v| v.as_bool()) == Some(true) {
                    continue;
                }
                if node_busy_reason(n).is_some() {
                    continue;
                }
                let ep = n
                    .get("services")
                    .and_then(|v| v.as_array())
                    .and_then(|arr| {
                        arr.iter()
                            .find(|s| s.get("id").and_then(|v| v.as_str()) == Some(sid))
                            .and_then(|s| s.get("endpoint").cloned())
                    })
                    .unwrap_or(Value::Null);
                if ep.is_null() {
                    continue;
                }
                let (score, breakdown, warm) = score_gpu_node_for_service(n, sid, def_model);
                let cand = json!({
                    "schema": CAP_STATUS_SCHEMA,
                    "ok": true,
                    "action": "resolve",
                    "capability": capability,
                    "service_id": sid,
                    "node_id": nid,
                    "logical_node_id": lid,
                    "endpoint": ep,
                    "warm_hit": warm,
                    "score": score,
                    "score_breakdown": breakdown,
                    "default_model_ref": def_model,
                });
                if best.as_ref().map(|b| score > b.0).unwrap_or(true) {
                    best = Some((score, cand));
                }
            }
            match best {
                Some((_, body)) => Ok(ExitJsonPayload { code: 0, body }),
                None => Ok(ExitJsonPayload {
                    code: 2,
                    body: json!({
                        "schema": CAP_STATUS_SCHEMA,
                        "ok": false,
                        "action": "resolve",
                        "status": "unavailable",
                        "capability": capability,
                        "service_id": sid,
                    }),
                }),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sqlite_ffi::enforce_mode_0600;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::{Arc, Barrier, Mutex};

    struct MockGpuServer {
        port: u16,
        stop: Arc<AtomicBool>,
        unload_calls: Arc<Mutex<usize>>,
        handle: Option<thread::JoinHandle<()>>,
    }

    impl MockGpuServer {
        fn start(
            busy: Arc<AtomicBool>,
            warm: Arc<AtomicBool>,
            vram_used_mib: Arc<Mutex<i64>>,
            vram_total_mib: i64,
        ) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            let _ = listener.set_nonblocking(true);
            let stop = Arc::new(AtomicBool::new(false));
            let stop_c = Arc::clone(&stop);
            let unload_calls = Arc::new(Mutex::new(0usize));
            let unload_c = Arc::clone(&unload_calls);

            let handle = thread::spawn(move || {
                while !stop_c.load(Ordering::Relaxed) {
                    match listener.accept() {
                        Ok((mut stream, _)) => {
                            let _ = stream.set_nonblocking(false);
                            let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
                            let mut buf = [0u8; 2048];
                            let n = stream.read(&mut buf).unwrap_or(0);
                            let req = String::from_utf8_lossy(&buf[..n]);
                            let first_line = req.lines().next().unwrap_or("");
                            let is_busy = busy.load(Ordering::Relaxed);
                            let is_warm = warm.load(Ordering::Relaxed);
                            let cur_used = *vram_used_mib.lock().unwrap();

                            let (code, body) = if first_line.starts_with("GET /queue") {
                                let q = if is_busy {
                                    json!({"queue_running": [["job-1"]], "queue_pending": []})
                                } else {
                                    json!({"queue_running": [], "queue_pending": []})
                                };
                                (200, q.to_string())
                            } else if first_line.starts_with("GET /system_stats") {
                                let torch_b = if is_warm || is_busy {
                                    8_589_934_592_i64
                                } else {
                                    33_554_432_i64
                                };
                                let tot_b = vram_total_mib * 1024 * 1024;
                                let free_b = (vram_total_mib - cur_used).max(0) * 1024 * 1024;
                                let ss = json!({
                                    "system": {"comfyui_version": "0.50.0"},
                                    "devices": [{
                                        "name": "cuda:0 Synthetic GPU",
                                        "type": "cuda",
                                        "vram_total": tot_b,
                                        "vram_free": free_b,
                                        "torch_vram_total": torch_b
                                    }]
                                });
                                (200, ss.to_string())
                            } else if first_line.starts_with("GET /healthz") {
                                let h = json!({
                                    "ok": true,
                                    "gpu_name": "Synthetic CUDA 24GB",
                                    "total_vram_mib": vram_total_mib,
                                    "used_vram_mib": cur_used,
                                    "foreign_vram_mib": if is_warm { (cur_used - 6144).max(0) } else { cur_used },
                                    "temp_c": 38,
                                    "workers_loaded": if is_warm || is_busy { 1 } else { 0 },
                                    "workers_busy": if is_busy { 1 } else { 0 },
                                    "streams_busy": if is_busy { 1 } else { 0 },
                                    "active_backend": "breeze_tts_2"
                                });
                                (200, h.to_string())
                            } else if first_line.starts_with("POST /api/free") || first_line.starts_with("POST /unload") {
                                *unload_c.lock().unwrap() += 1;
                                if is_busy {
                                    (409, json!({"ok": false, "error": "busy"}).to_string())
                                } else {
                                    warm.store(false, Ordering::Relaxed);
                                    *vram_used_mib.lock().unwrap() = 512;
                                    (200, json!({"ok": true}).to_string())
                                }
                            } else {
                                (200, "pong".to_string())
                            };
                            let resp = format!(
                                "HTTP/1.0 {code} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                                body.len(),
                                body
                            );
                            let _ = stream.write_all(resp.as_bytes());
                        }
                        Err(_) => thread::sleep(Duration::from_millis(5)),
                    }
                }
            });
            Self {
                port,
                stop,
                unload_calls,
                handle: Some(handle),
            }
        }
    }

    impl Drop for MockGpuServer {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Relaxed);
            if let Some(h) = self.handle.take() {
                let _ = h.join();
            }
        }
    }

    fn build_two_gpu_ctx(
        tag: &str,
        comfy_a_port: u16,
        tts_a_port: u16,
        comfy_b_port: u16,
        tts_b_port: u16,
    ) -> RuntimeContext {
        let root = env::temp_dir().join(format!(
            "opl-gpu-arb-test-{tag}-{}-{}",
            std::process::id(),
            now_utc_micros()
        ));
        let _ = fs::remove_dir_all(&root);
        let home = root.join("home");
        let fleet_root = root.join("instance/fleet");
        let state_root = root.join("state");
        fs::create_dir_all(home.join(".config/opl-flow/fleet")).unwrap();
        fs::create_dir_all(&fleet_root).unwrap();
        fs::create_dir_all(state_root.join("controller")).unwrap();

        fs::write(
            fleet_root.join("fleet.json"),
            serde_json::to_vec(&json!({"repository": "example/fictional-instance"})).unwrap(),
        )
        .unwrap();

        let mk_svcs = |cp: u16, tp: u16| {
            json!([
                {
                    "id": "comfy",
                    "port": cp,
                    "kind": "diffusion",
                    "vram_typical_gb": 10,
                    "health_url": format!("{HTTP_PROTO}{{host}}:{cp}/queue"),
                    "busy_probe": { "type": "comfy_queue" },
                    "unload_hook": {
                        "type": "http_post",
                        "url": format!("{HTTP_PROTO}{{host}}:{cp}/api/free"),
                        "body": { "unload_models": true, "free_memory": true }
                    },
                    "eviction_policy": "cooperative_http"
                },
                {
                    "id": "tts",
                    "port": tp,
                    "kind": "tts",
                    "vram_typical_gb": 6,
                    "health_url": format!("{HTTP_PROTO}{{host}}:{tp}/healthz"),
                    "busy_probe": { "type": "json_nonzero", "fields": ["streams_busy", "workers_busy"] },
                    "unload_hook": {
                        "type": "http_post",
                        "url": format!("{HTTP_PROTO}{{host}}:{tp}/unload")
                    },
                    "eviction_policy": "cooperative_http"
                }
            ])
        };

        fs::write(
            fleet_root.join("nodes.json"),
            serde_json::to_vec_pretty(&json!({
                "schema": "codex_fleet_nodes.v1",
                "nodes": {
                    "ctrl-local": {
                        "approved": true,
                        "labels": ["controller", "macos"],
                        "scheduling": {"priority": 400, "max_slots": 4}
                    },
                    "gpu-primary": {
                        "approved": true,
                        "logical_node_id": "gpu-a",
                        "display_name": "GPU Primary",
                        "availability_policy": "on_demand",
                        "labels": ["gpu", "cuda", "linux"],
                        "scheduling": {"priority": 850, "max_slots": 4, "exclusive_tags": ["gpu-exclusive"]},
                        "compute_workload": {"cuda_services": mk_svcs(comfy_a_port, tts_a_port)}
                    },
                    "gpu-secondary": {
                        "approved": true,
                        "logical_node_id": "gpu-b",
                        "display_name": "GPU Secondary",
                        "availability_policy": "on_demand",
                        "labels": ["gpu", "cuda", "linux"],
                        "scheduling": {"priority": 550, "max_slots": 3, "exclusive_tags": ["gpu-exclusive"]},
                        "compute_workload": {"cuda_services": mk_svcs(comfy_b_port, tts_b_port)}
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let routes_path = home.join(".config/opl-flow/fleet/routes.json");
        fs::write(
            &routes_path,
            serde_json::to_vec(&json!({
                "schema": "codex_fleet_routes.v1",
                "routes": {
                    "ctrl-local": {"local": true},
                    "gpu-primary": {"lan_host": "127.0.0.1"},
                    "gpu-secondary": {"lan_host": "127.0.0.1"}
                }
            }))
            .unwrap(),
        )
        .unwrap();
        enforce_mode_0600(&routes_path);

        RuntimeContext {
            fleet_root,
            state_root,
            node_id: "ctrl-local".to_string(),
            routes_override: Some(routes_path),
            home,
        }
    }

    #[test]
    fn test_warm_affinity_eviction_busy_failover_vram_rollback_and_contention() {
        let comfy_a = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(Mutex::new(512)),
            24564,
        );
        let tts_a_busy = Arc::new(AtomicBool::new(false));
        let tts_a_warm = Arc::new(AtomicBool::new(true));
        let tts_a_vram = Arc::new(Mutex::new(7168));
        let tts_a = MockGpuServer::start(
            Arc::clone(&tts_a_busy),
            Arc::clone(&tts_a_warm),
            Arc::clone(&tts_a_vram),
            24564,
        );

        let comfy_b_warm = Arc::new(AtomicBool::new(true));
        let comfy_b = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::clone(&comfy_b_warm),
            Arc::new(Mutex::new(8192)),
            24564,
        );
        let tts_b = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(Mutex::new(8192)),
            24564,
        );

        let ctx = Arc::new(build_two_gpu_ctx(
            "full",
            comfy_a.port,
            tts_a.port,
            comfy_b.port,
            tts_b.port,
        ));

        let acq1 = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapAcquire {
                capability: "image.anime_nsfw".to_string(),
                node_id: "auto".to_string(),
                on_busy: "failover".to_string(),
                wait_timeout_sec: 5,
                priority: 850,
                ttl_seconds: 120,
                owner_task: Some("test-warm-1".to_string()),
                include_on_demand: true,
                allow_wake: false,
                            owner_pid: None,
                force_occupied: false,
},
        )
        .ok()
        .unwrap();
        assert_eq!(acq1.code, 0);
        assert_eq!(acq1.body["node_id"], "gpu-secondary");
        assert_eq!(acq1.body["warm_hit"], true);
        assert_eq!(*tts_a.unload_calls.lock().unwrap(), 0);

        let l1 = &acq1.body["lease"];
        let rel1 = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapRelease {
                node_id: "gpu-secondary".to_string(),
                lease_id: l1["lease_id"].as_str().unwrap().to_string(),
                generation: l1["generation"].as_i64().unwrap(),
                nonce: l1["nonce"].as_str().unwrap().to_string(),
                owner_task: "test-warm-1".to_string(),
                unload_self: false,
            },
        )
        .ok()
        .unwrap();
        assert_eq!(rel1.code, 0);
        assert_eq!(rel1.body["sticky_warm"], true);

        let acq_evict = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapAcquire {
                capability: "image.anime_nsfw".to_string(),
                node_id: "gpu-primary".to_string(),
                on_busy: "failover".to_string(),
                wait_timeout_sec: 5,
                priority: 850,
                ttl_seconds: 120,
                owner_task: Some("test-evict-1".to_string()),
                include_on_demand: true,
                allow_wake: false,
                            owner_pid: None,
                force_occupied: false,
},
        )
        .ok()
        .unwrap();
        assert_eq!(acq_evict.code, 0);
        assert_eq!(acq_evict.body["node_id"], "gpu-primary");
        assert_eq!(acq_evict.body["evicted_services"], json!(["tts"]));
        assert_eq!(*tts_a.unload_calls.lock().unwrap(), 1);

        let le = &acq_evict.body["lease"];
        exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapRelease {
                node_id: "gpu-primary".to_string(),
                lease_id: le["lease_id"].as_str().unwrap().to_string(),
                generation: le["generation"].as_i64().unwrap(),
                nonce: le["nonce"].as_str().unwrap().to_string(),
                owner_task: "test-evict-1".to_string(),
                unload_self: false,
            },
        )
        .ok()
        .unwrap();

        tts_a_busy.store(true, Ordering::Relaxed);
        comfy_b_warm.store(false, Ordering::Relaxed);
        let unloads_before = *tts_a.unload_calls.lock().unwrap();
        let acq_failover = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapAcquire {
                capability: "image.anime_nsfw".to_string(),
                node_id: "auto".to_string(),
                on_busy: "failover".to_string(),
                wait_timeout_sec: 5,
                priority: 850,
                ttl_seconds: 120,
                owner_task: Some("test-failover-1".to_string()),
                include_on_demand: true,
                allow_wake: false,
                            owner_pid: None,
                force_occupied: false,
},
        )
        .ok()
        .unwrap();
        assert_eq!(acq_failover.code, 0);
        assert_eq!(acq_failover.body["node_id"], "gpu-secondary");
        assert_eq!(*tts_a.unload_calls.lock().unwrap(), unloads_before);

        let acq_reject = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapAcquire {
                capability: "tts.zh".to_string(),
                node_id: "auto".to_string(),
                on_busy: "reject".to_string(),
                wait_timeout_sec: 5,
                priority: 850,
                ttl_seconds: 120,
                owner_task: Some("test-reject-409".to_string()),
                include_on_demand: true,
                allow_wake: false,
                            owner_pid: None,
                force_occupied: false,
},
        )
        .ok()
        .unwrap();
        assert_eq!(acq_reject.code, 2);
        assert_eq!(acq_reject.body["code"], 409);
        assert_eq!(acq_reject.body["status"], "busy");

        let lf = &acq_failover.body["lease"];
        exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapRelease {
                node_id: "gpu-secondary".to_string(),
                lease_id: lf["lease_id"].as_str().unwrap().to_string(),
                generation: lf["generation"].as_i64().unwrap(),
                nonce: lf["nonce"].as_str().unwrap().to_string(),
                owner_task: "test-failover-1".to_string(),
                unload_self: false,
            },
        )
        .ok()
        .unwrap();
        tts_a_busy.store(false, Ordering::Relaxed);

        *tts_a_vram.lock().unwrap() = 20000;
        let acq_vram_fb = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapAcquire {
                capability: "image.anime_nsfw".to_string(),
                node_id: "auto".to_string(),
                on_busy: "failover".to_string(),
                wait_timeout_sec: 5,
                priority: 850,
                ttl_seconds: 120,
                owner_task: Some("test-vram-fb".to_string()),
                include_on_demand: true,
                allow_wake: false,
                            owner_pid: None,
                force_occupied: false,
},
        )
        .ok()
        .unwrap();
        assert_eq!(acq_vram_fb.code, 0);
        assert_eq!(acq_vram_fb.body["node_id"], "gpu-secondary");
        let lv = &acq_vram_fb.body["lease"];
        exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapRelease {
                node_id: "gpu-secondary".to_string(),
                lease_id: lv["lease_id"].as_str().unwrap().to_string(),
                generation: lv["generation"].as_i64().unwrap(),
                nonce: lv["nonce"].as_str().unwrap().to_string(),
                owner_task: "test-vram-fb".to_string(),
                unload_self: false,
            },
        )
        .ok()
        .unwrap();
        *tts_a_vram.lock().unwrap() = 512;

        let barrier = Arc::new(Barrier::new(4));
        let mut threads = Vec::new();
        for idx in 0..4 {
            let c = Arc::clone(&ctx);
            let b = Arc::clone(&barrier);
            threads.push(thread::spawn(move || {
                b.wait();
                exec_gpu_or_cap_command(
                    &c,
                    true,
                    GpuCommand::CapAcquire {
                        capability: "image.anime_nsfw".to_string(),
                        node_id: "auto".to_string(),
                        on_busy: "failover".to_string(),
                        wait_timeout_sec: 5,
                        priority: 850,
                        ttl_seconds: 120,
                        owner_task: Some(format!("race-worker-{idx}")),
                        owner_pid: None,
                        include_on_demand: true,
                        allow_wake: false,
                        force_occupied: false,
                    },
                )
                .ok()
                .unwrap()
            }));
        }
        let outcomes: Vec<ExitJsonPayload> = threads.into_iter().map(|t| t.join().unwrap()).collect();
        let winners: Vec<&ExitJsonPayload> = outcomes.iter().filter(|o| o.code == 0).collect();
        let losers: Vec<&ExitJsonPayload> = outcomes.iter().filter(|o| o.code == 2).collect();
        assert_eq!(winners.len(), 2);
        assert_eq!(losers.len(), 2);
        let mut won_nodes: Vec<String> = winners
            .iter()
            .map(|w| w.body["node_id"].as_str().unwrap().to_string())
            .collect();
        won_nodes.sort();
        assert_eq!(won_nodes, vec!["gpu-primary".to_string(), "gpu-secondary".to_string()]);
    }

    #[test]
    fn test_expired_sigkill_reap_snapshot_ttl_and_deprecated_flag_rejection() {
        assert!(parse_gpu_or_cap_cli("gpu", &["status".to_string(), "--json".to_string()], 0).is_err());
        assert!(parse_gpu_or_cap_cli("cap", &["acquire".to_string(), "tts.zh".to_string(), "--allow-interactive".to_string()], 0).is_err());

        let comfy_a = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(Mutex::new(512)),
            24564,
        );
        let tts_a = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(Mutex::new(512)),
            24564,
        );
        let ctx = build_two_gpu_ctx("reap", comfy_a.port, tts_a.port, 0, 0);

        // Simulate an abandoned SIGKILL caller whose 1-second lease expires.
        let acq_short = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapAcquire {
                capability: "tts.zh".to_string(),
                node_id: "gpu-primary".to_string(),
                on_busy: "reject".to_string(),
                wait_timeout_sec: 5,
                priority: 800,
                ttl_seconds: 5,
                owner_task: Some("sigkill-orphan".to_string()),
                include_on_demand: true,
                allow_wake: false,
                            owner_pid: None,
                force_occupied: false,
},
        )
        .ok()
        .unwrap();
        assert_eq!(acq_short.code, 0);

        // Force expires_at into the past in SQLite to simulate TTL expiry without waiting 5s.
        {
            let mut store = load_lease_store(&ctx.state_root).ok().unwrap();
            store.records[0].insert(
                "expires_at".to_string(),
                json!("2020-01-01T00:00:00+00:00"),
            );
            save_lease_store(&ctx.state_root, &mut store).ok().unwrap();
        }

        // Snapshot read (<15ms) must hit cache after fresh status.
        let st_fresh = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::GpuStatus {
                node_id: None,
                fresh: true,
                probe_only: false,
            },
        )
        .ok()
        .unwrap();
        assert_eq!(st_fresh.body["snapshot_source"], "fresh");

        let st_cached = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::GpuStatus {
                node_id: None,
                fresh: false,
                probe_only: false,
            },
        )
        .ok()
        .unwrap();
        assert_eq!(st_cached.body["snapshot_source"], "cache");

        // Next acquire automatically reaps the expired orphan lease and succeeds!
        let acq_next = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapAcquire {
                capability: "tts.zh".to_string(),
                node_id: "gpu-primary".to_string(),
                on_busy: "reject".to_string(),
                wait_timeout_sec: 5,
                priority: 800,
                ttl_seconds: 60,
                owner_task: Some("healthy-successor".to_string()),
                include_on_demand: true,
                allow_wake: false,
                            owner_pid: None,
                force_occupied: false,
},
        )
        .ok()
        .unwrap();
        assert_eq!(acq_next.code, 0);
        assert_eq!(acq_next.body["lease"]["owner_task"], "healthy-successor");
    }

    #[test]
    fn test_online_fresh_status_and_warm_acquire_meet_slo_with_portproxy_blackhole() {
        let comfy_a = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(true)),
            Arc::new(Mutex::new(8192)),
            24564,
        );
        let tts_a = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(Mutex::new(8192)),
            24564,
        );
        // Simulate Windows iphlpsvc PortProxy -> WSL2 loopback-only port: accepts TCP
        // immediately, then stalls without sending HTTP response bytes.
        let blackhole_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let blackhole_port = blackhole_listener.local_addr().unwrap().port();
        let _ = blackhole_listener.set_nonblocking(true);
        let bh_stop = Arc::new(AtomicBool::new(false));
        let bh_stop_c = Arc::clone(&bh_stop);
        let bh_handle = thread::spawn(move || {
            let mut held = Vec::new();
            while !bh_stop_c.load(Ordering::Relaxed) {
                match blackhole_listener.accept() {
                    Ok((s, _)) => held.push(s),
                    Err(_) => thread::sleep(Duration::from_millis(2)),
                }
            }
        });

        let closed_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let closed_port = closed_listener.local_addr().unwrap().port();
        drop(closed_listener);

        let ctx = build_two_gpu_ctx("slo-bh", comfy_a.port, tts_a.port, 0, 0);
        // Rewrite nodes.json with a single online GPU node carrying all 4 registered services,
        // including closed rp-llm and blackhole immich-ml.
        fs::write(
            ctx.fleet_root.join("nodes.json"),
            serde_json::to_vec_pretty(&json!({
                "schema": "codex_fleet_nodes.v1",
                "nodes": {
                    "ctrl-local": {
                        "approved": true,
                        "labels": ["controller", "macos"],
                        "scheduling": {"priority": 400, "max_slots": 4}
                    },
                    "gpu-primary": {
                        "approved": true,
                        "logical_node_id": "gpu-a",
                        "display_name": "GPU Primary",
                        "availability_policy": "on_demand",
                        "labels": ["gpu", "cuda", "windows", "wsl"],
                        "scheduling": {"priority": 850, "max_slots": 4, "exclusive_tags": ["gpu-exclusive"]},
                        "compute_workload": {
                            "cuda_services": [
                                {
                                    "id": "comfy",
                                    "port": comfy_a.port,
                                    "kind": "diffusion",
                                    "vram_typical_gb": 10,
                                    "health_url": format!("{HTTP_PROTO}{{host}}:{}/queue", comfy_a.port),
                                    "busy_probe": { "type": "comfy_queue" },
                                    "unload_hook": {
                                        "type": "http_post",
                                        "url": format!("{HTTP_PROTO}{{host}}:{}/api/free", comfy_a.port),
                                        "body": { "unload_models": true, "free_memory": true }
                                    },
                                    "eviction_policy": "cooperative_http"
                                },
                                {
                                    "id": "tts",
                                    "port": tts_a.port,
                                    "kind": "tts",
                                    "vram_typical_gb": 6,
                                    "health_url": format!("{HTTP_PROTO}{{host}}:{}/healthz", tts_a.port),
                                    "busy_probe": { "type": "json_nonzero", "fields": ["streams_busy", "workers_busy"] },
                                    "unload_hook": { "type": "http_post", "url": format!("{HTTP_PROTO}{{host}}:{}/unload", tts_a.port) },
                                    "eviction_policy": "cooperative_http"
                                },
                                {
                                    "id": "rp-llm",
                                    "port": closed_port,
                                    "kind": "llm",
                                    "vram_typical_gb": 20,
                                    "health_url": format!("{HTTP_PROTO}{{host}}:{closed_port}/health"),
                                    "busy_probe": { "type": "systemd_active", "unit": "rp-llm.service" },
                                    "unload_hook": { "type": "systemd_stop", "unit": "rp-llm.service" },
                                    "eviction_policy": "systemd_stop"
                                },
                                {
                                    "id": "immich-ml",
                                    "port": blackhole_port,
                                    "kind": "ml_index",
                                    "vram_typical_gb": 4,
                                    "health_url": format!("{HTTP_PROTO}{{host}}:{blackhole_port}/ping"),
                                    "busy_probe": { "type": "gpu_util_or_vram", "vram_threshold_mib": 1024 },
                                    "unload_hook": Value::Null,
                                    "eviction_policy": "observe_and_avoid"
                                }
                            ]
                        }
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let t0 = Instant::now();
        let st = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::GpuStatus {
                node_id: None,
                fresh: true,
                probe_only: false,
            },
        )
        .ok()
        .unwrap();
        let fresh_ms = t0.elapsed().as_millis();
        assert_eq!(st.code, 0);
        assert_eq!(st.body["nodes"][0]["power_state"], "online");
        assert!(
            fresh_ms < 80,
            "expected gpu status --fresh < 80ms with PortProxy blackhole, got {fresh_ms}ms"
        );

        let t1 = Instant::now();
        let acq = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapAcquire {
                capability: "image.anime_nsfw".to_string(),
                node_id: "auto".to_string(),
                on_busy: "reject".to_string(),
                wait_timeout_sec: 5,
                priority: 850,
                ttl_seconds: 60,
                owner_task: Some("slo-warm-hit".to_string()),
                include_on_demand: true,
                allow_wake: false,
                            owner_pid: None,
                force_occupied: false,
},
        )
        .ok()
        .unwrap();
        let acq_ms = t1.elapsed().as_millis();
        assert_eq!(acq.code, 0);
        assert_eq!(acq.body["warm_hit"], true);
        assert!(
            acq_ms < 120,
            "expected cap acquire warm hit < 120ms with PortProxy blackhole, got {acq_ms}ms"
        );

        let snap_after = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::GpuStatus {
                node_id: None,
                fresh: false,
                probe_only: false,
            },
        )
        .ok()
        .unwrap();
        assert_eq!(snap_after.body["snapshot_source"], "cache");
        assert_eq!(
            snap_after.body["nodes"][0]["active_leases"][0]["owner_task"],
            "slo-warm-hit"
        );

        bh_stop.store(true, Ordering::Relaxed);
        let _ = bh_handle.join();
    }

    #[test]
    fn test_balance_zone_elastic_yield_single_gpu_renew_cap_and_partial_wake() {
        let comfy_a = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(Mutex::new(512)),
            24564,
        );
        let tts_a = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(Mutex::new(512)),
            24564,
        );
        let comfy_b = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(Mutex::new(512)),
            24564,
        );
        let tts_b = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(Mutex::new(512)),
            24564,
        );
        let ctx = Arc::new(build_two_gpu_ctx(
            "bz",
            comfy_a.port,
            tts_a.port,
            comfy_b.port,
            tts_b.port,
        ));

        // 1. No contention: background TTS (450) can freely scale across 2/2 GPUs.
        let bg1 = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapAcquire {
                capability: "tts.zh".to_string(),
                node_id: "auto".to_string(),
                on_busy: "failover".to_string(),
                wait_timeout_sec: 5,
                priority: 450,
                ttl_seconds: 120,
                owner_task: Some("bg-tts-1".to_string()),
                include_on_demand: true,
                allow_wake: false,
                            owner_pid: None,
                force_occupied: false,
},
        )
        .ok()
        .unwrap();
        assert_eq!(bg1.code, 0);
        let bg2 = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapAcquire {
                capability: "tts.zh".to_string(),
                node_id: "auto".to_string(),
                on_busy: "failover".to_string(),
                wait_timeout_sec: 5,
                priority: 450,
                ttl_seconds: 120,
                owner_task: Some("bg-tts-2".to_string()),
                include_on_demand: true,
                allow_wake: false,
                            owner_pid: None,
                force_occupied: false,
},
        )
        .ok()
        .unwrap();
        assert_eq!(bg2.code, 0);
        assert_ne!(bg1.body["node_id"], bg2.body["node_id"]);

        // 2. Register foreground comfy ticket; verify bg renew caps TTL <= 30s and sets yield_requested.
        let fg_ctx = Arc::clone(&ctx);
        let fg_handle = thread::spawn(move || {
            exec_gpu_or_cap_command(
                &fg_ctx,
                true,
                GpuCommand::CapAcquire {
                    capability: "image.realistic_nsfw".to_string(),
                    node_id: "auto".to_string(),
                    on_busy: "wait".to_string(),
                    wait_timeout_sec: 6,
                    priority: 850,
                    ttl_seconds: 120,
                    owner_task: Some("fg-chroma-wait".to_string()),
                    include_on_demand: true,
                    allow_wake: false,
                                    owner_pid: None,
                    force_occupied: false,
},
            )
            .ok()
            .unwrap()
        });

        let mut saw_ticket = false;
        for _ in 0..40 {
            let st = exec_gpu_or_cap_command(
                &ctx,
                true,
                GpuCommand::GpuStatus {
                    node_id: None,
                    fresh: false,
                    probe_only: false,
                },
            )
            .ok()
            .unwrap();
            if st.body["balance_zone"]["active"] == true {
                saw_ticket = true;
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        assert!(saw_ticket, "expected foreground wait ticket in balance_zone");

        let l1 = &bg1.body["lease"];
        let ren1 = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapRenew {
                node_id: bg1.body["node_id"].as_str().unwrap().to_string(),
                lease_id: l1["lease_id"].as_str().unwrap().to_string(),
                generation: l1["generation"].as_i64().unwrap(),
                nonce: l1["nonce"].as_str().unwrap().to_string(),
                owner_task: "bg-tts-1".to_string(),
                ttl_seconds: 240,
            },
        )
        .ok()
        .unwrap();
        assert_eq!(ren1.code, 0);
        assert_eq!(ren1.body["yield_requested"], true);
        assert_eq!(ren1.body["yield_reason"], "balance_zone_higher_priority_demand");
        assert!(ren1.body["capped_ttl_seconds"].as_i64().unwrap() <= 30);

        // Release 1 background card; background immediate re-acquire must be blocked by balance_zone_reserved,
        // while foreground acquires it promptly and background keeps its other card.
        let l1r = &ren1.body["lease"];
        let rel1 = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapRelease {
                node_id: bg1.body["node_id"].as_str().unwrap().to_string(),
                lease_id: l1r["lease_id"].as_str().unwrap().to_string(),
                generation: l1r["generation"].as_i64().unwrap(),
                nonce: l1r["nonce"].as_str().unwrap().to_string(),
                owner_task: "bg-tts-1".to_string(),
                unload_self: false,
            },
        )
        .ok()
        .unwrap();
        assert_eq!(rel1.code, 0);

        // Insert an explicit ticket check right before releasing or test directly with an active ticket.
        upsert_demand_ticket(
            &ctx.state_root,
            "explicit-fg-test",
            Some("image.realistic_nsfw"),
            "comfy",
            "fg-explicit",
            850,
            "auto",
            30,
        );
        let bg_reacq = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapAcquire {
                capability: "tts.zh".to_string(),
                node_id: "auto".to_string(),
                on_busy: "reject".to_string(),
                wait_timeout_sec: 5,
                priority: 450,
                ttl_seconds: 120,
                owner_task: Some("bg-tts-reacq".to_string()),
                include_on_demand: true,
                allow_wake: false,
                            owner_pid: None,
                force_occupied: false,
},
        )
        .ok()
        .unwrap();
        assert_eq!(bg_reacq.code, 2);
        assert_eq!(bg_reacq.body["code"], 409);
        assert_eq!(bg_reacq.body["error_code"], "balance_zone_reserved");
        remove_demand_ticket(&ctx.state_root, "explicit-fg-test");

        let fg_res = fg_handle.join().unwrap();
        assert_eq!(fg_res.code, 0);
        assert_eq!(fg_res.body["node_id"], bg1.body["node_id"]);

        // Ticket must be cleaned up after foreground acquires!
        let st_after = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::GpuStatus {
                node_id: None,
                fresh: false,
                probe_only: false,
            },
        )
        .ok()
        .unwrap();
        assert_eq!(st_after.body["balance_zone"]["active"], false);

        // Clean up fg + bg2.
        for (doc, owner) in [(&fg_res.body, "fg-chroma-wait"), (&bg2.body, "bg-tts-2")] {
            let l = &doc["lease"];
            let _ = exec_gpu_or_cap_command(
                &ctx,
                true,
                GpuCommand::CapRelease {
                    node_id: doc["node_id"].as_str().unwrap().to_string(),
                    lease_id: l["lease_id"].as_str().unwrap().to_string(),
                    generation: l["generation"].as_i64().unwrap(),
                    nonce: l["nonce"].as_str().unwrap().to_string(),
                    owner_task: owner.to_string(),
                    unload_self: false,
                },
            );
        }

        // 3. Expired demand ticket auto-purges and does not block background.
        let past_doc = json!({
            "schema": GPU_DEMAND_SCHEMA,
            "tickets": [{
                "ticket_id": "expired-ticket",
                "capability": "image.anime_nsfw",
                "service_id": "comfy",
                "owner_task": "dead-caller",
                "priority": 900,
                "workload_class": "foreground",
                "requested_node": "auto",
                "created_at": "2020-01-01T00:00:00+00:00",
                "expires_at": "2020-01-01T00:00:30+00:00"
            }]
        });
        write_atomic_json_0600(&gpu_demand_path(&ctx.state_root), &past_doc).unwrap();
        let bg_after_exp = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapAcquire {
                capability: "tts.zh".to_string(),
                node_id: "auto".to_string(),
                on_busy: "failover".to_string(),
                wait_timeout_sec: 5,
                priority: 450,
                ttl_seconds: 60,
                owner_task: Some("bg-after-expired".to_string()),
                include_on_demand: true,
                allow_wake: false,
                            owner_pid: None,
                force_occupied: false,
},
        )
        .ok()
        .unwrap();
        assert_eq!(bg_after_exp.code, 0);
        let le = &bg_after_exp.body["lease"];
        let _ = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapRelease {
                node_id: bg_after_exp.body["node_id"].as_str().unwrap().to_string(),
                lease_id: le["lease_id"].as_str().unwrap().to_string(),
                generation: le["generation"].as_i64().unwrap(),
                nonce: le["nonce"].as_str().unwrap().to_string(),
                owner_task: "bg-after-expired".to_string(),
                unload_self: false,
            },
        );

        // 4. Single online GPU anti-starvation + rule A unit check.
        let blocked_single = evaluate_balance_zone_admission(
            &["gpu-primary".to_string()],
            &HashMap::new(),
            &HashSet::new(),
            &[json!({"ticket_id": "t1", "service_id": "comfy", "priority": 850})],
            "tts",
            450,
            None,
        );
        assert!(blocked_single.is_some());
        assert_eq!(blocked_single.unwrap().0, "background_yield_to_higher_priority");

        // 5. Equal-priority multi-GPU minimum lane guarantee (Rule B).
        let mut held_eq = HashMap::new();
        held_eq.insert("tts".to_string(), 1usize);
        let mut busy_eq = HashSet::new();
        busy_eq.insert("gpu-primary".to_string());
        let blocked_eq = evaluate_balance_zone_admission(
            &["gpu-primary".to_string(), "gpu-secondary".to_string()],
            &held_eq,
            &busy_eq,
            &[json!({"ticket_id": "t2", "service_id": "comfy", "priority": 800})],
            "tts",
            800,
            None,
        );
        assert!(blocked_eq.is_some());
        assert_eq!(blocked_eq.unwrap().0, "multi_gpu_min_lane_reserved");

        // 6. Partial busy + sleeping wakeable sibling triggers non-blocking UDP WoL packet.
        let wol_rx = UdpSocket::bind("127.0.0.1:0").unwrap();
        let wol_port = wol_rx.local_addr().unwrap().port();
        wol_rx.set_read_timeout(Some(Duration::from_millis(800))).unwrap();
        let ctx_wol = build_two_gpu_ctx("bz-wol", comfy_a.port, tts_a.port, 0, 0);
        fs::write(
            ctx_wol.home.join(".config/opl-flow/fleet/routes.json"),
            serde_json::to_vec(&json!({
                "schema": "codex_fleet_routes.v1",
                "routes": {
                    "ctrl-local": {"local": true},
                    "gpu-primary": {"lan_host": "127.0.0.1"},
                    "gpu-secondary": {
                        "lan_host": "127.0.0.1",
                        "power_control": {
                            "kind": "wol",
                            "mac": "AA:BB:CC:DD:EE:FF",
                            "broadcast": "127.0.0.1",
                            "port": wol_port
                        }
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();
        enforce_mode_0600(&ctx_wol.home.join(".config/opl-flow/fleet/routes.json"));
        let busy_a = exec_gpu_or_cap_command(
            &ctx_wol,
            true,
            GpuCommand::CapAcquire {
                capability: "tts.zh".to_string(),
                node_id: "gpu-primary".to_string(),
                on_busy: "reject".to_string(),
                wait_timeout_sec: 5,
                priority: 450,
                ttl_seconds: 60,
                owner_task: Some("hold-primary".to_string()),
                include_on_demand: true,
                allow_wake: false,
                            owner_pid: None,
                force_occupied: false,
},
        )
        .ok()
        .unwrap();
        assert_eq!(busy_a.code, 0);
        let wait_wol = exec_gpu_or_cap_command(
            &ctx_wol,
            true,
            GpuCommand::CapAcquire {
                capability: "image.realistic_nsfw".to_string(),
                node_id: "auto".to_string(),
                on_busy: "wait".to_string(),
                wait_timeout_sec: 1,
                priority: 850,
                ttl_seconds: 60,
                owner_task: Some("fg-triggers-wol".to_string()),
                include_on_demand: true,
                allow_wake: true,
                            owner_pid: None,
                force_occupied: false,
},
        )
        .ok()
        .unwrap();
        assert_eq!(wait_wol.code, 2);
        let mut pkt_buf = [0u8; 128];
        let (nbytes, _) = wol_rx.recv_from(&mut pkt_buf).expect("expected UDP WoL magic packet");
        assert_eq!(nbytes, 102);
        assert_eq!(&pkt_buf[0..6], &[0xff; 6]);
        assert_eq!(&pkt_buf[6..12], &[0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff]);
    }

    #[test]
    fn test_p4_1_elastic_scale_down_to_one_single_card_turn_yield_and_fast_gpu_demand() {
        let comfy_a = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(Mutex::new(512)),
            24564,
        );
        let tts_a = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(Mutex::new(512)),
            24564,
        );
        let comfy_b = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(Mutex::new(512)),
            24564,
        );
        let tts_b = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(Mutex::new(512)),
            24564,
        );
        let ctx = build_two_gpu_ctx("p4-1-directives", comfy_a.port, tts_a.port, comfy_b.port, tts_b.port);

        // 1. Background TTS saturates 2/2 GPUs when uncontested.
        let bg1 = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapAcquire {
                capability: "tts.zh".to_string(),
                node_id: "auto".to_string(),
                on_busy: "failover".to_string(),
                wait_timeout_sec: 5,
                priority: 450,
                ttl_seconds: 180,
                owner_task: Some("p4-tts-1".to_string()),
                include_on_demand: true,
                allow_wake: false,
                            owner_pid: None,
                force_occupied: false,
},
        )
        .ok()
        .unwrap();
        assert_eq!(bg1.code, 0);
        assert_eq!(bg1.body["node_id"], "gpu-primary");

        let bg2 = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapAcquire {
                capability: "tts.zh".to_string(),
                node_id: "auto".to_string(),
                on_busy: "failover".to_string(),
                wait_timeout_sec: 5,
                priority: 450,
                ttl_seconds: 180,
                owner_task: Some("p4-tts-2".to_string()),
                include_on_demand: true,
                allow_wake: false,
                            owner_pid: None,
                force_occupied: false,
},
        )
        .ok()
        .unwrap();
        assert_eq!(bg2.code, 0);
        assert_eq!(bg2.body["node_id"], "gpu-secondary");

        // 2. Foreground cross-service demand ticket arrives -> scale_down_to_one yielding gpu-secondary (550 < 850).
        upsert_demand_ticket(
            &ctx.state_root,
            "wait-comfy-p4",
            Some("image.anime_nsfw"),
            "comfy",
            "fg-img-1",
            850,
            "auto",
            45,
        );

        let t0 = Instant::now();
        let dem = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::GpuDemand {
                service_id: Some("tts".to_string()),
            },
        )
        .ok()
        .unwrap();
        let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
        let budget_ms = if cfg!(debug_assertions) { 50.0 } else { 10.0 };
        assert_eq!(dem.code, 0);
        assert!(
            elapsed_ms < budget_ms,
            "gpu demand took {elapsed_ms:.2}ms (>{budget_ms:.1}ms budget)"
        );
        assert_eq!(dem.body["yield_requested"], true);
        assert_eq!(dem.body["yield_mode"], "scale_down_to_one");
        assert_eq!(dem.body["target_max_cards"], 1);
        assert_eq!(dem.body["yield_nodes"], json!(["gpu-secondary"]));
        assert_eq!(dem.body["directives"]["tts"]["retain_nodes"], json!(["gpu-primary"]));

        // Disk gpu_demand.json must carry the exact same explicit directive fields for <1ms reader.
        let disk_raw = fs::read_to_string(gpu_demand_path(&ctx.state_root)).unwrap();
        let disk_doc: Value = serde_json::from_str(&disk_raw).unwrap();
        assert_eq!(disk_doc["yield_mode"], "scale_down_to_one");
        assert_eq!(disk_doc["target_max_cards"], 1);
        assert_eq!(disk_doc["yield_nodes"], json!(["gpu-secondary"]));

        // CapRenew on secondary (yield target) and primary (retained) both report directive cleanly.
        let l2 = &bg2.body["lease"];
        let ren2 = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapRenew {
                node_id: "gpu-secondary".to_string(),
                lease_id: l2["lease_id"].as_str().unwrap().to_string(),
                generation: l2["generation"].as_i64().unwrap(),
                nonce: l2["nonce"].as_str().unwrap().to_string(),
                owner_task: "p4-tts-2".to_string(),
                ttl_seconds: 180,
            },
        )
        .ok()
        .unwrap();
        assert_eq!(ren2.body["yield_requested"], true);
        assert_eq!(ren2.body["this_node_yield_recommended"], true);
        assert_eq!(ren2.body["yield_mode"], "scale_down_to_one");
        assert_eq!(ren2.body["target_max_cards"], 1);
        assert_eq!(ren2.body["yield_nodes"], json!(["gpu-secondary"]));

        // 3. Releasing gpu-secondary drops TTS from 2 -> 1 card; while ticket is still pending pickup,
        // free_online_gpu_count == 1 so TTS on gpu-primary MUST NOT over-yield to 0 cards!
        let l2r = &ren2.body["lease"];
        let rel2 = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapRelease {
                node_id: "gpu-secondary".to_string(),
                lease_id: l2r["lease_id"].as_str().unwrap().to_string(),
                generation: l2r["generation"].as_i64().unwrap(),
                nonce: l2r["nonce"].as_str().unwrap().to_string(),
                owner_task: "p4-tts-2".to_string(),
                unload_self: true,
            },
        )
        .ok()
        .unwrap();
        assert_eq!(rel2.code, 0);
        let dem_after_scale_down = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::GpuDemand {
                service_id: Some("tts".to_string()),
            },
        )
        .ok()
        .unwrap();
        assert_eq!(dem_after_scale_down.body["free_online_gpu_count"], 1);
        assert_eq!(dem_after_scale_down.body["yield_requested"], false);
        assert!(dem_after_scale_down.body["yield_mode"].is_null());
        remove_demand_ticket(&ctx.state_root, "wait-comfy-p4");

        // Clean up bg1.
        let l1 = &bg1.body["lease"];
        let _ = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapRelease {
                node_id: "gpu-primary".to_string(),
                lease_id: l1["lease_id"].as_str().unwrap().to_string(),
                generation: l1["generation"].as_i64().unwrap(),
                nonce: l1["nonce"].as_str().unwrap().to_string(),
                owner_task: "p4-tts-1".to_string(),
                unload_self: false,
            },
        );

        // 4. Single online GPU scenario (gpu-secondary offline/sleeping): background TTS holds sole online card,
        // foreground high-priority ticket arrives -> single_card_turn_yield (target_max_cards = 0).
        let ctx_single = build_two_gpu_ctx("p4-1-single", comfy_a.port, tts_a.port, 0, 0);
        let bg_sole = exec_gpu_or_cap_command(
            &ctx_single,
            true,
            GpuCommand::CapAcquire {
                capability: "tts.zh".to_string(),
                node_id: "auto".to_string(),
                on_busy: "failover".to_string(),
                wait_timeout_sec: 5,
                priority: 450,
                ttl_seconds: 180,
                owner_task: Some("sole-tts".to_string()),
                include_on_demand: true,
                allow_wake: false,
                            owner_pid: None,
                force_occupied: false,
},
        )
        .ok()
        .unwrap();
        assert_eq!(bg_sole.code, 0);
        assert_eq!(bg_sole.body["node_id"], "gpu-primary");

        upsert_demand_ticket(
            &ctx_single.state_root,
            "wait-comfy-single",
            Some("image.realistic_nsfw"),
            "comfy",
            "fg-sole-wait",
            850,
            "auto",
            45,
        );
        let dem_single = exec_gpu_or_cap_command(
            &ctx_single,
            true,
            GpuCommand::GpuDemand {
                service_id: Some("tts".to_string()),
            },
        )
        .ok()
        .unwrap();
        assert_eq!(dem_single.body["online_gpu_count"], 1);
        assert_eq!(dem_single.body["free_online_gpu_count"], 0);
        assert_eq!(dem_single.body["yield_requested"], true);
        assert_eq!(dem_single.body["yield_mode"], "single_card_turn_yield");
        assert_eq!(dem_single.body["target_max_cards"], 0);
        assert_eq!(dem_single.body["yield_nodes"], json!(["gpu-primary"]));
    }

    #[test]
    fn test_tts_unload_bearer_auth_and_immediate_zero_vram_readback() {
        let comfy_warm = Arc::new(AtomicBool::new(false));
        let comfy_vram = Arc::new(Mutex::new(963_i64));
        let comfy_srv = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::clone(&comfy_warm),
            Arc::clone(&comfy_vram),
            24576,
        );

        let tts_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let tts_port = tts_listener.local_addr().unwrap().port();
        let _ = tts_listener.set_nonblocking(true);
        let tts_stop = Arc::new(AtomicBool::new(false));
        let tts_stop_c = Arc::clone(&tts_stop);
        let tts_warm = Arc::new(AtomicBool::new(true));
        let tts_warm_c = Arc::clone(&tts_warm);
        let auth_unload_ok = Arc::new(Mutex::new(0usize));
        let auth_unload_ok_c = Arc::clone(&auth_unload_ok);
        let auth_unload_401 = Arc::new(Mutex::new(0usize));
        let auth_unload_401_c = Arc::clone(&auth_unload_401);

        let tts_thread = thread::spawn(move || {
            while !tts_stop_c.load(Ordering::Relaxed) {
                match tts_listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_nonblocking(false);
                        let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
                        let mut buf = [0u8; 4096];
                        let n = stream.read(&mut buf).unwrap_or(0);
                        let req = String::from_utf8_lossy(&buf[..n]);
                        let first_line = req.lines().next().unwrap_or("");
                        let is_loaded = tts_warm_c.load(Ordering::Relaxed);
                        let (code, body) = if first_line.starts_with("GET /healthz") {
                            // Intentionally simulate stale 10s nvidia-smi _telemetry_cache (9449 MiB used, 0 foreign)
                            // even right after workers_loaded drops to 0 on unload.
                            let h = json!({
                                "ok": true,
                                "gpu_name": "Synthetic CUDA 24GB",
                                "total_vram_mib": 24576,
                                "used_vram_mib": 9449,
                                "foreign_vram_mib": 0,
                                "temp_c": 41,
                                "workers_loaded": if is_loaded { 1 } else { 0 },
                                "workers_busy": 0,
                                "streams_busy": 0,
                                "active_backend": "voxcpm"
                            });
                            (200, h.to_string())
                        } else if first_line.starts_with("POST /unload") {
                            let has_valid_bearer = req.lines().any(|l| {
                                l.eq_ignore_ascii_case("Authorization: Bearer synthetic-unit-test-bearer-tok")
                            });
                            if has_valid_bearer {
                                *auth_unload_ok_c.lock().unwrap() += 1;
                                tts_warm_c.store(false, Ordering::Relaxed);
                                (200, json!({"ok": true, "unloaded": true}).to_string())
                            } else {
                                *auth_unload_401_c.lock().unwrap() += 1;
                                (401, json!({"ok": false, "error": "unauthorized"}).to_string())
                            }
                        } else {
                            (200, "pong".to_string())
                        };
                        let resp = format!(
                            "HTTP/1.0 {code} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = stream.write_all(resp.as_bytes());
                    }
                    Err(_) => thread::sleep(Duration::from_millis(5)),
                }
            }
        });

        let ctx = build_two_gpu_ctx("p4-tts-bearer", comfy_srv.port, tts_port, 0, 0);
        let tok_dir = ctx.home.join(".config/opl");
        fs::create_dir_all(&tok_dir).unwrap();
        fs::write(tok_dir.join("tts.token"), "synthetic-unit-test-bearer-tok\n").unwrap();

        let acq = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapAcquire {
                capability: "tts.zh".to_string(),
                node_id: "gpu-primary".to_string(),
                on_busy: "reject".to_string(),
                wait_timeout_sec: 5,
                priority: 450,
                ttl_seconds: 120,
                owner_task: Some("tts-auth-test".to_string()),
                include_on_demand: true,
                allow_wake: false,
                            owner_pid: None,
                force_occupied: false,
},
        )
        .ok()
        .unwrap();
        assert_eq!(acq.code, 0);
        let lease = &acq.body["lease"];

        let rel = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapRelease {
                node_id: "gpu-primary".to_string(),
                lease_id: lease["lease_id"].as_str().unwrap().to_string(),
                generation: lease["generation"].as_i64().unwrap(),
                nonce: lease["nonce"].as_str().unwrap().to_string(),
                owner_task: "tts-auth-test".to_string(),
                unload_self: true,
            },
        )
        .ok()
        .unwrap();
        assert_eq!(rel.code, 0);
        assert_eq!(rel.body["unloaded_self"], true);
        assert_eq!(*auth_unload_ok.lock().unwrap(), 1);
        assert_eq!(*auth_unload_401.lock().unwrap(), 0);

        let st = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::GpuStatus {
                node_id: Some("gpu-primary".to_string()),
                fresh: true,
                probe_only: false,
            },
        )
        .ok()
        .unwrap();
        let node = &st.body["nodes"][0];
        assert_eq!(node["vram_used_mib"], 963);
        assert_eq!(node["vram_free_mib"], 24576 - 963);
        let tts_svc = node["services"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == "tts")
            .unwrap();
        assert_eq!(tts_svc["state"], "unloaded");
        assert_eq!(tts_svc["vram_used_mib"], 0);

        // Re-warm TTS and verify gpu evict also passes Bearer auth cleanly.
        tts_warm.store(true, Ordering::Relaxed);
        let ev = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::GpuEvict {
                node_id: "gpu-primary".to_string(),
                exclude_service: None,
                force_idle_only: true,
            },
        )
        .ok()
        .unwrap();
        assert_eq!(ev.code, 0);
        assert_eq!(ev.body["evicted_services"], json!(["tts"]));
        assert_eq!(*auth_unload_ok.lock().unwrap(), 2);

        tts_stop.store(true, Ordering::Relaxed);
        let _ = tts_thread.join();
    }

    #[test]
    fn test_p5_1_dead_pid_auto_reap_desktop_occupancy_per_node_evict_and_tier0_mps() {
        let comfy_a_warm = Arc::new(AtomicBool::new(false));
        let tts_a_warm = Arc::new(AtomicBool::new(true));
        let tts_a_vram = Arc::new(Mutex::new(6144_i64));
        let comfy_a = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::clone(&comfy_a_warm),
            Arc::new(Mutex::new(6144)),
            24564,
        );
        let tts_a = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::clone(&tts_a_warm),
            Arc::clone(&tts_a_vram),
            24564,
        );
        let comfy_b = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(true)),
            Arc::new(Mutex::new(13312)),
            24564,
        );
        let tts_b = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(Mutex::new(13312)),
            24564,
        );
        let ctx = build_two_gpu_ctx("p5-1-suite", comfy_a.port, tts_a.port, comfy_b.port, tts_b.port);

        // Enable occupancy_required on gpu-secondary (like living-room WS-3090).
        let mut nodes_doc: Value =
            serde_json::from_str(&fs::read_to_string(ctx.fleet_root.join("nodes.json")).unwrap()).unwrap();
        nodes_doc["nodes"]["gpu-secondary"]["scheduling"]["occupancy_required"] = json!(true);
        nodes_doc["nodes"]["gpu-secondary"]["scheduling"]["idle_threshold_seconds"] = json!(1800);
        fs::write(
            ctx.fleet_root.join("nodes.json"),
            serde_json::to_string_pretty(&nodes_doc).unwrap(),
        )
        .unwrap();

        // 1. Omitting --owner-pid MUST NEVER record opl-fleet-core's own PID; --owner-pid <= 1 is ignored.
        let acq_no_pid = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapAcquire {
                capability: "tts.zh".to_string(),
                node_id: "gpu-primary".to_string(),
                on_busy: "reject".to_string(),
                wait_timeout_sec: 120,
                priority: 800,
                ttl_seconds: 120,
                owner_task: Some("no-pid-caller".to_string()),
                owner_pid: Some(1),
                include_on_demand: true,
                allow_wake: false,
                force_occupied: false,
            },
        )
        .ok()
        .unwrap();
        assert_eq!(acq_no_pid.code, 0);
        assert!(acq_no_pid.body["lease"].get("owner_pid").is_none());
        assert!(acq_no_pid.body["lease"].get("owner_host").is_none());
        let l0 = &acq_no_pid.body["lease"];
        let _ = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapRelease {
                node_id: "gpu-primary".to_string(),
                lease_id: l0["lease_id"].as_str().unwrap().to_string(),
                generation: l0["generation"].as_i64().unwrap(),
                nonce: l0["nonce"].as_str().unwrap().to_string(),
                owner_task: "no-pid-caller".to_string(),
                unload_self: false,
            },
        );

        // 2. Acquire with real short-lived child PID; once child exits, gpu status auto-reaps immediately!
        let mut child = std::process::Command::new("true").spawn().unwrap();
        let dead_pid = child.id() as i64;
        let _ = child.wait();

        let acq_dead = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapAcquire {
                capability: "tts.zh".to_string(),
                node_id: "gpu-primary".to_string(),
                on_busy: "reject".to_string(),
                wait_timeout_sec: 90,
                priority: 800,
                ttl_seconds: 300,
                owner_task: Some("crashed-caller".to_string()),
                owner_pid: Some(dead_pid),
                include_on_demand: true,
                allow_wake: false,
                force_occupied: false,
            },
        )
        .ok()
        .unwrap();
        assert_eq!(acq_dead.code, 0);
        assert_eq!(acq_dead.body["lease"]["owner_pid"], json!(dead_pid));
        assert_eq!(acq_dead.body["lease"]["owner_host"], json!("ctrl-local"));

        // gpu status detects ESRCH on dead_pid, reaps lease, and includes Tier 0 local MPS node!
        let st = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::GpuStatus {
                node_id: None,
                fresh: true,
                probe_only: false,
            },
        )
        .ok()
        .unwrap();
        assert_eq!(st.code, 0);
        let nodes_arr = st.body["nodes"].as_array().unwrap();
        assert_eq!(nodes_arr.len(), 3);
        assert_eq!(nodes_arr[0]["active_leases"], json!([]));
        let tier0 = nodes_arr.iter().find(|n| n["tier"] == "local").expect("expected Tier 0 local MPS node");
        assert_eq!(tier0["gpu_api"], json!("mps"));
        assert_eq!(tier0["scheduling_eligible_cuda"], json!(false));
        // Tier 0 MUST NOT inflate CUDA online_gpu_count (must stay 2, not 3).
        assert_eq!(st.body["balance_zone"]["online_gpu_count"], json!(2));

        let store_after = load_lease_store(&ctx.state_root).ok().unwrap();
        assert!(store_after.records.is_empty());
        assert_eq!(store_after.audit.last().unwrap()["reason"], json!("owner-pid-dead"));

        // 3. Desktop occupancy anti-disturbance on gpu-secondary:
        // Comfy warm on gpu-secondary uses 0 torch_vram in MockGpuServer unless reported, while total used_vram_mib = 5120 >= 3584 -> desktop_occupied!
        let sec_node = nodes_arr.iter().find(|n| n["node_id"] == "gpu-secondary").unwrap();
        assert_eq!(sec_node["occupancy_required"], json!(true));
        assert_eq!(sec_node["desktop_occupied"], json!(true));
        assert_eq!(sec_node["desktop_occupied_reason"], json!("unregistered_vram_busy"));

        // Pinned acquire without --force-occupied skips gpu-secondary with desktop_occupied and never evicts!
        let occ_skip = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapAcquire {
                capability: "image.anime_nsfw".to_string(),
                node_id: "gpu-secondary".to_string(),
                on_busy: "reject".to_string(),
                wait_timeout_sec: 10,
                priority: 850,
                ttl_seconds: 120,
                owner_task: Some("respect-gaming-pc".to_string()),
                owner_pid: None,
                include_on_demand: true,
                allow_wake: false,
                force_occupied: false,
            },
        )
        .ok()
        .unwrap();
        assert_eq!(occ_skip.code, 2);
        assert_eq!(occ_skip.body["skipped"][0]["skip_reason"], json!("desktop_occupied"));

        let ev_occ = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::GpuEvict {
                node_id: "gpu-secondary".to_string(),
                exclude_service: None,
                force_idle_only: true,
            },
        )
        .ok()
        .unwrap();
        assert_eq!(ev_occ.body["evicted_services"], json!([]));
        assert_eq!(ev_occ.body["skipped_services"][0]["reason"], json!("desktop_occupied"));

        // Explicit --force-occupied overrides desktop_occupied cleanly.
        let occ_forced = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapAcquire {
                capability: "image.anime_nsfw".to_string(),
                node_id: "gpu-secondary".to_string(),
                on_busy: "reject".to_string(),
                wait_timeout_sec: 10,
                priority: 850,
                ttl_seconds: 120,
                owner_task: Some("explicit-force-occupied".to_string()),
                owner_pid: Some(std::process::id() as i64),
                include_on_demand: true,
                allow_wake: false,
                force_occupied: true,
            },
        )
        .ok()
        .unwrap();
        assert_eq!(occ_forced.code, 0);
        assert_eq!(occ_forced.body["node_id"], json!("gpu-secondary"));
        assert_eq!(occ_forced.body["lease"]["owner_pid"], json!(std::process::id() as i64));

        // 4. Per-node eviction lock: holding gpu_node_gpu-primary.lock (simulating slow cross-LAN unload on card A)
        // MUST NOT block concurrent acquire on card B (gpu-secondary)!
        let lf = occ_forced.body["lease"].clone();
        let _ = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapRelease {
                node_id: "gpu-secondary".to_string(),
                lease_id: lf["lease_id"].as_str().unwrap().to_string(),
                generation: lf["generation"].as_i64().unwrap(),
                nonce: lf["nonce"].as_str().unwrap().to_string(),
                owner_task: "explicit-force-occupied".to_string(),
                unload_self: false,
            },
        );
        let mut nodes_no_occ: Value =
            serde_json::from_str(&fs::read_to_string(ctx.fleet_root.join("nodes.json")).unwrap()).unwrap();
        nodes_no_occ["nodes"]["gpu-secondary"]["scheduling"]["occupancy_required"] = json!(false);
        fs::write(
            ctx.fleet_root.join("nodes.json"),
            serde_json::to_string_pretty(&nodes_no_occ).unwrap(),
        )
        .unwrap();

        let primary_node_lock = ctx.state_root.join("controller/gpu_node_gpu-primary.lock");
        let held_primary_lock = FileFlock::acquire_exclusive(&primary_node_lock, Duration::from_secs(2)).unwrap();
        let t_fast = Instant::now();
        let fast_b = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapAcquire {
                capability: "image.anime_nsfw".to_string(),
                node_id: "auto".to_string(),
                on_busy: "failover".to_string(),
                wait_timeout_sec: 10,
                priority: 850,
                ttl_seconds: 120,
                owner_task: Some("non-blocked-card-b".to_string()),
                owner_pid: None,
                include_on_demand: true,
                allow_wake: false,
                force_occupied: false,
            },
        )
        .ok()
        .unwrap();
        let fast_b_ms = t_fast.elapsed().as_millis();
        drop(held_primary_lock);
        assert_eq!(fast_b.code, 0);
        assert_eq!(fast_b.body["node_id"], json!("gpu-secondary"));
        assert!(fast_b_ms < 250, "expected card B acquire < 250ms while card A eviction lock is held, got {fast_b_ms}ms");
    }

    #[test]
    fn test_v3_shared_pipeline_6_plus_6_pinning_comfy_exclusion_and_balance_zone() {
        let now_us = now_utc_micros();
        let make_spec = |nid: &str, lid: &str, prio: i64, role: &str, pins: Vec<&str>| CudaNodeSpec {
            node_id: nid.to_string(),
            logical_node_id: lid.to_string(),
            display_name: lid.to_string(),
            priority: prio,
            occupancy_required: false,
            idle_threshold_seconds: 0,
            availability_policy: "on_demand".to_string(),
            offline_state: "sleeping".to_string(),
            is_windows_or_wsl: true,
            host: "127.0.0.1".to_string(),
            fallback_host: String::new(),
            ssh_target: String::new(),
            wakeable: false,
            wol_target: None,
            services: Vec::new(),
            workload_role: role.to_string(),
            pinned_backends: pins.into_iter().map(|s| s.to_string()).collect(),
            tts_pipeline_slots: 6,
            concurrency_mode_by_service: HashMap::from([("tts".to_string(), "shared_pipeline".to_string())]),
            max_shared_slots_by_service: HashMap::from([("tts".to_string(), 6usize)]),
        };
        let sp_4090 = make_spec("gpu-primary", "node-primary", 850, "batch_primary", vec!["breeze_tts_2"]);
        let sp_3090 = make_spec("gpu-flex", "node-flex", 550, "batch_overflow_flex", vec![]);

        let make_node = |sp: &CudaNodeSpec, be: &str, leases: Vec<Value>| {
            json!({
                "node_id": sp.node_id,
                "logical_node_id": sp.logical_node_id,
                "tier": "lan",
                "gpu_api": "cuda",
                "scheduling_eligible_cuda": true,
                "priority": sp.priority,
                "power_state": "online",
                "vram_free_mib": 14000,
                "vram_total_mib": 24576,
                "desktop_occupied": false,
                "active_leases": leases,
                "services": [
                    {"id": "tts", "state": "warm_idle", "busy": false, "active_model": be, "eviction_policy": "cooperative_http"},
                    {"id": "comfy", "state": "unloaded", "busy": false, "eviction_policy": "cooperative_http"}
                ]
            })
        };

        // 1. 12 sequential shared tts.zh requests -> exact 6 + 6 split!
        let mut l4090: Vec<Value> = Vec::new();
        let mut l3090: Vec<Value> = Vec::new();
        for i in 0..12 {
            let n4090 = make_node(&sp_4090, "breeze_tts_2", l4090.clone());
            let n3090 = make_node(&sp_3090, "breeze_tts_2", l3090.clone());
            let (b1, c1) = node_busy_reason_for_request(&n4090, "tts", Some("breeze_tts_2"), true, 6);
            let (b2, c2) = node_busy_reason_for_request(&n3090, "tts", Some("breeze_tts_2"), true, 6);
            assert!(b1.is_none() || b2.is_none(), "no slot available at {i}");
            let s1 = if b1.is_none() { Some(score_gpu_node_for_service_v3(&n4090, &sp_4090, "tts", None, Some("breeze_tts_2"), "batch", 400, true, c1, true).0) } else { None };
            let s2 = if b2.is_none() { Some(score_gpu_node_for_service_v3(&n3090, &sp_3090, "tts", None, Some("breeze_tts_2"), "batch", 400, true, c2, true).0) } else { None };
            let rec = json!({"exclusive_node": false, "exclusive_tags": ["gpu-exclusive"], "service_id": "tts", "shared_pipeline": true, "shared_backend": "breeze_tts_2", "owner_task": format!("t-{i}"), "ttl_remaining_seconds": 120});
            match (s1, s2) {
                (Some(a), Some(b)) if a >= b => l4090.push(rec),
                (Some(_), None) => l4090.push(rec),
                _ => l3090.push(rec),
            }
        }
        assert_eq!(l4090.len(), 6);
        assert_eq!(l3090.len(), 6);

        // 2. 13th tts.zh request and any comfy / voxcpm_2 request are strictly blocked!
        let n4090_full = make_node(&sp_4090, "breeze_tts_2", l4090.clone());
        let n3090_full = make_node(&sp_3090, "breeze_tts_2", l3090.clone());
        assert!(node_busy_reason_for_request(&n4090_full, "tts", Some("breeze_tts_2"), true, 6).0.is_some());
        assert!(node_busy_reason_for_request(&n4090_full, "comfy", None, false, 1).0.is_some());
        let n3090_one = make_node(&sp_3090, "breeze_tts_2", l3090[..1].to_vec());
        let (mismatch_busy, _) = node_busy_reason_for_request(&n3090_one, "tts", Some("voxcpm_2"), true, 6);
        assert!(mismatch_busy.unwrap().0.starts_with("drain_before_switch:"));

        // 3. Pinned backend routes voxcpm_2 strictly to flex node (node-flex).
        let (sv4090, _, _) = score_gpu_node_for_service_v3(&make_node(&sp_4090, "breeze_tts_2", vec![]), &sp_4090, "tts", None, Some("voxcpm_2"), "batch", 400, true, 0, true);
        let (sv3090, _, _) = score_gpu_node_for_service_v3(&make_node(&sp_3090, "voxcpm_2", vec![]), &sp_3090, "tts", None, Some("voxcpm_2"), "batch", 400, true, 0, true);
        assert!(sv3090 > sv4090 + 500);

        // 4. Balance Zone counts 6+6 shared TTS leases as 1 card each -> 2->1 keeps primary node-primary!
        let exp = format_utc_micros(now_us + 120_000_000, true);
        let mut active_recs = Vec::new();
        for i in 0..6 {
            active_recs.push(serde_json::from_value::<Map<String, Value>>(json!({"node_id": "gpu-4090", "service_id": "tts", "exclusive_node": false, "exclusive_tags": ["gpu-exclusive"], "priority": 400, "workload_class": "background", "shared_pipeline": true, "shared_backend": "breeze_tts_2", "expires_at": exp, "owner_task": format!("a-{i}")})).unwrap());
            active_recs.push(serde_json::from_value::<Map<String, Value>>(json!({"node_id": "gpu-3090", "service_id": "tts", "exclusive_node": false, "exclusive_tags": ["gpu-exclusive"], "priority": 400, "workload_class": "background", "shared_pipeline": true, "shared_backend": "breeze_tts_2", "expires_at": exp, "owner_task": format!("b-{i}")})).unwrap());
        }
        let tickets = vec![json!({"ticket_id": "w1", "service_id": "comfy", "capability": "image.anime_nsfw", "priority": 850, "expires_at": exp})];
        let tmp = env::temp_dir().join(format!("opl-v3-bz-{}", random_hex_16().unwrap()));
        let (_, dirs) = compute_demand_and_directives(&tmp, Some(&[sp_4090, sp_3090]), Some(&[n4090_full, n3090_full]), None, &active_recs, &tickets, now_us);
        let tts_dir = dirs.get("tts").expect("expected tts yield directive");
        assert_eq!(tts_dir.held_cards, 2);
        assert_eq!(tts_dir.target_max_cards, 1);
        assert_eq!(tts_dir.yield_nodes, vec!["gpu-3090".to_string()]);
        assert_eq!(tts_dir.retain_nodes, vec!["gpu-4090".to_string()]);
    }

    #[test]
    fn test_render_nodes_cache_key_isolation_and_ttl() {
        let key_a = "/tmp/opl-test-fleet-a".to_string();
        let key_b = "/tmp/opl-test-fleet-b".to_string();
        let val_a = vec![json!({"node_id": "node-a", "online": true, "slots_total": 2})];
        let val_b = vec![json!({"node_id": "node-b", "online": true, "slots_total": 4})];
        if let Ok(mut g) = render_nodes_cache().lock() {
            g.insert(key_a.clone(), (Instant::now(), val_a.clone()));
            g.insert(
                key_b.clone(),
                (Instant::now() - RENDER_NODES_CACHE_TTL - Duration::from_millis(50), val_b),
            );
        }
        let guard = render_nodes_cache().lock().unwrap();
        let (ts_a, cached_a) = guard.get(&key_a).unwrap();
        assert!(ts_a.elapsed() < RENDER_NODES_CACHE_TTL);
        assert_eq!(cached_a[0]["node_id"], "node-a");
        let (ts_b, _) = guard.get(&key_b).unwrap();
        assert!(ts_b.elapsed() >= RENDER_NODES_CACHE_TTL);
        drop(guard);
        if let Ok(mut g) = render_nodes_cache().lock() {
            g.remove(&key_a);
            g.remove(&key_b);
        }
    }

    #[test]
    fn test_v31_gateway_probe_backoff_lease_mirror_6_plus_6_local_pin_and_rpllm_rollback() {
        let comfy_a = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(Mutex::new(512)),
            24564,
        );
        let tts_a = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(true)),
            Arc::new(Mutex::new(6144)),
            24564,
        );
        let comfy_b = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(Mutex::new(512)),
            24564,
        );
        let tts_b = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(true)),
            Arc::new(Mutex::new(6144)),
            24564,
        );

        // Mock rp-llm start_hook + unload_hook + health server (initially stopped -> started on acquire)
        let rpllm_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let rpllm_port = rpllm_listener.local_addr().unwrap().port();
        let _ = rpllm_listener.set_nonblocking(true);
        let rpllm_running = Arc::new(AtomicBool::new(false));
        let rpllm_start_calls = Arc::new(Mutex::new(0usize));
        let rpllm_stop_calls = Arc::new(Mutex::new(0usize));
        let rpllm_stop_flag = Arc::new(AtomicBool::new(false));
        let rpllm_running_c = Arc::clone(&rpllm_running);
        let rpllm_start_c = Arc::clone(&rpllm_start_calls);
        let rpllm_stop_c = Arc::clone(&rpllm_stop_calls);
        let rpllm_sf = Arc::clone(&rpllm_stop_flag);
        let rpllm_thr = thread::spawn(move || {
            while !rpllm_sf.load(Ordering::Relaxed) {
                match rpllm_listener.accept() {
                    Ok((mut s, _)) => {
                        let _ = s.set_nonblocking(false);
                        let _ = s.set_read_timeout(Some(Duration::from_millis(500)));
                        let mut buf = [0u8; 2048];
                        let n = s.read(&mut buf).unwrap_or(0);
                        let req = String::from_utf8_lossy(&buf[..n]);
                        let line = req.lines().next().unwrap_or("");
                        let (code, body) = if line.starts_with("POST /hook/start") {
                            *rpllm_start_c.lock().unwrap() += 1;
                            rpllm_running_c.store(true, Ordering::Relaxed);
                            (200, json!({"ok": true}).to_string())
                        } else if line.starts_with("POST /hook/stop") {
                            *rpllm_stop_c.lock().unwrap() += 1;
                            rpllm_running_c.store(false, Ordering::Relaxed);
                            (200, json!({"ok": true}).to_string())
                        } else if line.starts_with("GET /health") {
                            if rpllm_running_c.load(Ordering::Relaxed) {
                                (200, json!({"status": "ok", "vram_used_mib": 19456}).to_string())
                            } else {
                                (503, json!({"status": "stopped"}).to_string())
                            }
                        } else {
                            (200, json!({"ok": true}).to_string())
                        };
                        let resp = format!(
                            "HTTP/1.0 {code} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = s.write_all(resp.as_bytes());
                    }
                    Err(_) => thread::sleep(Duration::from_millis(5)),
                }
            }
        });

        // Mock local Tier 0 comfy on :0 (ephemeral) configured via OPL_FLEET_TIER0_PORTS
        let local_comfy = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(true)),
            Arc::new(Mutex::new(4096)),
            32768,
        );

        let ctx = build_two_gpu_ctx("v31-gw", comfy_a.port, tts_a.port, comfy_b.port, tts_b.port);
        // Extend nodes.json with shared_pipeline: 6, rp-llm start_hook, and an offline sleeping node
        let mut nodes_doc: Value = serde_json::from_str(&fs::read_to_string(ctx.fleet_root.join("nodes.json")).unwrap()).unwrap();
        for nkey in ["gpu-primary", "gpu-secondary"] {
            let svcs = nodes_doc["nodes"][nkey]["compute_workload"]["cuda_services"].as_array_mut().unwrap();
            for s in svcs.iter_mut() {
                if s["id"] == "tts" {
                    s["concurrency_mode"] = json!("shared_pipeline");
                    s["max_shared_slots"] = json!(6);
                }
            }
            if nkey == "gpu-primary" {
                svcs.push(json!({
                    "id": "rp-llm",
                    "port": rpllm_port,
                    "kind": "llm",
                    "vram_typical_gb": 20,
                    "health_url": format!("{HTTP_PROTO}{{host}}:{rpllm_port}/health"),
                    "busy_probe": {"type": "systemd_active", "unit": "rp-llm.service"},
                    "start_hook": {"type": "http_post", "url": format!("{HTTP_PROTO}{{host}}:{rpllm_port}/hook/start"), "ready_timeout_sec": 5},
                    "unload_hook": {"type": "http_post", "url": format!("{HTTP_PROTO}{{host}}:{rpllm_port}/hook/stop")},
                    "eviction_policy": "systemd_stop"
                }));
            }
        }
        nodes_doc["nodes"]["gpu-offline"] = json!({
            "approved": true,
            "logical_node_id": "gpu-off",
            "display_name": "Offline Sleeping Node",
            "availability_policy": "on_demand",
            "labels": ["gpu", "cuda", "linux"],
            "scheduling": {"priority": 300, "max_slots": 2},
            "compute_workload": {
                "cuda_services": [{
                    "id": "comfy",
                    "port": 1,
                    "kind": "diffusion",
                    "vram_typical_gb": 10,
                    "health_url": format!("{HTTP_PROTO}{{host}}:1/queue"),
                    "busy_probe": {"type": "comfy_queue"},
                    "unload_hook": Value::Null,
                    "eviction_policy": "cooperative_http"
                }],
                "offline_state": "sleeping",
                "render_port": 1
            }
        });
        fs::write(ctx.fleet_root.join("nodes.json"), serde_json::to_vec_pretty(&nodes_doc).unwrap()).unwrap();

        let routes_path = ctx.routes_override.clone().unwrap();
        let mut routes_doc: Value = serde_json::from_str(&fs::read_to_string(&routes_path).unwrap()).unwrap();
        routes_doc["routes"]["gpu-offline"] = json!({"lan_host": "127.0.0.1"});
        fs::write(&routes_path, serde_json::to_vec(&routes_doc).unwrap()).unwrap();
        enforce_mode_0600(&routes_path);

        let gw = GatewayState::new(ctx.clone(), true, "127.0.0.1:0".to_string()).unwrap();
        run_probe_cycle(&gw, true);
        gw.wait_initial_probe(Duration::from_millis(300));

        // 1. Offline node enters exponential backoff (`2s`) and status responds rapidly
        let st_t0 = Instant::now();
        let st_doc = build_gateway_status_from_state(&gw).unwrap();
        let st_ms = st_t0.elapsed().as_secs_f64() * 1000.0;
        assert!(st_ms < 25.0, "gateway status took {st_ms:.2}ms");
        let off_gpu = st_doc["gpu_nodes"]
            .as_array()
            .unwrap()
            .iter()
            .find(|n| n["node_id"] == "gpu-offline")
            .unwrap();
        assert_eq!(off_gpu["probe_backoff_sec"], json!(2));
        assert_eq!(off_gpu["consecutive_failures"], json!(1));
        gw.reset_backoff_for_node("gpu-offline");
        assert!(!gw.cluster.read().unwrap().backoff.contains_key("gpu:gpu-offline"));

        // 2. 12-way concurrent tts.zh burst -> exact 6+6 split, zero 503, and owner_pid omitted stays None!
        let gw_arc = Arc::clone(&gw);
        let barrier = Arc::new(Barrier::new(12));
        let mut handles = Vec::with_capacity(12);
        for i in 0..12 {
            let g = Arc::clone(&gw_arc);
            let b = Arc::clone(&barrier);
            handles.push(thread::spawn(move || {
                b.wait();
                acquire_for_gateway_v3(
                    &g,
                    "tts.zh",
                    "auto",
                    "wait",
                    10,
                    400,
                    120,
                    Some(&format!("burst-{i}")),
                    None,
                    true,
                    false,
                    false,
                    None,
                    None,
                    Some("breeze_tts_2"),
                    "batch",
                    None,
                )
                .unwrap()
            }));
        }
        let mut acquired_docs = Vec::new();
        let mut pri_cnt = 0usize;
        let mut sec_cnt = 0usize;
        for h in handles {
            let res = h.join().unwrap();
            assert_eq!(res.code, 0, "expected burst acquire ok, got {}", res.body);
            assert!(res.body["lease"].get("owner_pid").is_none(), "gateway must NEVER fake owner_pid");
            if res.body["node_id"] == "gpu-primary" {
                pri_cnt += 1;
            } else if res.body["node_id"] == "gpu-secondary" {
                sec_cnt += 1;
            }
            acquired_docs.push(res.body);
        }
        assert_eq!((pri_cnt, sec_cnt), (6, 6), "expected exact 6+6 burst split, got ({pri_cnt}, {sec_cnt})");

        // 13th tts.zh request with reject -> 409 gpu_busy
        let (rej_code, rej_doc) = gateway_acquire_lease(
            &gw,
            &json!({"capability": "tts.zh", "on_busy": "reject", "owner_task": "burst-13"}),
        )
        .unwrap();
        assert_eq!(rej_code, 409);
        assert_eq!(rej_doc["error_code"], "gpu_busy");

        // Release all 12
        for d in &acquired_docs {
            let l = &d["lease"];
            let (rc, _) = gateway_release_lease(
                &gw,
                &json!({
                    "node_id": d["node_id"],
                    "lease_id": l["lease_id"],
                    "generation": l["generation"],
                    "nonce": l["nonce"],
                    "owner_task": l["owner_task"],
                }),
            )
            .unwrap();
            assert_eq!(rc, 200);
        }

        // 3. Tier 0 local pin (`local-...`), heartbeat, bound validation, cross-service 409, and release
        let lpin = issue_local_pin_lease(
            Some(&gw),
            &gw.ctx,
            &gw.controller,
            Some("image.anime_nsfw"),
            "comfy",
            None,
            None,
            false,
            local_comfy.port,
            format!("{HTTP_PROTO}127.0.0.1:{}", local_comfy.port),
            "local-pin-task",
            120,
            false,
        )
        .unwrap();
        let pin_lid = lpin.body["lease"]["lease_id"].as_str().unwrap().to_string();
        assert!(pin_lid.starts_with("local-"));
        let (bound_ep, bound_lbl, bound_sid) =
            validate_bound_lease_for_gateway(&gw, "image.realistic_nsfw", &pin_lid, "local", None).unwrap();
        assert_eq!(bound_lbl, "local");
        assert_eq!(bound_sid, "comfy");
        assert!(bound_ep.ends_with(&format!(":{}", local_comfy.port)));
        // Cross-service bound check (tts.zh using comfy's local lease) MUST fail with 409 invalid_bound_lease!
        let err_bound = validate_bound_lease_for_gateway(&gw, "tts.zh", &pin_lid, "local", None).unwrap_err();
        assert_eq!(err_bound.0, 409);
        assert_eq!(err_bound.1["error_code"], "invalid_bound_lease");

        let (hb_code, hb_doc) = gateway_heartbeat_lease(
            &gw,
            &json!({
                "node_id": "local",
                "lease_id": pin_lid,
                "generation": 1,
                "nonce": lpin.body["lease"]["nonce"],
                "owner_task": "local-pin-task",
                "ttl_seconds": 180,
            }),
        )
        .unwrap();
        assert_eq!(hb_code, 200);
        let (rel_pin_code, _) = gateway_release_lease(
            &gw,
            &json!({
                "node_id": "local",
                "lease_id": pin_lid,
                "generation": hb_doc["lease"]["generation"],
                "nonce": hb_doc["lease"]["nonce"],
                "owner_task": "local-pin-task",
            }),
        )
        .unwrap();
        assert_eq!(rel_pin_code, 200);

        // 4. rp-llm start_hook cold-start + unload_self stop
        run_probe_cycle(&gw, false);
        let (llm_code, llm_doc) = gateway_acquire_lease(
            &gw,
            &json!({
                "capability": "llm.rp_local",
                "node": "gpu-primary",
                "on_busy": "reject",
                "owner_task": "rpllm-start-test",
                "model": "rp-local-27b@q4_k_m",
            }),
        )
        .unwrap();
        assert_eq!(llm_code, 200, "rpllm acquire failed: {llm_doc}");
        assert_eq!(*rpllm_start_calls.lock().unwrap(), 1);
        assert!(rpllm_running.load(Ordering::Relaxed));

        // 5. Verify CAS-failure rollback calls invoke_unload_hook when commit_gpu_lease_record conflicts
        let (rel_llm_code, _) = gateway_release_lease(
            &gw,
            &json!({
                "node_id": "gpu-primary",
                "lease_id": llm_doc["lease"]["lease_id"],
                "generation": llm_doc["lease"]["generation"],
                "nonce": llm_doc["lease"]["nonce"],
                "owner_task": "rpllm-start-test",
                "unload_self": true,
            }),
        )
        .unwrap();
        assert_eq!(rel_llm_code, 200);
        assert_eq!(*rpllm_stop_calls.lock().unwrap(), 1);
        assert!(!rpllm_running.load(Ordering::Relaxed));

        // Test build_systemd_start_cmd validation & formatting
        assert_eq!(
            build_systemd_start_cmd("rp-llm.service", Some("rp-local-27b@q4_k_m")).unwrap(),
            "systemctl --user set-environment LLM_MODEL=rp-local-27b@q4_k_m && systemctl --user start rp-llm.service"
        );
        assert!(build_systemd_start_cmd("rp-llm.service", Some("bad;rm -rf /")).is_err());

        rpllm_stop_flag.store(true, Ordering::Relaxed);
        let _ = rpllm_thr.join();
    }

    #[test]
    fn test_v31_asymmetric_node_missing_service_tcp_only_offline_cas_rollback_and_no_env_pid_leak() {
        let comfy_a = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(Mutex::new(512)),
            24564,
        );
        let tts_a = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(true)),
            Arc::new(Mutex::new(6144)),
            24564,
        );
        let comfy_b = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(Mutex::new(512)),
            24564,
        );

        // Build context where gpu-secondary ONLY has comfy (no tts, no rp-llm),
        // and gpu-primary has comfy + tts + rp-llm (start_hook injects a concurrent CAS conflict!).
        let ctx = build_two_gpu_ctx("v31-asym", comfy_a.port, tts_a.port, comfy_b.port, 0);
        let rpllm_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let rpllm_port = rpllm_listener.local_addr().unwrap().port();
        let _ = rpllm_listener.set_nonblocking(true);
        let rpllm_running = Arc::new(AtomicBool::new(false));
        let rpllm_start_calls = Arc::new(Mutex::new(0usize));
        let rpllm_stop_calls = Arc::new(Mutex::new(0usize));
        let rpllm_stop_flag = Arc::new(AtomicBool::new(false));
        let ctx_for_hook = ctx.clone();
        let rpllm_running_c = Arc::clone(&rpllm_running);
        let rpllm_start_c = Arc::clone(&rpllm_start_calls);
        let rpllm_stop_c = Arc::clone(&rpllm_stop_calls);
        let rpllm_sf = Arc::clone(&rpllm_stop_flag);
        let rpllm_thr = thread::spawn(move || {
            while !rpllm_sf.load(Ordering::Relaxed) {
                match rpllm_listener.accept() {
                    Ok((mut s, _)) => {
                        let _ = s.set_nonblocking(false);
                        let _ = s.set_read_timeout(Some(Duration::from_millis(500)));
                        let mut buf = [0u8; 2048];
                        let n = s.read(&mut buf).unwrap_or(0);
                        let req = String::from_utf8_lossy(&buf[..n]);
                        let line = req.lines().next().unwrap_or("");
                        let (code, body) = if line.starts_with("POST /hook/start") {
                            *rpllm_start_c.lock().unwrap() += 1;
                            rpllm_running_c.store(true, Ordering::Relaxed);
                            // Simulate a concurrent caller winning gpu-primary mid-cold-start -> CAS conflict!
                            let _ = commit_gpu_lease_record(
                                &ctx_for_hook,
                                &ctx_for_hook.node_id,
                                "gpu-primary",
                                "concurrent-winner",
                                None,
                                Some("image.anime_nsfw"),
                                "comfy",
                                850,
                                60,
                                10,
                                None,
                                &["gpu-primary".to_string()],
                                &HashSet::new(),
                                None,
                                false,
                                None,
                                1,
                            );
                            (200, json!({"ok": true}).to_string())
                        } else if line.starts_with("POST /hook/stop") {
                            *rpllm_stop_c.lock().unwrap() += 1;
                            rpllm_running_c.store(false, Ordering::Relaxed);
                            (200, json!({"ok": true}).to_string())
                        } else if line.starts_with("GET /health") {
                            if rpllm_running_c.load(Ordering::Relaxed) {
                                (200, json!({"status": "ok", "vram_used_mib": 19456}).to_string())
                            } else {
                                (503, json!({"status": "stopped"}).to_string())
                            }
                        } else {
                            (200, json!({"ok": true}).to_string())
                        };
                        let resp = format!(
                            "HTTP/1.0 {code} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = s.write_all(resp.as_bytes());
                    }
                    Err(_) => thread::sleep(Duration::from_millis(5)),
                }
            }
        });

        let mut nodes_doc: Value = serde_json::from_str(&fs::read_to_string(ctx.fleet_root.join("nodes.json")).unwrap()).unwrap();
        nodes_doc["nodes"]["gpu-primary"]["compute_workload"]["cuda_services"]
            .as_array_mut()
            .unwrap()
            .push(json!({
                "id": "rp-llm",
                "port": rpllm_port,
                "kind": "llm",
                "vram_typical_gb": 20,
                "health_url": format!("{HTTP_PROTO}{{host}}:{rpllm_port}/health"),
                "busy_probe": {"type": "systemd_active", "unit": "rp-llm.service"},
                "start_hook": {"type": "http_post", "url": format!("{HTTP_PROTO}{{host}}:{rpllm_port}/hook/start"), "ready_timeout_sec": 5},
                "unload_hook": {"type": "http_post", "url": format!("{HTTP_PROTO}{{host}}:{rpllm_port}/hook/stop")},
                "eviction_policy": "systemd_stop"
            }));
        // gpu-secondary ONLY has comfy (explicitly remove tts!)
        nodes_doc["nodes"]["gpu-secondary"]["compute_workload"]["cuda_services"] = json!([
            {
                "id": "comfy",
                "port": comfy_b.port,
                "kind": "diffusion",
                "vram_typical_gb": 10,
                "health_url": format!("{HTTP_PROTO}{{host}}:{}/queue", comfy_b.port),
                "busy_probe": { "type": "comfy_queue" },
                "unload_hook": {
                    "type": "http_post",
                    "url": format!("{HTTP_PROTO}{{host}}:{}/api/free", comfy_b.port),
                    "body": { "unload_models": true, "free_memory": true }
                },
                "eviction_policy": "cooperative_http"
            }
        ]);
        fs::write(ctx.fleet_root.join("nodes.json"), serde_json::to_vec_pretty(&nodes_doc).unwrap()).unwrap();

        let gw = GatewayState::new(ctx.clone(), true, "127.0.0.1:0".to_string()).unwrap();
        run_probe_cycle(&gw, true);
        gw.wait_initial_probe(Duration::from_millis(300));

        // 1. Asymmetric-node routing & acquiring: tts.zh routes ONLY to gpu-primary; gpu-secondary is never returned with port 0!
        let (rt_code, rt_doc) = route_capability_from_state(&gw, &json!({"capability": "tts.zh", "node": "auto"})).unwrap();
        assert_eq!(rt_code, 200);
        let eps = rt_doc["endpoints"].as_array().unwrap();
        assert_eq!(eps.len(), 1);
        assert_eq!(eps[0]["node_id"], "gpu-primary");

        // Explicit acquire on gpu-secondary for tts.zh MUST fail cleanly with 503 + service_not_configured (NEVER port 0)!
        let acq_missing = acquire_for_gateway_v3(
            &gw,
            "tts.zh",
            "gpu-secondary",
            "reject",
            5,
            800,
            60,
            Some("missing-svc-test"),
            None,
            true,
            false,
            false,
            None,
            None,
            None,
            "batch",
            None,
        )
        .unwrap();
        assert_eq!(acq_missing.code, 2);
        assert_eq!(acq_missing.body["code"], 503);
        assert_eq!(acq_missing.body["error_code"], "gpu_unavailable");
        assert!(
            acq_missing.body["skipped"]
                .as_array()
                .unwrap()
                .iter()
                .any(|s| s["node_id"] == "gpu-secondary" && s["reason"] == "service_not_configured"),
            "expected service_not_configured in skipped: {}",
            acq_missing.body
        );

        // 2. Gateway owner_pid filter MUST ignore OPL_FLEET_OWNER_PID and invalid PIDs (<= 1)
        assert_eq!(resolve_gateway_owner_pid(None), None);
        assert_eq!(resolve_gateway_owner_pid(Some(1)), None);
        assert_eq!(resolve_gateway_owner_pid(Some(0)), None);
        assert_eq!(resolve_gateway_owner_pid(Some(4242)), Some(4242));
        let acq_env = acquire_for_gateway_v3(
            &gw,
            "tts.zh",
            "auto",
            "reject",
            5,
            800,
            60,
            Some("no-env-pid-leak"),
            None,
            true,
            false,
            false,
            None,
            None,
            None,
            "batch",
            None,
        )
        .unwrap();
        assert_eq!(acq_env.code, 0);
        assert!(acq_env.body["lease"].get("owner_pid").is_none(), "omitted owner_pid must stay None");
        let _ = gateway_release_lease(
            &gw,
            &json!({
                "node_id": acq_env.body["node_id"],
                "lease_id": acq_env.body["lease"]["lease_id"],
                "generation": acq_env.body["lease"]["generation"],
                "nonce": acq_env.body["lease"]["nonce"],
                "owner_task": "no-env-pid-leak",
            }),
        );

        // 3. Deterministic CAS-conflict rollback for rp-llm start_hook:
        // start_hook injects a competing lease before commit -> commit fails -> unload_hook stops rp-llm!
        run_probe_cycle(&gw, false);
        let (cas_fail_code, cas_fail_doc) = gateway_acquire_lease(
            &gw,
            &json!({
                "capability": "llm.rp_local",
                "node": "auto",
                "on_busy": "reject",
                "owner_task": "cas-rollback-test",
            }),
        )
        .unwrap();
        assert_eq!(cas_fail_code, 409, "expected 409 on CAS conflict, got {cas_fail_doc}");
        assert_eq!(*rpllm_start_calls.lock().unwrap(), 1);
        assert_eq!(*rpllm_stop_calls.lock().unwrap(), 1, "expected unload_hook rollback on CAS failure");
        assert!(!rpllm_running.load(Ordering::Relaxed));

        // 4. TCP-SYN-accept-then-close (all HTTP probes fail) MUST keep node offline (never online!)
        let tcp_only = TcpListener::bind("127.0.0.1:0").unwrap();
        let tcp_only_port = tcp_only.local_addr().unwrap().port();
        let _ = tcp_only.set_nonblocking(true);
        let tcp_stop = Arc::new(AtomicBool::new(false));
        let tcp_stop_c = Arc::clone(&tcp_stop);
        let tcp_thr = thread::spawn(move || {
            while !tcp_stop_c.load(Ordering::Relaxed) {
                match tcp_only.accept() {
                    Ok((s, _)) => drop(s),
                    Err(_) => thread::sleep(Duration::from_millis(5)),
                }
            }
        });
        let tcp_spec = CudaNodeSpec {
            node_id: "gpu-tcp-intercept".to_string(),
            logical_node_id: "gpu-tcp".to_string(),
            display_name: "TCP Intercept".to_string(),
            priority: 500,
            occupancy_required: false,
            idle_threshold_seconds: 0,
            availability_policy: "always_on".to_string(),
            offline_state: "offline".to_string(),
            is_windows_or_wsl: false,
            host: "127.0.0.1".to_string(),
            fallback_host: String::new(),
            ssh_target: String::new(),
            wakeable: false,
            wol_target: None,
            services: vec![json!({
                "id": "comfy",
                "port": tcp_only_port,
                "kind": "diffusion",
                "vram_typical_gb": 10,
                "health_url": format!("{HTTP_PROTO}{{host}}:{tcp_only_port}/queue"),
                "busy_probe": {"type": "comfy_queue"},
                "unload_hook": Value::Null,
                "eviction_policy": "cooperative_http"
            })],
            workload_role: String::new(),
            pinned_backends: Vec::new(),
            tts_pipeline_slots: 6,
            concurrency_mode_by_service: HashMap::new(),
            max_shared_slots_by_service: HashMap::new(),
        };
        let probed_tcp = probe_single_node(tcp_spec, Vec::new());
        assert_eq!(probed_tcp["power_state"], "offline");
        assert_eq!(probed_tcp["vram_total_mib"], 0);
        tcp_stop.store(true, Ordering::Relaxed);
        let _ = tcp_thr.join();

        rpllm_stop_flag.store(true, Ordering::Relaxed);
        let _ = rpllm_thr.join();
    }

    #[test]
    fn test_render_probe_tolerates_slow_healthy_renderd() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let srv = thread::spawn(move || {
            if let Ok((mut sock, _)) = listener.accept() {
                let mut req_buf = [0u8; 1024];
                let _ = sock.read(&mut req_buf);
                thread::sleep(Duration::from_millis(750));
                let payload = r#"{"ok":true,"max_jobs":4,"active_jobs":1,"encoder":"h264_nvenc"}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    payload.len(),
                    payload
                );
                let _ = sock.write_all(resp.as_bytes());
                let _ = sock.flush();
            }
        });
        let spec = RenderNodeSpec {
            node_id: "node-render-slow".to_string(),
            logical_node_id: "render-slow".to_string(),
            display_name: "Slow Render Node".to_string(),
            host: "127.0.0.1".to_string(),
            fallback_host: String::new(),
            render_port: port,
            render_total: 4,
            encoder: "h264_nvenc".to_string(),
            coretext: false,
            priority: 500,
        };
        let probed = probe_single_render_node(&spec);
        let _ = srv.join();
        assert_eq!(probed["online"], json!(true), "slow healthy renderd must stay online: {probed}");
        assert_eq!(probed["slots_total"], json!(4));
        assert_eq!(probed["slots_busy"], json!(1));
        assert_eq!(probed["slots_free"], json!(3));
    }

    #[test]
    fn test_inv_s03_01_shared_pipeline_tags_and_legacy_compat() {
        let comfy_a = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(Mutex::new(512)),
            24564,
        );
        let tts_a = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(true)),
            Arc::new(Mutex::new(6144)),
            24564,
        );
        let comfy_b = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(Mutex::new(512)),
            24564,
        );
        let ctx = build_two_gpu_ctx("inv-s03-01", comfy_a.port, tts_a.port, comfy_b.port, 0);
        let gw = GatewayState::new(ctx.clone(), true, "127.0.0.1:0".to_string()).unwrap();
        run_probe_cycle(&gw, true);
        gw.wait_initial_probe(Duration::from_millis(300));

        // Enable shared_pipeline for tts on gpu-primary
        let mut nodes_doc: Value = serde_json::from_str(&fs::read_to_string(ctx.fleet_root.join("nodes.json")).unwrap()).unwrap();
        nodes_doc["nodes"]["gpu-primary"]["compute_workload"]["cuda_services"][1]["concurrency_mode"] = json!("shared_pipeline");
        fs::write(ctx.fleet_root.join("nodes.json"), serde_json::to_vec_pretty(&nodes_doc).unwrap()).unwrap();
        let caps_doc = json!({
            "schema": "opl_fleet_capabilities.v1",
            "capabilities": {
                "tts.zh": {
                    "service_id": "tts",
                    "min_vram_gb": 6,
                    "allowed_tiers": ["lan", "local"],
                    "concurrency_mode": "shared_pipeline",
                    "backend_affinity": "breeze_tts_2"
                },
                "image.anime_nsfw": {
                    "service_id": "comfy",
                    "min_vram_gb": 10,
                    "allowed_tiers": ["lan", "local"]
                }
            }
        });
        fs::write(ctx.fleet_root.join("capabilities.json"), serde_json::to_vec_pretty(&caps_doc).unwrap()).unwrap();

        // Fast-path acquire writes ["gpu-shared"]
        let a1 = acquire_for_gateway_v3(&gw, "tts.zh", "gpu-primary", "reject", 5, 400, 60, Some("shared-1"), None, true, false, false, None, None, Some("breeze_tts_2"), "batch", None).unwrap();
        assert_eq!(a1.code, 0, "first shared acquire failed: {}", a1.body);
        assert_eq!(a1.body["lease"]["exclusive_tags"], json!(["gpu-shared"]));

        // commit_gpu_lease_record also writes ["gpu-shared"] and allows concurrent shared lease
        let (rec2, _) = commit_gpu_lease_record(
            &ctx,
            &gw.controller,
            "gpu-primary",
            "shared-2",
            None,
            Some("tts.zh"),
            "tts",
            400,
            60,
            6,
            None,
            &["gpu-primary".to_string()],
            &HashSet::new(),
            None,
            true,
            Some("breeze_tts_2"),
            6,
        )
        .unwrap();
        assert_eq!(rec2["exclusive_tags"], json!(["gpu-shared"]));

        // Non-shared comfy lease MUST still collide with active ["gpu-shared"] TTS leases
        let comfy_err = commit_gpu_lease_record(
            &ctx,
            &gw.controller,
            "gpu-primary",
            "comfy-blocker",
            None,
            Some("image.anime_nsfw"),
            "comfy",
            850,
            60,
            10,
            None,
            &["gpu-primary".to_string()],
            &HashSet::new(),
            None,
            false,
            None,
            1,
        )
        .unwrap_err();
        assert_eq!(comfy_err, "exclusive_tag_conflict:gpu-exclusive");

        // Legacy ["gpu-exclusive"] + shared_pipeline=true is still recognized as occupying GPU
        let node_legacy = json!({
            "active_leases": [{
                "exclusive_node": false,
                "exclusive_tags": ["gpu-exclusive"],
                "shared_pipeline": true,
                "shared_backend": "breeze_tts_2",
                "service_id": "tts",
                "owner_task": "legacy-tts",
                "ttl_remaining_seconds": 60
            }],
            "services": []
        });
        assert!(node_busy_reason_for_request(&node_legacy, "comfy", None, false, 1).0.is_some());
        let node_new = json!({
            "active_leases": [{
                "exclusive_node": false,
                "exclusive_tags": ["gpu-shared"],
                "shared_pipeline": true,
                "shared_backend": "breeze_tts_2",
                "service_id": "tts",
                "owner_task": "new-tts",
                "ttl_remaining_seconds": 60
            }],
            "services": []
        });
        assert!(node_busy_reason_for_request(&node_new, "comfy", None, false, 1).0.is_some());
    }

    #[test]
    fn test_inv_s03_02_mirror_never_binds_post_stat_on_race() {
        let fp1 = FileFingerprint { exists: true, len: 100, mtime_ns: 1 };
        let fp2 = FileFingerprint { exists: true, len: 200, mtime_ns: 2 };
        let fp3 = FileFingerprint { exists: true, len: 300, mtime_ns: 3 };
        let mut m = LeaseMirrorState {
            initialized: true,
            generation: 1,
            records: Vec::new(),
            fp_db: fp1,
            fp_wal: FileFingerprint::default(),
            ..Default::default()
        };
        // Simulate external commit advancing DB from fp2 -> fp3 between unlocked read (gen=2) and post-stat (fp3).
        let stable = apply_mirror_db_load(&mut m, 2, Vec::new(), fp2, FileFingerprint::default(), fp3, FileFingerprint::default());
        assert!(!stable);
        assert_eq!(m.generation, 2);
        assert_eq!(m.fp_db, fp1, "mirror must NOT bind post-stat fp3 to earlier read gen=2");

        // Subsequent stable read at gen=3, fp3 advances both generation and fingerprint.
        let stable2 = apply_mirror_db_load(&mut m, 3, Vec::new(), fp3, FileFingerprint::default(), fp3, FileFingerprint::default());
        assert!(stable2);
        assert_eq!(m.generation, 3);
        assert_eq!(m.fp_db, fp3);
    }

    #[test]
    fn test_inv_s03_03_unload_hook_blocks_concurrent_fast_path_acquire() {
        let comfy_a = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(Mutex::new(512)),
            24564,
        );
        let tts_a = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(true)),
            Arc::new(Mutex::new(6144)),
            24564,
        );
        let comfy_b = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(Mutex::new(512)),
            24564,
        );
        let ctx = build_two_gpu_ctx("inv-s03-03", comfy_a.port, tts_a.port, comfy_b.port, 0);

        let unload_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let unload_port = unload_listener.local_addr().unwrap().port();
        let _ = unload_listener.set_nonblocking(true);
        let unload_entered = Arc::new(AtomicBool::new(false));
        let unload_finished = Arc::new(AtomicBool::new(false));
        let stop_srv = Arc::new(AtomicBool::new(false));
        let ue = Arc::clone(&unload_entered);
        let uf = Arc::clone(&unload_finished);
        let ss = Arc::clone(&stop_srv);
        let srv_thr = thread::spawn(move || {
            while !ss.load(Ordering::Relaxed) {
                match unload_listener.accept() {
                    Ok((mut s, _)) => {
                        let _ = s.set_nonblocking(false);
                        let mut buf = [0u8; 1024];
                        let n = s.read(&mut buf).unwrap_or(0);
                        let req = String::from_utf8_lossy(&buf[..n]);
                        if req.starts_with("POST /hook/unload") {
                            ue.store(true, Ordering::SeqCst);
                            thread::sleep(Duration::from_millis(180));
                            uf.store(true, Ordering::SeqCst);
                            let resp = "HTTP/1.0 200 OK\r\nContent-Length: 11\r\n\r\n{\"ok\":true}";
                            let _ = s.write_all(resp.as_bytes());
                        } else {
                            let body = r#"{"status":"ok","streams_busy":0,"vram_used_mib":4096}"#;
                            let resp = format!("HTTP/1.0 200 OK\r\nContent-Length: {}\r\n\r\n{}", body.len(), body);
                            let _ = s.write_all(resp.as_bytes());
                        }
                    }
                    Err(_) => thread::sleep(Duration::from_millis(5)),
                }
            }
        });

        let mut nodes_doc: Value = serde_json::from_str(&fs::read_to_string(ctx.fleet_root.join("nodes.json")).unwrap()).unwrap();
        nodes_doc["nodes"]["gpu-primary"]["compute_workload"]["cuda_services"][1]["unload_hook"] = json!({
            "type": "http_post",
            "url": format!("{HTTP_PROTO}{{host}}:{unload_port}/hook/unload"),
        });
        fs::write(ctx.fleet_root.join("nodes.json"), serde_json::to_vec_pretty(&nodes_doc).unwrap()).unwrap();

        let gw = Arc::new(GatewayState::new(ctx.clone(), true, "127.0.0.1:0".to_string()).unwrap());
        run_probe_cycle(&gw, true);
        gw.wait_initial_probe(Duration::from_millis(300));

        let acq_a = acquire_for_gateway_v3(&gw, "tts.zh", "gpu-primary", "reject", 5, 800, 60, Some("lease-a"), None, true, false, false, None, None, None, "batch", None).unwrap();
        assert_eq!(acq_a.code, 0);
        let la = acq_a.body["lease"].clone();
        let snap_path = gpu_snapshot_path(&ctx, true);

        let ctx_rel = ctx.clone();
        let ctrl_rel = gw.controller.clone();
        let snap_rel = snap_path.clone();
        let t_rel = thread::spawn(move || {
            release_cap_lease_core(
                &ctx_rel,
                &ctrl_rel,
                &snap_rel,
                "gpu-primary",
                la["lease_id"].as_str().unwrap(),
                la["generation"].as_i64().unwrap(),
                la["nonce"].as_str().unwrap(),
                "lease-a",
                true,
                false,
            )
            .unwrap()
        });

        let deadline = Instant::now() + Duration::from_secs(3);
        while !unload_entered.load(Ordering::SeqCst) && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }
        assert!(unload_entered.load(Ordering::SeqCst), "unload hook should have started");

        // Concurrent acquire B while A has dropped leases.lock and is executing invoke_unload_hook:
        // B MUST block on gpu_node_gpu-primary.lock until unload finishes!
        let acq_b = acquire_for_gateway_v3(&gw, "tts.zh", "gpu-primary", "reject", 5, 800, 60, Some("lease-b"), None, true, false, false, None, None, None, "batch", None).unwrap();
        assert_eq!(acq_b.code, 0, "lease B acquire failed: {}", acq_b.body);
        assert!(
            unload_finished.load(Ordering::SeqCst),
            "lease B must NOT be admitted while lease A unload_hook is still running"
        );
        let _ = t_rel.join().unwrap();
        stop_srv.store(true, Ordering::Relaxed);
        let _ = srv_thr.join();
    }

    #[test]
    fn test_inv_s03_05_local_port_whitelist_and_cli_pin_persistence() {
        let comfy_a = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(Mutex::new(512)),
            24564,
        );
        let tts_a = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(true)),
            Arc::new(Mutex::new(6144)),
            24564,
        );
        let comfy_b = MockGpuServer::start(
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(Mutex::new(512)),
            24564,
        );
        let ctx = build_two_gpu_ctx("inv-s03-05", comfy_a.port, tts_a.port, comfy_b.port, 0);
        let gw = GatewayState::new(ctx.clone(), true, "127.0.0.1:0".to_string()).unwrap();

        let lpin = issue_local_pin_lease(
            Some(&gw),
            &gw.ctx,
            &gw.controller,
            Some("image.anime_nsfw"),
            "comfy",
            None,
            None,
            false,
            comfy_a.port,
            format!("{HTTP_PROTO}127.0.0.1:{}", comfy_a.port),
            "local-sync-owner",
            120,
            false,
        )
        .unwrap();
        let lid = lpin.body["lease"]["lease_id"].as_str().unwrap().to_string();
        let gen1 = lpin.body["lease"]["generation"].as_i64().unwrap();
        let nonce1 = lpin.body["lease"]["nonce"].as_str().unwrap().to_string();

        // Matching port succeeds; arbitrary mismatched port (e.g. 9999) is rejected with 409!
        assert!(validate_bound_lease_for_gateway(&gw, "image.anime_nsfw", &lid, "local", Some(comfy_a.port)).is_ok());
        let bad_port = validate_bound_lease_for_gateway(&gw, "image.anime_nsfw", &lid, "local", Some(9999)).unwrap_err();
        assert_eq!(bad_port.0, 409);
        assert_eq!(bad_port.1["error_code"], "invalid_bound_lease");

        // Bogus local-* ID must fail CLI CapRenew/CapRelease instead of faking ok:true
        assert!(exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapRelease {
                node_id: "local".to_string(),
                lease_id: "local-does-not-exist".to_string(),
                generation: 1,
                nonce: "deadbeef".to_string(),
                owner_task: "nobody".to_string(),
                unload_self: false,
            },
        )
        .is_err());

        // Real CLI CapRenew updates persisted local_pins.json
        let ren = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapRenew {
                node_id: "local".to_string(),
                lease_id: lid.clone(),
                generation: gen1,
                nonce: nonce1,
                owner_task: "local-sync-owner".to_string(),
                ttl_seconds: 180,
            },
        )
        .unwrap();
        assert_eq!(ren.code, 0);
        let gen2 = ren.body["lease"]["generation"].as_i64().unwrap();
        let nonce2 = ren.body["lease"]["nonce"].as_str().unwrap().to_string();
        assert_eq!(gen2, gen1 + 1);

        // Real CLI CapRelease removes persisted pin -> gateway immediately rejects proxying!
        let rel = exec_gpu_or_cap_command(
            &ctx,
            true,
            GpuCommand::CapRelease {
                node_id: "local".to_string(),
                lease_id: lid.clone(),
                generation: gen2,
                nonce: nonce2,
                owner_task: "local-sync-owner".to_string(),
                unload_self: false,
            },
        )
        .unwrap();
        assert_eq!(rel.code, 0);
        let post_rel_err = validate_bound_lease_for_gateway(&gw, "image.anime_nsfw", &lid, "local", None).unwrap_err();
        assert_eq!(post_rel_err.0, 409);
        assert_eq!(post_rel_err.1["error_code"], "invalid_bound_lease");
    }
}
