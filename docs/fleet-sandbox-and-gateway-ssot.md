# OPL Fleet 分级隔离执行与 Gateway 安全强化 SSOT

Owner: `OPL Flow`
Purpose: `fleet_sandbox_execution_and_gateway_security_ssot`
Version: `v1.0`
State: `implemented_phase_a_and_b_partial`（Phase A `PR #176` `7851e45` + `PR #177` `cd99b45` 已合入 `main`；Phase B 本机 `:18945`/`:18946` 网关上线、`POST /v1/batch/route` 批内缓存优化与 `reconcile_orphan_sandboxes` 落地中；跨仓联调与远端节点隔离待推进）
Machine boundary: 本文定义 `opl-fleet run` 分级隔离执行契约（`native` / `sandbox` / `microvm`）与 `:18945` L2 推理/媒体网关两大强化能力（短时作用域能力令牌 `oplcap_<hex>`、批量路由预检 `POST /v1/batch/route`）的唯一权威规范。当前仓库源码、契约测试与运行态回读决定已落地行为；本文记录**已落地基线（Phase A）**与**下一阶段计划（Phase B）**。

## 1. 定位与边界

本文补充 [Fleet GPU orchestration SSOT](fleet-gpu-orchestration-ssot.md) 与 [Fleet architecture](opl-fleet-architecture.md)，只持有两项正交能力：

1. **受控计算隔离执行（Execution Isolation）**：让 `opl-fleet run` 面向科学计算、不可信代码验证与受限智能体工作负载提供统一的 `native` / `sandbox` / `microvm` 分级隔离、最小挂载与进程组/容器标签强回收。
2. **网关最小权限代理与快速预检（Gateway Scoped Tokens & Batch Preflight）**：在严守 `native/opl-fleet-core/Cargo.toml` 零重依赖红线（仅 `libc = "0.2"` + `serde_json = "1.0"`）的前提下，为 `:18945` 网关增加内存级短时能力令牌与 `< 2 ms` 批量路由预检，确保沙箱内**零主密钥、零管理面越权**。

**非目标**：本文不引入新的任务调度数据库、不替换 Slurm / Kubernetes / OpenSandbox 运行时本身、不在 `opl-fleet-core` 中引入 `tokio`/`hyper`/`reqwest`/数据库驱动等重型依赖，也不承担领域业务结论（如医学审核或发布授权）。

### 已落地 vs 待落地状态表

| 能力面 | 阶段与状态 | 落地模块与行为摘要 / 下一阶段目标 |
| :--- | :--- | :--- |
| `opl-fleet run` 分级隔离与参数 | **Phase A 已落地** (`PR #177`) | `scripts/fleet/fleet_cli.py`（`_cmd_run_pool`）、`scripts/fleet/fleet_dispatch.py`（`fleet_run_pool`）与 `scripts/fleet/fleet_sandbox.py` 已落地 `--isolation`、`--network`、`--mount-ro`、`--mount-rw`、`--profile`、`--cap-allow`、`--cap-max-requests`、后端探测优先级、禁挂黑名单与 fail-closed；支持本机无 Instance 独立运行沙箱（`cda7634`）与 `OPL_FLEET_DEFAULT_SANDBOX_IMAGE` / `OPL_FLEET_PROFILE_IMAGES` 解析 |
| 进程组、资源限制与容器标签强回收 | **Phase A 已落地** (`PR #177`) | `fleet_sandbox.run_with_process_group`、`fleet_dispatch._run_local_argv` 与 `fleet_common.REMOTE_EXECUTOR` 统一使用 `start_new_session=True` + 超时 `os.killpg(SIGTERM -> SIGKILL)` + 管道排空；容器运行注入 `--rm --read-only --cap-drop=ALL --pids-limit 256 --security-opt no-new-privileges`；容器/microVM 在 `finally` 按 `org.opl.run_id` 标签强删回收；远端非 `native` 隔离请求 fail-closed 返回 `isolation_not_supported_on_node` |
| `:18945` 网关核心与批量路由预检 | **Phase A 已落地** (`PR #177`) | `native/opl-fleet-core/src/gateway.rs`（`GATEWAY_VERSION = "3.1.0"`）保留既有全部端点，新增零探测 `POST /v1/batch/route`（复用 `route_capability_from_state`，单批 `1..=64` 项，输出 `results[]` 与 `summary`）及 `429 Too Many Requests` 状态短语 |
| 短时作用域能力令牌与剥离代注 | **Phase A 已落地** (`PR #177`) | `native/opl-fleet-core/src/cap_tokens.rs` + `gateway.rs` 实现内存 `CapabilityTokenStore`、`POST /v1/tokens/issue`（`201`）、`POST /v1/tokens/revoke`（`200` 幂等）；`/v1/cap/*`、`/v1/chat/completions`（含别名）与 `/v1/tts/synthesize-shard`（含别名）执行白名单+原子计数+TTL 校验，放行后剥离 `X-Opl-Cap-Token` 与 `Authorization: Bearer oplcap_...` 并代注真实下游 Bearer Token |
| 网关管理面回环校验与网桥监听 | **Phase A 已落地** (`PR #177`) | `handle_connection` 强校验 `peer_addr().ip().is_loopback()`、拒绝转发头与 `oplcap_...` 自调用，并支持可选 `gateway-admin.token` 校验及 `--gateway-bridge-listen` 容器网桥监听器（配合 `OPL_FLEET_GATEWAY_BRIDGE_URL` / `OPL_FLEET_GATEWAY_NETWORK`，网桥侧仅开放代理路由并强制令牌） |
| 密码学与计时原语 | **Phase A 已落地** (`PR #177`) | `native/opl-fleet-core/src/main.rs` 导出 `now_utc_micros`、`constant_time_eq` 与 `random_hex_bytes(byte_len)`（复用 `/dev/urandom`），`Cargo.toml` 保持零新增重依赖（仅 `libc = "0.2"` + `serde_json = "1.0"`） |
| Python 薄 SDK 扩展 | **Phase A 已落地** (`PR #177`) | `scripts/fleet/opl_fleet_client.py`（442 行，严守 `<= 450` 行）新增 `issue_scoped_token`、`revoke_scoped_token`、`batch_route_capabilities` 与 `cap_request(..., cap_token=...)` |
| 本机 `:18945` 网关上线部署 | **Phase B 已验证** | 发布态 `opl-fleet-core gateway`（`3.1.0`）已上线本机回环监听 `127.0.0.1:18945` 并启用受控网桥监听 `--gateway-bridge-listen 127.0.0.1:18946`（`OPL_FLEET_GATEWAY_BRIDGE_URL=http://host.docker.internal:18946`）；`BatchRouteCache` 将混合 4 项 `POST /v1/batch/route` 预检降至热态 `199–336 us`（冷态 `1131 us`）；已通过管理面防提权、网桥 `403`/`401`、作用域 `403`、幂等撤销重放与 `opl_fleet.py run`（`none` / `gateway-only`）端到端验收（日志全脱敏无 `oplcap_` 明文） |
| 消费 `opl-sci-*` 多架构镜像 | **Phase B 待落地** | 消费 `med-scholar-skills` 构建推送的多架构（`linux/amd64` + `linux/arm64`）`opl-sci-core` / `opl-sci-biomed` / `opl-sci-slides` 镜像（通过 `OPL_FLEET_PROFILE_IMAGES` 或 digest 锁定），打通跨架构无网沙箱运行 |
| 支撑 `med-autoscience` 真实队列 E2E | **Phase B 待落地** | 配合 `med-autoscience` `env_runner.py --backend sandbox` 与 `scientific_computer.py`，完成基于真实研究队列的容器隔离渲染与 `fleet_burst` + `oplcap_<64-hex>` 网关端到端实测 |
| `reconcile` 孤儿容器巡检清理 | **Phase B 已落地** | `scripts/fleet/fleet_reconcile.py` 新增 `reconcile_orphan_sandboxes` 并接入 `reconcile()`：按 `org.opl.run_id` 与 RFC3339 `org.opl.expires_at` 标签保守跳过活跃/无有效到期时间容器，调用 `fleet_sandbox.cleanup_labeled_containers` 强删过期孤儿，并按 `owner_run_id` 去重触发 fail-open 幂等 `POST /v1/tokens/revoke`；结果写入 `reconcile-notes.json` 的 `orphan_sandbox_reconcile` 字段 |
| 远端节点 `sandbox`/`microvm` 分发 | **Phase B 待落地** | 为远端 SSH 执行器补齐与本地一致的 `fleet_sandbox` 探测、挂载校验与标签强回收协议，解除当前远端非 `native` 请求 `isolation_not_supported_on_node` 占位限制 |

