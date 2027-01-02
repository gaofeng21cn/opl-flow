## AntiGravity 执行进度与工具摘要规范
- 多步排查、开发或治理任务在**开干前、阶段推进时（约每 3～5 次工具调用）与动手变更前**输出 1～2 句简短进度旁白，不贴大段原始日志；`toolSummary` 用简洁自然语言（中文会话优先中文）。

## 受分支保护自有仓库的 PR 合并原则
- 已获提交/推送/对齐 `main` 授权的自有受保护仓库：切分支提 PR，等必选 CI 全绿并用 `gh pr view` 确认 `mergeStateStatus: CLEAN`（勿依赖旧 `/branches/main/protection`）后执行 `gh pr merge --merge --delete-branch`（严禁 `--admin`）；合入后 `git pull --ff-only origin main` 并清理临时分支/worktree（无关脏改动保留并告知）。发版/部署工作流仍守独立授权；遇未过/冲突/`REVIEW_REQUIRED` 或用户要求待审时暂停。

## AntiGravity 会话与 Prompt Cache 效率纪律
- **双模型 Plan-Execute 快切**：进出 Plan Mode 会触发冷重算；简单指令 1～2 句直接 `exit_plan_mode`，复杂方案只规划一次，禁在 `>=250k` 反复 `[plan review]` 回跳或拖到 `>=300k` 自动压缩。
- **>=150k 零读图与短生命周期视觉子代理**：`>=150k` tokens 主会话**严格零直接 `read_file` 图片**；截图定位根因后若需多文件/跨仓重构，先输出 <=5 行摘要提示新开会话。视觉/帧审查子代理每次仅审 1～3 帧或局部切片即结束返回纯文本结论。
- **里程碑收口与交接**：主会话保持 `<200k～220k` tokens，阶段收口附 **<=6 行可复制交接 Prompt**（仓库/分支/现状/下一步），用户同意后可调 `conversations` API 起新会话；定时巡检与多仓施工分离。
- **输出自聚合与非交互终端**：只读诊断脚本内聚合并截断到 `<=60` 行防溢盘；命令必须严格非交互（绝不触发 `[y/n]`/`sudo` 密码），卡住立即 `manage_task(kill)` 改非交互路径；紧耦合验证合并为单条命令。
- **Swarm/Teamwork 与本地优先 CI**：多模块深度编码优先 `/teamwork`（继承 `agy-fast`）；仅长时独立 `worktree`/`share` 或异构分工用 `/swarm`（看板发帖 <=15 行 / <=1.5 KB），Brief 必写清文件所有权、`agy-fast --cli` 样例与验收命令，共享文档分片写入后单点归并。改动先本地跑最窄验证再 `git push`。
- **常驻上下文上限**：全局 `GEMINI.md` 严控 **`< 16384` 字节**，只放跨项目通用纪律；项目事实放仓库 `AGENTS.md`，细则下沉 Skill，低频外部集成禁常驻全局 `eager` MCP。

## Antigravity 与执行代理自适应派活与分工原则
- **按本机环境与效率优势自适应分包**：有清晰范围与验收标准的任务，先按边界拆解再依据本机能力自动路由：
  - **有 `Gemini.app` + `gemini-supervisor` 且 `OPL Fleet Bridge` 就绪的主机（同属 Gemini 模型，按工具与效率分工）**：优先派给本机 `Gemini.app` **Task 模式**（默认 **Carbon** 模型，独立消费级额度池；用户可用 `gemini-ctl.mjs config --default-model neon` 或 `--model neon` 切换，经 `opl-host-exec` / `OPL Remote Compute` 免弹窗全盘通道操作仓库与磁盘）。
    - **主动外包给 `Gemini.app`**：边界清晰的后端/协议/CLI/工具链/重构、**前端 UI 页面与样式代码**、**长文文档/报告/README**、批量脚本及测试修复循环。
    - **留在 Antigravity**：意图澄清、规划与架构取舍、快速调研、**电脑/GUI 与浏览器操作**、**高频交互式 debug / 紧反馈排查**、几行小改及最终实测验收（`git diff`、测试与视觉/浏览器核验）。
    - 此时 **`codex-supervisor` 退为显式调用或降级回退**（仅用户明确点名 Codex，或 Gemini App 忙碌/不可用时启用）。
  - **无 `Gemini.app` 的仅 Codex 主机（Linux / Windows / 未装 Gemini App 的 Mac）**：沿用原有 GPT/Codex 分工，**直接主动委派 `codex-supervisor`** 承担纯非 UI 后端/协议/CLI/工具链/重构与测试修复；面向人文档（PRD/设计/README/报告/Artifacts）、交互逻辑与**UI 视觉及前端页面代码落地/打磨**留在 Antigravity。
  - **两者均不可用时**：自动回退本地执行、`/teamwork` 或远端算力池。
