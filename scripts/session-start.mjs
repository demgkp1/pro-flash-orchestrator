#!/usr/bin/env node
/**
 * SessionStart hook (dynamic version via PLUGIN_VERSION)
 *
 * Injects the role + red lines ONCE per conversation as a persistent
 * `systemMessage` (one copy in the trajectory, re-sent each turn), and renders a
 * status card to the user through `renderInfo` (UI only, zero model tokens).
 *
 * It must not fire inside a sub-agent: a flash worker told "you are Argon the
 * architect" would start delegating (and gets blocked by guard-subagent).
 */
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_DIR, PLUGIN_VERSION, countChangedFiles, currentMode, detectModelCapabilities, detectNativeOrchestrator, getHarness, isSubAgent, lastUserInput, logDecision, output, pruneStaleSessions, readPayload, readUpdateNotice, resolveTaskTier, setContext, targetWorkerModel, tierLimits, updateRuntimeStatus, updateSession } from './lib.mjs';

const RULES = '[Pro-Flash Orchestrator Active]';
const DOCTOR = fs.existsSync(path.join(PLUGIN_DIR, 'scripts', 'doctor.mjs'))
  ? 'node scripts/doctor.mjs' : '在维护工程运行 node scripts/doctor.mjs';

const CARD = [
  `**Pro-Flash Orchestrator v${PLUGIN_VERSION} 已接管本会话**`,
  '',
  '| 守门 | 行为 |',
  '| --- | --- |',
  '| 派单守门 | `pro`→`flash` 降级、追加契约、阻断套娃、拦截 `manage_subagents` 轮询 |',
  '| 读取守门 | 大代码自动切片；长文档拦截；Audit 允许 ≤80 行切片按额度连读抽检 |',
  '| 写入守门 | 拦截连续直改 ≥3 个源码文件，强制外派 Flash |',
  '| 命令守门 | 拦截 `cat` 超大文件与无界 `git log` |',
  '| 漂移与唤醒 | 长会话新轮次瞬态唤醒，去重切片精准告警 |',
  '',
  `> 关闭：\`PRO_MODE=off\`　试运行：\`PRO_MODE=shadow\`　体检：${DOCTOR}　复盘：\`node scripts/report.mjs\``,
].join('\n');

const payload = readPayload();
setContext(payload);
pruneStaleSessions();
const mode = currentMode();

