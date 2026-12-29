# OPL Fleet GPU/VRAM Unified Orchestration SSOT

Owner: `OPL Flow`
Purpose: `fleet_gpu_vram_orchestration_ssot`
State: `active_target_architecture_ssot`
Machine boundary: 本文是跨仓库 GPU 与显存统一编排的唯一权威设计文档（SSOT）。其中已落地的 L1 自释放配置、现有 `opl-fleet lease` v3 与待实施的 Track B `opl-fleet gpu` 原语会在文中明确区分。

## 1. 定位与不可逾越红线

**OPL Fleet 是所有自研项目调用算力、GPU 与显存资源的唯一基座；禁止任何自研应用私自直连或裸跑 GPU。**

### 核心硬件拓扑

| 节点 ID | 逻辑名 | 优先级 | 硬件规格 | 当前角色与常驻/按需 CUDA 服务 |
| :--- | :--- | :--- | :--- | :--- |
| `gaofeng-workstation` | `WS-4090` | `850`（首选） | RTX 4090 24 GB（WSL2） | `opl-image-comfy`（`:28189`）、`opl-tts-cuda`（`:18940`）、`immich_ml_cuda`（`:3003`）、`opl-renderd`（`:18930`）、按需 `rp-llm`（`:8080`） |
| `gaofeng-nuc` | `WS-3090` | `550`（热备） | RTX 3090 24 GB（WSL2） | `opl-image-comfy`（`:28189`）、`opl-tts-cuda`（`:18940`）、`immich_ml_cuda`（`:3003`）、`opl-renderd`（`:18930`） |
| `gaofeng-mini-m5pro` / Mac | `WS-M5` | 兜底/交互 | Apple Silicon MPS 统一内存 | 本机应急 `ComfyUI`（`:8188`）或应急 `llama-server`（`:8080`） |

### 强制红线

1. **禁止私自调用 GPU**：自研项目不得硬编码工作站 IP（如 `100.107.121.76` 或 `192.168.1.191`）、不得用 `/tmp` 锁文件或 `nvidia-smi` 阈值代替租约、不得各自维护重复的 `fleet_gpu_lease.py` / `fleet_lifecycle.py` 副本，也不得在租约失败后静默裸跑共享 CUDA 节点。
2. **禁止中断正在推理的对端服务**：协作驱逐仅限**确认空闲**的对端 CUDA 服务；若目标卡上存在正在推理的 TTS / ComfyUI / Immich ML 任务，调度器必须自动避让并改选另一张空闲卡（或回落本机 MPS / 明确返回繁忙错误）。
3. **禁止商业云端回落（涉及私有/NSFW 业务时）**：依赖私有 GPU 的工作负载（如 `opl-tavern-lab` 场景插画）严禁回落至公网审核生图 API。
4. **原生 JSON 契约**：`opl-fleet` 默认直接输出 JSON，**不接受 `--json` 或 `--allow-interactive` 等已废弃参数**。

---

## 2. 三层共享 GPU 显存协同架构

结合 2025–2026 Homelab 多 AI 服务共享 24 GB CUDA 卡的成熟实践（统一仲裁 + 礼貌 `/unload` 驱逐 + 服务级空闲 TTL 兜底），收敛为以下三层架构：

```text
自研业务仓（opl-image-lab / opl-tavern-lab / opl-autocast / 未来新项目）
        │
        ▼  统一调用 opl-fleet gpu <status|acquire|renew|release|evict>
┌────────────────────────────────────────────────────────────────┐
│ L2 · OPL Fleet 唯一 GPU/VRAM 仲裁者（opl-flow）                 │
│   · 读取 opl-instance-gaofeng/fleet/nodes.json cuda_services   │
│   · 签发 Lease v3（gpu-exclusive）+ 温控/游戏避让/选卡排序       │
│   · 礼貌驱逐同卡其他空闲常驻服务（绝不打断忙中推理）             │
└────────────────────────────────────────────────────────────────┘
        │                                       │
        ▼                                       ▼
┌─────────────────────────────────┐  ┌──────────────────────────┐
│ L1 · 各服务自主空闲释放（TTL）   │  │ L3 · 宿主生命周期闭环     │
│   · ComfyUI :28189 (180s)       │  │   · IDEMPOTENT_PORTPROXY │
│   · opl-tts-cuda :18940 (180s)  │  │     动态覆盖全部注册端口  │
│   · immich_ml_cuda :3003 (120s) │  │   · S4 休眠看门狗感知     │
│   · rp-llm :8080 (切离即停)     │  │     :28189/queue 等队列  │
└─────────────────────────────────┘  └──────────────────────────┘
```

