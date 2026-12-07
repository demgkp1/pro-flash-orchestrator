#!/usr/bin/env node
/**
 * Phase 2 targeted tests for PostToolUse self-healing, build lock release, and [ESCALATE] flows:
 *   1. Model alias error in post-tool-use -> routeFallback persisted, AGY `{}` output, guard-subagent downgrades to `inherit`
 *   2. Non-routing errors (`rate limit / 429`, `canceled`) do NOT trigger routeFallback
 *   3. post-tool-use releases matching `toolCallId` build.lock (and ignores non-matching locks)
 *   4. Two consecutive subagent command failures -> `exitOk: false`, `suggestEscalate: true`, pre-invocation injects `[ESCALATE]`
 *   5. Thrash circuit breaker (3rd identical command) -> deny message contains `[ESCALATE]`
 *   6. `guard-subagent.mjs` `self` contract includes `[ESCALATE]` and `[SHARED-BRIEF]`
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pfo-post-escalate-'));
const WORKSPACE = path.join(TMP, 'workspace');
const STATE = path.join(TMP, 'state');
fs.mkdirSync(WORKSPACE, { recursive: true });
fs.mkdirSync(STATE, { recursive: true });

for (const key of [
  'PRO_TEST',
  'ARGON_TEST',
  'PRO_HARNESS',
  'PRO_WORKER_MODEL',
  'PRO_RESEARCH_MODEL',
  'PRO_SELF_MODEL',
  'PRO_NATIVE_ORCHESTRATOR',
  'PRO_ORCHESTRATOR_MODE',
  'PRO_TASK_TIER',
]) {
  process.env[key] = '';
}
process.env.PRO_STATE_DIR = STATE;
process.env.PRO_MODE = 'enforce';
process.env.CODEX_HOME = path.join(TMP, 'codex-home');

const { readSession, updateSession } = await import('./lib.mjs');

const mainTranscript = path.join(TMP, 'main.jsonl');
fs.writeFileSync(mainTranscript, JSON.stringify({ source: 'USER_EXPLICIT', content: 'run work' }) + '\n');

const subTranscript = path.join(TMP, 'sub.jsonl');
fs.writeFileSync(subTranscript, JSON.stringify({ source: 'SUBAGENT', content: 'worker' }) + '\n');

const base = (id, extra = {}) => ({
  conversationId: id,
  transcriptPath: mainTranscript,
  workspacePaths: [WORKSPACE],
  lastUserInput: 'dispatch and verify',
  ...extra,
});

function hook(script, payload, env = {}) {
  const result = spawnSync(process.execPath, [path.join(ROOT, 'scripts', script)], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    cwd: ROOT,
    timeout: 15000,
    windowsHide: true,
    env: { ...process.env, ...env },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

let passed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('PASS ' + name);
  } catch (error) {
    failures.push(name);
    console.error('FAIL ' + name + ': ' + error.stack);
  }
}

try {
  await test('post-tool-use persists routeFallback on invalid model alias, outputs {}, and guard-subagent downgrades to inherit', () => {
    const convId = 'route-fallback-conv';
    const postOut = hook('post-tool-use.mjs', base(convId, {
      toolCall: {
        id: 'tc-spawn-1',
        name: 'invoke_subagent',
        args: { TypeName: 'self', Model: 'flash', Prompt: 'implement module' },
      },
      error: 'Invalid model alias: flash',
    }));

    assert.deepEqual(postOut, {}, 'AGY post-tool-use output must strictly be {}');
    assert.equal(Object.prototype.hasOwnProperty.call(postOut, 'overwriteResult'), false);

    const sess = readSession(convId);
    assert(sess.routeFallback && sess.routeFallback.active === true, 'Expected session.routeFallback.active === true');
    assert.equal(sess.routeFallback.from, 'flash');
    assert.equal(sess.routeFallback.to, 'inherit');

    const statusFile = path.join(STATE, 'runtime-status.json');
    assert(fs.existsSync(statusFile), 'Expected runtime-status.json to be written');
    const runtimeStatus = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
    assert(runtimeStatus.routeFallback && runtimeStatus.routeFallback.active === true);
    assert.equal(runtimeStatus.routeFallback.from, 'flash');
    assert.equal(runtimeStatus.routeFallback.to, 'inherit');

    // Subsequent dispatch on same conversation downgrades to inherit
    const subOut = hook('guard-subagent.mjs', base(convId, {
      modelName: 'gemini-4-neon-high',
      toolCall: {
        name: 'invoke_subagent',
        args: { TypeName: 'self', Model: 'flash', Prompt: 'retry module' },
      },
    }));
    assert.equal(subOut.decision, 'allow');
    assert.equal(subOut.overwrite?.Model, 'inherit');
  });

  await test('rate limit (429) and user cancellation do NOT trigger routeFallback', () => {
    const convRate = 'rate-limit-conv';
    const outRate = hook('post-tool-use.mjs', base(convRate, {
      toolCall: {
        name: 'invoke_subagent',
        args: { TypeName: 'self', Model: 'flash', Prompt: 'task' },
      },
      error: 'rate limit exceeded (429)',
    }));
    assert.deepEqual(outRate, {});
    assert.equal(readSession(convRate).routeFallback, null);

    const convCancel = 'cancel-conv';
    const outCancel = hook('post-tool-use.mjs', base(convCancel, {
      toolCall: {
        name: 'invoke_subagent',
        args: { TypeName: 'self', Model: 'flash', Prompt: 'task' },
      },
      error: 'Request canceled by user',
    }));
    assert.deepEqual(outCancel, {});
    assert.equal(readSession(convCancel).routeFallback, null);
  });

  await test('post-tool-use releases build.lock matching toolCallId and leaves non-matching locks intact', () => {
    const lockPath = path.join(STATE, 'build.lock');
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, convId: 'lock-owner', toolCallId: 'tc-match-123', ts: Date.now() }),
    );

    // Non-matching call must not unlink
    const nonMatch = hook('post-tool-use.mjs', base('other-conv', {
      transcriptPath: subTranscript,
      parentConversationId: 'parent-lock',
      toolCall: {
        id: 'tc-other-999',
        name: 'run_command',
        args: { CommandLine: 'go test ./...' },
      },
    }));
    assert.deepEqual(nonMatch, {});
    assert(fs.existsSync(lockPath), 'Non-matching toolCallId must not release build.lock');

    // Matching toolCallId releases build.lock
    const matchOut = hook('post-tool-use.mjs', base('another-conv', {
      transcriptPath: subTranscript,
      parentConversationId: 'parent-lock',
      toolCall: {
        id: 'tc-match-123',
        name: 'run_command',
        args: { CommandLine: 'go test ./...' },
      },
    }));
    assert.deepEqual(matchOut, {});
    assert(!fs.existsSync(lockPath), 'Matching toolCallId must release build.lock');
  });

  await test('two consecutive subagent command failures set exitOk:false, suggestEscalate:true, and pre-invocation injects [ESCALATE]', () => {
    const parentId = 'parent-escalate-conv';
    const subId = 'sub-escalate-conv';
    updateSession(parentId, (s) => {
      s.currentBatchSpawns = 1;
      return s;
    });

    const cmd1 = 'node scripts/check-a.mjs';
    const cmd2 = 'node scripts/check-b.mjs';

    // 1st command admitted then failed
    assert.equal(
      hook('guard-command.mjs', base(subId, {
        parentConversationId: parentId,
        transcriptPath: subTranscript,
        toolCall: { id: 'tc-1', name: 'run_command', args: { CommandLine: cmd1, Cwd: WORKSPACE } },
      })).decision,
      'allow',
    );
    assert.deepEqual(
      hook('post-tool-use.mjs', base(subId, {
        parentConversationId: parentId,
        transcriptPath: subTranscript,
        toolCall: { id: 'tc-1', name: 'run_command', args: { CommandLine: cmd1, Cwd: WORKSPACE } },
        error: 'Command failed with exit code 1',
      })),
      {},
    );
    assert.equal(readSession(subId).suggestEscalate, false);

    // 2nd command admitted then failed
    assert.equal(
      hook('guard-command.mjs', base(subId, {
        parentConversationId: parentId,
        transcriptPath: subTranscript,
        toolCall: { id: 'tc-2', name: 'run_command', args: { CommandLine: cmd2, Cwd: WORKSPACE } },
      })).decision,
      'allow',
    );
    assert.deepEqual(
      hook('post-tool-use.mjs', base(subId, {
        parentConversationId: parentId,
        transcriptPath: subTranscript,
        toolCall: { id: 'tc-2', name: 'run_command', args: { CommandLine: cmd2, Cwd: WORKSPACE } },
        error: 'Command failed with exit code 1',
      })),
      {},
    );

    const childAfter = readSession(subId);
    assert.equal(childAfter.suggestEscalate, true);
    assert.equal(childAfter.subagentCommands.at(-1)?.exitOk, false);
    assert.equal(childAfter.subagentCommands.at(-2)?.exitOk, false);

    const parentAfter = readSession(parentId);
    assert.equal(parentAfter.subagentCommands.at(-1)?.exitOk, false);

    // pre-invocation injects [ESCALATE] ephemeralMessage to the subagent
    const preOut = hook('pre-invocation.mjs', base(subId, {
      parentConversationId: parentId,
      transcriptPath: subTranscript,
      invocationNum: 3,
    }));
    const msg = preOut.injectSteps?.[0]?.ephemeralMessage || '';
    assert(msg.includes('[ESCALATE]'), `Expected [ESCALATE] in pre-invocation nudge, got: ${msg}`);
    assert.equal(readSession(subId).suggestEscalate, false, 'suggestEscalate should reset after injection');
  });

  await test('thrash circuit breaker denies 3rd identical command with [ESCALATE] guidance', () => {
    const parentId = 'parent-thrash-conv';
    const subId = 'sub-thrash-conv';
    const cmd = 'node scripts/flaky.mjs';

    for (let i = 0; i < 2; i++) {
      const res = hook('guard-command.mjs', base(subId, {
        parentConversationId: parentId,
        transcriptPath: subTranscript,
        toolCall: { name: 'run_command', args: { CommandLine: cmd, Cwd: WORKSPACE } },
      }));
      assert.equal(res.decision, 'allow');
    }

    const third = hook('guard-command.mjs', base(subId, {
      parentConversationId: parentId,
      transcriptPath: subTranscript,
      toolCall: { name: 'run_command', args: { CommandLine: cmd, Cwd: WORKSPACE } },
    }));
    assert.equal(third.decision, 'deny');
    assert(String(third.reason || '').includes('[ESCALATE]'), 'Thrash deny reason must include [ESCALATE]');
  });

  await test('guard-subagent self contract includes [ESCALATE] and [SHARED-BRIEF]', () => {
    const convId = 'self-contract-conv';
    const out = hook('guard-subagent.mjs', base(convId, {
      toolCall: {
        name: 'invoke_subagent',
        args: { TypeName: 'self', Model: 'inherit', Prompt: 'implement feature B' },
      },
    }));
    assert.equal(out.decision, 'allow');
    const prompt = out.overwrite?.Prompt || '';
    assert(prompt.includes('[ESCALATE]'), 'self contract must include [ESCALATE]');
    assert(prompt.includes('[SHARED-BRIEF]'), 'self contract must include [SHARED-BRIEF]');
  });
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\nSummary: ${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.error('Failed tests:', failures.join(', '));
  process.exit(1);
}
