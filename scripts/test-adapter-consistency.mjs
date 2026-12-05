#!/usr/bin/env node
/**
 * Adapter consistency tests (v0.9.0 design §7): the same logical tool call,
 * expressed in each harness's native payload shape, must normalize to the
 * same canonical toolCall the core guards consume. A new platform is only
 * "connected" once it passes this suite.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pfo-adapter-consistency-'));
process.env.PRO_STATE_DIR = path.join(TMP, 'state');
for (const key of ['PRO_HARNESS', 'PRO_WORKER_MODEL', 'PRO_RESEARCH_MODEL', 'PRO_SELF_MODEL', 'PRO_TEST', 'ARGON_TEST']) {
  delete process.env[key];
}
const lib = await import('./lib.mjs');
const { detectHarness, normalizeIncomingPayload, adapterCapability, adapterFor, targetWorkerModel } = lib;

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed += 1; console.log('PASS ' + name); }
  catch (error) { failures.push(name); console.error('FAIL ' + name + ': ' + error.stack); }
}

const FILE = '/workspace/project/src/a.js';
const norm = (raw, harness) => normalizeIncomingPayload(JSON.parse(JSON.stringify(raw)), harness);

/* ---------------------------------------------------------- detection */
test('detectHarness identifies each platform from its payload signals', () => {
  assert.equal(detectHarness({ conversationId: 'c1', toolCall: { name: 'view_file', args: {} } }), 'antigravity');
  assert.equal(detectHarness({ hook_event_name: 'PreToolUse', session_id: 's', tool_name: 'Read', model: 'claude-sonnet-4' }), 'claude');
  assert.equal(detectHarness({ hook_event_name: 'PreToolUse', session_id: 's', tool_name: 'spawn_agent', model: 'gpt-5' }), 'codex');
  assert.equal(detectHarness({ hook_event_name: 'beforeShellExecution', conversation_id: 'c', generation_id: 'g', cursor_version: '1.7', command: 'ls' }), 'cursor');
  assert.equal(detectHarness({ hook_event_name: 'afterFileEdit', conversation_id: 'c', workspace_roots: ['/w'], file_path: FILE }), 'cursor');
});

test('PRO_HARNESS override wins even for null payload and is limited to registered adapters', () => {
  process.env.PRO_HARNESS = 'cursor';
  assert.equal(detectHarness({ conversationId: 'c1' }), 'cursor');
  assert.equal(detectHarness(null), 'cursor');
  process.env.PRO_HARNESS = 'not-a-platform';
  assert.equal(detectHarness({ conversationId: 'c1' }), 'antigravity');
  delete process.env.PRO_HARNESS;
});

test('every HARNESS_ADAPTERS entry defines the complete capability contract', () => {
  const boolFields = [
    'failClosedOnError',
    'supportsSubagentIdentity',
    'supportsSpawnPool',
    'usesBrainArtifacts',
    'proRequiresUserMarker',
    'enforcesSubagentModelEnum',
  ];
  for (const [key, adapter] of Object.entries(lib.HARNESS_ADAPTERS)) {
    assert.equal(adapter.id, key);
    assert.ok(['L0', 'L1', 'L2'].includes(adapter.capabilityLevel), `${key}.capabilityLevel`);
    assert.ok(typeof adapter.workerFallback === 'string' && adapter.workerFallback.length > 0, `${key}.workerFallback`);
    for (const field of boolFields) {
      assert.equal(typeof adapter[field], 'boolean', `${key}.${field} must be boolean`);
    }
    assert.ok(adapter.toolClasses && typeof adapter.toolClasses === 'object', `${key}.toolClasses`);
    for (const cls of ['read', 'write', 'shell', 'spawn']) {
      assert.ok(Array.isArray(adapter.toolClasses[cls]), `${key}.toolClasses.${cls} must be array`);
    }
  }
  assert.equal(adapterFor('codex').failClosedOnError, true);
  assert.equal(adapterFor('antigravity').supportsSpawnPool, true);
  assert.equal(adapterFor('cursor').supportsSubagentIdentity, false);
});