### L1 · 常驻服务自清理基线（当前实施状态）

即使仲裁器离线或调用方异常崩溃，每个常驻 CUDA 守护进程也必须在 `120–180s` 空闲后自行把显存归零：

| 服务 | 端口 | 自释机制 | 策略基线 | 状态 |
| :--- | :--- | :--- | :--- | :--- |
| `opl-image-comfy` | `28189` | `opl_idle_unload` + `POST /api/free {"unload_models": true, "free_memory": true}` | `OPL_COMFY_IDLE_UNLOAD_SEC=180`（实测空闲 ~32 MiB） | 已落地（Track A） |
| `opl-tts-cuda` | `18940` | `OPL_TTS_IDLE_UNLOAD_SEC=180` + `POST /unload` | 空闲 180s 自动释放（`workers_loaded=0`） | 已落地 |
| `immich_ml_cuda` | `3003` | 上游零魔改环境变量 | `MACHINE_LEARNING_WORKERS=1`、`MACHINE_LEARNING_MODEL_TTL=120`、`MACHINE_LEARNING_MODEL_ARENA=false` | Track A 收紧 |
| `rp-llm`（27B） | `8080` | `systemd --user stop` | 独占 18–20 GiB，切离模式或空闲回收立即停止 | 已落地 |

### L2 · `opl-fleet gpu` 统一仲裁契约（Track B 待实现）

#### 1) 节点注册表 Schema 扩展（`opl-instance-gaofeng/fleet/nodes.json`）

在 `nodes.<node_id>.compute_workload` 下新增 `cuda_services` 数组（消费端遵循开放向前兼容，忽略未知字段）：

```json
{
  "cuda_services": [
    {
      "id": "comfy",
      "port": 28189,
      "kind": "diffusion",
      "vram_typical_gb": 10,
      "health_url": "http://{host}:28189/queue",
      "busy_probe": { "type": "comfy_queue" },
      "unload_hook": {
        "type": "http_post",
        "url": "http://{host}:28189/api/free",
        "body": { "unload_models": true, "free_memory": true }
      },
      "eviction_policy": "cooperative_http"
    },
    {
      "id": "tts",
      "port": 18940,
      "kind": "tts",
      "vram_typical_gb": 6,
      "health_url": "http://{host}:18940/healthz",
      "busy_probe": { "type": "json_nonzero", "fields": ["streams_busy", "workers_busy"] },
      "unload_hook": { "type": "http_post", "url": "http://{host}:18940/unload" },
      "eviction_policy": "cooperative_http"
    },
    {
      "id": "rp-llm",
      "port": 8080,
      "kind": "llm",
      "vram_typical_gb": 20,
      "health_url": "http://{host}:8080/health",
      "busy_probe": { "type": "systemd_active", "unit": "rp-llm.service" },
      "unload_hook": { "type": "systemd_stop", "unit": "rp-llm.service" },
      "eviction_policy": "systemd_stop"
    },
    {
      "id": "immich-ml",
      "port": 3003,
      "kind": "ml_index",
      "vram_typical_gb": 4,
      "health_url": "http://{host}:3003/ping",
      "busy_probe": { "type": "gpu_util_or_vram", "vram_threshold_mib": 1024 },
      "unload_hook": null,
      "eviction_policy": "observe_and_avoid"
    }
  ]
}
```

#### 2) 统一 CLI 命令契约（输出原生 JSON）

- `opl-fleet gpu status [--node <id>]`
  返回各 GPU 节点的实时租约、显存总量/已用/可用、温度、以及每个已注册 `cuda_services` 的 `online / busy / loaded / vram_hint` 状态。
