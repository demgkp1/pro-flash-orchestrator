# Pro-Flash Orchestrator

A lifecycle-hook orchestration engine for Google Antigravity, with independently packaged Codex (L2), Claude Code (L2), and Cursor (L1) adapters, plus a generic Skill pack for other agents (L0).

Designed for universal software engineering, code review, bug diagnosis, refactoring, and document exploration. It keeps the flagship model (Pro) focused on architectural decisions and benchmark implementations while offloading exploration, peripheral expansion, and tests to a lightweight worker (Flash / Hydrogen) via deterministic physical hooks.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Version](https://img.shields.io/badge/Version-v0.9.1-blue.svg)](https://github.com/demgkp1/pro-flash-orchestrator)
[![Platform](https://img.shields.io/badge/Platform-Antigravity%20%7C%20Codex%20%7C%20Claude%20Code%20%7C%20Cursor-lightgrey.svg)](#multi-platform-support--acceptance-status)
[![Tests (v0.9.1)](https://img.shields.io/badge/Doctor%20v0.9.1-117%2F117%20Passed-green.svg)](#diagnostics--tests)

[English](README.md) | [简体中文](README.zh-CN.md)

---

## Core Positioning & Sandwich Collaboration

Relying solely on a flagship model in long-running sessions causes two bottlenecks: **quota depletion** on routine engineering and **context window degradation** from unbounded file dumps. Soft prompt instructions inevitably drift as context grows. Pro-Flash Orchestrator enforces physical checks and parameter rewrites at `SessionStart`, `PreInvocation`, and `PreToolUse`.

### Sandwich Collaboration Workflow (`/flash-dev`)

1. **Explore**: For unknown codebases, ≥3 files, or long docs/code, dispatch `research` to extract structured summaries and exact line ranges.
2. **Benchmark + Concurrent Fan-out**: Pro implements core schemas, algorithms, or benchmark files (≤2 files), and dispatches `self` subagents in the **same turn** for peripheral modules and unit tests.
3. **Audit Verification**: Upon receiving the 4-column completion table, Pro checks `git status --porcelain` and inspects 20–60 line slices using the Audit dynamic slice budget.

```text
[ User Prompt / /flash-dev ]
            │
            ▼
┌────────────────────────────────────────┐
│        Pro Lead Architect (Flagship)   │
│  - Core architecture & benchmark (≤2)  │
│  - Same-turn concurrent fan-out (≤5)   │
└───────────────────┬────────────────────┘
                    │ invoke_subagent / define_subagent
                    ▼
┌────────────────────────────────────────┐
│     Physical Lifecycle Hook Guards     │
│  - AGY v1.5.11+ tier alias routing     │
│  - Injects [FLASH-WORKER] & contract   │
│  - Read/Write limits & batch mutex     │
│  - Anti-recursion, anti-polling, breaker│
└───────────────────┬────────────────────┘
                    │
                    ▼
┌────────────────────────────────────────┐
│        Worker (Hydrogen / Flash)       │
│  - Explores or expands disjoint files  │
│  - Runs targeted local verification    │
│  - Dual-track: 4-col table or report   │
└───────────────────┬────────────────────┘
                    │ Response
                    ▼
┌────────────────────────────────────────┐
│         Pro Audit & Verification       │
│  - Checks git status & Audit slices    │
└────────────────────────────────────────┘
```

---

## What's New in v0.9.1

- **Sticky AGY Native Orchestrator Detection & Dual Policies (`coexist` / `lite-full`)**: Fixes Planner → Executor / `auto` handoff state loss with session stickiness. Defaults to `coexist` (allowing main-agent writes, native routing, and multi-batch dispatches while keeping `research` read-offload, large-file flood protection, file mutex, thrashing breakers, and concurrent build limits); switchable to legacy `lite-full`.
- **Friction Relief Trio**: Adds `PreInvocation` `[BUDGET WARN]` / `[BUDGET FULL]` alerts, small non-high-risk glue-diff exemptions (`<=15` lines per existing file, max `2` files per turn), and a single-turn `[DIRECT]` / side-panel `bypass-turn.json` escape hatch (S1 write-protected).
- **`PostToolUse` Route Self-Healing & Real Command Tracking**: `scripts/post-tool-use.mjs` catches worker model-routing failures and persists `routeFallback` (`inherit`), releases matching `build.lock` entries, tracks real `exitOk` status, and suggests `[ESCALATE]` after `>=2` consecutive failures.
- **Shell Bypass Governance & Tiered Concurrent Build Control**: `analyzeShellIntent` in `scripts/guard-command.mjs` brings workspace shell reads/writes under quotas, 150-line bounds, and subagent `batchFileClaims` mutex; concurrent batches (`>1`) block full builds and serialize scoped shared-cache builds via `build.lock` (<=12s spin wait).
- **`[ESCALATE]` Handoff, Side-Panel ROI Ledger & Claude Code `L2` Adapter**: Adds structured 5-field `[ESCALATE]` handoffs & `[SHARED-BRIEF]` guidance, live session / 7-day ROI savings & emergency controls in the side panel, and a complete Claude Code `L2` adapter (`adapters/claude/` + `pro-flash-orchestrator-claude-v0.9.1.zip`, 6/6 offline `doctor.mjs` checks). See the bilingual [release notes](docs/releases/v0.9.1.md).

---

## What's New in v0.9.0

- **Multi-Platform Adapter Contract (`HARNESS_ADAPTERS`) & Capability Grading (`L2` / `L1` / `L0`)**: Formalizes cross-platform payload normalization and capability declarations across Antigravity (`L2`), Codex (`L2`), Claude Code (`L2`), Cursor (`L1`), and a platform-neutral generic Skill pack (`skill-pack/`, `L0` soft constraints) for Windsurf, Cline, Roo Code, Gemini CLI, Aider, Copilot, and other `SKILL.md`-compatible agents.
- **Cursor `L1` Adapter (`adapters/cursor/`)**: Ships a self-contained installer/uninstaller, `doctor.mjs` diagnostics, `report.mjs` telemetry, dual-event deduplication in `scripts/cursor-hook.mjs`, full edit-tool coverage, and `L1` boundary documentation (`docs/cursor-capabilities.md`).
- **Dynamic Task-Scale Tiers (`S` / `M` / `L` / `XL`)**: Replaces fixed quotas with deterministic scale resolution (`[SCALE=X]` turn marker → `PRO_TASK_TIER` env → panel **Task Scale** setting in `task-tier.json` → heuristic via file count/keywords, or `PRO_TIER_AUTO=0` fallback to `M`), single in-turn auto-escalation for heuristic tiers (preserved across system/audit wakeups), `M`-tier parity with v0.8.1, and `flash-main-relaxed` 2× direct read/write multipliers.
- **Redesigned Flat Side Panel UI**: Features a top **"Current Effective" (`当前生效`)** status bar, native radio **segmented sliding controls** for both Worker model tier and Task Scale tier, a **floating frosted-glass save bar**, middle-truncated install paths with one-click copy, adaptive dark/light themes, and `中 / EN` bilingual switching. See the bilingual [release notes](docs/releases/v0.9.0.md).

---

## What's New in v0.8.1

- **Unified Display Name (`Pro-Flash Orchestrator`) & Zero-Dependency Bilingual Panel**: Standardizes the plugin and side panel display name to `Pro-Flash Orchestrator` and adds a `中 / EN` language switcher with automatic detection (`?lang=` → `localStorage` → `navigator.language`) and persistent preference storage.
- **Fixed `/api/update` Timeout & Improved Runtime Transparency**: Raises the panel HTTP server `requestTimeout` from 15s to 60s so 30s release downloads are never prematurely aborted; surfaces Auto-route Hydrogen capability detection status, active environment variable override banners, and latest known GitHub Release version links directly in `/api/state` and the UI.
- **Narrow Sidebar Responsive Polish (`< 400px`)**: Stacks long installation paths into a single column and enables adaptive masthead wrapping for ultra-narrow sidebars. See the bilingual [release notes](docs/releases/v0.8.1.md).

---

## What's New in v0.8.0

- **Native Antigravity Settings Panel**: In the Antigravity App, open **Plugins → pro-flash-orchestrator**. In the **Pro-Flash Orchestrator** side panel, choose and save one shared worker tier (**Auto** restores the default). The main model chooses `research` or `self` per task; role-specific environment variables can override the shared tier. Click **获取最新版本 / Check for updates** to update an installed AGY runtime. See the bilingual [release notes](docs/releases/v0.8.0.md).

---

## What's New in v0.7.6

- **Removed `flash_lite` Enum to Prevent Downgrade**: Removes `flash_lite` from `INVOCABLE_SUBAGENT_MODELS` (leaving only `inherit`, `flash`, `pro`), preventing accidental downgrades to Gemini 3.5 Flash-Lite.
- **Restored `Gemini 4 Neon` Default Routing to `"flash"`**: `Gemini 4 Neon`, `Argon`, and `Carbon` main sessions now route subagent dispatches to `"flash"` (`Gemini 4 Hydrogen High`) by default; only `Hydrogen` main sessions default to `"inherit"`.
- **Unified Templates, `session-start`, `codex-hook` & Env Fallback Chain**: Standardizes `AGENTS.md`, `SKILL.md`, and `plugin.json` prompt templates to `Model="flash"` (noting `inherit` for `Hydrogen` main sessions only), and aligns `session-start`, `codex-hook`, and environment variable fallback resolution (`PRO_RESEARCH_MODEL`/`PRO_SELF_MODEL`/`PRO_WORKER_MODEL`/`PRO_HYDROGEN_ID`). See the bilingual [release notes](docs/releases/v0.7.6.md).

---

## What's New in v0.7.5

- **Antigravity 2.35.2 `Gemini 4 Neon` Subagent Routing Fix**: Fixes subagent dispatch failures under Antigravity 2.35.2 where `Gemini 4 Neon` main sessions used the `"flash"` alias; `Gemini 4 Neon` main sessions now route subagent dispatches to `"inherit"` by default.
- **Preserves All v0.7.4 Capabilities**: Retains the stable Codex Git marketplace release, transactional migration, Option A strictly read-only `research` dual-track contracts, `currentBatchResearchSpawns` & `[MULTI-RESEARCH]` tracking, dynamic `PLUGIN_VERSION`, Codex dual-track sync, thrashing circuit breaker, Audit slice quota, and git-free upgrades (`update.mjs`). See the bilingual [release notes](docs/releases/v0.7.5.md).

---

## What's New in v0.7.4

- **Stable Codex Git Marketplace**: After a stable GitHub Release succeeds, its complete Codex package is published to the `codex-marketplace` ref, with archive contents and manifest versions checked against the release tag.
- **Explicit Local Fallback & Transactional Migration**: Git installation preflights the stable ref; failed migration rolls back the marketplace source, hooks, controls, and plugin state. Use `--local` explicitly for a local deployment.
- **Bridge Follows the New Git Snapshot**: The compatibility bridge resolves the configured Git deployment instead of continuing to execute the old ZIP snapshot.
- **Correct Parent/Worker Identity**: `parent_tool_use_id` alone no longer misclassifies a parent session as a worker.
- **AGY Update Diagnostics**: Background checks record redacted error codes; they do not automatically install or upgrade. Run the installed `update.mjs` explicitly to upgrade.
- **Acceptance Status**: Native UI upgrades remain unvalidated. See the bilingual [release notes](docs/releases/v0.7.4.md).

---

## What's New in v0.7.3

- **Option A Pure Read-Only Dual-Track Contract**: Enforces strict read-only execution without file writes for concurrent `research` dispatches, returning high-density executive matrices while delegating full archival to Pro or write-capable agents.
- **Dedicated `currentBatchResearchSpawns` & `[MULTI-RESEARCH]` Tracking**: Isolates concurrent research spawn counting via `currentBatchResearchSpawns` alongside explicit `[MULTI-RESEARCH]` tagging so multi-research contract switching never collides with engineering batches.
- **Cold-Start Regex Completion & Dynamic `PLUGIN_VERSION`**: Completes cold-start pattern matching coverage and resolves `PLUGIN_VERSION` dynamically from plugin metadata instead of hardcoded strings.
- **Codex Dual-Track Sync & Thrashing Breaker Logging Fix**: Synchronizes the dual-track acceptance contract rules to the Codex adapter and fixes thrashing circuit breaker diagnostic logging.
- **Preserves All v0.7.2 Capabilities**: Retains the `self`/`research` dual-track contracts, Gemini 4 Neon and native Orchestrator support, AGY v1.5.11+ tier mapping, git-free upgrades (`update.mjs`), Audit slice quota, and batch file mutex.

---

## What's New in v0.7.2

- **Dual-Track Acceptance Contracts Architecture**: Cleanly decouples engineering code implementation from cognitive research explorations.
  - **Engineering Implementation Track (`self`)**: Enforces the 4-column completion table (`| File Absolute Path | Line Range | Core Changes | Self-Test Command & Result |`) and concurrency safety boundaries (file mutex isolation, local unit testing). Inline source code dumps are strictly prohibited (single snippets ≤10 lines); full reports land in the artifacts directory.
  - **Deep Research Paradigm Track (`research`)**: Formally abolishes the legacy 30-line truncation limit, delivering full structured paradigm reports directly in the message covering key module analysis, line-number factual evidence, risk diagnosis, and top actionable recommendations.
- **Concurrent Fan-Out Executive Matrix (Context Flood Prevention)**: In multi-agent concurrent research batches within the same turn (or when `[MULTI-RESEARCH]` is explicitly tagged on the first dispatch), dispatches dynamically switch to the Concurrent Research Contract (`【并发调研契约】`). Subagents remain strictly read-only without file writes, returning only a high-density executive summary matrix and index (core conclusions, `file:line` evidence, risk warnings, and top recommendations) to prevent conversation context saturation; full archival, if needed, is aggregated and persisted by Pro or a write-capable agent.
- **Spec Mirror Synchronization & Test Suite Reinforcement**: Enforces strict byte-level and newline synchronization between root mirror files and canonical definitions (`SKILL.md` <-> `skills/flash-dev/SKILL.md`, `AGENTS.md` <-> `rules/AGENTS.md`); adds `scripts/test-contract-dual-track.mjs` covering dual-track contract injection and concurrency safeguards.
- **Preserves All v0.7.1 Capabilities**: Full Gemini 4 Neon and native Orchestrator support, AGY v1.5.11+ official tier mapping, git-free one-click upgrades (`update.mjs`), subagent thrashing circuit breaker, dynamic Audit slice quota, and batch file mutex.

---

## What's New in v0.7.1

- **Gemini 4 Neon & Native Orchestrator Support**: Full recognition of `Gemini 4 Neon` (`gemini-4-neon-low/medium/high/xhigh`, the default primary model for Pro/Ultra/Enterprise) alongside `Argon` / `Carbon` / `Hydrogen`, plus `Orchestrator (Neon)` and `Orchestrator (Argon)` as native orchestrator entry points (auto-enabling `Lite Guard Mode`).
- **AGY v1.5.11+ Official Tier Mapping**: `invoke_subagent` uniformly routes via legal tier aliases: `flash` → `Gemini 4 Hydrogen High`, `pro` under `[FORCE-PRO]` → `Gemini 4 Hydrogen XHigh`, and `inherit` in Hydrogen main sessions → inherits Hydrogen.
- **Git-free One-Click Upgrade & Zero-Blocking Update Check**: `check-update-worker.mjs` asynchronously checks GitHub Releases on `SessionStart` (cached in `.state/update-check.json`, zero startup latency; disable via `PRO_NO_UPDATE_CHECK=1`). Release users can upgrade in-place without Git via `node "<install-dir>/scripts/update.mjs"` while 100% preserving `.state/`.
- **Subagent Thrashing Circuit Breaker**: `guard-command.mjs` tracks consecutive identical commands per subagent task; hitting `PRO_THRASH_LIMIT` (default `3`, minimum `2`) triggers a physical `deny` and forces escalation back to Pro.

---

## Quick Install & Git-free Upgrade

v0.9.1 release assets:

- [pro-flash-orchestrator-antigravity-v0.9.1.zip](https://github.com/demgkp1/pro-flash-orchestrator/releases/download/v0.9.1/pro-flash-orchestrator-antigravity-v0.9.1.zip) (rooted at `pro-flash-orchestrator/`)
- [pro-flash-orchestrator-claude-v0.9.1.zip](https://github.com/demgkp1/pro-flash-orchestrator/releases/download/v0.9.1/pro-flash-orchestrator-claude-v0.9.1.zip) (rooted at `pro-flash-orchestrator/`, standalone Claude Code `L2` adapter)
- [pro-flash-orchestrator-codex-v0.9.1.zip](https://github.com/demgkp1/pro-flash-orchestrator/releases/download/v0.9.1/pro-flash-orchestrator-codex-v0.9.1.zip) (rooted at `pro-flash-orchestrator-codex/`, containing `plugins/pro-flash-orchestrator/`)
- [pro-flash-orchestrator-cursor-v0.9.1.zip](https://github.com/demgkp1/pro-flash-orchestrator/releases/download/v0.9.1/pro-flash-orchestrator-cursor-v0.9.1.zip) (rooted at `pro-flash-orchestrator/`, standalone Cursor `L1` adapter)
- [pro-flash-orchestrator-skill-pack-v0.9.1.zip](https://github.com/demgkp1/pro-flash-orchestrator/releases/download/v0.9.1/pro-flash-orchestrator-skill-pack-v0.9.1.zip) (rooted at `pro-flash-orchestrator/`, generic `L0` Skill pack)

### Option 1: Git-free Online / Offline Upgrade (Release Users)

```bash
# Online upgrade (fetches latest pro-flash-orchestrator-antigravity-v*.zip, preserves .state/)
node "<install-directory>/scripts/update.mjs"

# Offline upgrade from a local ZIP archive
node "<install-directory>/scripts/update.mjs" --zip "path/to/pro-flash-orchestrator-antigravity-v0.9.1.zip"

# Preview changes without writing
node "<install-directory>/scripts/update.mjs" --dry-run
```

### Option 2: Install from Source Checkout (Antigravity)

```bash
git clone https://github.com/demgkp1/pro-flash-orchestrator.git ~/Projects/pro-flash-orchestrator
cd ~/Projects/pro-flash-orchestrator
node scripts/install.mjs
```

- Default install target: `~/.gemini/config/plugins/pro-flash-orchestrator` (override with `--target <dir>`, preview with `--dry-run`).
- Only allowlisted runtime files from `runtime-files.json` are deployed; `.state/` is preserved and Git/test/CI files are excluded.

---

## Core Guard Mechanisms & Policies

### Main Session Policies

| Policy | Trigger | Read Quota | Write Quota | Behavior |
| :--- | :--- | :--- | :--- | :--- |
| **Standard Main** | Flagship models (`Neon`, `Argon`, `Carbon`) | **3** distinct files | **2** source files | Enforces strict benchmark limits and dispatches workers for ≥3 reads or >2 writes. |
| **Flash Main Relaxed** | `flash-main-relaxed` (Flash main session) | **6** distinct files | **4** source files | Relaxes count thresholds for lightweight main sessions while keeping slice/flood/contract guards. |
| **Lite Guard Mode** | `Orchestrator (Neon)` / `Orchestrator (Argon)` or `PRO_NATIVE_ORCHESTRATOR=1` | Count exempt | Count exempt | Exempts main read/write count blocks and count drift nudges; retains oversized file slicing, anti-recursion, anti-polling, dispatch contracts, command guards, and subagent file mutex locks. |

### Task-Scale Tiers (`S` / `M` / `L` / `XL`)

Quotas scale per user turn according to `TIER_TABLE` (`M` matches the standard baseline; `flash-main-relaxed` multiplies `directRead` and `directWrite` by `2`):

| Tier | Direct Read | Direct Write | Benchmark | Concurrent Fan-out | Batches / Turn | Audit Cap |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **S** | **2** | **1** | **1** | `<=2` | **1** | **6** |
| **M** | **3** | **2** | **2** | `<=5` | **1** | **10** |
| **L** | **5** | **3** | **2** | `<=5` | **2** | **14** |
| **XL** | **8** | **4** | **2** | `<=5` | **3** | **20** |

- **Precedence**: `[SCALE=S|M|L|XL]` in the user's turn prompt → `PRO_TASK_TIER` environment variable → panel `task-tier.json` (`auto` by default) → deterministic heuristic (based on mentioned/changed file count and scope keywords; `PRO_TIER_AUTO=0` pins heuristic resolution to `M`).
- **Auto-Escalation**: Explicit tiers (`[SCALE=X]`, `PRO_TASK_TIER`, or a non-`auto` panel setting) never auto-escalate; heuristic tiers escalate by one step at most once per turn (`S` → `M` → `L` → `XL`) upon hitting a read/write cap.

### Physical Guard Matrix

| Guard | Hook | Enforcement & Benefit |
| :--- | :--- | :--- |
| **Role & Card Setup** | `SessionStart` | Injects rules once per main session (skipped for subagents); emits zero-token UI status card via `renderInfo`. |
| **Worker Model Routing** | `PreToolUse` (`invoke_subagent`) | Applies the effective AGY tier per role (`inherit`, `flash_lite`, `flash`, `pro`). The built-in default is `inherit` for Hydrogen main sessions and `flash` otherwise; `flash_lite` is opt-in only. Native Orchestrator keeps host routing; `pro` still requires authorization from the user's own message (`[FORCE-PRO]`). |
| **Audit Dynamic Slice Budget** | `PreToolUse` (`read_file`, `view_file`) | Each `self` dispatch grants **+2** slice audit credits (capped at **10**). Explicit line ranges ≤80 lines consume audit credits first, allowing Pro to verify multiple worker-edited files without hitting the normal read quota; resets on a new user turn. |
| **Sliced Multi-Read & Flood Guard** | `PreToolUse` (`read_file`, `view_file`) | Unsliced 300–800 line code reads clamp to `[1, 150]`; >800 line code or >400 line docs are denied. Minified files (>40KB, avg line >4KB) are blocked. Dependency/artifact paths are exempt. |
| **Batch File Mutex Lock** | `PreToolUse` (`write_file`, `edit_file`, `apply_patch`) | Atomically checks and claims normalized targets in the parent's `batchFileClaims`. Same child may retry; cross-child conflicts are denied. New batches or audit IDs release claims. |
| **Anti-Recursion & Anti-Polling** | `PreToolUse` (`invoke_subagent`, `define_subagent`, `manage_subagents`) | Blocks nested subagent spawning and `manage_subagents(Action="list")` polling (`Action="kill"` allowed); enforces evidence-based child identity. |
| **Contract Injection** | `PreToolUse` (`invoke_subagent`, `define_subagent`, `send_message`) | Appends `[FLASH-WORKER]` and `[PRO-CONTRACT]` requiring a 4-column table and local test output for `self`, or structured deep research reports / concurrent executive matrices for `research` (strictly read-only without writes). |
| **Command Guard & Thrashing Breaker** | `PreToolUse` (`run_command`) | Unwraps nested shells and pipelines; blocks unbounded `git log` and >400KB `cat`/`Get-Content` dumps (allows redirections and PowerShell `select` slicing); trips circuit breaker after `PRO_THRASH_LIMIT` (default 3) identical subagent commands. |
| **Turn Wakeup & Drift Alert** | `PreInvocation` | Injects a transient 1-line wakeup in long sessions (`globalStep >= 8`) and alerts on deduplicated read/write drift (suppressed for Flash main and native Orchestrator). |
| **Context Savings Telemetry** | `report.mjs` | `node scripts/report.mjs [--days 7]` summarizes startup strategies and estimates tokens saved (4 bytes/token) from denied reads and clamped slices (excluding `shadow` and test entries). |

### Operational Modes & Environment Variables

Set mode in `.state/mode.json` (`{ "mode": "enforce" | "shadow" | "off" }`, protected from agent edits) or via environment variables:

- `PRO_MODE`: `enforce` (default), `shadow` (log only), `off` (bypass).
- `PRO_TASK_TIER`: Explicitly pin task scale (`S`, `M`, `L`, or `XL`), overriding panel and heuristic tiers (overridden by `[SCALE=X]` in the turn prompt).
- `PRO_TIER_AUTO=0`: Disable heuristic scale inference and pin non-explicit turns to `M`.
- `PRO_NO_UPDATE_CHECK=1`: Disable background GitHub Release update checks.
- `PRO_THRASH_LIMIT=3`: Consecutive identical subagent commands before circuit breaker trips (min `2`).
- `PRO_NATIVE_ORCHESTRATOR=1`: Force `Lite Guard Mode`.
- `CURSOR_HOME`: Override `~/.cursor` for Cursor adapter installation and default state directory (`PRO_STATE_DIR` takes precedence).
- `PRO_STATE_DIR` / `PRO_LOG_PASS=1`: Override state directory or log passing hook decisions.

---

## Multi-Platform Support & Acceptance Status

Capability levels (see `docs/v0.9.0-design.md` §3): **L2** = lifecycle hooks
can intercept/rewrite tool calls (hard guard); **L1** = hooks cover part of
the surface, the rest is rules; **L0** = rules/skills injection only (soft
constraints, no interception — never marketed as guarding).

| Platform | Level | Status | Notes |
| :--- | :--- | :--- | :--- |
| **Google Antigravity** | **L2** | **Primary (Full Support)** | Production-verified lifecycle hooks, AGY `v1.5.11+` tier routing, Audit slice budget, ROI panel, and Git-free `update.mjs`. |
| **OpenAI Codex CLI** | **L2** | **Staged Native Acceptance** | Independently packaged (`pro-flash-orchestrator-codex-v0.9.1.zip`). Six user-native hooks have been reviewed as trusted and desktop `PreToolUse` observed, but full native guard coverage and end-to-end native worker dispatch remain pending. **Not claimed as fully live-usable.** See [Codex acceptance evidence](docs/codex-acceptance-v0.5.2.md). |
| **Claude Code** | **L2** | **Full Adapter (`L2`, Offline Verified)** | Independently packaged (`pro-flash-orchestrator-claude-v0.9.1.zip`, [`adapters/claude/`](adapters/claude/)). Includes idempotent `install.mjs` (`~/.claude/settings.json` + `CLAUDE.md`), `PostToolUse` route self-healing, `doctor.mjs` (6/6 offline L2 checks), `report.mjs`, and opt-in `scripts/test-claude-live.mjs`. |
| **Cursor** | **L1** | **Adapter included** | Independently packaged (`pro-flash-orchestrator-cursor-v0.9.1.zip`). Hooks hard-guard shell commands, tool-call deny, subagent fan-out and oversized reads; the dispatch contract, same-batch file mutex and worker model choice are rules-only (no subagent identity in hook payloads). Probe and grading: [docs/cursor-capabilities.md](docs/cursor-capabilities.md). |
| **Other agents (Copilot, etc.)** | **L0** | **Generic Skill pack** | Independently packaged (`pro-flash-orchestrator-skill-pack-v0.9.1.zip`, [`skill-pack/`](skill-pack/)) — workflow, tier quotas and contracts as soft constraints only. |

### Codex Standalone Setup

Once the first stable marketplace publication is available, install or migrate from the source repository root using the stable `codex-marketplace` ref:

```bash
node scripts/install.mjs --platform codex --git
```

For an explicit local fallback, extract `pro-flash-orchestrator-codex-v0.9.1.zip`, enter its marketplace root, and run:

```bash
node install.mjs --local
node doctor.mjs
```

From the source repository root, the equivalent local command is `node scripts/install.mjs --platform codex --local`. Git preflight failures preserve the old deployment; there is no silent local fallback. Native UI upgrades remain unvalidated.

Review and trust the six Pro-Flash entries in desktop **Settings > Hooks** or CLI `/hooks`, configure the worker/provider in `CODEX_HOME/plugin-data/pro-flash-orchestrator/config.json`, then verify:

```bash
node doctor.mjs --verify-worker
node doctor.mjs
```

To unregister: `node install.mjs --uninstall` (preserves `CODEX_HOME/plugin-data/pro-flash-orchestrator`).

### Claude Code Setup (L2)

```bash
node adapters/claude/install.mjs            # merge hooks into ~/.claude/settings.json & CLAUDE.md
node adapters/claude/install.mjs --dry-run  # preview changes
node adapters/claude/doctor.mjs             # offline 6-check L2 end-to-end verification (JSON)
node adapters/claude/report.mjs             # decision / ROI telemetry
node adapters/claude/install.mjs --uninstall
```

- Preserves all third-party hooks and non-hook keys in `settings.json`; manages only the bounded `<!-- pro-flash-orchestrator:start/end -->` block in `CLAUDE.md` (skip with `--no-claude-md`).
- Supports `--settings-path <path>`, `--claude-md <path>`, and `--plugin-dir <path>`. See [adapters/claude/README.md](adapters/claude/README.md).

### Cursor Setup (L1)

```bash
node scripts/install.mjs --platform cursor            # user-level install into ~/.cursor (or $CURSOR_HOME)
node scripts/install.mjs --platform cursor --dry-run  # preview
node adapters/cursor/doctor.mjs                       # self-check (JSON)
node adapters/cursor/report.mjs                       # decision / tier statistics
node scripts/install.mjs --platform cursor --uninstall
```

- Supports `--target <dir>` (default `<CURSOR_HOME>/pro-flash-orchestrator`), `--dry-run`, and `--uninstall` (the standalone entry `node adapters/cursor/install.mjs` accepts the same flags).
- Installs the runtime into `~/.cursor/pro-flash-orchestrator`, merges hook registrations with quoted `<plugin_dir>` command paths into `~/.cursor/hooks.json` (foreign hooks preserved), and copies the rule and subagent definitions (`flash-research.md`, `flash-worker.md`) into `~/.cursor/rules/` and `~/.cursor/agents/`.
- State lives in `~/.cursor/plugin-data/pro-flash-orchestrator` (override with `PRO_STATE_DIR`, `PLUGIN_DATA`, or `CURSOR_HOME`).
- `--uninstall` strips Pro-Flash entries from `hooks.json` (preserving foreign hooks), deletes the installed rule/agent files, and removes the install directory while preserving `plugin-data/pro-flash-orchestrator`.
- See [adapters/cursor/README.md](adapters/cursor/README.md) for exactly what is hard-guarded vs rules-only.

---

## Diagnostics & Tests

v0.7.6 local release gates passed: Doctor **117/117**, regressions **40/40**, v060 **48/48**, capabilities **45/45**, install **8/8**, Codex **45/45**, update **6/6**, check-update-worker **9/9**, dual-track **8/8**, and marketplace **21/21**. Concurrency passed; its total count was not reported.

### Health Check & Telemetry

```bash
node scripts/doctor.mjs          # Host capability snapshot (strategy, hasHydrogen, source), mutex & report checks
node scripts/report.mjs          # Production decision telemetry & context savings ROI (last 7 days)
```

### Offline Test Suites (No Provider API Calls)

```bash
node scripts/test-concurrency.mjs   # Multi-process atomic lock & guard integration stress test
node scripts/test-regressions.mjs   # Identity isolation, patch targets, quotas, command guards & routing
node scripts/test-v060.mjs          # v0.6.x policy, Audit slice budget & Lite Guard Mode tests
node scripts/test-capabilities.mjs  # AGY capability probe & v1.5.11+ tier mapping tests
node scripts/test-install.mjs       # Runtime allowlist boundary & .state/ preservation tests
node scripts/test-codex.mjs         # Offline Codex protocol & package allowlist tests
node scripts/test-update.mjs        # Background update checker & in-place updater tests
node scripts/test-check-update-worker.mjs  # Offline update worker diagnostics tests
node scripts/test-contract-dual-track.mjs  # Dual-track acceptance contracts & [MULTI-RESEARCH] tests
node scripts/test-codex-marketplace.mjs    # Codex marketplace install, migration & rollback tests
node scripts/test-adapter-consistency.mjs  # Cross-platform adapter normalization & capability tests
node scripts/test-cursor.mjs               # Cursor L1 install, doctor & hook guard smoke tests
node scripts/test-claude.mjs               # Claude Code L2 install, doctor & PostToolUse tests
node scripts/test-orchestrator-coexist.mjs # Sticky Orchestrator & coexist/lite-full policy tests
node scripts/test-friction-relief.mjs      # Budget warnings, glue-diff exemption & [DIRECT] bypass tests
node scripts/test-shell-and-build.mjs      # Shell read/write bypass & concurrent build lock tests
node scripts/test-post-tool-and-escalate.mjs # PostToolUse routeFallback, exitOk & [ESCALATE] tests
node scripts/test-tiers.mjs                # S/M/L/XL task-scale resolution & escalation tests
node scripts/test-skill-pack.mjs           # Generic Skill pack parity & L0 honesty tests
node --test scripts/test-panel-settings.mjs scripts/test-panel-api.mjs scripts/test-panel-ui.mjs  # Side panel settings, API & UI tests
```

### Packaging Runtime Archives

```bash
node scripts/package.mjs --runtime --platform antigravity --worktree
node scripts/package.mjs --runtime --platform claude --worktree
node scripts/package.mjs --runtime --platform codex --worktree
node scripts/package.mjs --runtime --platform cursor --worktree
```

---

## Known Limitations

- **Dynamic Shell & Opaque Scripts (S5)**: Common shell read/write commands (`cat`, `head`, `tail`, `sed`, `awk`, `nl`, `bat`, `Get-Content`, `>`, `>>`, `sed -i`, `perl -i`, `tee`, `Set-Content`, `Out-File`) are counted toward quotas and `batchFileClaims`, while arbitrary dynamically evaluated scripts (`node -e`, `python -c`, `$VAR` targets) remain outside lexical shell-intent analysis.
- **Codex & Claude Code**: Codex hosted tools, hook timeouts, and already-approved interactive shells may fall outside native hook coverage; Claude Code is verified via offline L2 tests (`adapters/claude/doctor.mjs`), while live account execution is opt-in via `scripts/test-claude-live.mjs --run`.

---

## Directory Structure

```text
pro-flash-orchestrator/
├── adapters/
│   ├── claude/                    # Claude Code L2 adapter, installer, doctor, report & README
│   ├── codex/                     # Standalone Codex marketplace entry points, hooks & skills
│   └── cursor/                    # Cursor L1 adapter, installer, rules, subagents, doctor & report
├── assets/logo.svg                # Plugin icon
├── docs/                          # INSTALL template, design specs, audits & acceptance evidence
├── hooks/                         # Claude Code, Codex CLI & Cursor hook configurations
├── hooks.json                     # Antigravity lifecycle hook routing
├── plugin.json                    # Antigravity plugin manifest (v0.9.1)
├── rules/AGENTS.md                # Persistent architect & worker rules (mirrored at root AGENTS.md)
├── runtime-files.json             # Runtime distribution allowlist
├── sidecars/panel/                # Antigravity bilingual settings & update side panel
├── skill-pack/                    # Platform-neutral L0 Agent Skills package
├── skills/flash-dev/SKILL.md      # /flash-dev workflow skill (mirrored at root SKILL.md)
└── scripts/
    ├── lib.mjs                    # Shared utilities, state locks, adapters, tiers & mode resolution
    ├── session-start.mjs          # Startup role injection, UI card & update check trigger
    ├── pre-invocation.mjs         # Turn-boundary wakeup & deduplicated drift detector
    ├── guard-subagent.mjs         # Recursion, polling, tier routing & contract injection
    ├── guard-read-file.mjs        # Smart slicing, Audit slice budget & multi-read guard
    ├── guard-write-file.mjs       # Benchmark write limits & batchFileClaims mutex
    ├── guard-command.mjs          # Shell unwrapping, bypass governance, build lock & thrashing breaker
    ├── post-tool-use.mjs          # Runtime routeFallback self-healing, build.lock release & exitOk tracking
    ├── check-update-worker.mjs    # Non-blocking background GitHub Release checker
    ├── update.mjs                 # Git-free in-place updater preserving .state/
    ├── install.mjs                # Antigravity, Codex & Cursor installer
    ├── package.mjs                # Multi-platform release packager
    ├── doctor.mjs                 # Diagnostics & live capability snapshot
    ├── report.mjs                 # Decision telemetry & context savings estimator
    ├── codex-*.mjs                # Native Codex hook, runtime, setup & maintenance bridge
    ├── cursor-hook.mjs            # Native Cursor hook entry point (L1)
    └── test-*.mjs                 # Offline verification & regression suites
```

## License

[MIT License](LICENSE)
