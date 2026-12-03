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
 *  - Reads/spawns/shells can fire both preToolUse and a dedicated event
 *    (beforeReadFile/subagentStart/beforeShellExecution) for the same action;
 *    preToolUse records short-lived one-time tokens on allow so the follow-up
 *    event does not double-count quotas or thrash history.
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

const TOKEN_TTL_MS = 15_000;
const TOKEN_MAX_ITEMS = 20;

function normalizeFileKey(rawPath, payload) {
  const resolved = lib.resolvePath(rawPath, payload);
  if (!resolved) return '';
  return process.platform === 'win32' ? path.normalize(resolved).toLowerCase() : path.normalize(resolved);
}

function pruneTokens(list, now = Date.now()) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((item) => item && typeof item === 'object' && now - Number(item.ts || 0) <= TOKEN_TTL_MS)
    .slice(-TOKEN_MAX_ITEMS);
}

function recordCursorToken(convId, field, token) {
  if (!convId || convId === 'unknown') return;
  const now = Date.now();
  lib.updateSession(convId, (state) => {
    const items = pruneTokens(state[field], now);
    items.push({ ...token, ts: now });
    state[field] = items.slice(-TOKEN_MAX_ITEMS);
  });
}

function consumeCursorToken(convId, field, matcher) {
  if (!convId || convId === 'unknown') return false;
  const now = Date.now();
  let consumed = false;
  lib.updateSession(convId, (state) => {
    const items = pruneTokens(state[field], now);
    const idx = items.findIndex((item) => matcher(item, now));
    if (idx >= 0) {
      items.splice(idx, 1);
      consumed = true;
    }
    state[field] = items;
  });
  return consumed;
}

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
    if (out.overwrite.StartLine !== undefined || out.overwrite.EndLine !== undefined) {
      const useLineRange = updated.start_line !== undefined || updated.end_line !== undefined;
      if (useLineRange) {
        const start = Number(out.overwrite.StartLine ?? updated.start_line ?? 1);
        if (Number.isFinite(start)) {
          updated.start_line = start;
          if (out.overwrite.EndLine !== undefined) {
            const end = Number(out.overwrite.EndLine);
            if (Number.isFinite(end)) updated.end_line = Math.max(start, end);
          }
          applied = true;
        }
      } else {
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
    const normalized = lib.normalizeIncomingPayload({ ...raw }, 'cursor');
    const cmd = String(normalized.toolCall?.args?.CommandLine || '');
    const gen = String(raw.generation_id || '');
    if (cmd && consumeCursorToken(convId, 'pendingCursorShells', (item) => item.cmd === cmd && String(item.gen || '') === gen)) {
      emit({ permission: 'allow' });
    } else {
      emit(toPermission(runGuard('guard-command.mjs', raw)));
    }
  } else if (event === 'beforeMCPExecution') {
    lib.logDecision({ hook: 'cursor-runtime', action: 'mcp-observe', mode, tool: String(raw.tool_name || '') });
    emit({ permission: 'allow' });
  } else if (event === 'beforeReadFile') {
    const normalized = lib.normalizeIncomingPayload({ ...raw }, 'cursor');
    const fileKey = normalizeFileKey(lib.pickPath(normalized.toolCall?.args), normalized);
    const gen = String(raw.generation_id || '');
    if (fileKey && consumeCursorToken(convId, 'pendingCursorReads', (item) => item.file === fileKey && String(item.gen || '') === gen)) {
      emit({ permission: 'allow' });
    } else {
      const out = runGuard('guard-read-file.mjs', raw);
      emit(out.decision === 'deny'
        ? { permission: 'deny', user_message: String(out.reason || '') }
        : { permission: 'allow' });
    }
  } else if (event === 'preToolUse') {
    const normalized = lib.normalizeIncomingPayload({ ...raw }, 'cursor');
    const tool = String(normalized.toolCall?.name || '');
    const guardPayload = raw.turn_id === undefined ? { ...raw, turn_id: raw.generation_id || '' } : raw;
    const gen = String(raw.generation_id || '');
    if (tool === 'read_file') {
      const out = runGuard('guard-read-file.mjs', guardPayload);
      if (out.decision === 'allow') {
        const fileKey = normalizeFileKey(lib.pickPath(normalized.toolCall?.args), normalized);
        if (fileKey) recordCursorToken(convId, 'pendingCursorReads', { file: fileKey, gen });
      }
      emit(toPermission(out, raw.tool_input || {}));
    } else if (tool === 'write_file') {
      emit(toPermission(runGuard('guard-write-file.mjs', guardPayload), raw.tool_input || {}));
    } else if (tool === 'run_command') {
      const out = runGuard('guard-command.mjs', guardPayload);
      if (out.decision === 'allow') {
        const cmd = String(out.overwrite?.CommandLine ?? normalized.toolCall?.args?.CommandLine ?? '');
        if (cmd) recordCursorToken(convId, 'pendingCursorShells', { cmd, gen });
      }
      emit(toPermission(out, raw.tool_input || {}));
    } else if (tool === 'invoke_subagent') {
      const out = runGuard('guard-subagent.mjs', guardPayload);
      if (out.decision === 'allow') {
        recordCursorToken(convId, 'pendingCursorSubagents', { gen });
      }
      emit(toPermission(out, raw.tool_input || {}));
    } else {
      emit({ permission: 'allow' });
    }
  } else if (event === 'subagentStart') {
    const parentId = String(raw.parent_conversation_id || raw.conversation_id || 'unknown');
    const gen = String(raw.generation_id || '');
    if (consumeCursorToken(parentId, 'pendingCursorSubagents', (item) => String(item.gen || '') === gen)) {
      emit({ permission: 'allow' });
    } else {
      const typeName = /explore|research|plan/i.test(String(raw.subagent_type || '')) ? 'research' : 'self';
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
    }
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
