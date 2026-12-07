#!/usr/bin/env node
/**
 * Offline unit + integration tests for the Claude Code L2 adapter:
 *   1. Validates `hooks/claude-settings-hooks.json` structure including `PostToolUse`.
 *   2. Tests `adapters/claude/install.mjs` (`--dry-run`, install preserving third-party
 *      hooks & keys, idempotent reinstall, `CLAUDE.md` marker block upsert/remove,
 *      `--uninstall`, `--no-claude-md`, custom `--plugin-dir`).
 *   3. Runs `adapters/claude/doctor.mjs` end-to-end and asserts all checks pass.
 *   4. Verifies `runtimeEntries({ platform: 'claude' })` includes all expected Claude files.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(SCRIPTS_DIR);

const {
  CLAUDE_MD_END,
  CLAUDE_MD_START,
  installClaude,
  uninstallClaude,
} = await import('../adapters/claude/install.mjs');
const { runtimeEntries } = await import('./runtime-files.mjs');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pfo-claude-tests-'));
let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    failures.push(name);
    console.error(`FAIL ${name}: ${error.stack}`);
  }
}

try {
  test('hooks/claude-settings-hooks.json preserves core hooks and registers PostToolUse', () => {
    const tpl = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks', 'claude-settings-hooks.json'), 'utf8'));
    assert.ok(tpl.hooks, 'missing hooks');
    assert.ok(Array.isArray(tpl.hooks.SessionStart) && tpl.hooks.SessionStart.length === 1);
    assert.ok(Array.isArray(tpl.hooks.UserPromptSubmit) && tpl.hooks.UserPromptSubmit.length === 1);
    assert.ok(Array.isArray(tpl.hooks.PreToolUse) && tpl.hooks.PreToolUse.length === 4);
    assert.ok(Array.isArray(tpl.hooks.PostToolUse) && tpl.hooks.PostToolUse.length === 1);
    const post = tpl.hooks.PostToolUse[0];
    assert.equal(post.matcher, 'Task|Agent|Bash|invoke_subagent|run_command');
    assert.equal(post.hooks[0].command, 'node <plugin_dir>/scripts/post-tool-use.mjs');
    assert.equal(post.hooks[0].timeout, 5);
  });

  test('runtime-files.json claude manifest includes post-tool-use and adapter files', () => {
    const entries = runtimeEntries({ platform: 'claude' }).map((e) => e.to);
    for (const req of [
      'scripts/post-tool-use.mjs',
      'hooks/claude-settings-hooks.json',
      'adapters/claude/install.mjs',
      'adapters/claude/doctor.mjs',
      'adapters/claude/report.mjs',
      'adapters/claude/README.md',
    ]) {
      assert.ok(entries.includes(req), `missing runtime entry: ${req}`);
    }
  });

  test('installClaude --dry-run does not create or modify files', () => {
    const dir = path.join(TMP, 'dry-run');
    const settingsPath = path.join(dir, 'settings.json');
    const claudeMdPath = path.join(dir, 'CLAUDE.md');
    const res = installClaude({ settingsPath, claudeMdPath, dryRun: true });
    assert.equal(res.dryRun, true);
    assert.equal(res.settingsChanged, true);
    assert.equal(res.claudeMdChanged, true);
    assert.equal(fs.existsSync(settingsPath), false);
    assert.equal(fs.existsSync(claudeMdPath), false);
  });

  test('installClaude preserves foreign hooks/keys, is idempotent, and manages CLAUDE.md block', () => {
    const dir = path.join(TMP, 'install-case');
    fs.mkdirSync(dir, { recursive: true });
    const settingsPath = path.join(dir, 'settings.json');
    const claudeMdPath = path.join(dir, 'CLAUDE.md');
    const customPluginDir = path.join(TMP, 'my plugin dir');

    const initialSettings = {
      model: 'claude-sonnet-4-5',
      permissions: { allow: ['Read'] },
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: '/usr/local/bin/foreign-audit.sh', timeout: 5 }] },
        ],
        Notification: [
          { hooks: [{ type: 'command', command: 'echo notify' }] },
        ],
      },
    };
    fs.writeFileSync(settingsPath, JSON.stringify(initialSettings, null, 2));
    fs.writeFileSync(claudeMdPath, '# Personal Rules\n\nAlways keep tests fast.\n');

    const first = installClaude({ settingsPath, claudeMdPath, pluginDir: customPluginDir });
    assert.equal(first.settingsChanged, true);
    assert.equal(first.claudeMdChanged, true);

    const installed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(installed.model, 'claude-sonnet-4-5');
    assert.deepEqual(installed.permissions, { allow: ['Read'] });
    assert.equal(installed.hooks.Notification.length, 1);
    assert.equal(installed.hooks.PreToolUse.length, 5); // 1 foreign + 4 managed
    assert.equal(installed.hooks.PreToolUse[0].hooks[0].command, '/usr/local/bin/foreign-audit.sh');
    assert.equal(installed.hooks.PostToolUse.length, 1);
    assert.ok(installed.hooks.PostToolUse[0].hooks[0].command.includes('post-tool-use.mjs'));
    assert.ok(!JSON.stringify(installed).includes('<plugin_dir>'));

    const mdAfter = fs.readFileSync(claudeMdPath, 'utf8');
    assert.ok(mdAfter.includes('# Personal Rules'));
    assert.ok(mdAfter.includes(CLAUDE_MD_START));
    assert.ok(mdAfter.includes(CLAUDE_MD_END));
    assert.ok(mdAfter.includes('[ESCALATE]') && mdAfter.includes('[SHARED-BRIEF]') && mdAfter.includes('[DIRECT]'));

    // Idempotent second install
    const second = installClaude({ settingsPath, claudeMdPath, pluginDir: customPluginDir });
    assert.equal(second.settingsChanged, false);
    assert.equal(second.claudeMdChanged, false);
    assert.equal(fs.readFileSync(claudeMdPath, 'utf8'), mdAfter);

    // Uninstall removes only our hooks & CLAUDE.md block
    const removed = uninstallClaude({ settingsPath, claudeMdPath });
    assert.equal(removed.settingsChanged, true);
    assert.equal(removed.claudeMdChanged, true);

    const afterUninstall = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(afterUninstall.model, 'claude-sonnet-4-5');
    assert.equal(afterUninstall.hooks.Notification.length, 1);
    assert.equal(afterUninstall.hooks.PreToolUse.length, 1);
    assert.equal(afterUninstall.hooks.PreToolUse[0].hooks[0].command, '/usr/local/bin/foreign-audit.sh');
    assert.equal(afterUninstall.hooks.SessionStart, undefined);
    assert.equal(afterUninstall.hooks.UserPromptSubmit, undefined);
    assert.equal(afterUninstall.hooks.PostToolUse, undefined);

    const mdRemoved = fs.readFileSync(claudeMdPath, 'utf8');
    assert.ok(mdRemoved.includes('# Personal Rules'));
    assert.ok(mdRemoved.includes('Always keep tests fast.'));
    assert.ok(!mdRemoved.includes(CLAUDE_MD_START));
    assert.ok(!mdRemoved.includes(CLAUDE_MD_END));
  });

  test('installClaude CLI supports --no-claude-md and --uninstall', () => {
    const dir = path.join(TMP, 'cli-case');
    fs.mkdirSync(dir, { recursive: true });
    const settingsPath = path.join(dir, 'settings.json');
    const claudeMdPath = path.join(dir, 'CLAUDE.md');

    const inst = spawnSync(
      process.execPath,
      [path.join(ROOT, 'adapters/claude/install.mjs'), '--settings-path', settingsPath, '--claude-md', claudeMdPath, '--no-claude-md'],
      { encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(inst.status, 0, inst.stderr);
    assert.equal(fs.existsSync(settingsPath), true);
    assert.equal(fs.existsSync(claudeMdPath), false);

    const uninst = spawnSync(
      process.execPath,
      [path.join(ROOT, 'adapters/claude/install.mjs'), '--settings-path', settingsPath, '--claude-md', claudeMdPath, '--uninstall'],
      { encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(uninst.status, 0, uninst.stderr);
    const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(parsed.hooks, undefined);
  });

  test('adapters/claude/doctor.mjs passes all 6 L2 end-to-end checks', () => {
    const res = spawnSync(process.execPath, [path.join(ROOT, 'adapters/claude/doctor.mjs')], {
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const report = JSON.parse(res.stdout);
    assert.equal(report.platform, 'claude');
    assert.equal(report.level, 'L2');
    assert.equal(report.status, 'ok');
    assert.equal(report.failed, 0);
    assert.equal(report.passed, 6);
  });
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\nClaude adapter: ${passed} passed, ${failures.length} failed`);
if (failures.length > 0) process.exitCode = 1;
