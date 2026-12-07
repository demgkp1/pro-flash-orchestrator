#!/usr/bin/env node
/**
 * PreToolUse guard for write_file / write_to_file / edit_file / replace_file_content / multi_replace_file_content.
 *
 * Implements the v0.7.0 sandwich workflow red line:
 *   - The Pro architect writes 1-2 core/benchmark files directly.
 *   - Any further multi-file engineering (attempting 3rd distinct file) is blocked
 *     and must be delegated to a Flash worker subagent.
 *   - Subagents claim source files atomically within their parent's batch.
 *   - Artifacts are exempt.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALLOW,
  TIER_ORDER,
  adapterFor,
  basenameOf,
  currentMode,
  detectHarness,
  escalateTier,
  getArgs,
  getHarness,
  isExemptPath,
  isHighRiskPath,
  isNativeWriteExempt,
  isProtectedStateFile,
  isSubAgent,
  lastUserInput,
  logDecision,
  mentions,
  output,
  pickPath,
  readPayload,
  readCapabilities,
  readSession,
  recordMetric,
  resolvePath,
  sessionExists,
  setContext,
  targetWorkerModel,
  tierLimits,
  toolName,
  updateSession,
} from './lib.mjs';

const WRITE_TOOLS = new Set([
  'write_file',
  'write_to_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

const MAX_WRITE_STAT_BYTES = 512 * 1024;

function parseNonNegInt(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(0, n) : fallback;
}

function diffLineCount(oldStr, newStr) {
  if (oldStr === newStr) return 0;
  const oldLines = oldStr.split(/\r?\n/);
  const newLines = newStr.split(/\r?\n/);
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  return Math.max(oldLines.length - prefix - suffix, newLines.length - prefix - suffix);
}

function estimateApplyPatchLines(patchText) {
  const lines = patchText.split(/\r?\n/);
  let total = 0;
  let added = 0;
  let removed = 0;
  let changeLines = 0;
  const flushHunk = () => {
    total += Math.max(added, removed);
    added = 0;
    removed = 0;
  };
  for (const line of lines) {
    if (line.startsWith('@@') || line.startsWith('*** ') || line.startsWith('diff --git ')) {
      flushHunk();
      continue;
    }
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) {
      added += 1;
      changeLines += 1;
    } else if (line.startsWith('-')) {
      removed += 1;
      changeLines += 1;
    }
  }
  flushHunk();
  return changeLines > 0 ? total : Infinity;
}

/**
 * Conservatively estimate changed lines for a write/edit tool call.
 * Returns `Infinity` for unknown tools, missing parameters, or oversized targets
 * so fail-closed callers never grant accidental glue exemptions.
 */
export function estimateEditDiffLines(tName, args, filePath) {
  if (!args || typeof args !== 'object') return Infinity;
  if (!filePath || typeof filePath !== 'string' || !fs.existsSync(filePath)) return Infinity;
  const name = String(tName || '');

  if (name === 'edit_file' || name === 'Edit' || name === 'StrReplace' || name === 'replace_file_content') {
    const edits = Array.isArray(args.Edits) ? args.Edits : (Array.isArray(args.edits) ? args.edits : null);
    if (edits) {
      if (edits.length === 0) return Infinity;
      let total = 0;
      for (const entry of edits) {
        if (!entry || typeof entry !== 'object') return Infinity;
        const oldText = entry.Target ?? entry.old_string ?? entry.old_text ?? entry.TargetContent;
        const newText = entry.Replacement ?? entry.new_string ?? entry.new_text ?? entry.ReplacementContent;
        if (typeof oldText !== 'string' || typeof newText !== 'string') return Infinity;
        total += diffLineCount(oldText, newText);
      }
      return total;
    }
    const oldText = args.Target ?? args.old_string ?? args.old_text ?? args.TargetContent;
    const newText = args.Replacement ?? args.new_string ?? args.new_text ?? args.ReplacementContent;
    if (typeof oldText !== 'string' || typeof newText !== 'string') return Infinity;
    return diffLineCount(oldText, newText);
  }

  if (name === 'multi_replace_file_content' || name === 'MultiEdit') {
    const chunks = args.ReplacementChunks || args.edits || args.Edits;
    if (!Array.isArray(chunks) || chunks.length === 0) return Infinity;
    let total = 0;
    for (const chunk of chunks) {
      if (!chunk || typeof chunk !== 'object') return Infinity;
      const oldText = chunk.TargetContent ?? chunk.old_string ?? chunk.Target ?? chunk.old_text;
      const newText = chunk.ReplacementContent ?? chunk.new_string ?? chunk.Replacement ?? chunk.new_text;
      if (typeof oldText !== 'string' || typeof newText !== 'string') return Infinity;
      total += diffLineCount(oldText, newText);
    }
    return total;
  }

  if (name === 'apply_patch') {
    const patch = typeof args.input === 'string' ? args.input : (typeof args.patch === 'string' ? args.patch : '');
    if (!patch) return Infinity;
    return estimateApplyPatchLines(patch);
  }

  if (name === 'write_file' || name === 'write_to_file' || name === 'Write') {
    const content = args.Content ?? args.CodeContent ?? args.content;
    if (typeof content !== 'string') return Infinity;
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return Infinity;
    }
    if (!stat.isFile() || stat.size > MAX_WRITE_STAT_BYTES) return Infinity;
    try {
      const existing = fs.readFileSync(filePath, 'utf8');
      return diffLineCount(existing, content);
    } catch {
      return Infinity;
    }
  }

  return Infinity;
}

