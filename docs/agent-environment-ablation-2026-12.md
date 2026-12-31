# Agent Environment Ablation Review

审计日期为 2026-12-31。范围覆盖当前 `~/.codex/skills`、`~/.agents/skills` 的 57 个 Skill 入口，当前 Codex 配置中的 9 个 MCP 声明，Antigravity/Gemini 的 13 个本地 Skill、3 组 MCP 配置，以及 OPL Flow、One Person Lab、OPL Meta Agent 和 OPL Instance 的有效 `AGENTS.md`。历史备份、缓存目录和已归档仓库只作为来源线索，不列入当前运行面。

## 方法

Codex Skill 做了四步消融探针。读取当前入口和真实源路径，统计过去一年会话索引中出现次数与最近日期，检查其他 Skill、Profile 和 Package 是否引用它，再把入口从临时发现清单中移除，验证剩余清单和本地 Skill frontmatter 是否仍可解析。Antigravity/Gemini 另外按它自己的 `~/.gemini/config/skills`、`GEMINI.md`、插件 MCP 配置和 FengGao Lab 分发源核对，不能把 Codex 会话文本次数当作唯一证据。自研 Skill 再加上源仓库最近一年提交、CLI/Package 入口、调用链和测试覆盖检查。这个过程是静态和运行面消融，出现次数只能作为优先级信号，不能单独证明一次有效调用。MCP 采用相同方法，另外读取本地配置的 `enabled` 状态和源代码测试覆盖。

已执行的确定性检查如下。

