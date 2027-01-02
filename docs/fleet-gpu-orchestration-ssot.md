# OPL Fleet GPU/VRAM Unified Orchestration SSOT

Owner: `OPL Flow`
Purpose: `fleet_gpu_vram_orchestration_ssot`
Version: `v3.1`
State: `active_target_architecture_ssot`
Machine boundary: 本文是跨仓库异构算力、GPU/VRAM 统一编排、弹性满速与跨服务自动避让、生产级稳定性加固与单栈收敛、**三层解耦架构（L1 算力底座 + L2 模型感知推理与媒体服务网关 + L3 零调度业务控制面与纯引擎）**、共享管线多槽租约与双轨波次调度、能力与模型版本治理、Rust 热路径性能架构，以及双形态桌面台（Tailscale 菜单栏 + OrbStack 原生主窗）与移动端全景透视的唯一权威设计文档（SSOT）。文中明确区分**已落地基线（Track A / Phase 1–6）**与**v3.1 实施目标（Phase 7 · `:18945` 通用能力流式网关与全生态唯一入口收敛）**。

## 1. 定位、四层异构算力网格与强制红线

### 一句话北极星

**把个人/小团队名下所有异构算力（Apple Silicon 统一内存、局域网共享 CUDA 卡、科研 HPC 集群、云端订阅突发 GPU）抽象为统一的个人 AI 能力网格——业务程序只管像调 Docker 一样按能力名请求，由 OPL Fleet 统一负责选机、显存租约与空闲卸载、模型/服务版本对齐及实时透视，彻底解耦应用与底层硬件。**

### 四层异构算力拓扑（Compute Tiers）

不同算力的延迟、网络和平台策略存在物理差异，**禁止把所有资源硬揉进同质常驻池**，必须按四层能力层级通过统一接口 + 差异化薄适配器接入：

| 算力层 | 硬件与来源 | 真实物理/策略边界 | 适合承接的任务 | OPL Fleet 抽象与实现边界 |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 0 · 本机即时交互层** | `gaofeng-mini-m5pro`（`WS-M5`，64 GB 统一内存，常开中枢）；按需 `gaofeng-mbp-m4max`（`WS-M4MAX`，128 GB） | 零延迟、Apple Silicon MPS/MLX | 交互兜底（应急生图 / 应急 27B / 渲染）与控制面聚合 | Native Local Adapter（已有） |
| **Tier 1 · 局域网共享 CUDA 池** | `gaofeng-workstation`（`WS-4090`，RTX 4090 24 GB，优先级 `850`）；`gaofeng-nuc`（`WS-3090`，RTX 3090 24 GB，优先级 `550`，客厅游戏避让） | 毫秒级 LAN、24 GB 显存硬约束、45m 空闲真 S4 休眠 | **高频交互/近实时服务**：ComfyUI 生图、AutoCast TTS、按需 27B LLM、Immich ML、老照片修复 | Service Capability Pool（按需租借 + 协作清场 + 180s 自释） |
| **Tier 2 · 科研集群批处理层** | **FengGao Lab HPC**（16× NVIDIA 3090/A100 + 16× PPU 96 GB） | 院外需 aTrust VPN、`pam_slurm_adopt` 管控、**明令禁止 `systemd --user` linger 与反向隧道** | **大显存（>24 GB）/ 长耗时批处理**：训练、大批量离线生成、生信/科研作业 | Thin Slurm Batch Adapter（先查 `/agent/status.json` → `sbatch` 1-GPU 起步 → 拉回产物即释放；**严禁改造成常驻 HTTP 代理**） |
| **Tier 3 · 云端弹性突发层** | **Google Colab Pro/Ultra**（官方开源 `google-colab-cli`，`colab run --gpu T4/L4/A100/H100/G4`） | OAuth 鉴权、按 Compute Units 计费、冷启数十秒、单会话上限约 12 小时 | 本地卡全忙/离线或外出无 VPN 时的**一次性弹性突发作业** | Thin Ephemeral Burst Adapter（封装 `colab run` 跑完拉回产物即销毁；**严禁常驻化**） |

### 强制红线

1. **禁止私自调用共享 GPU**：自研项目不得硬编码工作站 IP（如内网或 Tailnet 地址）、不得用 `/tmp` 锁文件或裸 `nvidia-smi` 阈值代替租约、不得各自维护重复的 `fleet_gpu_lease.py` / `fleet_lifecycle.py` 副本，也不得在租约失败后静默裸跑共享 CUDA 节点。
2. **禁止中断正在推理的对端服务**：协作驱逐仅限**确认空闲**的对端 CUDA 服务；若目标卡上存在正在推理的 TTS / ComfyUI / Immich ML 任务，调度器必须自动避让或按 `--on-busy` 背压策略处理。
3. **禁止违规云端审核回落**：涉及私有/NSFW 业务的工作负载（如 `opl-tavern-lab` 场景插画）严禁回落至公网审核生图 API，严格限定在 Tier 0 / Tier 1 私有硬件执行。
4. **原生 JSON 契约**：`opl-fleet` 默认直接输出 JSON，**不接受 `--json` 或 `--allow-interactive` 等已废弃参数**。
5. **严守分层边界**：严禁把 Tier 2（HPC Slurm）或 Tier 3（Colab）强行塞进毫秒级常驻 HTTP 代理层，或绕过其配额、鉴权与安全红线。
6. **区分“快慢”与“阻断”（弹性满速 + 跨服务零饿死）**：无人竞争时单服务可弹性拉满全部可用 CUDA 卡吞吐；一旦有其他未运行服务申请资源，正在多卡或高并发运行的弹性服务必须自动收缩至 **1 卡 / 1 实例** 并释放多余卡（连同 `--unload-self` 归零显存），严禁为追求单服务极限性能而阻断其他服务；仅 1 张在线卡且无空闲卡可换时，后台服务须在当前原子切片结束时（`<=15s`）礼貌让渡 1 回合给前台交互请求——允许变慢，严禁直接报错饿死。

---

## 2. 统一“类 Docker”能力接口与三层显存协同架构

### 双原语统一开发者契约（目标态 · Phase 1/3）

所有现有及未来自研项目只需面对两个极简原语（提供 CLI、薄 Python SDK，以及后续可选的 `opl-fleet-bridge` 本地 IPC），彻底屏蔽节点 IP、SSH 隧道、显存争抢与具体权重文件名：

#### 原语 1 · 交互/服务型能力租借（类似 `docker run` 获取可用端点）

```text
opl-fleet cap acquire <capability> [--node auto|<id>] [--on-busy failover|wait|reject] [--wait-timeout 60] [--priority P] [--ttl S] [--owner-task ID] [--owner-pid PID] [--include-on-demand] [--allow-wake] [--force-occupied]
opl-fleet cap renew   --node <id> --lease-id <id> --generation <g> --nonce <n> --owner-task <t> --ttl-seconds <S>
opl-fleet cap release --node <id> --lease-id <id> --generation <g> --nonce <n> --owner-task <t> [--unload-self]
opl-fleet cap status  [--capability <id>]
```

该能力层构建在底层 `opl-fleet gpu` 仲裁原语之上（底层原语保留供调试、运维与面板直接调用）：

```text
opl-fleet gpu status  [--node <id>] [--fresh]
opl-fleet gpu demand  [--service <id>]
opl-fleet gpu acquire --workload <comfy|tts|llm|custom> [--node auto|<id>] [--min-vram-gb N] [--priority P] [--ttl S] [--owner-task ID] [--owner-pid PID] [--include-on-demand] [--allow-wake] [--force-occupied]
opl-fleet gpu renew   --node <id> --lease-id <id> --generation <g> --nonce <n> --owner-task <t> --ttl-seconds <S>
opl-fleet gpu release --node <id> --lease-id <id> --generation <g> --nonce <n> --owner-task <t> [--unload-self]
opl-fleet gpu evict   --node <id> [--exclude <service_id>] [--force-idle-only]
```

**永不死阻塞的三态背压（`--on-busy`）**：
- `failover`（默认）：首选卡忙或不可驱逐 → 立刻无感切换副卡（`WS-4090` → `WS-3090`）；若均不可用且能力清单允许，可选回落至 Tier 0 本机 MPS。
- `wait`（配合 `--wait-timeout`，默认 `60s`，v2.3 放宽上限至 `180s` 以完整覆盖 S4 冷唤醒 + 对端退让）：礼貌等待当前短任务完成，严禁无限挂起。
- `reject`：立即返回结构化 `409` / JSON 繁忙结果，携带当前占用者 `holder` 与预计剩余租约 `ttl_remaining_sec`。

#### 动态平衡区、单实例保底与弹性自动避让协议（Elastic Scale-Down & Zero-Starvation，v2.2）

无人竞争时，后台批处理任务（如 `priority < 500` 的 AutoCast TTS）可以弹性吃满 `N/N` 全卡；一旦出现跨服务需求竞争，仲裁器通过 `<state_root>/controller/gpu_demand.json`（`opl_fleet_gpu_demand.v1`，在 `leases.lock` 内原子读写并自动清理过期票据）建立**动态平衡区**，确保“无竞争拉满、有竞争收缩至 1 卡/1 实例、单卡时切片间隙礼让，绝不阻断饿死”：

##### 已落地基础（PR `#149`）

1. **需求票据登记**：`--on-busy wait` 首次遇满载时登记自身票据（退出/拿卡/超时立即释放）；高优先级前台请求（`priority >= 500`）在 `--on-busy reject|failover` 因低优先级后台租约全占被拒时，自动写入 `25s` 短 TTL 的 `yield-hint:{service_id}` 票据。
2. **双规则弹性准入门控**（`acquire` 选卡前与 `leases.lock` 写锁内双重校验，防止并发 TOCTOU）：
   - **规则 A（后台弹性退让）**：后台任务（`priority < 500`）遇等待中的更高优先级跨服务票据（数量 `H`）且空闲在线卡 `<= H` 时，返回 `409` / `error_code: "balance_zone_reserved"`，将释放出的通道优先让给前台交互请求（后台已持有的其他卡继续运行不中断）。
   - **规则 B（多卡最小保底）**：已持有 `>= 1` 张在线卡的服务在有 `0` 卡饥饿的更高/同优先级服务等待时，不得抢占最后 `starved` 条空闲通道。
