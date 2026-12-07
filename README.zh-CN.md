<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/branding/opl-flow-logo-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="assets/branding/opl-flow-logo.webp" />
    <img src="assets/branding/opl-flow-logo.webp" alt="OPL Flow logo" width="132" decoding="async" />
  </picture>
</p>

<p align="center"><a href="./README.md">English</a> | <strong>中文</strong></p>

<h1 align="center">OPL Flow</h1>

<p align="center"><strong>个人跨载体任务总账与单机多会话协调内核 · 内置零反向依赖的自托管算力池 Runner 底座（OPL Fleet）</strong></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/branding/opl-flow-coordination-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="assets/branding/opl-flow-coordination.webp" />
    <img src="assets/branding/opl-flow-coordination.webp" alt="OPL Flow 由 Router 接收目标与事件，交给 Worker 形成成果；Ledger 保存持续工作的进展，Fleet 按需提供执行支持" width="100%" decoding="async" loading="lazy" />
  </picture>
</p>

OPL Flow 聚焦于**个人跨载体任务总账与单机多会话防撞车协调**，并在仓内内聚一套**零反向业务依赖的自托管算力池底座（OPL Fleet）**——既能让 **Codex 与 AntiGravity** 在单机共享工作区协同推进而不互相覆盖代码，也能让长周期目标跨会话、跨机器稳定接力，同时向 `Remote Compute` MCP 等外部消费者提供纯净独立的 `opl-fleet` CLI 契约。项目采用**单仓分层**架构交付（详见[架构愿景与跨仓边界](docs/architecture-vision.md)）：

- **Layer 1 · 轻量基线层（零后台进程）**：可跨工具携带的个人偏好指令（`AGENTS.md` / `TASTE.md`）、三枚按需展开的工作流 Skill（`$opl-flow`、`$software-development`、`$manage-codex-tasks`）、能力守则与可选 AntiGravity 基线模板——无需启动常驻服务或建立私有账本即可开箱使用。
- **Layer 2A · Flow 协调与总账内核（按需开启）**：面向跨天、跨工具目标的耐久追踪（私有 Beads/Dolt 总账、可读的 Obsidian + Bases 档案与可选 Linear 门户）、零 Token 本机多会话感知与 git worktree 并发防撞车保护（`Codex` / `AntiGravity`），以及统一可视化决策看板（`decision-dashboard` MCP App）。
- **Layer 2B · OPL Fleet 纯 Runner 底座与连续性桥（仓内解耦）**：将节点画像、能力选机（`select`）、短租单次投递（`run` / `run-record`）、CAS 租约（`lease`）、按需唤醒/休眠（`power --json`）与尝试遥测收敛为零 Flow 反向依赖的纯 Runner 底座（由 AST 静态门禁守护），通过 `--instance-pointer`、`--routes`（外部只读）与 `--state-root` 供外部工具纯黑盒调用；需要跨机任务接力时再按需懒加载 Flow 连续性桥。

Flow 是可选组件。缺少 Flow 不阻断 Codex、OPL Base、App、其他 Package 或领域工作。
推荐能力缺失时，体验状态降级并提供修复入口，Flow 仍可使用。

## 选择工作入口

| 需要完成的工作 | 入口 |
| --- | --- |
| 检查、安装、优化或更新 Codex 或 AntiGravity 基线 | `$opl-flow` |
| 开发、评审、架构优化、文档治理或软件交付 | `$software-development` |
| 协调原生 Codex 任务、集成、恢复或迁移执行负责人 | `$manage-codex-tasks` |
| 保存持久目标并使用可选 Linear 门户 | `$opl-flow start` |
| 接入远端机器并跨设备接力工作 | `$opl-flow fleet` |

