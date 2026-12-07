(() => {
  'use strict';

  const STORAGE_KEY = 'pfo.panel.lang';
  const SUPPORTED = ['zh-CN', 'en'];

  const MESSAGES = {
    'zh-CN': {
      'page.title': 'Pro-Flash Orchestrator',
      'masthead.langGroup': '切换界面语言',
      'version.pending': '版本待查',
      'version.ariaPending': '面板版本尚未读取',
      'version.ariaLabel': '面板版本 {version}',
      'noscript.notice': '需要启用 JavaScript 才能连接本机插件；当前不能保存或更新。',

      'connection.loading': '正在读取本机设置与安装信息…',
      'connection.retry': '重新连接',
      'connection.error': '无法读取本机面板：{message}',

      'effective.label': '当前生效',
      'effective.pending': '正在读取运行策略…',
      'effective.disconnected': '未连接本机服务',
      'effective.nativeLite': '原生 Orchestrator 自行派单',
      'effective.envOverride': '环境变量覆盖 · {items}',
      'effective.hydrogenId': 'PRO_HYDROGEN_ID ({id})',
      'effective.hydrogenWorker': 'Hydrogen Worker',
      'effective.flashFallback': 'Flash Worker（回退）',
      'effective.autoPending': '自动路由（主会话启动时探测）',
      'effective.withSource': '{worker} · 来源 {source}',
      'effective.modelFlash': 'gemini 4 hydrogen (High)',
      'effective.modelPro': 'gemini 4 hydrogen (XHigh · 需 [FORCE-PRO])',
      'effective.modelLite': 'gemini 3.5 flash-lite',
      'effective.modelInherit': '继承主模型',
      'effective.tierAuto': '任务档位 auto → {tier}',
      'effective.tierFixed': '任务档位 {tier}',
      'effective.tierEnv': '任务档位 {tier}（环境变量）',
      'effective.guardNormal': '守卫 正常',
      'effective.guardLite': '守卫 Lite',
      'effective.guardShadow': '守卫 观察',
      'effective.guardOff': '守卫 关闭',
      'effective.policyLine': '{tierPart} · {guardPart}',
      'orch.badgeCoexist': '原生 Orchestrator · Coexist 共存增强',
      'orch.badgeLiteFull': '原生 Orchestrator · Lite-Full 轻量护栏',
      'orch.badgeMeta': '{badge} · {details}',
      'fallback.banner': '模型别名「{from}」路由报错，已自动回退至 inherit；原因：{reason}',
      'fallback.bannerNoReason': '模型别名「{from}」路由报错，已自动回退至 inherit。',
      'action.resetFallback': '恢复自动路由',
      'feedback.fallbackReset': '已清除路由回退告警（重置 {count} 个会话）。',
      'feedback.actionFailed': '操作失败：{message}',

      'orchMode.label': '编排共存',
      'orchMode.seg.coexist': 'Coexist (推荐)',
      'orchMode.seg.liteFull': 'Lite-Full',
      'orchMode.desc.pending': '待读取',
      'orchMode.desc.coexist': '共存增强：放行原生写码与多波次派发，保留探索卸载、大文件切片与并行互斥锁',
      'orchMode.desc.liteFull': '轻量护栏：额外豁免主控读取配额拦截，仅保留超大文件防洪、防嵌套与文件互斥锁',
      'orchMode.desc.envOverride': '当前由 PRO_ORCHESTRATOR_MODE 环境变量固定为 {mode}（{desc}）',

      'telemetry.label': '省流账单',
      'telemetry.scopeGroup': '统计范围',
      'telemetry.scope.session': '本会话',
      'telemetry.scope.7d': '近 7 天',
      'telemetry.offloaded': '卸载派单',
      'telemetry.offloadedSub': '调研 {research} · 写码 {self}',
      'telemetry.blocked': '风险拦截',
      'telemetry.blockedSub': 'Dump {dumps} · 旁路 {shell} · 熔断 {thrash}',
      'telemetry.glue': '胶水豁免',
      'telemetry.glueSub': '直通 {direct} · 路由回退 {fallback}',
      'telemetry.tokensSaved': '估算省流',
      'telemetry.frictionSub': '拦截率 {rate}%（{denied}/{total}）',
      'telemetry.frictionHint': '当前 Hook 拦截率较高（{rate}%），建议适当调高任务规模（Task Scale）以减少中断摩擦。',

      'emergency.label': '紧急控制',
      'emergency.bypassArm': '本轮直通 Pro (Bypass 1 Turn)',
      'emergency.bypassArmed': '直通已武装 · 约剩 {mins} 分钟（点击取消）',
      'emergency.cleanLocks': '清理残留文件锁 ({count})',
      'emergency.locksPending': '文件锁状态读取中…',
      'emergency.locksSummary': '当前文件锁 {total} 个（过期 {stale} 个）· 构建锁：{build} · 活跃互斥会话：{claims}',
      'emergency.buildActive': '占用中',
      'emergency.buildIdle': '空闲',
      'emergency.bypassArmedToast': '已武装单轮直通（约 {mins} 分钟内下一次主控读/改自动放行）。',
      'emergency.bypassClearedToast': '已取消单轮直通。',
      'emergency.locksCleanedToast': '已清理 {removed} 个过期文件锁，剩余 {remaining} 个。',

      'state.loading': '读取中',
      'state.disconnected': '未连接',
      'state.saving': '保存中',
      'state.dirty': '未保存',
      'state.saved': '已保存',

      'settings.ariaLabel': '子代理路由与任务规模设置',
      'model.label': '子代理模型',
      'model.seg.auto': '自动',
      'model.seg.flash': 'Flash',
      'model.seg.inherit': 'Inherit',
      'model.seg.flash_lite': 'Lite',
      'model.seg.pro': 'Pro',

      'effort.pending': '待读取',
      'model.desc.autoHydrogenId': '自动 · 优先 PRO_HYDROGEN_ID ({id})',
      'model.desc.autoHydrogen': '自动 · 当前解析为 Hydrogen Worker{source}',
      'model.desc.autoFlash': '自动 · 当前回退至 Flash Worker{source}',
      'model.desc.autoUnknown': '自动 · 将在主会话启动时探测 Hydrogen 权限',
      'model.desc.source': '（来源 {source}）',
      'model.desc.flash': 'gemini 4 hydrogen · 推理强度 High',
      'model.desc.flash_lite': 'gemini 3.5 flash-lite · 宿主默认推理',
      'model.desc.pro': 'gemini 4 hydrogen · 推理强度 XHigh',
      'model.desc.inherit': '继承当前主会话模型 · 推理强度跟随主模型',

      'taskTier.label': '任务规模',
      'taskTier.seg.auto': 'auto',
      'taskTier.desc.pending': '待读取',
      'taskTier.desc.auto': '按输入与改动规模判定（基准 M：直读 3 · 直改 2 · 并发 5）',
      'taskTier.desc.autoEnv': '当前由 PRO_TASK_TIER 固定为 {tier}（{quota}）',
      'taskTier.desc.S': '直读 2 · 直改 1 · 并发 2',
      'taskTier.desc.M': '直读 3 · 直改 2 · 并发 5',
      'taskTier.desc.L': '直读 5 · 直改 3 · 并发 5 · 2 批次',
      'taskTier.desc.XL': '直读 8 · 直改 4 · 并发 5 · 3 批次',

      'guard.proPrefix': '使用 Pro / XHigh 需用户在本轮原话中写出 ',
      'guard.proSuffix': '；未授权时按默认策略回退。',

      'override.roleResearch': '调研 {model}',
      'override.roleSelf': '执行 {model}',
      'override.banner': '环境变量覆盖生效中：{items}（面板保存不会覆盖环境变量）。',
      'override.note': '当前环境变量覆盖（只读）：{items}。',

      'policy.summary': '高级：原生编排与环境变量',
      'policy.overrideBadge': '有覆盖',
      'policy.modelNote': '实际模型与可用档位取决于账户权限和宿主版本；主模型自动选择子代理类型，无需手选角色。',
      'policy.part1': '原生 Orchestrator 自行派单，不使用面板档位。普通会话先使用角色环境变量（',
      'policy.part2': '），再使用 ',
      'policy.part3': '，然后才使用面板档位。选择自动时，有效的 ',
      'policy.part4': ' 优先于默认策略。',
      'policy.tierPrefix': '单轮 ',
      'policy.tierMid': ' 与 ',
      'policy.tierSuffix': ' 环境变量优先于面板任务规模设置。',

      'lock.reloadRequired': '插件已更新，编辑已暂时锁定；请在 AGY 中重载插件并重新载入面板后再修改设置。',

      'feedback.saving': '正在保存设置…',
      'feedback.saved': '设置已保存。',
      'feedback.savedPreview': '已保存到本次预览，未写入插件。',
      'feedback.discarded': '已撤销未保存的更改。',
      'feedback.resetClean': '当前已是自动设置。',
      'feedback.saveFailed': '保存失败：{message} 草稿已保留。',

      'saveBar.unsaved': '{count} 项未保存',
      'action.discard': '撤销',
      'action.reset': '恢复全部为自动',
      'action.resetTitle': '将子代理模型与任务规模恢复为自动（保存后生效）',
      'action.save': '保存',
      'action.saving': '保存中…',

      'release.label': '插件更新',
      'installKind.detecting': '识别中',
      'installKind.unknown': '未识别',
      'installKind.global': '全局安装',
      'installKind.workspace': '工作区安装',
      'installKind.custom': '自定义安装',
      'installKind.git': 'Git 工作树',
      'installKind.unsupported': '不支持更新',

      'install.releaseLink': '查看 Release',
      'install.targetDetecting': '正在识别本机安装位置…',
      'install.targetUnknown': '未识别安装路径',
      'install.targetDisconnected': '未连接本机服务',

      'update.default': '点击后检查 GitHub Release，有新版时下载并替换。',
      'update.cachedLatest': '已是最新',
      'update.cachedNewer': '有新版 {version}',
      'update.cachedNewerUnsupported': '有新版 {version} · {reason}',
      'update.checking': '正在检查最新版本，有新版时将下载并替换当前安装…',
      'update.unsupportedFallback': '此安装不能从面板更新。',
      'update.dirtyGuard': '更新前请先保存或撤销未保存的更改。',
      'update.current': '没有可用更新，已保留本机 {version}。',
      'update.updated': '已从 {previous} 更新至 {version}。请在 AGY 中重载插件，再重新打开面板。',
      'update.failed': '更新未确认：{message} 可重试。',
      'action.update': '检查更新',
      'action.installUpdate': '更新',
      'action.updating': '更新中…',
      'action.reload': '重新载入面板',
      'action.copy': '复制',
      'action.copied': '已复制',

      'reasonCode.GIT_CHECKOUT': 'Git 工作树不能从面板更新，请使用 git pull。',
      'reasonCode.UNSUPPORTED_LAYOUT': '当前安装目录结构不支持面板自动更新。',
      'reasonCode.MISSING_MANIFEST': '未找到插件清单文件，无法验证或更新此安装。',
      'reasonCode.READ_ERROR': '读取安装信息失败，请检查文件权限。',
      'reasonCode.PREVIEW_MODE': '浏览器预览不更新真实插件。',

      'errorCode.INVALID_JSON': '请求数据格式无效（JSON 解析失败）。',
      'errorCode.INVALID_MODEL': '未知的子代理模型档位。',
      'errorCode.INVALID_TASK_TIER': '未知的任务规模档位。',
      'errorCode.INVALID_ORCHESTRATOR_MODE': '未知的原生编排共存策略。',
      'errorCode.INVALID_ACTION': '无效的控制动作。',
      'errorCode.SAVE_FAILED': '保存失败，请检查插件数据目录的写权限。',
      'errorCode.ACTION_FAILED': '操作执行失败，请重试。',
      'errorCode.UPDATE_IN_PROGRESS': '更新正在进行，请勿重复提交。',
      'errorCode.UPDATE_UNSUPPORTED': '此安装不支持面板更新。',
      'errorCode.UPDATE_FAILED': '更新未完成，请检查网络和本机安装目录后重试。',

      'error.incompleteData': '本机服务返回的数据不完整，请重新打开面板核对。',
      'error.httpStatus': '本机服务返回 HTTP {status}。',
    },
    en: {
      'page.title': 'Pro-Flash Orchestrator',
      'masthead.langGroup': 'Switch interface language',
      'version.pending': 'Checking',
      'version.ariaPending': 'Panel version not loaded yet',
      'version.ariaLabel': 'Panel version {version}',
      'noscript.notice': 'JavaScript is required to connect to the local plugin; saving and updating are unavailable.',

      'connection.loading': 'Loading local settings and install info…',
      'connection.retry': 'Reconnect',
      'connection.error': 'Unable to read local panel: {message}',

      'effective.label': 'Effective',
      'effective.pending': 'Loading active policy…',
      'effective.disconnected': 'Local service offline',
      'effective.nativeLite': 'Native Orchestrator manages dispatch',
      'effective.envOverride': 'Env override · {items}',
      'effective.hydrogenId': 'PRO_HYDROGEN_ID ({id})',
      'effective.hydrogenWorker': 'Hydrogen Worker',
      'effective.flashFallback': 'Flash Worker (fallback)',
      'effective.autoPending': 'Auto-route (probed at session start)',
      'effective.withSource': '{worker} · source {source}',
      'effective.modelFlash': 'gemini 4 hydrogen (High)',
      'effective.modelPro': 'gemini 4 hydrogen (XHigh · [FORCE-PRO])',
      'effective.modelLite': 'gemini 3.5 flash-lite',
      'effective.modelInherit': 'Inherits main model',
      'effective.tierAuto': 'Tier auto → {tier}',
      'effective.tierFixed': 'Tier {tier}',
      'effective.tierEnv': 'Tier {tier} (env)',
      'effective.guardNormal': 'Guard Normal',
      'effective.guardLite': 'Guard Lite',
      'effective.guardShadow': 'Guard Shadow',
      'effective.guardOff': 'Guard Off',
      'effective.policyLine': '{tierPart} · {guardPart}',
      'orch.badgeCoexist': 'Native Orchestrator · Coexist',
      'orch.badgeLiteFull': 'Native Orchestrator · Lite-Full',
      'orch.badgeMeta': '{badge} · {details}',
      'fallback.banner': 'Model alias "{from}" failed routing and auto-fell back to inherit: {reason}',
      'fallback.bannerNoReason': 'Model alias "{from}" failed routing and auto-fell back to inherit.',
      'action.resetFallback': 'Reset Auto-Route',
      'feedback.fallbackReset': 'Route fallback cleared ({count} session(s) reset).',
      'feedback.actionFailed': 'Action failed: {message}',

      'orchMode.label': 'Orchestrator',
      'orchMode.seg.coexist': 'Coexist (Recommended)',
      'orchMode.seg.liteFull': 'Lite-Full',
      'orchMode.desc.pending': 'Pending',
      'orchMode.desc.coexist': 'Coexist: allows native edits & multi-wave dispatch while keeping read offloading, slicing & file locks',
      'orchMode.desc.liteFull': 'Lite-Full: also exempts main read quota; retains large-file guards, anti-recursion & file locks',
      'orchMode.desc.envOverride': 'Pinned to {mode} by PRO_ORCHESTRATOR_MODE env ({desc})',

      'telemetry.label': 'ROI & Stats',
      'telemetry.scopeGroup': 'Telemetry scope',
      'telemetry.scope.session': 'Session',
      'telemetry.scope.7d': '7 Days',
      'telemetry.offloaded': 'Offloaded',
      'telemetry.offloadedSub': 'Research {research} · Self {self}',
      'telemetry.blocked': 'Blocked',
      'telemetry.blockedSub': 'Dump {dumps} · Shell {shell} · Thrash {thrash}',
      'telemetry.glue': 'Glue Exempt',
      'telemetry.glueSub': 'Direct {direct} · Fallback {fallback}',
      'telemetry.tokensSaved': 'Est. Saved',
      'telemetry.frictionSub': 'Friction {rate}% ({denied}/{total})',
      'telemetry.frictionHint': 'Hook friction rate is elevated ({rate}%). Consider raising Task Scale to reduce interruptions.',

      'emergency.label': 'Emergency',
      'emergency.bypassArm': 'Bypass 1 Turn (Pro)',
      'emergency.bypassArmed': 'Bypass Armed · ~{mins}m left (Click to clear)',
      'emergency.cleanLocks': 'Clean Stale Locks ({count})',
      'emergency.locksPending': 'Inspecting lock files…',
      'emergency.locksSummary': 'Locks: {total} total ({stale} stale) · Build lock: {build} · Active claim sessions: {claims}',
      'emergency.buildActive': 'active',
      'emergency.buildIdle': 'idle',
      'emergency.bypassArmedToast': 'Armed 1-turn direct bypass (~{mins}m window for next main read/write).',
      'emergency.bypassClearedToast': 'Cleared 1-turn bypass.',
      'emergency.locksCleanedToast': 'Removed {removed} stale lock(s); {remaining} remaining.',

      'state.loading': 'Loading',
      'state.disconnected': 'Offline',
      'state.saving': 'Saving',
      'state.dirty': 'Unsaved',
      'state.saved': 'Saved',

      'settings.ariaLabel': 'Subagent routing and task scale settings',
      'model.label': 'Worker Model',
      'model.seg.auto': 'Auto',
      'model.seg.flash': 'Flash',
      'model.seg.inherit': 'Inherit',
      'model.seg.flash_lite': 'Lite',
      'model.seg.pro': 'Pro',

      'effort.pending': 'Pending',
      'model.desc.autoHydrogenId': 'Auto · prioritizes PRO_HYDROGEN_ID ({id})',
      'model.desc.autoHydrogen': 'Auto · resolves to Hydrogen Worker{source}',
      'model.desc.autoFlash': 'Auto · falls back to Flash Worker{source}',
      'model.desc.autoUnknown': 'Auto · probes Hydrogen capability at main session start',
      'model.desc.source': ' (source {source})',
      'model.desc.flash': 'gemini 4 hydrogen · Reasoning High',
      'model.desc.flash_lite': 'gemini 3.5 flash-lite · Host default reasoning',
      'model.desc.pro': 'gemini 4 hydrogen · Reasoning XHigh',
      'model.desc.inherit': 'Inherits main session model · Follows main reasoning',

      'taskTier.label': 'Task Scale',
      'taskTier.seg.auto': 'auto',
      'taskTier.desc.pending': 'Pending',
      'taskTier.desc.auto': 'Inferred from prompt & scope (baseline M: Read 3 · Write 2 · Fanout 5)',
      'taskTier.desc.autoEnv': 'Pinned to {tier} by PRO_TASK_TIER ({quota})',
      'taskTier.desc.S': 'Read 2 · Write 1 · Fanout 2',
      'taskTier.desc.M': 'Read 3 · Write 2 · Fanout 5',
      'taskTier.desc.L': 'Read 5 · Write 3 · Fanout 5 · 2 batches',
      'taskTier.desc.XL': 'Read 8 · Write 4 · Fanout 5 · 3 batches',

      'guard.proPrefix': 'Pro / XHigh requires ',
      'guard.proSuffix': ' in the user message for this turn; otherwise it falls back to the default policy.',

      'override.roleResearch': 'research {model}',
      'override.roleSelf': 'self {model}',
      'override.banner': 'Environment override active: {items} (panel saves do not override env vars).',
      'override.note': 'Active environment overrides (read-only): {items}.',

      'policy.summary': 'Advanced: Native Orchestrator & Env Vars',
      'policy.overrideBadge': 'Overridden',
      'policy.modelNote': 'Actual model and tier availability depend on account permissions and host version; the main model picks subagent types automatically.',
      'policy.part1': 'Native Orchestrator dispatches its own workers without panel tiers. Standard sessions check role env vars (',
      'policy.part2': ') first, then ',
      'policy.part3': ', then the panel tier. Under Auto, a valid ',
      'policy.part4': ' takes precedence over the default policy.',
      'policy.tierPrefix': 'Turn ',
      'policy.tierMid': ' and ',
      'policy.tierSuffix': ' env override the panel task scale setting.',

      'lock.reloadRequired': 'Plugin updated — editing is locked until you reload the plugin in AGY and reload this panel.',

      'feedback.saving': 'Saving settings…',
      'feedback.saved': 'Settings saved.',
      'feedback.savedPreview': 'Saved to preview session only (not written to plugin).',
      'feedback.discarded': 'Unsaved changes discarded.',
      'feedback.resetClean': 'Already set to Auto.',
      'feedback.saveFailed': 'Save failed: {message} Draft preserved.',

      'saveBar.unsaved': '{count} unsaved',
      'action.discard': 'Discard',
      'action.reset': 'Reset all to Auto',
      'action.resetTitle': 'Reset worker model and task scale to Auto (takes effect after saving)',
      'action.save': 'Save',
      'action.saving': 'Saving…',

      'release.label': 'Plugin Update',
      'installKind.detecting': 'Detecting',
      'installKind.unknown': 'Unknown',
      'installKind.global': 'Global install',
      'installKind.workspace': 'Workspace install',
      'installKind.custom': 'Custom install',
      'installKind.git': 'Git worktree',
      'installKind.unsupported': 'Update unsupported',

      'install.releaseLink': 'View Release',
      'install.targetDetecting': 'Detecting local install path…',
      'install.targetUnknown': 'Install path not detected',
      'install.targetDisconnected': 'Local service disconnected',

      'update.default': 'Check GitHub Release and replace this install when newer.',
      'update.cachedLatest': 'Up to date',
      'update.cachedNewer': 'Update available {version}',
      'update.cachedNewerUnsupported': 'Update available {version} · {reason}',
      'update.checking': 'Checking for the latest release and updating this install if newer…',
      'update.unsupportedFallback': 'This installation cannot be updated from the panel.',
      'update.dirtyGuard': 'Save or discard unsaved changes before updating.',
      'update.current': 'No update available; keeping local {version}.',
      'update.updated': 'Updated from {previous} to {version}. Reload the plugin in AGY, then reopen the panel.',
      'update.failed': 'Update unconfirmed: {message} You can retry.',
      'action.update': 'Check for updates',
      'action.installUpdate': 'Update',
      'action.updating': 'Updating…',
      'action.reload': 'Reload panel',
      'action.copy': 'Copy',
      'action.copied': 'Copied',

      'reasonCode.GIT_CHECKOUT': 'Git worktrees cannot be updated from the panel; use git pull instead.',
      'reasonCode.UNSUPPORTED_LAYOUT': 'This installation layout does not support panel updates.',
      'reasonCode.MISSING_MANIFEST': 'Plugin manifest is missing; cannot verify or update this install.',
      'reasonCode.READ_ERROR': 'Failed to read installation metadata; check file permissions.',
      'reasonCode.PREVIEW_MODE': 'Browser preview does not update the real plugin.',

      'errorCode.INVALID_JSON': 'Invalid JSON request payload.',
      'errorCode.INVALID_MODEL': 'Unknown subagent model tier.',
      'errorCode.INVALID_TASK_TIER': 'Unknown task scale tier.',
      'errorCode.INVALID_ORCHESTRATOR_MODE': 'Unknown native orchestrator coexist mode.',
      'errorCode.INVALID_ACTION': 'Invalid control action.',
      'errorCode.SAVE_FAILED': 'Save failed; check write permissions on the plugin data directory.',
      'errorCode.ACTION_FAILED': 'Action failed; please retry.',
      'errorCode.UPDATE_IN_PROGRESS': 'An update is already in progress.',
      'errorCode.UPDATE_UNSUPPORTED': 'This installation does not support panel updates.',
      'errorCode.UPDATE_FAILED': 'Update failed; check network and local install directory, then retry.',

      'error.incompleteData': 'Local service returned incomplete data; reopen the panel to verify.',
      'error.httpStatus': 'Local service returned HTTP {status}.',
    },
  };

  function normalizeLang(value) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim().toLowerCase();
    if (trimmed === 'en' || trimmed.startsWith('en-')) return 'en';
    if (trimmed === 'zh' || trimmed === 'zh-cn' || trimmed.startsWith('zh-')) return 'zh-CN';
    return null;
  }

  function detectLang() {
    try {
      const queryLang = normalizeLang(new URLSearchParams(window.location.search).get('lang'));
      if (queryLang && SUPPORTED.includes(queryLang)) return queryLang;
    } catch {}
    try {
      const stored = normalizeLang(window.localStorage?.getItem(STORAGE_KEY));
      if (stored && SUPPORTED.includes(stored)) return stored;
    } catch {}
    const navLang = typeof navigator !== 'undefined' ? String(navigator.language || '') : '';
    return navLang.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
  }

  function saveLang(lang) {
    const normalized = normalizeLang(lang) || 'zh-CN';
    try {
      window.localStorage?.setItem(STORAGE_KEY, normalized);
    } catch {}
    return normalized;
  }

  function t(lang, key, vars) {
    const active = normalizeLang(lang) || 'zh-CN';
    const dict = MESSAGES[active] || MESSAGES['zh-CN'];
    let template = Object.hasOwn(dict, key) ? dict[key]
      : Object.hasOwn(MESSAGES['zh-CN'], key) ? MESSAGES['zh-CN'][key]
      : key;
    if (vars && typeof vars === 'object') {
      template = template.replace(/\{(\w+)\}/g, (_, name) => (
        Object.hasOwn(vars, name) && vars[name] !== undefined && vars[name] !== null ? String(vars[name]) : ''
      ));
    }
    return template;
  }

  window.PanelI18n = { detectLang, saveLang, t, MESSAGES };
})();