- `opl-fleet gpu acquire --workload <comfy|tts|llm|custom> [--node auto|<id>] [--min-vram-gb N] [--priority P] [--ttl S] [--owner-task ID] [--include-on-demand] [--allow-wake]`
  执行原子仲裁流程：
  1. 按优先级（`WS-4090` 850 → `WS-3090` 550）筛选健康、温控达标（`<82°C`）、无游戏抢占、无冲突 `gpu-exclusive` 租约的候选卡；
  2. 跳过存在 `observe_and_avoid` 或忙中不可驱逐任务的卡片；
  3. 签发 Lease v3（`--shared-node --exclusive-tags gpu-exclusive`）；
  4. **协作清场**：遍历同卡其他已注册 `cuda_services`，仅对空闲服务触发 `unload_hook`（绝不打断正在推理的服务），等待并二次确认 `vram_free_mib >= min_vram_gb * 1024`（若不足则立即回滚释放租约并顺延至下一张卡）；
  5. 返回 `{ok, node_id, host, lease, endpoints, evicted_services, vram_free_mib}`。
- `opl-fleet gpu renew --node <id> --lease-id <id> --generation <g> --nonce <n> --owner-task <t> --ttl-seconds <S>`
  续期长任务租约（遵循 `generation` + `nonce` CAS 语义）。
- `opl-fleet gpu release --node <id> --lease-id <id> --generation <g> --nonce <n> --owner-task <t> [--unload-self]`
  幂等释放租约；`--unload-self` 立即触发本服务 `unload_hook`，否则交由 L1 空闲 TTL（`120–180s`）热缓存回收，兼顾连续交互响应与快速归还。
- `opl-fleet gpu evict --node <id> [--exclude <service_id>] [--force-idle-only]`
  礼貌清场工具命令，仅清理指定节点上的空闲对端服务。

### L3 · 宿主电源、PortProxy 与 S4 休眠闭环（Track B 待实现）

1. **`IDEMPOTENT_PORTPROXY_PS1` 动态覆盖**：`opl-flow/scripts/fleet/fleet_workload.py` 从当前硬编码 `18930/18940/8095` 扩展为自动纳入 `cuda_services` 全部注册端口（含 `28189`、`3003`），WSL2 重启换 IP 后自动幂等续接、IP 未变则 0 RST NO-OP。
2. **S4 休眠看门狗与 `keepawake`**：休眠判定除现有 `active_lease`、`:18930`、`:18940`、GPU 功耗外，新增检查 ComfyUI `:28189/queue` 的 `queue_running` / `queue_pending`，杜绝生图途中整机休眠。

---

## 3. 现有五个仓库改造方案（Track B 执行顺序）

按**基础层 → 注册表 → 业务消费端**严格依赖顺序逐仓 PR 落地：

| 顺序 | 仓库 | 状态 / 现状问题 | 具体改造范围 | 验收标准 |
| :--- | :--- | :--- | :--- | :--- |
| **B1** | `opl-flow` | 已有 `fleet_lease.py` v3 与 `fleet_workload.py`，缺 `gpu` 仲裁子命令；PortProxy/S4 漏掉 `:28189` | 新增 `scripts/fleet/fleet_gpu.py` 并在 `scripts/opl_fleet.py` / `fleet_cli.py` 注册 `gpu status/acquire/renew/release/evict`；扩展 `fleet_workload.py` 的 `IDEMPOTENT_PORTPROXY_PS1` 与 S4 看门狗读取 `cuda_services`；补齐 `tests/test_fleet_gpu.py` | 覆盖并发租约争抢、空闲对端驱逐、忙中不打断、显存不足回滚顺延、SIGKILL/过期自动回收等单测与实测 |
| **B2** | `opl-instance-gaofeng` | `fleet/nodes.json` 尚未声明 `cuda_services`；部分节点库存易陈旧 | 在 `fleet/nodes.json` 为 `gaofeng-workstation` 与 `gaofeng-nuc` 补充 `compute_workload.cuda_services`（`comfy`/`tts`/`rp-llm`/`immich-ml`）；刷新节点库存；更新 `operations/runbooks/workstation/workstation-4090-offload.md` 指向本文 | `opl-fleet gpu status` 能准确列出双卡 4 类 CUDA 服务与实时显存 |
| **B3** | `app/opl-image-lab` | **`scripts/fleet_gpu_lease.py` 仍在传已废弃的 `--json` 与 `--allow-interactive`，导致调用 `opl-fleet` 静默失败、长期无租约裸跑** | 删除私写租约逻辑，改为薄封装调用 `opl-fleet gpu acquire/release --workload comfy`；移除硬编码单卡地址，直接消费 Fleet 返回的 `endpoints.comfy` 实现 4090→3090 自动容灾；保留 `custom_nodes/opl_idle_unload` 作 L1 兜底 | 并发与抢占场景均正确拿租约；Fleet 不可用时按策略明确报错或降级，绝不绕过租约直连共享卡 |
| **B4** | `app/opl-tavern-lab` | `scripts/tavern/fleet_lifecycle.py` 维护独立候选发现、租约与对端 TTS 卸载胶水 | 瘦身 `fleet_lifecycle.py`、`scripts/image_bridge.py`、`scripts/tavern/provider_local_llm.py`，统一委托 `opl-fleet gpu acquire/release` 处理 `comfy`（含 WAI v16/DMD2 与 Chroma1-HD）及 `rp-llm`（27B）；仅保留 Mac MPS 本地兜底与 RP 业务语义（显存互斥 UI 提示、防云端审核回落） | `opl-tavern-lab` 与 `opl-image-lab`/`opl-autocast` 交叉并发时无 OOM、无 409 误杀、切离 27B 自动释放 |
| **B5** | `opl-autocast`（联动 `opl-ops-content-matrix`） | `runtime/workbench/scripts/fleet_cuda_pool.py` 遇 `foreign_vram > 3072 MiB` 直接判 `gpu_vram_busy` 跳过，不会礼貌清场空闲 ComfyUI；默认 `OPL_TTS_UNLOAD_ON_CLOSE=0` | 重构 `fleet_cuda_pool.py` 将选卡、租约与对端清场委托给 `opl-fleet gpu acquire/release --workload tts`；保留批量分片、锚点同步与 `tar` 直传等 TTS 领域逻辑；配合 `OPL_TTS_UNLOAD_ON_CLOSE` 与 L1 `180s` TTL 协同释放 | 当空闲 ComfyUI 驻留显存时，AutoCast 能自动触发礼貌清场并拿到完整算力；ComfyUI 忙中则顺延至另一张卡 |