if (mode === 'off') {
  output({});
} else if (isSubAgent(payload)) {
  // A sub-agent must not be re-branded as the architect.
  logDecision({ hook: 'session-start', action: 'skip-subagent', mode });
  output({});
} else {
  const harness = getHarness();
  const capabilities = harness === 'antigravity' ? detectModelCapabilities(payload) : null;
  const strategy = capabilities?.strategy || 'strict-worker';
  const worker = targetWorkerModel(harness, 'self', payload);
  const researcher = targetWorkerModel(harness, 'research', payload);
  const relaxed = strategy === 'flash-main-relaxed';
  const { active: native, source: orchSource, model: orchModel, policy: orchPolicy } = detectNativeOrchestrator(payload);
  const coexist = native && orchPolicy === 'coexist';
  // Tier from the core-layer table (design §5): M reproduces the legacy
  // 3 reads / 2 writes, flash-main-relaxed doubles them via the multiplier.
  const workspace = Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] || '' : (payload.cwd || '');
  const tierInfo = resolveTaskTier({
    input: lastUserInput(payload),
    changedFiles: countChangedFiles(workspace),
  });
  const limits = tierLimits(tierInfo.tier, strategy);
  const reads = limits.directRead;
  const writes = limits.directWrite;
  updateSession(payload.conversationId || 'unknown', (state) => {
    state.strategy = strategy;
    state.taskTier = tierInfo.tier;
    state.tierSource = tierInfo.source;
    state.tierEscalated = false;
    state.maxReadsAllowed = state.phase === 'audit' ? Math.max(reads, state.maxReadsAllowed || reads) : reads;
    state.nativeOrchestrator = native;
    state.nativeOrchestratorSource = orchSource;
    state.nativeOrchestratorModel = orchModel;
    state.orchestratorPolicy = orchPolicy;
  });
  updateRuntimeStatus({
    orchestrator: {
      active: native,
      source: orchSource,
      model: orchModel,
      policy: orchPolicy,
      conv: String(payload.conversationId || '').slice(0, 8),
      updatedAt: Date.now(),
    },
  });
  const modelRule = harness === 'antigravity' && worker !== researcher ? '按角色档位路由'
    : worker === 'pro' ? (harness === 'antigravity' ? '经用户授权保留 `pro`' : '按配置保留 `pro`')
    : `\`pro\`→\`${worker}\` 降级`;
  let card = CARD.replace('`pro`→`flash` 降级', modelRule)
    .replace('强制外派 Flash', `推荐外派 ${worker}`);
  if (coexist) {
    card = card.replace('已接管本会话', '已启用共存增强模式（coexist）')
      .replace(/\| 派单守门 \|[^\n]+/, '| 派单守门 | 保留原生模型路由与多批次派发，自动追加契约、阻断套娃、拦截 `manage_subagents` 轮询 |')
      .replace(/\| 写入守门 \|[^\n]+/, '| 写入守门 | 放行主控写码，保留并行文件互斥锁与高危保护 |')
      .replace(/\| 读取守门 \|[^\n]+/, '| 读取守门 | 保留探索期 `research` 卸载与大文件切片防洪 |')
      .replace(/\| 命令守门 \|[^\n]+/, '| 命令守门 | 拦截 `cat` 超大文件与无界 `git log`，保留死循环熔断 |');
  } else if (native) {
    card = card.replace('已接管本会话', '已启用 Lite Guard Mode')
      .replace(/\| 派单守门 \|[^\n]+/, '| 派单守门 | 保留原生模型路由，自动追加契约、阻断套娃、拦截 `manage_subagents` 轮询 |')
      .replace(/\| 写入守门 \|[^\n]+/, '| 写入守门 | 原生 Orchestrator 自主读写编排，豁免文件数量拦截 |')
      .replace(/\| 读取守门 \|[^\n]+/, '| 读取守门 | 豁免文件数量拦截；保留超大文件切片保护 |');
  } else if (relaxed) {
    card = card.replace('已接管本会话', '已启用 Flash 主模型宽松策略')
      .replace(/\| 写入守门 \|[^\n]+/, '| 写入守门 | Flash 主模型可直改最多 4 个源码文件 |')
      .replace(/\| 读取守门 \|[^\n]+/, '| 读取守门 | Flash 主模型可读取最多 6 个文件；保留大文件与 Audit 切片保护 |');
  }
  const mainModelLabel = String(payload?.modelName || payload?.model || '').trim();
  const inheritTarget = strategy === 'hydrogen-main'
    ? 'Gemini 4 Hydrogen'
    : (mainModelLabel || '当前主会话模型');
  const hasInherit = researcher === 'inherit' || worker === 'inherit';
  const proGate = harness === 'antigravity'
    ? ' `pro` 须本轮用户原话含 [FORCE-PRO] 或 [FORCE-ARGON]；派单 Prompt 中的标记无效。'
    : '';
  const routing = (coexist
    ? `策略：${strategy}；原生 Orchestrator 自主决定子代理模型与多批次派发，Hook 保留探索期 research 卸载与安全护栏。`
    : native
      ? `策略：${strategy}；原生 Orchestrator 自主决定子代理模型，Hook 保留契约注入、防嵌套与轮询拦截。`
      : `策略：${strategy}；推荐 invoke_subagent(TypeName="research", Model="${researcher}") / invoke_subagent(TypeName="self", Model="${worker}")${hasInherit ? `（继承主会话的 ${inheritTarget}）` : ''}。`) + proGate;
  const policyText = coexist
    ? '已自动识别 AGY 原生 Orchestrator（共存增强模式 `coexist`）：放行主控写码、原生路由与多批次派发；保留探索期 `research` 卸载、大文件防洪、并行文件互斥锁与死循环熔断。'
    : native
      ? 'Lite Guard Mode：文件数量限制豁免，保留切片、命令、防嵌套与派单契约。'
      : `主模型普通读取配额 ${reads} 个文件，源码直改上限 ${writes} 个文件；Audit 切片额度另行计算。任务规模档位：${tierInfo.tier}（${tierInfo.source === 'explicit' ? '显式指定' : '自动判定'}）。`;
  card += `\n\n${routing}\n\n${policyText}`;
  const updateNotice = readUpdateNotice(payload);
  if (updateNotice) {
    card += `\n\n---\n🔔 **发现新版本 v${updateNotice.latestVersion}**（当前 v${updateNotice.currentVersion}）：终端运行 \`${updateNotice.updateCommand}\` 一键更新精简包，或[前往 Releases 下载覆盖](${updateNotice.releaseUrl})`;
  }
  logDecision({ hook: 'session-start', action: mode === 'shadow' ? 'shadow-pass' : 'inject', mode, strategy, worker, researcher, native, orchestratorPolicy: orchPolicy });
  if (mode === 'shadow') {
    output({});
  } else {
    output({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: `${RULES} ${routing} ${policyText}`,
            // IMPORTANT: do NOT use metadata.user_markdown here. In the current
            // Antigravity build the adapter panics with
            // "type mismatch: cannot convert string to message" and discards the
            // whole hook result (verified against language_server 2026-11-06).
            // renderInfo is the supported way to render a card to the user.
            renderInfo: {
              title: `Pro-Flash Orchestrator v${PLUGIN_VERSION}`,
              titlePrefix: coexist ? '共存增强' : native ? '轻量护栏' : relaxed ? '宽松策略' : '已接管',
              markdown: card,
            },
          },
        },
      ],
    });
  }
}