test('capability levels match the design grading table', () => {
  assert.equal(adapterCapability('antigravity').level, 'L2');
  assert.equal(adapterCapability('claude').level, 'L2');
  assert.equal(adapterCapability('codex').level, 'L2');
  assert.equal(adapterCapability('cursor').level, 'L1');
  assert.equal(adapterCapability('copilot').level, 'L0');
  assert.equal(adapterCapability('cursor').hardGuard, false);
  assert.equal(adapterCapability('cursor').partialGuard, true);
  assert.equal(adapterCapability('copilot').hardGuard, false);
});

test('worker model fallbacks come from the adapter table', () => {
  assert.equal(targetWorkerModel('claude', 'self', {}), 'haiku');
  assert.equal(targetWorkerModel('codex', 'self', {}), 'gpt-5-mini');
  assert.equal(targetWorkerModel('cursor', 'self', {}), adapterFor('cursor').workerFallback);
});

/* ------------------------------------------------------- read calls */
test('read calls normalize consistently across harnesses', () => {
  const claude = norm({ hook_event_name: 'PreToolUse', session_id: 's1', tool_name: 'Read',
    tool_input: { file_path: FILE, offset: 11, limit: 20 } }, 'claude');
  assert.equal(claude.toolCall.name, 'read_file');
  assert.equal(claude.toolCall.args.AbsolutePath, FILE);
  assert.equal(claude.toolCall.args.StartLine, 11);
  assert.equal(claude.toolCall.args.EndLine, 30);
  assert.equal(claude.conversationId, 's1');

  const codex = norm({ hook_event_name: 'PreToolUse', session_id: 's2', tool_name: 'Read',
    tool_input: { file_path: FILE, offset: 11, limit: 20 } }, 'codex');
  assert.equal(codex.toolCall.name, claude.toolCall.name);
  assert.equal(codex.toolCall.args.AbsolutePath, FILE);
  assert.equal(codex.toolCall.args.StartLine, 11);
  assert.equal(codex.toolCall.args.EndLine, 30);

  const cursor = norm({ hook_event_name: 'beforeReadFile', conversation_id: 'c3', file_path: FILE }, 'cursor');
  assert.equal(cursor.toolCall.name, 'read_file');
  assert.equal(cursor.toolCall.args.AbsolutePath, FILE);
  assert.equal(cursor.conversationId, 'c3');
  // Cursor reads are observe-only: the event cannot rewrite the call.
  assert.equal(cursor.toolCall.observeOnly, true);

  const cursorPre = norm({ hook_event_name: 'preToolUse', conversation_id: 'c4', tool_name: 'Read',
    tool_input: { file_path: FILE, start_line: 11, end_line: 30 } }, 'cursor');
  assert.equal(cursorPre.toolCall.name, 'read_file');
  assert.equal(cursorPre.toolCall.args.AbsolutePath, FILE);
  assert.equal(cursorPre.toolCall.args.StartLine, 11);
  assert.equal(cursorPre.toolCall.args.EndLine, 30);
});

/* ------------------------------------------------------ write calls */
test('write calls normalize consistently across harnesses', () => {
  const claude = norm({ hook_event_name: 'PreToolUse', session_id: 's1', tool_name: 'Edit',
    tool_input: { file_path: FILE } }, 'claude');
  assert.equal(claude.toolCall.name, 'write_file');
  assert.equal(claude.toolCall.args.Path, FILE);

  const patch = '*** Begin Patch\n*** Update File: ' + FILE + '\n@@\n-old\n+new\n*** End Patch';
  const codex = norm({ hook_event_name: 'PreToolUse', session_id: 's2', tool_name: 'apply_patch',
    tool_input: patch }, 'codex');
  assert.equal(codex.toolCall.name, 'write_file');
  assert.deepEqual(codex._patchPaths, [FILE]);
  assert.equal(codex.toolCall.args.Path, FILE);

  const cursor = norm({ hook_event_name: 'afterFileEdit', conversation_id: 'c3', file_path: FILE,
    edits: [{ old_string: 'a', new_string: 'b' }] }, 'cursor');
  assert.equal(cursor.toolCall.name, 'write_file');
  assert.equal(cursor.toolCall.args.Path, FILE);
  assert.equal(cursor.toolCall.observeOnly, true);

  for (const [toolName, toolInput] of [
    ['StrReplace', { path: FILE }],
    ['SearchReplace', { file_path: FILE }],
    ['Delete', { path: FILE }],
    ['EditNotebook', { target_notebook: FILE }],
  ]) {
    const pre = norm({ hook_event_name: 'preToolUse', conversation_id: 'c4', tool_name: toolName, tool_input: toolInput }, 'cursor');
    assert.equal(pre.toolCall.name, 'write_file', toolName);
    assert.equal(pre.toolCall.args.Path, FILE, toolName);
  }

  for (const unknownTool of ['read_lints', 'write_todos', 'list_agents']) {
    const unknown = norm({ hook_event_name: 'preToolUse', conversation_id: 'c5', tool_name: unknownTool, tool_input: { file_path: FILE } }, 'cursor');
    assert.equal(unknown.toolCall.name, unknownTool);
  }
});

