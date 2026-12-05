#!/usr/bin/env node
/** Cursor adapter self-check (L1). Mirrors the install/doctor/report shape of the Codex adapter. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ADAPTER_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(path.dirname(ADAPTER_DIR));
process.env.PRO_HARNESS = 'cursor';
if (!process.env.PRO_STATE_DIR && !process.env.PLUGIN_DATA) {
  process.env.PRO_STATE_DIR = path.join(
    process.env.CURSOR_HOME || path.join(os.homedir(), '.cursor'),
    'plugin-data', 'pro-flash-orchestrator');
}
const lib = await import('../../scripts/lib.mjs');
const { cursorHome } = await import('./install.mjs');

const home = cursorHome();
const checks = [];
const check = (name, ok, detail = '') => checks.push({ name, ok: Boolean(ok), ...(detail ? { detail } : {}) });

check('node >= 18', Number(process.versions.node.split('.')[0]) >= 18, process.versions.node);
check('adapter capability level is L1', lib.adapterCapability('cursor').level === 'L1');
check('cursor hook entry exists', fs.existsSync(path.join(ROOT, 'scripts', 'cursor-hook.mjs')));
check('hooks template exists', fs.existsSync(path.join(ROOT, 'hooks', 'cursor-hooks.json')));

function extractHookScriptPaths(parsed) {
  const paths = [];
  const hooks = parsed && typeof parsed === 'object' && parsed.hooks && typeof parsed.hooks === 'object'
    ? parsed.hooks
    : {};
  for (const entries of Object.values(hooks)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || typeof entry.command !== 'string') continue;
      const cmd = entry.command;
      if (!cmd.replace(/\\/g, '/').toLowerCase().includes('cursor-hook.mjs')) continue;
      const quoted = cmd.match(/"([^"]*cursor-hook\.mjs)"|'([^']*cursor-hook\.mjs)'/i);
      if (quoted) {
        paths.push(quoted[1] || quoted[2]);
        continue;
      }
      const afterNode = cmd.trim().replace(/^(?:"[^"]+"|'[^']+'|\S+)\s+/, '').trim();
      if (afterNode.toLowerCase().endsWith('cursor-hook.mjs')) {
        paths.push(afterNode);
        continue;
      }
      const unquoted = cmd.match(/(?:^|\s)([^\s"']*cursor-hook\.mjs)(?=\s|$)/i);
      if (unquoted) {
        paths.push(unquoted[1]);
      }
    }
  }
  return [...new Set(paths)];
}

const hooksFile = path.join(home, 'hooks.json');
let registeredPaths = [];
try {
  const parsed = JSON.parse(fs.readFileSync(hooksFile, 'utf8'));
  registeredPaths = extractHookScriptPaths(parsed);
} catch { /* not installed yet */ }
const hooksRegistered = registeredPaths.length > 0;
const missingTargets = registeredPaths.filter((entryPath) => !fs.existsSync(entryPath));
const registeredTargetsExist = hooksRegistered && missingTargets.length === 0;
check('user hooks.json registers cursor-hook', hooksRegistered, hooksFile);
check(
  'registered cursor-hook target exists',
  registeredTargetsExist,
  hooksRegistered ? (missingTargets[0] || registeredPaths[0]) : hooksFile
);
check('rules installed', fs.existsSync(path.join(home, 'rules', 'pro-flash-orchestrator.mdc')));
check('subagent definitions installed',
  fs.existsSync(path.join(home, 'agents', 'flash-research.md')) &&
  fs.existsSync(path.join(home, 'agents', 'flash-worker.md')));
try {
  fs.mkdirSync(lib.STATE_DIR, { recursive: true });
  check('state dir writable', fs.existsSync(lib.STATE_DIR), lib.STATE_DIR);
} catch (error) {
  check('state dir writable', false, String(error && error.message || error));
}

const failed = checks.filter((entry) => !entry.ok);
console.log(JSON.stringify({
  platform: 'cursor', level: 'L1', version: lib.PLUGIN_VERSION,
  status: failed.length === 0 ? 'ok' : 'incomplete', checks,
}, null, 2));
if (failed.length > 0) process.exitCode = 1;
