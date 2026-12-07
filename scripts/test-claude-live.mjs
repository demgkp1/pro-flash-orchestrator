#!/usr/bin/env node
/**
 * Opt-in live acceptance probe for the Claude Code L2 adapter.
 *
 * Checks whether `claude --version` is available on PATH (or PFO_CLAUDE_BIN).
 * When unavailable, prints a clear skip notice with prerequisites and exits 0.
 * When available and `--run` is supplied, installs hooks into an isolated temp
 * settings file and executes a minimal read-only `claude -p` session probe.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { installClaude } from '../adapters/claude/install.mjs';

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(SCRIPTS_DIR);
const claudeBin = process.env.PFO_CLAUDE_BIN || 'claude';
const shouldRun = process.argv.includes('--run');

function probeClaudeCli() {
  const res = spawnSync(claudeBin, ['--version'], {
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  });
  if (res.error || res.status !== 0) {
    return {
      available: false,
      detail: res.error ? res.error.message : (res.stderr || res.stdout || `exit ${res.status}`).trim(),
    };
  }
  return { available: true, version: (res.stdout || '').trim() };
}

const probe = probeClaudeCli();
if (!probe.available) {
  console.log(JSON.stringify({
    platform: 'claude',
    status: 'skipped',
    reason: `Claude Code CLI (${claudeBin}) is not available: ${probe.detail}`,
    prerequisites: [
      'Install Claude Code CLI (`claude --version` succeeds)',
      'Authenticate Claude Code CLI session',
      'Re-run with: node scripts/test-claude-live.mjs --run',
    ],
  }, null, 2));
  process.exit(0);
}

if (!shouldRun) {
  console.log(JSON.stringify({
    platform: 'claude',
    status: 'ready',
    cliVersion: probe.version,
    note: 'Preflight only. Pass --run to execute a minimal read-only live session check.',
  }, null, 2));
  process.exit(0);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pfo-claude-live-'));
const STATE_DIR = path.join(TMP, 'state');
const WORKSPACE = path.join(TMP, 'workspace');
const SETTINGS_PATH = path.join(TMP, 'settings.json');
fs.mkdirSync(STATE_DIR, { recursive: true });
fs.mkdirSync(WORKSPACE, { recursive: true });
fs.writeFileSync(path.join(WORKSPACE, 'sample.txt'), 'hello from claude live probe\n');

try {
  installClaude({
    settingsPath: SETTINGS_PATH,
    noClaudeMd: true,
    pluginDir: ROOT,
  });
  const res = spawnSync(
    claudeBin,
    [
      '-p',
      'Reply with the exact single word READY without calling tools.',
      '--settings',
      SETTINGS_PATH,
      '--output-format',
      'json',
    ],
    {
      cwd: WORKSPACE,
      encoding: 'utf8',
      timeout: 60000,
      windowsHide: true,
      env: {
        ...process.env,
        PRO_STATE_DIR: STATE_DIR,
        PRO_HARNESS: 'claude',
        PRO_MODE: 'enforce',
      },
    }
  );
  if (res.error || res.status !== 0) {
    console.log(JSON.stringify({
      platform: 'claude',
      status: 'failed',
      cliVersion: probe.version,
      exitCode: res.status,
      error: res.error ? res.error.message : (res.stderr || res.stdout).slice(0, 400),
    }, null, 2));
    process.exitCode = 1;
  } else {
    console.log(JSON.stringify({
      platform: 'claude',
      status: 'pass',
      cliVersion: probe.version,
      decisionsLogExists: fs.existsSync(path.join(STATE_DIR, 'decisions.jsonl')),
    }, null, 2));
  }
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}
