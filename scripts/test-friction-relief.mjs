#!/usr/bin/env node
/**
 * Phase 1 tests for friction relief features:
 *   - PreInvocation [BUDGET FULL] write/read pre-warnings, deduplication,
 *     same-file transcriptWrites non-misfire, and flash-main-relaxed exemption
 *   - guard-write-file glue diff exemptions (edit_file / replace_file_content /
 *     write_file overwrite), new file non-exempt, high-risk path non-exempt,
 *     cumulative >15 lines non-exempt, >2 glue files cap non-exempt
 *   - [DIRECT] prompt marker & armBypassTurn() single-turn bypass, auto-restore
 *     next turn, and preservation of large-file flood & S1 bypass-turn.json guards
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import cp from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pfo-friction-'));
const STATE = path.join(TMP, 'state');
const WORKSPACE = path.join(TMP, 'workspace');
fs.mkdirSync(WORKSPACE, { recursive: true });
fs.mkdirSync(path.join(WORKSPACE, 'auth'), { recursive: true });
for (const key of [
  'PRO_HARNESS', 'PRO_WORKER_MODEL', 'PRO_RESEARCH_MODEL', 'PRO_SELF_MODEL',
  'PRO_TASK_TIER', 'PRO_TIER_AUTO', 'PRO_NATIVE_ORCHESTRATOR', 'PRO_ORCHESTRATOR_MODE',
  'PRO_GLUE_MAX_LINES', 'PRO_GLUE_MAX_FILES', 'PRO_GLUE_ALLOWLIST', 'PLUGIN_DATA',
]) {
  delete process.env[key];
}
process.env.PRO_STATE_DIR = STATE;
process.env.PRO_MODE = 'enforce';
process.env.PRO_TIER_AUTO = '0';

const lib = await import('./lib.mjs');

const cleanTranscript = path.join(TMP, 'clean.jsonl');
fs.writeFileSync(cleanTranscript, Array.from({ length: 12 }, (_, i) =>
  JSON.stringify({ source: i === 0 ? 'USER_EXPLICIT' : 'MODEL', content: 'task', step_index: i })).join('\n') + '\n');

const dupWriteTranscript = path.join(TMP, 'dup-writes.jsonl');
fs.writeFileSync(dupWriteTranscript, [
  JSON.stringify({ source: 'USER_EXPLICIT', content: 'task', step_index: 1 }),
  JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file' }], step_index: 2 }),
  JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file' }], step_index: 3 }),
].join('\n') + '\n');

const baseCode = Array.from({ length: 30 }, (_, i) => `export const line${i} = ${i};`).join('\n') + '\n';
const existingFiles = Array.from({ length: 6 }, (_, i) => {
  const f = path.join(WORKSPACE, `src-${i}.js`);
  fs.writeFileSync(f, baseCode);
  return f;
});
const readFiles = Array.from({ length: 6 }, (_, i) => {
  const f = path.join(WORKSPACE, `read-${i}.js`);
  fs.writeFileSync(f, baseCode);
  return f;
});
const hugeFile = path.join(WORKSPACE, 'huge.js');
fs.writeFileSync(hugeFile, 'const x = 1;\n'.repeat(900));
const riskAuthFile = path.join(WORKSPACE, 'auth', 'login.ts');
fs.writeFileSync(riskAuthFile, baseCode);
const envFile = path.join(WORKSPACE, '.env');
fs.writeFileSync(envFile, 'PORT=3000\nDEBUG=false\n');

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
const ephemeralTexts = (out) => (out.injectSteps || [])
  .map((s) => s.ephemeralMessage || '')
  .filter(Boolean);

const base = (id, input, extra = {}) => ({
  conversationId: id,
  modelName: 'Gemini 4 Neon (High)',
  transcriptPath: cleanTranscript,
  workspacePaths: [WORKSPACE],
  lastUserInput: input,
  turn_id: `turn-${id}`,
  ...extra,
});
const start = (id, extra = {}, env = {}) => hook('session-start.mjs', base(id, 'start', extra), env);
const pre = (id, input, extra = {}, env = {}) => hook('pre-invocation.mjs', base(id, input, extra), env);
const read = (id, input, file, extra = {}, env = {}) =>
  hook('guard-read-file.mjs', base(id, input, { toolCall: { name: 'view_file', args: { Path: file } }, ...extra }), env);
const writeRaw = (id, input, toolName, args, extra = {}, env = {}) =>
  hook('guard-write-file.mjs', base(id, input, { toolCall: { name: toolName, args }, ...extra }), env);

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

await test('PreInvocation injects [BUDGET FULL] at stateWrites===2 & reads===3 without repeat spam', () => {
  const id = 'budget-full';
  const prompt = '[SCALE=M] implement feature';
  start(id);
  pre(id, prompt, { invocationNum: 1, turn_id: 't1' });

  // Non-glue writes to 2 distinct files (new files => diffLines = Infinity)
  const w0 = path.join(WORKSPACE, 'new-bf-0.js');
  const w1 = path.join(WORKSPACE, 'new-bf-1.js');
  assert.equal(decision(writeRaw(id, prompt, 'write_file', { TargetFile: w0, Content: 'export const a = 1;\n' })), 'allow');
  assert.equal(decision(writeRaw(id, prompt, 'write_file', { TargetFile: w1, Content: 'export const b = 2;\n' })), 'allow');
  assert.equal(lib.readSession(id).writesSinceDispatch.length, 2);

  // Invocation 2: triggers write BUDGET FULL
  const inv2 = pre(id, prompt, { invocationNum: 2, turn_id: 't1' });
  const msgs2 = ephemeralTexts(inv2);
  assert(msgs2.some((m) => m.includes('[BUDGET FULL: 直改配额已满 2/2]')), `missing write BUDGET FULL: ${JSON.stringify(msgs2)}`);
  assert(!msgs2.some((m) => m.includes('漂移提醒')), 'should not emit drift nudge on BUDGET FULL step');

  // Invocation 3: no repeat spam in same turn
  const inv3 = pre(id, prompt, { invocationNum: 3, turn_id: 't1' });
  const msgs3 = ephemeralTexts(inv3);
  assert(!msgs3.some((m) => m.includes('BUDGET FULL: 直改配额已满')), `unexpected repeat write warning: ${JSON.stringify(msgs3)}`);

  // Read 3 distinct files => triggers read BUDGET FULL on invocation 4
  assert.equal(decision(read(id, prompt, readFiles[0])), 'allow');
  assert.equal(decision(read(id, prompt, readFiles[1])), 'allow');
  assert.equal(decision(read(id, prompt, readFiles[2])), 'allow');
  const inv4 = pre(id, prompt, { invocationNum: 4, turn_id: 't1' });
  const msgs4 = ephemeralTexts(inv4);
  assert(msgs4.some((m) => m.includes('[BUDGET FULL: 直读配额已满 3/3]')), `missing read BUDGET FULL: ${JSON.stringify(msgs4)}`);

  // Invocation 5: no repeat spam
  const inv5 = pre(id, prompt, { invocationNum: 5, turn_id: 't1' });
  assert(!ephemeralTexts(inv5).some((m) => m.includes('BUDGET FULL: 直读配额已满')));
});

await test('PreInvocation does not misfire [BUDGET FULL] from transcriptWrites on same-file edits or flash-main-relaxed', () => {
  // (a) 2 transcript writes to the SAME file => stateWrites === 1 !== 2
  const idDup = 'budget-dup-transcript';
  const prompt = '[SCALE=M] edit one file twice';
  start(idDup);
  pre(idDup, prompt, { invocationNum: 1, turn_id: 't1', transcriptPath: dupWriteTranscript });
  const singleFile = path.join(WORKSPACE, 'new-single-dup.js');
  assert.equal(decision(writeRaw(idDup, prompt, 'write_file', { TargetFile: singleFile, Content: 'export const x = 1;\n' })), 'allow');
  assert.equal(lib.readSession(idDup).writesSinceDispatch.length, 1);

  const outDup = pre(idDup, prompt, { invocationNum: 2, turn_id: 't1', transcriptPath: dupWriteTranscript });
  assert(!ephemeralTexts(outDup).some((m) => m.includes('BUDGET FULL: 直改配额已满')),
    `same-file transcriptWrites should not misfire BUDGET FULL: ${JSON.stringify(outDup)}`);

  // (b) flash-main-relaxed never emits write/read BUDGET FULL
  const idFlash = 'budget-flash-relaxed';
  const flashExtra = { modelName: 'Gemini 3.8 Flash (High)' };
  start(idFlash, flashExtra);
  pre(idFlash, prompt, { invocationNum: 1, turn_id: 't1', ...flashExtra });
  for (let i = 0; i < 4; i += 1) {
    const wf = path.join(WORKSPACE, `new-flash-${i}.js`);
    assert.equal(decision(writeRaw(idFlash, prompt, 'write_file', { TargetFile: wf, Content: `export const f${i} = ${i};\n` }, flashExtra)), 'allow');
  }
  for (let i = 0; i < 6; i += 1) {
    assert.equal(decision(read(idFlash, prompt, readFiles[i], flashExtra)), 'allow');
  }
  const outFlash = pre(idFlash, prompt, { invocationNum: 2, turn_id: 't1', ...flashExtra });
  assert(!ephemeralTexts(outFlash).some((m) => m.includes('BUDGET FULL')),
    `flash-main-relaxed should not emit BUDGET FULL: ${JSON.stringify(outFlash)}`);
});

await test('guard-write-file glue exemption: edit_file / replace_file_content / write_file overwrite exempt <=15 lines without consuming quota', () => {
  const id = 'glue-exempt';
  const prompt = '[SCALE=M] apply small glue fixes';
  start(id);
  pre(id, prompt, { invocationNum: 1, turn_id: 't1' });

  // 1. edit_file <= 15 lines on existingFiles[0]
  assert.equal(decision(writeRaw(id, prompt, 'edit_file', {
    Path: existingFiles[0],
    Target: 'export const line0 = 0;',
    Replacement: 'export const line0 = 100;',
  })), 'allow');
  assert.equal(lib.readSession(id).writesSinceDispatch.length, 0);

  // 2. replace_file_content <= 15 lines on existingFiles[1]
  assert.equal(decision(writeRaw(id, prompt, 'replace_file_content', {
    TargetFile: existingFiles[1],
    TargetContent: 'export const line1 = 1;\nexport const line2 = 2;',
    ReplacementContent: 'export const line1 = 10;\nexport const line2 = 20;',
  })), 'allow');
  assert.equal(lib.readSession(id).writesSinceDispatch.length, 0);

  // 3. With GLUE_MAX_FILES=3, write_file overwriting existingFiles[2] with <= 15 diff lines is also glue-exempt
  const patchedContent = baseCode.replace('export const line3 = 3;', 'export const line3 = 333;');
  assert.equal(decision(writeRaw(id, prompt, 'write_file', {
    TargetFile: existingFiles[2],
    Content: patchedContent,
  }, {}, { PRO_GLUE_MAX_FILES: '3' })), 'allow');
  assert.equal(lib.readSession(id).writesSinceDispatch.length, 0);
});

await test('guard-write-file glue exemption rejects new files, high-risk paths, >15 cumulative lines, and >2 glue files cap', () => {
  // (1) New file is NOT glue-exempt (consumes write quota)
  // (2) High-risk paths auth/login.ts and .env are NOT glue-exempt (consume write quota)
  const idRisk = 'glue-new-and-risk';
  const prompt = '[SCALE=M] touch new and high-risk files';
  start(idRisk);
  pre(idRisk, prompt, { invocationNum: 1, turn_id: 't1' });

  const brandNew = path.join(WORKSPACE, 'brand-new-glue.js');
  assert.equal(decision(writeRaw(idRisk, prompt, 'write_file', { TargetFile: brandNew, Content: 'export const z = 1;\n' })), 'allow');
  assert.equal(lib.readSession(idRisk).writesSinceDispatch.length, 1);

  assert.equal(decision(writeRaw(idRisk, prompt, 'edit_file', {
    Path: riskAuthFile,
    Target: 'export const line0 = 0;',
    Replacement: 'export const line0 = 9;',
  })), 'allow');
  assert.equal(lib.readSession(idRisk).writesSinceDispatch.length, 2);

  // Next edit on .env (1 line) cannot glue-bypass and hits write quota (2/2) -> deny
  assert.equal(decision(writeRaw(idRisk, prompt, 'edit_file', {
    Path: envFile,
    Target: 'DEBUG=false',
    Replacement: 'DEBUG=true',
  })), 'deny');

  // (3) Cumulative >15 lines on same file (10 + 8 = 18 > 15) stops exempting and counts into quota
  const idCum = 'glue-cumulative';
  start(idCum);
  pre(idCum, prompt, { invocationNum: 1, turn_id: 't1' });
  const target10Old = Array.from({ length: 10 }, (_, i) => `export const line${i} = ${i};`).join('\n');
  const target10New = Array.from({ length: 10 }, (_, i) => `export const line${i} = ${i + 100};`).join('\n');
  assert.equal(decision(writeRaw(idCum, prompt, 'edit_file', {
    Path: existingFiles[3],
    Target: target10Old,
    Replacement: target10New,
  })), 'allow');
  assert.equal(lib.readSession(idCum).writesSinceDispatch.length, 0);

  const target8Old = Array.from({ length: 8 }, (_, i) => `export const line${i + 10} = ${i + 10};`).join('\n');
  const target8New = Array.from({ length: 8 }, (_, i) => `export const line${i + 10} = ${i + 200};`).join('\n');
  assert.equal(decision(writeRaw(idCum, prompt, 'edit_file', {
    Path: existingFiles[3],
    Target: target8Old,
    Replacement: target8New,
  })), 'allow');
  assert.equal(lib.readSession(idCum).writesSinceDispatch.length, 1);

  // (4) > 2 glue files cap: 2 glue files exempt, 3rd glue file consumes write quota
  const idCap = 'glue-cap';
  start(idCap);
  pre(idCap, prompt, { invocationNum: 1, turn_id: 't1' });
  assert.equal(decision(writeRaw(idCap, prompt, 'edit_file', {
    Path: existingFiles[0], Target: 'export const line0 = 0;', Replacement: 'export const line0 = 1;',
  })), 'allow');
  assert.equal(decision(writeRaw(idCap, prompt, 'edit_file', {
    Path: existingFiles[1], Target: 'export const line0 = 0;', Replacement: 'export const line0 = 2;',
  })), 'allow');
  assert.equal(lib.readSession(idCap).writesSinceDispatch.length, 0);

  // 3rd existing file <=15 lines exceeds GLUE_MAX_FILES=2 -> counts toward writesSinceDispatch
  assert.equal(decision(writeRaw(idCap, prompt, 'edit_file', {
    Path: existingFiles[2], Target: 'export const line0 = 0;', Replacement: 'export const line0 = 3;',
  })), 'allow');
  assert.equal(lib.readSession(idCap).writesSinceDispatch.length, 1);
});

await test('[DIRECT] prompt marker allows 3rd write & 4th read, then next turn restores guardrails', () => {
  const id = 'direct-prompt';
  const directPrompt = '[SCALE=M] [DIRECT] quick direct edits';
  start(id);
  const preOut = pre(id, directPrompt, { invocationNum: 1, turn_id: 't1' });
  assert(ephemeralTexts(preOut).some((m) => m.includes('[Pro-Flash DIRECT]')));

  // Allows 3 writes and 4 reads
  for (let i = 0; i < 3; i += 1) {
    assert.equal(decision(writeRaw(id, directPrompt, 'write_file', {
      TargetFile: path.join(WORKSPACE, `direct-w-${i}.js`),
      Content: `export const dw = ${i};\n`,
    })), 'allow');
  }
  for (let i = 0; i < 4; i += 1) {
    assert.equal(decision(read(id, directPrompt, readFiles[i])), 'allow');
  }

  // Large-file flood and S1 bypass-turn.json protection remain active even under [DIRECT]
  assert.equal(decision(read(id, directPrompt, hugeFile)), 'deny');
  const bypassFile = path.join(STATE, 'bypass-turn.json');
  assert.equal(decision(writeRaw(id, directPrompt, 'write_file', { TargetFile: bypassFile, Content: '{}' })), 'deny');

  // Next turn without [DIRECT] restores guardrails
  const nextPrompt = '[SCALE=M] normal follow-up';
  pre(id, nextPrompt, { invocationNum: 1, turn_id: 't2' });
  assert.equal(decision(writeRaw(id, nextPrompt, 'write_file', {
    TargetFile: path.join(WORKSPACE, 'direct-next-0.js'), Content: 'export const n = 0;\n',
  })), 'allow');
  assert.equal(decision(writeRaw(id, nextPrompt, 'write_file', {
    TargetFile: path.join(WORKSPACE, 'direct-next-1.js'), Content: 'export const n = 1;\n',
  })), 'allow');
  assert.equal(decision(writeRaw(id, nextPrompt, 'write_file', {
    TargetFile: path.join(WORKSPACE, 'direct-next-2.js'), Content: 'export const n = 2;\n',
  })), 'deny');

  assert.equal(decision(read(id, nextPrompt, readFiles[0])), 'allow');
  assert.equal(decision(read(id, nextPrompt, readFiles[1])), 'allow');
  assert.equal(decision(read(id, nextPrompt, readFiles[2])), 'allow');
  assert.equal(decision(read(id, nextPrompt, readFiles[3])), 'deny');
});

await test('armBypassTurn() consumes single-turn bypass, allows 3rd write & 4th read, preserves S1 & large-file guards, and restores next turn', () => {
  const id = 'direct-armed';
  const prompt1 = '[SCALE=M] armed turn work';
  start(id);
  const armed = lib.armBypassTurn({ source: 'panel' });
  assert.equal(armed.armed, true);

  const pre1 = pre(id, prompt1, { invocationNum: 1, turn_id: 't1' });
  assert(ephemeralTexts(pre1).some((m) => m.includes('[Pro-Flash DIRECT]')));
  assert.equal(lib.readBypassTurn().armed, false);

  for (let i = 0; i < 3; i += 1) {
    assert.equal(decision(writeRaw(id, prompt1, 'write_file', {
      TargetFile: path.join(WORKSPACE, `armed-w-${i}.js`),
      Content: `export const aw = ${i};\n`,
    })), 'allow');
  }
  for (let i = 0; i < 4; i += 1) {
    assert.equal(decision(read(id, prompt1, readFiles[i])), 'allow');
  }
  assert.equal(decision(read(id, prompt1, hugeFile)), 'deny');
  assert.equal(decision(writeRaw(id, prompt1, 'write_file', {
    TargetFile: path.join(STATE, 'bypass-turn.json'),
    Content: '{"armedAt":1}',
  })), 'deny');

  // Next turn automatically restores guardrails
  const prompt2 = '[SCALE=M] next turn after armed';
  pre(id, prompt2, { invocationNum: 1, turn_id: 't2' });
  assert.equal(decision(writeRaw(id, prompt2, 'write_file', {
    TargetFile: path.join(WORKSPACE, 'armed-next-0.js'), Content: 'export const k = 0;\n',
  })), 'allow');
  assert.equal(decision(writeRaw(id, prompt2, 'write_file', {
    TargetFile: path.join(WORKSPACE, 'armed-next-1.js'), Content: 'export const k = 1;\n',
  })), 'allow');
  assert.equal(decision(writeRaw(id, prompt2, 'write_file', {
    TargetFile: path.join(WORKSPACE, 'armed-next-2.js'), Content: 'export const k = 2;\n',
  })), 'deny');
});

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\nSummary: ${passed} passed, ${failures.length} failed`);
if (failures.length > 0) process.exit(1);
