#!/usr/bin/env node
/**
 * Shared helpers for pro-flash-orchestrator hooks (v0.7.0).
 *
 * Design rules:
 *  - Hook reads fail safely. An explicit settings save must instead surface
 *    errors to the panel; never report a partial or failed save as successful.
 *  - Nothing here writes to stdout except `output()`; hooks must emit exactly
 *    one JSON object (a stray console.log corrupts the decision).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_DIR = path.dirname(SCRIPTS_DIR);
const explicitStateDir = process.env.PRO_STATE_DIR || process.env.ARGON_STATE_DIR;
export const STATE_DIR = explicitStateDir
  ? path.resolve(explicitStateDir)
  : process.env.PLUGIN_DATA ? path.resolve(process.env.PLUGIN_DATA)
  : process.env.PRO_HARNESS === 'codex' ? path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'plugin-data', 'pro-flash-orchestrator')
  : process.env.PRO_HARNESS === 'cursor' ? path.join(process.env.CURSOR_HOME || path.join(os.homedir(), '.cursor'), 'plugin-data', 'pro-flash-orchestrator')
  : path.join(PLUGIN_DIR, '.state');
// PLUGIN_DATA is not reliably shared with sidecars. This per-user AGY data
// location survives install replacement and works with a read-only plugin.
const PANEL_SETTINGS_FILE = path.join(explicitStateDir ? STATE_DIR
  : path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'pro-flash-orchestrator'), 'worker-settings.json');
export const SESSION_DIR = path.join(STATE_DIR, 'sessions');
export const LOG_FILE = path.join(STATE_DIR, 'decisions.jsonl');
export const SPAWN_FILE = path.join(STATE_DIR, 'last_spawn.json');
export const SPAWN_LOCK = path.join(STATE_DIR, 'last_spawn.lock');
const SPAWN_TTL_MS = 10 * 60 * 1000;
export const CAPABILITIES_FILE = path.join(STATE_DIR, 'capabilities.json');
const CAPABILITIES_LOCK = `${CAPABILITIES_FILE}.lock`;
export const BYPASS_TURN_FILE = path.join(STATE_DIR, 'bypass-turn.json');
export const BYPASS_TURN_TTL_MS = 30 * 60 * 1000;
export const METRICS_FILE = path.join(STATE_DIR, 'metrics.json');
export const RUNTIME_STATUS_FILE = path.join(STATE_DIR, 'runtime-status.json');
export const BUILD_LOCK_FILE = path.join(STATE_DIR, 'build.lock');
export const UPDATE_CHECK_FILE = path.join(STATE_DIR, 'update-check.json');
export const UPDATE_CHECK_TTL_MS = 4 * 60 * 60 * 1000;
export const UPDATE_RETRY_COOLDOWN_MS = 5 * 60 * 1000;
export const PLUGIN_VERSION = (() => {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'plugin.json'), 'utf8'));
    return typeof manifest?.version === 'string' && manifest.version.trim() ? manifest.version.trim() : '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

/* ------------------------------------------------------------------- locks */

/**
 * Cross-platform spinlock using exclusive file creation ('wx').
 * Reap old locks only when their owner has exited. Never steal a live lock.
 */
const ownedLocks = new Map();

export function acquireLock(lockFile, timeoutMs = 2000) {
  const start = Date.now();
  const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() - start < timeoutMs) {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token }));
        ownedLocks.set(lockFile, token);
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        try {
          const st = fs.statSync(lockFile);
          if (Date.now() - st.mtimeMs > 3000) {
            let liveOwner = false;
            try {
              const owner = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
              if (Number.isInteger(owner.pid) && owner.pid > 0) {
                try {
                  process.kill(owner.pid, 0);
                  liveOwner = true;
                } catch (error) {
                  liveOwner = error.code !== 'ESRCH';
                }
              }
            } catch {
              /* Legacy/empty abandoned locks can still be reaped. */
            }
            if (liveOwner) {
              Atomics.wait(sleepBuffer, 0, 0, 15);
              continue;
            }
            try {
              fs.unlinkSync(lockFile);
            } catch {
              /* ignore */
            }
            continue;
          }
        } catch {
          // lock file may have just been removed by another process
          continue;
        }
        Atomics.wait(sleepBuffer, 0, 0, 15);
      } else {
        try {
          fs.mkdirSync(path.dirname(lockFile), { recursive: true });
        } catch {
          /* ignore */
        }
        Atomics.wait(sleepBuffer, 0, 0, 15);
      }
    }
  }
  return false;
}

export function releaseLock(lockFile) {
  try {
    const token = ownedLocks.get(lockFile);
    if (token && JSON.parse(fs.readFileSync(lockFile, 'utf8')).token === token) {
      fs.unlinkSync(lockFile);
    }
  } catch {
    /* ignore */
  } finally {
    ownedLocks.delete(lockFile);
  }
}

/**
 * Safe atomic write with Windows EPERM retry and copy fallback.
 */
export function safeWriteFileSync(filePath, content) {
  let tmpFile;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    tmpFile = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    fs.writeFileSync(tmpFile, content, { encoding: 'utf8', mode: 0o600 });
    let renamed = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        fs.renameSync(tmpFile, filePath);
        renamed = true;
        break;
      } catch {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
      }
    }
    if (!renamed) {
      try {
        fs.copyFileSync(tmpFile, filePath);
      } finally {
        try {
          fs.unlinkSync(tmpFile);
        } catch {
          /* ignore */
        }
      }
    }
    return true;
  } catch {
    try {
      fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600 });
      return true;
    } catch (err) {
      try {
        process.stderr.write(`[pro-flash-orchestrator] state write failed: ${filePath}: ${err && err.message}\n`);
      } catch {
        /* ignore */
      }
      return false;
    }
  } finally {
    if (tmpFile) { try { fs.unlinkSync(tmpFile); } catch {} }
  }
}

/* -------------------------------------------------------------- spawn pool */

function isRecentSpawn(spawn, now) {
  const age = now - Number(spawn?.ts);
  return Number.isFinite(age) && age >= 0 && age < SPAWN_TTL_MS;
}

export function markSubagentSpawn(parentConvId) {
  try {
    ensureStateDir();
    const locked = acquireLock(SPAWN_LOCK, 2000);
    if (!locked) return false;
    try {
      const now = Date.now();
      let pool = { pendingCount: 0, spawns: [] };
      if (fs.existsSync(SPAWN_FILE)) {
        try {
          const raw = fs.readFileSync(SPAWN_FILE, 'utf8');
          const data = JSON.parse(raw);
          if (Array.isArray(data && data.spawns)) {
            pool.spawns = data.spawns;
          } else if (data && data.parent && data.ts) {
            pool.spawns = [{ parent: String(data.parent), ts: Number(data.ts), claimedBy: null }];
          }
        } catch {
          /* ignore json parse */
        }
      }
      pool.spawns = pool.spawns.filter((spawn) => isRecentSpawn(spawn, now));
      pool.spawns.push({
        id: `${now}-${Math.random().toString(36).slice(2, 8)}`,
        parent: String(parentConvId || ''),
        ts: now,
        claimedBy: null,
      });
      pool.pendingCount = pool.spawns.filter((s) => !s.claimedBy).length;
      return safeWriteFileSync(SPAWN_FILE, JSON.stringify(pool, null, 2));
    } finally {
      if (locked) releaseLock(SPAWN_LOCK);
    }
  } catch {
    /* ignore */
  }
}

export function checkAndClaimSubagent(convId, verifiedParentId) {
  if (!convId || convId === 'unknown' || convId === 'doctor-test' || convId.startsWith('doctor-') || Boolean(process.env.PRO_TEST || process.env.ARGON_TEST)) return null;
  // A recent spawn is not identity evidence: another main session may start too.
  if (!verifiedParentId || verifiedParentId === convId) return null;
  try {
    ensureStateDir();
    const locked = acquireLock(SPAWN_LOCK, 2000);
    if (!locked) return null;
    try {
      if (!fs.existsSync(SPAWN_FILE)) return null;
      const raw = fs.readFileSync(SPAWN_FILE, 'utf8');
      const pool = JSON.parse(raw);
      if (!pool || !Array.isArray(pool.spawns)) return null;

      const now = Date.now();
      pool.spawns = pool.spawns.filter((spawn) => isRecentSpawn(spawn, now));

      // 1. check if already claimed by this convId
      const existing = pool.spawns.find((s) => s.claimedBy === convId && s.parent === verifiedParentId);
      if (existing) {
        return { isSubAgent: true, parent: existing.parent };
      }

      // Claim only a spawn belonging to the explicitly identified parent.
      const unclaimed = pool.spawns.find((s) => !s.claimedBy && s.parent === verifiedParentId);
      if (unclaimed) {
        unclaimed.claimedBy = convId;
        pool.pendingCount = pool.spawns.filter((s) => !s.claimedBy).length;
        if (!safeWriteFileSync(SPAWN_FILE, JSON.stringify(pool, null, 2))) return null;
        return { isSubAgent: true, parent: unclaimed.parent };
      }

      pool.pendingCount = pool.spawns.filter((s) => !s.claimedBy).length;
      safeWriteFileSync(SPAWN_FILE, JSON.stringify(pool, null, 2));
      return null;
    } finally {
      if (locked) releaseLock(SPAWN_LOCK);
    }
  } catch {
    return null;
  }
}

// Recover a parent only after transcript/contract evidence establishes the role.
// Claim under the spawn lock so concurrent children do not reuse another child.
function recoverSubagentParent(convId) {
  if (!convId || convId === 'unknown') return '';
  try {
    ensureStateDir();
    if (!acquireLock(SPAWN_LOCK, 2000)) return '';
    try {
      const pool = JSON.parse(fs.readFileSync(SPAWN_FILE, 'utf8'));
      if (!Array.isArray(pool?.spawns)) {
        if (!pool?.parent || !pool.ts) return '';
        pool.spawns = [{ parent: pool.parent, ts: pool.ts, claimedBy: null }];
      }
      const now = Date.now();
      const recent = pool.spawns.filter((spawn) => {
        return typeof spawn?.parent === 'string' && spawn.parent && spawn.parent !== convId &&
          isRecentSpawn(spawn, now);
      }).sort((a, b) => Number(b.ts) - Number(a.ts));
      const pending = recent.filter((entry) => !entry.claimedBy);
      // Timing cannot distinguish simultaneous parent sessions.
      const spawn = recent.find((entry) => entry.claimedBy === convId) ||
        (new Set(pending.map((entry) => entry.parent)).size === 1 ? pending[0] : null);
      if (!spawn) return '';
      if (!spawn.claimedBy) {
        spawn.claimedBy = convId;
        pool.spawns = recent;
        pool.pendingCount = recent.filter((entry) => !entry.claimedBy).length;
        if (!safeWriteFileSync(SPAWN_FILE, JSON.stringify(pool, null, 2))) return '';
      }
      return spawn.parent;
    } finally {
      releaseLock(SPAWN_LOCK);
    }
  } catch {
    return '';
  }
}

const MODES = new Set(['off', 'shadow', 'enforce']);
const MAX_LOG_BYTES = 1024 * 1024;

let CTX = null;
let HARNESS = 'antigravity';

/* ---------------------------------------------------------- harness adapter */

/**
 * Adapter contract (v0.9.0 design §4.1). Every supported host is described
 * once, here, as data: how it is detected, how its raw tool names classify
 * into the canonical tool classes the core guards consume, which worker
 * model it falls back to, and its capability level (design §3). Core logic
 * (quotas, dispatch discipline, Audit, locks, circuit breakers) only ever
 * sees the normalized payload shape produced by the per-harness normalizers
 * registered in HARNESS_NORMALIZERS below — adding a platform means adding
 * one table entry plus one normalizer, never a new branch in a guard.
 *
 * Capability levels: L2 = lifecycle hooks can intercept/rewrite tool calls
 * (hard guard); L1 = hooks/events cover only part of the surface, the rest
 * is rules; L0 = rules/skills injection only (soft constraint, no guard).
 */