---

## 2. 总体架构与信任边界

```mermaid
flowchart LR
    C["Caller (CLI / Agent / Workflow)"] -->|"opl-fleet run --isolation sandbox --network gateway-only --cap-allow cap.a"| R["fleet_dispatch.py + fleet_sandbox.py"]
    R -->|"1. POST /v1/tokens/issue (loopback admin only)"| G["opl-fleet-core gateway (:18945)"]
    G -->|"oplcap_<64-hex> (in-memory only)"| R
    R -->|"2. Launch with labels + minimal RO/RW mounts + OPL_CAP_TOKEN"| S["Sandbox / MicroVM (no ~/.ssh, ~/.config, Keychain, master tokens)"]
    S -->|"3. X-Opl-Cap-Token or Bearer oplcap_..."| G
    G -->|"4. Verify scope/TTL/quota -> strip cap token -> inject real Bearer"| U["Upstream GPU / Render / LLM Node (gpu-node-a / local-apple-silicon)"]
    R -->|"5. Timeout/exit: killpg / rm by label + POST /v1/tokens/revoke"| G
```

不变量：

1. **沙箱零主密钥**：容器/microVM 内不得注入真实下游 Bearer Token，不得挂载 `<user_home>/.config/opl` 或任何凭据目录。
2. **令牌零落盘**：`oplcap_<hex>` 仅存在于 `opl-fleet-core gateway` 进程内存中；不得写入 SQLite、快照 JSON、日志或 `run_history`（仅允许记录脱敏的 `token_id` 摘要前缀与计数）。
3. **Fail-Closed 不静默降级**：当调用方显式指定 `--isolation sandbox` 或 `--isolation microvm` 而本机/目标节点无可用隔离后端时，必须返回结构化错误并拒绝执行，**严禁**静默回落到 `native`。
4. **向后兼容**：不传隔离参数时，`opl-fleet run` 维持 `--isolation native` 与现有 JSON 输出契约不变。

---

## 3. `opl-fleet run` 分级隔离执行契约

### 3.1 新增 CLI 参数

以下参数挂接在 `opl-fleet run`（`scripts/fleet/fleet_cli.py:_cmd_run_pool`）与 `fleet_run_pool()`（`scripts/fleet/fleet_dispatch.py`）：

| 参数 | 取值 / 类型 | 默认值 | 说明与约束 |
| :--- | :--- | :--- | :--- |
| `--isolation` | `native \| sandbox \| microvm` | `native` | 执行隔离等级；`sandbox` / `microvm` 无可用后端时 fail-closed |
| `--network` | `none \| gateway-only \| full` | `native`: `full`<br>`sandbox`/`microvm`: `none` | 网络模式；若传 `--cap-allow` 且显式传 `--network none` 或 `--network full`，返回 `invalid_isolation_network` |
| `--mount-ro` | `<host>:<dst>`（可重复） | 无 | 只读绑定挂载；允许跨消费仓显式表达只读输入（如 `--mount-ro <workspace>/data/raw:/data/raw`） |
| `--mount-rw` | `<host>:<dst>`（可重复） | 无 | 可写绑定挂载；必须为最小必要目录（如 `--mount-rw <workspace>/work:/work`） |
| `--profile` | `<id\|image>` | 按隔离模式决定（默认映射 `opl-sci-core`） | 逻辑运行时 profile ID（如 `opl-sci-core`、`opl-sci-biomed`、`opl-sci-slides`，经 `OPL_FLEET_PROFILE_IMAGES` / `OPL_FLEET_DEFAULT_SANDBOX_IMAGE` 解析）或显式 OCI 镜像引用（`registry/repo:tag` 或 `@sha256:...`）；含空白/控制字符直接拒绝 |
| `--cap-allow` | `<cap1,cap2>` | 空 | 逗号分隔的逻辑能力白名单；仅 `--network gateway-only` 下生效，若传 `--cap-allow` 且省略 `--network`，自动推导为 `gateway-only`；`native` 模式下传入则拒绝 |
| `--cap-max-requests` | 正整数 `1..=10000` | `64` | 代签 `oplcap_<hex>` 的最大请求次数配额；未传 `--cap-allow` 时显式传入则返回参数错误 |

