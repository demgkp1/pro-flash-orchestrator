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

function assertNotSymlink(targetPath) {
  try {
    if (fs.lstatSync(targetPath).isSymbolicLink()) {
      throw new Error(`Refusing to operate on symbolic link: ${targetPath}`);
    }
  } catch (error) {
    if (error && error.code !== 'ENOENT') throw error;
  }
}

function checkParents(target, file) {
  let current = target;
  for (const part of ['', ...file.split('/')]) {
    if (part) current = path.join(current, part);
    assertNotSymlink(current);
  }
}

function validateRuntimePath(value) {
  if (typeof value !== 'string' || !value || path.isAbsolute(value) || /^[A-Za-z]:/.test(value)) {
    throw new Error(`Invalid runtime path: ${value}`);
  }
  const parts = value.split(/[\\/]/);
  if (parts.some((part) => !part || part === '.' || part === '..' ||
      ['.git', '.state', '.maintenance'].includes(part.toLowerCase()))) {
    throw new Error(`Protected or escaping runtime path: ${value}`);
  }
  return parts.join('/');
}

function sameFileContent(existing, next) {
  if (existing.equals(next)) return true;
  if (existing.includes(0) || next.includes(0)) return false;
  return existing.toString('utf8').replace(/\r\n/g, '\n') === next.toString('utf8').replace(/\r\n/g, '\n');
}

function readPluginName() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8')).name;
}

function assertSafeInstallDir(installDir, sourceDir, pluginName) {
  if (path.basename(installDir).toLowerCase() !== pluginName.toLowerCase()) {
    throw new Error(`Target directory must be named ${pluginName}`);
  }
  const rel = path.relative(sourceDir, installDir);
  const reverse = path.relative(installDir, sourceDir);
  if ((!rel.startsWith('..') && !path.isAbsolute(rel)) ||
      (!reverse.startsWith('..') && !path.isAbsolute(reverse))) {
    throw new Error('The install and maintenance directories must be separate');
  }
  assertNotSymlink(installDir);
  if (fs.existsSync(path.join(installDir, '.git'))) {
    throw new Error('Target is a Git checkout; relocate the complete checkout before deploying runtime files');
  }
}

function cursorRuntimeEntries() {
  const spec = JSON.parse(fs.readFileSync(path.join(ROOT, 'runtime-files.json'), 'utf8'));
  if (!Array.isArray(spec.files) || !Array.isArray(spec.adapters?.cursor)) {
    throw new Error('Invalid runtime manifest for cursor');
  }
  const targets = new Set();
  return [...spec.files, ...spec.adapters.cursor].map((file) => {
    const from = validateRuntimePath(typeof file === 'string' ? file : file.from);
    const to = validateRuntimePath(typeof file === 'string' ? file : file.to);
    if (targets.has(to)) throw new Error(`Duplicate runtime target: ${to}`);
    targets.add(to);
    return { from, to };
  });
}

function readRuntimeSource(entry, sourceDir, installDir) {
  const fromPath = path.join(ROOT, entry.from);
  if (fs.existsSync(fromPath)) {
    const content = fs.readFileSync(fromPath);
    if (entry.from === 'docs/INSTALL.md') {
      return Buffer.from(content.toString('utf8')
        .replaceAll('{{MAINTENANCE_DIR}}', sourceDir.replace(/\\/g, '/'))
        .replaceAll('{{INSTALL_DIR}}', installDir.replace(/\\/g, '/')));
    }
    return content;
  }
  const toPath = path.join(ROOT, entry.to);
  if (entry.from !== entry.to && fs.existsSync(toPath)) {
    return fs.readFileSync(toPath);
  }
  throw new Error(`Missing runtime source file: ${entry.from}`);
}

function installCursorRuntime(target, { dryRun = false } = {}) {
  const installDir = path.resolve(target);
  const sourceDir = path.resolve(ROOT);
  const name = readPluginName();
  assertSafeInstallDir(installDir, sourceDir, name);
  const targetManifest = path.join(installDir, 'plugin.json');
  if (fs.existsSync(targetManifest) && JSON.parse(fs.readFileSync(targetManifest, 'utf8')).name !== name) {
    throw new Error('Target contains a different plugin');
  }
  const prepared = cursorRuntimeEntries().map((entry) => {
    checkParents(installDir, entry.to);
    const content = readRuntimeSource(entry, sourceDir, installDir);
    return { ...entry, content, target: path.join(installDir, entry.to) };
  });
  let changed = 0;
  for (const file of prepared) {
    if (fs.existsSync(file.target) && sameFileContent(fs.readFileSync(file.target), file.content)) continue;
    changed += 1;
    if (dryRun) continue;
    fs.mkdirSync(path.dirname(file.target), { recursive: true });
    const temporary = `${file.target}.${process.pid}.${Math.random().toString(36).slice(2)}.install-tmp`;
    try {
      fs.writeFileSync(temporary, file.content, { flag: 'wx' });
      fs.renameSync(temporary, file.target);
    } finally {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
  }
  return {
    source: sourceDir,
    target: installDir,
    platform: 'cursor',
    files: prepared.length,
    bytes: prepared.reduce((total, file) => total + file.content.length, 0),
    changed,
    dryRun,
  };
}

function readExistingHooksJson(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { exists: false, data: {} };
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid JSON in ${file}: ${error.message}. Refusing to overwrite existing hooks configuration.`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid hooks.json structure in ${file}: expected a JSON object.`);
  }
  return { exists: true, data: parsed };
}

function hookEntries(installDir) {
  const template = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks', 'cursor-hooks.json'), 'utf8'));
  const normalizedDir = installDir.replace(/\\/g, '/');
  const rendered = {};
  for (const [event, entries] of Object.entries(template.hooks || {})) {
    rendered[event] = (Array.isArray(entries) ? entries : []).map((entry) => (
      entry && typeof entry.command === 'string'
        ? { ...entry, command: entry.command.replaceAll('<plugin_dir>', normalizedDir) }
        : entry
    ));
  }
  return rendered;
}

function isOurs(entry) {
  return Boolean(
    entry &&
    typeof entry.command === 'string' &&
    entry.command.replace(/\\/g, '/').toLowerCase().includes(HOOK_MARKER)
  );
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
    assertSafeInstallDir(installDir, path.resolve(ROOT), readPluginName());
    const hooksState = readExistingHooksJson(hooksFile);
    if (hooksState.exists) {
      assertNotSymlink(home);
      assertNotSymlink(hooksFile);
    }
    if (!dryRun) {
      if (hooksState.exists) {
        const next = stripHooks(hooksState.data);
        fs.writeFileSync(hooksFile, JSON.stringify(next, null, 2) + '\n');
      }
      for (const file of [rulesTarget, ...agentFiles.map((f) => f.to)]) {
        try { fs.unlinkSync(file); } catch { /* already gone */ }
      }
      if (fs.existsSync(installDir)) {
        fs.rmSync(installDir, { recursive: true, force: true });
      }
    }
    return {
      platform: 'cursor',
      action: 'uninstall',
      hooksFile,
      hooksUpdated: hooksState.exists,
      installDir,
      dryRun,
    };
  }

  const runtime = installCursorRuntime(installDir, { dryRun });
  const hooksState = readExistingHooksJson(hooksFile);
  const merged = mergeHooks(hooksState.data, installDir);

  assertNotSymlink(home);
  assertNotSymlink(hooksFile);
  assertNotSymlink(path.dirname(rulesTarget));
  assertNotSymlink(rulesTarget);
  for (const file of agentFiles) {
    assertNotSymlink(path.dirname(file.to));
    assertNotSymlink(file.to);
  }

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
