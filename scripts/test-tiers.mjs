#!/usr/bin/env node
/**
 * Quota tier tests (v0.9.0 design §7): deterministic resolution, explicit
 * priority, in-turn escalation rules, batch rules, strategy multipliers,
 * high-risk Audit upgrade, and cross-platform tier consistency.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import cp from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pfo-tiers-'));
const STATE = path.join(TMP, 'state');
const WORKSPACE = path.join(TMP, 'workspace');
fs.mkdirSync(WORKSPACE, { recursive: true });
for (const key of ['PRO_HARNESS', 'PRO_WORKER_MODEL', 'PRO_RESEARCH_MODEL', 'PRO_SELF_MODEL',
  'PRO_TASK_TIER', 'PRO_TIER_AUTO', 'PRO_NATIVE_ORCHESTRATOR', 'PLUGIN_DATA']) delete process.env[key];
process.env.PRO_STATE_DIR = STATE;
process.env.PRO_MODE = 'enforce';

const lib = await import('./lib.mjs');
const { resolveTaskTier, tierLimits, escalateTier, isHighRiskPath, writeTaskTierSetting } = lib;
const report = await import('./report.mjs');

const transcript = path.join(TMP, 'main.jsonl');
fs.writeFileSync(transcript, Array.from({ length: 12 }, (_, i) =>
  JSON.stringify({ source: i === 0 ? 'USER_EXPLICIT' : 'MODEL', content: 'task', step_index: i })).join('\n') + '\n');

const files = [];
for (let i = 0; i < 10; i += 1) {
  const file = path.join(WORKSPACE, 'unit-' + i + '.js');
  fs.writeFileSync(file, '// fixture\n'.repeat(20));
  files.push(file);
}
fs.mkdirSync(path.join(WORKSPACE, 'auth'), { recursive: true });
const riskFile = path.join(WORKSPACE, 'auth', 'login.js');
fs.writeFileSync(riskFile, '// fixture\n'.repeat(200));
const plainFile = path.join(WORKSPACE, 'plain.js');
fs.writeFileSync(plainFile, '// fixture\n'.repeat(200));

function hook(script, payload, env = {}) {
  const result = cp.spawnSync(process.execPath, [path.join(ROOT, 'scripts', script)], {
    input: JSON.stringify(payload), encoding: 'utf8', cwd: ROOT, timeout: 15000, windowsHide: true,
    env: { ...process.env, ...env },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}
const decision = (out) => out.decision || 'allow';
const base = (id, input, extra = {}) => ({
  conversationId: id, modelName: 'Argon', transcriptPath: transcript,
  workspacePaths: [WORKSPACE], lastUserInput: input, turn_id: 'turn-' + id, ...extra,
});
const turn = (id, input, extra = {}) => hook('pre-invocation.mjs', base(id, input, extra));
const read = (id, input, file, extra = {}) =>
  hook('guard-read-file.mjs', base(id, input, { toolCall: { name: 'view_file', args: { Path: file } }, ...extra }));
const readSlice = (id, input, file, start, end) =>
  hook('guard-read-file.mjs', base(id, input, { toolCall: { name: 'view_file', args: { Path: file, StartLine: start, EndLine: end } } }));
const write = (id, input, file) =>
  hook('guard-write-file.mjs', base(id, input, { toolCall: { name: 'edit_file', args: { Path: file } } }));
const spawn = (id, input, turnId, type = 'self') =>
  hook('guard-subagent.mjs', base(id, input, {
    turn_id: turnId, toolCall: { name: 'invoke_subagent', args: { TypeName: type, Model: 'flash', Prompt: 'bounded work' } },
  }));
const state = (id) => lib.readSession(id);

let passed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed += 1; console.log('PASS ' + name); }
  catch (error) { failures.push(name); console.error('FAIL ' + name + ': ' + error.stack); }
}

/* ------------------------------------------------------- resolution */
await test('resolution is deterministic for identical inputs', () => {
  const input = 'please refactor src/a.js src/b.js src/c.js';
  const first = resolveTaskTier({ input, env: {} });
  for (let i = 0; i < 5; i += 1) assert.deepEqual(resolveTaskTier({ input, env: {} }), first);
  assert.equal(first.tier, 'L');
});

