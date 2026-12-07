#!/usr/bin/env node
/**
 * Claude Code L2 adapter offline end-to-end doctor.
 *
 * Isolates `PRO_STATE_DIR` in a temporary directory and exercises every hook
 * stage in the Claude Code L2 pipeline:
 *   1. SessionStart rule injection
 *   2. UserPromptSubmit tier resolution & [DIRECT] single-turn bypass
 *   3. PreToolUse(Read) large-file auto-slicing & multi-file read quota
 *   4. PreToolUse(Write/Edit) glue exemption, 3rd-file deny & subagent mutex
 *   5. PreToolUse(Task/Agent) opus->haiku rewrite, [PRO-CONTRACT] + [ESCALATE],
 *      and user [FORCE-PRO] preservation
 *   6. PostToolUse(Task) routeFallback self-healing & PostToolUse(Bash) failure tracking
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ADAPTER_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(path.dirname(ADAPTER_DIR));

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pfo-claude-doctor-'));
const STATE_DIR = path.join(TMP, 'state');
const WORKSPACE = path.join(TMP, 'workspace');
fs.mkdirSync(STATE_DIR, { recursive: true });
fs.mkdirSync(WORKSPACE, { recursive: true });

process.env.PRO_STATE_DIR = STATE_DIR;
process.env.PRO_HARNESS = 'claude';
process.env.PRO_MODE = 'enforce';

const lib = await import('../../scripts/lib.mjs');

const checks = [];
function check(name, fn) {
  try {
    fn();
    checks.push({ name, ok: true });
  } catch (error) {
    checks.push({ name, ok: false, detail: String(error?.message || error) });
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function runHook(scriptName, payload, extraEnv = {}) {
  const env = {
    ...process.env,
    PRO_STATE_DIR: STATE_DIR,
    PRO_HARNESS: 'claude',
    PRO_MODE: 'enforce',
    ...extraEnv,
  };
  delete env.PRO_TEST;
  delete env.ARGON_TEST;
  const res = spawnSync(process.execPath, [path.join(ROOT, 'scripts', scriptName)], {
    input: JSON.stringify(payload),
    cwd: WORKSPACE,
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
    env,
  });
  assert(!res.error, `spawn error on ${scriptName}: ${res.error?.message}`);
  assert(res.status === 0, `${scriptName} exited ${res.status}: ${res.stderr}`);
  const out = (res.stdout || '').trim();
  return out ? JSON.parse(out) : {};
}

try {
  // Fixtures
  const bigCode = path.join(WORKSPACE, 'big-module.ts');
  fs.writeFileSync(bigCode, Array.from({ length: 420 }, (_, i) => `export const line${i} = ${i};`).join('\n') + '\n');

  const smallFiles = ['r1.ts', 'r2.ts', 'r3.ts', 'r4.ts'].map((name) => {
    const p = path.join(WORKSPACE, name);
    fs.writeFileSync(p, `export const ${name.replace('.', '_')} = 1;\n`.repeat(10));
    return p;
  });

  const existingGlue = path.join(WORKSPACE, 'glue-existing.ts');
  fs.writeFileSync(existingGlue, 'export const v = 1;\nexport const flag = false;\n');

  const writeA = path.join(WORKSPACE, 'new-a.ts');
  const writeB = path.join(WORKSPACE, 'new-b.ts');
  const writeC = path.join(WORKSPACE, 'new-c.ts');
  const sharedFile = path.join(WORKSPACE, 'shared.ts');
  fs.writeFileSync(sharedFile, 'export const shared = true;\n');

  // 1. SessionStart
  check('1. SessionStart injects Claude Code L2 rules', () => {
    const out = runHook('session-start.mjs', {
      hook_event_name: 'SessionStart',
      session_id: 'claude-sess-1',
      model: 'claude-sonnet-4-5',
      cwd: WORKSPACE,
    });
    const ctx = out.hookSpecificOutput?.additionalContext || '';
    assert(out.hookSpecificOutput?.hookEventName === 'SessionStart', `unexpected event: ${JSON.stringify(out)}`);
    assert(ctx.includes('Pro-Flash Orchestrator Active'), `missing activation banner: ${ctx}`);
  });

  // 2. UserPromptSubmit tier resolution & [DIRECT] single-turn bypass
  check('2. UserPromptSubmit resolves tier and [DIRECT] bypasses read quota for one turn', () => {
    const tierOut = runHook('pre-invocation.mjs', {
      hook_event_name: 'UserPromptSubmit',
      session_id: 'claude-sess-2',
      turn_id: 'turn-1',
      model: 'claude-sonnet-4-5',
      cwd: WORKSPACE,
      prompt: '[SCALE=S] inspect r1.ts',
    });
    assert(lib.readSession('claude-sess-2').taskTier === 'S', `expected S tier, got ${lib.readSession('claude-sess-2').taskTier}`);
    assert(tierOut !== undefined);

    const directOut = runHook('pre-invocation.mjs', {
      hook_event_name: 'UserPromptSubmit',
      session_id: 'claude-sess-2',
      turn_id: 'turn-2',
      model: 'claude-sonnet-4-5',
      cwd: WORKSPACE,
      prompt: '[DIRECT] read all 4 small files quickly',
    });
    assert(directOut.hookSpecificOutput?.additionalContext?.includes('DIRECT'), `expected DIRECT notice: ${JSON.stringify(directOut)}`);
    for (const file of smallFiles) {
      const readRes = runHook('guard-read-file.mjs', {
        hook_event_name: 'PreToolUse',
        session_id: 'claude-sess-2',
        turn_id: 'turn-2',
        model: 'claude-sonnet-4-5',
        cwd: WORKSPACE,
        tool_name: 'Read',
        tool_input: { file_path: file },
      });
      assert(readRes.hookSpecificOutput?.permissionDecision !== 'deny', `DIRECT should allow ${path.basename(file)}: ${JSON.stringify(readRes)}`);
    }
  });

  // 3. PreToolUse(Read) auto-slice & multi-file read quota
  check('3. PreToolUse(Read) auto-slices large code and denies 4th distinct file', () => {
    runHook('pre-invocation.mjs', {
      hook_event_name: 'UserPromptSubmit',
      session_id: 'claude-sess-3',
      turn_id: 'turn-1',
      model: 'claude-sonnet-4-5',
      cwd: WORKSPACE,
      prompt: '[SCALE=M] inspect modules',
    });
    const sliceOut = runHook('guard-read-file.mjs', {
      hook_event_name: 'PreToolUse',
      session_id: 'claude-sess-3',
      turn_id: 'turn-1',
      model: 'claude-sonnet-4-5',
      cwd: WORKSPACE,
      tool_name: 'Read',
      tool_input: { file_path: bigCode },
    });
    assert(sliceOut.hookSpecificOutput?.permissionDecision === 'allow', `expected allow+slice: ${JSON.stringify(sliceOut)}`);
    assert(sliceOut.hookSpecificOutput?.updatedInput?.offset === 1, `expected offset=1: ${JSON.stringify(sliceOut)}`);
    assert(sliceOut.hookSpecificOutput?.updatedInput?.limit === 150, `expected limit=150: ${JSON.stringify(sliceOut)}`);

    // Already read bigCode (1/3). Read r1, r2 -> allow (2/3, 3/3), r3 -> deny!
    for (const file of smallFiles.slice(0, 2)) {
      const ok = runHook('guard-read-file.mjs', {
        hook_event_name: 'PreToolUse',
        session_id: 'claude-sess-3',
        turn_id: 'turn-1',
        model: 'claude-sonnet-4-5',
        cwd: WORKSPACE,
        tool_name: 'Read',
        tool_input: { file_path: file },
      });
      assert(ok.hookSpecificOutput?.permissionDecision !== 'deny', `expected allow for ${file}`);
    }
    const denied = runHook('guard-read-file.mjs', {
      hook_event_name: 'PreToolUse',
      session_id: 'claude-sess-3',
      turn_id: 'turn-1',
      model: 'claude-sonnet-4-5',
      cwd: WORKSPACE,
      tool_name: 'Read',
      tool_input: { file_path: smallFiles[2] },
    });
    assert(denied.hookSpecificOutput?.permissionDecision === 'deny', `expected deny on 4th file: ${JSON.stringify(denied)}`);
  });

  // 4. PreToolUse(Write/Edit) glue exemption, 3rd file deny, and subagent mutex
  check('4. PreToolUse(Write/Edit) exempts <=15 line glue Edit, blocks 3rd new file, enforces subagent mutex', () => {
    runHook('pre-invocation.mjs', {
      hook_event_name: 'UserPromptSubmit',
      session_id: 'claude-sess-4',
      turn_id: 'turn-1',
      model: 'claude-sonnet-4-5',
      cwd: WORKSPACE,
      prompt: 'implement feature',
    });

    // Small glue edit on existing file (<=15 lines) does NOT consume quota
    const glueRes = runHook('guard-write-file.mjs', {
      hook_event_name: 'PreToolUse',
      session_id: 'claude-sess-4',
      turn_id: 'turn-1',
      model: 'claude-sonnet-4-5',
      cwd: WORKSPACE,
      tool_name: 'Edit',
      tool_input: { file_path: existingGlue, old_string: 'export const flag = false;', new_string: 'export const flag = true;' },
    });
    assert(glueRes.hookSpecificOutput?.permissionDecision !== 'deny', `glue edit should pass: ${JSON.stringify(glueRes)}`);
    assert((lib.readSession('claude-sess-4').writesSinceDispatch || []).length === 0, 'glue edit should not count in writesSinceDispatch');

    // Create 2 new files -> allowed; 3rd new file -> denied
    for (const f of [writeA, writeB]) {
      const wRes = runHook('guard-write-file.mjs', {
        hook_event_name: 'PreToolUse',
        session_id: 'claude-sess-4',
        turn_id: 'turn-1',
        model: 'claude-sonnet-4-5',
        cwd: WORKSPACE,
        tool_name: 'Write',
        tool_input: { file_path: f, content: '// new file\n'.repeat(20) },
      });
      assert(wRes.hookSpecificOutput?.permissionDecision !== 'deny', `expected allow for ${f}`);
    }
    const write3Denied = runHook('guard-write-file.mjs', {
      hook_event_name: 'PreToolUse',
      session_id: 'claude-sess-4',
      turn_id: 'turn-1',
      model: 'claude-sonnet-4-5',
      cwd: WORKSPACE,
      tool_name: 'Write',
      tool_input: { file_path: writeC, content: '// 3rd file\n'.repeat(20) },
    });
    assert(write3Denied.hookSpecificOutput?.permissionDecision === 'deny', `expected deny on 3rd new file: ${JSON.stringify(write3Denied)}`);

    // Subagent mutex with shared session_id + distinct agent_id
    const sub1 = runHook('guard-write-file.mjs', {
      hook_event_name: 'PreToolUse',
      session_id: 'claude-sess-4',
      agent_id: 'worker-alpha',
      model: 'claude-haiku-4-5',
      cwd: WORKSPACE,
      tool_name: 'Edit',
      tool_input: { file_path: sharedFile, old_string: 'true', new_string: 'false' },
    });
    assert(sub1.hookSpecificOutput?.permissionDecision !== 'deny', `first worker should claim sharedFile: ${JSON.stringify(sub1)}`);

    const sub2 = runHook('guard-write-file.mjs', {
      hook_event_name: 'PreToolUse',
      session_id: 'claude-sess-4',
      agent_id: 'worker-beta',
      model: 'claude-haiku-4-5',
      cwd: WORKSPACE,
      tool_name: 'Edit',
      tool_input: { file_path: sharedFile, old_string: 'true', new_string: 'false' },
    });
    assert(sub2.hookSpecificOutput?.permissionDecision === 'deny', `conflicting worker must be denied: ${JSON.stringify(sub2)}`);
    assert(sub2.hookSpecificOutput?.permissionDecisionReason?.includes('并发互斥守门'), `expected mutex reason: ${JSON.stringify(sub2)}`);
  });

  // 5. PreToolUse(Task/Agent) opus->haiku + [PRO-CONTRACT] + [ESCALATE] vs [FORCE-PRO]
  check('5. PreToolUse(Task/Agent) downgrades opus->haiku with [ESCALATE] contract, preserves [FORCE-PRO]', () => {
    runHook('pre-invocation.mjs', {
      hook_event_name: 'UserPromptSubmit',
      session_id: 'claude-sess-5',
      turn_id: 'turn-1',
      model: 'claude-sonnet-4-5',
      cwd: WORKSPACE,
      prompt: 'delegate implementation',
    });
    const taskOut = runHook('guard-subagent.mjs', {
      hook_event_name: 'PreToolUse',
      session_id: 'claude-sess-5',
      turn_id: 'turn-1',
      model: 'claude-sonnet-4-5',
      cwd: WORKSPACE,
      tool_name: 'Task',
      tool_input: { model: 'opus', prompt: 'Implement module B' },
    });
    assert(taskOut.hookSpecificOutput?.permissionDecision === 'allow', JSON.stringify(taskOut));
    assert(taskOut.hookSpecificOutput?.updatedInput?.model === 'haiku', `expected haiku: ${JSON.stringify(taskOut)}`);
    assert(taskOut.hookSpecificOutput?.updatedInput?.prompt?.includes('[PRO-CONTRACT]'), 'missing [PRO-CONTRACT]');
    assert(taskOut.hookSpecificOutput?.updatedInput?.prompt?.includes('[ESCALATE]'), 'missing [ESCALATE]');

    // User [FORCE-PRO] preserves opus
    runHook('pre-invocation.mjs', {
      hook_event_name: 'UserPromptSubmit',
      session_id: 'claude-sess-5-force',
      turn_id: 'turn-1',
      model: 'claude-sonnet-4-5',
      cwd: WORKSPACE,
      prompt: '[FORCE-PRO] handle complex architecture via Agent',
    });
    const forceOut = runHook('guard-subagent.mjs', {
      hook_event_name: 'PreToolUse',
      session_id: 'claude-sess-5-force',
      turn_id: 'turn-1',
      model: 'claude-sonnet-4-5',
      cwd: WORKSPACE,
      tool_name: 'Agent',
      tool_input: { model: 'opus', prompt: 'Deep architecture work' },
    });
    assert(forceOut.hookSpecificOutput?.updatedInput?.model === 'opus', `expected opus with [FORCE-PRO]: ${JSON.stringify(forceOut)}`);
  });

  // 6. PostToolUse(Task) routeFallback + PostToolUse(Bash) subagent failure tracking
  check('6. PostToolUse(Task) triggers routeFallback self-healing & PostToolUse(Bash) records failed child command', () => {
    runHook('pre-invocation.mjs', {
      hook_event_name: 'UserPromptSubmit',
      session_id: 'claude-sess-6',
      turn_id: 'turn-1',
      model: 'claude-sonnet-4-5',
      cwd: WORKSPACE,
      prompt: 'run worker task',
    });
    const postTask = runHook('post-tool-use.mjs', {
      hook_event_name: 'PostToolUse',
      session_id: 'claude-sess-6',
      model: 'claude-sonnet-4-5',
      cwd: WORKSPACE,
      tool_name: 'Task',
      tool_input: { model: 'haiku', prompt: 'Implement C' },
      error: 'Unknown model: haiku',
    });
    assert(postTask.hookSpecificOutput?.additionalContext?.includes('inherit'), `expected routeFallback context: ${JSON.stringify(postTask)}`);
    assert(lib.readSession('claude-sess-6').routeFallback?.active === true, 'routeFallback should be active');

    // Subsequent dispatch self-heals to inherit
    const healed = runHook('guard-subagent.mjs', {
      hook_event_name: 'PreToolUse',
      session_id: 'claude-sess-6',
      turn_id: 'turn-1',
      model: 'claude-sonnet-4-5',
      cwd: WORKSPACE,
      tool_name: 'Task',
      tool_input: { model: 'haiku', prompt: 'Retry C' },
    });
    assert(healed.hookSpecificOutput?.updatedInput?.model === 'inherit', `expected self-healed model inherit: ${JSON.stringify(healed)}`);

    // Subagent Bash admission + PostToolUse(Bash) failure tracking
    runHook('guard-command.mjs', {
      hook_event_name: 'PreToolUse',
      session_id: 'claude-sess-6',
      agent_id: 'bash-worker-1',
      model: 'claude-haiku-4-5',
      cwd: WORKSPACE,
      tool_name: 'Bash',
      tool_input: { command: 'node --test missing.test.mjs' },
    });
    runHook('post-tool-use.mjs', {
      hook_event_name: 'PostToolUse',
      session_id: 'claude-sess-6',
      agent_id: 'bash-worker-1',
      model: 'claude-haiku-4-5',
      cwd: WORKSPACE,
      tool_name: 'Bash',
      tool_input: { command: 'node --test missing.test.mjs' },
      error: 'Command failed with exit code 1',
    });
    const childState = lib.readSession('claude-sess-6:sub:bash-worker-1');
    assert(childState.consecutiveFailedCmds === 1, `expected consecutiveFailedCmds=1, got ${childState.consecutiveFailedCmds}`);
    assert(childState.subagentCommands.at(-1)?.exitOk === false, 'expected exitOk=false on recorded command');
  });
} finally {
  if (process.env.PRO_CLAUDE_DOCTOR_KEEP !== '1') {
    fs.rmSync(TMP, { recursive: true, force: true });
  }
}

const failed = checks.filter((c) => !c.ok);
console.log(JSON.stringify({
  platform: 'claude',
  level: 'L2',
  version: lib.PLUGIN_VERSION,
  status: failed.length === 0 ? 'ok' : 'failed',
  passed: checks.length - failed.length,
  failed: failed.length,
  checks,
}, null, 2));
if (failed.length > 0) process.exitCode = 1;
