#!/usr/bin/env node
/**
 * PreInvocation hook (v0.7.0) — turn-boundary wake-up + deduplicated drift detector.
 *
 * Key guarantees:
 *   1. Uses `globalStep` (transcript step_index / line count) and turn-reset
 *      detection instead of per-turn `invocationNum`, so cooldown never locks.
 *   2. Uses deduplicated, exempt-filtered `state.readsSinceDispatch` and
 *      `state.writesSinceDispatch` tracked by `guard-read-file` / `guard-write-file`
 *      (with transcript fallback for write calls), avoiding false positives when
 *      the main agent reads two slices of the same file or reads exempt logs.
 *   3. Injects a 1-line transient `ephemeralMessage` on new user turns once
 *      `globalStep >= 8`, preventing attention dilution in 100+ step sessions
 *      with zero permanent trajectory growth.
 */
import fs from 'node:fs';
import {
  consumeBypassTurn,
  countChangedFiles,
  currentMode,
  detectNativeOrchestrator,
  isSubAgent,
  lastUserInput,
  logDecision,
  output,
  readCapabilities,
  readPayload,
  readSession,
  readTail,
  recordMetric,
  resolveTaskTier,
  setContext,
  targetWorkerModel,
  tierLimits,
  updateRuntimeStatus,
  updateSession,
  userRequestsDirect,
} from './lib.mjs';

const NAG_STEP_COOLDOWN = 4; // minimum transcript steps between two drift nudges
const WARN_STEP_COOLDOWN = 12; // minimum transcript steps between compaction warnings
const WAKEUP_MIN_STEPS = 8; // start turn-boundary ephemeral wake-ups after early turns
const PRESSURE_BYTES = 4 * 1024 * 1024;
const TAIL_BYTES = 64 * 1024;
const WRITE_TOOL_CALL_RE = /"name"\s*:\s*"(?:write_file|write_to_file|edit_file|multi_replace_file_content|replace_file_content)"/g;
const DISPATCH_TOOL_CALL_RE = /"name"\s*:\s*"(?:invoke_subagent|send_message)"/;

function isSystemWakeup(input) {
  const text = String(input || '');
  if (!text.includes('<SYSTEM_MESSAGE>')) return false;
  return text.includes('[Message]') ||
    text.includes('sender=') ||
    /\bTask\s+id\b[\s\S]*\bfinished\b/i.test(text);
}

const payload = readPayload();
setContext(payload);
const mode = currentMode();
const conversationId = payload.conversationId || 'unknown';
const invocationNum = Number(payload.invocationNum || 0);
const { strategy } = readCapabilities(payload);
const relaxed = strategy === 'flash-main-relaxed';
const baseReads = relaxed ? 6 : 3;
const writeLimit = relaxed ? 4 : 2;
const researcher = targetWorkerModel(undefined, 'research', payload);
const worker = targetWorkerModel(undefined, 'self', payload);