3. **续租协作退让（绝不中断运行中推理）**：后台租约调用 `cap renew` / `gpu renew` 且存在更高优先级跨服务等待票据时，仍返回 `ok: true` 保障当前切片完成，但 TTL 自动封顶 `<= 30s` 并附带 `yield_requested: true`、`yield_reason: "balance_zone_higher_priority_demand"`、`capped_ttl_seconds`。
4. **并发唤醒（`allow_wake` 修复）**：部分卡繁忙且另有休眠可唤醒节点时，不再因 `busy_holders` 非空而跳过唤醒——`--on-busy wait` 会立即非阻塞广播 UDP WoL 魔术包，同时轮询忙卡退让与休眠卡上线，谁先就绪谁先接单。
5. **可观测性**：`gpu status` / `cap status` 输出 `waiting_demand` 与 `balance_zone: {active, reserved_lanes, waiting_services}`。

##### v2.2 完整避让闭环规范（已落地基线 · Phase 4）

1. **两层弹性硬边界**：
   - **单卡内（Per-GPU）**：共享 CUDA 卡严格单服务单 Fleet 租约实例；**彻底关闭并移除 `opl-autocast` 的 `daemon-slot-*`（`local_coexec_only=True`）私有免租约旁路**，严禁隐身占显存。
   - **集群内（Across N GPUs）**：无跨服务竞争时单服务可弹性吃满 `N/N` 全卡；一旦出现任意未运行服务的等待票据，持有 `>=2` 张卡的服务必须自动收缩至 `target_max_cards = 1`。
2. **仲裁器显式收缩指令（`opl-flow` Rust `gpu_arbiter.rs` + Python `fleet_gpu.py`）**：
   - `gpu_demand.json` 与 `cap renew` / `gpu renew` 响应新增显式退让字段：`target_max_cards`（`1` 或 `0`）、`yield_nodes: [<建议优先退让的 node_id>]`、`yield_mode: "scale_down_to_one" | "single_card_turn_yield"`。
   - 触发条件覆盖两类场景：① 任意已持 `>=2` 张在线卡的弹性服务遇跨服务未运行需求票据 → 下发 `scale_down_to_one`（保留 1 卡底线，优先指定退让副卡或最早空闲卡）；② 仅 1 张在线卡且另有高优先级前台需求票据（`priority >= 500`）且无其他可立刻接单的在线空闲卡 → 下发 `single_card_turn_yield`（当前原子切片结束后让渡 1 回合）。
   - 新增极轻只读查询 `opl-fleet-core gpu demand`（`<10 ms`）并稳定 `<state_root>/controller/gpu_demand.json` 格式，允许消费端在每个分片间隙 `<1 ms` 感知退让信号（无需干等 `60s` 续租周期）。
3. **多卡消费端分片间隙主动收缩与礼让（`opl-autocast` `fleet_cuda_pool.py`）**：
   - 删除对共享 CUDA 节点的 `daemon-slot-*` 无租约降级口子（租约失败按 Fail-Closed 跳过或等待）。
   - `_renew_loop` 监听 `yield_requested` / `yield_nodes`，立即将退让节点标为 `draining`，禁止向其派发新分片。
   - **分片级动态重排与释放**：每个原子分片（3–15s）完成或派发前 `<1 ms` 检查 `gpu_demand.json` / `draining`：
     - `scale_down_to_one`（持有 `>=2` 卡）：停发新分片至退让卡 → 待当前在算原子分片结束（绝不强杀）→ 立即执行 `opl-fleet cap release --unload-self` 归零该卡 TTS 显存 → 剩余未跑分片自动动态重排到保留的 1 张卡继续稳跑（仅降速、不报错）；
     - `single_card_turn_yield`（仅持有 1 张唯一在线卡且前台高优票据等待）：当前原子分片结束即 `cap release --unload-self` 礼让 1 回合，待需求票据清空或有界等待后自动重新拿卡继续跑；
     - 无跨服务竞争后，下一批次/弹性探测自动扩回 `N/N` 全卡满速。
4. **全生图/交互消费端统一接通等待退让（`app/opl-image-lab`、`app/qwen-image-edit-nsfw`、`app/opl-tavern-lab`）**：
   - `opl-image-lab` 与 `qwen-image-edit-nsfw` 的默认策略从 `on_busy="failover"` 升级为 **`on_busy="wait"`（`--wait-timeout 45 --allow-wake`）**，通过登记 `gpu_demand.json` 触发 AutoCast 几秒内缩容腾卡并同步唤醒休眠卡；仅超时 `45s` 仍不可用才切本地 Mac MPS（若允许）或返回含占用者与剩余 TTL 的清晰人话提示。
   - `opl-tavern-lab` 保持 Stage 1 瞬时拿空闲卡 → Stage 2 `on_busy="wait"`（`45s`，触发 AutoCast 退让 + 并发 WoL）→ Stage 3 本地 Mac MPS 兜底的三段式不阻断链路，并补充端到端回归测试。
5. **控制台避让可视化（`app/opl-fleet-bridge`）**：
   - 在 `FleetGPUConsoleStore.swift` 与 `FleetConsoleViews.swift` 的 Tab 1（`Nodes`）与 Tab 4（`Activity & Leases`）解析并展示 `balance_zone` / `waiting_demand` 实时横幅与胶囊（例如：`动态避让中 · tts 正在从 2 卡缩容至 1 卡礼让 image.anime_nsfw`）。

##### v2.3 生产级稳定性与防误伤加固（目标态 · Phase 5）

1. **同机死进程 PID 自动回收（防崩机锁卡）**：
   - `cap acquire` / `gpu acquire` / `lease acquire` 支持显式 `--owner-pid <pid>` 或环境变量 `OPL_FLEET_OWNER_PID`（**严禁把瞬时 `opl-fleet-core` CLI 自身的 PID 误记为持有者 PID，且忽略 `<= 1` 的非法 PID**），连同控制器主机名 `owner_host` 写入租约记录。
   - 在 `gpu status` / `cap acquire` / `gpu acquire` / `lease reap` 时，对 `owner_host == 当前控制器主机` 且携带有效 `owner_pid` 的活跃租约执行微秒级 `libc::kill(pid, 0)` 存活探测：仅当返回 `-1` 且 `errno == ESRCH` 时即刻自动回收（`reason: "owner-pid-dead"`，递增 `generation` 并记审计），遇 `EPERM` 视为存活绝不误杀。
2. **桌面/客厅游戏主机占位防打扰守卫（`occupancy_required`）**：
   - `gpu_arbiter.rs` 读取 `nodes.json` 的 `scheduling.occupancy_required`（向后兼容默认 `false`）与 `idle_threshold_seconds`；对 `occupancy_required: true` 的节点（如客厅 `WS-3090` / `gaofeng-nuc` Playnite 游戏主机），在零 SSH、零额外 RTT 的热路径计算**未注册非 AI 显存占用** `unaccounted_vram_mib = vram_used_mib - sum(registered_ai_service_vram_mib)`。
   - 当 `unaccounted_vram_mib >= OPL_FLEET_DESKTOP_OCCUPIED_VRAM_MIB`（默认 `3584 MiB`，远高于 Windows WDDM 桌面空载 ~1.5 GiB，可灵敏拦截 3D 游戏/重图形负载）或存在显式占位信号时，节点标为 `desktop_occupied: true`、`desktop_occupied_reason: "unregistered_vram_busy"`；选卡默认跳过该节点（`skip_reason: "desktop_occupied"`）且严禁驱逐，仅显式传入 `--force-occupied` 时覆写。
3. **放宽唤醒等待上限 & 锁外慢卸载（消除跨卡串行阻塞）**：
   - 将 `--wait-timeout` 合法范围从 `clamp(1, 60)` 放宽至 `clamp(1, 180)`（默认仍为 `60s` 保持兼容；需求票据 TTL 同步扩至 `(wait_timeout + 15).min(210)`），完整覆盖 S4 冷唤醒（35–55s）叠加服务就绪与对端退让周期。
   - 将 `evict_idle_services_on_node` 的跨网 HTTP `/api/free`、`/unload`、显存归零轮询与 SSH `systemctl stop rp-llm` 移出全局 `controller/gpu_arbiter.lock`（改用每节点粒度锁 `controller/gpu_node_<node_id>.lock` 或短时 pending 预占，卸载并核验显存后再在 `leases.lock` 内复核提交或回滚），彻底消除一卡卸载阻塞另一张卡并发申请的串行瓶颈。
4. **交互客户端零空捏租约（`sticky_warm` 优先）**：
   - 交互式短请求客户端（如 `opl-tavern-lab` `tts_bridge.py`）默认单次完成后即归还租约（`DEFAULT_LEASE_IDLE_RELEASE_SEC = 0.0`，`unload_self=false`），依托服务端 `180s` `sticky_warm` 与 `~50 ms` `warm_hit` 复拿消除客户端空捏租约造成的假忙阻塞；如调用方显式开启非零缓释期，必须在缓释期内监听 `gpu_demand.json`，遇跨服务需求立即松手。

#### 原语 2 · 批处理/弹性突发计算作业（类似 `docker run --rm` 跑完即毁）

```text
opl-fleet run --prefer gpu [--tier auto|lan|hpc|colab] [--min-vram-gb N] -- <command>
```