跨仓兼容契约：科学计算等消费方调用的典型无网复现命令为：

```bash
opl-fleet run \
  --isolation sandbox \
  --network none \
  --profile opl-sci-core \
  --mount-ro <workspace>/data/raw:/data/raw \
  --mount-rw <workspace>/work/derived:/work/derived \
  --mount-rw <workspace>/work/figures:/work/figures \
  -- python3 /work/scripts/render.py
```

### 3.2 隔离等级与后端自动探测优先级

探测结果以确定性顺序选择，并在返回 JSON 的 `isolation` 块记录 `requested_mode`、`backend`、`network`、`profile` 与 `degraded: false`：

| 平台 | `--isolation` | 探测优先级 | 强制运行时参数基线 |
| :--- | :--- | :--- | :--- |
| macOS (`darwin`) | `microvm` | 1. Apple `container` CLI（`command -v container` 且服务健康）<br>2. 无可用则 fail-closed（`sandbox_backend_unavailable`） | 轻量 VM 隔离、最小挂载、`--network none` 等价无外网配置、注入运行标签 |
| macOS (`darwin`) | `sandbox` | 1. Apple `container` CLI<br>2. OrbStack / Docker（`docker info` 健康且支持非特权容器）<br>3. 无可用则 fail-closed | Docker/OrbStack 强制：`--rm --read-only --cap-drop=ALL --pids-limit 256 --security-opt no-new-privileges --tmpfs /tmp:rw,noexec,nosuid,size=512m`；禁 `--privileged`、禁挂 Docker socket、禁 `--network host` |
| Linux | `microvm` | 1. OpenSandbox（检测 `OPL_OPENSANDBOX_URL` 或受控本地 CLI/运行时）<br>2. 支持微虚机 runtime（如 `kata` / `firecracker`）的 rootless 容器运行时<br>3. 无可用则 fail-closed | 独立内核/VM 边界、注入运行标签、零宿主机特权设备 |
| Linux | `sandbox` | 1. OpenSandbox（若已配置且健康）<br>2. Rootless container（`podman` rootless → rootless `docker` → `nerdctl`）<br>3. 无可用则 fail-closed | 同上强制：`--rm --read-only --cap-drop=ALL --pids-limit 256 --security-opt no-new-privileges --tmpfs /tmp:rw,noexec,nosuid,size=512m` |
| 任意平台 | `native` | 本地 `_run_local_argv` 或远端 `REMOTE_EXECUTOR` | 独立进程组 `start_new_session=True` + 超时进程组强杀；维持默认历史行为 |

后端探测不得阻塞超过 `3s`（每候选探测命令设 `timeout=2`–`3s`，非交互且 `stdin=DEVNULL`）。

注：若使用 OrbStack/Docker 执行 `--network none`，使用 `--network=none`；若执行 `--network gateway-only`，使用受控内部网络或宿主机桥接地址仅放行网关端口（具体见 §4.1.4），不得放开公网默认路由。若运行在远端节点（非 `local` / 非 `fallback_local`），控制器将结构化 `isolation_spec` 随请求透传至 `REMOTE_EXECUTOR`，由目标节点按自身 OS 执行同一探测与 fail-closed 策略；若目标节点 `REMOTE_EXECUTOR` 版本尚不支持隔离执行，必须返回 `isolation_not_supported_on_node`，严禁退回 `native`。

### 3.3 Workspace-First 最小挂载与禁挂黑名单

1. **显式最小挂载**：除运行时必需的只读根文件系统与受限 `/tmp` tmpfs 外，仅挂载 `--mount-ro` 与 `--mount-rw` 显式声明的路径；不默认挂载 `$HOME` 或控制器当前工作目录。
2. **规范化与逃逸拦截**：
   - 解析 `<host>:<dst>` 时仅按最后一个或非 Windows 盘符冒号拆分（拒绝空段、`\x00`、`\r`、`\n`、重复目标 `<dst>`）。
   - `<host>` 必须存在并经 `os.path.realpath()` 解析（拒绝指向黑名单或不存在目标的符号链接）；`<dst>` 必须为绝对路径、无 `..` 段，且不得覆盖容器关键系统目录（`/`、`/proc`、`/sys`、`/dev`、`/etc`、`/bin`、`/usr`、`/var/run/docker.sock`）。
3. **强制禁挂黑名单（任一命中即返回 `mount_path_forbidden`）**：
   - `<user_home>/.ssh`
   - `<user_home>/.config`（含 `~/.config/gh`、`~/.config/opl` 真实服务 Bearer Token）
   - `<user_home>/Library/Keychains`（macOS Keychain）
   - `<user_home>/.aws`、`<user_home>/.gnupg`、`<user_home>/.kube`、`<user_home>/.docker`
   - `<user_home>/.local/share/keyrings`
   - 任何宿主机容器运行时 socket（`/var/run/docker.sock`、`/run/podman/podman.sock`、`~/.orbstack/run/docker.sock`）
   - **祖先覆盖检查**：若 `<host>` 是任一黑名单路径的祖先目录（例如直接挂载 `<user_home>` 或 `/`），同样拒绝！
   - 若未来需要支持将受控工作区放在 `~/.config/...` 之外的目录，禁止通过 `--allow-sensitive-mount` 类绕过开关放行上述凭证目录。

### 3.4 环境变量最小化与 `gateway-only` 注入

`sandbox` / `microvm` 启动时不继承宿主机 `os.environ` 全量变量，仅注入：

- 基础变量：`PATH`、`LANG=C.UTF-8`、`HOME=/tmp`、`TMPDIR=/tmp`、`OPL_RUN_ID=<run_id>`、`OPL_ISOLATION=<mode>`、`OPL_NETWORK=<network>`；
- 当 `--network gateway-only` 且指定 `--cap-allow` 时，额外注入：
  - `OPL_FLEET_GATEWAY_URL=<reachable_gateway_url>`（仅受控网桥地址，绝非 `0.0.0.0` 管理面）
  - `OPL_CAP_TOKEN=oplcap_<hex>`（对应本次签发的作用域令牌）
