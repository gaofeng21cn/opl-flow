# Agent Environment Ablation Review

审计日期为 2026-12-31。范围覆盖当前 `~/.codex/skills`、`~/.agents/skills` 的 57 个 Skill 入口，当前 Codex 配置中的 9 个 MCP 声明，以及 OPL Flow、One Person Lab、OPL Meta Agent 和 OPL Instance 的有效 `AGENTS.md`。历史备份、缓存目录和已归档仓库只作为来源线索，不列入当前运行面。

## 方法

每个 Skill 做了四步消融探针。读取当前入口和真实源路径，统计过去一年会话索引中出现次数与最近日期，检查其他 Skill、Profile 和 Package 是否引用它，再把入口从临时发现清单中移除，验证剩余清单和本地 Skill frontmatter 是否仍可解析。这个过程是静态和运行面消融，出现次数来自会话文本，不能单独证明一次有效调用。MCP 采用相同方法，另外读取本地配置的 `enabled` 状态和源代码测试覆盖。

已执行的确定性检查如下。

- 57 个 Skill 逐项完成临时发现清单移除探针，57/57 通过。
- `quick_validate.py` 检出 51 个 Skill 通过、6 个 frontmatter 需要修复。
- `profile/modules/01-user-preferences.md` 与 `templates/AGENTS.md` 原先完全一致，已收缩为同一份 3,692 字节的全局规则。
- `opl-flow/mcp.json` 的 `decision-dashboard` 有源代码、包清单和测试覆盖，消融后不能移除。
- 本次没有把任何零使用 Skill 直接删除。低频能力先标为按需或待停用，避免把未来任务需求误判成死代码。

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
| `fenggaolab-admin-sop` | 0 | — | 待修复 | 修正 frontmatter 后再决定默认发现 |
| `fenggaolab-hpc` | 0 | — | 按需/待停用 | 从常驻基线移出，保留显式安装入口 |
| `fenggaolab-onboarding` | 0 | — | 待修复 | 修正 frontmatter 后再决定默认发现 |
| `fenggaolab-paper-corpus` | 0 | — | 待修复 | 修正 frontmatter 后再决定默认发现 |
| `fenggaolab-submission-check` | 0 | — | 待修复 | 修正 frontmatter 后再决定默认发现 |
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
| `obsidian-steward` | 3 | 2026-12-08 23:39:47 | 按需/待停用 | 从常驻基线移出，保留显式安装入口 |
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
| `schwab-brokerage` | 4 | 2026-12-12 22:24:20 | 待修复 | 修正 frontmatter 后再决定默认发现 |
| `screenshot` | 116 | 2026-12-29 04:35:18 | 保留 | 继续保留，按任务加载 |
| `travel-card-benefit-planner` | 10 | 2026-11-08 12:33:50 | 保留 | 继续保留，按任务加载 |
| `travel-planning` | 12 | 2026-11-27 17:46:11 | 保留 | 继续保留，按任务加载 |
| `u60-pro-enhanced` | 104 | 2026-12-07 23:03:15 | 保留 | 继续保留，按任务加载 |
| `wechat-mp-cli` | 11 | 2026-11-09 01:07:25 | 待修复 | 修正 frontmatter 后再决定默认发现 |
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

另外，`~/.codex/config.toml` 中存在 gateway bearer token 字段。报告只记录这一事实，不复制凭据。建议迁移到应用支持的密钥存储或环境注入后，再从配置文件删除明文值。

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

1. 合入本 PR 的全局 Profile 收缩和 Flow 基线说明更新。
2. 修复 FengGao Lab 四个 Skill 的 `compatibility` frontmatter，把兼容性信息放入 `metadata`，再重新运行校验。
3. 将零使用的 `crommacode-*`、`cdgdc-thesis-review` 和未使用的 FengGao Lab Skills 从默认安装清单移到显式安装清单，保留源仓库。
4. 评估 `schwab-brokerage` 和 `wechat-mp-cli` 的来源归属。当前入口存在校验问题，且没有稳定的源仓库映射，不应继续静默覆盖。
5. 迁移 Codex gateway 凭据到密钥存储，重新读取 MCP 配置并验证 `node_repl`、`mailx-cloud`、`opl-apps` 和 `opl-remote-compute` 四条主路径。