if (mode === 'off') {
  output({});
} else if (isSubAgent(payload)) {
  let escalate = false;
  const subSession = readSession(conversationId);
  if (subSession && subSession.suggestEscalate === true) {
    updateSession(conversationId, (state) => {
      if (state.suggestEscalate === true) {
        state.suggestEscalate = false;
        escalate = true;
      }
      return state;
    });
  }
  if (escalate) {
    logDecision({ hook: 'pre-invocation', action: 'subagent-escalate-nudge', mode, conversationId });
    output(mode === 'enforce'
      ? {
          injectSteps: [{
            ephemeralMessage: '[Pro-Flash 遇阻提醒] 你的自检命令已连续失败 ≥2 次，请停止盲试，立即按 [ESCALATE] 契约（阻塞点/失败命令/最后20行报错/已改文件/建议方案）交回 Pro 架构师处理。',
          }],
          terminationBehavior: '',
        }
      : {});
  } else {
    output({});
  }
} else {
  const steps = [];
  const transcriptPath = String(payload.transcriptPath || '');
  const userInput = lastUserInput(payload).trim();

  let transcriptBytes = 0;
  if (transcriptPath) {
    try {
      transcriptBytes = fs.statSync(transcriptPath).size;
    } catch {
      transcriptBytes = 0;
    }
  }

  /* ---------------------------------------- scan transcript tail & steps */
  let transcriptWrites = 0;
  let globalStep = 0;

  if (transcriptBytes > 0) {
    try {
      const tail = readTail(transcriptPath, TAIL_BYTES);
      const lines = tail.split(/\r?\n/).filter(Boolean).slice(-60);
      globalStep = lines.length;

      for (const line of lines) {
        let isPlanner = true;
        try {
          const obj = JSON.parse(line);
          if (obj && typeof obj === 'object') {
            if (Number.isFinite(Number(obj.step_index))) {
              globalStep = Math.max(globalStep, Number(obj.step_index));
            }
            if (obj.source && obj.source !== 'MODEL' && obj.type !== 'PLANNER_RESPONSE') {
              isPlanner = false;
            }
            if (Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) {
              for (const tc of obj.tool_calls) {
                const name = String((tc && tc.name) || '');
                if (name === 'invoke_subagent' || name === 'send_message') {
                  transcriptWrites = 0;
                } else if (
                  name === 'write_file' ||
                  name === 'write_to_file' ||
                  name === 'edit_file' ||
                  name === 'multi_replace_file_content' ||
                  name === 'replace_file_content'
                ) {
                  transcriptWrites += 1;
                }
              }
              continue;
            }
            if (obj.toolCall && typeof obj.toolCall === 'object') {
              const name = String(obj.toolCall.name || '');
              if (name === 'invoke_subagent' || name === 'send_message') {
                transcriptWrites = 0;
              } else if (
                name === 'write_file' ||
                name === 'write_to_file' ||
                name === 'edit_file' ||
                name === 'multi_replace_file_content' ||
                name === 'replace_file_content'
              ) {
                transcriptWrites += 1;
              }
              continue;
            }
            if (
              isPlanner &&
              Array.isArray(obj.truncated_fields) &&
              obj.truncated_fields.includes('tool_calls')
            ) {
              transcriptWrites += 1;
              continue;
            }
          }
        } catch {
          /* fallback for partial JSONL lines */
        }
        if (!isPlanner) continue;
        if (!line.includes('"tool_calls"') && !line.includes('"toolCall"') && !line.includes('"truncated_fields"')) {
          continue;
        }
        if (DISPATCH_TOOL_CALL_RE.test(line)) {
          transcriptWrites = 0;
        } else {
          const writeMatches = line.match(WRITE_TOOL_CALL_RE);
          if (writeMatches) transcriptWrites += writeMatches.length;
          else if (line.includes('"truncated_fields"') && line.includes('"tool_calls"')) transcriptWrites += 1;
        }
      }
    } catch {
      /* unreadable transcript: stay silent */
    }
  }

  // Merge turn bookkeeping under the same lock as the file and spawn guards;
  // saving a previously read whole-session snapshot would lose their updates.
  let resolvedTier = null;
  let runtimeOrchPatch = null;
  let directActivated = false;
  const updated = updateSession(conversationId, (state) => {
    /* ------------------------------------ 1. new user turn boundary wakeup */
    const turnId = String(payload.turn_id || payload.turnId || '');
    const systemWakeup = payload.hook_event_name !== 'UserPromptSubmit' && isSystemWakeup(userInput);
    const isNewUserTurn = payload.hook_event_name === 'UserPromptSubmit' ||
      Boolean(turnId && turnId !== state.lastUserTurnId) ||
      Boolean(userInput && userInput !== state.lastUserInput) ||
      Boolean(invocationNum > 0 && invocationNum < Number(state.lastInvocationNum || 0)) ||
      Boolean(invocationNum === 1 && Number(state.lastInvocationNum || 0) >= 1);
    const staleAuditWakeup = Boolean(state.systemWakeupAuditBatchId) &&
      state.systemWakeupAuditBatchId === (state.auditBatchId || '__active__');
    const isAuditWakeup = isNewUserTurn &&
      !staleAuditWakeup &&
      state.phase === 'audit' &&
      state.auditPendingWakeup === true;
    const isFreshUserTurn = isNewUserTurn && !isAuditWakeup && !systemWakeup;

    const prevOrchActive = Boolean(state.nativeOrchestrator);
    const prevOrchPolicy = state.orchestratorPolicy || '';
    const prevOrchSource = state.nativeOrchestratorSource || '';
    const prevOrchModel = state.nativeOrchestratorModel || '';
    const orch = detectNativeOrchestrator(payload, state, { isNewUserTurn: isFreshUserTurn });
    state.nativeOrchestrator = orch.active;
    state.nativeOrchestratorSource = orch.source;
    state.nativeOrchestratorModel = orch.model;
    state.orchestratorPolicy = orch.policy;
    const orchChanged = prevOrchActive !== orch.active ||
      prevOrchPolicy !== orch.policy ||
      prevOrchSource !== orch.source ||
      prevOrchModel !== orch.model;
    if (isFreshUserTurn || orchChanged) {
      runtimeOrchPatch = {
        active: orch.active,
        source: orch.source,
        model: orch.model,
        policy: orch.policy,
        conv: String(conversationId || '').slice(0, 8),
        updatedAt: Date.now(),
      };
    }
    const nativeReadExempt = orch.active && orch.policy === 'lite-full';
    const nativeWriteExempt = orch.active;

    if (isNewUserTurn) {
      state.lastUserInput = userInput;
      state.lastUserTurnId = turnId;
      state.userTurnSequence = Number(state.userTurnSequence || 0) + 1;
      state.currentBatchSpawns = 0;
      state.currentBatchResearchSpawns = 0;
      if (systemWakeup) {
        if (state.phase === 'audit' && state.auditPendingWakeup === true) {
          state.systemWakeupAuditBatchId = state.auditBatchId || '__active__';
        }
      } else {
        state.auditPendingWakeup = false;
        delete state.systemWakeupAuditBatchId;
      }
      // Tier resolution happens once per turn, here (design §5 / v1 §4.4):
      // explicit marker/env/panel first, then the deterministic heuristic
      // over mentioned files, keywords and `git status --porcelain` count.
      // An audit or system wakeup is the SAME user turn continuing, so tier and
      // batch counters survive it untouched.
      if (!isAuditWakeup && !systemWakeup) {
        const workspace = Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] || '' : '';
        const changedFiles = countChangedFiles(workspace);
        resolvedTier = resolveTaskTier({ input: userInput, changedFiles });
        state.taskTier = resolvedTier.tier;
        state.tierSource = resolvedTier.source;
        state.tierEscalated = false;
        state.batchStarted = false;
        state.batchesUsed = 0;
        state.benchmarkWrites = [];
        state.maxReadsAllowed = tierLimits(resolvedTier.tier, strategy).directRead;
        state.phase = 'explore';
        state.auditSliceQuota = 0;
        state.auditPendingWakeup = false;
        delete state.systemWakeupAuditBatchId;
        state.glueLinesByFile = {};
        state.budgetWriteWarnedTurn = 0;
        state.budgetReadWarnedTurn = 0;
        if (userRequestsDirect(payload) || consumeBypassTurn(conversationId).consumed) {
          state.directBypassTurn = state.userTurnSequence;
          directActivated = true;
          steps.push({
            ephemeralMessage: '[Pro-Flash DIRECT] 本轮已启用单轮直通逃生阀，免除主控读写文件数量限制（保留大文件防洪、S1 保护与子代理互斥锁）；下一轮自动恢复护栏。',
          });
        }
      }
      state.readsSinceDispatch = [];
      state.writesSinceDispatch = [];
    }
    if (state.strategy !== strategy && state.phase !== 'audit') {
      state.maxReadsAllowed = state.taskTier
        ? tierLimits(state.taskTier, strategy).directRead : baseReads;
    }
    state.strategy = strategy;
    state.lastInvocationNum = invocationNum;

    // Effective thresholds for this invocation: tier values when a tier has
    // been resolved for the session, legacy constants otherwise.
    const limits = state.taskTier ? tierLimits(state.taskTier, strategy) : null;
    const effReads = limits ? limits.directRead : baseReads;
    const effWrites = limits ? limits.directWrite : writeLimit;

    // Prefer deduplicated, exempt-filtered file lists from guard-read-file / guard-write-file
    const distinctReads = Array.isArray(state.readsSinceDispatch) ? state.readsSinceDispatch.length : 0;
    const stateWrites = Array.isArray(state.writesSinceDispatch)
      ? state.writesSinceDispatch.length
      : Number(state.writesSinceDispatch || 0);
    const writes = Math.max(stateWrites, transcriptWrites);
    const reads = distinctReads;

    const lastNagStep = Number(state.lastNagStep ?? -999);
    const stepDelta = globalStep >= lastNagStep ? globalStep - lastNagStep : NAG_STEP_COOLDOWN;
    const invReset = invocationNum > 0 && invocationNum < Number(state.lastNagInvocation || 0);
    const cooled = stepDelta >= NAG_STEP_COOLDOWN || invReset || isNewUserTurn;

    const audit = state.phase === 'audit' || Number(state.auditSliceQuota || 0) > 0;
    const directBypass = state.directBypassTurn === state.userTurnSequence && state.userTurnSequence > 0;
    if (audit && state.auditBatchId && state.auditReminderBatchId !== state.auditBatchId) {
      const commands = Array.isArray(state.subagentCommands) ? state.subagentCommands : [];
      const hasEvidence = commands.some((entry) => entry.auditBatchId === state.auditBatchId);
      if (!hasEvidence) {
        steps.push({ ephemeralMessage: '[Pro-Flash 终审提示] 本批子代理尚无命令放行记录，请核实四列表格中的自检命令与实际结果；放行记录本身也不能证明测试通过。终审可使用明确起止行号的 ≤80 行切片抽检。' });
      }
      state.auditReminderBatchId = state.auditBatchId;
    }

    if (state.routeFallback?.active && state.routeFallbackWarnedTurn !== state.userTurnSequence) {
      state.routeFallbackWarnedTurn = state.userTurnSequence;
      const failedModel = state.routeFallback.from ? `（原路由 \`${state.routeFallback.from}\`）` : '';
      steps.push({
        ephemeralMessage: `[Pro-Flash 路由自愈] 当前会话因模型别名报错${failedModel}已自动将 Worker 模型回退为 \`inherit\`（可在侧边栏重置）。`,
      });
    }

    let budgetWarned = false;
    if (!nativeWriteExempt && !relaxed && !audit && !directBypass && stateWrites > 0 &&
      (stateWrites === effWrites || (limits && Array.isArray(state.benchmarkWrites) && state.benchmarkWrites.length >= limits.benchmark && stateWrites <= effWrites)) &&
      state.budgetWriteWarnedTurn !== state.userTurnSequence) {
      state.budgetWriteWarnedTurn = state.userTurnSequence;
      budgetWarned = true;
      steps.push({
        ephemeralMessage: `[BUDGET FULL: 直改配额已满 ${stateWrites}/${effWrites}] 下一次直接写/改源码将被物理拦截（非高危 ≤15 行胶水改动除外）。请勿继续在主会话生成整份代码，立即同轮并发扇出 invoke_subagent(TypeName="self", Model="${worker}")，并在 Prompt 中附带 [SHARED-BRIEF]（公共接口签名/标杆行号）完成剩余文件。`,
      });
    }
    if (!nativeReadExempt && !relaxed && !audit && !directBypass && reads > 0 && reads === effReads &&
      state.budgetReadWarnedTurn !== state.userTurnSequence) {
      state.budgetReadWarnedTurn = state.userTurnSequence;
      budgetWarned = true;
      steps.push({
        ephemeralMessage: `[BUDGET FULL: 直读配额已满 ${reads}/${effReads}] 下一次读取新文件将被物理拦截。请立即派发 invoke_subagent(TypeName="research", Model="${researcher}") 提取结构化摘要与行号。`,
      });
    }

    const writeDrifted = !nativeWriteExempt && (limits ? writes > effWrites : relaxed ? writes > writeLimit : writes >= 3);
    const readDrifted = !nativeReadExempt && (limits || nativeWriteExempt ? reads > effReads : relaxed ? reads > baseReads : reads >= 3);
    const mixedDrifted = !nativeWriteExempt && !nativeReadExempt && !limits && !relaxed && (writes >= 2 && reads >= 2);

    if (!nativeWriteExempt && !nativeReadExempt && !audit && !directBypass && isNewUserTurn && globalStep >= WAKEUP_MIN_STEPS && writes <= effWrites) {
      state.lastNagStep = globalStep;
      state.lastNagInvocation = invocationNum;
      steps.push({
        ephemeralMessage:
          limits && state.taskTier !== 'M'
            ? `[Pro-Flash 轮次唤醒] 本轮任务规模 ${state.taskTier} 档：可直读最多 ${effReads} 个文件、直改最多 ${effWrites} 个文件；超出配额或复杂任务请派 invoke_subagent(TypeName="research", Model="${researcher}") / invoke_subagent(TypeName="self", Model="${worker}")。派单后静默等待通知。`
            : relaxed
              ? `[Pro-Flash 轮次唤醒] Flash 主模型可读最多 6 个文件、直改最多 4 个文件；超出配额或复杂任务请派 invoke_subagent(TypeName="research", Model="${researcher}") / invoke_subagent(TypeName="self", Model="${worker}")。派单后等待通知。`
              : `[Pro-Flash 轮次唤醒] 凡需读≥3个文件请派 invoke_subagent(TypeName="research", Model="${researcher}")；改≥2个文件或>50行请派 invoke_subagent(TypeName="self", Model="${worker}")。派单后静默等待通知。`,
      });
    } else if (!budgetWarned && !audit && !directBypass && cooled && (writeDrifted || readDrifted || mixedDrifted)) {
      /* ---------------------------------------------------- 2. mid-turn drift */
      state.lastNagStep = globalStep;
      state.lastNagInvocation = invocationNum;
      steps.push({
        ephemeralMessage: nativeWriteExempt
          ? `[Pro-Flash 漂移提醒] 探索期已直读 ${reads} 个文件。请派 invoke_subagent(TypeName="research", Model="${researcher}") 协作提取摘要与行号，派单后静默等待通知。`
          : `[Pro-Flash 漂移提醒] 已直读 ${reads} 个文件、改写 ${writes} 次文件。请立即派 invoke_subagent(TypeName="research", Model="${researcher}") / invoke_subagent(TypeName="self", Model="${worker}") 协作，派单后静默等待通知。`,
      });
    }

    /* ----------------------------------------------------- 3. pressure check */
    const lastWarnStep = Number(state.lastWarnStep ?? -999);
    const warnCooled = globalStep < lastWarnStep || globalStep - lastWarnStep >= WARN_STEP_COOLDOWN;
    if (transcriptBytes >= PRESSURE_BYTES && warnCooled) {
      state.lastWarnStep = globalStep;
      const mb = (transcriptBytes / (1024 * 1024)).toFixed(1);
      steps.push({
        systemMessage: {
          systemMessage: '',
          renderInfo: {
            title: 'Pro-Flash 上下文预警',
            titlePrefix: '提醒',
            markdown: `⚠️ **上下文预警**：本会话转录已达 ${mb} MB，后续每轮都会重发这部分。建议在当前功能交付后执行 \`/compact\` 压缩上下文。`,
          },
        },
      });
    }

    if (steps.length > 0) {
      logDecision({
        hook: 'pre-invocation',
        action: 'inject',
        mode,
        steps: steps.length,
        globalStep,
        reads,
        writes,
        isNewUserTurn,
        transcriptMB: Number((transcriptBytes / (1024 * 1024)).toFixed(2)),
        userInput: userInput.slice(0, 80),
      });
    }
    return state;
  });

  if (updated && runtimeOrchPatch) {
    updateRuntimeStatus({ orchestrator: runtimeOrchPatch });
  }
  if (updated && directActivated) {
    recordMetric({ directBypasses: 1 }, { convId: conversationId });
  }
  if (updated && resolvedTier) {
    logDecision({
      hook: 'pre-invocation', action: 'tier', mode, strategy,
      tier: resolvedTier.tier, source: resolvedTier.source,
    });
  }

  output(updated && steps.length > 0 && mode === 'enforce' ? { injectSteps: steps, terminationBehavior: '' } : {});
}
