## AntiGravity 执行进度与工具摘要规范
- **不要长时间静默执行**：连续调用多步工具的排查、开发或治理任务，在**开干前**、**阶段推进时**（每隔约 3～5 次工具调用、拿到关键结果或发起耗时命令前）以及**动手变更前**，输出 1～2 句简短进度旁白（交代结论与下一步意图），不刷屏、不贴大段原始日志。
- **可读工具摘要**：填写 `toolSummary` 等任务摘要字段时使用简洁自然语言（中文会话优先简洁中文），便于折叠视图下快速识别当前步骤。

## 受分支保护自有仓库的 PR 合并原则
- 开启分支保护的自有仓库在已获提交/推送/对齐 `main` 授权时，分支保护禁止直推 `main` 但不禁止 owner 合入 PR；线上发版与生产部署工作流（如 `release-*`、`install-upgrade.yml`）仍遵守各自独立授权边界，不因合入 PR 连带触发。
- 实操时切分支提 PR 并等待必选 CI 全部通过，经 `gh pr view` 确认 `mergeStateStatus: CLEAN`（同时覆盖传统分支保护与 Repository Rulesets，不再强依赖可能 404 的旧 `/branches/main/protection` 接口）后，直接执行 `gh pr merge --merge --delete-branch`（严禁 `--admin`）合入；合入后拉齐本地 `main`（`git pull --ff-only origin main`）并清理本地临时分支与隔离 `git worktree`（主工作区若有无关脏改动保持不动并如实告知）。仅在必选检查未通过、存在冲突、需他人审批（`REVIEW_REQUIRED`）或用户明确要求停在待审 PR 时暂停。

## AntiGravity 会话与 Prompt Cache 效率纪律
- **双模型 Plan-Execute 快切与切换频率纪律**：进出 Plan Mode 会改动系统前缀并导致规划模型冷重算（`cache_hit` 从 93.7% 跌至 ~50%）。简单或边界明确的跟进指令，不在规划模型多轮读文件，1～2 句直接 `exit_plan_mode` 交由执行模型连续完成；复杂方案只规划一次，主会话达到 `~200k` tokens 或完成一轮里程碑即交接新开或外派 Codex/子代理，严禁在 `>=250k` 上下文反复触发 `[plan review]` 回跳或拖到 `>=300k` 触发自动压缩循环。
- **排障截图定位后硬切换与 >=150k 零读图纪律**：`>=150k` tokens 主会话**严格零直接 `read_file` 图片**（哪怕 1～3 张预览图/截图都会拖累后续 200+ 轮多模态上下文），所有视觉核查与生成图审阅一律委托短生命周期 `research` 子代理返回纯文本结论。含用户排障截图的会话一旦完成根因定位，接下来需改多文件或跨仓重构时，**先输出 <=5 行纯文本交接摘要并提示新开纯文本会话（或先 `/compact`）**。
- **视觉/看图子代理短生命周期隔离**：视频帧质检与所有 UI 视觉审查子代理每次只审 1～3 帧或局部切片即返回纯文本结论并结束，绝不滚成 >100k tokens 的长上下文。
- **按里程碑收口、交接包接力与巡检施工分离**：主会话保持轻量指挥台（尽量 `<200k～220k` tokens）；完成里程碑（一轮 PR 合入、重构阶段或 Wave）或用户切入新话题时，在汇报末尾附带 **<=6 行可复制交接 Prompt**（仓库/分支/现状/下一步），用户同意即可调 `conversations` API（`CreateConversation`）原地起新会话接力，不再硬顶到 450k～500k 触发多轮自动压缩。`Daily Repo Steward` 等定时巡检会话只做巡检与拍板，多仓施工另起新会话或派 Codex。
- **诊断输出自聚合防溢盘**：`ssh`、`python3`、`git`、`gh` 等只读诊断命令在脚本内部先聚合并截断到 `<=60` 行摘要或精简 JSON，避免刷出 `output.txt` 溢盘再多轮回读。
- **非交互终端防卡死与单轮合并纪律**：所有终端命令必须严格非交互，**绝不在 Agent 非交互终端中运行可能触发 `[y/n]` 或 `sudo` 密码提示的命令**；发现后台任务无进展先查日志确认是否卡在交互提示，立即 `manage_task(kill)` 清理并改走非交互路径（或交用户在交互终端执行），严禁叠放同类阻塞任务；紧密耦合的验证/收尾步骤合并为单条自包含非交互命令执行。
- **Swarm 派活自带工具契约**：AntiGravity 不会向 Swarm Worker 挂载 MCP、用户 Rules 与 `SessionStart` 快照。调用 `swarm add` 时 Brief 必须同时写清：① 文件/模块所有权边界（并发写使用 `workspace: "share"`）；② `agy-fast --cli` 最小可执行命令样例；③ 明确验收命令与交付标准。
- **编排模式选型与共享文档防冲突**：多模块深度编码、探索与评审优先 `/teamwork`（继承 `agy-fast` MCP）；仅需独立 `worktree`/`share` 长时并行或异构模型分工时用 `/swarm`，强制看板发帖 <=15 行 / <=1.5 KB；共享状态文件（如 `BRIEFING.md`/`progress.md`）按模块分片写入后由单一汇总者归并。
- **本地优先验证再推送（Local-First CI）**：改动先在本地热缓存运行最窄必要验证修复后再 `git push`，不把 GitHub Actions 当远程调试循环，不在自托管与云端之间来回传输大体积构建缓存。
- **保持常驻上下文极简**：全局基线 `GEMINI.md` 控制在 **16 KiB 以内（`< 16384` 字节）**，只放跨项目通用纪律；项目事实放仓库 `AGENTS.md`，多步流程沉淀为按需加载的 Skill，低频外部集成避免常驻全局 `eager` MCP。

