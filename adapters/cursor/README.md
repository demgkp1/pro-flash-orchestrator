# Cursor Adapter (L1)

Pro-Flash Orchestrator on Cursor — capability level **L1 (hybrid)**, graded by
the probe in [`docs/cursor-capabilities.md`](../../docs/cursor-capabilities.md).
Read that document before trusting any claim in this README.

## What is hard-guarded (hooks intercept)

| Guard | Cursor event | Core script |
| :--- | :--- | :--- |
| Shell command gate | `beforeShellExecution` | `scripts/guard-command.mjs` |
| Tool-call deny (write quota, dispatch discipline) | `preToolUse` | `scripts/guard-write-file.mjs`, `scripts/guard-subagent.mjs` |
| Subagent fan-out cap | `subagentStart` | `scripts/guard-subagent.mjs` |
| Oversized / multi-file read deny | `beforeReadFile` | `scripts/guard-read-file.mjs` |
| Turn bookkeeping + tier resolution | `beforeSubmitPrompt` | `scripts/pre-invocation.mjs` |
| Session card injection | `sessionStart` | `scripts/cursor-hook.mjs` |

All events route through the single native entry `scripts/cursor-hook.mjs`,
which translates canonical guard decisions into Cursor's response schemas.

## What is rules-only (no runtime interception — do not oversell)

- The `[PRO-CONTRACT]` dispatch contract: `subagentStart` cannot rewrite a
  task, so the contract is pre-baked into `rules/pro-flash-orchestrator.mdc`
  and the subagent definitions under `agents/`.
- Same-batch file mutex between subagents: hook payloads carry no subagent
  identity for tool calls, so file partitioning is the main agent's job,
  enforced by the rules text only.
- Worker model choice: subagent models come from the `model` field of
  `.cursor/agents/*.md`; hooks cannot rewrite them.
- Audit sampling: `afterFileEdit` only records observed edits as audit
  leads; the slice-read audit flow itself is discipline, not interception.

## Install

From a Cursor release archive (or repository checkout):

```sh
node adapters/cursor/install.mjs            # user-level install
node adapters/cursor/install.mjs --dry-run  # preview
node adapters/cursor/install.mjs --uninstall
```

From a repository checkout, `node scripts/install.mjs --platform cursor`
also delegates to this installer.

This installs the runtime into `~/.cursor/pro-flash-orchestrator`, merges
quoted hook commands (`node "<plugin_dir>/scripts/cursor-hook.mjs"`) into
`~/.cursor/hooks.json` (preserving foreign hooks and aborting without
overwriting if an existing `hooks.json` contains invalid JSON), and copies the
rule + subagent definitions into `~/.cursor/rules/` and `~/.cursor/agents/`.
`--uninstall` strips only our entries from `~/.cursor/hooks.json` (if it
exists), deletes the installed rule and agent files, and removes
`~/.cursor/pro-flash-orchestrator`. State lives in
`~/.cursor/plugin-data/pro-flash-orchestrator` (override with `PRO_STATE_DIR`
or `CURSOR_HOME`).

## Doctor & report

```sh
node adapters/cursor/doctor.mjs   # installation self-check (JSON)
node adapters/cursor/report.mjs   # decision / tier statistics
```