export const HARNESS_ADAPTERS = {
  antigravity: {
    id: 'antigravity',
    capabilityLevel: 'L2',
    workerFallback: 'flash',
    failClosedOnError: false,
    supportsSubagentIdentity: true,
    supportsSpawnPool: true,
    usesBrainArtifacts: true,
    proRequiresUserMarker: true,
    enforcesSubagentModelEnum: true,
    // Antigravity payloads already arrive in the canonical shape.
    toolClasses: {
      read: ['read_file', 'view_file', 'view_content_chunk'],
      write: ['write_file', 'write_to_file', 'edit_file', 'replace_file_content', 'multi_replace_file_content'],
      shell: ['run_command'],
      spawn: ['invoke_subagent'],
    },
  },
  claude: {
    id: 'claude',
    capabilityLevel: 'L2',
    workerFallback: 'haiku',
    failClosedOnError: false,
    supportsSubagentIdentity: true,
    supportsSpawnPool: false,
    usesBrainArtifacts: false,
    proRequiresUserMarker: false,
    enforcesSubagentModelEnum: false,
    toolClasses: {
      read: ['Read', 'read_file', 'view_file'],
      write: ['Write', 'Edit', 'MultiEdit', 'apply_patch', 'write_file', 'edit_file'],
      shell: ['Bash', 'shell', 'exec_command', 'run_command'],
      spawn: ['Task', 'Agent', 'spawn_agent', 'invoke_subagent'],
    },
  },
  codex: {
    id: 'codex',
    capabilityLevel: 'L2',
    workerFallback: 'gpt-5-mini',
    failClosedOnError: true,
    supportsSubagentIdentity: true,
    supportsSpawnPool: false,
    usesBrainArtifacts: false,
    proRequiresUserMarker: true,
    enforcesSubagentModelEnum: false,
    toolClasses: {
      read: ['Read', 'read_file', 'view_file'],
      write: ['Write', 'Edit', 'MultiEdit', 'apply_patch', 'write_file', 'edit_file'],
      shell: ['Bash', 'shell', 'exec_command', 'run_command'],
      spawn: ['Task', 'Agent', 'spawn_agent', 'invoke_subagent'],
    },
  },
  cursor: {
    id: 'cursor',
    // Probed in docs/cursor-capabilities.md: hooks hard-gate preToolUse,
    // beforeShellExecution, beforeReadFile and subagentStart, but lack
    // caller-role identity for cross-subagent mutex and contract injection,
    // so Cursor lands as L1 (design §4.3 hybrid).
    capabilityLevel: 'L1',
    workerFallback: 'flash',
    failClosedOnError: false,
    supportsSubagentIdentity: false,
    supportsSpawnPool: false,
    usesBrainArtifacts: false,
    proRequiresUserMarker: false,
    enforcesSubagentModelEnum: false,
    toolClasses: {
      read: ['read_file', 'Read', 'view_file'],
      write: [
        'edit_file', 'write_file', 'Edit', 'Write', 'MultiEdit', 'apply_patch',
        'StrReplace', 'SearchReplace', 'Delete', 'EditNotebook',
      ],
      shell: ['run_command', 'shell', 'Shell', 'Bash', 'exec_command', 'run_terminal_cmd'],
      spawn: ['invoke_subagent', 'Task', 'Agent'],
    },
  },
  copilot: {
    id: 'copilot',
    // Instructions/skills injection only; covered by the generic Skill pack
    // (design §4.4), no runtime adapter and no guard claims.
    capabilityLevel: 'L0',
    workerFallback: 'flash',
    failClosedOnError: false,
    supportsSubagentIdentity: false,
    supportsSpawnPool: false,
    usesBrainArtifacts: false,
    proRequiresUserMarker: false,
    enforcesSubagentModelEnum: false,
    toolClasses: { read: [], write: [], shell: [], spawn: [] },
  },
};

export function adapterFor(harness = HARNESS) {
  return HARNESS_ADAPTERS[harness] || HARNESS_ADAPTERS.antigravity;
}

/** Capability level + guard posture for a harness (design §3 / §4.1). */
export function adapterCapability(harness = HARNESS) {
  const adapter = adapterFor(harness);
  return {
    harness: adapter.id,
    level: adapter.capabilityLevel,
    hardGuard: adapter.capabilityLevel === 'L2',
    partialGuard: adapter.capabilityLevel === 'L1',
  };
}

export function detectHarness(rawPayload) {
  if (Object.hasOwn(HARNESS_ADAPTERS, process.env.PRO_HARNESS)) return process.env.PRO_HARNESS;
  const raw = rawPayload && typeof rawPayload === 'object' ? rawPayload : null;
  if (!raw) return 'antigravity';
  // Cursor hook payloads carry cursor_version / generation_id / workspace_roots
  // and never the Claude/Codex session_id + tool_name pair.
  if (raw.cursor_version !== undefined || typeof raw.generation_id === 'string' ||
      Array.isArray(raw.workspace_roots)) {
    return 'cursor';
  }
  if (raw.hook_event_name || raw.session_id || raw.tool_name) {
    const model = String(raw.model || '');
    if (/claude|^(?:haiku|sonnet|opus)\b/i.test(model)) return 'claude';
    if (/gpt|codex|^o\d\b/i.test(model) || 'turn_id' in raw ||
        /^(?:spawn_agent|exec_command|shell)$/.test(String(raw.tool_name || ''))) {
      return 'codex';
    }
    return 'claude';
  }
  return 'antigravity';
}

export function getHarness() {
  return HARNESS;
}

export function compareSemver(a, b) {
  const parse = (val) => {
    if (typeof val !== 'string') return null;
    const match = val.trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)/);
    return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
  };
  const va = parse(a);
  const vb = parse(b);
  if (!va || !vb) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (va[i] > vb[i]) return 1;
    if (va[i] < vb[i]) return -1;
  }
  return 0;
}

export function readUpdateNotice(payload = CTX, {
  currentVersion = PLUGIN_VERSION,
  checkFile = UPDATE_CHECK_FILE,
  spawnWorker = true,
  now = Date.now(),
} = {}) {
  try {
    if (process.env.PRO_NO_UPDATE_CHECK === '1') return null;
    const convId = String(payload?.conversationId || payload?.session_id || '');
    if (process.env.PRO_TEST === '1' || process.env.ARGON_TEST === '1' || /^doctor-/i.test(convId)) {
      return null;
    }
    const harness = payload?._harness || (payload && Object.keys(payload).length > 0 ? detectHarness(payload) : getHarness());
    if (harness !== 'antigravity') return null;
    if (capabilitySubagent(payload)) return null;

    let data = null;
    if (fs.existsSync(checkFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(checkFile, 'utf8'));
        if (parsed && typeof parsed === 'object') data = parsed;
      } catch {
        data = null;
      }
    }

    const checkedAt = Number(data?.checkedAt || 0);
    const lastAttemptAt = Number(data?.lastAttemptAt || 0);
    const expired = !checkedAt || now - checkedAt > UPDATE_CHECK_TTL_MS;
    const attemptCoolingDown = lastAttemptAt > 0 && now - lastAttemptAt < UPDATE_RETRY_COOLDOWN_MS;
    if (expired && !attemptCoolingDown) {
      fs.mkdirSync(path.dirname(checkFile), { recursive: true });
      const stamp = {
        ...(data || {}),
        lastAttemptAt: now,
        currentVersion,
      };
      safeWriteFileSync(checkFile, JSON.stringify(stamp, null, 2));
      const tmpRoot = path.resolve(os.tmpdir()).toLowerCase();
      const isTmpState = path.resolve(checkFile).toLowerCase().startsWith(tmpRoot);
      if (spawnWorker && process.env.PRO_UPDATE_SPAWN !== '0' && (!isTmpState || process.env.PRO_ALLOW_UPDATE_WORKER === '1')) {
        try {
          const child = spawn(process.execPath, [path.join(SCRIPTS_DIR, 'check-update-worker.mjs')], {
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
            env: { ...process.env, PRO_STATE_DIR: path.dirname(checkFile) },
          });
          child.unref();
        } catch {
          // Never block hook execution if background worker fails to spawn.
        }
      }
    }

    if (data && typeof data.latestVersion === 'string' && compareSemver(data.latestVersion, currentVersion) > 0) {
      const latestVersion = data.latestVersion.trim().replace(/^v/i, '');
      const releaseUrl = typeof data.releaseUrl === 'string' && data.releaseUrl.trim()
        ? data.releaseUrl.trim()
        : 'https://github.com/demgkp1/pro-flash-orchestrator/releases/latest';
      const assetUrl = typeof data.assetUrl === 'string' ? data.assetUrl.trim() : '';
      return {
        currentVersion: String(currentVersion).replace(/^v/i, ''),
        latestVersion,
        releaseUrl,
        assetUrl,
        updateCommand: `node "${path.join(PLUGIN_DIR, 'scripts', 'update.mjs')}"`,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export const INVOCABLE_SUBAGENT_MODELS = new Set(['flash_lite', 'flash', 'pro', 'inherit']);

const isPanelModel = (model) => model === 'auto' || INVOCABLE_SUBAGENT_MODELS.has(model);

function checkedPanelSettings(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
      Reflect.ownKeys(value).length !== 1 || !Object.hasOwn(value, 'model')) {
    throw new TypeError('Expected exactly one worker setting: model');
  }
  const { model } = value;
  if (!isPanelModel(model)) {
    throw new TypeError('Worker setting must be auto, flash_lite, flash, pro or inherit');
  }
  return { model };
}

export function readPanelSettings() {
  try {
    const saved = JSON.parse(fs.readFileSync(PANEL_SETTINGS_FILE, 'utf8'));
    // Read legacy settings without rewriting them or picking between roles.
    if (saved && typeof saved === 'object' && Object.keys(saved).length === 2 &&
        Object.hasOwn(saved, 'research') && Object.hasOwn(saved, 'self')) {
      return { model: saved.research === saved.self && isPanelModel(saved.research) ? saved.research : 'auto' };
    }
    return checkedPanelSettings(saved);
  } catch { return { model: 'auto' }; }
}

export function writePanelSettings(value) {
  const settings = checkedPanelSettings(value);
  fs.mkdirSync(path.dirname(PANEL_SETTINGS_FILE), { recursive: true, mode: 0o700 });
  // Unlike best-effort hook telemetry, settings must NEVER fall back to an
  // in-place copy/write. Readers see either the old or the complete new setting.
  const tmp = `${PANEL_SETTINGS_FILE}.${randomUUID()}.tmp`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(settings, null, 2) + '\n', 'utf8');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, PANEL_SETTINGS_FILE);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* preserve the original error */ }
    throw error;
  }
  return settings;
}

function validAntigravitySubagentModel(value) {
  if (typeof value !== 'string') return '';
  const normalized = value.trim().toLowerCase();
  return INVOCABLE_SUBAGENT_MODELS.has(normalized) ? normalized : '';
}

function roleModelEnv(role) {
  return (role === 'research' ? process.env.PRO_RESEARCH_MODEL : role === 'self' ? process.env.PRO_SELF_MODEL : '') || '';
}

function agyEnvOverride(role) {
  return validAntigravitySubagentModel(roleModelEnv(role)) || validAntigravitySubagentModel(process.env.PRO_WORKER_MODEL) || null;
}

// Read-only role overrides. Neither the shared preference nor the
// lower-priority, capability-dependent Hydrogen fallback is an override.
export function panelModelOverrides() {
  return { research: agyEnvOverride('research'), self: agyEnvOverride('self') };
}