function decide() {
  const payload = readPayload();
  setContext(payload);
  const mode = currentMode();
  if (mode === 'off') return ALLOW;

  const tool = toolName(payload);
  if (!WRITE_TOOLS.has(tool)) return ALLOW;

  const args = getArgs(payload);
  const rawPaths = Array.isArray(payload._patchPaths)
    ? payload._patchPaths : [pickPath(args)];
  const files = [...new Set(rawPaths.map((raw) => resolvePath(raw, payload)).filter(Boolean))];
  if (files.length === 0) return ALLOW;
  const file = files[0];

  const sub = isSubAgent(payload);
  const convId = String(payload.conversationId || 'unknown');
  const strategy = readCapabilities(payload).strategy;
  const writeLimit = strategy === 'flash-main-relaxed' ? 4 : 2;
  const worker = targetWorkerModel(undefined, 'self', payload);
  const base = basenameOf(file);

  const record = {
    hook: 'guard-write-file',
    tool,
    mode,
    sub,
    base,
    path: file.length > 180 ? `…${file.slice(-179)}` : file,
    ...(files.length > 1 ? { paths: files } : {}),
  };

  const finish = ({ deny = false, reason = '', rule = '' } = {}) => {
    const action = deny
      ? mode === 'enforce' ? 'deny' : 'would-deny'
      : 'pass';
    logDecision({ ...record, action, ...(reason ? { reason } : {}), ...(rule ? { rule } : {}) });
    if (mode === 'shadow') return ALLOW;
    if (!sub) {
      recordMetric(deny ? { writesDenied: 1 } : { writesAllowed: 1 }, { convId });
    }
    if (deny) return { decision: 'deny', reason };
    return ALLOW;
  };

  /* S1: protected state files (mode.json, bypass-turn.json) cannot be modified */
  if (files.some((target) => isProtectedStateFile(target))) {
    return finish({
      deny: true,
      rule: 'protected-config',
      reason: '【安全拦截】禁止通过工具修改受保护的状态配置文件（mode.json / bypass-turn.json）。',
    });
  }

  /* exempt paths bypass ownership; children share their parent's claims */
  const guardedFiles = files.filter((target) => !isExemptPath(target, payload));
  if (guardedFiles.length === 0) return finish();
  const normFiles = [...new Set(guardedFiles.map((target) => process.platform === 'win32'
    ? path.normalize(target).toLowerCase() : path.normalize(target)))];

  if (sub) {
    // isSubAgent may have just persisted the parent inferred from the transcript.
    const parentId = String(payload.parentConversationId || payload.callerContext?.parentConversationId ||
      readSession(convId).parentConversationId || '');
    if ((!parentId || parentId === convId) && adapterFor(payload._harness || getHarness()).supportsSpawnPool) {
      return finish({ deny: true, rule: 'parent-unresolved', reason: '【父会话关联缺失】无法安全认领源码文件。请由主控重新派单并携带父会话标识，将所需变更写入四列表格交主控合并。' });
    }
    if (parentId && parentId !== convId) {
      let conflict = null;
      const claimed = updateSession(parentId, (state) => {
        const claims = state.batchFileClaims && typeof state.batchFileClaims === 'object' &&
          !Array.isArray(state.batchFileClaims) ? state.batchFileClaims : {};
        for (const target of normFiles) {
          const owner = claims[target];
          if (owner && owner !== convId) {
            conflict = { file: target, owner: String(owner) };
            return;
          }
        }
        // Check every target before recording any claim for a multi-file patch.
        for (const target of normFiles) claims[target] = convId;
        state.batchFileClaims = claims;
      });
      if (!claimed) return finish({ deny: true, rule: 'state-update', reason: '【状态锁忙或写入失败】并发文件认领暂时无法安全更新，请稍后重试本次工具调用。' });
      if (conflict) {
        return finish({
          deny: true,
          rule: 'file-conflict',
          reason: `【并发互斥守门】文件 ${basenameOf(conflict.file)} 已被同批次并行子代理 (${conflict.owner.slice(0, 8)}) 锁定修改。严禁多代理交叉修改同一文件！请勿修改该文件，将所需变更写入最终四列表格交由主控模型统一合并。`,
        });
      }
    }
    return finish();
  }

  const initialState = sessionExists(convId) ? readSession(convId) : null;
  if (isNativeWriteExempt(payload, initialState)) return finish();
  if (initialState && initialState.userTurnSequence > 0 && initialState.directBypassTurn === initialState.userTurnSequence) {
    return finish();
  }
  if (
    mentions(payload, '[ALLOW-WRITE]') ||
    mentions(payload, '[FORCE-PRO]') ||
    mentions(payload, '[FORCE-ARGON]')
  ) {
    return finish();
  }

  const GLUE_MAX_LINES = parseNonNegInt(process.env.PRO_GLUE_MAX_LINES, 15);
  const GLUE_MAX_FILES = parseNonNegInt(process.env.PRO_GLUE_MAX_FILES, 2);
  const glueAllowlist = String(process.env.PRO_GLUE_ALLOWLIST || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const singleTarget = normFiles.length === 1;
  const targetFile = guardedFiles[0];
  const normTarget = normFiles[0];
  const targetHighRisk = singleTarget ? isHighRiskPath(targetFile) : true;
  const rawTool = String(payload._rawToolName || payload.tool_name || tool || '');
  const diffLines = singleTarget && GLUE_MAX_LINES > 0 && !targetHighRisk
    ? estimateEditDiffLines(rawTool, args, targetFile)
    : Infinity;
  const targetLower = targetFile.replace(/\\/g, '/').toLowerCase();
  const targetBaseLower = basenameOf(targetFile);
  const allowlistHit = singleTarget && glueAllowlist.some((frag) =>
    targetBaseLower.includes(frag) || targetLower.includes(frag));

  const uInput = lastUserInput(payload).trim();
  let shouldDeny = false;
  let denyKind = 'write-quota';
  let denyLimit = writeLimit;
  let currentList = [];
  let escalated = false;
  let tierAfter = '';
  let glueExemptInfo = null;
  let turnBypass = false;

  const updated = updateSession(convId, (state) => {
    if (isNativeWriteExempt(payload, state) ||
      (state.userTurnSequence > 0 && state.directBypassTurn === state.userTurnSequence)) {
      turnBypass = true;
      return;
    }

    if (uInput && uInput !== state.lastWriteUserInput) {
      state.lastWriteUserInput = uInput;
      state.writesSinceDispatch = [];
      state.benchmarkWrites = [];
      state.glueLinesByFile = {};
    }

    const writeList = Array.isArray(state.writesSinceDispatch) ? state.writesSinceDispatch : [];
    const glueMap = state.glueLinesByFile && typeof state.glueLinesByFile === 'object' &&
      !Array.isArray(state.glueLinesByFile) ? { ...state.glueLinesByFile } : {};
    const alreadyTracked = singleTarget && writeList.includes(normTarget);
    const inGlue = singleTarget && Object.prototype.hasOwnProperty.call(glueMap, normTarget);

    if (!alreadyTracked && singleTarget && GLUE_MAX_LINES > 0 && !targetHighRisk) {
      const prevLines = Number(glueMap[normTarget] || 0);
      const nextLines = prevLines + diffLines;
      const withinFileCap = inGlue || Object.keys(glueMap).length < GLUE_MAX_FILES || allowlistHit;
      if (diffLines <= GLUE_MAX_LINES && withinFileCap && nextLines <= GLUE_MAX_LINES) {
        glueMap[normTarget] = nextLines;
        state.glueLinesByFile = glueMap;
        glueExemptInfo = { file: targetBaseLower, diffLines, cumulativeLines: nextLines };
        return;
      }
    }

    currentList = writeList;
    const nextList = [...new Set([...writeList, ...normFiles])];

    // Legacy path (no tier resolved for this session): the single segment
    // counter against the strategy limit, exactly as v0.8.1.
    const limits = state.taskTier ? tierLimits(state.taskTier, strategy) : null;
    if (!limits) {
      if (nextList.length > writeLimit) {
        shouldDeny = true;
        return;
      }
      if (inGlue) {
        delete glueMap[normTarget];
        state.glueLinesByFile = glueMap;
      }
      state.writesSinceDispatch = nextList;
      return;
    }

    // Tier path (design §5): two counters. Benchmark writes (before the
    // first dispatch of the current batch) are capped by the tier's
    // benchmark column (scaled under relaxed strategy via tierLimits); all
    // direct writes in the segment are capped by directWrite, with one
    // in-turn escalation before enforcing either limit.
    tierAfter = state.taskTier;
    let benchLimit = limits.benchmark;
    let segLimit = limits.directWrite;
    const benchList = Array.isArray(state.benchmarkWrites) ? state.benchmarkWrites : [];
    const benchmarkPhase = !(Number(state.currentBatchSpawns) > 0) && state.phase !== 'audit';
    const nextBench = benchmarkPhase ? [...new Set([...benchList, ...normFiles])] : benchList;
    if (nextBench.length > benchLimit || nextList.length > segLimit) {
      const nextIdx = TIER_ORDER.indexOf(state.taskTier || 'M') + 1;
      const nextLimits = nextIdx > 0 && nextIdx < TIER_ORDER.length
        ? tierLimits(TIER_ORDER[nextIdx], strategy) : null;
      const canResolve = nextLimits &&
        nextBench.length <= nextLimits.benchmark &&
        nextList.length <= nextLimits.directWrite;
      if (canResolve && escalateTier(state)) {
        escalated = true;
        tierAfter = state.taskTier;
        benchLimit = nextLimits.benchmark;
        segLimit = nextLimits.directWrite;
      }
    }
    if (nextBench.length > benchLimit) {
      shouldDeny = true;
      denyKind = 'benchmark-quota';
      denyLimit = benchLimit;
      currentList = benchList;
      return;
    }
    if (nextList.length > segLimit) {
      shouldDeny = true;
      denyKind = 'write-quota';
      denyLimit = segLimit;
      currentList = writeList;
      return;
    }
    if (inGlue) {
      delete glueMap[normTarget];
      state.glueLinesByFile = glueMap;
    }
    state.writesSinceDispatch = nextList;
    if (benchmarkPhase) state.benchmarkWrites = nextBench;
  });

  if (!updated) return finish({ deny: true, rule: 'state-update', reason: '【状态锁忙或写入失败】写入配额暂时无法安全更新，请稍后重试本次工具调用。' });

  if (turnBypass) return finish();

  if (glueExemptInfo) {
    logDecision({
      hook: 'guard-write-file',
      action: 'glue-exempt',
      mode,
      file: glueExemptInfo.file,
      diffLines: glueExemptInfo.diffLines,
      cumulativeLines: glueExemptInfo.cumulativeLines,
    });
    if (mode !== 'shadow') {
      recordMetric({ writesAllowed: 1, glueExempted: 1 }, { convId });
    }
    return ALLOW;
  }

  if (tierAfter) record.tier = tierAfter;
  if (escalated) {
    record.tierEscalated = true;
    logDecision({ ...record, action: 'tier-escalate', tier: tierAfter });
  }

  if (shouldDeny) {
    if (denyKind === 'benchmark-quota') {
      return finish({
        deny: true,
        rule: 'benchmark-quota',
        reason:
          `【写入守门：标杆文件上限】本批次派单前主控亲改的标杆文件已达 ${denyLimit} 个上限（` +
          currentList.map((p) => path.basename(p)).join(', ') +
          `）。标杆纪律不随任务规模档位放宽：请先派 invoke_subagent(TypeName="self", Model="${worker}") 扇出其余文件，或用 send_message 续派现有子代理（若确需主控直改可在输入中加 [ALLOW-WRITE]）。`,
      });
    }
    return finish({
      deny: true,
      rule: 'write-quota',
      reason:
        `【写入守门：多文件连续直改拦截】本次操作将超过 ${denyLimit} 个不同文件的直改上限。此前修改的文件（` +
        currentList.map((p) => path.basename(p)).join(', ') +
        `）。当前策略允许主控直改最多 ${denyLimit} 个文件，其余外围文件修改请同轮外派 invoke_subagent(TypeName="self", Model="${worker}") 或用 send_message 续派现有子代理（若确需主控直改可在输入中加 [ALLOW-WRITE]）。`,
    });
  }

  return finish();
}

function main() {
  try {
    output(decide());
  } catch (error) {
    const errAdapter = adapterFor(getHarness() !== 'antigravity' ? getHarness() : detectHarness());
    output(errAdapter.failClosedOnError && currentMode() === 'enforce'
      ? { decision: 'deny', reason: `${errAdapter.id} guard failed safely: ` + String(error.message || error).slice(0, 160) }
      : ALLOW);
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  if (path.resolve(process.argv[1]) === path.resolve(selfPath)) return true;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(selfPath);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main();
}
