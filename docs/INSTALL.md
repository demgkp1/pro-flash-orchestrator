# Pro-Flash Orchestrator 运行安装目录

此目录包含插件运行文件、提示词、图标和日志复盘工具。维护工程位于 `{{MAINTENANCE_DIR}}`，安装目录为 `{{INSTALL_DIR}}`。

## 升级说明

### 1. Release 用户免 Git 一键在线升级（推荐）

v0.9.0 起，在 Antigravity App 打开 **Plugins → pro-flash-orchestrator**，在全新 **Pro-Flash Orchestrator** 面板（支持右上角 `中 / EN` 语言切换与深浅主题自适应）中同时支持选择并保存统一的 Worker 档位（`auto` 恢复默认）与任务规模档位（`auto` / `S` / `M` / `L` / `XL`），也可点击 **检查更新 / Check for updates** 升级。主模型按任务决定 `research` 或 `self`，角色环境变量与轮内 `[SCALE=X]` / `PRO_TASK_TIER` 仍可覆盖面板设置。面板未显示时，先启用插件及其 sidecar，再重载 App。

CLI 或旧版 Release 用户无需 Git，仍可运行安装目录中的更新脚本，在线拉取 GitHub Releases 最新精简包升级（保留 `.state/` 目录与用户配置）：

```powershell
node "{{INSTALL_DIR}}/scripts/update.mjs"
```

- 如网络受限，可先手动下载[官方 Release](https://github.com/demgkp1/pro-flash-orchestrator/releases) 的 `pro-flash-orchestrator-antigravity-v*.zip`，然后通过本地文件升级：
  ```powershell
  node "{{INSTALL_DIR}}/scripts/update.mjs" --zip "path/to/archive.zip"
  ```
- 支持 `--dry-run` 参数预览待更新文件，更新过程会自动验证包结构安全性并拒绝路径逃逸或符号链接。

### 2. 源码开发者/维护工程部署更新

在维护工程更新代码并完成测试，然后执行：

```powershell
node "{{MAINTENANCE_DIR}}/scripts/install.mjs" --target "{{INSTALL_DIR}}"
```

部署只复制运行文件，保留安装目录中的 `.state/`。`.state/mode.json` 为用户配置，由用户手动编辑；默认模式为 `enforce`，也支持 `shadow` 与 `off`。

## Cursor 安装（L1，v0.9.0 新增）

Cursor 为 L1 混合等级：Shell 命令、工具调用 deny、子代理扇出与大文件读取由 Hook 硬守门，派单契约、同批文件互斥与 Worker 模型选择为规则约束（定级依据见维护工程 `docs/cursor-capabilities.md`）。Codex / Claude 的安装说明保持不变（见各自适配器文档）。

```powershell
node "{{MAINTENANCE_DIR}}/scripts/install.mjs" --platform cursor
node "{{MAINTENANCE_DIR}}/adapters/cursor/doctor.mjs"
```

安装内容：运行时复制到 `~/.cursor/pro-flash-orchestrator`；Hook 注册合并进 `~/.cursor/hooks.json`（保留既有第三方 Hook）；规则与子代理定义复制到 `~/.cursor/rules/`、`~/.cursor/agents/`；状态目录为 `~/.cursor/plugin-data/pro-flash-orchestrator`。卸载：`node "{{MAINTENANCE_DIR}}/scripts/install.mjs" --platform cursor --uninstall`。

其他无原生适配的 Agent（Copilot 等，L0）使用维护工程 `skill-pack/` 中的通用 Skill 包，按其 README 复制到宿主的 skills 目录，仅作规则模式使用。

## 诊断与回归测试

诊断与回归测试在维护工程执行：

```powershell
node "{{MAINTENANCE_DIR}}/scripts/doctor.mjs"
node "{{MAINTENANCE_DIR}}/scripts/test-concurrency.mjs"
node "{{MAINTENANCE_DIR}}/scripts/test-regressions.mjs"
node "{{MAINTENANCE_DIR}}/scripts/test-v060.mjs"
node "{{MAINTENANCE_DIR}}/scripts/test-capabilities.mjs"
node "{{MAINTENANCE_DIR}}/scripts/test-install.mjs"
node "{{MAINTENANCE_DIR}}/scripts/test-codex.mjs"
node "{{MAINTENANCE_DIR}}/scripts/test-update.mjs"
node "{{MAINTENANCE_DIR}}/scripts/test-check-update-worker.mjs"
node "{{MAINTENANCE_DIR}}/scripts/test-contract-dual-track.mjs"
node "{{MAINTENANCE_DIR}}/scripts/test-codex-marketplace.mjs"
node "{{MAINTENANCE_DIR}}/scripts/test-adapter-consistency.mjs"
node "{{MAINTENANCE_DIR}}/scripts/test-cursor.mjs"
node "{{MAINTENANCE_DIR}}/scripts/test-tiers.mjs"
node "{{MAINTENANCE_DIR}}/scripts/test-skill-pack.mjs"
node --test "{{MAINTENANCE_DIR}}/scripts/test-panel-settings.mjs" "{{MAINTENANCE_DIR}}/scripts/test-panel-api.mjs"
```

## 决策复盘

查看本安装目录的决策日志：

```powershell
node "{{INSTALL_DIR}}/scripts/report.mjs"
```

发布包中的尖括号路径需替换为本机实际路径。首次部署脚本会自动写入实际路径。