自动路由策略：
- `<=24 GB` 且局域网空闲 → **Tier 1**（`WS-4090` / `WS-3090`）；
- `>24 GB` 或长耗时科研批处理（且 VPN 可达）→ **Tier 2**（HPC Slurm Adapter，预检 `/agent/status.json`，1-GPU 起步）；
- 局域网与 VPN 均不可达，或临时一次性突发实验 → **Tier 3**（Google Colab CLI Adapter，`colab run --gpu ...` 跑完即毁）。

### 三层共享 GPU 显存协同架构

```text
自研业务仓（opl-image-lab / opl-tavern-lab / opl-autocast / 未来新项目）
        │
        ▼  原语 1：opl-fleet cap <acquire|renew|release|status>（底层委托 opl-fleet gpu）
┌────────────────────────────────────────────────────────────────┐
│ L2 · OPL Fleet 唯一 GPU/VRAM 仲裁者（opl-flow + opl-fleet-core）│
│   · 读取 nodes.json cuda_services + capabilities.json          │
│   · 签发 Lease v3（gpu-exclusive）+ 热模亲和打分 + 温控/游戏避让 │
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

#### L1 · 常驻服务自清理基线（已落地 · Track A）

即使仲裁器离线或调用方异常崩溃，每个常驻 CUDA 守护进程也必须在 `120–180s` 空闲后自行归零显存：

| 服务 | 端口 | 自释机制 | 策略基线 | 状态 |
| :--- | :--- | :--- | :--- | :--- |
| `opl-image-comfy` | `28189` | `opl_idle_unload` + `POST /api/free {"unload_models": true, "free_memory": true}` | `OPL_COMFY_IDLE_UNLOAD_SEC=180`（实测空闲 ~32 MiB） | 已落地（Track A） |
| `opl-tts-cuda` | `18940` | `OPL_TTS_IDLE_UNLOAD_SEC=180` + `POST /unload` | 空闲 180s 自动释放（`workers_loaded=0`） | 已落地 |
| `immich_ml_cuda` | `3003` | 上游零魔改环境变量 | `MACHINE_LEARNING_WORKERS=1`、`MACHINE_LEARNING_MODEL_TTL=120`、`MACHINE_LEARNING_MODEL_ARENA=false` | 已落地（Track A） |
| `rp-llm`（27B） | `8080` | `systemd --user stop` | 独占 18–20 GiB，切离模式或空闲回收立即停止 | 已落地 |

#### L2 · 节点注册表 Schema 扩展（`opl-instance-gaofeng/fleet/nodes.json`，Phase 1）

在 `nodes.<node_id>.compute_workload` 下新增 `cuda_services` 数组（消费端遵循开放向前兼容，忽略未知字段；端点统一使用 `{host}` 占位符，禁硬编码私网 IP）：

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

#### L3 · 宿主电源、PortProxy 与 S4 休眠闭环（Phase 1）

1. **`IDEMPOTENT_PORTPROXY_PS1` 动态覆盖**：`opl-flow/scripts/fleet/fleet_workload.py` 从硬编码 `18930/18940/8095` 扩展为动态读取 `cuda_services` 全部注册端口（覆盖 `18930`、`18940`、`28189`、`3003`、`8095`），WSL2 重启换 IP 后自动幂等续接、未变则 0 RST NO-OP。
2. **S4 休眠看门狗与 `keepawake`**：休眠判定除现有 `active_lease`、`:18930`、`:18940`、GPU 功耗外，新增检查 ComfyUI `:28189/queue` 的 `queue_running` / `queue_pending`，杜绝生图途中整机休眠。

### 2.4 三层解耦与共享管线多槽 / 双轨波次调度（v3.0 · 借鉴 GAIE / `llm-d` EPP / AIBrix）

对照 2025–2026 社区两级调度与推理网关范式（Kubernetes Gateway API Inference Extension `GAIE`、`llm-d` Endpoint Picker `EPP`、AIBrix Data-Plane Bypass），AI 推理服务因**权重/缓存有状态**而不能由无状态负载均衡盲目轮询，同时业务应用也**严禁**自带选机与资源账本。OPL 将全链路彻底拆为职责正交的三层：

| 层级 | 社区对标 | OPL 唯一归属 | 核心职责 | 明确**禁止**越界 |
| :--- | :--- | :--- | :--- | :--- |
| **L1 · 粗粒度算力底座** | Kubernetes / Slurm | `opl-flow` + `opl-instance-gaofeng`（`fleet/nodes.json` / `capabilities.json` / `models.lock.json`） | 唯一花名册、电源/WoL/S4 休眠、`desktop_occupied` 占位防打扰、PID 崩机自愈、跨应用硬互斥 | 不懂业务季/集/合规、不管单集微批 |
| **L2 · 模型感知推理与媒体网关** | `GAIE` + `llm-d` EPP / AIBrix | `opl-fleet-core gateway`（`127.0.0.1:18945`，纯标准库 Rust） | 子模型亲和钉扎、双轨波次调度（`batch_primary`/`batch_overflow_flex`、Drain-before-Switch、实时 `prio >= 800` 抢占）、共享管线多槽租约、TTS 透传代理（`:18945`）、Render Endpoint Picker（`/v1/route` 大视频直传零拷贝）、MPS 兜底 | 不感知业务 DAG/剧本/平台审核规则 |
| **L3 · 业务控制面与纯引擎** | Dagster + 无状态客户端 | `opl-content-matrix`（状态机/Early Cutoff/同质 `cohort` 出队）、`opl-autocast`（纯渲染/配音，只认单一网关 URL） | 声明意图（`capability`、`backend`、`track`、`cohort`）并执行业务计算 | **严禁**读 `fleet.yaml`、直连单卡 IP、自建第二套硬件槽位账本或覆写选机结果 |

**共享管线多槽租约（Shared-Service Multi-Slot Leasing）**：
- 在 `nodes.json` 的 `cuda_services[id="tts"]` 与 `capabilities.json` 中声明 `concurrency_mode: "shared_pipeline"` 与 `max_shared_slots`（如 `6`，与引擎 `pipeline_slots` 对齐）。
- **同服务同后端可并发共享**：同一 `(service_id, shared_backend)` 在未满 `max_shared_slots` 时允许多个租约并发共享同一张卡（写入 `exclusive_node: false`、`shared_service`、`shared_backend`），按 `-35 * active_shared_count` 负载均衡微调自动把 12 并发 `tts.zh` 均匀打成 `6 primary + 6 flex`，喂满卡内 `DynamicBatchCoalescer` 56-beat 微批（双卡实测 `1,685–1,988 ep/h`）。
- **跨服务/跨后端严格互斥**：任何异类服务（`tts` vs `comfy` vs `rp-llm`）或同服务异构后端（`breeze_tts_2` vs `voxcpm_2`）严格互斥，遵守 `pinned_backends`（如主批处理卡钉扎 `breeze_tts_2`）与 Drain-before-Switch（在途不清零绝不切换权重）。
- **Balance Zone 按卡去重**：`compute_demand_and_directives` 按 `(service_id, node_id)` 去重计数，同一卡上 6 条共享 TTS 租约只算占 **1 张卡**；遇 `comfy`/`rp-llm` 需求时准确产出 `target_max_cards: 1`、`yield_nodes` 优先退让 `batch_overflow_flex`，保留 `batch_primary`。

### 2.5 本机回环 L2 通用能力推理与媒体网关契约（`opl-fleet-core gateway :18945`，v3.1）

- 启动：`opl-fleet-core gateway [--listen 127.0.0.1:18945] [--max-threads 64]`（纯 stdlib Rust，仅依赖 `libc` + `serde_json`，LaunchAgent 常驻 `KeepAlive=true`）。
- **v3.1 后台巡检、离线退避与 `< 1 ms` 热路径内核**：
  - 启动 `opl-fleet-probe` 后台线程每 `2s` 异步并发巡检全部 GPU/Render 节点与本机 Tier 0 双端口（`:28189` + `:8188` ComfyUI、`:18940` TTS、`:3003` Immich ML），网络探测严格在 `Arc<RwLock<ClusterState>>` 写锁外执行；初始阶段通过 `Condvar` 预热（`<= 300 ms`）+ 静态 `nodes.json` 骨架兜底，保证 `t=0` 热响应 `< 1 ms`。
  - 离线/休眠节点采用指数退避 `min(15, 2 * 2^(failures - 1))` 秒（`2->4->8->15s`，支持 `OPL_GATEWAY_OFFLINE_BACKOFF_MAX_SEC` 覆写），并在 `allow_wake` WoL 唤醒时立即清零退避；Render 节点预检收紧为非阻塞 `450ms` connect / `600ms` I/O。
  - `LeaseMirror` 通过 `<20µs stat()`（`mtime_ns + size`）感知 `leases.sqlite3` / `-wal` / `gpu_demand.json` 变化并受单调 `generation` 守卫保护；Tier 0 `local` 命中时在内存 `LocalPinMap` 签发 `local-...` 轻量钉扎令牌防止多步工作流漂移；网关绝不代填自身 PID 作为缺失的 `owner_pid`，且 `6+6` 并发突刺直接在 `ClusterState` + `leases.lock` 内零探针原子合批，杜绝分裂与 `503`。
- **声明式端点**：
  1. `GET /healthz`：`< 1 ms` 返回网关版本（`3.1.0`）、监听地址、`probe_cycle`、活跃请求与共享/本地租约计数。
  2. `GET /v1/status`：`< 1 ms` 零网络探针返回 `ClusterState` 全量 `gpu_nodes`（含 Tier 0 `local`）+ `render_nodes` + `balance_zone` + `waiting_demand` + `cluster_capacity`。
  3. `POST /v1/route`（全能力 Data-Plane Picker）：输入 `{"capability": "<any_registered_cap>", "node": "auto|local|<id>", ...}`，`< 1 ms` 覆盖 `capabilities.json` 全部能力（含 `render.*`、`tts.*`、`image.*`、`llm.*`、`photo.restore` 及 Tier 0 `local` 回落），返回排序后的健康端点与评分。
  4. `POST /v1/leases/{acquire,heartbeat,release}`：完整 HTTP 租约生命周期接口，支持 `wait`/`failover`/`reject`、`allow_wake`、`owner_pid`、`model`（含 `rp-llm` `start_hook` 按需冷启与 CAS 失败 `unload_hook` 回滚）以及 `local-...` 本地钉扎令牌 CAS 续期/注销。
  5. `ANY /v1/cap/{capability}[/{*upstream_path}]` & `POST /v1/chat/completions`：通用零缓冲流式代理（8 KiB 栈缓冲逐帧 `flush()`、支持 `Expect: 100-continue`、剥离 chunked 冲突 `Content-Length`、严格校验 `0\r\n\r\n` 不伪造截断终止块、下游写超时 `>= 600_000 ms`），支持 `resolve_service_bearer_token` 自动注入（严禁日志打印 Token）、`X-Opl-Lease-Id` + `X-Opl-Node` 跨服务校验钉扎代理（`409 invalid_bound_lease`）与托管模式 `GatewayHeartbeatGuard` 后台心跳保活（支持 `>5 min` 长流任务）。
  6. `POST /v1/tts/synthesize-shard[?...]`（别名 `/synthesize-shard[?...]`）：保持 v3.0 100% 向前兼容，复用 v3.1 流式与心跳内核。

---

## 3. 性能与延迟架构：精准 Rust 热路径 vs Python 控制面

### `WS-M5` 实测基线（2026-12-29）

| 调用路径 | 实测耗时 | 瓶颈归因 |
| :--- | ---: | :--- |
| `opl-fleet-core lease show`（现有 Rust 二进制 `v0.4.0`，仅 `libc` + `serde_json`） | **15.5 ms** | 原生文件锁 + JSON 解析，零解释器开销 |
| `opl-fleet lease show`（Python 入口 `os.execv` 转交 Rust） | **75.0 ms** | ~60 ms 纯 CPython 启动税 |
| `opl-fleet-core workload probe`（2 节点启动探测） | **5.9 ms** | 进程启动极轻 |
| 直连局域网 HTTP `GET :28189/queue`（`WS-4090` / `WS-3090`） | **27.7 ms / 29.2 ms** | 局域网单次 RTT |
| `opl-fleet --help`（Python + Typer/Pydantic） | **355.8 ms** | 依赖导入税 |
| `opl-fleet select --prefer gpu --gpu-api cuda --include-on-demand`（Python 全路径） | **914.8 ms** | 解释器 + Pydantic + 串行探针税 |

### 是否使用 Rust 的架构裁决（数据驱动，绝不盲目重写）

- **✅ 必须走 Rust 热路径与单栈真相源（精准扩展现有 `native/opl-fleet-core`）**：
  仓库已内置零重依赖（仅 `libc = "0.2"` + `serde_json = "1.0"`，禁引 `tokio`/`reqwest` 等重型依赖）的 `native/opl-fleet-core`，作为 `gpu`/`cap` 仲裁热路径的**唯一真相源**：
  1. `gpu status` / `gpu probe` / `gpu demand` / `gpu evict` / `gpu renew` / `gpu release` 与 `cap resolve` / `acquire` / `renew` / `release`：纯本地 JSON 解析 + 多线程/非阻塞并发局域网 HTTP 探测（1 RTT ≈ 35–50 ms，零 `curl` 子进程扇出，零 SSH）；
  2. **删除 Python 双栈重复仲裁实现（v2.3）**：`scripts/fleet/fleet_gpu.py` 从 2,630 行瘦身为 `<= 400` 行极薄 Rust CLI 委托门面与常量兼容层，消除 Rust/Python 行为漂移（例如 PR `#155` TTS `/unload` Bearer 鉴权仅在 Rust 落地而 Python 缺失的漂移）；缺二进制时返回清晰结构化错误指引 `cargo build --release`，不再维护第二套 Python 仲裁逻辑；
  3. **SQLite `lease_audit` 增量写入（v2.3）**：`save_lease_store` 禁止每次 `acquire`/`renew`/`release` 先 `DELETE FROM lease_audit` 再全量重插 200 行，改为单条增量 `INSERT` + 单条 `DELETE ... WHERE seq NOT IN (SELECT seq FROM lease_audit ORDER BY seq DESC LIMIT 200)`，消除 200× WAL 写放大；
  4. **Tier 0 本机 MPS 纳入统一快照（v2.3）**：`opl-fleet-core gpu status` 增加对控制器本机 Apple Silicon 本地服务的只读探测（loopback `<= 45 ms` 探测 `:18940/healthz` Breeze TTS MPS、`:8188/queue` 本地 ComfyUI MPS、`:3003/ping` Immich ML CoreML），输出标明 `tier: "local"`、`gpu_api: "mps"`、`scheduling_eligible_cuda: false`（不误入 Tier 1 CUDA 选卡打分），让 CLI 与控制台共享同一事实源；
  5. **`<1 ms` 只读原子快照**：在 `~/.local/state/opl-fleet/gpu_status_snapshot.json`（与现有 `lease_snapshot.json` 并列，默认 TTL `3–5s`，可用 `--fresh` 穿透）原子落盘，供菜单栏与高频轮询零网络读取。