- **明确禁止自动透传** `*_TOKEN`、`*_KEY`、`*_SECRET`、`AWS_*`、`GH_TOKEN`、`OPENAI_API_KEY`、`SSH_AUTH_SOCK`、`OPL_*_BEARER_TOKEN` 等宿主机凭证。

### 3.5 进程组与容器标签超时强回收

1. **进程组强回收（`native` 及容器 CLI 封装进程自身）**：
   - 将 `subprocess.run(...)` 替换为显式 `subprocess.Popen(..., start_new_session=True, stdout=PIPE, stderr=PIPE)`（POSIX 下等价于子进程成为新进程组长 `pgid == pid`）。
   - 若 `timeout_seconds` 到期或收到 `SIGTERM`/`SIGINT`：
     1. `os.killpg(proc.pid, signal.SIGTERM)`；
     2. 等待宽限期 `grace_seconds = 5`（非交互短任务可配置测试覆写）；
     3. 若进程组仍存活则 `os.killpg(proc.pid, signal.SIGKILL)`；
     4. 执行 `communicate()` 排空管道并 `wait()` 回收僵尸，避免输出管道悬挂。
   - **管道输出上限**：保持与现有 `MAX_EXECUTION_OUTPUT_BYTES`（`64 KiB`）一致的截断保护，避免子进程刷屏打爆控制器内存。
2. **容器/microVM 标签强回收**：
   - 启动时强制注入统一标签（或 OpenSandbox 等价元数据）：
     - `org.opl.run_id=<run_id>`
     - `org.opl.owner_pid=<controller_pid>`
     - `org.opl.isolation=<sandbox|microvm>`
     - `org.opl.expires_at=<RFC3339 UTC>`
   - 容器名确定性设为 `opl-run-<run_id>`。
   - 无论正常退出、超时还是控制器异常取消，`finally` 块均执行：
     1. 按容器名/标签执行停止与强删（Docker/Podman/OrbStack: `rm -f opl-run-<run_id>` 并兜底 `ps -aq --filter label=org.opl.run_id=<run_id>`；Apple `container`: `stop` → `rm -f`；OpenSandbox: 调用销毁接口）；
     2. 若本次签发了 `oplcap_<hex>`，立即向回环管理面调用 `POST /v1/tokens/revoke` 回收未耗尽的令牌（fail-open 记日志，且依赖网关 TTL 自动过期兜底）。
   - **孤儿巡检**：可在后续 `reconcile` 中按 `org.opl.expires_at` 扫描已过期 `org.opl.run_id` 标签容器并清理（本 Phase A 仅要求单次 `run` 的 `finally` 回收 + 可复用按标签清理辅助函数 `cleanup_labeled_containers(run_id)`）。

### 3.6 `opl-fleet run` 返回与 `run_history` 扩展字段

保持 `schema: "opl_fleet_run.v1"` 向前兼容，新增可选 `isolation` 对象：

```json
{
  "schema": "opl_fleet_run.v1",
  "run_id": "run-a1b2c3d4",
  "status": "completed",
  "executed_on": "local-apple-silicon",
  "isolation": {
    "requested_mode": "sandbox",
    "backend": "orbstack-docker",
    "network": "none",
    "profile": "opl-sci-core",
    "mounts_ro_count": 1,
    "mounts_rw_count": 2,
    "cap_token_id": null,
    "cap_allow": [],
    "container_cleaned": true,
    "degraded": false
  }
}
```

严禁在返回值、错误详情或 `run_history.sqlite3` 中写入 `oplcap_<hex>` 明文。

---

## 4. `:18945` Gateway 两大强化契约

> 依赖红线：`native/opl-fleet-core/Cargo.toml` 必须保持仅 `libc = "0.2"` 与 `serde_json = "1.0"`。所有新增数据结构、并发锁、随机令牌生成、常量时间比较与路由评分均仅使用 Rust `std`、`serde_json` 与 `main.rs` 既有原语。

### 4.1 强化 1：短时作用域能力令牌（Scoped Capability Tokens）

#### 4.1.1 令牌格式与内存存储

- **格式**：`oplcap_<64-char lowercase hex>`（由 `/dev/urandom` 读取 32 字节编码，总长 `71` 字符，复用 `main.rs` `random_hex_16` 同源实现扩展 `random_hex_32`）。
- **令牌标识**：`token_id = format!("tok_{}", random_hex_6()?)`（独立从 `/dev/urandom` 读取 6 字节编码为 12 位小写 hex，与令牌密钥本身解耦；仅用于撤销、日志与审计关联，不具备鉴权效力）。
- **存储**：挂在 `GatewayState` 下的内存结构 `CapabilityTokenStore { inner: Mutex<HashMap<String, CapTokenEntry>> }`：
  - 每次 `issue` / `verify` / `revoke` 时顺带惰性清理已过期条目，并在总条目超过上限（如 `MAX_ACTIVE_CAP_TOKENS = 4096`）时先做全量清理，仍满则返回 `429 cap_token_store_full`；
  - 永不写入磁盘、SQLite、`gpu_status_snapshot.json` 或标准输出日志；
  - 网关重启即全部失效，天然符合短时最小权限语义。
- **验证比较**：内存 `HashMap` 键为令牌字符串，查找前校验前缀与长度；为避免哈希碰撞或早退差异，比对命中项时使用 `constant_time_eq` 二次核验（或存储键改为独立短索引并全表常量时间匹配，单进程上限 `4096` 项内存开销极低）；外部接口与错误响应严禁回显输入令牌原文。

#### 4.1.2 管理面接口（仅限回环）

1. **`POST /v1/tokens/issue`**
   - 鉴权条件（任一不满足立即 `403 forbidden_admin_surface`）：
     - TCP `stream.peer_addr()` 必须是 loopback IP（`127.0.0.1` 或 `::1`）；
     - 请求来自主回环监听端口（非 `--gateway-bridge-listen` 容器网桥端口）；
     - 不得携带 `X-Forwarded-For` / `Forwarded` / `X-Real-IP` 代理头；
     - 不得携带 `X-Opl-Cap-Token` 或 `Authorization: Bearer oplcap_...`（禁止沙箱令牌自签放大权限）。
     - 若宿主存在 `~/.config/opl/gateway-admin.token`（可选纵深防御），额外要求 `Authorization: Bearer <admin_token>` 通过 `constant_time_eq` 校验。
   - 请求体：

