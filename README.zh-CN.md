# Pro-Flash Orchestrator

面向 Google Antigravity 的生命周期 Hook 协同分流引擎，并提供独立打包的 Codex（L2）、Claude Code（L2）、Cursor（L1）适配器与面向其他 Agent 的通用 Skill 包（L0）。

面向通用软件工程、代码审查、Bug 排查、重构与文档研读。通过确定性的物理 Hook 守门，让旗舰主模型（Pro）聚焦核心架构决策与标杆实现，并将多文件探路、外围扩写与单元测试分流给轻量助手（Flash / Hydrogen）。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Version](https://img.shields.io/badge/Version-v0.9.1-blue.svg)](https://github.com/demgkp1/pro-flash-orchestrator)
[![Platform](https://img.shields.io/badge/Platform-Antigravity%20%7C%20Codex%20%7C%20Claude%20Code%20%7C%20Cursor-lightgrey.svg)](#多平台支持与验收状态)
[![Tests (v0.9.1)](https://img.shields.io/badge/Doctor%20v0.9.1-117%2F117%20Passed-green.svg)](#诊断与测试)

[English](README.md) | [简体中文](README.zh-CN.md)

---

## 核心定位与三明治协同

在长程开发会话中，仅靠旗舰模型包揽全部工作会导致**高昂配额损耗**与**大文件倾倒导致的上下文退化**；而 System Prompt 中的软性分流提示在长对话中极易漂移失效。Pro-Flash Orchestrator 在 `SessionStart`、`PreInvocation` 与 `PreToolUse` 阶段施加物理拦截与参数改写，确保协同纪律稳定执行。

### 三明治协同闭环 (`/flash-dev`)

1. **探路**：面对未知目录、≥3 个文件或长文档/大代码，先派 `research` 提取结构化摘要与精确行号。
2. **标杆 + 并发扇出**：Pro 亲自落盘核心 Schema、算法或标杆文件（≤2 个），并在**同一轮**并发派发 `self` 子代理扩写外围模块与单测。
3. **终审抽检**：收到四列表格汇报后，Pro 通过 `git status --porcelain` 确认改动范围，并借助 Audit 动态切片配额抽检 20–60 行代码。

```text
[ 用户输入 / /flash-dev ]
            │
            ▼
┌────────────────────────────────────────┐
│         Pro 主控架构师 (旗舰模型)       │
│  - 核心架构与标杆实现 (≤2 个文件)       │
│  - 同轮并发扇出子代理 (≤5 个)           │
└───────────────────┬────────────────────┘
                    │ invoke_subagent / define_subagent
                    ▼
┌────────────────────────────────────────┐
│       物理生命周期 Hook 守门体系        │
│  - AGY v1.5.11+ 官方档位别名路由        │
│  - 注入 [FLASH-WORKER] 与双轨验收契约   │
│  - 读写配额限制与同批文件互斥锁         │
│  - 防递归、禁轮询与死循环熔断器         │
└───────────────────┬────────────────────┘
                    │
                    ▼
┌────────────────────────────────────────┐
│        Worker 助手 (Hydrogen / Flash)  │
│  - 探路或修改严格互斥的指定文件         │
│  - 执行局部单测自检                     │
│  - 按双轨契约回报：四列表格 / 调研报告  │
└───────────────────┬────────────────────┘
                    │ 消息回报
                    ▼
┌────────────────────────────────────────┐
│         Pro Audit 切片抽检验收         │
│  - 核对 git status 与 Audit 切片抽检    │
└────────────────────────────────────────┘
```

---

## v0.9.1 最新特性

- **AGY 原生 Orchestrator 粘性自动识别与双策略共存（`coexist` / `lite-full`）**：修复 Planner → Executor / `auto` 交接时的状态丢失；默认 `coexist` 放行主控写码、原生路由与多批次派发，同时保留探索期 `research` 卸载、大文件防洪、并行文件互斥锁、死循环熔断与并发构建管控（可切换至 `lite-full`）。
- **降摩擦三件套**：新增 `PreInvocation` `[BUDGET WARN]` / `[BUDGET FULL]` 事前配额预警、非高危已有文件胶水小 Diff 豁免（单文件累计 ≤15 行、每轮最多 2 个文件）以及 `[DIRECT]` 用户原话 / 侧边栏单轮直通逃生阀（受 S1 写保护）。
- **`PostToolUse` 运行时路由自愈与命令真实成败追踪**：`scripts/post-tool-use.mjs` 捕获模型别名报错自动回退 `inherit` 并在侧边栏标黄提示；即时释放构建锁、记录真实 `exitOk` 状态并联动 `[ESCALATE]`（AGY 下严格输出 `{}`）。
- **Shell 旁路治理与并发构建分级管控**：`scripts/guard-command.mjs` 中的 `analyzeShellIntent` 将主控 Shell 读写工作区文件纳入配额与 150 行上限、子代理 Shell 写入纳入 `batchFileClaims` 原子互斥；并发批次（`>1`）拦截全量重型构建并为局部共享缓存构建施加 ≤12s `build.lock` 短锁。
- **`[ESCALATE]` 升级协议、侧边栏 ROI 账单与 Claude Code `L2` 完整适配器**：新增 5 项 `[ESCALATE]` 遇阻升级与 `[SHARED-BRIEF]` 引导、侧边栏本会话/近 7 天 ROI 省流账单与应急控制按钮，以及独立发布的 Claude Code `L2` 完整适配器（`adapters/claude/` + `pro-flash-orchestrator-claude-v0.9.1.zip`，离线 `doctor.mjs` 6/6 全绿）。详见中英双语[发布说明](docs/releases/v0.9.1.md)。

---

## v0.9.0 最新特性

- **统一多平台适配器契约（`HARNESS_ADAPTERS`）与能力分级（`L2` / `L1` / `L0`）**：正式沉淀跨平台载荷归一化与能力声明，覆盖 Antigravity（`L2`）、Codex（`L2`）、Claude Code（`L2`）、Cursor（`L1`），以及面向 Windsurf、Cline、Roo Code、Gemini CLI、Aider、Copilot 等任意支持 `SKILL.md` 宿主的通用 Skill 包（`skill-pack/`，`L0` 软约束）。
- **Cursor `L1` 适配器（`adapters/cursor/`）**：提供自包含安装/卸载脚本、`doctor.mjs` 诊断与 `report.mjs` 统计，在 `scripts/cursor-hook.mjs` 中实现 Hook 双事件去重与全编辑工具覆盖，并附完整能力边界说明（`docs/cursor-capabilities.md`）。
- **动态任务规模档位（`S` / `M` / `L` / `XL`）**：支持按任务规模动态分配直读/直改/扇出/批次/Audit 配额（判定顺序：`[SCALE=X]` → `PRO_TASK_TIER` → 面板 `task-tier.json` → 启发式判定，可用 `PRO_TIER_AUTO=0` 固定为 `M`），启发式档位单轮最多自动升档一次（Audit 与系统唤醒不覆盖用户档位），`M` 档与 v0.8.1 完全对齐，`flash-main-relaxed` 对直读与直改配额继续 2 倍放宽。
- **侧栏设置面板 UI 扁平化重构**：新增顶部「当前生效」状态条、原生 radio 分段滑动控件（统一 Worker 模型与任务规模档位）、悬浮毛玻璃保存栏、长路径中间截断与一键复制、自适应深浅主题以及 `中 / EN` 双语切换。详见中英双语[发布说明](docs/releases/v0.9.0.md)。

---

## v0.8.1 最新特性

- **统一显示名称为 `Pro-Flash Orchestrator` 与零依赖中英双语面板**：将插件与可视化设置面板名称统一为 `Pro-Flash Orchestrator`，新增右上角 `中 / EN` 切换、自动语言检测（`?lang=` → `localStorage` → `navigator.language`）及本地持久化。
- **修复 `/api/update` 请求超时与增强信息透明度**：将面板服务端 `requestTimeout` 从 15s 提升至 60s（大于 30s 下载超时）；外显自动路由下的 Hydrogen 探测状态、环境变量覆盖提醒及后台检测已知新版本与 Release 链接。
- **极窄侧边栏（`< 400px`）响应式优化**：长安装路径单列堆叠防挤压，顶栏自适应换行。详见中英双语[发布说明](docs/releases/v0.8.1.md)。

---

## v0.8.0 最新特性

- **Antigravity 原生编排设置面板**：在 Antigravity App 打开 **Plugins → pro-flash-orchestrator**，在 **Pro-Flash Orchestrator** 面板中选择并保存一项统一的 Worker 档位（**Auto / 自动** 恢复默认）。主模型按任务决定 `research` 或 `self`，角色环境变量仍可覆盖统一档位。已安装的 AGY 运行包可点 **获取最新版本 / Check for updates** 升级。详见中英双语[发布说明](docs/releases/v0.8.0.md)。

---

## v0.7.6 最新特性

- **彻底移除 `flash_lite` 枚举（避免降级至 3.5 Flash-Lite）**：从 `INVOCABLE_SUBAGENT_MODELS` 白名单中移除 `flash_lite`（仅保留 `inherit`、`flash`、`pro`），杜绝子代理意外降级至 Gemini 3.5 Flash-Lite。
- **恢复 `Gemini 4 Neon` 默认路由 `"flash"`**：`Gemini 4 Neon`、`Argon`、`Carbon` 主会话默认路由恢复为 `"flash"`（映射至 `Gemini 4 Hydrogen High`），仅 `Hydrogen` 主会话默认使用 `"inherit"`。
- **统一规则/技能模板与跨平台回退链一致性**：将 `AGENTS.md`、`SKILL.md` 与 `plugin.json` 中的派单模板与描述统一为 `Model="flash"`（注明仅 `Hydrogen` 主会话使用 `inherit`），并修复 `session-start`、`codex-hook` 与环境变量（`PRO_RESEARCH_MODEL`/`PRO_SELF_MODEL`/`PRO_WORKER_MODEL`/`PRO_HYDROGEN_ID`）回退链一致性。详见中英双语[发布说明](docs/releases/v0.7.6.md)。

---

## v0.7.5 最新特性

- **修复 Antigravity 2.35.2 下 `Gemini 4 Neon` 子代理派发失败**：针对 Antigravity 2.35.2 中 `Gemini 4 Neon` 主会话使用 `"flash"` 别名导致子代理派发失败的问题，改为默认路由至 `"inherit"`。
- **完整继承 v0.7.4 全部特性**：保留 Codex 稳定 Git Marketplace 与事务迁移、方案 A 纯只读 `research` 双轨验收契约、独立 `currentBatchResearchSpawns` 与 `[MULTI-RESEARCH]` 追踪、动态 `PLUGIN_VERSION`、Codex 双轨同步、死循环熔断、Audit 动态切片配额与免 Git 一键升级（`update.mjs`）。详见中英双语[发布说明](docs/releases/v0.7.5.md)。

---

## v0.7.4 最新特性

- **Codex 稳定 Git Marketplace**：正式稳定 GitHub Release 成功后，将对应的完整 Codex 包发布至 `codex-marketplace` ref，并校验归档内容、清单版本与发布标签一致。
- **显式 Local 回退与迁移事务回滚**：Git 安装先预检稳定 ref；迁移失败时回滚 Marketplace 来源、Hook、控制配置与插件状态。需要本地部署时显式使用 `--local`。
- **兼容桥跟随新 Git Snapshot**：兼容桥解析当前配置的 Git 部署目录，避免继续运行旧 ZIP 快照。
- **父会话身份修复**：`parent_tool_use_id` 不再单独作为 Worker 身份依据，避免误认父会话。
- **AGY 更新诊断**：后台检测记录脱敏错误码，不会后台自动安装或升级；升级仍需显式运行已安装插件的 `update.mjs`。
- **验收状态**：真实 UI 升级尚未验收。详见中英双语[发布说明](docs/releases/v0.7.4.md)。

---

## v0.7.3 最新特性

- **方案 A 纯只读双轨契约**：进一步固化 `research` 并发调研的纯只读约束（禁止写文件），同轮并发仅输出高密度精要矩阵，完整归档统一交由主控或具备写权限的代理完成。
- **独立 `currentBatchResearchSpawns` 与 `[MULTI-RESEARCH]` 追踪**：引入独立的 `currentBatchResearchSpawns` 计数并协同 `[MULTI-RESEARCH]` 标记，精准识别同轮并发调研契约切换，避免与工程实现批次互相干扰。
- **冷启动正则补全与动态 `PLUGIN_VERSION`**：补全冷启动阶段的正则匹配覆盖，并将 `PLUGIN_VERSION` 改为动态解析插件元数据版本，消除硬编码版本漂移。
- **Codex 双轨契约同步与死循环熔断日志修复**：将双轨验收契约规范同步至 Codex 适配器，并修复死循环熔断器（Thrashing Circuit Breaker）触发时的日志记录问题。
- **完整继承 v0.7.2 全部特性**：保留工程/调研双轨验收契约、Gemini 4 Neon 与原生 Orchestrator 支持、AGY v1.5.11+ 官方档位映射、免 Git 升级（`update.mjs`）、Audit 动态切片配额与同批源码互斥锁。

---

## v0.7.2 最新特性

- **双轨验收契约架构（Dual-Track Acceptance Contracts）**：彻底解耦工程实现与认知调研的验收规范与交付要求。
  - **工程实现轨（`self`）**：保持结构化四列表格（`| 文件绝对路径 | 起止行号 | 核心变更 | 自检命令与结果 |`）与多代理并发边界红线（专属写入互斥隔离、单文件局部测试）。严禁回贴 >10 行源码（单段 ≤10 行），完整分析写入 artifact 目录。
  - **深度研报轨（`research` / 典范模式）**：废除旧版 ≤30 行字数限制，单代理探路派单自动注入【深度研报契约】，要求按典范报告格式深度剖析关键模块、列举代码行号实证、诊断风险瓶颈与产出 Top 优化建议，直接在消息中完整结构化交付。
- **并发扇出精要矩阵防洪泛（Concurrent Fan-Out Executive Matrix）**：同轮多代理并发调研（或在首单派发中显式标注 `[MULTI-RESEARCH]`）时，智能切换为【并发调研契约】；子代理保持纯只读禁止写文件，仅输出高密度精要矩阵与索引（核心结论、`file:line` 证据、风险与 Top 建议）以防止上下文洪泛，如需完整归档由主控或写权限代理汇总落盘。
- **规范镜像同步与测试强化**：确保根目录镜像（`SKILL.md` ↔ `skills/flash-dev/SKILL.md`、`AGENTS.md` ↔ `rules/AGENTS.md`）保持严格的字节级与换行符一致；新增 `scripts/test-contract-dual-track.mjs` 测试套件，全覆盖验证双轨契约与并发精要矩阵防洪泛机制。
- **完整继承 v0.7.1 全部特性**：Gemini 4 Neon 与 Orchestrator (Neon) 支持、AGY v1.5.11+ 官方档位映射、免 Git 一键升级（`update.mjs`）、子代理死循环熔断器、动态 Audit 切片配额与同批源码互斥锁。

---

## v0.7.1 最新特性

- **完整支持 Gemini 4 Neon 与原生 Orchestrator**：全面识别 `Gemini 4 Neon`（`gemini-4-neon-low/medium/high/xhigh`，Pro/Ultra/Enterprise 默认主力主模型）及 `Argon` / `Carbon` / `Hydrogen`，并将 `Orchestrator (Neon)` / `Orchestrator (Argon)` 识别为原生编排入口（自动启用 `Lite Guard Mode`）。
- **对齐 AGY v1.5.11+ 官方档位映射**：`invoke_subagent` 统一通过合法档位别名路由：`flash` → `Gemini 4 Hydrogen High`，`[FORCE-PRO]` 下的 `pro` → `Gemini 4 Hydrogen XHigh`，Hydrogen 主会话 `inherit` → 继承 Hydrogen。
- **免 Git 一键在线升级与零阻塞版本检测**：`check-update-worker.mjs` 在 `SessionStart` 阶段异步检测 GitHub Releases（缓存至 `.state/update-check.json`，会话启动零延迟；可通过 `PRO_NO_UPDATE_CHECK=1` 关闭）。Release 用户无需 Git 即可通过 `node "<安装目录>/scripts/update.mjs"` 原地覆盖升级，100% 保留 `.state/` 配置与日志。
- **子代理死循环熔断器 (Thrashing Circuit Breaker)**：`guard-command.mjs` 实时追踪子代理连续重复执行的相同命令；达到 `PRO_THRASH_LIMIT`（默认 `3` 次，最低 `2` 次）时触发物理硬拦截（`deny`），强制终止重试并交由 Pro 主控接管。

---

## 快速安装与免 Git 升级

v0.9.1 发布包：

- [pro-flash-orchestrator-antigravity-v0.9.1.zip](https://github.com/demgkp1/pro-flash-orchestrator/releases/download/v0.9.1/pro-flash-orchestrator-antigravity-v0.9.1.zip)（根目录为 `pro-flash-orchestrator/`）
- [pro-flash-orchestrator-claude-v0.9.1.zip](https://github.com/demgkp1/pro-flash-orchestrator/releases/download/v0.9.1/pro-flash-orchestrator-claude-v0.9.1.zip)（根目录为 `pro-flash-orchestrator/`，独立 Claude Code `L2` 适配器）
- [pro-flash-orchestrator-codex-v0.9.1.zip](https://github.com/demgkp1/pro-flash-orchestrator/releases/download/v0.9.1/pro-flash-orchestrator-codex-v0.9.1.zip)（根目录为 `pro-flash-orchestrator-codex/`，独立插件位于 `plugins/pro-flash-orchestrator/`）
- [pro-flash-orchestrator-cursor-v0.9.1.zip](https://github.com/demgkp1/pro-flash-orchestrator/releases/download/v0.9.1/pro-flash-orchestrator-cursor-v0.9.1.zip)（根目录为 `pro-flash-orchestrator/`，自包含 Cursor `L1` 适配器）
- [pro-flash-orchestrator-skill-pack-v0.9.1.zip](https://github.com/demgkp1/pro-flash-orchestrator/releases/download/v0.9.1/pro-flash-orchestrator-skill-pack-v0.9.1.zip)（根目录为 `pro-flash-orchestrator/`，通用 `L0` Skill 包）

### 方式一：Release 用户免 Git 在线 / 离线升级

```bash
# 在线升级（自动拉取最新 pro-flash-orchestrator-antigravity-v*.zip，完整保留 .state/）
node "<插件安装目录>/scripts/update.mjs"

# 使用本地已下载的 ZIP 包离线升级
node "<插件安装目录>/scripts/update.mjs" --zip "path/to/pro-flash-orchestrator-antigravity-v0.9.1.zip"

# 预览变更但不写入磁盘
node "<插件安装目录>/scripts/update.mjs" --dry-run
```

### 方式二：源码仓库部署安装 (Antigravity)

```bash
git clone https://github.com/demgkp1/pro-flash-orchestrator.git ~/Projects/pro-flash-orchestrator
cd ~/Projects/pro-flash-orchestrator
node scripts/install.mjs
```

- 默认安装路径：`~/.gemini/config/plugins/pro-flash-orchestrator`（可用 `--target <目录>` 指定，`--dry-run` 预览）。
- 仅部署 `runtime-files.json` 白名单内的运行文件；自动保留 `.state/`，不复制 Git、测试或 CI 文件。

---

## 核心守门机制与策略

### 主会话策略矩阵

| 策略 | 适用场景 | 读取配额 | 写入配额 | 行为说明 |
| :--- | :--- | :--- | :--- | :--- |
| **标准主会话** | 旗舰主模型（`Neon`、`Argon`、`Carbon`） | **3** 个不同文件 | **2** 个源码文件 | 严格限制主控直读与标杆直改上限，超出需外派子代理。 |
| **Flash 主会话宽松策略** | `flash-main-relaxed`（Flash 主会话） | **6** 个不同文件 | **4** 个源码文件 | 放宽轻量主会话的读写计数阈值，同时保留切片、防泄洪与契约守门。 |
| **原生编排轻量模式 (`Lite Guard Mode`)** | `Orchestrator (Neon)` / `Orchestrator (Argon)` 或 `PRO_NATIVE_ORCHESTRATOR=1` | 计数豁免 | 计数豁免 | 豁免主控读写文件数量拦截与数量漂移催派；保留超大文件切片、防嵌套、禁轮询、派单契约、命令守门与子代理文件互斥锁。 |

### 任务规模档位（`S` / `M` / `L` / `XL`）

每轮按 `TIER_TABLE` 分配配额（`M` 与标准基线一致；`flash-main-relaxed` 会将直读与直改配额乘以 `2`）：

| 档位 | 直读上限 | 直改上限 | 标杆上限 | 同轮并发扇出 | 每轮批次数 | Audit 额度上限 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **S** | **2** | **1** | **1** | `<=2` | **1** | **6** |
| **M** | **3** | **2** | **2** | `<=5` | **1** | **10** |
| **L** | **5** | **3** | **2** | `<=5` | **2** | **14** |
| **XL** | **8** | **4** | **2** | `<=5` | **3** | **20** |

- **判定优先级**：用户输入 `[SCALE=S|M|L|XL]` → `PRO_TASK_TIER` 环境变量 → 面板 `task-tier.json`（默认 `auto`）→ 确定性启发式判定（依据提及/改动文件数与规模关键词；设置 `PRO_TIER_AUTO=0` 时启发式固定为 `M`）。
- **轮内升档规则**：显式指定档位（`[SCALE=X]`、`PRO_TASK_TIER` 或面板非 `auto` 设置）不会自动升档；启发式档位在触发读写上限时，每轮最多自动升一档（`S` → `M` → `L` → `XL`）。

### 物理守门矩阵

| 守门机制 | 挂载钩子 | 判定逻辑与实际收益 |
| :--- | :--- | :--- |
| **角色初始化与状态卡** | `SessionStart` | 主会话启动时单次注入全场景规则（子代理自动跳过）；通过 `renderInfo` 渲染零 Token 消耗的 UI 状态卡片。 |
| **Worker 模型路由** | `PreToolUse` (`invoke_subagent`) | 按角色应用 AGY 有效档位（`inherit`、`flash_lite`、`flash`、`pro`）。内置默认策略在 Hydrogen 主会话使用 `inherit`，其余使用 `flash`；`flash_lite` 只在显式指定时使用。原生 Orchestrator 保留宿主路由；`pro` 仍须用户原话授权（`[FORCE-PRO]`）。 |
| **Audit 动态切片额度** | `PreToolUse` (`read_file`, `view_file`) | 每次放行 `self` 派单增加 **+2** 切片抽检额度（上限 **10**）。明确起止行号且 ≤80 行时优先消耗额度，支持连续抽检多个子代理改动文件；新用户轮次清零。 |
| **切片防泄洪与多文件拦截** | `PreToolUse` (`read_file`, `view_file`) | 未切片的 300–800 行代码自动收窄至 `[1, 150]`；>800 行代码或 >400 行文档直接拦截。拦截 Minified 单行压缩文件（>40KB 且平均行长 >4KB）。依赖库与 Artifact 路径豁免。 |
| **同批次文件互斥锁** | `PreToolUse`（`write_file`, `edit_file`, `apply_patch`） | 在父 Session 的 `batchFileClaims` 中原子检查并认领归一化目标路径。同一子代理可重试，跨子代理冲突直接拒绝；新批次或新 Audit ID 释放认领。 |
| **防递归与防轮询** | `PreToolUse` (`invoke_subagent`, `define_subagent`, `manage_subagents`) | 严禁子代理嵌套派单，拦截 `manage_subagents(Action="list")` 轮询（放行 `Action="kill"`）；基于父会话元数据与转录证据识别身份。 |
| **中立契约注入** | `PreToolUse` (`invoke_subagent`, `define_subagent`, `send_message`) | 自动注入 `[FLASH-WORKER]` 与 `[PRO-CONTRACT]`，要求工程子代理返回四列表格与局部自检结果（`research` 仅输出深度研报或并发精要矩阵，纯只读禁止写文件）。 |
| **命令守门与死循环熔断** | `PreToolUse` (`run_command`) | 递归解包嵌套 Shell 与管道；拦截无界 `git log` 与 >400KB `cat`/`Get-Content` 倾倒（放行重定向与 PowerShell `select` 切片）；连续 `PRO_THRASH_LIMIT`（默认 3）次相同命令触发物理熔断。 |
| **轮次唤醒与漂移告警** | `PreInvocation` | 长会话（`globalStep >= 8`）轮次起始注入单行瞬态唤醒，并对去重后的连续读写漂移发出单轮告警（Flash 主会话与原生 Orchestrator 自动降噪）。 |
| **省流遥测统计** | `report.mjs` | 运行 `node scripts/report.mjs [--days 7]` 汇总启动策略，并按被拦截读取与切片收窄行距估算节省的 Token（按 4 bytes/token 换算，自动排除 `shadow` 与测试记录）。 |

### 运行模式与环境变量

可在 `.state/mode.json` 中配置 `{ "mode": "enforce" | "shadow" | "off" }`（受物理守门保护，严禁代理修改），或设置环境变量：

- `PRO_MODE`：`enforce`（默认）、`shadow`（仅记录决策不拦截）、`off`（完全旁路）。
- `PRO_TASK_TIER`：显式指定任务规模档位（`S`、`M`、`L` 或 `XL`），优先于面板与启发式判定（可被轮次内的 `[SCALE=X]` 覆盖）。
- `PRO_TIER_AUTO=0`：关闭启发式规模推断，未显式指定时固定按 `M` 档执行。
- `PRO_NO_UPDATE_CHECK=1`：禁用后台 GitHub Release 更新检测。
- `PRO_THRASH_LIMIT=3`：子代理连续相同命令触发熔断的阈值（最低 `2`）。
- `PRO_NATIVE_ORCHESTRATOR=1`：强制启用 `Lite Guard Mode`。
- `CURSOR_HOME`：覆盖 Cursor 适配器安装目录与默认状态目录位置（默认 `~/.cursor`；若设置了 `PRO_STATE_DIR` 则以 `PRO_STATE_DIR` 为准）。
- `PRO_STATE_DIR` / `PRO_LOG_PASS=1`：自定义状态目录或记录放行决策。

---

## 多平台支持与验收状态

能力分级（见 `docs/v0.9.0-design.md` 第 3 节）：**L2** = 有生命周期 Hook，可拦截/改写工具调用（硬守门）；**L1** = Hook 覆盖面不全，其余靠规则补足；**L0** = 只有 rules/skills 注入（软约束，无运行时拦截，不得宣传为守门）。

| 平台 | 等级 | 当前状态 | 说明 |
| :--- | :--- | :--- | :--- |
| **Google Antigravity** | **L2** | **主力完整支持** | 生产级生命周期 Hook 守门、AGY `v1.5.11+` 档位路由、Audit 动态切片配额、ROI 面板与免 Git `update.mjs`。 |
| **OpenAI Codex CLI** | **L2** | **分阶段原生验收中** | 独立打包（`pro-flash-orchestrator-codex-v0.9.1.zip`）。六个用户级原生 Hook 已由用户审阅为 trusted 并观察到桌面端 `PreToolUse`，但完整原生守门覆盖与端到端原生助手派发闭环仍待验收，**不宣称已在 Codex 完整可用**。详见 [Codex 适配器验收证据](docs/codex-acceptance-v0.5.2.md)。 |
| **Claude Code** | **L2** | **完整适配器（离线已验证）** | 独立打包（`pro-flash-orchestrator-claude-v0.9.1.zip`，[`adapters/claude/`](adapters/claude/)）。提供幂等 `install.mjs`（合并 `~/.claude/settings.json` 与 `CLAUDE.md` 并保留第三方 Hook）、`PostToolUse` 路由自愈、`doctor.mjs` 6 项离线 L2 校验、`report.mjs` 与 opt-in `scripts/test-claude-live.mjs`。 |
| **Cursor** | **L1** | **已含适配器** | 独立打包（`pro-flash-orchestrator-cursor-v0.9.1.zip`）。Hook 硬守门覆盖 Shell 命令、工具调用 deny、子代理扇出上限与大文件读取拦截；派单契约、同批文件互斥与 Worker 模型选择为规则约束（Hook 输入无子代理身份）。探查与定级见 [docs/cursor-capabilities.md](docs/cursor-capabilities.md)。 |
| **其他 Agent（Copilot 等）** | **L0** | **通用 Skill 包** | 独立打包（`pro-flash-orchestrator-skill-pack-v0.9.1.zip`，[`skill-pack/`](skill-pack/)）——工作流、配额分档与契约均为软约束。 |

### Codex 独立 Marketplace 安装

首次稳定 Marketplace 发布可用后，在源码仓库根目录安装或迁移至稳定 `codex-marketplace` ref：

```bash
node scripts/install.mjs --platform codex --git
```

需要显式本地回退时，解压 `pro-flash-orchestrator-codex-v0.9.1.zip` 并进入 Marketplace 根目录：

```bash
node install.mjs --local
node doctor.mjs
```

源码仓库根目录的等价本地命令为 `node scripts/install.mjs --platform codex --local`。Git 预检失败会保留旧部署，不会静默回退到本地安装。真实 UI 升级尚未验收。

在桌面端 **Settings > Hooks** 或 CLI `/hooks` 中审阅并信任六个 Pro-Flash Hook，在 `CODEX_HOME/plugin-data/pro-flash-orchestrator/config.json` 中配置对应提供商的 Worker 模型后运行验证：

```bash
node doctor.mjs --verify-worker
node doctor.mjs
```

注销卸载：`node install.mjs --uninstall`（保留 `CODEX_HOME/plugin-data/pro-flash-orchestrator` 配置目录）。

### Claude Code 安装（L2）

```bash
node adapters/claude/install.mjs            # 幂等合并至 ~/.claude/settings.json 与 CLAUDE.md
node adapters/claude/install.mjs --dry-run  # 预览变更
node adapters/claude/doctor.mjs             # 离线 6 项 L2 端到端校验（输出 JSON）
node adapters/claude/report.mjs             # 决策与 ROI 统计
node adapters/claude/install.mjs --uninstall
```

- 100% 保留 `settings.json` 中的第三方 Hook 与其他配置键；仅管理 `CLAUDE.md` 中 `<!-- pro-flash-orchestrator:start/end -->` 起止标记块（可用 `--no-claude-md` 跳过）。
- 支持 `--settings-path <path>`、`--claude-md <path>` 与 `--plugin-dir <path>`，详见 [adapters/claude/README.md](adapters/claude/README.md)。

### Cursor 安装（L1）

```bash
node scripts/install.mjs --platform cursor            # 用户级安装到 ~/.cursor（或 $CURSOR_HOME）
node scripts/install.mjs --platform cursor --dry-run  # 预览变更
node adapters/cursor/doctor.mjs                       # 自检（输出 JSON）
node adapters/cursor/report.mjs                       # 查看决策与档位统计
node scripts/install.mjs --platform cursor --uninstall
```

- 支持 `--target <目录>`（默认 `<CURSOR_HOME>/pro-flash-orchestrator`）、`--dry-run` 与 `--uninstall`（独立入口 `node adapters/cursor/install.mjs` 参数一致）。
- 将运行时安装到 `~/.cursor/pro-flash-orchestrator`，把带引号 `<plugin_dir>` 命令路径的 Hook 注册合并进 `~/.cursor/hooks.json`（保留既有第三方 Hook），并将规则与子代理定义（`flash-research.md`、`flash-worker.md`）复制到 `~/.cursor/rules/` 与 `~/.cursor/agents/`。
- 状态目录位于 `~/.cursor/plugin-data/pro-flash-orchestrator`（可通过 `PRO_STATE_DIR`、`PLUGIN_DATA` 或 `CURSOR_HOME` 覆盖）。
- `--uninstall` 会从 `hooks.json` 移除 Pro-Flash 条目（保留第三方 Hook）、删除已安装的规则与子代理文件，并删除安装目录（保留 `plugin-data/pro-flash-orchestrator`）。
- 硬守门与规则约束的确切边界见 [adapters/cursor/README.md](adapters/cursor/README.md)。

---

## 诊断与测试

v0.7.6 本地发布门禁已通过：Doctor **117/117**、regressions **40/40**、v060 **48/48**、capabilities **45/45**、install **8/8**、Codex **45/45**、update **6/6**、check-update-worker **9/9**、dual-track **8/8**、marketplace **21/21**；concurrency 全部通过，未提供总数。

### 环境体检与省流复盘

```bash
node scripts/doctor.mjs          # 宿主能力快照 (strategy, hasHydrogen, source)、互斥锁与报告检查
node scripts/report.mjs          # 查看近 7 天真实会话守门统计与上下文省流估算
```

### 离线测试套件（不调用外部 API）

```bash
node scripts/test-concurrency.mjs   # 多进程并发原子锁与协同守门集成压测
node scripts/test-regressions.mjs   # 身份隔离、批量补丁、配额、命令守门与路由回归测试
node scripts/test-v060.mjs          # v0.6.x 策略、Audit 动态切片配额与 Lite Guard Mode 测试
node scripts/test-capabilities.mjs  # AGY 能力探测与 v1.5.11+ 官方档位映射测试
node scripts/test-install.mjs       # 运行时白名单边界与 .state/ 保留测试
node scripts/test-codex.mjs         # 离线 Codex 协议与精确打包白名单测试
node scripts/test-update.mjs        # 后台版本检测与免 Git 原地升级测试
node scripts/test-check-update-worker.mjs  # 离线更新检测 Worker 诊断测试
node scripts/test-contract-dual-track.mjs  # 双轨验收契约与 [MULTI-RESEARCH] 并发精要矩阵测试
node scripts/test-codex-marketplace.mjs    # Codex Marketplace 安装、迁移与回滚测试
node scripts/test-adapter-consistency.mjs  # 跨平台适配器归一化与能力契约测试
node scripts/test-cursor.mjs               # Cursor L1 安装、自检与 Hook 守门冒烟测试
node scripts/test-claude.mjs               # Claude Code L2 安装、自检与 PostToolUse 测试
node scripts/test-orchestrator-coexist.mjs # 原生 Orchestrator 粘性与 coexist/lite-full 共存测试
node scripts/test-friction-relief.mjs      # 事前配额预警、胶水小 Diff 豁免与 [DIRECT] 旁路测试
node scripts/test-shell-and-build.mjs      # Shell 读写旁路治理与并发构建互斥锁测试
node scripts/test-post-tool-and-escalate.mjs # PostToolUse 路由自愈、命令成败追踪与 [ESCALATE] 测试
node scripts/test-tiers.mjs                # S/M/L/XL 任务规模档位判定与升档测试
node scripts/test-skill-pack.mjs           # 通用 Skill 包模板一致性与 L0 诚实声明测试
node --test scripts/test-panel-settings.mjs scripts/test-panel-api.mjs scripts/test-panel-ui.mjs  # 侧边栏设置、API 与 UI 测试
```

### 构建运行包

```bash
node scripts/package.mjs --runtime --platform antigravity --worktree
node scripts/package.mjs --runtime --platform claude --worktree
node scripts/package.mjs --runtime --platform codex --worktree
node scripts/package.mjs --runtime --platform cursor --worktree
```

---

## 已知限制

- **动态 Shell 与不透明脚本 (S5)**：常见工作区 Shell 读写命令（`cat`、`head`、`tail`、`sed`、`awk`、`nl`、`bat`、`Get-Content`、`>`、`>>`、`sed -i`、`perl -i`、`tee`、`Set-Content`、`Out-File`）已纳入读写配额与 `batchFileClaims` 互斥管控，但动态求值脚本（如 `node -e`、`python -c`、变量拼接目标路径）仍超出词法意图解析范围。
- **Codex 与 Claude Code**：Codex Hosted tools、Hook 超时及已批准交互 Shell 的后续输入可能不在原生 Hook 覆盖范围内；Claude Code 已完成离线 L2 全链路验证（`adapters/claude/doctor.mjs`），真实账户会话验收需显式运行 `scripts/test-claude-live.mjs --run`。

---

## 目录结构

```text
pro-flash-orchestrator/
├── adapters/
│   ├── claude/                    # Claude Code L2 适配器、安装器、自检、复盘与说明
│   ├── codex/                     # Codex 独立 Marketplace 入口、Hook 与技能
│   └── cursor/                    # Cursor L1 适配器、安装器、规则、子代理、自检与复盘
├── assets/logo.svg                # 插件图标
├── docs/                          # INSTALL 模板、设计文档、审计记录与验收证据
├── hooks/                         # Claude Code、Codex CLI 与 Cursor 钩子适配配置
├── hooks.json                     # Antigravity 生命周期钩子路由
├── plugin.json                    # Antigravity 插件清单 (v0.9.1)
├── rules/AGENTS.md                # 常驻架构师与助手规范（根目录 AGENTS.md 为其镜像）
├── runtime-files.json             # 运行时分发白名单
├── sidecars/panel/                # Antigravity 双语设置与更新侧边栏面板
├── skill-pack/                    # 平台无关的 L0 通用 Agent Skills 包
├── skills/flash-dev/SKILL.md      # /flash-dev 工作流技能（根目录 SKILL.md 为其镜像）
└── scripts/
    ├── lib.mjs                    # 核心共享库、状态锁、适配器、档位与模式解析
    ├── session-start.mjs          # 启动角色注入、状态卡与后台更新触发
    ├── pre-invocation.mjs         # 轮次边界唤醒与去重漂移检测
    ├── guard-subagent.mjs         # 防递归、禁轮询、档位路由与契约注入
    ├── guard-read-file.mjs        # 智能切片、Audit 动态配额与连读拦截
    ├── guard-write-file.mjs       # 标杆写入上限与 batchFileClaims 互斥锁
    ├── guard-command.mjs          # 命令解包、旁路治理、构建互斥锁与死循环熔断器
    ├── post-tool-use.mjs          # 运行时路由自愈、构建锁释放与命令真实成败追踪
    ├── check-update-worker.mjs    # 零阻塞后台 GitHub Release 检测器
    ├── update.mjs                 # 严格保留 .state/ 的免 Git 原地升级工具
    ├── install.mjs                # Antigravity、Codex 与 Cursor 安装脚本
    ├── package.mjs                # 多平台发布打包脚本
    ├── doctor.mjs                 # 诊断断言与实时能力快照
    ├── report.mjs                 # 决策遥测与省流估算复盘
    ├── codex-*.mjs                # Codex 原生 Hook、运行时、安装与维护桥接
    ├── cursor-hook.mjs            # Cursor 原生 Hook 统一入口（L1）
    └── test-*.mjs                 # 离线验证与回归测试套件
```

## 开源许可证

本项目基于 [MIT 许可证](LICENSE) 发布。