await test('heuristic mapping follows the design rules', () => {
  assert.equal(resolveTaskTier({ input: 'fix src/only.js', env: {} }).tier, 'S');
  assert.equal(resolveTaskTier({ input: 'fix src/a.js and src/b.js', env: {} }).tier, 'M');
  assert.equal(resolveTaskTier({ input: 'work on src/a.js src/b.js src/c.js src/d.js', env: {} }).tier, 'L');
  assert.equal(resolveTaskTier({ input: 'touch src/a.js src/b.js src/c.js src/d.js src/e.js src/f.js src/g.js', env: {} }).tier, 'XL');
  assert.equal(resolveTaskTier({ input: '全仓迁移一下', env: {} }).tier, 'XL');
  assert.equal(resolveTaskTier({ input: '跨模块重构', env: {} }).tier, 'L');
  assert.equal(resolveTaskTier({ input: 'hello', env: {} }).tier, 'M');
  assert.equal(resolveTaskTier({ input: 'hello', changedFiles: 7, env: {} }).tier, 'XL');
});

await test('explicit sources beat the heuristic and never escalate', () => {
  const many = 'touch src/a.js src/b.js src/c.js src/d.js src/e.js src/f.js src/g.js';
  assert.deepEqual(resolveTaskTier({ input: '[SCALE=S] ' + many, env: {} }), { tier: 'S', source: 'explicit' });
  assert.deepEqual(resolveTaskTier({ input: 'x', env: { PRO_TASK_TIER: 'XL' } }), { tier: 'XL', source: 'explicit' });
  assert.deepEqual(resolveTaskTier({ input: '[SCALE=L] x', env: { PRO_TASK_TIER: 'S' } }), { tier: 'L', source: 'explicit' });
  assert.deepEqual(resolveTaskTier({ input: many, env: { PRO_TIER_AUTO: '0' } }), { tier: 'M', source: 'heuristic' });
  const s = { taskTier: 'S', tierSource: 'explicit', tierEscalated: false };
  assert.equal(escalateTier(s), false);
  assert.equal(s.taskTier, 'S');
});

await test('panel task-tier setting participates as an explicit source', () => {
  writeTaskTierSetting({ tier: 'L' });
  try {
    assert.deepEqual(resolveTaskTier({ input: 'hello', env: {} }), { tier: 'L', source: 'explicit' });
  } finally {
    writeTaskTierSetting({ tier: 'auto' });
  }
  assert.equal(resolveTaskTier({ input: 'hello', env: {} }).tier, 'M');
});

await test('non-AGY harness without PRO_STATE_DIR ignores AGY panel task-tier.json', () => {
  const fakeHome = path.join(TMP, 'fake-home');
  const agyDir = path.join(fakeHome, '.gemini', 'antigravity', 'plugin_data', 'pro-flash-orchestrator');
  const codexHome = path.join(TMP, 'isolated-codex');
  fs.mkdirSync(agyDir, { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(agyDir, 'task-tier.json'), JSON.stringify({ tier: 'XL' }));
  const script = `import { readTaskTierSetting } from './scripts/lib.mjs'; console.log(JSON.stringify(readTaskTierSetting()));`;
  const env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, CODEX_HOME: codexHome, PRO_HARNESS: 'codex' };
  delete env.PRO_STATE_DIR;
  delete env.ARGON_STATE_DIR;
  delete env.PLUGIN_DATA;
  const res = cp.spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT, encoding: 'utf8', timeout: 10000, windowsHide: true, env,
  });
  assert.ifError(res.error);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(JSON.parse(res.stdout), { tier: 'auto' });
});

await test('escalation rises one tier at most once and stops at XL', () => {
  const s = { taskTier: 'S', tierSource: 'heuristic', tierEscalated: false };
  assert.equal(escalateTier(s), true);
  assert.equal(s.taskTier, 'M');
  assert.equal(escalateTier(s), false);
  const xl = { taskTier: 'XL', tierSource: 'heuristic', tierEscalated: false };
  assert.equal(escalateTier(xl), false);
});