- **❌ 不要用 Rust 重写冷路径/重 I/O 路径**：
  `fleet_reconcile.py`、`fleet_model_cache.py`、`fleet_workload.py` 部署审计、Tier 2/3 Slurm/Colab 适配器、零依赖单文件共享客户端 `scripts/fleet/opl_fleet_client.py`（`<= 450` 行，支持 `OPL_FLEET_GATEWAY_URL` HTTP `:18945` 网关客户端与隔离单测 CLI 双栈）以及 `run_history_archive/YYYY-MM.jsonl` 月度自动 gzip 压缩与保留期裁剪（默认保留近 3 个月，`OPL_FLEET_ARCHIVE_RETENTION_MONTHS` 可配）继续留在 Python。模型加载（3–10 s）、WoL/S4 唤醒（35–45 s）、局域网权重同步（30–60 s）与 Slurm/Colab 作业（分钟级）全属 I/O 主导，Rust 重写收益 `<0.5%`，却会让维护面翻倍。

### 比换语言收益更大的 5 项数据面与调度优化

1. **热模亲和调度（Warm-Model Affinity Scoring）**：选卡打分时若某卡已驻留目标能力/模型且空闲，先给予 `warm_hit (+300)` 亲和加分，再比硬件原始优先级——例如宁可将 `image.anime_nsfw` 派给已热驻留的 `WS-3090`（**3.8 s**），也不去驱逐正热驻留 `TTS` 的 `WS-4090`（冷启 + 驱逐 **~14 s**），单次请求直接省 **6–10 s**。
2. **零 SSH 热调度回路**：常规 `gpu status / acquire / evict` 只走局域网直连 HTTP 与本地 `FileFlock` 锁文件；SSH 仅留给冷态 `systemd` `rp-llm` 启停与 `reconcile`/`deploy`。
3. **有界并发探针 + S4 不误唤醒**：节点探测并发执行并强制 `1.2s` TCP 预检（`connect_timeout`），休眠节点快速失败返回 `sleeping`，既不发魔术包误唤醒也不拖慢健康节点。
4. **粘性热释放（Sticky Warm Release）**：默认 `cap release` 毫秒级释放租约（`<30 ms`），交由 L1 `180s` 空闲 TTL 暂留热权重以承接连续交互回合，消除反复冷热抖动；仅在显式 `--unload-self` 或异类服务抢占时立即清场。
5. **单飞合并锁 + 局域网 P2P / NAS 优先分发**：使用 `FileFlock` 对并发探测/申请做单飞防雪崩；`model sync` 优先从局域网已就绪对端节点或 NAS 缓存同步权重，最后才回退公网下载。

### 端到端延迟 SLO 目标

| 操作路径 | 目标延迟 SLO | 说明 |
| :--- | :--- | :--- |
| `gpu demand`（只读查询） | `< 10 ms` | 读 `gpu_demand.json` 与活跃租约计算退让指令 |
| `gpu status`（读快照） | `< 15 ms` | 读 `gpu_status_snapshot.json`（TTL `3–5s`） |
| `gpu status --fresh` | `< 80 ms`（在线）/ `< 1.3 s`（含休眠节点） | Rust 并发直连 LAN HTTP + `1.2s` TCP 预检 + `<=45 ms` 本机 MPS 探测 |
| `cap acquire`（热模命中，无驱逐） | `< 120 ms` | 含选卡 + `FileFlock` 写租约 + 返回端点 |
| `cap acquire`（含空闲对端协作驱逐） | `< 3 s` | 含锁外礼貌 `POST /unload` 与二次显存确认 |
| `cap release` / `gpu renew` | `< 15 ms` | 增量写入 `lease_audit`，默认不阻塞等待同步卸载 |

---

## 4. 双形态桌面台 + 移动端全景可视化（单一事实源 → 三层零重叠分工）

不新建独立 App 或第三套监控站，所有展示端严格消费同一只读事实源——`opl-fleet-core gpu status`、`<1 ms` 原子快照 `~/.local/state/opl-fleet/gpu_status_snapshot.json`、`nodes.json` / `capabilities.json` / `models.lock.json`、`opl-fleet model sync --check` 与 `opl-fleet-core runs`：

- 统一快照字段：`observed_at`、`balance_zone`、`waiting_demand[]`、`nodes[]`（含原生 `tier: "local"` 本机 MPS 节点与 Tier 1 CUDA 节点，提供 `power_state`、`desktop_occupied`、`desktop_occupied_reason`、`vram_used_mib`、`vram_total_mib`、`temp_c`、`active_leases[]`、`services[]`（`id`、`state: unloaded|warm_idle|busy`、`idle_ttl_remaining_sec`、`active_model`、`version_drift`））。

