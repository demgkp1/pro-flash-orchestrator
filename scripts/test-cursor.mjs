#!/usr/bin/env node
/**
 * Cursor adapter tests (v0.9.0 design §7): install dry-run + real install
 * into an isolated CURSOR_HOME, doctor, hook-event routing through
 * cursor-hook.mjs, and the L1 guard smoke tests (shell gate, fan-out cap,
 * oversized-read deny — only the surfaces Cursor can actually intercept).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pfo-cursor-tests-'));
const CURSOR_HOME = path.join(TMP, 'cursor-home');
const WORKSPACE = path.join(TMP, 'workspace');
fs.mkdirSync(CURSOR_HOME, { recursive: true });
fs.mkdirSync(WORKSPACE, { recursive: true });

process.env.CURSOR_HOME = CURSOR_HOME;
const ENV = {
  ...process.env,
  CURSOR_HOME,
  PRO_MODE: 'enforce',
};
delete ENV.PRO_STATE_DIR;
delete ENV.PLUGIN_DATA;
delete ENV.PRO_HARNESS;

function run(script, payload, env = ENV) {
  const out = spawnSync(process.execPath, [path.join(ROOT, script)], {
    input: payload === undefined ? '' : JSON.stringify(payload),
    encoding: 'utf8', timeout: 30000, windowsHide: true, env,
  });
  assert.ifError(out.error);
  assert.equal(out.status, 0, `${script}: ${out.stderr}`);
  return out.stdout.trim() ? JSON.parse(out.stdout) : {};
}

function runRaw(script, inputText, env = ENV, args = []) {
  const out = spawnSync(process.execPath, [path.join(ROOT, script), ...args], {
    input: inputText,
    encoding: 'utf8', timeout: 30000, windowsHide: true, env,
  });
  assert.ifError(out.error);
  assert.equal(out.status, 0, `${script}: ${out.stderr}`);
  assert.ok(out.stdout.trim(), `${script}: expected non-empty JSON stdout`);
  return JSON.parse(out.stdout);
}

const base = (event, extra = {}) => ({
  hook_event_name: event,
  conversation_id: 'conv-cursor-1',
  generation_id: 'gen-1',
  model: 'claude-sonnet-4',
  cursor_version: '2.1',
  workspace_roots: [WORKSPACE],
  transcript_path: null,
  ...extra,
});

let passed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed += 1; console.log('PASS ' + name); }
  catch (error) { failures.push(name); console.error('FAIL ' + name + ': ' + error.stack); }
}

/* ------------------------------------------------------------ install */
await test('install dry-run writes nothing', async () => {
  const { installCursor } = await import('../adapters/cursor/install.mjs');
  const result = await installCursor({ dryRun: true });
  assert.equal(result.platform, 'cursor');
  assert.equal(fs.existsSync(path.join(CURSOR_HOME, 'hooks.json')), false);
});

await test('install merges hooks, preserves foreign entries, installs rules + agents', async () => {
  const foreign = { version: 1, hooks: { afterFileEdit: [{ command: './hooks/format.sh' }] } };
  fs.writeFileSync(path.join(CURSOR_HOME, 'hooks.json'), JSON.stringify(foreign, null, 2));
  const { installCursor } = await import('../adapters/cursor/install.mjs');
  const result = await installCursor({});
  assert.equal(result.action, 'install');
  const hooks = JSON.parse(fs.readFileSync(path.join(CURSOR_HOME, 'hooks.json'), 'utf8'));
  const all = JSON.stringify(hooks);
  assert.ok(all.includes('cursor-hook.mjs'), 'cursor hook registered');
  assert.ok(all.includes('./hooks/format.sh'), 'foreign hook preserved');
  assert.ok(hooks.hooks.beforeShellExecution.some((e) => e.command.includes('cursor-hook.mjs')));
  assert.ok(fs.existsSync(path.join(CURSOR_HOME, 'rules', 'pro-flash-orchestrator.mdc')));
  assert.ok(fs.existsSync(path.join(CURSOR_HOME, 'agents', 'flash-research.md')));
  assert.ok(fs.existsSync(path.join(CURSOR_HOME, 'agents', 'flash-worker.md')));
  assert.ok(fs.existsSync(path.join(result.installDir, 'scripts', 'cursor-hook.mjs')), 'runtime installed');
});