await test('tier limits: M equals v0.8.1 and relaxed doubles read/write/benchmark (capped at directWrite)', () => {
  assert.deepEqual(tierLimits('M', ''), { tier: 'M', directRead: 3, directWrite: 2, benchmark: 2, fanout: 5, batches: 1, auditCap: 10 });
  const relaxed = tierLimits('M', 'flash-main-relaxed');
  assert.equal(relaxed.directRead, 6);
  assert.equal(relaxed.directWrite, 4);
  assert.equal(relaxed.benchmark, 4);
  assert.equal(relaxed.fanout, 5);
  assert.equal(relaxed.batches, 1);
  assert.equal(relaxed.auditCap, 10);
  const sRelaxed = tierLimits('S', 'flash-main-relaxed');
  assert.equal(sRelaxed.directRead, 4);
  assert.equal(sRelaxed.directWrite, 2);
  assert.equal(sRelaxed.benchmark, 2);
  assert.deepEqual(tierLimits('S', ''), { tier: 'S', directRead: 2, directWrite: 1, benchmark: 1, fanout: 2, batches: 1, auditCap: 6 });
});

/* --------------------------------------------------- guard behaviour */
await test('heuristic S tier escalates once on read cap, then denies', () => {
  const input = 'fix src/only.js please';
  turn('esc', input);
  assert.equal(state('esc').taskTier, 'S');
  assert.equal(decision(read('esc', input, files[0])), 'allow');
  assert.equal(decision(read('esc', input, files[1])), 'allow');
  assert.equal(decision(read('esc', input, files[2])), 'allow', 'third read escalates S->M');
  const after = state('esc');
  assert.equal(after.taskTier, 'M');
  assert.equal(after.tierEscalated, true);
  assert.equal(decision(read('esc', input, files[3])), 'deny', 'already escalated this turn');
});

await test('explicit tier never escalates at the read cap', () => {
  const input = '[SCALE=S] fix src/only.js';
  turn('exp', input);
  assert.equal(state('exp').tierSource, 'explicit');
  assert.equal(decision(read('exp', input, files[0])), 'allow');
  assert.equal(decision(read('exp', input, files[1])), 'allow');
  assert.equal(decision(read('exp', input, files[2])), 'deny');
  assert.equal(state('exp').tierEscalated, false);
});

await test('new turn clears the escalation flag and re-resolves', () => {
  const first = 'fix src/only.js please';
  turn('esc2', first);
  read('esc2', first, files[0]); read('esc2', first, files[1]); read('esc2', first, files[2]);
  assert.equal(state('esc2').tierEscalated, true);
  turn('esc2', 'a different second task');
  const after = state('esc2');
  assert.equal(after.tierEscalated, false);
  assert.equal(after.taskTier, 'M');
});

await test('XL tier denies at the cap without escalation', () => {
  lib.writeSession('xl', {
    taskTier: 'XL', tierSource: 'heuristic', tierEscalated: false,
    maxReadsAllowed: 8, readsSinceDispatch: files.slice(0, 8),
    lastReadUserInput: 'big job', lastUserInput: 'big job', strategy: 'hydrogen-worker',
  });
  const out = read('xl', 'big job', files[8]);
  assert.equal(decision(out), 'deny');
  assert.equal(state('xl').taskTier, 'XL');
});

await test('fan-out cap follows the tier (S allows 2 per batch)', () => {
  const input = 'fix src/only.js';
  turn('fan', input);
  assert.equal(state('fan').taskTier, 'S');
  assert.equal(decision(spawn('fan', input, 'fan-b1')), 'allow');
  assert.equal(decision(spawn('fan', input, 'fan-b1')), 'allow');
  assert.equal(decision(spawn('fan', input, 'fan-b1')), 'deny');
});

