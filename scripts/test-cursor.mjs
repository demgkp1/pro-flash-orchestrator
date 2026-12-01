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