| 展示端 | 形态与职责 | 关键呈现与允许操作 | 载体与约束 |
| :--- | :--- | :--- | :--- |
| **Tailscale 形态 · 菜单栏 Popover** | `OPL Fleet Bridge.app` `.fleet`「多机舰队」Tab（0.2 秒抬眼速览） | 极简 3–5 行核心卡（`WS-4090` / `WS-3090` / `WS-M5` 显存条、活跃占用者/任务、`释放空闲显存` / `唤醒` 两个快捷按钮），顶部提供醒目 **「打开舰队控制台 ⌘O」** 入口 | 扩展现有 `FleetBridgeStore.swift` / `FleetBridgeViews.swift` |
| **OrbStack 形态 · 独立原生 macOS 主窗口** | `OPL Fleet Bridge.app` 内置 `FleetConsoleWindowController` + SwiftUI `NavigationSplitView`（macOS 14+） | 完整呈现节点算力（含原生 Tier 0 节点与 `桌面/游戏占用避让中` 柔和胶囊）、实时负载、AI 服务、模型/运行时版本（`model sync --apply` 长超时 `1800s` + 防重入/取消）与租约任务流（详见下方 4 栏架构）；平时关窗隐藏回菜单栏，记忆窗口几何尺寸（`NSWindow.FrameAutosaveName`） | 复用现有已签名 + Sparkle 2 的 `OPL Fleet Bridge.app`（`BridgePanels`），**严禁另起第二个 `.app`、新增 TCC 身份或多余常驻守护进程**；`scripts/build-macos-app.sh` 须以 `create_dmg_with_retry`（3 次退避重试 + 残留卷清理）包裹 `hdiutil create`，根治 `macos-26-intel` CI 竞态 |
| **移动端/外网全景 · `status.medopl.com/fleet`** | 外出手机查看家庭与科研集群全局负载 | 复用现有 45s 单点采集器 `opl-instance-gaofeng/operations/tools/status-private-telemetry/opl-fleet-status-telemetry.py`（**零新增常驻守护进程、零改云端鉴权、保持 AES-256-GCM 私有空间隔离**）；在 `WS-4090`/`WS-3090`/`WS-M5` 卡片附带只读活跃 AI 服务/租约胶囊、Phase 4 `balance_zone` / `waiting_demand` 避让态与 `desktop_occupied` 占位态，并优先读取 `fleet/nodes.json` 节点规格（硬编码 `default_gpu_specs` 仅留作缺失兜底），可选附带 `https://hpc.fenggaolab.org/agent/status.json` 空闲卡摘要 | 扩展现有 Python 采集脚本 |
| **氛围屏 · `OPL Fleet Cockpit`** | 客厅/桌面环境只读展示 | 保持只读氛围屏定位，消费现有遥测，**不重复堆叠控制按钮或调度策略** | 零架构变更 |

### OrbStack 风格原生主窗口信息架构（4 栏导航）

| 左侧导航（对标 OrbStack） | 展示内容与详情抽屉 | 可执行轻量操作 |
| :--- | :--- | :--- |
| **1. 算力节点（`Nodes` · `⌘1`）**<br><sub>对标 Machines</sub> | 按 **Tier 0 / 1 / 2 / 3** 分组列出全部注册节点（`WS-M5`、`WS-4090`、`WS-3090`、`WS-M4MAX`、`FengGao Lab HPC`、`Google Colab`）；列表显示电源态圆点（`online` / `sleeping` / `offline`）与迷你显存条；右侧详情展示芯片/显存硬件规格、实时 CPU/内存/GPU 利用率与温度、**按 AI 服务分段的显存归属条**、当前租约与倒计时 | 唤醒（WoL）、一键释放该卡空闲显存、强制新鲜刷新（`⌘R`）、复制 SSH / 打开终端 |
| **2. AI 服务（`Services` · `⌘2`）**<br><sub>对标 Containers</sub> | 按逻辑能力别名组织（`image.anime_nsfw`、`image.realistic_nsfw`、`image.edit_nsfw`、`tts.zh`、`llm.rp_local`、`immich-ml`、`photo.restore`）；展示部署节点矩阵、实时状态胶囊（`unloaded` / `warm_idle · 倒计时` / `busy`）、当前租约归属与绑定端点 | 探活测试、礼貌卸载（**仅空闲时可点；忙中自动禁用并提示原因**） |
| **3. 模型与版本（`Models & Versions` · `⌘3`）**<br><sub>对标 Images</sub> | 直读 `models.lock.json` + `opl-fleet model sync --check` + `workload health`：矩阵式展示「逻辑能力 → 锁定模型版本（如 `WAI v16 + DMD2` / `Diving ILXL Real Asian v7`）→ 运行时版本（ComfyUI / PyTorch / `opl_idle_unload` / Immich ML）→ 各节点对齐态（已对齐 / 漂移 / 可清理旧版）→ 上游新版本角标」 | 同步缺失节点、一键清理废弃权重（二次确认）、检查上游更新（内联进度 + 日志抽屉） |
| **4. 租约与任务流（`Activity & Leases` · `⌘4`）**<br><sub>对标 Logs/Stats</sub> | 顶部为**实时活跃租约表**（节点、占用方/任务、能力、优先级、已占时长、剩余 TTL、互斥标签）；下方为**最近调度流水**（直读 `opl-fleet-core runs`，标明热模命中 vs 协作驱逐、目标卡、调度耗时 ms、终态，支持 `.searchable` 按节点/状态/关键词检索） | 排查卡显存、安全手动归还过期/孤儿租约 |

### 产品级界面成熟度验收红线（macOS Apple HIG / OrbStack 标准）

1. **原生视觉克制**：macOS 14+ 原生 `NavigationSplitView` + 侧栏标准半透明材质（vibrancy / `.ultraThinMaterial`）、清晰字阶与呼吸留白、统一 SF Symbols，严禁廉价粗边框、霓虹渐变或拥挤表格；所有数值（显存、温度、百分比、ms、倒计时）强制 `.monospacedDigit()` 防跳动；完整适配 Light / Dark Mode 与 High Contrast。
2. **六态完整闭环**：`在线运行`、`S4 休眠（含预计唤醒耗时说明）`、`离线不可达`、`未配置或快照过期（显式标出 last_observed_at）`、`异步执行中（内联进度与防重入禁用）`、`可恢复错误（人话原因 + 重试/修复建议）`——严禁裸吐 JSON 栈或空白死页。
3. **毫秒级零阻塞交互（`SE-R2` / `SE-R4`）**：`@MainActor` 严禁同步 `Process.waitUntilExit` 或同步网络 I/O；默认直读 `gpu_status_snapshot.json`（`<15 ms`）并异步刷新，窗口关闭或最小化时自动暂停高频刷新计时器。
4. **完整键鼠与零抢焦**：支持 `⌘O`（打开控制台）、`⌘1`–`⌘4`（切换四栏）、`⌘R`（强制新鲜探活）、`⌘F`（搜索过滤）、`⌘W`（隐藏回菜单栏）；仅在用户主动点击/触发快捷键时前置窗口，后台刷新绝不抢焦点。
5. **开源仓零隐私泄露**：`app/opl-fleet-bridge` 源码、SwiftUI Preview 与单测 Fixture 严禁写死私人主机名、LAN/Tailnet IP 或本机绝对路径，所有真实节点与服务均从运行态快照动态驱动。

---

## 5. 声明式 AI 能力与模型/运行时版本治理

根治“模型已升 V16、节点仍跑 V14、多个仓库各写死文件名”的两个根因——**逻辑别名解耦 + 声明式锁文件同步**：

### 1) 逻辑能力别名清单（`opl-instance-gaofeng/fleet/capabilities.json`）

业务代码只引用逻辑能力名（如 `image.anime_nsfw`、`image.realistic_nsfw`、`image.edit_nsfw`、`tts.zh`、`llm.rp_local`、`photo.restore`），以后换代模型只改这一处声明：

```json
{
  "schema": "opl_fleet_capabilities.v1",
  "capabilities": {
    "image.anime_nsfw": {
      "service_id": "comfy",
      "min_vram_gb": 10,
      "allowed_tiers": ["lan", "local"],
      "default_model_ref": "wai-illustrious-sdxl@v16-dmd2",
      "params_profile": "fast_dmd2_6step",
      "allow_cloud_fallback": false
    }
  }
}
```

### 2) 声明式模型锁文件（`opl-instance-gaofeng/fleet/models.lock.json`）

像 `package-lock.json` 一样精确锁定 `model_ref`、`version`、`files[]`（`relpath`、`bytes`、`sha256`、`upstream_url`）、`target_groups`（`gpu-cuda` / `apple-mps`）、可选 `models_dir_by_group`（按服务覆盖默认目录，缺省回落 `target_groups.<group>.models_dir`，100% 向前兼容）与 `deprecated_files[]`（如已淘汰的 v14 权重）。

- **100% 能力覆盖率门禁（v2.3）**：`capabilities.json` 中注册的**全部 6 项 `default_model_ref`**（`wai-illustrious-sdxl@v16-dmd2`、`diving-illustrious-real-asian@v7`、`qwen-image-2.1-turbo@int8`、`breeze-tts-2@v3.0.0`、`rp-local-27b@q4_k_m`、`codeformer-ddcolor@v1`）都必须在 `models.lock.json` 中存在对应条目，并由 `opl-instance-gaofeng/tests/test_fleet_gpu_registry.py` 强制校验。所有 `bytes` / `sha256` 必须来自真实磁盘核验，**严禁伪造未实测哈希**。

### 3) 版本同步与更新雷达 CLI（复用扩展 `fleet_model_cache.py` 与 `fleet_workload.py`）