await test('batch limit: M denies a second batch, L allows two and denies the third', () => {
  const mInput = 'routine maintenance task';
  turn('batch-m', mInput);
  assert.equal(state('batch-m').taskTier, 'M');
  assert.equal(decision(spawn('batch-m', mInput, 'm-b1')), 'allow');
  assert.equal(decision(spawn('batch-m', mInput, 'm-b2')), 'deny', 'M allows one batch per turn');

  const lInput = 'work on src/a.js src/b.js src/c.js src/d.js';
  turn('batch-l', lInput);
  assert.equal(state('batch-l').taskTier, 'L');
  assert.equal(decision(spawn('batch-l', lInput, 'l-b1')), 'allow');
  assert.equal(decision(spawn('batch-l', lInput, 'l-b2')), 'allow');
  assert.equal(decision(spawn('batch-l', lInput, 'l-b3')), 'deny', 'L allows two batches per turn');
  // Fan-out resets per batch: batch 2 admitted its own spawns above.
  assert.equal(state('batch-l').currentBatchSpawns, 1);
});

await test('benchmark cap is separate from direct-write cap (tier L)', () => {
  const input = 'work on src/a.js src/b.js src/c.js src/d.js';
  turn('bench', input);
  assert.equal(state('bench').taskTier, 'L');
  assert.equal(decision(write('bench', input, files[0])), 'allow');
  assert.equal(decision(write('bench', input, files[1])), 'allow');
  assert.equal(decision(write('bench', input, files[2])), 'deny', 'benchmark cap 2 applies before dispatch');
  assert.equal(decision(spawn('bench', input, 'bench-b1')), 'allow');
  assert.equal(decision(write('bench', input, files[2])), 'allow', 'after dispatch the segment counter governs');
});

await test('flash-main-relaxed multiplier: explicit M reads cap at 6', () => {
  const input = '[SCALE=M] routine work';
  const flash = { modelName: 'Gemini 3.8 Flash' };
  turn('relaxed', input, flash);
  assert.equal(state('relaxed').taskTier, 'M');
  for (let i = 0; i < 6; i += 1) {
    assert.equal(decision(read('relaxed', input, files[i], flash)), 'allow', 'read ' + (i + 1));
  }
  assert.equal(decision(read('relaxed', input, files[6], flash)), 'deny');
});

await test('session-start + pre-invocation taskTier=M with flash-main-relaxed allows 4 benchmark writes before dispatch and denies 5th', () => {
  const input = 'routine maintenance task';
  const flash = { modelName: 'Gemini 3.8 Flash' };
  hook('session-start.mjs', base('relaxed-w', input, flash));
  turn('relaxed-w', input, flash);
  assert.equal(state('relaxed-w').taskTier, 'M');
  for (let i = 0; i < 4; i += 1) {
    assert.equal(decision(hook('guard-write-file.mjs', base('relaxed-w', input, {
      ...flash, toolCall: { name: 'edit_file', args: { Path: files[i] } },
    }))), 'allow', 'write ' + (i + 1));
  }
  assert.equal(decision(hook('guard-write-file.mjs', base('relaxed-w', input, {
    ...flash, toolCall: { name: 'edit_file', args: { Path: files[4] } },
  }))), 'deny');
});

await test('heuristic S tier escalates to M on 2nd write before dispatch; explicit S denies 2nd write', () => {
  const sInput = 'fix src/only.js';
  turn('s-write-esc', sInput);
  assert.equal(state('s-write-esc').taskTier, 'S');
  assert.equal(decision(write('s-write-esc', sInput, files[0])), 'allow');
  assert.equal(decision(write('s-write-esc', sInput, files[1])), 'allow', '2nd write escalates S->M');
  assert.equal(state('s-write-esc').taskTier, 'M');
  assert.equal(state('s-write-esc').tierEscalated, true);
  assert.equal(decision(write('s-write-esc', sInput, files[2])), 'deny', 'already escalated once this turn');

  const expInput = '[SCALE=S] fix src/only.js';
  turn('s-write-exp', expInput);
  assert.equal(state('s-write-exp').taskTier, 'S');
  assert.equal(decision(write('s-write-exp', expInput, files[0])), 'allow');
  assert.equal(decision(write('s-write-exp', expInput, files[1])), 'deny', 'explicit S never escalates');
  assert.equal(state('s-write-exp').taskTier, 'S');
  assert.equal(state('s-write-exp').tierEscalated, false);
});