export function economicAgyModel(payload) {
  // Hydrogen main sessions inherit; all other main sessions use Flash.
  return modelNames(payload).some((name) => /hydrogen/i.test(name)) ? 'inherit' : 'flash';
}

function configuredAgyModel(role, payload) {
  const env = agyEnvOverride(role);
  if (env) return env;
  const { model } = readPanelSettings();
  if (model !== 'auto') return model;
  const hydrogen = process.env.PRO_HYDROGEN_ID && readCapabilities(payload).hasHydrogen === true
    ? validAntigravitySubagentModel(process.env.PRO_HYDROGEN_ID)
    : '';
  return hydrogen || economicAgyModel(payload);
}

export function userAllowsAgyPro(payload) {
  // AGY supplies the original user turn; never use a task's Prompt or saved state.
  return typeof payload?.lastUserInput === 'string' && /\[(?:FORCE-PRO|FORCE-ARGON)\]/i.test(payload.lastUserInput);
}

export function targetWorkerModel(harness = HARNESS, taskType = '', payload = CTX) {
  if (harness === 'antigravity') {
    const preferred = configuredAgyModel(taskType, payload);
    return preferred === 'pro' && !userAllowsAgyPro(payload) ? economicAgyModel(payload) : preferred;
  }
  const trimmedEnv = roleModelEnv(taskType).trim() || (process.env.PRO_WORKER_MODEL || '').trim();
  if (trimmedEnv) return trimmedEnv;
  // Per-platform worker fallback lives in the adapter contract table
  // (claude -> haiku, codex -> gpt-5-mini, everything else -> flash).
  return adapterFor(harness).workerFallback || 'flash';
}


/* --------------------------------------------------------- AGY capabilities */

function modelNames(payload) {
  return [payload?.modelName, payload?.model].filter((name) => typeof name === 'string' && name.trim());
}

function hasGemini4Model(payload) {
  return modelNames(payload).some((name) => /neon|argon|carbon|hydrogen|orchestrator/i.test(name));
}

// Unlike isSubAgent(), this role check never persists identity. Capability
// readers are read-only even when called before the role guard has run.
function capabilitySubagent(payload) {
  const p = payload || {};
  if (p.parentConversationId || p.callerContext?.parentConversationId || p.is_subagent ||
      (p.agent_id && p.agent_id !== p.session_id)) return true;
  const verdict = (p._harness || detectHarness(p)) === 'antigravity' ? transcriptVerdict(p.transcriptPath) : null;
  if (verdict !== null) return verdict;
  const state = p.conversationId ? readSession(p.conversationId) : {};
  if (state.isSubAgent === true && state.subagentEvidence) return true;
  const input = String(p.lastUserInput || '');
  return /^\s*\[(?:FLASH-WORKER|PRO-CONTRACT|ARGON-CONTRACT)\]/.test(input) ||
    /\n\n\[(?:PRO-CONTRACT|ARGON-CONTRACT)\]\s+(?:汇报仅限结构化摘要|【深度研报契约】|【并发调研契约】|完成后仅回复四列表格|保持紧凑回报)/.test(input) ||
    (input.includes('<SYSTEM_MESSAGE>') && (input.includes('[Message]') || input.includes('sender=')));
}

function capabilityStrategy(payload, capabilities) {
  if ((payload?._harness || detectHarness(payload)) === 'antigravity' &&
      modelNames(payload).some((name) => /hydrogen/i.test(name)) &&
      !capabilitySubagent(payload)) return 'hydrogen-main';
  if ((payload?._harness || detectHarness(payload)) === 'antigravity' &&
      modelNames(payload).some((name) => /flash/i.test(name)) && !hasGemini4Model(payload) &&
      !capabilitySubagent(payload)) return 'flash-main-relaxed';
  return capabilities.hasHydrogen ? 'hydrogen-worker' : 'flash-fallback';
}

function cachedCapabilities() {
  try {
    const data = JSON.parse(fs.readFileSync(CAPABILITIES_FILE, 'utf8'));
    if (!data || typeof data !== 'object' || typeof data.hasHydrogen !== 'boolean') return null;
    return {
      ...data,
      hasNeon: data.hasNeon === true,
      hasArgon: data.hasArgon === true,
      hasCarbon: data.hasCarbon === true,
      hasFlash: data.hasFlash === true,
      availableModels: Array.isArray(data.availableModels)
        ? data.availableModels.filter((name) => typeof name === 'string').slice(0, 128) : [],
    };
  } catch { return null; }
}

function inferredCapabilities(payload) {
  const names = modelNames(payload);
  return {
    detectedAt: 0,
    agyPpid: process.ppid,
    hasHydrogen: hasGemini4Model(payload),
    hasNeon: names.some((name) => /neon/i.test(name)),
    hasArgon: names.some((name) => /argon|orchestrator/i.test(name)),
    hasCarbon: names.some((name) => /carbon/i.test(name)),
    hasFlash: true,
    availableModels: [...new Set(names)],
    cliProbeSucceeded: false,
    source: 'payload',
  };
}

/** Cheap, read-only routing: no command, cache write, or identity update. */
export function readCapabilities(payload = CTX) {
  const cached = cachedCapabilities();
  const capabilities = cached || inferredCapabilities(payload);
  // Payload inference cannot overrule an explicit CLI denial. A failed probe
  // may be upgraded when a later session provides Gemini 4 model evidence.
  if (cached?.cliProbeSucceeded === false && hasGemini4Model(payload)) capabilities.hasHydrogen = true;
  return { ...capabilities, strategy: capabilityStrategy(payload, capabilities) };
}

function reusableCapabilities(cached, now) {
  if (!cached || !Number.isFinite(cached.detectedAt)) return false;
  const age = now - cached.detectedAt;
  return age >= 0 && (age < 60 * 60 * 1000 ||
    (cached.agyPpid === process.ppid && age < 12 * 60 * 60 * 1000));
}

function parseAvailableModels(text) {
  const clean = String(text).replace(/\x1b\[[0-9;]*m/g, '');
  let rows;
  try {
    const data = JSON.parse(clean);
    rows = Array.isArray(data) ? data : data.models || data.availableModels;
    if (!Array.isArray(rows)) return [];
    return [...new Set(rows.filter((row) => typeof row === 'string' || (row &&
      row.available !== false && row.enabled !== false && row.accessible !== false && row.entitled !== false))
      .map((row) => typeof row === 'string' ? row : row.id || row.modelId || row.name || '')
      .filter((name) => typeof name === 'string' && name.trim()).map((name) => name.trim()))].slice(0, 128);
  } catch {
    return [...new Set(clean.split(/\r?\n/)
      .filter((line) => !/unavailable|not available|disabled|denied|no access|无权限|不可用|未授权/i.test(line))
      .flatMap((line) => line.match(/\b[a-z0-9][a-z0-9._:/-]*\b/gi) || [])
      .filter((name) => /neon|hydrogen|argon|carbon|orchestrator|flash/i.test(name)))].slice(0, 128);
  }
}

/** SessionStart-only probe, shared across AGY sessions with bounded caching. */
export function detectModelCapabilities(payload = CTX, force = false) {
  if ((payload?._harness || detectHarness(payload)) !== 'antigravity' || capabilitySubagent(payload)) {
    return readCapabilities(payload);
  }
  if (!force && reusableCapabilities(cachedCapabilities(), Date.now())) return readCapabilities(payload);
  ensureStateDir();
  const locked = acquireLock(CAPABILITIES_LOCK, 2500);
  if (!locked) return readCapabilities(payload);
  try {
    const cached = cachedCapabilities();
    if (!force && reusableCapabilities(cached, Date.now())) return readCapabilities(payload);
    let capabilities;
    const started = Date.now();
    const probeTimeoutMs = 5500;
    const options = { timeout: probeTimeoutMs, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, maxBuffer: 256 * 1024 };
    try {
      let text;
      try {
        text = process.platform === 'win32'
          ? execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'agy.cmd models'], options)
          : execFileSync('agy', ['models'], options);
      }
      catch (error) {
        if (process.platform !== 'win32' || error.code === 'ETIMEDOUT' || Date.now() - started >= probeTimeoutMs) throw error;
        // Windows cannot execute a .cmd shim directly through execFileSync.
        text = execFileSync('agy', ['models'],
          { ...options, timeout: Math.max(1, probeTimeoutMs - (Date.now() - started)) });
      }
      const models = parseAvailableModels(text);
      if (models.length === 0) throw new Error('No models parsed from agy output');
      capabilities = {
        hasHydrogen: models.some((name) => /hydrogen/i.test(name)),
        hasNeon: models.some((name) => /neon/i.test(name)),
        hasArgon: models.some((name) => /argon|orchestrator/i.test(name)),
        hasCarbon: models.some((name) => /carbon/i.test(name)),
        hasFlash: models.some((name) => /flash/i.test(name)),
        availableModels: models, cliProbeSucceeded: true, source: 'cli',
      };
    } catch {
      // Retain a previously successful ACL result when a later CLI is missing.
      capabilities = cached && cached.cliProbeSucceeded !== false
        ? { ...cached, source: 'cli-cache' } : inferredCapabilities(payload);
    }
    const result = { ...capabilities, detectedAt: Date.now(), agyPpid: process.ppid };
    result.strategy = capabilityStrategy(payload, result);
    safeWriteFileSync(CAPABILITIES_FILE, JSON.stringify(result, null, 2));
    return result;
  } finally { releaseLock(CAPABILITIES_LOCK); }
}

/* ------------------------------------------------------------ quota tiers */

/**
 * Task-scale quota tiers (design §5, numbers inherited verbatim from the
 * v1 §4.2 table). Implemented ONCE in the core layer: adapters only supply
 * signals (mentioned files, keywords, git state); every guard consumes
 * tierLimits(). M is exactly the v0.8.1 behaviour.
 */
export const TIER_ORDER = ['S', 'M', 'L', 'XL'];
export const TIER_TABLE = {
  S: { directRead: 2, directWrite: 1, benchmark: 1, fanout: 2, batches: 1, auditCap: 6 },
  M: { directRead: 3, directWrite: 2, benchmark: 2, fanout: 5, batches: 1, auditCap: 10 },
  L: { directRead: 5, directWrite: 3, benchmark: 2, fanout: 5, batches: 2, auditCap: 14 },
  XL: { directRead: 8, directWrite: 4, benchmark: 2, fanout: 5, batches: 3, auditCap: 20 },
};

const isAgyHarness = (harness) => !harness || harness === 'antigravity';
const TASK_TIER_FILE = path.join(
  explicitStateDir || !isAgyHarness(process.env.PRO_HARNESS)
    ? STATE_DIR
    : path.dirname(PANEL_SETTINGS_FILE),
  'task-tier.json'
);
export const TASK_TIER_CHOICES = ['auto', ...TIER_ORDER];

function checkedTaskTierSetting(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
      Reflect.ownKeys(value).length !== 1 || !Object.hasOwn(value, 'tier')) {
    throw new TypeError('Expected exactly one task tier setting: tier');
  }
  const { tier } = value;
  if (!TASK_TIER_CHOICES.includes(tier)) {
    throw new TypeError('Task tier must be auto, S, M, L or XL');
  }
  return { tier };
}

/** Panel "task scale" setting, stored beside worker-settings.json (AGY) or STATE_DIR. */
export function readTaskTierSetting(harness = process.env.PRO_HARNESS || HARNESS) {
  try {
    const file = !explicitStateDir && !isAgyHarness(harness)
      ? path.join(STATE_DIR, 'task-tier.json')
      : TASK_TIER_FILE;
    return checkedTaskTierSetting(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch { return { tier: 'auto' }; }
}

export const ORCHESTRATOR_MODE_CHOICES = ['coexist', 'lite-full'];
const ORCHESTRATOR_MODE_FILE = path.join(path.dirname(TASK_TIER_FILE), 'orchestrator-mode.json');

function atomicWriteSettingsFile(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(data, null, 2) + '\n', 'utf8');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, filePath);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* preserve the original error */ }
    throw error;
  }
  return data;
}

