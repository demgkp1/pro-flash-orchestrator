#!/usr/bin/env node
/**
 * Claude Code L2 adapter installer.
 *
 * Merges `hooks/claude-settings-hooks.json` into `~/.claude/settings.json`
 * (or `--settings-path`) idempotently while preserving all third-party hooks,
 * and optionally manages a bounded rule block in `~/.claude/CLAUDE.md`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ADAPTER_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.dirname(path.dirname(ADAPTER_DIR));

export const CLAUDE_MD_START = '<!-- pro-flash-orchestrator:start -->';
export const CLAUDE_MD_END = '<!-- pro-flash-orchestrator:end -->';

const MANAGED_SCRIPT_RE =
  /(?:^|[\\/ "'])(?:[^\s"']*[\\/])?scripts\/(?:session-start|pre-invocation|guard-subagent|guard-write-file|guard-read-file|guard-command|post-tool-use)\.mjs(?=["'\s]|$)/i;

export const CLAUDE_MD_BLOCK = [
  CLAUDE_MD_START,
  '## Pro-Flash Orchestrator (Claude Code L2)',
  '',
  '- **Role split**: Main agent (Pro) owns architecture, benchmark code (<=2 files), and final audit. Delegate `>=3` file exploration to `Agent`/`Task` (`research` / `Explore`) and peripheral engineering (`>50` lines or `>=2` files) to `Task`/`Agent(model: "haiku")`.',
  '- **Parallel fan-out & `[SHARED-BRIEF]`**: Dispatch independent subagents in one parallel turn with disjoint file sets, and attach `[SHARED-BRIEF]` (locked interface signatures and benchmark line numbers) so workers stay aligned.',
  '- **Single-turn `[DIRECT]` & `[FORCE-PRO]`**: Put `[DIRECT]` in your user prompt for a single-turn read/write quota bypass; only `[FORCE-PRO]` in the user prompt keeps top-tier `opus` subagents.',
  '- **Escalation (`[ESCALATE]`)**: After 2 consecutive command/test failures or a `[SHARED-BRIEF]` conflict, workers stop retrying and escalate in 5 fields (`blocker | failing command | last 20 lines of error | modified files | suggested adjustment`).',
  CLAUDE_MD_END,
].join('\n');

export function claudeHome() {
  return process.env.CLAUDE_HOME || path.join(os.homedir(), '.claude');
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

function atomicWriteText(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, content, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, filePath);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* preserve original error */ }
    throw error;
  }
}

function readJsonObject(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { exists: false, data: {} };
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid JSON in ${filePath}: ${error.message}. Refusing to overwrite.`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid JSON object in ${filePath}: expected an object.`);
  }
  return { exists: true, data: parsed };
}

function isManagedCommand(command) {
  if (typeof command !== 'string' || !command.trim()) return false;
  const norm = command.replace(/\\/g, '/');
  return MANAGED_SCRIPT_RE.test(norm) || norm.toLowerCase().includes('pro-flash-orchestrator/scripts/');
}