- **`opl-fleet model sync [--check | --apply | --prune-deprecated]`**：自动巡检 `WS-4090`、`WS-3090` 与 Mac 权重漂移（支持 `models_dir_by_group` 覆盖）；缺失文件**优先通过局域网对端节点或 NAS 缓存同步**（避免每台机器重复拉取公网）；原子落盘并核验精确字节数与 SHA-256；支持一键清理 `deprecated_files`。
- **每日在线被动漂移巡检（v2.3）**：`opl-fleet reconcile` 每日报告中自动附带轻量 `model sync --check` 摘要——**仅检查已处于 `online` 状态的节点，严禁发送 WoL 唤醒 S4 休眠主机**。
- **`opl-fleet workload health / sync` 扩围**：在现有 `opl-renderd` / `opl-tts-cuda` 之外，纳入 ComfyUI 版本、PyTorch/CUDA 基线、`opl_idle_unload` 插件一致性与 Immich ML 镜像/环境变量基线审计。
- **`opl-fleet model check-updates`（周常只读雷达）**：定期探测上游模型 Release/修订并输出人工审阅摘要。**铁律：严禁在无人工画质/效果拍板的情况下全自动热升级 AI 权重。**

---

## 6. 分期跨仓收敛路线图（先删重瘦身，再增能力）

按**基础层 → 注册表 → 业务消费端**严格依赖顺序逐仓 PR 落地（每仓走分支 → 本地验证 → CI 全绿 `CLEAN` → 合入 `main`）：

### Phase 1 · P0 · 统一仲裁、Rust 热路径与三主力仓瘦身（已完成 · 已合入 `main`）

| 顺序 | 仓库 | 现状问题 | 具体改造范围 | 验收标准 |
| :--- | :--- | :--- | :--- | :--- |
| **B1** | `opl-flow` | 已有 `fleet_lease.py` v3、`fleet_workload.py` 与 `native/opl-fleet-core`，缺 `gpu`/`cap` 仲裁层；PortProxy/S4 漏 `:28189/:3003` | 新增 `scripts/fleet/fleet_gpu.py` 并在 `opl_fleet.py` / `fleet_cli.py` 注册 `gpu <status/acquire/renew/release/evict>` 与 `cap <acquire/renew/release/status>`（支持 `--on-busy failover|wait|reject` 与热模亲和）；扩展 `native/opl-fleet-core` 承接热路径 `gpu status/probe/evict/renew/release`、`cap resolve` 与原子 `gpu_status_snapshot.json`；更新 `fleet_workload.py` 动态 `IDEMPOTENT_PORTPROXY_PS1`（`18930/18940/28189/3003/8095`）与 S4 `:28189/queue` 检查；补齐 `tests/test_fleet_gpu.py` 与 Rust 单测 | 满足 §3 延迟 SLO；覆盖并发租约争抢、热模亲和路由、空闲对端驱逐、忙中不打断/failover、显存不足回滚、过期自动回收 |
| **B2** | `opl-instance-gaofeng` | `fleet/nodes.json` 未声明 `cuda_services`；缺能力/模型清单；`WS-4090` 库存易陈旧 | 在 `fleet/nodes.json` 为 `gaofeng-workstation` 与 `gaofeng-nuc` 补充 `compute_workload.cuda_services`；新增初版 `fleet/capabilities.json` 与 `fleet/models.lock.json`（固化 Track A WAI v16 + DMD2 + Chroma1-HD 基线）；排查并修复 `WS-4090` 陈旧库存使 `select` 按 `WS-4090` #1 → `WS-3090` #2 排序；在 `workstation-4090-offload.md` 链接本文 | `opl-fleet gpu status` 准确列出双卡 4 类 CUDA 服务与实时显存；`select` 正确排位 |
| **B3** | `app/opl-image-lab` | `scripts/fleet_gpu_lease.py` 仍传已废弃的 `--json` 与 `--allow-interactive`，导致静默失败并无租约裸跑 | **删除**私写租约逻辑，改为薄封装调用 `opl-fleet cap acquire/release image.*`；移除硬编码单卡地址，直接消费返回端点实现 4090→3090 容灾；保留 `custom_nodes/opl_idle_unload` L1 兜底 | 并发与抢占场景均正确拿租约；Fleet 不可用时按策略报错或降级，绝不绕租直连共享卡 |
| **B4** | `app/opl-tavern-lab` | `scripts/tavern/fleet_lifecycle.py` 维护重复的候选发现、租约与对端 TTS 卸载胶水 | **瘦身** `fleet_lifecycle.py`、`scripts/image_bridge.py`、`scripts/tavern/provider_local_llm.py`，统一委托 `opl-fleet cap` 处理生图能力与 `llm.rp_local`；仅保留 Mac MPS 本地兜底、RP 业务提示与零云端 NSFW 红线；合入后执行 `opl pack link .` | 与 `opl-image-lab` / `opl-autocast` 并发无 OOM、无 409 误杀、切离 27B 自动释放 |
| **B5** | `opl-autocast`（联动 `opl-ops-content-matrix`） | `runtime/workbench/scripts/fleet_cuda_pool.py` 遇 `foreign_vram > 3072 MiB` 直接判 `gpu_vram_busy` 跳过，且默认 `OPL_TTS_UNLOAD_ON_CLOSE=0` | 重构 `fleet_cuda_pool.py` 将选卡、租约与对端清场委托给 `opl-fleet cap acquire/release tts.zh`；保留 TTS 领域分片与同步逻辑，协同 L1 `180s` TTL 释放 | 空闲 ComfyUI 驻留时自动礼貌清场并拿到算力；忙中则顺延副卡 |

### Phase 2 · P1 · 双屏可视化与声明式模型版本同步（已完成 · 已合入 `main`）

| 顺序 | 仓库 | 具体改造范围 | 验收标准 |
| :--- | :--- | :--- | :--- |
| **P2-1** | `app/opl-fleet-bridge` | 交付双形态 UI：① 精简 Tailscale 风格菜单栏 `.fleet` Popover（显存条、活跃占用、`释放空闲显存`/`唤醒` 快捷按钮 + 顶部 **「打开舰队控制台 ⌘O」**）；② 新增 OrbStack 风格 4 栏原生 macOS 主窗口（`FleetConsoleWindowController.swift` + SwiftUI `NavigationSplitView` + `Nodes`/`Services`/`Models & Versions`/`Activity & Leases` 视图 + 异步 Store，零另起 `.app`、零阻塞 `@MainActor`、零隐私泄露），严格达成 §4 产品级成熟度红线 | Light/Dark 双主题 4 栏实机截图核验无缺陷，Swift 构建、XCTest 与 `npm test` 全绿 |
| **P2-2** | `opl-instance-gaofeng` | 在 `operations/tools/status-private-telemetry/opl-fleet-status-telemetry.py` 附带只读 GPU 服务/租约胶囊与可选 `hpc.fenggaolab.org/agent/status.json` 空闲卡摘要，补齐 `test_opl_fleet_status_telemetry.py` | 零新增守护进程，`status.medopl.com/fleet` 加密私有空间可见谁在用卡 |
| **P2-3** | `opl-flow` | 落地 `opl-fleet model sync [--check|--apply|--prune-deprecated]`（局域网/NAS 优先分发 + 字节/SHA-256 原子核验）、`opl-fleet model check-updates` 周常只读雷达，并扩展 `workload audit/health` 覆盖 ComfyUI / Immich 基线 | 改一行清单即可无重复下载完成全舰队模型对齐并清理旧版 |

### Phase 3 · P2 · 科研集群/云端突发 Adapter 与长尾仓收编（已完成 · 已合入 `main`）

| 顺序 | 仓库 | 具体改造范围 | 验收标准 |
| :--- | :--- | :--- | :--- |
| **P3-1** | `opl-flow` | 为 `opl-fleet run` 接入 **Tier 2 HPC Slurm Batch Adapter**（`--tier hpc`，预检 `/agent/status.json`、BatchMode SSH、1-GPU 起步 `sbatch`、自动拉回产物）与 **Tier 3 Google Colab CLI Adapter**（`--tier colab`，封装官方 `google-colab-cli` 的 `colab run --gpu ...` 一次性执行） | `opl-fleet run --prefer gpu --min-vram-gb 40` 可平滑溢出至 HPC 或 Colab 且跑完即释 |
| **P3-2** | `app/opl-photo-restore`、`app/qwen-image-edit-nsfw` | 将长尾自研消费仓迁入 `opl-fleet cap` / `opl-fleet run`，移除任何硬编码端点或直连逻辑 | 全部核心与长尾仓统一收口至 OPL Fleet |

### Phase 4 · P0 · 弹性满速与跨服务零阻断自动避让闭环（已完成 · 已合入 `main`）

