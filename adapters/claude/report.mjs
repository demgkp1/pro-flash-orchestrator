#!/usr/bin/env node
/** Claude Code adapter report: delegates to core report.mjs with PRO_HARNESS=claude. */
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const env = { ...process.env, PRO_HARNESS: 'claude' };

const result = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'report.mjs'), ...process.argv.slice(2)], {
  encoding: 'utf8',
  env,
  timeout: 30000,
  windowsHide: true,
});
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
process.exitCode = result.status ?? 1;
