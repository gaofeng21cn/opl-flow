# Apply The DDIA Lens

Make the data contract explicit before changing the system:

- Identify the source of truth and label every cache, index, projection, search copy, read model, or materialized view as derived state.
- Distinguish accepted, persisted, visible, applied, and durable success.
- Define behavior for timeout, unknown success, duplicate delivery, replay, reordering, crash, partial write, and stale read.
- Scope ordering and consistency to the smallest key, partition, aggregate, or invariant that requires them.
- Make retryable work idempotent or give it an explicit deduplication and recovery contract.
- Evolve schemas, APIs, messages, and events across old readers, old writers, stored data, and in-flight work.
- Match transaction isolation and coordination to named invariants; do not assume exactly-once delivery.
- Give derived data observable lag, repair, and deterministic rebuild paths.
- Choose replication and partitioning from actual access patterns, failure tolerance, locality, hot keys, and rebalancing cost.

Verification must cover the named failure semantics, not only the happy path.

## 显式状态机与并发持久化四条铁律

- **唯一显式状态与终态封口**：凡含生命周期的队列、绑定、会话、硬件接管、多步归档或渠道发布，必须用单一显式状态字段与合法转移守卫表达（禁靠多布尔位或文件存在性拼凑隐式状态，亦无需提前建空壳 `contracts/*.json` 或状态机编译器）；终态必须单调封口（配合递增 `epoch` 或短时墓碑拦截乱序迟到事件防僵尸复活），有向依赖（DAG）上游回退时必须反向拓扑级联重置传递下游状态。
- **跨进程共享状态三纪律（唯一写者 · 原子替换 · 持锁/CAS）**：守护进程或系统扩展在线时任唯一写者，前台界面统一经 IPC 委托而不绕写底层文件（仅 IPC 断连解绑允许本地兜底清理）；状态与配置落盘一律同目录临时文件写完 + `flush` + `fsync` + `os.replace`/原子重命名，禁原位截断直写；跨 `await`/网络/子进程的“读-改-写”必须持排他文件锁/`BEGIN IMMEDIATE` 或校验版本与绑定身份 CAS（失配即作废，禁盲写覆盖）。
- **先落盘核验、后推进水位与清理**：游标推进、已应用版本提交、远端终态 `ack`、旧主键删除或暂存原件回收，必须在目标落盘并回读/回执确认后最后执行；双落点写入须显式记录可重入 `partial_*` 半程态，禁止将半完成态视为终态提前推进水位或删除原件。
- **三类对抗回归必测**：核心状态与并发持久化改动除顺风路径外，固定覆盖三类对抗测试——并发争抢写（锁或 CAS 拒绝旧写）、半途中断/超时后的幂等续跑与租约续期、终态后迟到/乱序消息不引起状态倒退或复活。