- 57 个 Skill 逐项完成临时发现清单移除探针，57/57 通过。
- 初始 `quick_validate.py` 检出 51 个入口通过、6 个 frontmatter 问题。现已修复 4 个 FengGao Lab Skill 的 canonical source、`wechat-mp-cli` 上游 Skill 和本机 `schwab-brokerage`，唯一 Skill 文件重新验证为 56/56 通过。FengGao Lab 修复见 [handbook PR #2](https://github.com/fenggaolab/fenggaolab-handbook/pull/2)，`wechat-mp-cli` 修复见 [upstream PR #10](https://github.com/fatecannotbealtered/wechat-mp-cli/pull/10)。
- `profile/modules/01-user-preferences.md` 与 `templates/AGENTS.md` 原先完全一致，已收缩为同一份 3,692 字节的全局规则。
- `opl-flow/mcp.json` 的 `decision-dashboard` 有源代码、包清单和测试覆盖，消融后不能移除。
- 本次没有把任何零使用 Skill 直接删除。低频能力先标为按需或待停用，避免把未来任务需求误判成死代码。

## 载体与所有权修正

### Antigravity/Gemini

FengGao Lab 的 `fenggaolab-onboarding`、`fenggaolab-hpc`、`fenggaolab-submission-check`、`fenggaolab-paper-corpus` 和 `fenggaolab-admin-sop` 由 `/Users/gaofeng/workspace/fenggaolab-handbook` 统一维护，README 明确它们通过 `npx skills add ... -a antigravity antigravity-cli` 面向 Antigravity/Gemini 分发。它们在 Codex 会话文本中为零次，不能据此停用。`fenggaolab-hpc` 在 `/Users/gaofeng/workspace/opl-ops-fenggaolab/configs/ood/public/agent/SKILL.md` 还有一份门户副本。两份内容存在已知版本差异，门户副本包含更完整的运维事实，当前没有证据表明它是这五个 handbook Skill 的 frontmatter 源头，因此本次不把两份强行覆盖；后续应由 `opl-ops-fenggaolab` 的内容发布链决定同步方向。

当前 Antigravity/Gemini 载体还包括 `background-computer-use`、`crommacode-*`、`opl-cross-repo-audit`、`opl-flow-dual-carrier`、`opl-release-and-verify`、`project-vision-and-gap-review`、`swarm-code-worker-brief`、`third-party-audit-triage`、`zero-popup-exec` 和 `zjcs-auto`。它们的触发条件集中在 AntiGravity、CrommaCode、Swarm、ZJCS 或跨载体任务，不能用 Codex 的出现次数做删除依据。`~/.gemini/GEMINI.md` 仍接近 16 KiB 上限，且包含 AntiGravity 专属的前台焦点、派活、缓存和 MCP 规则，本次不把 Codex 的精简 `AGENTS.md` 复制过去。

### 自研 Skill 的判定

“自研”只改变证据标准，不改变结论。逐项核对了 Skill 源仓库、最近一年提交、真实入口和测试/部署面。

| 自研 Skill | 源仓库证据 | 判定 | 理由 |
| --- | --- | --- | --- |
| `obsidian-steward` | `gaofeng21cn/obsidian-steward`，`opl.package.v2` v0.3.1，最近一年 27 个提交，50 个单元测试通过 | 保留 | 它负责 TASTE v3 文档抽取、NAS/微信 intake、Raw 与 Obsidian 知识层分界、`plan → review → apply → receipt`、`knowledge-sources.json` 注册、Bases 同步和结构 lint。普通 `obsidian-markdown` 或 `obsidian-cli` 不能替代这些边界。 |
| `iphone-app-steward` | `gaofeng21cn/iphone-steward`，最近一年 98 个仓库提交，Skill 最近更新于 2026-12-11 | 保留 | 目标是 USB 设备上的 app 使用证据、布局变更和可回退交付，属于设备运维闭环，不能按普通 iPhone 资料 Skill 合并。 |
| `mac-disk-steward` | `gaofeng21cn/opl-fleet-bridge`，2026-12-25 从退休仓库吸收 | 保留 | 它是 Fleet Bridge 的主机磁盘诊断入口，依赖设备级状态和远程执行边界，不能用通用磁盘命令替代。 |
| `agent-session-vault` | `gaofeng21cn/opl-session-vault`，最近一年 147 个仓库提交，Skill 14 次更新 | 保留 | 处理会话归档、跨机同步、Tokscale 和 staging 恢复，和普通聊天历史不同。 |
| `photo-steward` | `gaofeng21cn/photo-steward`，有测试和 plan/receipt 运行面 | 保留 | 管理 iCloud Photo Steward 的同步计划、校验和隔离回收，普通照片整理不能满足其回执边界。 |
| `rednote-steward` / `xiaohongshu-repo-scout` | `gaofeng21cn/rednote-steward`，最近一年 321 个仓库提交 | 保留但按角色启用 | 发布引擎和仓库侦察仍有独立目的。高工具量 MCP 不应在纯开发节点常驻。 |
| `opl-app-release` | `gaofeng21cn/one-person-lab-app`，最近一年持续提交，发布 Skill 最近更新于 2026-12-04 | 保留 | 它承载 App Stable/Nightly/Preview 的发布与恢复路径，不能由普通软件开发入口代替。 |
| `codex-machine-sync`、`obsidian-tech-memo`、`ponytail`、`ponytail-audit`、`travel-card-benefit-planner` | 私有 `opl-instance-gaofeng` Skill authority 明确登记，最近一年均有源文件提交 | 保留或显式触发 | 这些是个人实例能力。`ponytail` 与 `ponytail-audit` 已明确手动触发，不应常驻自动路由；其余按各自任务入口加载。 |

因此，本次没有因为“自研”而自动保留，也没有因为低频而删除。结论基于每个能力是否有独立边界、当前调用方和可验证的源实现。

其余能确认到自有仓库或本机适配的能力也逐项复核：

| Skill | 证据与判定 |
| --- | --- |
| `mas-scholar-skills` | `med-scholar-skills` 的聚合路由，最近一年 335 个提交，保留为 MAS 入口。`academic-defense-prep` 是低频 specialist，按需保留，不放进常驻基线。 |
| `mineru-document-extractor` | `one-person-lab-app` 的 companion metadata，负责复杂 PDF/OCR/表格抽取路由。保留为按需入口，不能和轻量 `officecli` 合并。 |
| `netfleet-delivery` | `opl-netfleet` 的设备交付 Skill，过去一年有真实任务文本和持续源仓库提交。保留为按需领域入口。 |
| `apple-mail` | `opl-persona` 的 L0 macOS 邮件适配，和跨端 `mailx-cloud` 职责不同。保留。 |
| `u60-pro-enhanced` | `u60-pro-companion` 的设备专用交付入口，低频但有明确硬件边界。按需保留。 |
| `zero-popup-exec` | 由 `opl-fleet-bridge` 管理的本机执行路由，负责 Git、测试和构建的无人值守通道。保留，但不把它当作业务 Skill。 |
| `travel-planning`、`wechat-mp-gui`、`xiaohongshu-account-ops`、`xiaohongshu-medical-ops` | 当前是本机适配入口，分别绑定旅行、微信公众号 GUI 和两个小红书账号工作区。没有发现可独立维护的 canonical source，本次按需保留并在后续建立 owner 映射。 |

## Skill 逐项结果

状态含义是：`保留` 表示有持续任务证据或属于基础入口，`按需` 表示低频但仍有明确领域价值，`待停用/修复` 表示当前无使用证据或入口校验失败。

| Skill | 会话文本出现次数 | 最近出现 | 消融结论 | 处理建议 |
| --- | ---: | --- | --- | --- |
| `academic-defense-prep` | 2 | 2026-12-12 22:24:20 | 按需/待停用 | 从常驻基线移出，保留显式安装入口 |
| `agent-browser` | 216 | 2026-12-12 22:24:20 | 保留 | 继续保留，按任务加载 |
| `agent-desktop` | 87 | 2026-12-23 15:22:01 | 保留 | 继续保留，按任务加载 |
| `agent-reach` | 754 | 2026-12-29 01:31:23 | 保留 | 继续保留，按任务加载 |
| `agent-session-vault` | 433 | 2026-12-07 02:42:50 | 保留 | 继续保留，按任务加载 |
| `apple-mail` | 27 | 2026-12-12 22:24:20 | 保留 | 继续保留，按任务加载 |
| `cdgdc-thesis-review` | 0 | — | 按需/待停用 | 从常驻基线移出，保留显式安装入口 |
| `cli-creator` | 5 | 2026-08-10 05:54:04 | 按需/待停用 | 从常驻基线移出，保留显式安装入口 |
| `codex-machine-sync` | 197 | 2026-12-02 19:26:54 | 保留 | 继续保留，按任务加载 |
| `crommacode-bot` | 0 | — | 按需/待停用 | 从常驻基线移出，保留显式安装入口 |
| `crommacode-desktop` | 0 | — | 按需/待停用 | 从常驻基线移出，保留显式安装入口 |
| `crommacode-team` | 0 | — | 按需/待停用 | 从常驻基线移出，保留显式安装入口 |
| `cua-driver` | 36 | 2026-12-13 00:37:33 | 保留 | 继续保留，按任务加载 |
| `deep-research` | 12 | 2026-12-12 22:24:20 | 按需/待停用 | 从常驻基线移出，保留显式安装入口 |
| `defuddle` | 54 | 2026-12-12 05:58:37 | 保留 | 继续保留，按任务加载 |
| `fenggaolab-admin-sop` | 0 | — | Antigravity/Gemini 按需保留 | 源头已修复，继续由 handbook 统一分发 |
| `fenggaolab-hpc` | 0 | — | Antigravity/Gemini 按需保留 | handbook 与 OOD 门户副本都存在，按门户发布链核对版本 |
| `fenggaolab-onboarding` | 0 | — | Antigravity/Gemini 按需保留 | 源头已修复，继续由 handbook 统一分发 |
| `fenggaolab-paper-corpus` | 0 | — | Antigravity/Gemini 按需保留 | 源头已修复，继续由 handbook 统一分发 |
| `fenggaolab-submission-check` | 0 | — | Antigravity/Gemini 按需保留 | 源头已修复，继续由 handbook 统一分发 |
| `form-filling` | 15 | 2026-12-02 07:09:24 | 保留 | 继续保留，按任务加载 |
| `gemini-frontend-design` | 8 | 2026-12-12 22:24:20 | 按需/待停用 | 从常驻基线移出，保留显式安装入口 |
| `image-gen-priority` | 0 | — | 按需/待停用 | 从常驻基线移出，保留显式安装入口 |
| `impeccable` | 191 | 2026-12-12 22:24:20 | 保留 | 继续保留，按任务加载 |
| `iphone-app-steward` | 48 | 2026-12-08 10:06:13 | 保留 | 继续保留，按任务加载 |
| `json-canvas` | 3 | 2026-03-10 02:31:30 | 按需/待停用 | 从常驻基线移出，保留显式安装入口 |
| `mac-disk-steward` | 30 | 2026-12-08 14:11:29 | 保留 | 继续保留，按任务加载 |
| `mas-scholar-skills` | 356 | 2026-12-08 23:39:47 | 保留 | 继续保留，按任务加载 |
| `mineru-document-extractor` | 10 | 2026-12-12 22:24:20 | 按需/待停用 | 从常驻基线移出，保留显式安装入口 |
| `modern-web-guidance` | 124 | 2026-12-12 22:24:20 | 保留 | 继续保留，按任务加载 |
| `netfleet-delivery` | 79 | 2026-12-09 01:48:17 | 保留 | 继续保留，按任务加载 |
| `obsidian-bases` | 3 | 2026-03-10 02:31:30 | 按需/待停用 | 从常驻基线移出，保留显式安装入口 |
| `obsidian-cli` | 16 | 2026-12-12 22:24:20 | 保留 | 继续保留，按任务加载 |
| `obsidian-markdown` | 11 | 2026-12-12 22:24:20 | 保留 | 继续保留，按任务加载 |
| `obsidian-steward` | 3 | 2026-12-08 23:39:47 | 自研核心能力，保留 | 由 `opl.package.v2`、CLI、知识注册表、50 个测试和最近一年实现证明必要性；按需触发，不并入普通 Obsidian 编辑 Skill |
| `obsidian-tech-memo` | 18 | 2026-11-09 14:00:52 | 保留 | 继续保留，按任务加载 |
| `officecli` | 448 | 2026-12-12 22:24:20 | 保留 | 继续保留，按任务加载 |
| `officecli-docx` | 16 | 2026-10-22 12:25:15 | 保留 | 继续保留，按任务加载 |
| `officecli-pptx` | 7 | 2026-08-22 01:38:07 | 保留 | 继续保留，按任务加载 |
| `officecli-xlsx` | 3 | 2026-07-20 11:49:59 | 保留 | 继续保留，按任务加载 |
| `opl-app-release` | 142 | 2026-12-09 12:24:17 | 保留 | 继续保留，按任务加载 |
| `photo-steward` | 121 | 2026-12-09 12:53:00 | 保留 | 继续保留，按任务加载 |
| `ponytail` | 294 | 2026-11-08 02:42:03 | 保留 | 继续保留，按任务加载 |
| `ponytail-audit` | 88 | 2026-11-08 02:28:17 | 保留 | 继续保留，按任务加载 |
| `rednote-steward` | 109 | 2026-12-29 01:59:28 | 保留 | 继续保留，按任务加载 |
| `schwab-brokerage` | 4 | 2026-12-12 22:24:20 | 本机入口已修复，待归属 | 依赖 `gray584321/schwab-mcp` CLI/MCP，但没有该 Skill 的可维护源仓库；保留本机入口，后续应建立 owner 或改为随上游发布 |
| `screenshot` | 116 | 2026-12-29 04:35:18 | 保留 | 继续保留，按任务加载 |
| `travel-card-benefit-planner` | 10 | 2026-11-08 12:33:50 | 保留 | 继续保留，按任务加载 |
| `travel-planning` | 12 | 2026-11-27 17:46:11 | 保留 | 继续保留，按任务加载 |
| `u60-pro-enhanced` | 104 | 2026-12-07 23:03:15 | 保留 | 继续保留，按任务加载 |
| `wechat-mp-cli` | 11 | 2026-11-09 01:07:25 | 上游已修复 | 上游 `fatecannotbealtered/wechat-mp-cli` 的 Skill 已移入合法 `metadata`，见 PR #10；继续按微信公众号任务加载 |
| `wechat-mp-gui` | 10 | 2026-12-12 22:24:20 | 保留 | 继续保留，按任务加载 |
| `xiaohongshu-account-ops` | 2 | 2026-11-09 00:21:33 | 保留 | 继续保留，按任务加载 |
| `xiaohongshu-medical-ops` | 10 | 2026-12-09 14:03:42 | 保留 | 继续保留，按任务加载 |
| `xiaohongshu-repo-scout` | 3 | 2026-11-21 12:01:50 | 保留 | 继续保留，按任务加载 |
| `zero-popup-exec` | 27 | 2026-12-12 22:24:20 | 保留 | 继续保留，按任务加载 |

## MCP 逐项结果

| MCP | 配置状态 | 会话文本出现次数 | 消融结论 | 建议 |
| --- | --- | ---: | --- | --- |
| `node_repl` | 启用 | 39 | 保留 | 浏览器和 Chrome 插件依赖它 |
| `mailx-cloud` | 启用 | 48 | 保留 | 跨端邮件主入口 |
| `opl-remote-compute` | 启用 | 3 | 保留 | 重型构建和远程节点按需调用 |
| `opl-apps` | 启用 | 15 | 保留 | OPL App MiniApp 主入口 |
| `openaiDeveloperDocs` | 禁用 | 1 | 保持禁用 | 已有 `.system/openai-docs` Skill，避免重复 |
| `qwennote` | 禁用 | 4 | 保持禁用 | 未完成登录，不应让未认证远程 MCP 进入常驻面 |
| `rednote-steward` | 禁用 | 109 | 按角色启用 | 只在社交运营节点启用，开发节点保持关闭 |
| `decision-dashboard` | 包内启用 | 7 | 保留 | 唯一控制面 MCP App，有 manifest、源码和测试覆盖 |
| `opl-tavern` | 插件工具 | 12 | 按需 | 仅在 Tavern 任务中打开，不放进全局 MCP |

另外，`~/.codex/config.toml` 中存在 gateway bearer token 字段。报告只记录这一事实，不复制凭据。建议迁移到应用支持的密钥存储或环境注入后，再从配置文件删除明文值。这个凭据迁移没有在本次草稿 PR 中直接执行，以免改变登录状态。

### Antigravity/Gemini MCP

Gemini 本机的 MCP 分为三处配置。`blender` 是独立的本地按需工具，`decision-dashboard`、`mailx-cloud` 和 `opl-remote-compute` 属于 OPL Local 插件，`fast` 属于 `agy-fast` 插件。它们没有可由 Codex 会话文本替代的调用证据。本次不改 Gemini 的 MCP 配置，理由是其载体、插件生命周期和 AntiGravity 规则独立于 Codex。建议后续只对 `fast` 的 eager 工具数量做一次启动成本测量，再决定是否拆分。

## AGENTS.md 结果

| 文件 | 原始大小 | 消融结论 | 建议 |
| --- | ---: | --- | --- |
| `~/.codex/AGENTS.md` | 19,341 B → 4,213 B（投影后，含本机覆盖） | 规则生效，但常驻了低频领域路由、工具细节和重复门禁 | 使用 Flow Profile 的精简投影，保留本机追加规则 |
| `opl-flow/profile/modules/01-user-preferences.md` | 18,353 B → 3,692 B | 与模板一一对应，是全局规则源 | 收缩到通用行为、安全边界、入口和回读纪律 |
| `opl-flow/templates/AGENTS.md` | 18,353 B → 3,692 B | 只是 Profile 投影 | 与源文件保持字节一致 |
| `one-person-lab/AGENTS.md` | 2,160 B | Framework 仓库职责和验证命令仍需要 | 保留仓库级规则，不并入全局 |
| `opl-meta-agent/AGENTS.md` | 766 B | Meta Agent 的 Progress First 和验证边界仍被引用 | 保留仓库级规则 |
| `opl-instance-gaofeng/AGENTS.md` | 3,130 B | 私有实例的秘密、Fleet 和协作登记边界仍需要 | 保留私有仓库级规则 |

## 建议落地顺序

1. 合入本 PR 的全局 Profile 收缩、Flow 基线说明和载体/所有权修正。
2. 审阅并合入 [fenggaolab-handbook PR #2](https://github.com/fenggaolab/fenggaolab-handbook/pull/2) 和 [wechat-mp-cli PR #10](https://github.com/fatecannotbealtered/wechat-mp-cli/pull/10)，让 6 个 frontmatter 修复在源头生效。
3. 由 `opl-ops-fenggaolab` 的门户发布链决定 `fenggaolab-hpc` 两份副本的同步方向，不在本审计 PR 中覆盖运维事实。
4. 为 `schwab-brokerage` 建立明确 Skill owner，或把它改成随 `gray584321/schwab-mcp` 发布的 companion Skill；在归属确定前不删除本机入口。
5. 迁移 Codex gateway 凭据到密钥存储，重新读取配置并验证 `node_repl`、`mailx-cloud`、`opl-apps` 和 `opl-remote-compute` 四条主路径。
