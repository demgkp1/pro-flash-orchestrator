#!/usr/bin/env node
/**
 * Phase 2 targeted tests for shell bypass detection and concurrent build control:
 *   1. Main-agent shell read bypass (`cat`/`head`/`sed -n` >150 lines or quota) vs `git diff | head -n 20`
 *   2. Main-agent shell write bypass (`echo x > src/c.ts`, `sed -i`)
 *   3. Subagent shell write conflict (`sed -i` / `echo >` hitting parent `batchFileClaims`)
 *   4. Concurrent batch (`currentBatchSpawns > 1`) full build blocked vs single subagent / local test allowed
 *   5. Build lock short wait timeout (`PRO_BUILD_LOCK_WAIT_MS=150`) fast `deny` (`build-mutex-busy`)
 *   6. S1 protection on `bypass-turn.json` via `run_command`
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pfo-shell-build-'));
const WORKSPACE = path.join(TMP, 'workspace');
const STATE = path.join(TMP, 'state');
fs.mkdirSync(path.join(WORKSPACE, 'src'), { recursive: true });
fs.mkdirSync(path.join(WORKSPACE, 'scripts'), { recursive: true });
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
fs.writeFileSync(mainTranscript, JSON.stringify({ source: 'USER_EXPLICIT', content: 'implement feature' }) + '\n');

const subTranscript = path.join(TMP, 'sub.jsonl');
fs.writeFileSync(subTranscript, JSON.stringify({ source: 'SUBAGENT', content: 'worker' }) + '\n');

// Create fixture files in workspace
const bigFile = path.join(WORKSPACE, 'src', 'big.js');
fs.writeFileSync(bigFile, Array.from({ length: 200 }, (_, i) => `export const line${i + 1} = ${i + 1};`).join('\n') + '\n');

for (const name of ['r1.js', 'r2.js', 'r3.js', 'r4.js', 'w1.ts', 'w2.ts', 'c.ts', 'c2.ts', 'shared.ts']) {
  fs.writeFileSync(path.join(WORKSPACE, 'src', name), `export const file = '${name}';\nconst value = 1;\n`);
}
fs.writeFileSync(path.join(WORKSPACE, 'scripts', 'foo.mjs'), 'console.log("ok");\n');

const base = (id, extra = {}) => ({
  conversationId: id,
  transcriptPath: mainTranscript,
  workspacePaths: [WORKSPACE],
  lastUserInput: 'check files and run tests',
  ...extra,
});

const cmdPayload = (id, command, extra = {}) =>
  base(id, {
    toolCall: {
      name: 'run_command',
      args: { CommandLine: command, Cwd: WORKSPACE },
    },
    ...extra,
  });

function hook(script, payload, env = {}) {
  const result = spawnSync(process.execPath, [path.join(ROOT, 'scripts', script)], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    cwd: WORKSPACE,
    timeout: 15000,
    windowsHide: true,
    env: { ...process.env, ...env },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function loadDecisions() {
  const file = path.join(STATE, 'decisions.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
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
  await test('shell read bypass denies >150 line reads and read quota overflow, while git diff | head passes', () => {
    const convId = 'shell-read-conv';

    const catRes = hook('guard-command.mjs', cmdPayload(convId, 'cat src/big.js'));
    assert.equal(catRes.decision, 'deny');
    assert.equal(loadDecisions().at(-1)?.rule, 'shell-read-bypass');

    const headRes = hook('guard-command.mjs', cmdPayload(convId, 'head -n 200 src/big.js'));
    assert.equal(headRes.decision, 'deny');
    assert.equal(loadDecisions().at(-1)?.rule, 'shell-read-bypass');

    const sedRes = hook('guard-command.mjs', cmdPayload(convId, "sed -n '1,200p' src/big.js"));
    assert.equal(sedRes.decision, 'deny');
    assert.equal(loadDecisions().at(-1)?.rule, 'shell-read-bypass');

    // Pipe filter on git diff passes
    const gitDiffRes = hook('guard-command.mjs', cmdPayload(convId, 'git diff | head -n 20'));
    assert.equal(gitDiffRes.decision, 'allow');

    // Read quota via bounded head across 4 distinct files (limit is 3)
    assert.equal(hook('guard-command.mjs', cmdPayload(convId, 'head -n 10 src/r1.js')).decision, 'allow');
    assert.equal(hook('guard-command.mjs', cmdPayload(convId, 'head -n 10 src/r2.js')).decision, 'allow');
    assert.equal(hook('guard-command.mjs', cmdPayload(convId, 'head -n 10 src/r3.js')).decision, 'allow');
    const quotaRes = hook('guard-command.mjs', cmdPayload(convId, 'head -n 10 src/r4.js'));
    assert.equal(quotaRes.decision, 'deny');
    assert.equal(loadDecisions().at(-1)?.rule, 'shell-read-bypass');
  });

  await test('shell write bypass denies echo redirection and sed -i beyond write quota', () => {
    const convId = 'shell-write-conv';

    // Occupy the 2-file write quota first
    assert.equal(
      hook('guard-write-file.mjs', base(convId, {
        toolCall: { name: 'write_file', args: { Path: path.join(WORKSPACE, 'src', 'w1.ts') } },
      })).decision,
      'allow',
    );
    assert.equal(
      hook('guard-write-file.mjs', base(convId, {
        toolCall: { name: 'write_file', args: { Path: path.join(WORKSPACE, 'src', 'w2.ts') } },
      })).decision,
      'allow',
    );

    const echoRes = hook('guard-command.mjs', cmdPayload(convId, 'echo x > src/c.ts'));
    assert.equal(echoRes.decision, 'deny');
    assert.equal(loadDecisions().at(-1)?.rule, 'shell-write-bypass');

    const sedRes = hook('guard-command.mjs', cmdPayload(convId, "sed -i 's/value/val/' src/c2.ts"));
    assert.equal(sedRes.decision, 'deny');
    assert.equal(loadDecisions().at(-1)?.rule, 'shell-write-bypass');
  });

  await test('subagent shell write triggers parent batchFileClaims conflict (shell-write-conflict)', () => {
    const parentId = 'parent-shell-conflict';
    const subA = 'sub-a-conflict';
    const subB = 'sub-b-conflict';

    // Dispatch two workers so parent session exists with currentBatchSpawns = 2
    assert.equal(
      hook('guard-subagent.mjs', base(parentId, {
        toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Model: 'inherit', Prompt: 'edit shared.ts' } },
      })).decision,
      'allow',
    );
    assert.equal(
      hook('guard-subagent.mjs', base(parentId, {
        toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Model: 'inherit', Prompt: 'edit other.ts' } },
      })).decision,
      'allow',
    );

    // Subagent A claims src/shared.ts
    assert.equal(
      hook('guard-write-file.mjs', base(subA, {
        parentConversationId: parentId,
        transcriptPath: subTranscript,
        toolCall: { name: 'write_file', args: { Path: path.join(WORKSPACE, 'src', 'shared.ts') } },
      })).decision,
      'allow',
    );

    // Subagent B tries shell writes to src/shared.ts -> shell-write-conflict
    const sedConflict = hook('guard-command.mjs', cmdPayload(subB, "sed -i 's/1/2/' src/shared.ts", {
      parentConversationId: parentId,
      transcriptPath: subTranscript,
    }));
    assert.equal(sedConflict.decision, 'deny');
    assert.equal(loadDecisions().at(-1)?.rule, 'shell-write-conflict');

    const redirConflict = hook('guard-command.mjs', cmdPayload(subB, 'echo x > src/shared.ts', {
      parentConversationId: parentId,
      transcriptPath: subTranscript,
    }));
    assert.equal(redirConflict.decision, 'deny');
    assert.equal(loadDecisions().at(-1)?.rule, 'shell-write-conflict');
  });

  await test('concurrent batch blocks full builds while allowing local test scripts and single-subagent builds', () => {
    const parentConcurrent = 'parent-concurrent-build';
    const subConcurrent = 'sub-concurrent-build';
    updateSession(parentConcurrent, (s) => {
      s.currentBatchSpawns = 2;
      return s;
    });

    for (const fullCmd of ['npm run build', 'gradle build', 'cargo test']) {
      const res = hook('guard-command.mjs', cmdPayload(subConcurrent, fullCmd, {
        parentConversationId: parentConcurrent,
        transcriptPath: subTranscript,
      }));
      assert.equal(res.decision, 'deny', `Expected deny for concurrent ${fullCmd}`);
      assert.equal(loadDecisions().at(-1)?.rule, 'concurrent-full-build');
    }

    const localTestRes = hook('guard-command.mjs', cmdPayload(subConcurrent, 'node scripts/foo.mjs', {
      parentConversationId: parentConcurrent,
      transcriptPath: subTranscript,
    }));
    assert.equal(localTestRes.decision, 'allow');

    // Single subagent batch (currentBatchSpawns = 1) allows full build
    const parentSingle = 'parent-single-build';
    const subSingle = 'sub-single-build';
    updateSession(parentSingle, (s) => {
      s.currentBatchSpawns = 1;
      return s;
    });
    const singleBuildRes = hook('guard-command.mjs', cmdPayload(subSingle, 'npm run build', {
      parentConversationId: parentSingle,
      transcriptPath: subTranscript,
    }));
    assert.equal(singleBuildRes.decision, 'allow');
  });

  await test('scoped build fails fast with build-mutex-busy when live process holds build.lock', () => {
    const parentId = 'parent-build-mutex';
    const subId = 'sub-build-mutex';
    updateSession(parentId, (s) => {
      s.currentBatchSpawns = 2;
      return s;
    });

    const lockPath = path.join(STATE, 'build.lock');
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    try {
      assert(holder.pid > 0, 'Expected live holder pid');
      fs.writeFileSync(
        lockPath,
        JSON.stringify({ pid: holder.pid, convId: 'other-sub', toolCallId: 'tc-busy', ts: Date.now() }),
      );

      const t0 = Date.now();
      const res = hook(
        'guard-command.mjs',
        cmdPayload(subId, 'cargo test --test foo', {
          parentConversationId: parentId,
          transcriptPath: subTranscript,
          toolCall: { id: 'tc-waiter', name: 'run_command', args: { CommandLine: 'cargo test --test foo', Cwd: WORKSPACE } },
        }),
        { PRO_BUILD_LOCK_WAIT_MS: '150' },
      );
      const elapsed = Date.now() - t0;
      assert.equal(res.decision, 'deny');
      assert.equal(loadDecisions().at(-1)?.rule, 'build-mutex-busy');
      assert(elapsed < 3000, `Expected fast fail-closed wait timeout, took ${elapsed}ms`);
    } finally {
      try {
        holder.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      try {
        if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath);
      } catch {
        /* ignore */
      }
    }
  });

  await test('S1 protects bypass-turn.json from run_command writes', () => {
    const convId = 's1-bypass-turn';
    const targetBypass = path.join(STATE, 'bypass-turn.json');
    const res1 = hook('guard-command.mjs', cmdPayload(convId, `echo '{"turn":1}' > "${targetBypass}"`));
    assert.equal(res1.decision, 'deny');
    assert.equal(loadDecisions().at(-1)?.rule, 'bypass-turn-json');

    const res2 = hook('guard-command.mjs', cmdPayload(convId, 'cat <<EOF > .state/bypass-turn.json\n{}\nEOF'));
    assert.equal(res2.decision, 'deny');
    assert.equal(loadDecisions().at(-1)?.rule, 'bypass-turn-json');

    // Verify session state can still be read cleanly without corruption
    assert.ok(readSession(convId));
  });
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\nSummary: ${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.error('Failed tests:', failures.join(', '));
  process.exit(1);
}
