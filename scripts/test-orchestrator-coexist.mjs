#!/usr/bin/env node
/**
 * Phase 1 tests for AGY Native Orchestrator coexist / lite-full modes:
 *   - SessionStart detection + persistence + runtime-status.json sync
 *   - Planner -> Executor model handoff stickiness within session
 *   - Sticky release when a new user turn switches to a heavy non-orchestrator model
 *   - coexist mode: allows main-agent 3rd file write & 2nd dispatch batch, still blocks 4th blind read
 *   - PRO_ORCHESTRATOR_MODE=lite-full: exempts 4th blind read
 *   - PRO_NATIVE_ORCHESTRATOR=0: force-disables native orchestrator mode
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import cp from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pfo-coexist-'));
const STATE = path.join(TMP, 'state');
const WORKSPACE = path.join(TMP, 'workspace');
fs.mkdirSync(WORKSPACE, { recursive: true });
for (const key of [
  'PRO_HARNESS', 'PRO_WORKER_MODEL', 'PRO_RESEARCH_MODEL', 'PRO_SELF_MODEL',
  'PRO_TASK_TIER', 'PRO_TIER_AUTO', 'PRO_NATIVE_ORCHESTRATOR', 'PRO_ORCHESTRATOR_MODE', 'PLUGIN_DATA',
]) {
  delete process.env[key];
}
process.env.PRO_STATE_DIR = STATE;
process.env.PRO_MODE = 'enforce';
process.env.PRO_TIER_AUTO = '0';

const lib = await import('./lib.mjs');

const transcript = path.join(TMP, 'main.jsonl');
fs.writeFileSync(transcript, Array.from({ length: 12 }, (_, i) =>
  JSON.stringify({ source: i === 0 ? 'USER_EXPLICIT' : 'MODEL', content: 'task', step_index: i })).join('\n') + '\n');

const readFiles = Array.from({ length: 6 }, (_, i) => {
  const f = path.join(WORKSPACE, `mod-read-${i}.js`);
  fs.writeFileSync(f, `export const r${i} = ${i};\n`.repeat(10));
  return f;
});
const writeFiles = Array.from({ length: 5 }, (_, i) => {
  const f = path.join(WORKSPACE, `mod-write-${i}.js`);
  fs.writeFileSync(f, `export const w${i} = ${i};\n`.repeat(10));
  return f;
});

function hook(script, payload, env = {}) {
  const result = cp.spawnSync(process.execPath, [path.join(ROOT, 'scripts', script)], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    cwd: ROOT,
    timeout: 15000,
    windowsHide: true,
    env: { ...process.env, ...env },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${script} failed: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

const decision = (out) => out.decision || 'allow';
const base = (id, input, extra = {}) => ({
  conversationId: id,
  modelName: 'Orchestrator (Neon)',
  transcriptPath: transcript,
  workspacePaths: [WORKSPACE],
  lastUserInput: input,
  turn_id: `turn-${id}`,
  ...extra,
});
const start = (id, extra = {}, env = {}) => hook('session-start.mjs', base(id, 'start work', extra), env);
const pre = (id, input, extra = {}, env = {}) => hook('pre-invocation.mjs', base(id, input, extra), env);
const read = (id, input, file, extra = {}, env = {}) =>
  hook('guard-read-file.mjs', base(id, input, { toolCall: { name: 'view_file', args: { Path: file } }, ...extra }), env);
const write = (id, input, file, extra = {}, env = {}) =>
  hook('guard-write-file.mjs', base(id, input, { toolCall: { name: 'write_file', args: { Path: file, Content: '// updated\n'.repeat(20) } }, ...extra }), env);
const spawn = (id, input, turnId, type = 'self', extra = {}, env = {}) =>
  hook('guard-subagent.mjs', base(id, input, {
    turn_id: turnId,
    toolCall: { name: 'invoke_subagent', args: { TypeName: type, Model: 'flash', Prompt: 'bounded task' } },
    ...extra,
  }), env);

let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    failures.push(name);
    console.error(`FAIL ${name}: ${error.stack}`);
  }
}

await test('SessionStart detects Orchestrator (Neon), persists coexist policy and syncs runtime-status.json', () => {
  const id = 'orch-start';
  const out = start(id);
  const sysMsg = out.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  const card = out.injectSteps?.[0]?.systemMessage?.renderInfo?.markdown || '';
  assert.match(sysMsg, /coexist/);
  assert.match(card, /保留原生模型路由/);
  assert.match(card, /共存增强模式/);

  const sess = lib.readSession(id);
  assert.equal(sess.nativeOrchestrator, true);
  assert.equal(sess.nativeOrchestratorSource, 'model');
  assert.equal(sess.orchestratorPolicy, 'coexist');

  const rt = lib.readRuntimeStatus();
  assert.equal(rt.orchestrator.active, true);
  assert.equal(rt.orchestrator.policy, 'coexist');
  assert.equal(rt.orchestrator.source, 'model');
  assert.equal(rt.orchestrator.conv, id.slice(0, 8));
});

await test('Planner -> Executor handoff (auto / gemini-4-hydrogen-high) keeps native stickiness and allows writes', () => {
  const id = 'orch-sticky';
  start(id);
  pre(id, '[SCALE=M] orchestrate edits', { invocationNum: 1, turn_id: 't1', modelName: 'Orchestrator (Neon)' });

  // Handoff to auto & hydrogen-high within session
  pre(id, '[SCALE=M] orchestrate edits', { invocationNum: 2, turn_id: 't1', modelName: 'auto' });
  let sess = lib.readSession(id);
  assert.equal(sess.nativeOrchestrator, true);
  assert.equal(sess.nativeOrchestratorSource, 'session-sticky');

  assert.equal(decision(write(id, '[SCALE=M] orchestrate edits', writeFiles[0], { modelName: 'auto' })), 'allow');
  assert.equal(decision(write(id, '[SCALE=M] orchestrate edits', writeFiles[1], { modelName: 'gemini-4-hydrogen-high' })), 'allow');
  assert.equal(decision(write(id, '[SCALE=M] orchestrate edits', writeFiles[2], { modelName: 'gemini-4-hydrogen-high' })), 'allow');

  // Even on a new turn with auto/hydrogen-high, stickiness remains
  pre(id, '[SCALE=M] continue edits', { invocationNum: 1, turn_id: 't2', modelName: 'gemini-4-hydrogen-high' });
  sess = lib.readSession(id);
  assert.equal(sess.nativeOrchestrator, true);
  assert.equal(decision(write(id, '[SCALE=M] continue edits', writeFiles[3], { modelName: 'gemini-4-hydrogen-high' })), 'allow');
});

await test('New user turn switching to gemini-4-neon-high releases native Orchestrator stickiness', () => {
  const id = 'orch-release';
  start(id);
  pre(id, '[SCALE=M] turn one', { invocationNum: 1, turn_id: 't1', modelName: 'Orchestrator (Neon)' });
  assert.equal(lib.readSession(id).nativeOrchestrator, true);

  // New user turn switches model to gemini-4-neon-high
  pre(id, '[SCALE=M] turn two on neon', { invocationNum: 1, turn_id: 't2', modelName: 'gemini-4-neon-high' });
  const sess = lib.readSession(id);
  assert.equal(sess.nativeOrchestrator, false);
  assert.equal(sess.nativeOrchestratorSource, 'none');

  const rt = lib.readRuntimeStatus();
  assert.equal(rt.orchestrator.active, false);

  // Now standard M-tier write limit (2 files) applies again
  assert.equal(decision(write(id, '[SCALE=M] turn two on neon', writeFiles[0], { modelName: 'gemini-4-neon-high' })), 'allow');
  assert.equal(decision(write(id, '[SCALE=M] turn two on neon', writeFiles[1], { modelName: 'gemini-4-neon-high' })), 'allow');
  assert.equal(decision(write(id, '[SCALE=M] turn two on neon', writeFiles[2], { modelName: 'gemini-4-neon-high' })), 'deny');
});

await test('coexist mode allows 3rd write & 2nd dispatch batch, but still blocks 4th blind read', () => {
  const id = 'orch-coexist';
  const prompt = '[SCALE=M] explore and edit modules';
  start(id);
  pre(id, prompt, { invocationNum: 1, turn_id: 't1' });

  // Exploration phase: still blocks 4th distinct file read
  assert.equal(decision(read(id, prompt, readFiles[0])), 'allow');
  assert.equal(decision(read(id, prompt, readFiles[1])), 'allow');
  assert.equal(decision(read(id, prompt, readFiles[2])), 'allow');
  const fourth = read(id, prompt, readFiles[3]);
  assert.equal(decision(fourth), 'deny');
  assert.match(fourth.reason || '', /多文件连续盲读拦截/);

  // Allows 3rd file write
  assert.equal(decision(write(id, prompt, writeFiles[0])), 'allow');
  assert.equal(decision(write(id, prompt, writeFiles[1])), 'allow');
  assert.equal(decision(write(id, prompt, writeFiles[2])), 'allow');

  // Allows 2nd dispatch batch in same M-tier turn
  assert.equal(decision(spawn(id, prompt, 't1', 'self')), 'allow');
  lib.updateSession(id, (s) => { s.currentBatchSpawns = 0; s.currentBatchHasSelf = false; });
  assert.equal(decision(spawn(id, prompt, 't1', 'self')), 'allow');
  assert.equal(lib.readSession(id).batchesUsed, 2);
});

await test('PRO_ORCHESTRATOR_MODE=lite-full exempts 4th blind read', () => {
  const id = 'orch-lite-full';
  const prompt = '[SCALE=M] inspect many files';
  const env = { PRO_ORCHESTRATOR_MODE: 'lite-full' };
  const out = start(id, {}, env);
  assert.match(out.injectSteps?.[0]?.systemMessage?.systemMessage || '', /Lite Guard Mode/);
  pre(id, prompt, { invocationNum: 1, turn_id: 't1' }, env);

  for (let i = 0; i < 4; i += 1) {
    assert.equal(decision(read(id, prompt, readFiles[i], {}, env)), 'allow');
  }
  assert.equal(lib.readSession(id).orchestratorPolicy, 'lite-full');
});

await test('PRO_NATIVE_ORCHESTRATOR=0 force-disables native orchestrator mode', () => {
  const id = 'orch-disabled';
  const prompt = '[SCALE=M] disabled native orchestrator';
  const env = { PRO_NATIVE_ORCHESTRATOR: '0' };
  const out = start(id, {}, env);
  const sysMsg = out.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.doesNotMatch(sysMsg, /coexist/);
  assert.doesNotMatch(sysMsg, /Lite Guard Mode/);

  pre(id, prompt, { invocationNum: 1, turn_id: 't1' }, env);
  const sess = lib.readSession(id);
  assert.equal(sess.nativeOrchestrator, false);
  assert.equal(sess.nativeOrchestratorSource, 'env-off');

  assert.equal(decision(write(id, prompt, writeFiles[0], {}, env)), 'allow');
  assert.equal(decision(write(id, prompt, writeFiles[1], {}, env)), 'allow');
  assert.equal(decision(write(id, prompt, writeFiles[2], {}, env)), 'deny');
});

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\nSummary: ${passed} passed, ${failures.length} failed`);
if (failures.length > 0) process.exit(1);