await test('research dispatches do not consume batchesUsed (research -> self succeeds under M tier)', () => {
  const mInput = 'routine maintenance task';
  turn('res-batch', mInput);
  assert.equal(state('res-batch').taskTier, 'M');
  assert.equal(decision(spawn('res-batch', mInput, 'rb-1', 'research')), 'allow');
  assert.equal(Boolean(state('res-batch').batchStarted), false);
  assert.equal(Number(state('res-batch').batchesUsed || 0), 0);
  assert.equal(decision(spawn('res-batch', mInput, 'rb-2', 'self')), 'allow', 'self succeeds after research');
  assert.equal(state('res-batch').batchesUsed, 1);
  assert.equal(decision(spawn('res-batch', mInput, 'rb-3', 'self')), 'deny', '2nd self batch denied under M');

  turn('res-same', mInput);
  assert.equal(decision(spawn('res-same', mInput, 'rs-1', 'research')), 'allow');
  assert.equal(decision(spawn('res-same', mInput, 'rs-1', 'self')), 'allow');
  assert.equal(state('res-same').batchesUsed, 1);
  assert.equal(decision(spawn('res-same', mInput, 'rs-2', 'self')), 'deny', '2nd self batch denied even when 1st shared batch with research');
});

await test('Cursor StrReplace/SearchReplace/Delete/EditNotebook map to write_file and read_lints/write_todos/list_agents are not misclassified', () => {
  for (const [toolName, extraInput] of [
    ['StrReplace', { path: files[0] }],
    ['SearchReplace', { file_path: files[1] }],
    ['Delete', { path: files[2] }],
    ['EditNotebook', { target_notebook: path.join(WORKSPACE, 'nb.ipynb') }],
  ]) {
    const normalized = lib.normalizeIncomingPayload({
      hook_event_name: 'preToolUse', conversation_id: 'cursor-write-map',
      cursor_version: '2.1', tool_name: toolName, tool_input: extraInput,
    }, 'cursor');
    assert.equal(normalized.toolCall?.name, 'write_file', toolName);
    assert.ok(normalized.toolCall?.args?.Path, `${toolName} Path`);
  }

  for (const unknownTool of ['read_lints', 'write_todos', 'list_agents']) {
    const normalized = lib.normalizeIncomingPayload({
      hook_event_name: 'preToolUse', conversation_id: 'cursor-unknown-map',
      cursor_version: '2.1', tool_name: unknownTool, tool_input: { file_path: files[0] },
    }, 'cursor');
    assert.equal(normalized.toolCall?.name, unknownTool, `${unknownTool} must stay unmapped`);
  }

  // Guard enforcement check: StrReplace + SearchReplace + 3rd StrReplace hits M=2 benchmark cap.
  const cursorPayload = (toolName, file) => ({
    hook_event_name: 'preToolUse', conversation_id: 'cursor-write-guard',
    cursor_version: '2.1', workspace_roots: [WORKSPACE], prompt: 'routine task',
    tool_name: toolName, tool_input: { path: file },
  });
  assert.equal(decision(hook('guard-write-file.mjs', cursorPayload('StrReplace', files[0]))), 'allow');
  assert.equal(decision(hook('guard-write-file.mjs', cursorPayload('SearchReplace', files[1]))), 'allow');
  assert.equal(decision(hook('guard-write-file.mjs', cursorPayload('StrReplace', files[2]))), 'deny');
});

