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
import path from 'node:path';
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
  isNativeOrchestrator,
  isSubAgent,
  lastUserInput,
  logDecision,
  mentions,
  output,
  pickPath,
  readPayload,
  readCapabilities,
  readSession,
  resolvePath,
  setContext,
  targetWorkerModel,
  tierLimits,
  STATE_DIR,
  toolName,
  updateSession,
  writeSession,
} from './lib.mjs';

const WRITE_TOOLS = new Set([
  'write_file',
  'write_to_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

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
    if (deny) return { decision: 'deny', reason };
    return ALLOW;
  };

  /* S1: mode.json is protected by security policy; no agent may modify it */
  try {
    const normState = path.resolve(STATE_DIR);
    if (files.some((target) => {
      const rel = path.relative(normState, path.resolve(target));
      return !rel.startsWith('..') && !path.isAbsolute(rel) && basenameOf(target) === 'mode.json';
    })) {
      return finish({
        deny: true,
        rule: 'protected-config',
        reason: '【安全拦截】禁止通过工具修改 mode.json。运行模式为用户安全配置，只能由用户在 .state/mode.json 手动配置。',
      });
    }
  } catch {
    /* ignore */
  }

  /* exempt paths bypass ownership; children share their parent's claims */
  const guardedFiles = files.filter((target) => !isExemptPath(target, payload));
  if (guardedFiles.length === 0) return finish();
  const convId = String(payload.conversationId || 'unknown');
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

  if (isNativeOrchestrator(payload)) return finish();
  if (
    mentions(payload, '[ALLOW-WRITE]') ||
    mentions(payload, '[FORCE-PRO]') ||
    mentions(payload, '[FORCE-ARGON]')
  ) {
    return finish();
  }

  const uInput = lastUserInput(payload).trim();
  let shouldDeny = false;
  let denyKind = 'write-quota';
  let denyLimit = writeLimit;
  let currentList = [];
  let escalated = false;
  let tierAfter = '';

  const updated = updateSession(convId, (state) => {
    if (uInput && uInput !== state.lastWriteUserInput) {
      state.lastWriteUserInput = uInput;
      state.writesSinceDispatch = [];
      state.benchmarkWrites = [];
    }

    const writeList = Array.isArray(state.writesSinceDispatch) ? state.writesSinceDispatch : [];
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
    state.writesSinceDispatch = nextList;
    if (benchmarkPhase) state.benchmarkWrites = nextBench;
  });

  if (!updated) return finish({ deny: true, rule: 'state-update', reason: '【状态锁忙或写入失败】写入配额暂时无法安全更新，请稍后重试本次工具调用。' });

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

try {
  output(decide());
} catch (error) {
  const errAdapter = adapterFor(getHarness() !== 'antigravity' ? getHarness() : detectHarness());
  output(errAdapter.failClosedOnError && currentMode() === 'enforce'
    ? { decision: 'deny', reason: `${errAdapter.id} guard failed safely: ` + String(error.message || error).slice(0, 160) }
    : ALLOW);
}
