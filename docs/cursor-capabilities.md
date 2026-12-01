# Cursor 能力探查（v0.9.0 §4.3 spike）

- 探查日期：2026-12-01
- 依据：Cursor 官方 Hooks 文档（cursor.com/docs/hooks，含 Agents Window 与 Terminal UI 两套表面）、
  官方 Rules / Skills / Subagents 文档。产品在文档现行版本中已更名为 Grok Build，hooks 体系即原 Cursor hooks。
- 结论先行：**Cursor 定级 L1（混合）**。硬守门真实存在但覆盖面与 L2 平台不等价，按设计 §4.3 降级条款落地。

## 1. 扩展面清单

| 扩展面 | 形态 | 加载路径 |
| :--- | :--- | :--- |
| Hooks | 命令型（stdio JSON）/ 提示型（LLM 评估） | 项目 `.cursor/hooks.json`、用户 `~/.cursor/hooks.json`、插件、团队/企业托管 |
| Rules | `.mdc` 文件（alwaysApply / description / globs / 手动 @）+ 根目录 `AGENTS.md` | `.cursor/rules/*.mdc`、User Rules、Team Rules |
| Skills | Agent Skills 开放标准（`SKILL.md` 文件夹，按需加载或 `/name` 调用） | `.cursor/skills/`、`.agents/skills/`、`~/.cursor/skills/`，且兼容读取 `.claude/skills/`、`.codex/skills/` |
| Subagents | Markdown + YAML frontmatter（name/description/model/readonly/is_background） | `.cursor/agents/`、`~/.cursor/agents/`，兼容 `.claude/agents/`、`.codex/agents/` |
| Commands | 可复用提示词 | `.cursor/commands/` |

## 2. Hook 事件覆盖（Agents Window 表面）

| 事件 | 时机 | 可拦截 | 可改写 | 对本插件的用途 |
| :--- | :--- | :--- | :--- | :--- |
| `sessionStart` | 新会话创建 | 否（fire-and-forget） | 可注入 `additional_context` 与会话级 `env` | 状态卡注入 |
| `beforeSubmitPrompt` | 用户提交提示前 | 可阻断提交（`continue:false`） | **不可改写提示文本** | 轮次簿记（判档挂在此处） |
| `preToolUse` | 任意工具执行前（Shell/Read/Write/MCP/Task 等） | **可 deny** | **可 `updated_input` 改写工具入参**（HTTP MCP 工具除外） | 主守门入口：读/写/命令/派单四守门 |
| `postToolUse` | 工具成功后 | 否 | 可注入 `additional_context` | （预留）漂移提醒 |
| `subagentStart` | 子代理创建前 | **可 deny** | **不可改写 task/model** | 扇出计数与上限 |
| `subagentStop` | 子代理结束 | 否 | 可 `followup_message` 自动续跑 | （未用） |
| `beforeShellExecution` | Shell 执行前 | 可 allow/deny/ask | 不可改写命令 | 命令守门（与 preToolUse 二选一，本插件用此专用事件） |
| `beforeMCPExecution` | MCP 工具执行前 | 可 allow/deny/ask | 否 | 仅放行+记录（核心无 MCP 守门） |
| `beforeReadFile` | 文件内容送入模型前 | **可 deny** | **不可切片/改写**（收到全文，无区间参数） | 大文件读取拦截（事后于工具参数层，靠 preToolUse 补切片） |
| `afterFileEdit` | 文件编辑后 | 否 | 无输出字段 | 写文件记账 / Audit 线索 |
| `stop` / `preCompact` / `sessionEnd` | 轮次结束/压缩/会话结束 | 否 | stop 可自动续跑 | （未用） |

通用输入字段：`conversation_id`、`generation_id`（每条用户消息变化）、`model`、`hook_event_name`、
`cursor_version`、`workspace_roots`、`transcript_path`（主会话转录；子代理转录为独立文件）。

失败语义：permission 类 hook 返回非法 JSON 会**阻断**动作；崩溃/超时默认 **fail-open**（放行），
可在 hook 定义上设 `failClosed: true` 改为 fail-closed。本插件的守门 hook 定义启用 `failClosed`。

## 3. 与 L2 平台的差距（定级依据）

1. **子代理身份不可关联**：hook 输入没有「当前调用来自哪个子代理」的字段；子代理的工具调用
   无法可靠归属到父会话。因此**同批文件互斥锁、子代理配额豁免在 Cursor 上不可实现**，
   只能靠 rules + 子代理定义中的纪律文本约束（软约束部分）。
2. **派单契约不可注入**：`subagentStart` 不能改写 task 文本，`[PRO-CONTRACT]` 无法在运行时
   追加到派单提示；改为在 `.cursor/agents/` 的子代理定义与 rules 中预置契约文本（软约束）。
   `preToolUse` 对 Task 工具的 `updated_input` 理论上可改写入参，但官方文档未给出 Task 工具
   的 `tool_name`/`tool_input` 确切形态，本版本不依赖它。
3. **无 PreInvocation 等价物**：没有「每次模型调用前」的 hook；轮次唤醒/漂移提醒只能借
   `sessionStart` 注入与 `postToolUse` 的 `additional_context` 近似，强度弱于 AGY。
4. **读守门是 deny-only、无切片**：`beforeReadFile` 只能整文件 deny。为避免同一读取被
   `preToolUse` 与 `beforeReadFile` 双重计数，本插件的读配额与大文件拦截只挂在
   `beforeReadFile` 上，AGY 的切片改写（slice overwrite）在 Cursor 上不提供。
5. **模型路由不可控**：子代理模型由 `.cursor/agents/` frontmatter 的 `model` 字段或宿主
   决定，hook 不可改写；`inherit/flash/pro` 语义只能映射为子代理定义层面的建议档位。

## 4. 定级与落地范围

**等级：L1（混合）**——以下为硬守门（hook 物理拦截）：

- Shell 命令守门（`beforeShellExecution` → 核心 guard-command）；
- 工具级 deny（`preToolUse` → 核心 guard-read-file / guard-write-file / guard-subagent 的配额判定）；
- 子代理扇出上限（`subagentStart` 计数 deny）；
- 大文件读取 deny（`beforeReadFile`）。

以下为规则约束（rules / 子代理定义 / Skill 文本，无物理守门），文档与上架描述必须如实标注：

- 派单契约与四列表格回报格式；
- 文件互斥与子代理文件分区；
- Worker 模型档位选择；
- Audit 抽检流程（`afterFileEdit` 仅提供记账线索）。

状态目录：`~/.cursor/plugin-data/pro-flash-orchestrator`（与 Codex 的
`CODEX_HOME/plugin-data` 同一模式登记，见 `lib.mjs` 的 `STATE_DIR` 解析与适配器表）。
Worker 等效模型档位：Cursor 子代理经 frontmatter 指定模型；核心路由标签回退为 `flash`
（见适配器表 `workerFallback`），实际模型由子代理定义中的 `model` 字段决定。
