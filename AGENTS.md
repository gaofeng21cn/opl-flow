# OPL Flow

本仓以**单仓双层**形态持有 OPL Flow（面向人类主权的跨载体、跨机器个人工作控制面与工程方法论包）：

- **Layer 1 · 轻量基线层**：`profile/manifest.json`、`profile/modules/01-user-preferences.md`、`templates/AGENTS.md`、`templates/TASTE.md` 构成个人指令权威链；`skills/` 严格仅暴露 3 枚 Router Skill（`opl-flow`、`software-development`、`manage-codex-tasks`）；`contracts/workflow-policy.json` 持有个人能力策略与 App Full 构建期工具锁输入；`templates/antigravity/` 提供可选 AntiGravity 基线。
- **Layer 2 · 完整控制面与多机引擎层**（按需启用，能力绝不降级）：持有零 Token 多载体事件路由与会话发现（`Codex / AntiGravity / OPL DSH` 三载体目标平权）、私有 Beads/Dolt 耐久账本与 Obsidian/Linear 同步、跨机 Fleet 容灾接力与租约调度、Worktree 物理托管与确定性吸收审计，以及单一跨端真源 `decision-dashboard/` MCP App（`opl_app_contribution.py`）。
- **严格正交边界**（详见 `docs/architecture-vision.md`）：
  - OPL Framework（`one-person-lab`）持有通用 `opl pack` 生命周期、`Runway` / refs-only `packages/ledger`、Profile 模板物化与通用 `ContributionDispatcher`，不持有 Beads/Dolt 个人账本，也不再维护 `model_projection` / `capability_strategy` / `flow_dependencies` 运行期特例投影；
  - OPL App（`one-person-lab-app`）持有 Auto 默认模型唯一权威与桌面产品真值，仅在 Full 离线包构建期消费经 Framework 编译的 `opl_flow_capability_build_lock.v1`；
  - `app/opl-fleet-agent` 只做本机只读遥测与体检探针，不持有节点准入、租约或调度权；通用全家族包发布基础设施逐步归属 `opl-release` 与 `opl pack`；
  - OPL Flow 不拥有 consumer repo 的 `AGENTS.md`、项目事实或 Standard Agents 的领域 truth。
- 目标架构、双层分工、迁移状态和安装说明留在 `README.md` 与 `docs/`，不得用根规则替代 contracts、source、tests 或 fresh readback。
- 默认验证运行 `scripts/verify.sh`；涉及完整 payload 或插件 contract 时运行 `scripts/verify.sh full`。
- 采用 Framework 的[工程限制必要性与作用范围政策](https://github.com/gaofeng21cn/one-person-lab/blob/main/docs/policies/engineering-boundary-policy.md)。保留或新增限制须证明具体可达故障，优先局部处理；旧代码、合同与测试不能单独证明收紧合理，不能以固定措辞、额外审批或发布门禁阻断普通开发和可逆操作。

<!-- CODEGRAPH_START -->
## CodeGraph

- 本仓库使用本地 `.codegraph/` 索引；该目录不得纳入 Git。
- 定义、调用、影响范围和代码路径等结构检索优先使用 CodeGraph；字面文本检索使用 `rg`。
- 索引缺失或过期时运行 `codegraph init .` 或 `codegraph sync .`。
<!-- CODEGRAPH_END -->

- GitHub 上自己新建的对外文本用英文书写：commit subject/body、PR 标题与正文、Issue、comment、Release 正文与 Release Notes。产品名、代码标识、路径、命令与原始引用除外。他人写的 Issue、PR 或 comment，无论对方用什么语言，回复沿用对方的语言；历史中已有的非英文 commit 保持原样。

- 本 Package 的唯一发布机制是 OCI，使用 OPL Catalog 声明的 `publication_ref` 与 `latest-stable`。不要创建 GitHub Release 页面或附件，也不要新增 ZIP、wheel 等平行发布脚本；annotated tag 只用于绑定源码，版本说明写在仓库文档与 Git 历史里。共享规则由 Framework 的 `docs/delivery/artifact-package-lifecycle-boundary.md` 持有。