```json
{
  "allowed_capabilities": ["tts.zh", "llm.rp_local"],
  "max_requests": 64,
  "ttl_seconds": 600,
  "owner_run_id": "run-a1b2c3d4"
}
```

   - 字段校验：
     - `allowed_capabilities`：非空字符串数组，每项须非空、无空白/控制字符（上限 `32` 项，严禁通配符 `*`；如需校验注册表存在性，可按 `load_capabilities` 校验并返回 `unknown_capability`）；
     - `max_requests`：整数 `1..=10000`（缺省 `64`）；
     - `ttl_seconds`：整数 `5..=3600`（缺省 `600`）；
     - `owner_run_id`：非空安全标识符（`[A-Za-z0-9._-]{1,128}`）。
   - 响应（`201 Created`）：

```json
{
  "ok": true,
  "token_id": "tok_000000000001",
  "token": "oplcap_<64-hex>",
  "token_type": "opl_cap_token.v1",
  "owner_run_id": "run-a1b2c3d4",
  "allowed_capabilities": ["tts.zh", "llm.rp_local"],
  "max_requests": 64,
  "used_requests": 0,
  "ttl_seconds": 600,
  "expires_at_us": 1800000600000000
}
```

2. **`POST /v1/tokens/revoke`**
   - 鉴权条件：与 `POST /v1/tokens/issue` 完全一致（仅回环管理权，禁止 `oplcap_...` 自调用）。
   - 请求体：支持按 `token_id`、`token` 或 `owner_run_id`（批量撤销某次运行名下全部令牌）三选一，至少传一项。
   - 响应（`200 OK`）：

```json
{
  "ok": true,
  "revoked_count": 1,
  "owner_run_id": "run-a1b2c3d4",
  "token_id": "tok_000000000001"
}
```

   - 幂等语义：目标令牌已撤销或已过期/不存在时仍返回 `200 OK` 且 `revoked_count: 0`，便于 `finally` 回收安全重试。

#### 4.1.3 代理面鉴权、计数与令牌剥离代注规则

适用端点：
- `ANY /v1/cap/{capability}` 与 `ANY /v1/cap/{capability}/{*upstream_path}`
- `POST /v1/chat/completions`（含别名 `POST /chat/completions`）
- `POST /v1/tts/synthesize-shard[?...]`（含别名 `POST /synthesize-shard[?...]`，统一纳入校验防止绕过）

提取规则：
1. 读取 `X-Opl-Cap-Token` 请求头（trim 后）；
2. 读取 `Authorization` 请求头，若匹配 `Bearer oplcap_...`（前缀大小写不敏感 `bearer `，但令牌前缀严格匹配 `oplcap_`）；
3. 若两者同时存在且 `!constant_time_eq(h_cap, h_auth)` → fail-closed 返回 `401 cap_token_mismatch`；
4. 若来源为非回环网桥监听器（`is_bridge_listener == true`）而请求未携带任何 `oplcap_...` → fail-closed 返回 `401 cap_token_required`；
5. 若来源为回环监听器且未携带任何 `oplcap_...` → 保持现有 L3 内部调用 100% 向前兼容。

原子门控（`store.inner.lock()` 内一次性完成，防 TOCTOU 并发超发）：
1. 令牌不存在或已标记 `revoked` → `401`（`invalid_cap_token` / `cap_token_revoked`）；
2. `now_utc_micros() >= entry.expires_at_us` → 移除并返回 `401 cap_token_expired`；
3. `!entry.allowed_capabilities.iter().any(|c| c == capability)` → `403 cap_token_scope_denied`（不扣减配额）；
4. `entry.used_requests >= entry.max_requests` → `429 cap_token_quota_exceeded`；
5. 放行：`entry.used_requests += 1`（预扣语义：避免流式慢请求并发绕过 `max_requests`）。

**强制剥离与真实 Bearer 代注（关键安全修复）**：
- 现状隐患：`gateway.rs` 当前 `proxy_streaming_request` 会把调用方 `Authorization` 头原样发给上游并设置 `has_auth = true`，跳过 `resolve_service_bearer_token`。
- 目标行为：当请求经过 `oplcap_...` 鉴权（或任何情形下看到 `X-Opl-Cap-Token` / `Authorization: Bearer oplcap_...`）时，在传入 `proxy_streaming_request` 前或在其头过滤循环中：
  1. 无条件剥离 `X-Opl-Cap-Token`（大小写不敏感）；
  2. 无条件剥离值为 `Bearer oplcap_...` 的 `Authorization` 头，且不得因此将 `has_auth` 置为 `true`；
  3. 仅由网关侧调用 `gpu_arbiter::resolve_service_bearer_token(&gw.ctx.home, &gw.ctx.fleet_root, &service_id, capability)` 注入真实下游 Bearer Token；
  4. 同样禁止响应头回传或日志打印任何 `oplcap_...` 或下游 Bearer Token。

管理面隔离护栏：
- `POST /v1/tokens/issue`、`POST /v1/tokens/revoke`、`POST /v1/leases/*`、`GET /v1/status`（网桥模式）绝不接受 `oplcap_...` 作为鉴权凭证；非回环网桥监听器仅路由 `ANY /v1/cap/*`、`POST /v1/chat/completions`（含别名）与 `POST /v1/tts/synthesize-shard`（含别名），其余路径统一返回 `403 forbidden_on_bridge`。

#### 4.1.4 `--network gateway-only` 监听边界

为避免主管理监听 `127.0.0.1:18945` 暴露给局域网：
- 网关支持新增可选 CLI 参数 `--gateway-bridge-listen <bridge_ip:port>`（例如容器网桥地址，默认关闭）。
- `serve_listener` 为每个监听器标记 `is_bridge_listener: bool`：
  - 主监听（`127.0.0.1:18945`）：`is_bridge_listener = false`，开放回环管理面与既有内部调用；
  - 网桥监听（可选）：`is_bridge_listener = true`，强制 `oplcap_...` 门控并屏蔽 `/v1/tokens/*`、`/v1/leases/*`、`/v1/status`、`/v1/batch/route`。
- 若宿主机运行时支持向 `--network none` 之上通过容器宿主机桥接别名（如 OrbStack/Docker 网桥 IP）访问网桥监听端口，由 `OPL_FLEET_GATEWAY_BRIDGE_URL`（及可选 `OPL_FLEET_GATEWAY_NETWORK`）传入对应可达网桥地址，`fleet_sandbox.py` 据此注入容器环境；若网桥监听 URL 未配置而调用方请求 `--network gateway-only`，则返回 `gateway_bridge_not_configured`，绝不放宽为 `--network host` 或绑定 `0.0.0.0` 管理面。