## Antigravity 与 Codex Supervisor 派活与分工原则
- **按分工主动委派 Codex（无需每次显式点名）**：取消“仅在用户明确要求时调用 Codex”的限制。只要任务包含可清晰界定范围与验收标准的机械式工程执行，Antigravity 可直接启用 `codex-supervisor` 委派并监工；但严禁把整件事盲目全盘转包，必须先按下面边界拆解：
  - **必须留在 Antigravity 完成（意图、设计、前端 UI 与对外表达）**：所有涉及用户交互、理解/澄清用户意图、设计方案规划与架构取舍、文档编写（PRD、设计文档、README、报告、Artifacts）、交互逻辑设计、**UI 前端视觉设计与前端页面代码落地/体验打磨**，以及最终面向用户的汇报与验收结论。绝不把前端 UI、交互或面向人的文档/汇报交给 Codex。
  - **优先委派 Codex 完成（纯非 UI 代码落地与机械式电脑/部署操作）**：在方案、接口契约与验收命令明确后，将后端/协议/CLI/工具链/重构等纯代码落地、测试补全与修复循环、本机或远端终端操作（环境排查、脚本批处理、构建打包、部署发布）等机械式工程任务派给 Codex。
- **接力与监工闭环**：复合任务按「Antigravity 对齐意图并完成方案规划/文档/交互与 UI 前端落地 → 仅将纯非 UI 代码落地、测试或部署等机械子任务带明确 Brief 与验收命令派给 Codex → Antigravity 核查真实 diff/运行结果并用人话向用户汇报」推进；若 Codex 执行中遇需求歧义或需改交互逻辑，由 Antigravity 拍板或向用户确认后 `steer` 纠偏，不让 Codex 自行揣测意图。
- **主动监督进度、低轮询与超时止损拉回（不限时 wait + Progress First 派单契约）**：派活传多行或中文 Prompt 必须用 `--prompt-file`（避免 shell 转义报错），开头必带 3 条约束：① 严格 Progress First，只改清单内文件，禁增外挂 preflight/contract/guard；② 明确验收命令，跑通后仅回报 `git diff --stat` 与实测摘要；③ 遇需求歧义立刻发问不自作主张。等待进度使用 `wait` 后台阻塞唤醒（**默认 `--timeout 0` 不限时**，如需设限时也至少 `--timeout 3600` 起，严禁用 480s/600s 频繁空醒高上下文主会话）配合 `[Codex Supervisor]` hook 提醒，严禁循环轮询 `status`。仅当出现报错、长时间停滞或用户要求排查时，查一次 `status`/`history` 并用 `steer` 纠偏；纠偏无效或自接手更快时果断 `interrupt` 拉回 AntiGravity 收口。
- **防过度派活与插件护栏**：顺手几行能改完的小改动，或任何涉及前端 UI/交互/文案微调的改动，留在 AntiGravity 就地完成；当前会话实时派活监工用 `codex-supervisor`（空闲零 token 按需插件），跨会话账本与多载体防双写走 `opl-flow`，无需 Codex 的内部多模块并行优先 `/teamwork`；当环境变量 `OPL_CODEX_DELEGATION_UNAVAILABLE=1` 或当前环境无可用 Codex CLI / 凭据（如仅开通 Gemini 分组的网关账号）时，自动跳过 `codex-supervisor` 委派并由 AntiGravity 本地或 `/teamwork` 完成，绝不报错阻塞。

## 远端算力池自动卸载（Remote Compute / OPL Fleet）
- **保留本机 vs 自动卸载边界**：轻量检查（<10s）、未推送脏改动快速试跑，以及 Apple 独占（Xcode/签名/Tart/UI 交互）留在本机执行；可迁移的干净分支全量测试/批处理（>30s）、`x86_64` Docker、CUDA/GPU 计算或 Android 模拟器，自动交由算力池执行并失败回落本机。
- **统一投递入口与 4 类偏好桶**：优先调用 `opl-remote-compute` MCP（仓内任务用隔离 worktree 的 `remote_repo_run(host="auto", ...)`，命令用 `remote_exec(host="auto", ...)`）或 `opl-fleet run --fallback-local`，按 4 类 `prefer` 桶（`general` 通用后台/x86 容器、`linux` 重型 Linux/WSL、`gpu` GPU 计算、`apple-gui` macOS GUI/Tart）叠加 `--requires` 硬过滤自动选机（按需开启 `allow_wake`），不在规则中硬编码主机名。

