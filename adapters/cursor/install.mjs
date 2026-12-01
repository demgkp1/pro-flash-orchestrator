#!/usr/bin/env node
/**
 * Cursor adapter installer (L1). Installs the runtime into
 * <cursor-home>/pro-flash-orchestrator, merges the hook registrations into
 * <cursor-home>/hooks.json (user level), and copies the rules + subagent
 * definitions into <cursor-home>/rules and <cursor-home>/agents.
 * Existing foreign hooks are preserved; only entries pointing at this
 * adapter's cursor-hook.mjs are replaced/removed.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ADAPTER_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(path.dirname(ADAPTER_DIR));
const HOOK_MARKER = 'pro-flash-orchestrator/scripts/cursor-hook.mjs';

export function cursorHome() {
  return process.env.CURSOR_HOME || path.join(os.homedir(), '.cursor');
}

function readJsonSafe(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { return {}; }
}

function hookEntries(installDir) {
  const template = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks', 'cursor-hooks.json'), 'utf8'));
  const rendered = JSON.stringify(template).replaceAll('<plugin_dir>', installDir.replace(/\\/g, '/'));
  return JSON.parse(rendered).hooks;
}

function isOurs(entry) {
  return entry && typeof entry.command === 'string' && entry.command.includes(HOOK_MARKER);
}

export function mergeHooks(existing, installDir) {
  const ours = hookEntries(installDir);
  const merged = { version: 1, hooks: {} };
  const prior = existing && typeof existing.hooks === 'object' && existing.hooks ? existing.hooks : {};
  const events = new Set([...Object.keys(prior), ...Object.keys(ours)]);
  for (const event of events) {
    const kept = (Array.isArray(prior[event]) ? prior[event] : []).filter((entry) => !isOurs(entry));
    const added = Array.isArray(ours[event]) ? ours[event] : [];
    const list = [...kept, ...added];
    if (list.length > 0) merged.hooks[event] = list;
  }
  return merged;
}

export function stripHooks(existing) {
  const merged = { version: 1, hooks: {} };
  const prior = existing && typeof existing.hooks === 'object' && existing.hooks ? existing.hooks : {};
  for (const [event, entries] of Object.entries(prior)) {
    const kept = (Array.isArray(entries) ? entries : []).filter((entry) => !isOurs(entry));
    if (kept.length > 0) merged.hooks[event] = kept;
  }
  return merged;
}

export async function installCursor({ target, dryRun = false, uninstall = false } = {}) {
  const home = cursorHome();
  const installDir = path.resolve(target || path.join(home, 'pro-flash-orchestrator'));
  const hooksFile = path.join(home, 'hooks.json');
  const rulesTarget = path.join(home, 'rules', 'pro-flash-orchestrator.mdc');
  const agentFiles = ['flash-research.md', 'flash-worker.md']
    .map((name) => ({ from: path.join(ADAPTER_DIR, 'agents', name), to: path.join(home, 'agents', name) }));

  if (uninstall) {
    const next = stripHooks(readJsonSafe(hooksFile));
    if (!dryRun) {
      fs.mkdirSync(home, { recursive: true });
      fs.writeFileSync(hooksFile, JSON.stringify(next, null, 2) + '\n');
      for (const file of [rulesTarget, ...agentFiles.map((f) => f.to)]) {
        try { fs.unlinkSync(file); } catch { /* already gone */ }
      }
    }
    return { platform: 'cursor', action: 'uninstall', hooksFile, installDir, dryRun };
  }

  const { installRuntime } = await import('../../scripts/install.mjs');
  const runtime = installRuntime(installDir, { platform: 'cursor', dryRun });
  const merged = mergeHooks(readJsonSafe(hooksFile), installDir);
  if (!dryRun) {
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(hooksFile, JSON.stringify(merged, null, 2) + '\n');
    fs.mkdirSync(path.dirname(rulesTarget), { recursive: true });
    fs.copyFileSync(path.join(ADAPTER_DIR, 'rules', 'pro-flash-orchestrator.mdc'), rulesTarget);
    for (const file of agentFiles) {
      fs.mkdirSync(path.dirname(file.to), { recursive: true });
      fs.copyFileSync(file.from, file.to);
    }
  }
  return {
    platform: 'cursor', action: 'install', installDir, hooksFile,
    rules: rulesTarget, agents: agentFiles.map((f) => f.to), runtime, dryRun,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let target = '', dryRun = false, uninstall = false;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--target') { if (!args[i + 1]) throw new Error('--target requires a path'); target = args[++i]; }
    else if (args[i] === '--dry-run') dryRun = true;
    else if (args[i] === '--uninstall') uninstall = true;
    else throw new Error(`Unknown argument: ${args[i]}`);
  }
  console.log(JSON.stringify(await installCursor({ target: target || undefined, dryRun, uninstall }), null, 2));
}