| 顺序 | 仓库 | 现状断点 | 具体改造范围 | 验收标准 |
| :--- | :--- | :--- | :--- | :--- |
| **P4-1** | `opl-flow` | `gpu_arbiter.rs` / `fleet_gpu.py` 已在 PR `#149` 实现 `gpu_demand.json` 与 `yield_requested`，但缺显式 `target_max_cards` / `yield_nodes` / `yield_mode` 与极轻 `gpu demand` 子命令 | 扩展 `native/opl-fleet-core/src/gpu_arbiter.rs` 与 `scripts/fleet/fleet_gpu.py`：输出 `target_max_cards`、`yield_nodes`、`yield_mode`（`scale_down_to_one` / `single_card_turn_yield`）；新增 `opl-fleet-core gpu demand`（`<10 ms` 只读）；完善多卡收缩与单卡回合礼让规则；补齐 Rust 与 Python 对抗单测 | 并发多卡持仓遇跨服务票据稳定产出 `target_max_cards=1` 与退让节点；单卡唯一在线遇前台高优票据产出 `single_card_turn_yield`；单测与 `verify.sh core` 全绿 |
| **P4-2** | `opl-autocast` | `_renew_loop` 未读 `yield_requested`；分片派发不看 `gpu_demand.json`；仍保留 `daemon-slot-*` 私有免租约降级旁路 | 重构 `runtime/workbench/scripts/fleet_cuda_pool.py`：删除共享 CUDA `daemon-slot-*` 无租约旁路（Fail-Closed）；`_renew_loop` 监听 `yield_requested`/`yield_nodes` 标 `draining`；每个原子分片间隙 `<1 ms` 查 `gpu_demand.json`，实现 `2→1` 停发 + 等当片结束 + `cap release --unload-self` + 余片重排至保留卡，及单卡 `single_card_turn_yield` 礼让 1 回合后自动续跑；需求清空后自动扩回全卡；补齐对抗回归单测 | 真机双卡满跑 TTS 时遇生图请求，数秒内平滑缩至 1 卡继续不报错，释放卡显存归零供生图成功出图；无竞争时可重新拉满双卡 |
| **P4-3** | `app/opl-image-lab`、`app/qwen-image-edit-nsfw` | 默认 `on_busy="failover"`，双卡忙时直接报错，不给 AutoCast 缩容让渡的机会 | 将 `scripts/fleet_gpu_lease.py`（及对应调用）默认策略改为 `on_busy="wait"`（`--wait-timeout 45 --allow-wake`）；保留 Fail-Closed 与清晰人话错误（含占用者与剩余 TTL）；补齐单测 | 双卡满载 TTS 时发起生图不再瞬间报错，自动排队触发 AutoCast 缩容并拿卡出图 |
| **P4-4** | `app/opl-tavern-lab` | 已有 Stage 2 `on_busy="wait"`，需与 v2.2 `yield_mode` / `demand` 契约对齐复验 | 核对并加固 `scripts/tavern/fleet_lifecycle.py` 与 `scripts/image_bridge.py` 的 Stage 1 → Stage 2（`wait 45s` + 并发 WoL）→ Stage 3（Mac MPS 兜底）三段式链路；补齐端到端回归测试；合入后执行 `opl pack link .` | AutoCast 双卡满载下酒馆点生图稳拿腾出的卡成功出图；单测全绿 |
| **P4-5** | `app/opl-fleet-bridge` | 控制台尚不展示 `balance_zone` / `waiting_demand` 实时避让状态 | 在 `FleetGPUConsoleStore.swift` 与 `FleetConsoleViews.swift` 的 Tab 1（`Nodes`）与 Tab 4（`Activity & Leases`）解析并渲染实时动态避让横幅与胶囊（严守零隐私泄露、`.monospacedDigit()`、Light/Dark 双主题一致） | Swift XCTest 通过 + 离屏 Light/Dark 渲染确认避让横幅清晰无截断 |

### Phase 5 · P0/P1/P2 · 生产级稳定性加固、单栈瘦身、全能力治理与极薄 SDK 收敛（v2.3 新增 · 立即执行）

| 顺序 | 仓库 | 现状短板 / 冗余 | 具体改造范围 | 验收标准 |
| :--- | :--- | :--- | :--- | :--- |
| **P5-1** | `gaofeng21cn/opl-flow` | ① 租约无 PID 探活，进程崩机锁卡至 TTL 结束；② `WS-3090` `occupancy_required` 未接入仲裁器；③ `--wait-timeout` 硬截断 60s 且慢卸载占全局锁；④ `lease_audit` 每次写全删重插 200 行；⑤ `fleet_gpu.py`（2,630 行）与 Rust 双栈漂移；⑥ `gpu status` 缺 Tier 0 本机 MPS；⑦ 缺共享薄 SDK 与月度归档压缩 | ① `main.rs` + `gpu_arbiter.rs` 落地 `--owner-pid`/`OPL_FLEET_OWNER_PID` + `owner_host` + `kill(pid, 0) == ESRCH` 即时自动 reap（禁误记瞬时 CLI PID）；② 接入 `occupancy_required` 桌面/游戏未注册显存防打扰（默认阈值 `3584 MiB`，可由 `OPL_FLEET_DESKTOP_OCCUPIED_VRAM_MIB` 覆盖，支持 `--force-occupied`）；③ 放宽 `--wait-timeout` 上限至 `180s`，将 `evict_idle_services_on_node` 移至每节点锁/锁外执行；④ `save_lease_store` 改增量写 `lease_audit`；⑤ 将 `scripts/fleet/fleet_gpu.py` 瘦身为 `<= 400` 行 Rust 委托门面（净删 ~2,000 行重复实现并迁移 `tests/test_fleet_gpu.py` 3 处直接调用）；⑥ `gpu status` 纳入本机 Tier 0 MPS 探测（`<= 45 ms` loopback，标明 `scheduling_eligible_cuda: false`）；⑦ 新增零依赖共享客户端 `scripts/fleet/opl_fleet_client.py`（`<= 250` 行），`fleet_model_cache.py` 支持 `models_dir_by_group`，`reconcile` + `opl_state_store.py` 增加非当月 `run_history_archive` 自动 gzip 压缩（默认留 3 个月）及在线被动 `model sync --check` 摘要。严格保持 `Cargo.toml` 仅 `libc = "0.2"` + `serde_json = "1.0"` | Rust + Python 单测与 `./scripts/verify.sh core` 全绿；覆盖死 PID 自动 reap、桌面占位跳过、`--force-occupied`、跨卡并发卸载无阻塞、增量写 `lease_audit`；`gpu renew`/`cap release` `< 15 ms`、`gpu demand` `< 10 ms`；`fleet_gpu.py <= 400` 行 |
| **P5-2** | `gaofeng21cn/opl-instance-gaofeng` | ① `models.lock.json` 仅锁 2/6 能力且缺上游元数据；② `opl-fleet-status-telemetry.py` 未投影 Phase 4 `balance_zone`/`waiting_demand`/`desktop_occupied` 且硬编码 `default_gpu_specs` | ① 补全 `fleet/models.lock.json` 全部 6/6 能力锁（基于真实磁盘文件记录精确字节与 SHA-256，支持 `models_dir_by_group`，严禁编造假哈希），在 `tests/test_fleet_gpu_registry.py` 增加 100% `capabilities.json` ↔ `models.lock.json` 覆盖率门禁；② 升级 `operations/tools/status-private-telemetry/opl-fleet-status-telemetry.py` 投影 `balance_zone` / `waiting_demand` / `desktop_occupied`，并优先读取 `fleet/nodes.json` 基础规格（硬编码仅作缺失兜底）；补齐 `test_opl_fleet_status_telemetry.py` | 注册表与遥测单测全绿；`opl-fleet model sync --check` 覆盖全部 6 类能力无回归；CI `CLEAN` 合入 |
| **P5-3** | `gaofeng21cn/opl-tavern-lab` | `tts_bridge.py` 朗读完空捏 `tts.zh` 独占租约 `12s` 且不看 `gpu_demand.json`，导致连点生图假忙等待；未透传 `--owner-pid` | ① `scripts/tts_bridge.py` 将 `DEFAULT_LEASE_IDLE_RELEASE_SEC` 降为 `0.0`（朗读完立即 `release(unload_self=False)` 靠服务端 `sticky_warm` 复用；若显式传入 `>0` 兼容参数则在缓释期监听 `gpu_demand.json` 秒级松手）；② `scripts/tavern/fleet_lifecycle.py` 透传 `--owner-pid <os.getpid()>`；③ 补齐 `tests/test_tts_bridge.py` 回归单测；合入后执行 `opl pack link .` | `test_tts_bridge.py` 与全量单测全绿；朗读后立即生图零 12s 假阻塞；`opl pack link` 热同步生效 |
| **P5-4** | `gaofeng21cn/opl-image-lab`、`app/qwen-image-edit-nsfw`、`gaofeng21cn/opl-autocast`、`gaofeng21cn/opl-photo-restore` | 消费端未传 `--owner-pid`；唤醒等待仍受旧 60s 限制；`opl-photo-restore` 遗留直跑脚本缺警示 | ① 四处消费端 `cap acquire` 统一透传 `--owner-pid <os.getpid()>`，需唤醒 S4 时等待预算支持 `90s`；② `opl-photo-restore` 为底层 `restore_runner.py` / `colorize_runner.py` 增加推荐使用 OPL Fleet 租约入口的警示日志；③ `opl-autocast` 合入后确认 `:18950`（`active_leases == 0`）与 `:18930`（`active_jobs == 0`）空闲再安全快进 `opl-autocast.prod` | 各仓单测与 CI 全绿；`opl-autocast.prod` 零中断同步并健康读回 |
| **P5-5** | `gaofeng21cn/opl-fleet-bridge` | ① `build-macos-app.sh` `hdiutil create` 无重试，连续两版 CI 命中 `diskimages-help` 竞态；② 控制台 `model sync --apply` 超时仅 `120s`；③ 未渲染 `desktop_occupied` 占位胶囊与原生 Tier 0 节点 | ① `scripts/build-macos-app.sh` 封装 `create_dmg_with_retry`（3 次退避重试 + 半成品与残留卷清理）；② `FleetGPUConsoleStore.swift` 将 `model sync --apply` 超时放宽至 `1800s` 并优先消费原生 `tier: "local"` 与 `desktop_occupied` 字段（完全兼容旧快照）；③ `FleetConsoleViews.swift` 渲染 `桌面/游戏占用避让中` 柔和胶囊（Light/Dark 双主题 + `.monospacedDigit()` + 零隐私泄露）。仅合入 PR，**严禁擅自打 tag 发版**（待最终验收后确认发版） | `node scripts/validate.mjs`、`swift test` 全绿；离屏 Light/Dark 渲染确认占位胶囊无截断；零私人主机名/IP/本机路径泄露 |

### Phase 6 · P0 · 三层解耦终态：L2 推理与媒体网关 `:18945` + L3 零调度客户端收敛（v3.0）