export function writeTaskTierSetting(value) {
  const settings = checkedTaskTierSetting(value);
  return atomicWriteSettingsFile(TASK_TIER_FILE, settings);
}

/** Panel "orchestrator mode" setting, stored beside task-tier.json. */
export function readOrchestratorModeSetting(harness = process.env.PRO_HARNESS || HARNESS) {
  try {
    const file = !explicitStateDir && !isAgyHarness(harness)
      ? path.join(STATE_DIR, 'orchestrator-mode.json')
      : ORCHESTRATOR_MODE_FILE;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const mode = parsed && typeof parsed.mode === 'string' ? parsed.mode.trim().toLowerCase() : '';
    return ORCHESTRATOR_MODE_CHOICES.includes(mode) ? mode : 'coexist';
  } catch {
    return 'coexist';
  }
}

export function writeOrchestratorModeSetting(value) {
  if (typeof value !== 'string' || !ORCHESTRATOR_MODE_CHOICES.includes(value)) {
    throw new TypeError('Orchestrator mode must be coexist or lite-full');
  }
  return atomicWriteSettingsFile(ORCHESTRATOR_MODE_FILE, { mode: value });
}

export function resolveOrchestratorPolicy(env = process.env) {
  const fromEnv = String((env && env.PRO_ORCHESTRATOR_MODE) || '').trim().toLowerCase();
  if (ORCHESTRATOR_MODE_CHOICES.includes(fromEnv)) return fromEnv;
  const fromSetting = readOrchestratorModeSetting();
  return ORCHESTRATOR_MODE_CHOICES.includes(fromSetting) ? fromSetting : 'coexist';
}

const XL_KEYWORDS = /全仓|全仓库|整个仓库|迁移|批量|所有模块|全部模块|repo-wide|whole repo|migration|migrate|bulk|all modules/i;
const L_KEYWORDS = /重构|跨模块|前后端|多个模块|refactor|cross-module|multi-module|full-stack/i;

