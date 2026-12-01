#!/usr/bin/env node
/**
 * Native Cursor entry point (L1 adapter, see docs/cursor-capabilities.md).
 * Shared guards remain platform-neutral: this script routes each Cursor
 * hook event to the core guard that owns the decision and translates the
 * guard's canonical output into Cursor's per-event response schema.
 *
 * Honest L1 limits wired into this file:
 *  - subagentStart can deny a dispatch but cannot rewrite its task/model,
 *    so guard-subagent rewrites (contract append, model routing) are
 *    counted and logged, then dropped; the contract lives in rules/agents.
 *  - beforeSubmitPrompt cannot inject text, so pre-invocation's wake-up
 *    messages are dropped after its session bookkeeping has run.
 *  - Reads are gated only by beforeReadFile (deny-only, no slicing) so a
 *    read is never double-counted by preToolUse + beforeReadFile.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
process.env.PRO_HARNESS = 'cursor';
if (!process.env.PRO_STATE_DIR && !process.env.PLUGIN_DATA) {
  process.env.PRO_STATE_DIR = path.join(
    process.env.CURSOR_HOME || path.join(os.homedir(), '.cursor'),
    'plugin-data', 'pro-flash-orchestrator');
}
const lib = await import('./lib.mjs');

const PERMISSION_EVENTS = new Set([
  'beforeShellExecution', 'beforeMCPExecution', 'beforeReadFile', 'preToolUse', 'subagentStart',
]);
const emit = (value) => process.stdout.write(JSON.stringify(value));

function runGuard(script, payload) {
  const result = spawnSync(process.execPath, [path.join(root, 'scripts', script)], {
    input: JSON.stringify(payload), encoding: 'utf8', timeout: 9000, windowsHide: true, env: process.env,
  });
  if (result.error || result.status !== 0) throw new Error('Guard execution failed: ' + script);
  return JSON.parse(result.stdout || '{}');
}

/** Canonical guard output -> Cursor permission response. */
function toPermission(out, rawInput = {}) {
  if (out && out.decision === 'deny') {
    const reason = String(out.reason || '');
    return { permission: 'deny', user_message: reason, agent_message: reason };
  }
  if (out && out.decision === 'allow' && out.overwrite && typeof out.overwrite === 'object') {
    const updated = { ...rawInput };
    let applied = false;
    if (out.overwrite.CommandLine !== undefined && 'command' in updated) {
      updated.command = out.overwrite.CommandLine; applied = true;
    }
    if (out.overwrite.Prompt !== undefined) {
      const key = ['prompt', 'task', 'message', 'description'].find((k) => typeof updated[k] === 'string') || 'prompt';
      updated[key] = out.overwrite.Prompt; applied = true;
    }
    if (out.overwrite.Model !== undefined && 'model' in updated) {
      updated.model = out.overwrite.Model; applied = true;
    }
    if ((out.overwrite.StartLine !== undefined || out.overwrite.EndLine !== undefined) &&
        ('offset' in updated || 'limit' in updated)) {
      const start = Number(out.overwrite.StartLine ?? updated.offset ?? 1);
      if (Number.isFinite(start)) {
        updated.offset = start;
        if (out.overwrite.EndLine !== undefined) {
          const end = Number(out.overwrite.EndLine);
          if (Number.isFinite(end)) updated.limit = Math.max(1, end - start + 1);
        }
        applied = true;
      }
    }
    if (applied) return { permission: 'allow', updated_input: updated };
  }
  return { permission: 'allow' };
}

