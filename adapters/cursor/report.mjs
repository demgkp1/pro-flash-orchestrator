#!/usr/bin/env node
/** Cursor adapter report: delegates to the core report with the Cursor state dir. */
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
process.env.PRO_HARNESS = 'cursor';
if (!process.env.PRO_STATE_DIR && !process.env.PLUGIN_DATA) {
  process.env.PRO_STATE_DIR = path.join(
    process.env.CURSOR_HOME || path.join(os.homedir(), '.cursor'),
    'plugin-data', 'pro-flash-orchestrator');
}
const result = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'report.mjs'), ...process.argv.slice(2)], {
  encoding: 'utf8', env: process.env, timeout: 30000, windowsHide: true,
});
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
process.exitCode = result.status ?? 1;