function renderTemplateCommand(command, pluginDir) {
  const normalizedDir = path.resolve(pluginDir).replace(/\\/g, '/').replace(/\/+$/, '');
  if (!/\s/.test(normalizedDir)) {
    return command.replaceAll('<plugin_dir>', normalizedDir);
  }
  return command.replace(/<plugin_dir>(\/[^\s"']+)/g, `"${normalizedDir}$1"`)
    .replaceAll('<plugin_dir>', `"${normalizedDir}"`);
}

function loadHookTemplate(pluginDir) {
  const candidate = path.join(path.resolve(pluginDir), 'hooks', 'claude-settings-hooks.json');
  const templatePath = fs.existsSync(candidate)
    ? candidate
    : path.join(ROOT_DIR, 'hooks', 'claude-settings-hooks.json');
  const parsed = JSON.parse(fs.readFileSync(templatePath, 'utf8'));
  const rawHooks = parsed && typeof parsed.hooks === 'object' && parsed.hooks ? parsed.hooks : {};
  const rendered = {};
  for (const [event, groups] of Object.entries(rawHooks)) {
    if (!Array.isArray(groups)) continue;
    rendered[event] = groups.map((group) => ({
      ...group,
      hooks: (Array.isArray(group.hooks) ? group.hooks : []).map((hook) => (
        hook && typeof hook.command === 'string'
          ? { ...hook, command: renderTemplateCommand(hook.command, pluginDir) }
          : hook
      )),
    }));
  }
  return rendered;
}

function stripManagedFromGroupList(groups) {
  const kept = [];
  for (const group of Array.isArray(groups) ? groups : []) {
    if (!group || typeof group !== 'object') continue;
    if (Array.isArray(group.hooks)) {
      const foreignHooks = group.hooks.filter((hook) => !isManagedCommand(hook?.command));
      if (foreignHooks.length > 0) {
        kept.push({ ...group, hooks: foreignHooks });
      }
    } else if (!isManagedCommand(group.command)) {
      kept.push(group);
    }
  }
  return kept;
}

export function mergeClaudeHooks(existingSettings, pluginDir = ROOT_DIR) {
  const base = existingSettings && typeof existingSettings === 'object' && !Array.isArray(existingSettings)
    ? { ...existingSettings }
    : {};
  const ours = loadHookTemplate(pluginDir);
  const priorHooks = base.hooks && typeof base.hooks === 'object' && !Array.isArray(base.hooks)
    ? base.hooks
    : {};
  const nextHooks = {};
  const events = new Set([...Object.keys(priorHooks), ...Object.keys(ours)]);
  for (const event of events) {
    const foreign = stripManagedFromGroupList(priorHooks[event]);
    const added = Array.isArray(ours[event]) ? ours[event] : [];
    const combined = [...foreign, ...added];
    if (combined.length > 0) nextHooks[event] = combined;
  }
  base.hooks = nextHooks;
  return base;
}

export function stripClaudeHooks(existingSettings) {
  const base = existingSettings && typeof existingSettings === 'object' && !Array.isArray(existingSettings)
    ? { ...existingSettings }
    : {};
  const priorHooks = base.hooks && typeof base.hooks === 'object' && !Array.isArray(base.hooks)
    ? base.hooks
    : {};
  const nextHooks = {};
  for (const [event, groups] of Object.entries(priorHooks)) {
    const foreign = stripManagedFromGroupList(groups);
    if (foreign.length > 0) nextHooks[event] = foreign;
  }
  if (Object.keys(nextHooks).length > 0) {
    base.hooks = nextHooks;
  } else {
    delete base.hooks;
  }
  return base;
}

export function upsertClaudeMdBlock(existingText = '', block = CLAUDE_MD_BLOCK) {
  const text = String(existingText || '');
  const startIdx = text.indexOf(CLAUDE_MD_START);
  const endIdx = text.indexOf(CLAUDE_MD_END);
  if (startIdx !== -1 && endIdx !== -1 && endIdx >= startIdx) {
    const before = text.slice(0, startIdx);
    const after = text.slice(endIdx + CLAUDE_MD_END.length);
    return `${before}${block}${after}`;
  }
  const trimmed = text.replace(/\s+$/, '');
  return trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
}

export function removeClaudeMdBlock(existingText = '') {
  const text = String(existingText || '');
  const startIdx = text.indexOf(CLAUDE_MD_START);
  const endIdx = text.indexOf(CLAUDE_MD_END);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) return text;
  const before = text.slice(0, startIdx).replace(/[ \t]+$/, '');
  const after = text.slice(endIdx + CLAUDE_MD_END.length).replace(/^[ \t]*\r?\n/, '');
  const joined = `${before.replace(/\n{2,}$/, '\n')}${before && after ? '\n' : ''}${after}`.trim();
  return joined ? `${joined}\n` : '';
}

export function installClaude({
  settingsPath,
  claudeMdPath,
  noClaudeMd = false,
  dryRun = false,
  pluginDir = ROOT_DIR,
} = {}) {
  const resolvedSettings = path.resolve(settingsPath || path.join(claudeHome(), 'settings.json'));
  const resolvedClaudeMd = path.resolve(claudeMdPath || path.join(path.dirname(resolvedSettings), 'CLAUDE.md'));
  const resolvedPluginDir = path.resolve(pluginDir || ROOT_DIR);

  assertNotSymlink(path.dirname(resolvedSettings));
  assertNotSymlink(resolvedSettings);
  const settingsState = readJsonObject(resolvedSettings);
  const merged = mergeClaudeHooks(settingsState.data, resolvedPluginDir);
  const nextSettingsText = JSON.stringify(merged, null, 2) + '\n';
  const prevSettingsText = settingsState.exists ? fs.readFileSync(resolvedSettings, 'utf8') : '';
  const settingsChanged = !settingsState.exists || prevSettingsText !== nextSettingsText;

  let claudeMdChanged = false;
  if (!noClaudeMd) {
    assertNotSymlink(path.dirname(resolvedClaudeMd));
    assertNotSymlink(resolvedClaudeMd);
    const prevMd = fs.existsSync(resolvedClaudeMd) ? fs.readFileSync(resolvedClaudeMd, 'utf8') : '';
    const nextMd = upsertClaudeMdBlock(prevMd);
    claudeMdChanged = !fs.existsSync(resolvedClaudeMd) || prevMd !== nextMd;
    if (!dryRun && claudeMdChanged) {
      atomicWriteText(resolvedClaudeMd, nextMd);
    }
  }

  if (!dryRun && settingsChanged) {
    atomicWriteText(resolvedSettings, nextSettingsText);
  }

  return {
    platform: 'claude',
    action: 'install',
    pluginDir: resolvedPluginDir,
    settingsPath: resolvedSettings,
    settingsChanged,
    claudeMdPath: noClaudeMd ? null : resolvedClaudeMd,
    claudeMdChanged,
    dryRun,
  };
}

export function uninstallClaude({
  settingsPath,
  claudeMdPath,
  noClaudeMd = false,
  dryRun = false,
} = {}) {
  const resolvedSettings = path.resolve(settingsPath || path.join(claudeHome(), 'settings.json'));
  const resolvedClaudeMd = path.resolve(claudeMdPath || path.join(path.dirname(resolvedSettings), 'CLAUDE.md'));

  let settingsChanged = false;
  if (fs.existsSync(resolvedSettings)) {
    assertNotSymlink(path.dirname(resolvedSettings));
    assertNotSymlink(resolvedSettings);
    const settingsState = readJsonObject(resolvedSettings);
    const stripped = stripClaudeHooks(settingsState.data);
    const prevText = fs.readFileSync(resolvedSettings, 'utf8');
    const nextText = JSON.stringify(stripped, null, 2) + '\n';
    settingsChanged = prevText !== nextText;
    if (!dryRun && settingsChanged) {
      atomicWriteText(resolvedSettings, nextText);
    }
  }

  let claudeMdChanged = false;
  if (!noClaudeMd && fs.existsSync(resolvedClaudeMd)) {
    assertNotSymlink(path.dirname(resolvedClaudeMd));
    assertNotSymlink(resolvedClaudeMd);
    const prevMd = fs.readFileSync(resolvedClaudeMd, 'utf8');
    const nextMd = removeClaudeMdBlock(prevMd);
    claudeMdChanged = prevMd !== nextMd;
    if (!dryRun && claudeMdChanged) {
      atomicWriteText(resolvedClaudeMd, nextMd);
    }
  }

  return {
    platform: 'claude',
    action: 'uninstall',
    settingsPath: resolvedSettings,
    settingsChanged,
    claudeMdPath: noClaudeMd ? null : resolvedClaudeMd,
    claudeMdChanged,
    dryRun,
  };
}

function parseCliArgs(argv) {
  const opts = {
    settingsPath: undefined,
    claudeMdPath: undefined,
    noClaudeMd: false,
    dryRun: false,
    uninstall: false,
    pluginDir: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--settings-path') {
      if (!argv[i + 1]) throw new Error('--settings-path requires a path');
      opts.settingsPath = argv[++i];
    } else if (arg === '--claude-md') {
      if (!argv[i + 1]) throw new Error('--claude-md requires a path');
      opts.claudeMdPath = argv[++i];
    } else if (arg === '--plugin-dir') {
      if (!argv[i + 1]) throw new Error('--plugin-dir requires a path');
      opts.pluginDir = argv[++i];
    } else if (arg === '--no-claude-md') {
      opts.noClaudeMd = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--uninstall') {
      opts.uninstall = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

const isMainModule = (() => {
  try {
    if (!process.argv[1]) return false;
    const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
    return real(process.argv[1]) === real(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMainModule) {
  const opts = parseCliArgs(process.argv.slice(2));
  const result = opts.uninstall ? uninstallClaude(opts) : installClaude(opts);
  console.log(JSON.stringify(result, null, 2));
}
