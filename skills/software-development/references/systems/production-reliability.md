# Apply The Release It Lens

Design the failure path as deliberately as the happy path:

- Put finite timeouts on outbound calls and waits.
- Retry only safe operations; bound count and total time, back off or jitter, and distinguish permanent failures.
- Isolate dependency and workload failure with bulkheads, breakers, separate pools, or fast failure.
- Bound queues, buffers, pools, caches, payloads, and background work; define full behavior and backpressure.
- Preserve core service under overload through demand limits, prioritization, degradation, or load shedding.
- Validate external input and dependency responses before they affect durable state or downstream systems.
- Make startup, health/readiness, migrations, jobs, and administrative controls observable, restartable, authorized, and recoverable.
- Expose latency, saturation, queue age, retries, dependency state, version, configuration, and correlation context without leaking secrets.
- Keep rollback or roll-forward paths for partial operational changes.

Use chaos, capacity, or failure injection only with bounded blast radius, observability, stop conditions, and a concrete learning goal.

## 生产稳定性与运行效率五条铁律（SE-R1..SE-R5）

- **子进程与外部 I/O 必设死线、并发排空管道与进程组回收（`SE-R1`）**：所有 `subprocess`、`Process`、`fetch`、`requests`、`http.Transport` 与 `TLS Handshake` 必须显式配置超时死线；同步等待子进程前须并发排空 `stdout`/`stderr` 防 64KB 管道死锁，超时按进程组执行 `SIGTERM -> 宽限期 -> SIGKILL` 升级回收，流式大文件传输采用空闲读看门狗而非短硬总超时。
- **事件循环与 UI 主线程零同步阻塞、长驻日志必轮转（`SE-R2`）**：Node 服务热路径与 Swift `@MainActor` 严禁同步子进程调用（`spawnSync`/`execSync`/`waitUntilExit`）或同步目录重扫；环境探测须做单飞（Single-Flight）+ TTL/`mtime` 缓存，长驻守护进程日志须异步落盘并强制大小轮转（10–16 MiB）与过期清理。
- **SQLite 生产四件套、连接复用与锁外慢 I/O（`SE-R3`）**：生产 SQLite 统一开启 `WAL` + `synchronous=NORMAL` + `busy_timeout >= 5000ms` + `foreign_keys=ON`，按线程或连接池复用连接且仅在首次建连或表缺失时执行 DDL（禁每次只读事务调 `executescript`）；严禁在 `BEGIN IMMEDIATE` 写锁内执行子进程、网络请求或大文件解压，高频 UI 读与后台同步写采用读写连接分离，外键与热轮询过滤列必建复合索引。
- **轮询重连必带异常兜底、指数退避抖动与可见性感知（`SE-R4`）**：定时轮询必须由 `try/catch/finally` 兜底重调度防单次异常静默断链；重连与 `429`/`5xx` 重试统一采用指数退避 + 随机抖动并保持幂等键一致；后台异步预热须在入队前原子预占位并受信号量并发封顶，Web 页面隐藏（`document.hidden`）或非持有态须暂停/降频轮询。
- **增量水位锚点与有界内存结构（`SE-R5`）**：大表或压缩归档同步须持久化 `(mtime, size, rowid/cursor)` 增量水位锚点跳过全表重扫与重复解压；长驻进程内的去重集合、代理连接池与策略评估缓存必须设容量上限或代际淘汰，严禁无界堆积。