/** Deterministic tier signals from the user's turn text (design §4.4 v1). */
export function tierSignalsFromInput(input) {
  const text = String(input || '');
  const files = new Set();
  for (const match of text.matchAll(/[\w.-]+(?:[\\/][\w.-]+)+\.[a-zA-Z]{1,8}\b/g)) {
    files.add(match[0].toLowerCase());
  }
  for (const match of text.matchAll(/`([^`\s]{1,200})`/g)) {
    if (/[\\/]/.test(match[1]) || /\.[a-zA-Z]{1,8}$/.test(match[1])) files.add(match[1].toLowerCase());
  }
  return { fileCount: files.size, xl: XL_KEYWORDS.test(text), l: L_KEYWORDS.test(text) };
}

/** Count modified/untracked files in a workspace via `git status --porcelain`. */
export function countChangedFiles(workspace) {
  if (!workspace || typeof workspace !== 'string') return 0;
  try {
    const res = spawnSync('git', ['status', '--porcelain'], {
      cwd: workspace,
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    if (res.status === 0 && res.stdout) {
      return res.stdout.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
    }
  } catch { /* non-git workspace or git unavailable */ }
  return 0;
}

/**
 * Resolve the tier for one user turn. Explicit sources win and never
 * escalate: [SCALE=X] marker in the turn text, PRO_TASK_TIER env, then the
 * panel task-tier setting. Otherwise the heuristic: >=6 mentioned/changed
 * files or an XL keyword -> XL; 3-5 files or an L keyword -> L; exactly one
 * file and no spread keyword -> S; everything else -> M. PRO_TIER_AUTO=0
 * pins the heuristic to M.
 */
export function resolveTaskTier({ input = '', changedFiles = 0, env = process.env } = {}) {
  const marker = String(input).match(/\[SCALE=(S|M|L|XL)\]/i)?.[1]?.toUpperCase() || '';
  const envTier = String(env.PRO_TASK_TIER || '').toUpperCase();
  const panelTier = readTaskTierSetting().tier;
  const explicit = [marker, envTier, panelTier].find((value) => TIER_ORDER.includes(value)) || '';
  if (explicit) return { tier: explicit, source: 'explicit' };
  if (env.PRO_TIER_AUTO === '0') return { tier: 'M', source: 'heuristic' };
  const signals = tierSignalsFromInput(input);
  const files = Math.max(signals.fileCount, Number(changedFiles) || 0);
  if (files >= 6 || signals.xl) return { tier: 'XL', source: 'heuristic' };
  if (files >= 3 || signals.l) return { tier: 'L', source: 'heuristic' };
  if (files === 1) return { tier: 'S', source: 'heuristic' };
  return { tier: 'M', source: 'heuristic' };
}

/**
 * Effective limits for a tier under a session strategy. flash-main-relaxed
 * multiplies direct reads/writes by 2 (design §4.3 v1), and scales benchmark
 * writes proportionally capped at directWrite (so M matches v0.8.1's 4-file
 * Flash direct write limit); fan-out, batches and the Audit cap are never
 * multiplied.
 */
export function tierLimits(tier, strategy = '') {
  const base = TIER_TABLE[tier] || TIER_TABLE.M;
  const mult = strategy === 'flash-main-relaxed' ? 2 : 1;
  const directWrite = base.directWrite * mult;
  return {
    tier: TIER_TABLE[tier] ? tier : 'M',
    directRead: base.directRead * mult,
    directWrite,
    benchmark: Math.min(base.benchmark * mult, directWrite),
    fanout: base.fanout,
    batches: base.batches,
    auditCap: base.auditCap,
  };
}

/**
 * In-turn escalation (design §4.4 v1): a non-explicit tier that hits a
 * read/write cap rises one step and lets the call through, at most once per
 * turn; XL stays denied. Mutates the session state; returns true when the
 * tier rose.
 */
export function escalateTier(state) {
  if (!state || typeof state !== 'object') return false;
  if (state.tierSource === 'explicit' || state.tierEscalated === true) return false;
  const index = TIER_ORDER.indexOf(state.taskTier || 'M');
  if (index < 0 || index >= TIER_ORDER.length - 1) return false;
  state.taskTier = TIER_ORDER[index + 1];
  state.tierEscalated = true;
  return true;
}

/* --------------------------------------------------------- risk axis (§5) */

/**
 * High-risk path segments (auth, payments, migration, secrets, schema).
 * Maintained once here for every platform: matching files get NO extra
 * write quota, but Audit upgrades to full changed-line review.
 */
const HIGH_RISK_SEGMENTS = new Set([
  'auth', 'authn', 'authz', 'authentication', 'authorization', 'login', 'signin', 'session',
  'credential', 'credentials', 'secret', 'secrets', 'password', 'passwords', 'passwd',
  'token', 'tokens', 'apikey', 'api-key', 'private', 'keys', 'keystore',
  'payment', 'payments', 'pay', 'billing', 'checkout', 'invoice', 'refund',
  'migration', 'migrations', 'migrate', 'schema', 'schemas', 'ddl',
  '鉴权', '支付', '迁移', '密钥', '凭据', '密码',
]);
const HIGH_RISK_BASENAMES = new Set(['.env', 'id_rsa', 'id_ed25519', 'credentials', 'credentials.json']);

export function isHighRiskPath(file) {
  if (!file || typeof file !== 'string') return false;
  const unified = file.replace(/\\/g, '/').toLowerCase();
  const segments = unified.split('/').filter(Boolean);
  const base = segments[segments.length - 1] || '';
  if (HIGH_RISK_BASENAMES.has(base) || base.startsWith('.env.')) return true;
  return segments.some((segment) =>
    segment.split(/[._-]+/).some((token) => HIGH_RISK_SEGMENTS.has(token)));
}

/**
 * Detect AGY native Orchestrator with session stickiness and coexist/lite-full policy.
 */
export function detectNativeOrchestrator(payload, state = null, { isNewUserTurn = false, env = process.env } = {}) {
  const policy = resolveOrchestratorPolicy(env);
  if (env && env.PRO_NATIVE_ORCHESTRATOR === '1') {
    return { active: true, source: 'env-on', model: String(payload?.modelName || payload?.model || 'env'), policy };
  }
  if (env && env.PRO_NATIVE_ORCHESTRATOR === '0') {
    return { active: false, source: 'env-off', model: '', policy };
  }
  const modelNameStr = String(payload?.modelName || '').trim();
  const modelStr = String(payload?.model || '').trim();
  if (/orchestrator/i.test(modelNameStr)) {
    return { active: true, source: 'model', model: modelNameStr, policy };
  }
  if (/orchestrator/i.test(modelStr)) {
    return { active: true, source: 'model', model: modelStr, policy };
  }
  const rawModel = modelNameStr || modelStr;
  if (state?.nativeOrchestrator === true) {
    if (
      isNewUserTurn &&
      rawModel &&
      !/^auto$/i.test(rawModel) &&
      !/(?:^|[^a-z])(?:hydrogen|flash|sonnet|haiku|mini)(?:$|[^a-z])/i.test(rawModel)
    ) {
      return { active: false, source: 'none', model: rawModel, policy };
    }
    return { active: true, source: 'session-sticky', model: state.nativeOrchestratorModel || rawModel || 'orchestrator', policy };
  }
  return { active: false, source: 'none', model: rawModel, policy };
}

/** Native Orchestrator owns dispatch and file-count policy; retain other guards. */
export function isNativeOrchestrator(payload, state = null) {
  return detectNativeOrchestrator(payload, state).active;
}

export function isNativeWriteExempt(payload, state = null) {
  return detectNativeOrchestrator(payload, state).active;
}

export function isNativeReadExempt(payload, state = null) {
  const d = detectNativeOrchestrator(payload, state);
  return d.active && d.policy === 'lite-full';
}

function splitArgsCommand(cmd) {
  if (Array.isArray(cmd)) {
    return cmd
      .map((part) => {
        const s = String(part ?? '');
        return /\s/.test(s) ? JSON.stringify(s) : s;
      })
      .join(' ');
  }
  return String(cmd || '');
}

export function extractApplyPatchPaths(input) {
  const text = typeof input === 'string' ? input : String((input && (input.command || input.patch || input.input)) || '');
  const paths = [];
  for (const match of text.matchAll(/^\*\*\* (?:Update File:|Add File:|Delete File:|Move to:) (.+)\r?$/gm)) {
    paths.push(match[1].trim());
  }
  return [...new Set(paths)];
}

/**
 * Payload normalization dispatch (design §4.1). Each harness registers one
 * normalizer; the canonical shape it produces (conversationId, toolCall.name
 * in {read_file, write_file, run_command, invoke_subagent, ...}, args with
 * AGY-style fields) is the only shape core logic consumes.
 */
export function normalizeIncomingPayload(raw, harness = HARNESS) {
  if (!raw || typeof raw !== 'object') return {};
  const normalizer = HARNESS_NORMALIZERS[harness];
  return normalizer ? normalizer(raw, harness) : raw;
}

function normalizeClaudeCodexPayload(raw, harness) {
  raw._harness = harness;
  if (raw.tool_name !== undefined && raw._rawToolName === undefined) {
    raw._rawToolName = raw.tool_name;
  }
  if (raw._rawToolInput === undefined) {
    raw._rawToolInput =
      raw.tool_input && typeof raw.tool_input === 'object' ? { ...raw.tool_input } : {};
  }

  // Codex uses parent_tool_use_id to correlate tool calls, not to identify workers.
  const subId = raw.agent_id || (harness === 'claude' ? raw.parent_tool_use_id : '') || (raw.is_subagent ? 'sub' : '');
  if (!raw.conversationId) {
    raw.conversationId = subId
      ? `${raw.session_id || 'unknown'}:sub:${subId}`
      : raw.session_id || 'unknown';
  }
  if (subId && !raw.parentConversationId) {
    raw.parentConversationId = String(raw.session_id || 'parent');
  }
  if (!raw.workspacePaths) {
    raw.workspacePaths = raw.cwd ? [raw.cwd] : [process.cwd()];
  }
  if (raw.transcriptPath === undefined) {
    raw.transcriptPath = raw.transcript_path || '';
  }
  if (raw.modelName === undefined) {
    raw.modelName = raw.model || '';
  }
  if (raw.lastUserInput === undefined) {
    raw.lastUserInput = raw.prompt || raw.user_prompt || '';
  }
  if (!raw.lastUserInput && raw.conversationId && raw.conversationId !== 'unknown') {
    const sess = readSession(raw.session_id || raw.conversationId);
    if (sess && sess.lastUserInput) {
      raw.lastUserInput = sess.lastUserInput;
    }
  }

  if (!raw.toolCall && raw.tool_name) {
    const rawTool = String(raw.tool_name);
    const input = raw.tool_input && typeof raw.tool_input === 'object'
      ? raw.tool_input
      : rawTool === 'apply_patch' && typeof raw.tool_input === 'string' ? { input: raw.tool_input } : {};
    const classes = adapterFor(harness).toolClasses;

    if (classes.read.includes(rawTool)) {
      const filePath = input.file_path || input.path || input.AbsolutePath || input.Path || input.FilePath || '';
      const args = {
        ...input,
        ...(filePath ? { AbsolutePath: filePath, Path: filePath, filePath } : {}),
      };
      if (input.offset !== undefined || input.limit !== undefined) {
        const startLine = Number(input.offset || 1);
        if (Number.isFinite(startLine)) {
          args.StartLine = startLine;
          if (input.limit !== undefined && input.limit !== null && Number(input.limit) > 0) {
            args.EndLine = startLine + Number(input.limit) - 1;
          }
        }
      }
      raw.toolCall = { name: 'read_file', args };
    } else if (classes.write.includes(rawTool)) {
      const patchPaths = rawTool === 'apply_patch' ? extractApplyPatchPaths(input) : [];
      if (rawTool === 'apply_patch') raw._patchPaths = patchPaths;
      const targetPath =
        patchPaths[0] ||
        input.file_path ||
        input.path ||
        input.Path ||
        input.AbsolutePath ||
        input.TargetFile ||
        '';
      raw.toolCall = {
        name: 'write_file',
        args: {
          ...input,
          ...(targetPath ? { Path: targetPath } : {}),
        },
      };
    } else if (classes.shell.includes(rawTool)) {
      const cmd = splitArgsCommand(input.command || input.cmd || input.CommandLine || input.Command || '');
      raw.toolCall = {
        name: 'run_command',
        args: { ...input, CommandLine: cmd },
      };
    } else if (classes.spawn.includes(rawTool)) {
      const subType = String(input.subagent_type || input.agent_type || input.TypeName || 'self').toLowerCase();
      const typeName =
        subType.includes('explore') || subType.includes('research') || subType.includes('plan')
          ? 'research'
          : 'self';
      const model = input.model || input.Model || 'inherit';
      const prompt = input.message !== undefined ? input.message : input.prompt !== undefined ? input.prompt : input.Prompt !== undefined ? input.Prompt : '';
      raw.toolCall = {
        name: 'invoke_subagent',
        args: {
          ...input,
          TypeName: typeName,
          Model: model,
          Prompt: String(prompt || ''),
        },
      };
    } else {
      raw.toolCall = { name: rawTool, args: { ...input } };
    }
  }

  return raw;
}

/**
 * Cursor hook payloads (design §4.3) mix generic `preToolUse` (`tool_name` +
 * `tool_input`) with event-specific shapes (`beforeShellExecution`,
 * `beforeReadFile`, `subagentStart`, `afterFileEdit`, `beforeSubmitPrompt`).
 * Normalization maps gateable events onto the canonical `toolCall` shape,
 * supports both `offset`/`limit` and `start_line`/`end_line` read slices,
 * and falls back to the session's `lastUserInput` when an event omits prompt text.
 */
const canonicalToolKey = (name) => String(name || '').trim().replace(/[\s_-]+/g, '').toLowerCase();

function normalizeCursorPayload(raw, harness) {
  raw._harness = harness;
  if (raw._rawToolInput === undefined) {
    raw._rawToolInput = raw.tool_input && typeof raw.tool_input === 'object' ? { ...raw.tool_input } : {};
  }
  if (!raw.conversationId) {
    raw.conversationId = raw.conversation_id || raw.conversationId || 'unknown';
  }
  if (!raw.workspacePaths) {
    raw.workspacePaths = Array.isArray(raw.workspace_roots) && raw.workspace_roots.length > 0
      ? raw.workspace_roots : [process.cwd()];
  }
  if (raw.transcriptPath === undefined) raw.transcriptPath = raw.transcript_path || '';
  if (raw.modelName === undefined) raw.modelName = raw.model || '';
  if (raw.lastUserInput === undefined) {
    const directPrompt = typeof raw.prompt === 'string' ? raw.prompt
      : typeof raw.text === 'string' ? raw.text : '';
    if (directPrompt || String(raw.hook_event_name || '') === 'beforeSubmitPrompt') {
      raw.lastUserInput = directPrompt;
    } else {
      raw.lastUserInput = readSession(raw.conversationId)?.lastUserInput || '';
    }
  }

  if (!raw.toolCall) {
    const event = String(raw.hook_event_name || '');
    if (event === 'preToolUse' && raw.tool_name) {
      // Generic tool gate: tool_name/tool_input mirror the Claude-Codex shape.
      const rawTool = String(raw.tool_name || '');
      if (raw._rawToolName === undefined) raw._rawToolName = rawTool;
      const toolKey = canonicalToolKey(rawTool);
      const input = raw.tool_input && typeof raw.tool_input === 'object'
        ? raw.tool_input
        : toolKey === 'applypatch' && typeof raw.tool_input === 'string' ? { input: raw.tool_input } : {};
      raw._rawToolInput = { ...input };
      const classes = adapterFor(harness).toolClasses;
      const matchesClass = (list) => Array.isArray(list) && list.some((entry) => canonicalToolKey(entry) === toolKey);

      if (matchesClass(classes.shell)) {
        const cmd = splitArgsCommand(input.command || input.cmd || '');
        raw.toolCall = { name: 'run_command', args: { ...input, CommandLine: cmd } };
      } else if (matchesClass(classes.read)) {
        const filePath = input.file_path || input.path || input.AbsolutePath || input.Path || input.FilePath || '';
        const args = { ...input, ...(filePath ? { AbsolutePath: filePath, Path: filePath, filePath } : {}) };
        if (input.start_line !== undefined || input.end_line !== undefined) {
          const startLine = Number(input.start_line);
          const endLine = Number(input.end_line);
          if (Number.isFinite(startLine) && startLine > 0) args.StartLine = startLine;
          if (Number.isFinite(endLine) && endLine > 0) args.EndLine = endLine;
        } else if (input.offset !== undefined || input.limit !== undefined) {
          const startLine = Number(input.offset || 1);
          if (Number.isFinite(startLine)) {
            args.StartLine = startLine;
            if (input.limit !== undefined && input.limit !== null && Number(input.limit) > 0) {
              args.EndLine = startLine + Number(input.limit) - 1;
            }
          }
        }
        raw.toolCall = { name: 'read_file', args };
      } else if (matchesClass(classes.write)) {
        const isPatch = toolKey === 'applypatch';
        const patchPaths = isPatch ? extractApplyPatchPaths(input) : [];
        if (isPatch) raw._patchPaths = patchPaths;
        const targetPath = patchPaths[0] || input.file_path || input.path || input.AbsolutePath ||
          input.target_file || input.target_notebook || input.notebook_path ||
          input.Path || input.TargetFile || input.FilePath || '';
        raw.toolCall = { name: 'write_file', args: { ...input, ...(targetPath ? { Path: targetPath } : {}) } };
      } else if (matchesClass(classes.spawn)) {
        const subType = String(input.subagent_type || input.agent_type || 'self').toLowerCase();
        const typeName = subType.includes('explore') || subType.includes('research') || subType.includes('plan')
          ? 'research' : 'self';
        const prompt = input.prompt !== undefined ? input.prompt
          : input.task !== undefined ? input.task
            : input.message !== undefined ? input.message : input.description || '';
        raw.toolCall = {
          name: 'invoke_subagent',
          args: { ...input, TypeName: typeName, Model: input.model || 'inherit', Prompt: String(prompt || '') },
        };
      } else {
        raw.toolCall = { name: rawTool, args: { ...input } };
      }
    } else if (event === 'beforeShellExecution' || event === 'beforeMCPExecution') {
      const cmd = typeof raw.command === 'string' ? raw.command
        : splitArgsCommand(raw.command || raw.tool_input?.command || '');
      raw.toolCall = { name: 'run_command', args: { ...raw._rawToolInput, CommandLine: cmd } };
      if (raw.tool_name !== undefined && raw._rawToolName === undefined) raw._rawToolName = raw.tool_name;
    } else if (event === 'afterFileEdit') {
      const filePath = raw.file_path || raw.tool_input?.file_path || '';
      raw.toolCall = {
        name: 'write_file',
        args: { ...(filePath ? { Path: filePath } : {}) },
        observeOnly: true,
      };
    } else if (event === 'beforeReadFile') {
      const filePath = raw.file_path || raw.tool_input?.file_path || '';
      raw.toolCall = {
        name: 'read_file',
        args: { ...(filePath ? { AbsolutePath: filePath, Path: filePath, filePath } : {}) },
        observeOnly: true,
      };
    }
  }
  return raw;
}

const HARNESS_NORMALIZERS = {
  claude: normalizeClaudeCodexPayload,
  codex: normalizeClaudeCodexPayload,
  cursor: normalizeCursorPayload,
};

/* ------------------------------------------------------------------ input */

export function readPayload() {
  HARNESS = 'antigravity';
  try {
    if (process.stdin.isTTY) return {};
    const raw = fs.readFileSync(0, 'utf8');
    if (!raw || !raw.trim()) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    HARNESS = detectHarness(parsed);
    return normalizeIncomingPayload(parsed, HARNESS);
  } catch {
    HARNESS = 'antigravity';
    return {};
  }
}

export function getArgs(payload) {
  const args = payload && payload.toolCall && payload.toolCall.args;
  return args && typeof args === 'object' ? args : {};
}

export function toolName(payload) {
  return String((payload && payload.toolCall && payload.toolCall.name) || '');
}

export function lastUserInput(payload) {
  return String((payload && payload.lastUserInput) || '');
}

export function mentions(payload, token) {
  return lastUserInput(payload).toLowerCase().includes(String(token).toLowerCase());
}

/**
 * A hook running inside a sub-agent can be identified three ways, in order:
 *   1. `parentConversationId` / `callerContext.parentConversationId` (contract);
 *   2. the conversation transcript: a sub-agent's step 0 is a SYSTEM message
 *      carrying `[Message] ... sender=<parent>` (verified on 41 real Antigravity
 *      transcripts: main conversations start with USER_EXPLICIT/USER_INPUT);
 *   3. only when the transcript does not exist yet, a `[FLASH-WORKER]` /
 *      `[ARGON-CONTRACT]` prefix in lastUserInput.
 *
 * The transcript is authoritative when readable, because `lastUserInput` is the
 * *user's* message for a main agent and a user may paste those tokens.
 */
const PARENT_SENDER_RE = /\bsender=([a-zA-Z0-9._:-]+)/;
const PARENT_MARKER_RE = /\[PRO-PARENT:([a-zA-Z0-9._:-]+)\]/;
const workerParentId = (text) => text.match(PARENT_MARKER_RE)?.[1] || text.match(PARENT_SENDER_RE)?.[1] || '';

function transcriptIdentity(rawPath) {
  try {
    if (!rawPath || typeof rawPath !== 'string' || !fs.existsSync(rawPath)) return null;
    const fd = fs.openSync(rawPath, 'r');
    let text;
    try {
      const buf = Buffer.alloc(65536);
      const bytesRead = fs.readSync(fd, buf, 0, 65536, 0);
      text = buf.toString('utf8', 0, bytesRead);
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore close error */
      }
    }

    if (!text.trim()) return null;

    const lines = text.split(/\r?\n/).filter(Boolean);
    let parsedAnyStep = false;

    for (let i = 0; i < Math.min(lines.length, 10); i += 1) {
      let step = null;
      try {
        step = JSON.parse(lines[i]);
      } catch {
        const srcMatch = lines[i].match(/"source"\s*:\s*"([^"]+)"/);
        if (srcMatch) {
          // Preserve markers when the first SYSTEM line exceeds the 64 KB read.
          step = { source: srcMatch[1], content: lines[i] };
        }
      }

      if (step && typeof step === 'object') {
        parsedAnyStep = true;
        const source = String(step.source || '');
        if (source === 'USER_EXPLICIT' || source === 'USER_INPUT') {
          return { verdict: false, parentId: '' };
        }
        if (source === 'SYSTEM_SDK') {
          continue;
        }
        if (source === 'SYSTEM') {
          const content = typeof step.content === 'string' ? step.content : JSON.stringify(step.content || '');
          if (
            content.includes('[Message]') ||
            content.includes('sender=') ||
            content.includes('[FLASH-WORKER]') ||
            content.includes('[PRO-CONTRACT]') ||
            content.includes('[ARGON-CONTRACT]')
          ) {
            return { verdict: true, parentId: workerParentId(content) };
          }
        }
      }
    }

    if (!parsedAnyStep) {
      if ((text.includes('<SYSTEM_MESSAGE>') && (text.includes('[Message]') || text.includes('sender='))) ||
          /\[(?:FLASH-WORKER|PRO-CONTRACT|ARGON-CONTRACT)\]/.test(text)) {
        return { verdict: true, parentId: workerParentId(text) };
      }
    }

    return { verdict: false, parentId: '' };
  } catch {
    return null;
  }
}

function transcriptVerdict(rawPath) {
  return transcriptIdentity(rawPath)?.verdict ?? null;
}

export function isSubAgent(payload) {
  try {
    const p = payload || {};
    const convId = String((p && p.conversationId) || '');
    const isDoctor = convId === 'doctor-test' || convId.startsWith('doctor-') || Boolean(process.env.PRO_TEST || process.env.ARGON_TEST);
    const sess = convId && convId !== 'unknown' ? readSession(convId) : {};
    const ctx = p.callerContext;
    const parent = p.parentConversationId || (ctx && typeof ctx === 'object' && ctx.parentConversationId);
    const remember = (evidence, parentId = '') => {
      const resolvedParent = parentId || sess.parentConversationId ||
        (!isDoctor && HARNESS === 'antigravity' ? recoverSubagentParent(convId) : '');
      if (sess.isSubAgent === true && sess.subagentEvidence === evidence &&
          (!resolvedParent || sess.parentConversationId === String(resolvedParent))) return;
      if (convId && convId !== 'unknown' && !isDoctor && HARNESS === 'antigravity') {
        if (parentId && !sess.subagentEvidence) checkAndClaimSubagent(convId, String(parentId));
        updateSession(convId, (state) => {
          state.isSubAgent = true;
          state.subagentEvidence = evidence;
          if (resolvedParent) state.parentConversationId = String(resolvedParent);
        });
      }
    };

    if (parent) {
      remember('parent', parent);
      return true;
    }

    const identity = HARNESS === 'antigravity' ? transcriptIdentity(p.transcriptPath) : null;
    const verdict = identity?.verdict ?? null;
    if (verdict === true) {
      remember('transcript', identity.parentId);
      return true;
    }
    if (verdict === false) {
      if (convId && convId !== 'unknown' && !isDoctor && (sess.isSubAgent !== false || sess.subagentEvidence)) {
        updateSession(convId, (s) => {
          s.isSubAgent = false;
          delete s.subagentEvidence;
          delete s.parentConversationId;
        });
      }
      return false;
    }

    // Ignore legacy cached positives: they may have come from the global spawn
    // heuristic. Newly cached roles carry their actual source of evidence.
    const input = String(p.lastUserInput || '');
    const senderParent = workerParentId(input);
    const contractInput =
      (input.includes('<SYSTEM_MESSAGE>') && (input.includes('[Message]') || input.includes('sender='))) ||
      /^\s*\[(?:FLASH-WORKER|PRO-CONTRACT|ARGON-CONTRACT)\]/.test(input) ||
      /\n\n\[(?:PRO-CONTRACT|ARGON-CONTRACT)\]\s+(?:汇报仅限结构化摘要|【深度研报契约】|【并发调研契约】|完成后仅回复四列表格|保持紧凑回报)/.test(input);
    if (!isDoctor && sess.isSubAgent === true && sess.subagentEvidence) {
      remember(sess.subagentEvidence, sess.parentConversationId || (contractInput ? senderParent : ''));
      return true;
    }

    // Cold-start sub-agent: system message wrapper or prefixed/appended contract marker.
    if (contractInput) {
      remember('contract', senderParent);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------- mode */

/**
 * off     -> do nothing at all (still logs nothing)
 * shadow  -> compute the decision, log it, but never change behaviour
 * enforce -> apply
 * Resolution order: PRO_MODE env > ARGON_MODE env > .state/mode.json > "enforce".
 */
export function currentMode() {
  const fromEnv = String(process.env.PRO_MODE || process.env.ARGON_MODE || '').trim().toLowerCase();
  if (MODES.has(fromEnv)) return fromEnv;
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'mode.json'), 'utf8'));
    const m = String((cfg && cfg.mode) || '').trim().toLowerCase();
    if (MODES.has(m)) return m;
  } catch {
    /* no config -> default */
  }
  return 'enforce';
}

let initializedStateDir = '';

export function ensureStateDir() {
  if (initializedStateDir === STATE_DIR) return;
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
    fs.mkdirSync(SESSION_DIR, { recursive: true, mode: 0o700 });
    initializedStateDir = STATE_DIR;
  } catch {
    /* read-only install: logging becomes a no-op */
  }
}

export function isProtectedStateFile(filePath) {
  const base = basenameOf(filePath);
  return base === 'mode.json' || base === 'bypass-turn.json';
}

const DISARMED_BYPASS_TURN = Object.freeze({
  armed: false,
  armedAt: 0,
  expiresAt: 0,
  remainingMs: 0,
  source: '',
});

export function readBypassTurn(now = Date.now()) {
  try {
    const data = JSON.parse(fs.readFileSync(BYPASS_TURN_FILE, 'utf8'));
    const armedAt = Number(data && data.armedAt);
    const ttlMs = Number(data && data.ttlMs);
    if (!Number.isFinite(armedAt) || armedAt <= 0 || !Number.isFinite(ttlMs) || ttlMs <= 0) {
      return { ...DISARMED_BYPASS_TURN };
    }
    const expiresAt = armedAt + ttlMs;
    const remainingMs = expiresAt - now;
    if (remainingMs <= 0) {
      return { ...DISARMED_BYPASS_TURN };
    }
    return {
      armed: true,
      armedAt,
      expiresAt,
      remainingMs,
      source: String((data && data.source) || ''),
    };
  } catch {
    return { ...DISARMED_BYPASS_TURN };
  }
}

export function armBypassTurn({ ttlMs = BYPASS_TURN_TTL_MS, source = 'panel', now = Date.now() } = {}) {
  ensureStateDir();
  const effectiveNow = Number.isFinite(Number(now)) && Number(now) > 0 ? Number(now) : Date.now();
  const effectiveTtl = Number.isFinite(Number(ttlMs)) ? Number(ttlMs) : BYPASS_TURN_TTL_MS;
  const effectiveSource = String(source || 'panel');
  safeWriteFileSync(
    BYPASS_TURN_FILE,
    JSON.stringify({ armedAt: effectiveNow, ttlMs: effectiveTtl, source: effectiveSource }, null, 2)
  );
  return readBypassTurn(effectiveNow);
}

export function clearBypassTurn() {
  try {
    fs.unlinkSync(BYPASS_TURN_FILE);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      /* ignore */
    }
  }
  return { armed: false };
}

export function consumeBypassTurn(convId = '', now = Date.now()) {
  void convId;
  const lockFile = `${BYPASS_TURN_FILE}.lock`;
  ensureStateDir();
  if (!acquireLock(lockFile, 1000)) {
    return { consumed: false, source: '' };
  }
  try {
    const state = readBypassTurn(now);
    if (!state.armed) {
      return { consumed: false, source: '' };
    }
    try {
      fs.unlinkSync(BYPASS_TURN_FILE);
    } catch {
      /* ignore */
    }
    return { consumed: true, source: state.source };
  } finally {
    releaseLock(lockFile);
  }
}

export function userRequestsDirect(payload) {
  return /\[DIRECT\]/i.test(lastUserInput(payload));
}

function defaultMetrics(parsed) {
  const p = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  return {
    version: 1,
    totals: p.totals && typeof p.totals === 'object' && !Array.isArray(p.totals) ? p.totals : {},
    daily: p.daily && typeof p.daily === 'object' && !Array.isArray(p.daily) ? p.daily : {},
    sessions: p.sessions && typeof p.sessions === 'object' && !Array.isArray(p.sessions) ? p.sessions : {},
  };
}

export function readMetrics() {
  try {
    return defaultMetrics(JSON.parse(fs.readFileSync(METRICS_FILE, 'utf8')));
  } catch {
    return defaultMetrics(null);
  }
}

export function recordMetric(delta = {}, { convId = '', now = Date.now() } = {}) {
  ensureStateDir();
  const lockFile = `${METRICS_FILE}.lock`;
  if (!acquireLock(lockFile, 800)) return false;
  try {
    const metrics = readMetrics();
    const dayKey = new Date(now).toISOString().slice(0, 10);
    if (!metrics.daily[dayKey] || typeof metrics.daily[dayKey] !== 'object' || Array.isArray(metrics.daily[dayKey])) {
      metrics.daily[dayKey] = {};
    }
    const conv8 = String(convId || '').trim().slice(0, 8);
    if (conv8) {
      if (!metrics.sessions[conv8] || typeof metrics.sessions[conv8] !== 'object' || Array.isArray(metrics.sessions[conv8])) {
        metrics.sessions[conv8] = {};
      }
      metrics.sessions[conv8].updatedAt = now;
      metrics.sessions[conv8].harness = HARNESS;
    }
    if (delta && typeof delta === 'object') {
      for (const [k, v] of Object.entries(delta)) {
        if (typeof v !== 'number' || !Number.isFinite(v)) continue;
        metrics.totals[k] = (Number(metrics.totals[k]) || 0) + v;
        metrics.daily[dayKey][k] = (Number(metrics.daily[dayKey][k]) || 0) + v;
        if (conv8) {
          metrics.sessions[conv8][k] = (Number(metrics.sessions[conv8][k]) || 0) + v;
        }
      }
    }
    const dayKeys = Object.keys(metrics.daily).sort();
    if (dayKeys.length > 14) {
      for (const oldKey of dayKeys.slice(0, dayKeys.length - 14)) {
        delete metrics.daily[oldKey];
      }
    }
    const sessEntries = Object.entries(metrics.sessions);
    if (sessEntries.length > 50) {
      sessEntries.sort((a, b) => (Number(b[1]?.updatedAt) || 0) - (Number(a[1]?.updatedAt) || 0));
      const kept = {};
      for (const [id, data] of sessEntries.slice(0, 50)) kept[id] = data;
      metrics.sessions = kept;
    }
    return safeWriteFileSync(METRICS_FILE, JSON.stringify(metrics, null, 2));
  } catch {
    return false;
  } finally {
    releaseLock(lockFile);
  }
}

function defaultRuntimeStatus(parsed) {
  const p = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  return {
    ...p,
    orchestrator: p.orchestrator && typeof p.orchestrator === 'object' && !Array.isArray(p.orchestrator) ? p.orchestrator : null,
    routeFallback: p.routeFallback && typeof p.routeFallback === 'object' && !Array.isArray(p.routeFallback) ? p.routeFallback : null,
    updatedAt: Number(p.updatedAt) || 0,
  };
}

export function readRuntimeStatus() {
  try {
    return defaultRuntimeStatus(JSON.parse(fs.readFileSync(RUNTIME_STATUS_FILE, 'utf8')));
  } catch {
    return defaultRuntimeStatus(null);
  }
}

export function updateRuntimeStatus(mutatorOrPatch) {
  ensureStateDir();
  const lockFile = `${RUNTIME_STATUS_FILE}.lock`;
  if (!acquireLock(lockFile, 1000)) return null;
  try {
    const current = readRuntimeStatus();
    let next;
    if (typeof mutatorOrPatch === 'function') {
      next = mutatorOrPatch(current);
      if (next === undefined) next = current;
    } else if (mutatorOrPatch && typeof mutatorOrPatch === 'object' && !Array.isArray(mutatorOrPatch)) {
      next = { ...current, ...mutatorOrPatch };
    } else {
      next = current;
    }
    const finalStatus = defaultRuntimeStatus({ ...next, updatedAt: Date.now() });
    return safeWriteFileSync(RUNTIME_STATUS_FILE, JSON.stringify(finalStatus, null, 2)) ? finalStatus : null;
  } catch {
    return null;
  } finally {
    releaseLock(lockFile);
  }
}

export function clearRouteFallbackStatus() {
  updateRuntimeStatus({ routeFallback: null });
  let clearedSessions = 0;
  try {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    const files = fs.existsSync(SESSION_DIR) ? fs.readdirSync(SESSION_DIR) : [];
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const fullPath = path.join(SESSION_DIR, file);
      try {
        const st = fs.statSync(fullPath);
        if (st.mtimeMs < cutoff) continue;
        const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || !parsed.routeFallback) continue;
        const convId = file.slice(0, -5);
        let didClear = false;
        const updated = updateSession(convId, (s) => {
          if (s.routeFallback !== null) {
            s.routeFallback = null;
            didClear = true;
          }
        });
        if (updated && didClear) clearedSessions += 1;
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  return { cleared: true, clearedSessions };
}

function isDeadOrCorruptLock(lockPath) {
  try {
    const owner = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (!owner || !Number.isInteger(owner.pid) || owner.pid <= 0) return true;
    try {
      process.kill(owner.pid, 0);
      return false;
    } catch (err) {
      return Boolean(err && err.code === 'ESRCH');
    }
  } catch {
    return true;
  }
}

function isLockStale(lockPath, now, staleMs = 3000) {
  const st = fs.statSync(lockPath);
  if (now - st.mtimeMs > staleMs) return true;
  return isDeadOrCorruptLock(lockPath);
}

function listLockFiles() {
  const results = [];
  for (const dir of [STATE_DIR, SESSION_DIR]) {
    try {
      if (!fs.existsSync(dir)) continue;
      for (const file of fs.readdirSync(dir)) {
        if (file.endsWith('.lock')) results.push(path.join(dir, file));
      }
    } catch {
      /* ignore */
    }
  }
  return results;
}

function hasNonEmptyBatchClaims(parsed) {
  const claims = parsed && parsed.batchFileClaims;
  return Boolean(claims && typeof claims === 'object' && !Array.isArray(claims) && Object.keys(claims).length > 0);
}

export function inspectLocks(now = Date.now()) {
  let totalLocks = 0;
  let staleLocks = 0;
  for (const lockPath of listLockFiles()) {
    try {
      const stale = isLockStale(lockPath, now, 3000);
      totalLocks += 1;
      if (stale) staleLocks += 1;
    } catch {
      /* ignore vanished lock */
    }
  }
  const buildLockActive = fs.existsSync(BUILD_LOCK_FILE);
  let activeBatchClaimsSessions = 0;
  try {
    if (fs.existsSync(SESSION_DIR)) {
      for (const file of fs.readdirSync(SESSION_DIR)) {
        if (!file.endsWith('.json')) continue;
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(SESSION_DIR, file), 'utf8'));
          if (hasNonEmptyBatchClaims(parsed)) activeBatchClaimsSessions += 1;
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* ignore */
  }
  return { totalLocks, staleLocks, buildLockActive, activeBatchClaimsSessions };
}

export function cleanStaleLocks({ includeBatchClaims = false, forceAllClaims = false, forceStaleMs = 3000, now = Date.now() } = {}) {
  let removedLocks = 0;
  let remainingLocks = 0;
  for (const lockPath of listLockFiles()) {
    try {
      if (isLockStale(lockPath, now, forceStaleMs)) {
        try {
          fs.unlinkSync(lockPath);
          removedLocks += 1;
        } catch (err) {
          if (!err || err.code !== 'ENOENT') remainingLocks += 1;
        }
      } else {
        remainingLocks += 1;
      }
    } catch {
      /* ignore vanished lock */
    }
  }
  let clearedClaimSessions = 0;
  if (includeBatchClaims) {
    try {
      if (fs.existsSync(SESSION_DIR)) {
        for (const file of fs.readdirSync(SESSION_DIR)) {
          if (!file.endsWith('.json')) continue;
          const fullPath = path.join(SESSION_DIR, file);
          try {
            const st = fs.statSync(fullPath);
            const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
            if (!hasNonEmptyBatchClaims(parsed)) continue;
            if (!forceAllClaims && now - st.mtimeMs <= 5 * 60 * 1000) continue;
            const convId = file.slice(0, -5);
            let cleared = false;
            const updated = updateSession(convId, (s) => {
              if (hasNonEmptyBatchClaims(s)) {
                s.batchFileClaims = {};
                cleared = true;
              }
            });
            if (updated && cleared) clearedClaimSessions += 1;
          } catch {
            /* ignore */
          }
        }
      }
    } catch {
      /* ignore */
    }
  }
  return { removedLocks, clearedClaimSessions, remainingLocks };
}

export function pruneStaleSessions() {
  try {
    ensureStateDir();
    const now = Date.now();
    const maxAgeMs = 14 * 24 * 60 * 60 * 1000;
    const files = fs.readdirSync(SESSION_DIR);
    for (const file of files) {
      if (!file.endsWith('.json') && !file.endsWith('.lock')) continue;
      const fullPath = path.join(SESSION_DIR, file);
      try {
        const st = fs.statSync(fullPath);
        if (now - st.mtimeMs <= maxAgeMs) continue;
        if (file.endsWith('.lock') && !isDeadOrCorruptLock(fullPath)) continue;
        fs.unlinkSync(fullPath);
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
}

/* ------------------------------------------------------------------- exemptions & path */

export const EXEMPT_SEGMENTS = new Set([
  'node_modules', '.git', 'dist', 'build', 'coverage', '.next', '.nuxt', '.cache', 'vendor', '__pycache__',
  'venv', '.venv', '.tox', 'target', '.yarn', '.pnpm-store',
]);
export const EXEMPT_BASENAMES = new Set([
  'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'cargo.lock', 'go.sum', 'poetry.lock', 'composer.lock',
  'changelog.md', 'license', 'license.md', 'notice',
]);
export const EXEMPT_SUFFIXES = ['.min.js', '.min.css', '.map', '.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico'];

export function pickPath(args) {
  const keys = ['AbsolutePath', 'AbsolutePathUri', 'Path', 'FilePath', 'TargetFile', 'TargetFileUri', 'Uri', 'absolutePath'];
  for (const key of keys) {
    const value = args && args[key];
    if (value && typeof value === 'string') return value;
  }
  return '';
}

export function isExemptPath(file, payload) {
  if (!file || typeof file !== 'string') return false;
  const lower = file.toLowerCase();
  const segments = lower.split(/[\\/]+/);
  if (segments.some((segment) => EXEMPT_SEGMENTS.has(segment))) return true;
  const unified = lower.replace(/\\/g, '/');
  if (
    unified.includes('/.gemini/antigravity/') ||
    unified.includes('/.gemini/antigravity-cli/') ||
    unified.includes('/.gemini/antigravity-ide/') ||
    unified.includes('/.system_generated/')
  ) {
    return true;
  }
  try {
    const normState = path.resolve(STATE_DIR);
    const normFile = path.resolve(file);
    const rel = path.relative(normState, normFile);
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
      if (isProtectedStateFile(file)) return false;
      return true;
    }
  } catch {
    /* ignore */
  }
  const rawArtifactDir = String((payload && payload.artifactDirectoryPath) || '').trim();
  if (rawArtifactDir) {
    try {
      const normArtifact = path.resolve(rawArtifactDir);
      const normFile = path.resolve(file);
      const rel = path.relative(normArtifact, normFile);
      if (!rel.startsWith('..') && !path.isAbsolute(rel)) return true;
    } catch {
      /* ignore */
    }
  }
  const base = basenameOf(file);
  if (EXEMPT_BASENAMES.has(base)) return true;
  return EXEMPT_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

/* ------------------------------------------------------------------- logs */

/** Mask credentials/tokens in log strings */
export function maskSecrets(value) {
  if (typeof value !== 'string') return value;
  return value
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+/gi, '$1***')
    .replace(/\b(sk-[A-Za-z0-9]{20,})\b/g, 'sk-***')
    .replace(/\b(ghp_[A-Za-z0-9]{20,})\b/g, 'ghp_***')
    .replace(/((?:password|passwd|secret|token|api_key|apiKey)\s*[:=]\s*)(["'])([^"']*)\2/gi, '$1$2***$2')
    .replace(/((?:password|passwd|secret|token|api_key|apiKey)\s*[:=]\s*)[^\s;&|'"]+/gi, '$1***');
}

/** Hooks call this once so every log line carries the conversation id. */

export function setContext(payload) {
  CTX = payload || null;
  if (payload && typeof payload === 'object') {
    HARNESS = payload._harness || detectHarness(payload);
  } else {
    HARNESS = 'antigravity';
  }
}

export function logDecision(entry) {
  if (entry && entry.action === 'pass' && entry.mode !== 'shadow' && !process.env.PRO_LOG_PASS) return;
  try {
    ensureStateDir();
    const conv = CTX && CTX.conversationId ? String(CTX.conversationId).slice(0, 8) : '';
    const safeEntry = { ...entry };
    if (typeof safeEntry.command === 'string') {
      safeEntry.command = maskSecrets(safeEntry.command);
    }
    if (typeof safeEntry.reason === 'string') {
      safeEntry.reason = maskSecrets(safeEntry.reason);
    }
    const record = {
      ts: new Date().toISOString(),
      ...(conv ? { conv } : {}),
      harness: HARNESS,
      ...((process.env.PRO_TEST === '1' || process.env.ARGON_TEST === '1') ? { test: true } : {}),
      ...safeEntry,
    };
    try {
      const st = fs.statSync(LOG_FILE);
      if (st.size > MAX_LOG_BYTES) {
        const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
        const hex = randomBytes(2).toString('hex');
        fs.renameSync(LOG_FILE, path.join(STATE_DIR, `decisions.archive-${stamp}-${hex}.jsonl`));
        const archives = fs.readdirSync(STATE_DIR)
          .filter((f) => /^decisions\.archive-.*\.jsonl$/.test(f))
          .map((f) => {
            const p = path.join(STATE_DIR, f);
            let mtimeMs = 0;
            try { mtimeMs = fs.statSync(p).mtimeMs; } catch { /* ignore */ }
            return { name: f, path: p, mtimeMs };
          })
          .sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));
        for (const old of archives.slice(5)) {
          try { fs.unlinkSync(old.path); } catch { /* ignore */ }
        }
      }
    } catch {
      /* first write */
    }
    fs.appendFileSync(LOG_FILE, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch {
    /* never let logging break a hook */
  }
}

function extractInjectStepsText(injectSteps) {
  if (!Array.isArray(injectSteps) || injectSteps.length === 0) return '';
  const parts = [];
  for (const step of injectSteps) {
    if (!step || typeof step !== 'object') continue;
    if (typeof step.ephemeralMessage === 'string' && step.ephemeralMessage.trim()) {
      parts.push(step.ephemeralMessage.trim());
    } else if (step.systemMessage && typeof step.systemMessage === 'object') {
      const sysMsg =
        typeof step.systemMessage.systemMessage === 'string' &&
        step.systemMessage.systemMessage.trim()
          ? step.systemMessage.systemMessage.trim()
          : step.systemMessage.renderInfo &&
              typeof step.systemMessage.renderInfo.markdown === 'string'
            ? step.systemMessage.renderInfo.markdown.trim()
            : '';
      if (sysMsg) parts.push(sysMsg);
    }
  }
  return parts.join('\n\n');
}

export function translateOutput(obj) {
  if (HARNESS !== 'claude' && HARNESS !== 'codex') {
    return obj;
  }

  const out = obj && typeof obj === 'object' ? obj : {};
  const ctx = CTX && typeof CTX === 'object' ? CTX : {};
  const eventName = String(ctx.hook_event_name || ctx.hookEventName || '');
  if (eventName === 'PostToolUse') {
    const parts = [];
    if (typeof out.additionalContext === 'string' && out.additionalContext.trim()) {
      parts.push(out.additionalContext.trim());
    }
    const stepsText = extractInjectStepsText(out.injectSteps);
    if (stepsText) parts.push(stepsText);
    const additionalContext = parts.join('\n\n');
    return additionalContext
      ? { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext } }
      : {};
  }

  const isPreToolUse =
    eventName === 'PreToolUse' ||
    out.decision === 'deny' ||
    out.decision === 'allow' ||
    Boolean(!eventName && (ctx._rawToolName || ctx.tool_name));

  if (isPreToolUse) {
    if (out.decision === 'deny') {
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: String(out.reason || ''),
        },
      };
    }

    if (out.decision === 'allow' && out.overwrite && typeof out.overwrite === 'object') {
      const rawInput =
        ctx._rawToolInput && typeof ctx._rawToolInput === 'object' ? ctx._rawToolInput : {};
      const rawTool = String(ctx._rawToolName || ctx.tool_name || '');
      const updatedInput = { ...rawInput };

      if (
        rawTool === 'Read' ||
        rawTool === 'read_file' ||
        rawTool === 'view_file' ||
        'file_path' in rawInput
      ) {
        const hasStart = out.overwrite.StartLine !== undefined;
        const hasEnd = out.overwrite.EndLine !== undefined;
        if (hasStart || hasEnd) {
          const start = hasStart
            ? Number(out.overwrite.StartLine)
            : Number(
                rawInput.offset ??
                  (ctx.toolCall && ctx.toolCall.args && ctx.toolCall.args.StartLine) ??
                  1
              );
          if (Number.isFinite(start)) {
            updatedInput.offset = start;
          }
          if (hasEnd) {
            const end = Number(out.overwrite.EndLine);
            if (Number.isFinite(end) && Number.isFinite(start)) {
              updatedInput.limit = Math.max(1, end - start + 1);
            }
          }
        }
      } else if (
        rawTool === 'Task' ||
        rawTool === 'Agent' ||
        rawTool === 'spawn_agent' ||
        rawTool === 'invoke_subagent'
      ) {
        if (out.overwrite.Model !== undefined) {
          updatedInput.model = out.overwrite.Model;
        }
        const nextPrompt =
          out.overwrite.Prompt !== undefined ? out.overwrite.Prompt : out.overwrite.prompt;
        if (nextPrompt !== undefined) {
          const promptField = rawTool === 'spawn_agent' && 'message' in rawInput ? 'message' : 'prompt';
          updatedInput[promptField] = nextPrompt;
        }
      } else {
        Object.assign(updatedInput, out.overwrite);
      }

      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow',
          updatedInput,
        },
      };
    }

    return {};
  }

  const text = extractInjectStepsText(out.injectSteps);
  if (text) {
    return {
      hookSpecificOutput: {
        hookEventName: eventName || 'UserPromptSubmit',
        additionalContext: text,
      },
    };
  }

  return {};
}

export function output(obj) {
  try {
    process.stdout.write(JSON.stringify(translateOutput(obj)));
  } catch {
    /* ignore */
  }
}

export const ALLOW = Object.freeze({ decision: 'allow' });

/* -------------------------------------------------------------- file info */

/**
 * Line count + size for a file. Reads at most 512 KB: for bigger files the
 * returned `lines` is a lower bound and `truncated` is true.
 */
export function fileInfo(file) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return { exists: false };
    const cap = Math.min(st.size, 512 * 1024);
    const fd = fs.openSync(file, 'r');
    let buf;
    try {
      buf = Buffer.alloc(cap);
      const n = fs.readSync(fd, buf, 0, cap, 0);
      buf = buf.subarray(0, n);
    } finally {
      fs.closeSync(fd);
    }
    let lines = 0;
    for (let i = 0; i < buf.length; i += 1) if (buf[i] === 10) lines += 1;
    if (buf.length > 0 && buf[buf.length - 1] !== 10) lines += 1;
    const truncated = st.size > cap;
    const avgLineBytes = lines > 0 ? Math.round(buf.length / lines) : st.size;
    const estimatedLines = truncated ? Math.round(st.size / Math.max(avgLineBytes, 35)) : lines;
    return { exists: true, bytes: st.size, lines: estimatedLines, avgLineBytes, truncated };
  } catch {
    return { exists: false };
  }
}

export function readTail(file, maxBytes = 512 * 1024) {
  const st = fs.statSync(file);
  const start = Math.max(0, st.size - maxBytes);
  const len = st.size - start;
  if (len <= 0) return '';
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(len);
    const n = fs.readSync(fd, buf, 0, len, start);
    return buf.subarray(0, n).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/* ------------------------------------------------------------------ paths */

const WINDOWS_ABS = /^[a-zA-Z]:[\\/]/;

export function resolvePath(raw, payload) {
  let p = String(raw || '')
    .trim()
    .replace(/^\\?["'`]+|\\?["'`]+$/g, '')
    .replace(/^["'`]+|["'`]+$/g, '')
    .trim();
  if (!p) return '';
  if (p.toLowerCase().startsWith('file:')) {
    p = p.replace(/^file:\/{2,3}/i, '');
    p = p.replace(/^\/([a-zA-Z]:[\\/])/, '$1');
    try {
      p = decodeURIComponent(p);
    } catch {
      /* keep raw */
    }
  }
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  if (WINDOWS_ABS.test(p) || path.isAbsolute(p)) return path.normalize(p);
  const ws = Array.isArray(payload && payload.workspacePaths) ? payload.workspacePaths[0] : '';
  return ws ? path.resolve(ws, p) : path.resolve(p);
}

export function basenameOf(file) {
  return path.basename(String(file || '')).toLowerCase();
}

/* --------------------------------------------------------------- sessions */

function sanitizeSessionId(conversationId) {
  const id = String(conversationId || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 128);
  return /^\.*$/.test(id) ? 'unknown' : id;
}

function sessionFile(conversationId) {
  return path.join(SESSION_DIR, `${sanitizeSessionId(conversationId)}.json`);
}

function sessionLockFile(conversationId) {
  return path.join(SESSION_DIR, `${sanitizeSessionId(conversationId)}.lock`);
}

export function sessionExists(conversationId) {
  if (!conversationId) return false;
  return fs.existsSync(sessionFile(conversationId));
}

function defaultSession(extra = {}) {
  const p = extra && typeof extra === 'object' && !Array.isArray(extra) ? extra : {};
  return {
    currentBatchSpawns: 0,
    currentBatchResearchSpawns: 0,
    lastSpawnAt: 0,
    maxReadsAllowed: 3,
    phase: 'explore',
    auditSliceQuota: 0,
    auditPendingWakeup: false,
    subagentCommands: [],
    activeSubagents: [],
    ...p,
    nativeOrchestrator: Boolean(p.nativeOrchestrator || false),
    nativeOrchestratorSource: p.nativeOrchestratorSource || 'none',
    nativeOrchestratorModel: p.nativeOrchestratorModel || '',
    orchestratorPolicy: p.orchestratorPolicy || 'coexist',
    directBypassTurn: Number(p.directBypassTurn || 0) || 0,
    budgetWriteWarnedTurn: Number(p.budgetWriteWarnedTurn || 0) || 0,
    budgetReadWarnedTurn: Number(p.budgetReadWarnedTurn || 0) || 0,
    glueLinesByFile: p.glueLinesByFile && typeof p.glueLinesByFile === 'object' && !Array.isArray(p.glueLinesByFile) ? p.glueLinesByFile : {},
    routeFallback: p.routeFallback && typeof p.routeFallback === 'object' && !Array.isArray(p.routeFallback) ? p.routeFallback : null,
    routeFallbackWarnedTurn: Number(p.routeFallbackWarnedTurn || 0) || 0,
    consecutiveFailedCmds: Number(p.consecutiveFailedCmds || 0) || 0,
    suggestEscalate: Boolean(p.suggestEscalate || false),
  };
}

export function readSession(conversationId) {
  try {
    const raw = fs.readFileSync(sessionFile(conversationId), 'utf8');
    const parsed = JSON.parse(raw);
    return defaultSession(parsed);
  } catch {
    return defaultSession();
  }
}

export function updateSession(convId, mutatorFn) {
  const lockFile = sessionLockFile(convId);
  ensureStateDir();
  const locked = acquireLock(lockFile, 2000);
  // Never run a mutator against an unlocked snapshot. Callers can retry a
  // rejected update instead of silently overwriting another process's work.
  if (!locked) return null;
  try {
    let current;
    try {
      const parsed = JSON.parse(fs.readFileSync(sessionFile(convId), 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      current = defaultSession(parsed);
    } catch (error) {
      // A corrupt or unreadable file must not erase another worker's claims.
      if (error.code !== 'ENOENT') return null;
      current = defaultSession();
    }
    let updated = typeof mutatorFn === 'function' ? mutatorFn(current) : current;
    if (updated === undefined) {
      updated = current;
    }
    const finalData = defaultSession(updated);
    return safeWriteFileSync(sessionFile(convId), JSON.stringify(finalData)) ? finalData : null;
  } catch {
    return null;
  } finally {
    if (locked) {
      releaseLock(lockFile);
    }
  }
}

export function writeSession(conversationId, data) {
  try {
    return updateSession(conversationId, () => data);
  } catch {
    /* ignore */
  }
}