await test('runtime manifest includes the cursor adapter set only for cursor/all', async () => {
  const { runtimeEntries } = await import('./runtime-files.mjs');
  const cursorFiles = runtimeEntries({ platform: 'cursor' }).map((e) => e.to);
  assert.ok(cursorFiles.includes('scripts/cursor-hook.mjs'));
  assert.ok(cursorFiles.includes('adapters/cursor/rules/pro-flash-orchestrator.mdc'));
  assert.ok(!cursorFiles.includes('hooks/codex-hooks.json'));
  const agyFiles = runtimeEntries({ platform: 'antigravity' }).map((e) => e.to);
  assert.ok(!agyFiles.includes('scripts/cursor-hook.mjs'));
});

await test('doctor passes after install', () => {
  const out = run('adapters/cursor/doctor.mjs', undefined);
  assert.equal(out.status, 'ok', JSON.stringify(out.checks));
  assert.equal(out.level, 'L1');
});

/* --------------------------------------------------------- hook events */
await test('sessionStart injects the L1 status card', () => {
  const out = run('scripts/cursor-hook.mjs', base('sessionStart', { session_id: 'conv-cursor-1' }));
  assert.ok(out.additional_context.includes('L1'));
  assert.ok(out.additional_context.includes('Pro-Flash Orchestrator'));
});

await test('beforeSubmitPrompt never blocks and runs turn bookkeeping', () => {
  const out = run('scripts/cursor-hook.mjs', base('beforeSubmitPrompt', { prompt: 'fix the parser bug in src/a.js' }));
  assert.equal(out.continue, true);
});

await test('shell gate denies mode.json writes and allows benign commands', () => {
  const denied = run('scripts/cursor-hook.mjs', base('beforeShellExecution', { command: "echo '{}' > mode.json", cwd: WORKSPACE }));
  assert.equal(denied.permission, 'deny');
  const allowed = run('scripts/cursor-hook.mjs', base('beforeShellExecution', { command: 'git status --short', cwd: WORKSPACE }));
  assert.equal(allowed.permission, 'allow');
});

await test('oversized read is denied via beforeReadFile, small read allowed', () => {
  const big = path.join(WORKSPACE, 'big.js');
  fs.writeFileSync(big, '// fixture\n'.repeat(900));
  const small = path.join(WORKSPACE, 'small.js');
  fs.writeFileSync(small, 'const a = 1;\n');
  const denied = run('scripts/cursor-hook.mjs', base('beforeReadFile', { file_path: big, content: '' }));
  assert.equal(denied.permission, 'deny');
  const allowed = run('scripts/cursor-hook.mjs', base('beforeReadFile', { file_path: small, content: 'const a = 1;\n' }));
  assert.equal(allowed.permission, 'allow');
});

await test('fan-out cap: the 6th subagentStart in one generation is denied', () => {
  // Resolve an M tier for this conversation first (fan-out 5); a one-file
  // prompt would legitimately resolve to S with a fan-out cap of 2.
  const promptOut = run('scripts/cursor-hook.mjs', base('beforeSubmitPrompt', {
    conversation_id: 'conv-fanout', prompt: 'implement the feature',
  }));
  assert.equal(promptOut.continue, true);
  const payload = (i) => base('subagentStart', {
    conversation_id: 'conv-fanout',
    subagent_id: 'sub-' + i, subagent_type: 'generalPurpose',
    task: 'bounded work ' + i, parent_conversation_id: 'conv-fanout',
    subagent_model: 'inherit',
  });
  for (let i = 1; i <= 5; i += 1) {
    assert.equal(run('scripts/cursor-hook.mjs', payload(i)).permission, 'allow', 'spawn ' + i);
  }
  assert.equal(run('scripts/cursor-hook.mjs', payload(6)).permission, 'deny');
});