let raw = {};
try {
  raw = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (!raw || typeof raw !== 'object') throw new Error('Invalid Cursor hook payload');
  const event = String(raw.hook_event_name || '');
  const mode = lib.currentMode();
  const convId = String(raw.conversation_id || raw.session_id || 'unknown');
  lib.logDecision({ hook: 'cursor-runtime', action: 'event', mode, event, model: String(raw.model || '') });

  if (mode === 'off') {
    emit(event === 'beforeSubmitPrompt' ? { continue: true } : PERMISSION_EVENTS.has(event) ? { permission: 'allow' } : {});
    process.exit(0);
  }

  if (event === 'sessionStart') {
    const state = lib.readSession(convId);
    const version = lib.PLUGIN_VERSION;
    const tier = state.taskTier ? ` Tier=${state.taskTier}(${state.tierSource || 'heuristic'}).` : '';
    emit({
      additional_context:
        `[Pro-Flash Orchestrator Active] Cursor adapter v${version}, capability level L1, mode=${mode}.${tier} ` +
        'Hard guard (hooks): shell command gate, tool-call deny, subagent fan-out cap, oversized-read deny. ' +
        'Rules-only (no runtime interception): dispatch contract text, same-batch file mutex, worker model choice, Audit sampling. ' +
        'Workflow: probe with a research subagent when >=3 files are involved, write <=2 benchmark files yourself, fan out the rest in one batch, then audit by slices.',
    });
  } else if (event === 'beforeSubmitPrompt') {
    // Turn bookkeeping only: tier resolution + turn resets live in
    // pre-invocation; its injectSteps cannot be delivered on Cursor.
    try {
      runGuard('pre-invocation.mjs', {
        ...raw,
        conversationId: convId,
        lastUserInput: typeof raw.prompt === 'string' ? raw.prompt : '',
        turn_id: raw.generation_id || '',
        transcriptPath: raw.transcript_path || '',
      });
    } catch { /* bookkeeping must never block a prompt */ }
    emit({ continue: true });
  } else if (event === 'beforeShellExecution') {
    emit(toPermission(runGuard('guard-command.mjs', raw)));
  } else if (event === 'beforeMCPExecution') {
    lib.logDecision({ hook: 'cursor-runtime', action: 'mcp-observe', mode, tool: String(raw.tool_name || '') });
    emit({ permission: 'allow' });
  } else if (event === 'beforeReadFile') {
    const out = runGuard('guard-read-file.mjs', raw);
    emit(out.decision === 'deny'
      ? { permission: 'deny', user_message: String(out.reason || '') }
      : { permission: 'allow' });
  } else if (event === 'preToolUse') {
    const normalized = lib.normalizeIncomingPayload({ ...raw }, 'cursor');
    const tool = String(normalized.toolCall?.name || '');
    if (tool === 'read_file') {
      // Reads are gated by beforeReadFile; counting them here too would
      // double-charge the read quota.
      emit({ permission: 'allow' });
    } else if (tool === 'write_file') {
      emit(toPermission(runGuard('guard-write-file.mjs', raw), raw.tool_input || {}));
    } else if (tool === 'run_command') {
      emit(toPermission(runGuard('guard-command.mjs', raw), raw.tool_input || {}));
    } else if (tool === 'invoke_subagent') {
      emit(toPermission(runGuard('guard-subagent.mjs', raw), raw.tool_input || {}));
    } else {
      emit({ permission: 'allow' });
    }
  } else if (event === 'subagentStart') {
    const typeName = /explore|research|plan/i.test(String(raw.subagent_type || '')) ? 'research' : 'self';
    const parentId = String(raw.parent_conversation_id || raw.conversation_id || 'unknown');
    const parentState = lib.readSession(parentId);
    const out = runGuard('guard-subagent.mjs', {
      ...raw,
      conversation_id: parentId,
      conversationId: parentId,
      turn_id: raw.generation_id || '',
      lastUserInput: parentState.lastUserInput || '',
      toolCall: {
        name: 'invoke_subagent',
        args: { TypeName: typeName, Model: String(raw.subagent_model || 'inherit'), Prompt: String(raw.task || '') },
      },
    });
    if (out.decision === 'allow' && out.overwrite) {
      // subagentStart cannot rewrite task/model: the rewrite is dropped and
      // the contract is carried by .cursor/agents definitions instead.
      lib.logDecision({ hook: 'cursor-runtime', action: 'rewrite-dropped', mode, event });
    }
    emit(out.decision === 'deny'
      ? { permission: 'deny', user_message: String(out.reason || '') }
      : { permission: 'allow' });
  } else if (event === 'afterFileEdit') {
    const file = String(raw.file_path || '');
    if (file && convId !== 'unknown') {
      lib.updateSession(convId, (state) => {
        const edits = Array.isArray(state.observedEdits) ? state.observedEdits : [];
        edits.push(file);
        state.observedEdits = edits.slice(-50);
      });
    }
    lib.logDecision({ hook: 'cursor-runtime', action: 'edit-observed', mode, base: path.basename(file) });
    emit({});
  } else {
    emit(PERMISSION_EVENTS.has(event) ? { permission: 'allow' } : {});
  }
} catch (error) {
  // Platform default is fail-open; a broken guard must not wedge the editor.
  try { lib.logDecision({ hook: 'cursor-runtime', action: 'error', error: String(error && error.message || error).slice(0, 200) }); } catch { /* ignore */ }
  const event = String(raw.hook_event_name || '');
  emit(event === 'beforeSubmitPrompt' ? { continue: true } : PERMISSION_EVENTS.has(event) ? { permission: 'allow' } : {});
}