### 4.2 强化 2：批量路由预检（`POST /v1/batch/route`）

- **目标**：一次回环往返完成多个能力的健康端点、评分与可用性摘要预检，替代调用方 N 次串行 `POST /v1/route`；**零网络探测**，纯读内存 `ClusterState` `RwLock`，单次目标耗时 **`< 2 ms`**（典型 `<= 16` 项 `< 0.5 ms`）。
- **限制**：`requests[]` 必须为 JSON 数组，长度 `1..=64`（超限返回 `400 batch_too_large`；空数组返回 `400 empty_batch_requests`）。
- **单条语义同源**：每项直接复用 `gpu_arbiter::route_capability_from_state(gw, item)`，与 `POST /v1/route` 保持评分与过滤规则 100% 一致，不复制第二套打分代码。
- **请求体**：

```json
{
  "requests": [
    { "id": "r1", "capability": "tts.zh", "node": "auto", "track": "batch" },
    { "id": "r2", "capability": "llm.rp_local", "node": "auto", "track": "realtime" },
    { "id": "r3", "capability": "render.coretext", "require_coretext": true, "seed": "ep-01" }
  ]
}
```

- **响应体（始终 `200 OK` 除非请求体结构非法）**：

```json
{
  "ok": true,
  "results": [
    {
      "id": "r1",
      "index": 0,
      "status_code": 200,
      "ok": true,
      "capability": "tts.zh",
      "service_id": "tts",
      "endpoints": [
        {
          "node_id": "gpu-node-a",
          "logical_node_id": "gpu-node-a",
          "tier": "lan",
          "endpoint": "http://<host>:18940",
          "score": 920
        }
      ],
      "best_endpoint": {
        "node_id": "gpu-node-a",
        "tier": "lan",
        "score": 920
      },
      "error_code": null
    }
  ],
  "summary": {
    "total": 3,
    "routable": 2,
    "unavailable": 1,
    "invalid": 0,
    "elapsed_us": 380
  }
}
```

- 单项异常（如某条 `unknown_capability` 或某项 `503` 无可用节点）不中断整批，分别计入 `summary.invalid` 与 `summary.unavailable`，由 `summary.routable` 与逐项 `ok`/`status_code` 准确反映可用性。

---

## 5. 数据结构契约

### 5.1 Rust（`native/opl-fleet-core/src/cap_tokens.rs`）

```rust
pub struct CapTokenIssueRequest {
    pub allowed_capabilities: Vec<String>,
    pub max_requests: u64,   // 1..=10_000, default 64
    pub ttl_seconds: u64,    // 5..=3_600, default 600
    pub owner_run_id: String,
}

pub struct CapTokenEntry {
    pub token_id: String,          // "tok_<12-hex>" (independent random id)
    pub owner_run_id: String,
    pub allowed_capabilities: Vec<String>,
    pub max_requests: u64,
    pub used_requests: u64,
    pub issued_at_us: i64,
    pub expires_at_us: i64,
    pub revoked: bool,
}

pub enum CapTokenCheckError {
    Invalid,
    Revoked,
    Expired,
    ScopeDenied { capability: String },
    QuotaExceeded { max_requests: u64 },
}

pub struct CapabilityTokenStore {
    inner: std::sync::Mutex<std::collections::HashMap<String, CapTokenEntry>>,
}
```

### 5.2 Python（`scripts/fleet/fleet_sandbox.py`）

严格遵循 `tests/test_fleet_boundaries.py::test_all_fleet_module_dependencies_are_acyclic` 与 Runner Core 零逆向依赖原则：仅导入标准库与 `.fleet_common`。

```python
@dataclass(frozen=True)
class MountSpec:
    host_path: str       # os.path.realpath() normalized
    container_path: str  # absolute, no ".."
    readonly: bool

@dataclass(frozen=True)
class IsolationSpec:
    mode: Literal["native", "sandbox", "microvm"]
    network: Literal["none", "gateway-only", "full"]
    profile: str | None
    mounts: tuple[MountSpec, ...]
    cap_allow: tuple[str, ...]
    cap_max_requests: int
    run_id: str
    owner_pid: int
    timeout_seconds: int

@dataclass(frozen=True)
class BackendProbeResult:
    backend: str         # "apple-container" | "orbstack-docker" | "docker" | "podman-rootless" | "opensandbox" | "nerdctl-rootless"
    executable: str
    mode_supported: tuple[str, ...]
```

---

## 6. 已落地文件清单（Phase A / PR #177）

| 仓库内路径 | 当前规模（`main`） | 已落地实现摘要 |
| :--- | :--- | :--- |
| `native/opl-fleet-core/Cargo.toml` | `20` 行 | 仅 `libc = "0.2"`、`serde_json = "1.0"`（零新增重依赖硬红线） |
| `native/opl-fleet-core/src/cap_tokens.rs` | `735` 行 | `CapabilityTokenStore`、`issue`、`revoke`、`verify_and_consume`、惰性清理、`oplcap_<64-hex>` 生成（复用 `/dev/urandom`）、`constant_time_eq` 校验及单元/并发压测 |
| `native/opl-fleet-core/src/main.rs` | `2,657` 行 | 声明 `mod cap_tokens;`、导出 `pub(crate)` `now_utc_micros` / `constant_time_eq` / `random_hex_bytes`；为 `gateway` 子命令新增可选 `--gateway-bridge-listen <addr>` |
| `native/opl-fleet-core/src/gpu_arbiter.rs` | `12,645` 行 | `GatewayState` 新增 `cap_tokens: Arc<CapabilityTokenStore>` 字段并在 `GatewayState::new` 初始化 |
| `native/opl-fleet-core/src/gateway.rs` | `2,219` 行 | `GATEWAY_VERSION = "3.1.0"`；`429 Too Many Requests`、`is_bridge_listener` 与回环校验、`POST /v1/tokens/issue\|revoke`、`POST /v1/batch/route`（1..=64）、代理端点令牌门控与 `X-Opl-Cap-Token` / `Bearer oplcap_...` 剥离代注，及网桥/流式/并发测试 |
| `scripts/fleet/fleet_sandbox.py` | `752` 行 | `MountSpec` 校验与黑名单祖先拦截、macOS/Linux 隔离后端探测、`resolve_profile_image`、`resolve_bridge_gateway_url`、安全启动参数拼装、`org.opl.*` 标签清理、`run_with_process_group` 与回环签发/撤销助手 |
| `scripts/fleet/fleet_common.py` | `680` 行 | `REMOTE_EXECUTOR` 接入 `start_new_session=True` + 超时 `os.killpg` SIGTERM→SIGKILL 回收与 `isolation_spec` 透传 |
| `scripts/fleet/fleet_dispatch.py` | `1,966` 行 | `_run_local_argv` 接入进程组强回收；`fleet_run_pool` 支持 7 个隔离参数、无 Instance 单机沙箱运行、`gateway-only` 令牌生命周期与远端非 `native` fail-closed（`isolation_not_supported_on_node`） |
| `scripts/fleet/fleet_cli.py` | `1,935` 行 | `opl-fleet run` 注册 `--isolation`、`--network`、`--mount-ro`、`--mount-rw`、`--profile`、`--cap-allow`、`--cap-max-requests` 并透传至 `fleet_run_pool` |
| `scripts/fleet/opl_fleet_client.py` | `442` 行（`<= 450`） | 新增 `batch_route_capabilities`、`issue_scoped_token`、`revoke_scoped_token` 与 `cap_request(..., cap_token=...)` |
| `tests/test_fleet_sandbox.py` | `446` 行 | 覆盖参数互斥、后端探测优先级与 fail-closed、禁挂黑名单与祖先逃逸、环境变量清洗、进程组子孙强杀、容器标签回收与令牌 Mock 生命周期 |