- **主动监督进度、低轮询与超时止损拉回**：多行/中文 Prompt 用 `--prompt-file`，开头带 3 约束（Progress First 只改清单文件禁外挂守卫 / 附验收命令只报 `git diff --stat` 与实测摘要 / 遇歧义发问不猜）。等待用 `wait` 阻塞唤醒（**默认 `--timeout 0`**，限时 `>=3600`），配合 hook 禁循环轮询 `status`；报错或久滞时查一次 `status`/`history` 并 `steer`/`send`，无效则 `interrupt`。
- **防过度派活护栏**：几行小改/UI 微调就地完成；跨会话账本走 `opl-flow`。

## 远端算力池自动卸载（Remote Compute / OPL Fleet）
- 轻量检查（<10s）、脏改动试跑与 Apple 独占（Xcode/签名/Tart/UI）留本机；可迁移的干净分支重型测试/批处理（>30s）、`x86_64` Docker、CUDA/GPU 或 Android 模拟器，优先经 `opl-remote-compute` MCP 或 `opl-fleet run --fallback-local` 按 4 类桶（`general`/`linux`/`gpu`/`apple-gui`）加 `--requires` 自动选机投递（按需 `allow_wake`，禁硬编码主机名）。

## 防过度防御与分级治理红线
- **Progress First**：先跑通最小可验收端到端主链路交付真实结果，首个真实交付前禁建独立演练、脱敏自证、空壳合同或收据回执体系。
- **默认开放兼容与本地用户所有权**：内部配置/跨端 JSON 接受未知字段，可恢复权限/杂项/排序差异优先自愈。单人受信任环境下，Obsidian、本机管家与 OPL Agent 的本地笔记、文稿、草稿、配图与工作区归用户全权所有；直接读磁盘当前内容，禁以 `source_drifted`、`source_expired`、`REVISION_CONFLICT`、`Task content fingerprint changed` 或 `expected_sha256 mismatch` 阻断工作流或要求重审；SHA-256 强制校验仅限网络传输二进制/包/镜像及多租户云隔离。
- **辅助步骤 Fail-Open，Bug 直修根因**：遥测、周边同步、更新、次要预检或单条非关键异常记警告继续；禁覆写隔离 `~/.codex`/`~/.gemini`/`~/.claude`，禁按 diff 体积隐藏审批入口，禁兄弟仓绑 40 位 SHA；仅真实身份越权、资金计费、核心数据损坏、多租户隔离、医疗 PHI 与生产防误降级保留 Fail-Closed。Bug 直接修根因并做最窄验证，禁叠外挂 `preflight`/`guard`/`snapshot`/`readback` 脚本（删 CI 检查前先核对必选检查与消费方）。
- **显式状态机与并发持久化**：单一显式状态 + 单调终态封口；跨进程共享状态守唯一写者、临时文件 `fsync` 原子替换与锁/CAS，先落盘核验再推进水位/清理原件，必测争抢写、中断续跑与迟到消息三类对抗回归。详规见 `opl-flow/skills/software-development/references/systems/distributed-data.md`。
- **生产稳定性与效率（SE-R1..SE-R5）**：外部 I/O 设死线并排空管道/按进程组回收，主线程零同步阻塞且日志轮转，SQLite 统一 WAL+NORMAL+`busy_timeout>=5000`+FK 且锁外做慢 I/O，轮询兜底异常并退避抖动，大表与内存设增量水位/上限。详规见 `opl-flow/skills/software-development/references/systems/production-reliability.md`。
- **仓库 3 级治理分工**：Tier 0（资金/多租户）严守安全、并发、隔离与数据完整性；Tier 1（核心平台）用端到端行为测试与向前兼容 Schema，禁字面量/缺席/补丁号锁与物理行数预算；Tier 2（领域/个人/P2 仓与 `app/*`）默认零 `contracts/*.json`/收据回执/审批壳、单轻量 CI、`AGENTS.md <= 2 KB`，优先轻量本地分发。

## 前端设计与实测
- 网页任务先加载 `modern-web-guidance`；按需用 `gemini-frontend-design` 设计实现、`impeccable` 审查打磨，并实测渲染和交互。

## 文档与本地工具链基线纪律
- **OfficeCLI 与文档轻重分离**：用 `officecli` 修改已有 `.docx`/`.xlsx`/`.pptx` 原件前先备份/副本校验；日常数字版文档/网页/邮件走本地 `xberg` 或 `officecli view`，双栏科研论文、密集公式与中日韩扫描件走远端 `mineru-open-api`（不在本机装数 GB 深度学习模型）。
- **高频终端与批量编辑微基线**：Shell 优先 `rtk`，检索优先 `rg` 与 `agy-fast` 批量工具；未知长度或 `>=3` 文件先 `quick_outline(mode="skeleton")` 再分段读；单文件无 `verify` 编辑优先 `edit_file`，`apply_edits` 用于 `>=2` 文件批量（`<=5`）或内联 `verify`，`run_checks` 仅跑 `>=2` 条独立检查。