| 顺序 | 仓库 | 现状冗余 / 越界 | 具体改造范围 | 验收标准 |
| :--- | :--- | :--- | :--- | :--- |
| **P6-1** | `opl-instance-gaofeng` | 拓扑真源缺 `workload_role`/`pinned_backends`/`shared_pipeline` 与 `tts.en`/`tts.yue`/`tts.polyglot`/`render.*` 能力 | 扩展 `fleet/nodes.json` 与 `fleet/capabilities.json`，更新 `sync_autocast_fleet_topology.py`（退役 `.prod` 默认路径并透传角色/钉扎字段）与 `test_fleet_gpu_registry.py` | `test_fleet_gpu_registry.py` 全绿；`sync_autocast_fleet_topology.py --check` 零漂移 |
| **P6-2** | `opl-flow` | 仲裁器仅支持整卡独占租约，缺子模型亲和、共享管线多槽、`render.*` 路由与 `:18945` HTTP 网关 | 升级 `native/opl-fleet-core/src/gpu_arbiter.rs`（共享多槽 + 子模型亲和 + 双轨波次 + 按卡去重 `balance_zone` + `render_nodes` 路由）；新增零额外依赖 `gateway.rs`（`127.0.0.1:18945`）并注册 LaunchAgent；升级薄包装 `fleet_gpu.py` / `opl_fleet_client.py` | Rust 单元/回环集成测试 + `verify.sh core` 全绿；`:18945/healthz` 与 `/v1/status` 实测就绪 |
| **P6-3** | `opl-autocast` | `render_narration.py` 与 `renderd_cluster_client.py` 自带选机/读 `fleet.yaml`/轮询双卡逻辑 | `opl_tts_client.py` 支持 `OPL_FLEET_GATEWAY_URL` 与声明式头；网关可达时跳过 `fleet_cuda_pool`/`fleet_cuda_router` 直发 `:18945/v1/tts/synthesize-shard`；`renderd_cluster_client.py` 优先调 `POST /v1/route` 获取渲染端点 | 单测 + 脱敏校验通过；`fleet_cuda_pool.py < 500` LOC；单一入口 12 集双卡实测 `>= 1,400–1,685+ ep/h` |
| **P6-4** | `opl-content-matrix` + `opl-ops-content-matrix` | 控制面与 `hub_sync.py` 仍维护第二套选机逻辑并改写 `OPL_RESOURCE_GRANT_JSON`；`matrix-reconciler` 未联动 `balance_zone` | `runtime_config.py` 注册 `fleet_gateway_url`；`matrix_reconciler.py` 联动 `balance_zone`（`target_max_cards==1` 缩容并发至单卡）并向 Worker 透传 `OPL_FLEET_GATEWAY_URL`/`OPL_TTS_TRACK`/`OPL_TTS_COHORT`；`remote_node_probe.py` 投影 `desktop_occupied`/`balance_zone`；`hub_sync.py` 网关模式下仅透传 `OPL_TTS_PREFERRED_BACKEND`；补齐 V4 SSOT §2.5 与 `ARCHITECTURE.md` §2.1 | 单一入口双卡压测、后端钉扎零颠簸、`/v1/route` 渲染路由与 `/healthz` 守恒全绿 |

### Phase 7 · P0 · v3.1 通用网关与全生态唯一算力入口收敛（进行中）

| 顺序 | 仓库 | 现状短板 / 直连残留 | 具体改造范围 | 验收标准 |
| :--- | :--- | :--- | :--- | :--- |
| **P7-1** | `opl-flow` | `/v1/status` & `/v1/route` 请求线程同步探测导致离线节点冷启动 3–6.5s 超时与并发突刺分裂；缺少通用流式代理与 HTTP 租约端点 | `native/opl-fleet-core` 落地 2s 后台巡检 + `ClusterState` + 15s 离线退避 + `<20µs` `LeaseMirror` + `LocalPinMap` + `ANY /v1/cap/{capability}/*` + `/v1/chat/completions` + `/v1/leases/{acquire,heartbeat,release}` + 全能力 `/v1/route` + `rp-llm` `start_hook`/回滚；`opl_fleet_client.py` 确立 `OPL_FLEET_GATEWAY_URL` 跨语言契约（`<= 450` 行） | `cargo test`、`cargo build --release`、`verify.sh core` 全绿；`/v1/status` & `/v1/route` `< 1 ms`；`6+6` 并发无分裂；零缓冲 SSE/chunked 透传通过 |
| **P7-2** | `opl-photo-restore` | 调用 `opl-fleet-core` CLI 子进程且读取共享配置直连节点 | `agent_old_photo/fleet_backend.py` 全量收口至 `OPL_FLEET_GATEWAY_URL`（`:18945`）：`<1 ms` `/v1/route` 探活、`/v1/leases/*` 租约与心跳、`/v1/cap/{cap}/*` 代理编辑 | 单测、版本校验与烟雾代理全绿 |
| **P7-3** | `opl-image-lab` | `fleet_gpu_lease.py` 调原生 CLI 且任务链直连远端节点 IP | `fleet_gpu_lease.py` & `image_tasks.py` 收口至 `:18945` 网关（全链路透传 `X-Opl-Lease-Id` + `X-Opl-Node`，续约 `409` 容错不丢成果），保留进程内 L1 `opl_idle_unload` | 构建、版本校验、`pytest` 全绿 |
| **P7-4** | `opl-tavern-lab` | 保留 `:8081` SSH 隧道、私有 `routes.json` 候选发现与私有空闲卸载 | 彻底移除 `"tunnel"`、SSH 隧道、直连调度与私有空闲卸载；`lang-guard` 通过 `LG_BACKEND=.../v1/cap/llm.rp_local` 无死锁短租约运行；`image_bridge.py` / `tts_bridge.py` / `voices.py` 收口至 `:18945` | `sync-version --check`、miniapp 构建与全量单测全绿 |

---

## 7. 后续新开发自研项目强制准入规范

任何未来需要调用本地、局域网、HPC 或云端 GPU 的自研 OPL 服务、CLI 或桌面应用，合入前必须满足以下 7 项准入规范：

1. **零私自调用与统一网关 / 薄 SDK 接入**：统一通过回环唯一算力网关 `OPL_FLEET_GATEWAY_URL`（默认 `http://127.0.0.1:18945`）或共享单文件零依赖客户端 `opl-flow/scripts/fleet/opl_fleet_client.py`（`with FleetCapabilityLease(...)` / `acquire_lease` / `cap_request`，自动透传 `--owner-pid`、后台续租、退出兜底释放与 `<1 ms` 避让检测）获取算力与代理推理请求；严禁硬编码 IP、维护私有 SSH 隧道/锁文件、直调 `opl-fleet-core` CLI 胶水或绕开网关直连共享卡端口。
2. **只引用逻辑能力别名**：业务代码声明逻辑能力（如 `image.anime_nsfw`、`tts.zh`），不写死底层模型文件名或具体硬件型号。
3. **常驻 GPU 服务三件套**：
   - 健康探针 `/healthz`：显式上报 `busy`、`models_loaded`、`vram_mib`（或队列长度）；
   - 协作卸载 `POST /unload`（或等效 `/api/free`）：空闲时同步释放权重至接近 `0 MiB`；**推理忙时返回 `409 Conflict` 或安全 NO-OP，严禁强杀正在运行的任务**；
   - L1 空闲自释 TTL：内置 `<=180s` 无请求自动卸载权重机制，保证仲裁器断联时也能归零显存。
4. **拓扑与 100% 清单入册**：上线时同步登记至 `opl-instance-gaofeng/fleet/nodes.json`（`cuda_services`）、`capabilities.json` 与 `models.lock.json`（强校验 100% 覆盖率，禁止漏锁权重），自动纳入 PortProxy、S4 看门狗、双屏观测与模型同步。
5. **明确优先级、存活 PID 与非阻塞语义**：交互前台 `priority >= 800`、`ttl <= 300s`；后台批处理 `priority <= 500` 且支持让渡；申请租约须透传自身长生命周期进程的 `--owner-pid` 以启用崩机自愈；默认 `failover` 或有界 `wait` 防死阻塞，容量冲突必须 Fail-Closed（严禁无租约裸跑共享 CUDA 节点）。
6. **四类对抗回归必测**：并发 `acquire` 争抢互斥与故障转移；空闲对端协作驱逐成功、忙中对端绝不被打断；进程崩溃 / `SIGKILL` 后 PID 探活自动回收 + L1 空闲 TTL 归零显存；**多卡满载弹性缩容 `2→1` 零阻断 + 单卡分片间隙礼让零饿死 + 桌面占位防打扰**。
7. **弹性多卡退让与单卡礼让义务**：任何会同时占用 `>=2` 张卡或长时批量占卡的自研服务，必须在每个原子工作单元之间监听 `gpu_demand.json` / `yield_requested`；遇跨服务需求时自动收缩至 `1` 卡（`--unload-self` 归零腾出卡显存），在仅 1 张在线卡场景下于切片间隙礼让前台交互，严禁以私有免租约旁路绕开仲裁或长期霸占全卡。

---

## 8. 与现有文档的边界

- 通用 Fleet 分布式控制面、Flagship 与 runner 定位见 [OPL Fleet Product And Architecture](opl-fleet-architecture.md)。
- 通用 Agent / Gateway / Cockpit 遥测与只读观察边界见 [OPL Fleet Agent And Cockpit](fleet-agent-cockpit-architecture.md)。
- `opl-fleet run` 分级隔离执行契约（`native`/`sandbox`/`microvm`）、`:18945` 网关短时作用域能力令牌（`oplcap_<hex>`）与批量路由预检（`POST /v1/batch/route`）见 [OPL Fleet 分级隔离执行与 Gateway 安全强化 SSOT](fleet-sandbox-and-gateway-ssot.md)。
- 本文唯一持有**跨仓异构算力/GPU/VRAM 仲裁协议、Rust 单栈热路径性能架构、双屏展示契约、能力与模型版本治理、分期演进路线图及新项目准入规范**；各业务仓仅通过链接引用本文，禁止拷贝协议副本。