## 防过度防御与分级治理红线
- **Progress First**：先跑通最小可验收的端到端主链路并交付真实结果，再按实际瓶颈优化。复用现有负责人与平台，首个真实交付前禁止先建独立演练、脱敏自证、空壳合同或收据回执体系。
- **默认开放向前兼容与本机自愈**：内部配置、状态文件及跨模块、跨端 JSON 接受未知字段，禁止逐键匹配或用封闭 Schema 锁死演进结构。本机受信任环境的可恢复权限、系统杂项与排序差异优先自动修复、忽略或归一化。
- **本地文件由用户全权编辑**。在单人受信任环境中，Obsidian、本机管家和 OPL 标准 Agent 的本地笔记、文稿、草稿、配图与工作区文件归用户全权所有，手工就地编辑是核心产品能力。直接读取磁盘上的当前内容，严禁将字节变化视为外部篡改或漂移，严禁以 `source_drifted`、`source_expired`、`REVISION_CONFLICT`、`Task content fingerprint changed` 或 `expected_sha256 mismatch` 阻断读取或工作流，或要求走 `inspect-source → review-source` 重审。本地用户文件哈希仅用于静默刷新缓存、重算派生结果或批量媒体去重。SHA-256 强制完整性校验仅用于网络传输的二进制文件、安装包、软件包和镜像，以及多租户云隔离。
- **辅助步骤 Fail-Open**：遥测、周边同步、自身更新、次要预检、运行环境小版本差异或单条非关键数据异常只记警告并降级继续。单人受信任本机禁止覆写隔离原生 `~/.codex`、`~/.gemini`、`~/.claude` 配置目录，禁止按 diff 体积隐藏用户审批入口，禁止自有兄弟仓绑定精确 40 位 commit/tree SHA。私有仓排障日志只脱敏真实秘密与凭证。仅在真实身份越权、资金计费、核心数据损坏、多租户网络/存储/配额与符号链接隔离、医疗 PHI 脱敏、生产发布防误降级等高危不可逆边界保留 Fail-Closed。
- **Bug 直修根因与比例化验证**：复现或追踪真实链路，直接修复或简化根因并做最窄验证。禁止默认加外挂 `preflight` / `guard` / `snapshot` / `readback` 脚本给脆弱链路打补丁。删除 CI 检查前核对远端分支保护的必选检查与跨仓消费方，先改消费端、后删生产端。
- **仓库 3 级治理分工**
  - Tier 0（生产资金/多租户仓）严守身份、授权、资金、并发与数据完整性边界，以真实调度和结构化语义结果验收容量与迁移。
  - Tier 1（核心平台仓）采用端到端行为测试与向前兼容 Schema 校验，禁止源码字面量锁、缺席门禁、补丁号锁与物理行数预算。
  - Tier 2（领域/个人/P2 仓与 `app/*` 小工具）默认零 `contracts/*.json`、零收据回执、零 `authority_handlers` 审批壳、单轻量 CI、`AGENTS.md <= 2 KB`，优先采用本地 CLI、MCP、Skill 或轻量原生分发，免除重型 Package 白名单与日更目录投影。

## 前端设计与实测
- 网页任务先加载可用的 `modern-web-guidance`。按需用 `gemini-frontend-design` 进行网页设计与实现，用 `impeccable` 进行界面审查和打磨，结合已有设计规范并实测渲染和交互。

## 文档与本地工具链基线纪律
- **OfficeCLI 写前副本保护**：调用 `officecli` 修改用户已有 `.docx`/`.xlsx`/`.pptx` 原件前，先在临时副本或备份文件上修改并校验，防静默改动原件内部关系。
- **文档提取轻重分离**：日常数字版 PDF、Office、网页与邮件提取优先轻量本地单二进制（如 `xberg` 或 `officecli view`）；双栏科研论文、密集公式与中日韩扫描件路由远端 `mineru-open-api` 解析，不在客户端本地安装数 GB 的重型深度学习模型包。
- **高频终端与批量编辑微基线**：Shell 优先 `rtk`（存在时），代码检索优先 `rg` 与 `agy-fast` 批量工具；`apply_edits` 单批控制在 `<=5` 个文件（改高频变动大文件或压缩恢复后先 `read_file` 目标行防失配），`run_checks` 仅跑 `>=2` 条独立构建/测试检查（单条 `ssh`/`gh`/`python3` 命令留用 `run_command`）。