await test('afterFileEdit records observed edits for audit accounting', () => {
  const target = path.join(WORKSPACE, 'small.js');
  const out = run('scripts/cursor-hook.mjs', base('afterFileEdit', {
    file_path: target, edits: [{ old_string: 'a', new_string: 'b' }],
  }));
  assert.deepEqual(out, {});
  const stateFile = path.join(CURSOR_HOME, 'plugin-data', 'pro-flash-orchestrator', 'sessions', 'conv-cursor-1.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.ok(Array.isArray(state.observedEdits) && state.observedEdits.includes(target));
});

await test('preToolUse passes through unknown tools and MCP observe allows', () => {
  const out = run('scripts/cursor-hook.mjs', base('preToolUse', { tool_name: 'WebSearch', tool_input: { query: 'x' } }));
  assert.equal(out.permission, 'allow');
  const mcp = run('scripts/cursor-hook.mjs', base('beforeMCPExecution', { tool_name: 'search', tool_input: '{}' }));
  assert.equal(mcp.permission, 'allow');
});

const readSession = (convId) => JSON.parse(fs.readFileSync(
  path.join(CURSOR_HOME, 'plugin-data', 'pro-flash-orchestrator', 'sessions', `${convId}.json`), 'utf8'));

await test('preToolUse(Read) soft-slices large files and beforeReadFile consumes token without double-counting', () => {
  const conv = 'conv-read-slice';
  assert.equal(run('scripts/cursor-hook.mjs', base('beforeSubmitPrompt', {
    conversation_id: conv, prompt: 'implement the feature',
  })).continue, true);

  const softA = path.join(WORKSPACE, 'soft-a.js');
  const softB = path.join(WORKSPACE, 'soft-b.js');
  fs.writeFileSync(softA, '// line\n'.repeat(500));
  fs.writeFileSync(softB, '// line\n'.repeat(500));

  const outA = run('scripts/cursor-hook.mjs', base('preToolUse', {
    conversation_id: conv, tool_name: 'Read', tool_input: { file_path: softA },
  }));
  assert.equal(outA.permission, 'allow');
  assert.equal(outA.updated_input?.offset, 1);
  assert.equal(outA.updated_input?.limit, 150);
  assert.equal(readSession(conv).readsSinceDispatch.length, 1);
  assert.equal(readSession(conv).pendingCursorReads.length, 1);

  assert.equal(run('scripts/cursor-hook.mjs', base('beforeReadFile', {
    conversation_id: conv, file_path: softA, content: '',
  })).permission, 'allow');
  assert.equal(readSession(conv).readsSinceDispatch.length, 1);
  assert.equal(readSession(conv).pendingCursorReads.length, 0);

  const outB = run('scripts/cursor-hook.mjs', base('preToolUse', {
    conversation_id: conv, tool_name: 'Read', tool_input: { file_path: softB, start_line: 10, end_line: 300 },
  }));
  assert.equal(outB.permission, 'allow');
  assert.equal(outB.updated_input?.start_line, 10);
  assert.equal(outB.updated_input?.end_line, 159);
  assert.equal(readSession(conv).readsSinceDispatch.length, 2);
  assert.equal(readSession(conv).pendingCursorReads.length, 1);

  assert.equal(run('scripts/cursor-hook.mjs', base('beforeReadFile', {
    conversation_id: conv, file_path: softB, content: '',
  })).permission, 'allow');
  assert.equal(readSession(conv).readsSinceDispatch.length, 2);
  assert.equal(readSession(conv).pendingCursorReads.length, 0);
});

await test('preToolUse(Read) sliced read in audit phase consumes auditSliceQuota once and skips regular quota', () => {
  const conv = 'conv-audit-slice';
  assert.equal(run('scripts/cursor-hook.mjs', base('beforeSubmitPrompt', {
    conversation_id: conv, prompt: 'implement the feature',
  })).continue, true);

  assert.equal(run('scripts/cursor-hook.mjs', base('preToolUse', {
    conversation_id: conv,
    tool_name: 'Task',
    tool_input: { subagent_type: 'generalPurpose', prompt: 'implement module A' },
  })).permission, 'allow');
  assert.equal(run('scripts/cursor-hook.mjs', base('subagentStart', {
    conversation_id: conv,
    parent_conversation_id: conv,
    subagent_id: 'sub-audit-1',
    subagent_type: 'generalPurpose',
    task: 'implement module A',
    subagent_model: 'inherit',
  })).permission, 'allow');
  assert.equal(readSession(conv).auditSliceQuota, 2);

  const big = path.join(WORKSPACE, 'big.js');
  const readOut = run('scripts/cursor-hook.mjs', base('preToolUse', {
    conversation_id: conv,
    tool_name: 'Read',
    tool_input: { file_path: big, start_line: 1, end_line: 40 },
  }));
  assert.equal(readOut.permission, 'allow');
  assert.equal(readSession(conv).auditSliceQuota, 1);
  assert.equal(readSession(conv).readsSinceDispatch.length, 0);
  assert.equal(readSession(conv).pendingCursorReads.length, 1);

  // Follow-up beforeReadFile consumes token (does not deny oversized big.js or decrement auditSliceQuota again)
  assert.equal(run('scripts/cursor-hook.mjs', base('beforeReadFile', {
    conversation_id: conv, file_path: big, content: '',
  })).permission, 'allow');
  assert.equal(readSession(conv).auditSliceQuota, 1);
  assert.equal(readSession(conv).readsSinceDispatch.length, 0);
  assert.equal(readSession(conv).pendingCursorReads.length, 0);
});

await test('preToolUse(Task) + subagentStart pair counts currentBatchSpawns once', () => {
  const conv = 'conv-spawn-dedup';
  assert.equal(run('scripts/cursor-hook.mjs', base('beforeSubmitPrompt', {
    conversation_id: conv, prompt: 'implement the feature',
  })).continue, true);

  for (let i = 1; i <= 5; i += 1) {
    assert.equal(run('scripts/cursor-hook.mjs', base('preToolUse', {
      conversation_id: conv,
      tool_name: 'Task',
      tool_input: { subagent_type: 'generalPurpose', prompt: 'bounded work ' + i },
    })).permission, 'allow', 'preToolUse spawn ' + i);
    assert.equal(readSession(conv).currentBatchSpawns, i);
    assert.equal(readSession(conv).pendingCursorSubagents.length, 1);

    assert.equal(run('scripts/cursor-hook.mjs', base('subagentStart', {
      conversation_id: conv,
      parent_conversation_id: conv,
      subagent_id: 'sub-' + i,
      subagent_type: 'generalPurpose',
      task: 'bounded work ' + i,
      subagent_model: 'inherit',
    })).permission, 'allow', 'subagentStart ' + i);
    assert.equal(readSession(conv).currentBatchSpawns, i);
    assert.equal(readSession(conv).pendingCursorSubagents.length, 0);
  }

  assert.equal(run('scripts/cursor-hook.mjs', base('preToolUse', {
    conversation_id: conv,
    tool_name: 'Task',
    tool_input: { subagent_type: 'generalPurpose', prompt: 'overflow' },
  })).permission, 'deny');
});

await test('preToolUse(Shell) + beforeShellExecution records subagent command once', () => {
  const conv = 'conv-shell-dedup';
  for (let i = 1; i <= 2; i += 1) {
    assert.equal(run('scripts/cursor-hook.mjs', base('preToolUse', {
      conversation_id: conv,
      prompt: '[FLASH-WORKER] run local tests',
      tool_name: 'Shell',
      tool_input: { command: 'node -v' },
    })).permission, 'allow', 'preToolUse shell ' + i);
    assert.equal(readSession(conv).subagentCommands.length, i);
    assert.equal(readSession(conv).pendingCursorShells.length, 1);

    assert.equal(run('scripts/cursor-hook.mjs', base('beforeShellExecution', {
      conversation_id: conv,
      prompt: '[FLASH-WORKER] run local tests',
      command: 'node -v',
      cwd: WORKSPACE,
    })).permission, 'allow', 'beforeShellExecution ' + i);
    assert.equal(readSession(conv).subagentCommands.length, i);
    assert.equal(readSession(conv).pendingCursorShells.length, 0);
  }

  assert.equal(run('scripts/cursor-hook.mjs', base('preToolUse', {
    conversation_id: conv,
    prompt: '[FLASH-WORKER] run local tests',
    tool_name: 'Shell',
    tool_input: { command: 'node -v' },
  })).permission, 'deny');
});

await test('Cursor subagent write is exempt from parent-unresolved deny', () => {
  const conv = 'conv-sub-write';
  const out = run('scripts/cursor-hook.mjs', base('preToolUse', {
    conversation_id: conv,
    prompt: '[FLASH-WORKER] edit target file',
    tool_name: 'Write',
    tool_input: { file_path: path.join(WORKSPACE, 'worker-out.js') },
  }));
  assert.equal(out.permission, 'allow');
});

await test('null stdin, empty stdin, and invalid JSON fail open with valid JSON and exit 0', () => {
  assert.deepEqual(runRaw('scripts/cursor-hook.mjs', 'null'), { permission: 'allow' });
  assert.deepEqual(runRaw('scripts/cursor-hook.mjs', ''), { permission: 'allow' });
  assert.deepEqual(runRaw('scripts/cursor-hook.mjs', '{not-json'), { permission: 'allow' });
  assert.deepEqual(
    runRaw('scripts/cursor-hook.mjs', '', ENV, ['--event', 'beforeSubmitPrompt']),
    { continue: true },
  );
  assert.deepEqual(
    runRaw('scripts/cursor-hook.mjs', 'null', { ...ENV, CURSOR_HOOK_EVENT: 'sessionStart' }),
    {},
  );
});

await test('preToolUse(Task) never injects model:"flash" into updated_input', () => {
  const conv = 'conv-task-no-model';
  assert.equal(run('scripts/cursor-hook.mjs', base('beforeSubmitPrompt', {
    conversation_id: conv, prompt: 'implement the feature',
  })).continue, true);

  const withContractRewrite = run('scripts/cursor-hook.mjs', base('preToolUse', {
    conversation_id: conv,
    tool_name: 'Task',
    tool_input: { subagent_type: 'generalPurpose', prompt: 'implement module B', model: 'claude-sonnet-4' },
  }));
  assert.equal(withContractRewrite.permission, 'allow');
  assert.equal(withContractRewrite.updated_input?.model, 'claude-sonnet-4');
  assert.ok(String(withContractRewrite.updated_input?.prompt || '').includes('[PRO-CONTRACT]'));

  const alreadyContracted = run('scripts/cursor-hook.mjs', base('preToolUse', {
    conversation_id: conv,
    tool_name: 'Task',
    tool_input: {
      subagent_type: 'generalPurpose',
      prompt: `[FLASH-WORKER] bounded task\n\n[PRO-CONTRACT] done\n[PRO-PARENT:${conv}]`,
      model: 'claude-sonnet-4',
    },
  }));
  assert.equal(alreadyContracted.permission, 'allow');
  assert.equal(alreadyContracted.updated_input, undefined);
});

await test('deny responses from beforeReadFile and subagentStart include agent_message', () => {
  const big = path.join(WORKSPACE, 'big.js');
  const readDenied = run('scripts/cursor-hook.mjs', base('beforeReadFile', {
    conversation_id: 'conv-deny-msg', file_path: big, content: '',
  }));
  assert.equal(readDenied.permission, 'deny');
  assert.ok(readDenied.user_message);
  assert.equal(readDenied.agent_message, readDenied.user_message);

  const conv = 'conv-subagent-deny-msg';
  assert.equal(run('scripts/cursor-hook.mjs', base('beforeSubmitPrompt', {
    conversation_id: conv, prompt: 'implement the feature',
  })).continue, true);
  const subPayload = (i) => base('subagentStart', {
    conversation_id: conv,
    parent_conversation_id: conv,
    subagent_id: 'sub-msg-' + i,
    subagent_type: 'generalPurpose',
    task: 'work ' + i,
    subagent_model: 'inherit',
  });
  for (let i = 1; i <= 5; i += 1) {
    assert.equal(run('scripts/cursor-hook.mjs', subPayload(i)).permission, 'allow');
  }
  const subDenied = run('scripts/cursor-hook.mjs', subPayload(6));
  assert.equal(subDenied.permission, 'deny');
  assert.ok(subDenied.user_message);
  assert.equal(subDenied.agent_message, subDenied.user_message);
});

await test('missing generation_id never cross-consumes tokens and beforeReadFile binds to path', () => {
  const convA = 'conv-missing-gen-a';
  assert.equal(run('scripts/cursor-hook.mjs', base('beforeSubmitPrompt', {
    conversation_id: convA, prompt: 'implement the feature',
  })).continue, true);

  // preToolUse without generation_id must not record or match subagentStart without generation_id
  assert.equal(run('scripts/cursor-hook.mjs', base('preToolUse', {
    conversation_id: convA,
    generation_id: undefined,
    tool_name: 'Task',
    tool_input: { subagent_type: 'generalPurpose', prompt: 'bounded task B' },
  })).permission, 'allow');
  assert.equal((readSession(convA).pendingCursorSubagents || []).length, 0);
  assert.equal(readSession(convA).currentBatchSpawns, 1);

  assert.equal(run('scripts/cursor-hook.mjs', base('subagentStart', {
    conversation_id: convA,
    parent_conversation_id: convA,
    generation_id: '',
    subagent_id: 'sub-no-gen-1',
    subagent_type: 'generalPurpose',
    task: 'bounded task B',
    subagent_model: 'inherit',
  })).permission, 'allow');
  assert.equal((readSession(convA).pendingCursorSubagents || []).length, 0);
  assert.equal(readSession(convA).currentBatchSpawns, 2);

  // Token recorded with gen-1 must not be consumed when generation_id is missing
  const convB = 'conv-missing-gen-b';
  assert.equal(run('scripts/cursor-hook.mjs', base('beforeSubmitPrompt', {
    conversation_id: convB, prompt: '[SCALE=L] implement the feature',
  })).continue, true);

  assert.equal(run('scripts/cursor-hook.mjs', base('preToolUse', {
    conversation_id: convB,
    generation_id: 'gen-1',
    tool_name: 'Task',
    tool_input: { subagent_type: 'generalPurpose', prompt: 'bounded task A' },
  })).permission, 'allow');
  assert.equal(readSession(convB).pendingCursorSubagents.length, 1);

  assert.equal(run('scripts/cursor-hook.mjs', base('subagentStart', {
    conversation_id: convB,
    parent_conversation_id: convB,
    generation_id: '',
    subagent_id: 'sub-no-gen-2',
    subagent_type: 'generalPurpose',
    task: 'bounded task A',
    subagent_model: 'inherit',
  })).permission, 'allow');
  assert.equal(readSession(convB).pendingCursorSubagents.length, 1);

  // Path binding & missing generation_id for beforeReadFile token consumption
  const softA = path.join(WORKSPACE, 'soft-a.js');
  const softB = path.join(WORKSPACE, 'soft-b.js');
  assert.equal(run('scripts/cursor-hook.mjs', base('preToolUse', {
    conversation_id: convB,
    generation_id: 'gen-read-bind',
    tool_name: 'Read',
    tool_input: { file_path: softA },
  })).permission, 'allow');
  assert.equal(readSession(convB).pendingCursorReads.length, 1);
  assert.equal(run('scripts/cursor-hook.mjs', base('beforeReadFile', {
    conversation_id: convB,
    generation_id: 'gen-read-bind',
    file_path: softB,
    content: '',
  })).permission, 'allow');
  assert.equal(readSession(convB).pendingCursorReads.length, 1);
  assert.equal(run('scripts/cursor-hook.mjs', base('beforeReadFile', {
    conversation_id: convB,
    generation_id: '',
    file_path: softA,
    content: '',
  })).permission, 'allow');
  assert.equal(readSession(convB).pendingCursorReads.length, 1);
});

await test('off mode writes no decision logs and sessionStart skips subagent injection', () => {
  const offHome = path.join(TMP, 'cursor-home-off');
  fs.mkdirSync(offHome, { recursive: true });
  const offEnv = { ...ENV, CURSOR_HOME: offHome, PRO_MODE: 'off' };
  const logFile = path.join(offHome, 'plugin-data', 'pro-flash-orchestrator', 'decisions.jsonl');

  assert.deepEqual(run('scripts/cursor-hook.mjs', base('sessionStart'), offEnv), {});
  assert.deepEqual(run('scripts/cursor-hook.mjs', base('beforeSubmitPrompt', { prompt: 'hi' }), offEnv), { continue: true });
  assert.deepEqual(run('scripts/cursor-hook.mjs', base('preToolUse', { tool_name: 'Write', tool_input: { file_path: 'mode.json' } }), offEnv), { permission: 'allow' });
  assert.deepEqual(runRaw('scripts/cursor-hook.mjs', 'null', offEnv), { permission: 'allow' });
  assert.equal(fs.existsSync(logFile), false);

  const subSession = run('scripts/cursor-hook.mjs', base('sessionStart', {
    conversation_id: 'conv-sub-session',
    parent_conversation_id: 'conv-cursor-1',
  }));
  assert.deepEqual(subSession, {});
});

await test('standalone beforeReadFile logs slice-dropped when guard-read-file returns overwrite', () => {
  const conv = 'conv-before-read-slice-drop';
  const softA = path.join(WORKSPACE, 'soft-a.js');
  const out = run('scripts/cursor-hook.mjs', base('beforeReadFile', {
    conversation_id: conv,
    file_path: softA,
    content: '',
  }));
  assert.equal(out.permission, 'allow');
  const logFile = path.join(CURSOR_HOME, 'plugin-data', 'pro-flash-orchestrator', 'decisions.jsonl');
  const rows = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(rows.some((r) => r.hook === 'cursor-runtime' && r.action === 'slice-dropped'));
});

await test('preToolUse StrReplace and SearchReplace go through write guard', () => {
  const conv = 'conv-cursor-replace-write';
  assert.equal(run('scripts/cursor-hook.mjs', base('beforeSubmitPrompt', {
    conversation_id: conv, prompt: 'implement the feature',
  })).continue, true);

  const f1 = path.join(WORKSPACE, 'sr-1.js');
  const f2 = path.join(WORKSPACE, 'sr-2.js');
  const f3 = path.join(WORKSPACE, 'sr-3.js');
  assert.equal(run('scripts/cursor-hook.mjs', base('preToolUse', {
    conversation_id: conv,
    tool_name: 'StrReplace',
    tool_input: { file_path: f1, old_string: 'a', new_string: 'b' },
  })).permission, 'allow');
  assert.equal(readSession(conv).writesSinceDispatch.length, 1);

  assert.equal(run('scripts/cursor-hook.mjs', base('preToolUse', {
    conversation_id: conv,
    tool_name: 'SearchReplace',
    tool_input: { file_path: f2, old_string: 'a', new_string: 'b' },
  })).permission, 'allow');
  assert.equal(readSession(conv).writesSinceDispatch.length, 2);

  assert.equal(run('scripts/cursor-hook.mjs', base('preToolUse', {
    conversation_id: conv,
    tool_name: 'StrReplace',
    tool_input: { file_path: f3, old_string: 'a', new_string: 'b' },
  })).permission, 'deny');
});

/* ------------------------------------------------------------ uninstall */
await test('uninstall strips only our hook entries', async () => {
  const { installCursor } = await import('../adapters/cursor/install.mjs');
  await installCursor({ uninstall: true });
  const hooks = JSON.parse(fs.readFileSync(path.join(CURSOR_HOME, 'hooks.json'), 'utf8'));
  assert.ok(!JSON.stringify(hooks).includes('cursor-hook.mjs'));
  assert.ok(JSON.stringify(hooks).includes('./hooks/format.sh'), 'foreign hook still preserved');
  assert.equal(fs.existsSync(path.join(CURSOR_HOME, 'rules', 'pro-flash-orchestrator.mdc')), false);
});

console.log(`\nCursor adapter: ${passed} passed, ${failures.length} failed`);
if (failures.length > 0) process.exit(1);