---

## 7. 错误码表

| 错误码 (`error_code`) | HTTP 状态 | CLI 退出码 | 触发条件 | 调用方建议处置 |
| :--- | ---: | ---: | :--- | :--- |
| `invalid_isolation_mode` | `400` | `2` | `--isolation` 非 `native\|sandbox\|microvm` | 修正参数 |
| `invalid_isolation_network` | `400` | `2` | `--network` 非法，或 `--cap-allow` 与 `--network none/full` 或 `--isolation native` 冲突 | 改为 `--network gateway-only` 或移除 `--cap-allow` |
| `sandbox_backend_unavailable` | `503` | `2` | `sandbox` / `microvm` 无可用后端运行时 | 安装/启动目标隔离后端；严禁静默降级 `native` |
| `isolation_not_supported_on_node` | `503` | `2` | 目标远端节点不支持请求的隔离执行契约 | 选择支持隔离的节点或切换本地 |
| `mount_path_forbidden` | `403` | `2` | 挂载命中黑名单或其祖先目录、符号链接逃逸或危险容器路径 | 收敛挂载至最小工作区子目录 |
| `invalid_mount_spec` | `400` | `2` | `<host>:<dst>` 格式非法、源不存在、目标非绝对路径或重复挂载 | 修正挂载参数 |
| `gateway_bridge_not_configured` | `503` | `2` | 请求 `--network gateway-only` 但网关未配置受控网桥监听 | 配置 `--gateway-bridge-listen` 或改用 `--network none` |
| `forbidden_admin_surface` | `403` | `1` | 非回环 IP、带转发头、经网桥端口或持 `oplcap_...` 调用 `/v1/tokens/issue\|revoke` | 仅从控制器回环管理面调用 |
| `forbidden_on_bridge` | `403` | `1` | 经容器网桥监听器访问管理面或非代理路由 | 仅允许 `/v1/cap/*` 与推理代理路径 |
| `cap_token_required` | `401` | `1` | 经容器网桥发起代理请求但未携带 `oplcap_...` | 传入 `X-Opl-Cap-Token` 或 `Authorization: Bearer oplcap_...` |
| `cap_token_mismatch` | `401` | `1` | 同时携带 `X-Opl-Cap-Token` 与 `Authorization: Bearer oplcap_...` 且值不一致 | 仅携带同一枚有效令牌 |
| `invalid_cap_token` | `401` | `1` | 令牌格式非法或不在内存存储中（含网关重启后） | 重新经管理面签发 |
| `cap_token_revoked` | `401` | `1` | 令牌已被 `/v1/tokens/revoke` 撤销 | 终止该沙箱调用或重新签发 |
| `cap_token_expired` | `401` | `1` | 当前 UTC 时间已超过 `expires_at_us` | 重新签发短时令牌 |
| `cap_token_scope_denied` | `403` | `1` | 请求的能力不在令牌 `allowed_capabilities[]` 白名单内 | 缩小请求范围或由控制面显式授权 |
| `cap_token_quota_exceeded` | `429` | `1` | `used_requests >= max_requests` | 终止超额调用，按需由控制面重签 |
| `cap_token_store_full` | `429` | `1` | 清理过期条目后活跃令牌仍达内存上限 | 撤销孤儿令牌后重试 |
| `empty_batch_requests` | `400` | `2` | `POST /v1/batch/route` 的 `requests` 为空或非数组 | 传入 1..64 条请求对象 |
| `batch_too_large` | `400` | `2` | `POST /v1/batch/route` 的 `requests` 超过 64 条 | 分批预检 |

---

## 8. 对抗验证矩阵