await test('git status signal: many changed files resolve to XL', () => {
  const repo = path.join(TMP, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  cp.execFileSync('git', ['init', '-q'], { cwd: repo });
  for (let i = 0; i < 7; i += 1) fs.writeFileSync(path.join(repo, 'f' + i + '.js'), '// x\n');
  turn('git-tier', 'please tidy up', { workspacePaths: [repo] });
  assert.equal(state('git-tier').taskTier, 'XL');
});

/* ------------------------------------------------------- risk axis */
await test('high-risk paths are detected by segment, not substring', () => {
  assert.equal(isHighRiskPath('/repo/src/auth/login.js'), true);
  assert.equal(isHighRiskPath('/repo/db/migrations/001_init.sql'), true);
  assert.equal(isHighRiskPath('/repo/config/.env'), true);
  assert.equal(isHighRiskPath('/repo/src/payments/checkout.ts'), true);
  assert.equal(isHighRiskPath('/repo/src/authorUtils.js'), false);
  assert.equal(isHighRiskPath('/repo/src/payload.js'), false);
  assert.equal(isHighRiskPath('/repo/src/plain.js'), false);
});

await test('high-risk audit slices may exceed 80 lines against audit quota; normal files may not', () => {
  lib.writeSession('audit-risk', {
    phase: 'audit', auditSliceQuota: 2, taskTier: 'M', tierSource: 'heuristic',
    tierEscalated: false, lastUserInput: 'audit turn', lastReadUserInput: 'audit turn',
    maxReadsAllowed: 3, strategy: 'hydrogen-worker',
  });
  const riskOut = readSlice('audit-risk', 'audit turn', riskFile, 1, 120);
  assert.equal(decision(riskOut), 'allow');
  assert.equal(state('audit-risk').auditSliceQuota, 1, 'high-risk slice consumed audit quota');
  const plainOut = readSlice('audit-risk', 'audit turn', plainFile, 1, 120);
  assert.equal(decision(plainOut), 'allow');
  assert.equal(state('audit-risk').auditSliceQuota, 1, 'normal 120-line slice must not consume audit quota');
});

/* -------------------------------------------------- cross-platform */
await test('the same input resolves to the same tier on AGY and Cursor', () => {
  const input = 'work on src/a.js src/b.js src/c.js src/d.js';
  turn('x-agy', input);
  assert.equal(state('x-agy').taskTier, 'L');

  const cursorHome = path.join(TMP, 'cursor-home');
  const out = hook('cursor-hook.mjs', {
    hook_event_name: 'beforeSubmitPrompt', conversation_id: 'x-cursor',
    generation_id: 'g1', model: 'claude-sonnet-4', cursor_version: '2.1',
    workspace_roots: [WORKSPACE], transcript_path: null, prompt: input,
  }, { CURSOR_HOME: cursorHome, PRO_STATE_DIR: '' });
  assert.equal(out.continue, true);
  const cursorState = JSON.parse(fs.readFileSync(path.join(
    cursorHome, 'plugin-data', 'pro-flash-orchestrator', 'sessions', 'x-cursor.json'), 'utf8'));
  assert.equal(cursorState.taskTier, 'L');
});

/* ------------------------------------------------------------ report */
await test('report tierStats aggregates distribution, escalation and per-platform splits', () => {
  const rows = [
    { hook: 'pre-invocation', action: 'tier', tier: 'M', harness: 'antigravity' },
    { hook: 'pre-invocation', action: 'tier', tier: 'M', harness: 'antigravity' },
    { hook: 'pre-invocation', action: 'tier', tier: 'L', harness: 'cursor' },
    { hook: 'guard-read-file', action: 'tier-escalate', tier: 'L', harness: 'antigravity' },
    { hook: 'guard-read-file', action: 'deny', tier: 'XL', harness: 'codex' },
    { hook: 'guard-write-file', action: 'deny', tier: 'XL', harness: 'codex' },
  ];
  const stats = report.tierStats(rows);
  assert.deepEqual(stats.distribution, [['M', 2], ['L', 1]]);
  assert.equal(stats.escalations, 1);
  assert.deepEqual(stats.deniesByTier, [['XL', 2]]);
  assert.deepEqual(stats.byHarness, [['antigravity:M', 2], ['cursor:L', 1]]);
  assert.deepEqual(stats.deniesByHarness, [['codex:XL', 2]]);
});

console.log(`\nQuota tiers: ${passed} passed, ${failures.length} failed`);
if (failures.length > 0) process.exit(1);