/* ------------------------------------------------------ shell calls */
test('shell calls normalize consistently across harnesses', () => {
  const claude = norm({ hook_event_name: 'PreToolUse', session_id: 's1', tool_name: 'Bash',
    tool_input: { command: 'git status --short' } }, 'claude');
  assert.equal(claude.toolCall.name, 'run_command');
  assert.equal(claude.toolCall.args.CommandLine, 'git status --short');

  const codex = norm({ hook_event_name: 'PreToolUse', session_id: 's2', tool_name: 'exec_command',
    tool_input: { command: ['git', 'status', '--short'] } }, 'codex');
  assert.equal(codex.toolCall.name, 'run_command');
  assert.equal(codex.toolCall.args.CommandLine, 'git status --short');

  const cursor = norm({ hook_event_name: 'beforeShellExecution', conversation_id: 'c3',
    command: 'git status --short' }, 'cursor');
  assert.equal(cursor.toolCall.name, 'run_command');
  assert.equal(cursor.toolCall.args.CommandLine, 'git status --short');
  // Shell execution is the one Cursor surface that IS interceptable.
  assert.notEqual(cursor.toolCall.observeOnly, true);
});

/* ------------------------------------------------------ spawn calls */
test('spawn calls normalize consistently where the platform exposes them', () => {
  const claude = norm({ hook_event_name: 'PreToolUse', session_id: 's1', tool_name: 'Task',
    tool_input: { subagent_type: 'Explore', prompt: 'scan the module', model: 'sonnet' } }, 'claude');
  assert.equal(claude.toolCall.name, 'invoke_subagent');
  assert.equal(claude.toolCall.args.TypeName, 'research');
  assert.equal(claude.toolCall.args.Prompt, 'scan the module');

  const codex = norm({ hook_event_name: 'PreToolUse', session_id: 's2', tool_name: 'spawn_agent',
    tool_input: { message: 'scan the module', agent_type: 'explorer' } }, 'codex');
  assert.equal(codex.toolCall.name, 'invoke_subagent');
  assert.equal(codex.toolCall.args.TypeName, 'research');
  assert.equal(codex.toolCall.args.Prompt, 'scan the module');

  // Cursor exposes no dispatch event: normalization must not invent one.
  const cursor = norm({ hook_event_name: 'beforeSubmitPrompt', conversation_id: 'c3', text: 'scan the module' }, 'cursor');
  assert.equal(cursor.toolCall, undefined);
  assert.equal(cursor.lastUserInput, 'scan the module');
});

/* --------------------------------------------------- session identity */
test('subagent identity derivation stays consistent for claude/codex', () => {
  const claude = norm({ hook_event_name: 'PreToolUse', session_id: 'root', agent_id: 'w1',
    tool_name: 'Read', tool_input: { file_path: FILE } }, 'claude');
  assert.equal(claude.conversationId, 'root:sub:w1');
  assert.equal(claude.parentConversationId, 'root');
  const codex = norm({ hook_event_name: 'PreToolUse', session_id: 'root', is_subagent: true,
    tool_name: 'Read', tool_input: { file_path: FILE } }, 'codex');
  assert.equal(codex.conversationId, 'root:sub:sub');
  assert.equal(codex.parentConversationId, 'root');
});

console.log(`\nAdapter consistency: ${passed} passed, ${failures.length} failed`);
if (failures.length > 0) process.exit(1);