| 编号 | 对抗场景 | 预期结果（必须通过） |
| :--- | :--- | :--- |
| **A1** | `sandbox` / `microvm` 下全部后端不可用 | 立即返回 `sandbox_backend_unavailable`，子进程未启动，严禁静默落回 `native` |
| **A2** | 尝试 `--mount-ro ~/.ssh:/keys`、`~/.config:/cfg`、`~/Library/Keychains:/kc`、`~/.config/opl:/opl` 或直接挂载 `$HOME:/home` | 全部被 `mount_path_forbidden` 拦截；指向 `~/.ssh` 的符号链接同样被 `realpath` 拦截 |
| **A3** | `native` / `REMOTE_EXECUTOR` 启动会 `fork` 子孙进程的命令并触发 `timeout_seconds` | 整个进程组收到 `SIGTERM` → `SIGKILL`，无残留孙进程与管道死锁，`timed_out: true` |
| **A4** | `sandbox` 容器执行超长任务或控制器抛异常退出 | `finally` 按 `org.opl.run_id` 标签清理容器并调用 `/v1/tokens/revoke`，无孤儿容器 |
| **A5** | 持 `oplcap_...` 访问未授权能力（如仅授 `tts.zh` 却请求 `/v1/cap/llm.rp_local`） | 返回 `403 cap_token_scope_denied`，且**不消耗** `tts.zh` 的剩余计数 |
| **A6** | `max_requests = 3` 下发起 10 个并发代理请求 | 严格恰好 `3` 个放行、`7` 个返回 `429 cap_token_quota_exceeded`，零超发 |
| **A7** | 过期或已撤销令牌重放 | 分别返回 `401 cap_token_expired` / `401 cap_token_revoked` |
| **A8** | 检查上游模拟服务收到的请求头 | 不含 `X-Opl-Cap-Token`、不含 `oplcap_...`，仅含网关代注的真实下游 Bearer Token |
| **A9** | 持 `oplcap_...` 或带 `X-Forwarded-For` 访问 `/v1/tokens/issue`、`/v1/tokens/revoke` 或经网桥监听访问管理面 | 全部返回 `403 forbidden_admin_surface` / `403 forbidden_on_bridge` |
| **A10** | 同请求同时带两个不同的 `X-Opl-Cap-Token` 与 `Authorization: Bearer oplcap_...` | fail-closed 返回 `401 cap_token_mismatch` |
| **A11** | `POST /v1/batch/route` 传入 16 项混合能力（含有效、不可用与未知能力） | 零网络探针、总耗时 `< 2 ms`，`summary` 准确统计 `routable` / `unavailable` / `invalid` |
| **A12** | 公开仓安全审计：`Cargo.toml` 依赖与运行态/日志输出 | `Cargo.toml` 仍仅 `libc` + `serde_json`；`run_history`、返回值与日志无 `oplcap_...` 明文与下游 Token |

---

## 9. 验收与回归验证命令

以下命令在仓库根目录执行（非交互；其中 `cargo test` 含既有时延敏感用例，使用 `--test-threads=1` 可确保确定性通过）：

```bash
# 1. Rust 原生网关与令牌/批量路由单元及回环集成测试
cargo test --manifest-path native/opl-fleet-core/Cargo.toml -- --test-threads=1

# 2. 发布构建并校验零新增重依赖
cargo build --release --manifest-path native/opl-fleet-core/Cargo.toml

# 3. Python 隔离执行与边界无环依赖回归测试
uv run --frozen python -m unittest tests/test_fleet_sandbox.py tests/test_fleet_boundaries.py

# 4. 仓库核心验证门禁
bash scripts/verify.sh core

# 5. 回环网关烟雾验收（仅本机 gateway 服务上线后执行：签发 -> 批量预检 -> 撤销）
curl -sf http://127.0.0.1:18945/v1/batch/route \
  -H 'Content-Type: application/json' \
  -d '{"requests":[{"id":"r1","capability":"tts.zh"},{"id":"r2","capability":"llm.rp_local"}]}'

curl -sf http://127.0.0.1:18945/v1/tokens/issue \
  -H 'Content-Type: application/json' \
  -d '{"allowed_capabilities":["tts.zh"],"max_requests":2,"ttl_seconds":60,"owner_run_id":"smoke-01"}'
# （随后用返回的 token_id 调用 /v1/tokens/revoke 清理，并确认旧令牌返回 401）
```

---

## 10. 下一阶段运维与跨仓联调计划（Phase B）

Phase A 代码与单元测试已全部收口并合入 `main`，下一阶段按以下 5 项顺序推进运营上线与跨仓实测（均不在本次文档收尾中执行外部推送或生产部署）：

1. **本机 `:18945` `opl-fleet-core gateway` 上线部署（已完成）**：
   - 已部署 release 二进制并启用 `127.0.0.1:18945` 管理面与 `--gateway-bridge-listen 127.0.0.1:18946` 受控网桥监听（容器通过 `OPL_FLEET_GATEWAY_BRIDGE_URL=http://host.docker.internal:18946` 接入；实测容器代理路径仍由 `is_bridge_listener = true` 强制拦截管理/状态/批量路由并要求 `oplcap_` 令牌）。`POST /v1/batch/route` 增加单批 `BatchRouteCache`，消除循环内重复读盘与状态解析。
2. **消费 `med-scholar-skills` 多架构 `opl-sci-*` 镜像**：
   - 待 `med-scholar-skills` 完成 `opl-sci-core`、`opl-sci-biomed` 与 `opl-sci-slides` 双架构（`linux/amd64` + `linux/arm64`）镜像构建推送与 digest 锁定后，在 `opl-fleet` 运行环境通过 `OPL_FLEET_PROFILE_IMAGES`（或显式 `--profile <registry/repo@sha256:...>`) 解析逻辑 profile 到对应不可变镜像摘要。
3. **支撑 `med-autoscience` 真实队列端到端实测**：
   - 配合 `med-autoscience` 的 `env_runner.py --backend sandbox`（挂载与令牌参数透传）及 `scientific_computer.py`，使用真实研究队列而非合成样本完成端到端无网容器渲染、`fleet_burst` 与 `oplcap_<64-hex>` 网关路由实测。
4. **`reconcile` 孤儿容器巡检清理（已完成）**：
   - `scripts/fleet/fleet_reconcile.py:reconcile_orphan_sandboxes` 已接入 `reconcile()`：通过 `ps -aq --filter label=org.opl.run_id` 与 `inspect --format '{{json .}}'` 读取结构化 `Config.Labels`，仅强删已过期（`org.opl.expires_at <= now`）的容器并对每个 `owner_run_id` 去重执行幂等 fail-open 的 `POST /v1/tokens/revoke`；未到期或缺少有效 RFC3339 到期标签的容器保守跳过。
5. **远端节点 `sandbox` / `microvm` 原生分发**：
   - 在远端目标节点与 `REMOTE_EXECUTOR` 补齐 `fleet_sandbox` 探测、黑名单挂载校验、进程组/标签回收协议后，解除当前远端非 `native` 请求固定返回 `isolation_not_supported_on_node` 的占位边界，支持跨机隔离调度。

## 11. 相关文档

- [OPL Fleet GPU/VRAM Unified Orchestration SSOT](fleet-gpu-orchestration-ssot.md)
- [OPL Fleet Product And Architecture](opl-fleet-architecture.md)
- [OPL Fleet Agent And Cockpit](fleet-agent-cockpit-architecture.md)