插件提供三个路由 Skill，按任务需要加载详细指南；普通小改由模型直接完成。
独立非开发工作流由 [OPL Skills](https://github.com/gaofeng21cn/opl-skills)
维护。第三方能力使用各自的安装与更新渠道。

## 协同模型

OPL Flow 协调四种责任：Router 选择工作方法并找到当前负责人；Worker 自主推进工作、
验证成果，并交回结果或检查点；持续工作由 Ledger 跨执行尝试保存目标、负责人和
进展；需要时由 Fleet 提供环境、容量与接力支持。工作可以从当前本机任务开始，
再随需要增加持久记录或执行资源。

```text
目标/事件 → Router → 当前负责人 / Worker → 成果与证据
              ↑                 |
              └──── Ledger ←────┘（持续工作）
Fleet ── 按需 ──→ Worker 的环境、容量与接力
```

Ledger 是持久任务状态的唯一权威，连接各自 owner 保存的成果和证据。
Obsidian + Bases 提供完整人读档案，Linear 可选地投影活跃目标。更换 Worker、会话或机器后仍继续同一
目标。[工作流架构](docs/reusable-workflow-architecture.md)说明这套协同模型；
自动化交接随真实使用逐步完善，并保留负责人和写集边界。

OPL Flow 白皮书说明一致的任务接收、自动投递和可恢复执行，如何将智能体能力
组织成持续工作的体系：[在线阅读](https://gaofeng21cn.github.io/one-person-lab/latest/whitepapers/opl-flow-whitepaper.html)、
[PDF](https://gaofeng21cn.github.io/one-person-lab/latest/whitepapers/opl-flow-whitepaper.pdf)、
[正文源文件](docs/whitepapers/opl-flow-whitepaper.md)。

## 开始使用

按[新机器安装](docs/new-machine-codex-setup.md)通过当前载体安装，并在新的 Codex
任务中验证发现结果，然后输入：

```text
使用 $opl-flow setup 建立或修复我的 Codex 基线。
```

如需按 OPL Flow 基线范本直接体检并配置本机 Google AntiGravity（`~/.gemini/`），可参考[AntiGravity 基线配置](docs/antigravity-setup.md)或直接运行：

```bash
python3 scripts/opl_workflow.py antigravity doctor --json
python3 scripts/opl_workflow.py antigravity apply --dry-run --json
python3 scripts/opl_workflow.py antigravity apply --json
```

如需在单机上协同多个工具的实时对话，可启动统一零 Token 后台事件路由器（`opl-flow up`，默认 `--bridge auto`）：Codex 与 AntiGravity 对话将共用同一份耐久任务总账（Beads/Dolt），并通过 `opl-flow sessions` 与 `opl-flow ps` 自动感知本机活跃对话及触发工作区防撞车保护。

Setup 部署能力。显式执行 `$opl-flow start` 才创建或复用总账 Dashboard、Bead、
Linear 投影和唯一每小时 `OPL Flow Supervisor`。基础使用不要求 Linear 或 Fleet。

个人工作流策略与离线 Full 包必需工具清单由 [workflow-policy.json](contracts/workflow-policy.json)
维护。用户明确选择优先；OPL App 独立持有 Auto 默认模型解析与实时 Codex catalog 回退，
不再依赖 Framework 运行期特例投影。Flow 不注入隐藏提示词。

## 职责归属

OPL Flow 只聚焦于你的个人跨载体控制面与工作流基线——应用宿主、通用打包分发与各领域裁决由对应仓库各自负责，凭据、会话内容与私人路径也绝不进入公开包。

<details>
<summary>架构与跨仓职责边界</summary>

| 组件 | 职责 |
| --- | --- |
| Codex / AntiGravity | 平权执行载体，负责推理、工具执行、原生会话与 Worktree 隔离开发 |
| OPL Flow | 单仓双层个人控制面：Profile/Skill 基线、零 Token 多载体事件路由、Beads/Dolt 总账适配、Fleet 引擎、Worktree 托管与吸收审计、单一 `decision-dashboard` MCP App |
| OPL Framework (`one-person-lab`) | 通用 `opl pack` 生命周期、`opld` / `Runway` / 应用级 refs-only `packages/ledger`、Profile 模板回读与 Full 构建期能力锁编译 |
| OPL App (`one-person-lab-app`) 与 Studio / DSH 宿主 | 桌面产品真值、Auto 默认模型权威、Full 离线组装，以及挂载 Flow MCP App 的薄宿主槽位 |
| OPL Fleet Host 与 Fleet Link (`app/opl-fleet-host`, `app/opl-fleet-link`) | 宿主机特权守护、1 号顺位主舰桥状态栏（`OPL Fleet Bridge`）、45s 免 SSH 探活（`live_probes.json`）、远端 Job 自动收口与电脑端多 Harness 加密远控伴侣 |
| OPL Fleet Agent (`app/opl-fleet-agent`) | 本机只读 token 吞吐监测、可插拔 Fail-Open 三池双轨燃料官、脱敏遥测与健康探针（无节点准入、租约或调度权） |
| OPL Release 与 Catalog (`opl-release`, `opl-catalog`) | 全家族水平发布编排、标准回执观测与软件目录信任根 |
| Standard Agents (`mas`, `mag`, `rca`, `oma`, `obf`, `med-autocast`) | 各自领域的事实真相、质量裁决、产物权威、owner 回执与人工门禁 |
| OPL 总账 / Beads + Obsidian + Linear | 私人持久目标真值（Beads/Dolt）、完整人读任务档案（Obsidian + Bases）与可选活跃目标门户（Linear） |
| 私人 OPL Instance | 私人总账、拓扑、策略、运营记录和个人配置 |

Fleet workspace 与 owner migration 合同已有源码实现；[只读工作区盘点](docs/opl-fleet-architecture.md#read-only-workspace-inventory)可在不修改 Git 状态或纳入托管的前提下发现独立克隆、linked worktree 与未声明源码。具体节点、迁移或已安装
Package 仍须独立回读。[Fleet 架构](docs/opl-fleet-architecture.md)明确区分了
已有实现与更广泛的设计工作。

凭据、会话、对话内容、日志、缓存、私人路径和租约密钥不进入公开包，也不作为
节点间同步内容。

[人读档案与活跃投影](skills/opl-flow/references/ledger-human-archive.md)保留可读的
完成历史，无需为每次会话或每条历史 Bead 保留 Linear 卡片。档案回读和平台实际
额度分别验收。

</details>

## 开发

```bash
scripts/verify.sh
scripts/verify.sh full
```

通用的 v2 Package 准备、OCI 发布与内容锁编码由 OPL Framework（`one-person-lab`：`opl pack` 与 `scripts/package-release-cli.py`）和 `opl-release` 负责。可传入 `--framework-root /path/to/one-person-lab` 联动检查 Framework 的规范打包发布 CLI 是否就绪。

这些检查验证源码合同，不安装、不发布，也不证明用户机器生效。
[文档索引](docs/README.md)分别指向架构、安装、协议和维护指南。

## 许可证

[Apache-2.0](LICENSE)。第三方方法来源与许可证见
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