---

## 4. 后续新开发自研项目强制规范

任何未来需要调用本地或远端 GPU/CUDA 的自研 OPL 服务、CLI 或桌面应用，合入前必须满足以下 5 项准入规范：

1. **零私自调用**：统一通过 `opl-fleet gpu acquire/release`（常驻/交互类）或 `opl-fleet run --prefer gpu`（批处理 CLI）获取算力；严禁硬编码节点 IP、维护私有锁文件或绕开租约直连端口。
2. **常驻守护三件套（适用于任何常驻 GPU 服务）**：
   - 健康探针 `/healthz`：显式上报 `busy`、`models_loaded`、`vram_mib`（或队列长度）；
   - 协作卸载 `POST /unload`（或等效 `/api/free`）：空闲时必须同步释放权重并将显存降至接近 0 MiB；**推理忙时返回 `409 Conflict` 或安全 NO-OP，严禁强杀正在运行的任务**；
   - L1 空闲自释 TTL：内置 `<=180s` 无请求自动卸载权重机制，保证仲裁器断联时也能归零显存。
3. **拓扑入册**：上线时在 `opl-instance-gaofeng/fleet/nodes.json` 的 `compute_workload.cuda_services` 登记服务端口、探针、卸载钩子与 `eviction_policy`，自动纳入 PortProxy 续接、S4 休眠看门狗与协作驱逐。
4. **明确优先级与失败语义**：
   - 交互前台任务使用 `priority >= 800`、`ttl <= 300s`；后台批处理使用 `priority <= 500` 且支持让渡；
   - 遇容量冲突必须 **Fail-Closed** 并自动改选副卡或本机 MPS，严禁对共享 CUDA 节点做无租约降级直跑。
5. **三类对抗回归必测**：
   - 并发 `acquire` 争抢互斥与显存不足自动顺延；
   - 空闲对端协作驱逐成功、忙中对端绝不被打断；
   - 进程崩溃 / `SIGTERM` 后租约自动过期 + L1 空闲 TTL 归零显存。

---

## 5. 与现有文档的边界

- 通用 Fleet 分布式控制面、Flagship 与 runner 定位见 [OPL Fleet Product And Architecture](opl-fleet-architecture.md)。
- 本文仅持有**跨仓 GPU/VRAM 仲裁协议、五仓改造路线图与新项目 GPU 接入规范**，各业务仓不再重复拷贝协议细节，仅以链接引用本文。
