(() => {
  'use strict';

  const I18n = window.PanelI18n;
  const $ = id => document.getElementById(id);
  const MODELS = ['auto', 'flash_lite', 'flash', 'pro', 'inherit'];
  const TASK_TIERS = ['auto', 'S', 'M', 'L', 'XL'];
  const ORCH_MODES = ['coexist', 'lite-full'];
  const INSTALL_KIND_KEYS = {
    global: 'installKind.global',
    workspace: 'installKind.workspace',
    custom: 'installKind.custom',
    git: 'installKind.git',
    unsupported: 'installKind.unsupported',
  };
  const MODEL_DESC_KEYS = {
    flash_lite: 'model.desc.flash_lite',
    flash: 'model.desc.flash',
    pro: 'model.desc.pro',
    inherit: 'model.desc.inherit',
  };
  const EFFECTIVE_MODEL_KEYS = {
    flash_lite: 'effective.modelLite',
    flash: 'effective.modelFlash',
    pro: 'effective.modelPro',
    inherit: 'effective.modelInherit',
  };
  const TIER_DESC_KEYS = {
    S: 'taskTier.desc.S',
    M: 'taskTier.desc.M',
    L: 'taskTier.desc.L',
    XL: 'taskTier.desc.XL',
  };

  const standalone = typeof window.sidecar?.fetch !== 'function';
  const fetchLocal = standalone ? window.fetch.bind(window) : window.sidecar.fetch.bind(window.sidecar);

  let lang = I18n.detectLang();
  let state = null;
  let draft = null;
  let busy = 'load';
  let release = null;
  let loadError = null;
  let settingsStatus = null; // { key, tone, error? } | null
  let emergencyStatus = null; // { key, vars?, tone?, error? } | null
  let roiScope = 'recent7d';
  let copyTimer = null;
  let copiedPath = false;

  const t = (key, vars) => I18n.t(lang, key, vars);
  const text = value => typeof value === 'string' && value.trim() !== '';
  const isModel = model => typeof model === 'string' && MODELS.includes(model);
  const isTaskTier = tier => typeof tier === 'string' && TASK_TIERS.includes(tier);
  const isOrchMode = mode => typeof mode === 'string' && ORCH_MODES.includes(mode);
  const isOverride = model => model === null || (model !== 'auto' && isModel(model));
  const versionLabel = version => /^v/i.test(version) ? version : `v${version}`;
  const normalizeVersion = version => text(version) ? version.trim().replace(/^v/i, '') : '';

  const modelRadios = () => [...document.querySelectorAll('input[name="model"]')];
  const tierRadios = () => [...document.querySelectorAll('input[name="taskTier"]')];
  const orchModeButtons = () => [...document.querySelectorAll('#orchestrator-mode button[data-orch-mode]')];
  const roiScopeButtons = () => [...document.querySelectorAll('#roi-scope button[data-roi-scope]')];
  const thumbRafs = new WeakMap();

  function syncSegmentedThumb(group) {
    if (!group) return;
    const pendingRaf = thumbRafs.get(group);
    if (pendingRaf) {
      cancelAnimationFrame(pendingRaf);
      thumbRafs.delete(group);
    }

    const radios = [...group.querySelectorAll('input[type="radio"]')];
    const isDisabled = radios.length > 0 && radios.every(r => r.disabled);
    group.classList.toggle('is-disabled', isDisabled);

    const checked = radios.find(r => r.checked);
    const activeOption = checked?.closest('.seg-option');
    if (!checked || !activeOption) {
      group.classList.remove('has-thumb', 'thumb-animate');
      delete group.dataset.thumbValue;
      return;
    }

    const options = [...group.querySelectorAll('.seg-option')];
    const firstTop = options[0]?.offsetTop ?? 0;
    const wrapped = options.some(opt => Math.abs(opt.offsetTop - firstTop) > 2);
    if (wrapped || activeOption.offsetWidth <= 0) {
      group.classList.remove('has-thumb', 'thumb-animate');
      delete group.dataset.thumbValue;
      return;
    }

    const wasVisible = group.classList.contains('has-thumb');
    const prevValue = group.dataset.thumbValue;
    const nextValue = checked.value;
    const shouldAnimate = wasVisible && prevValue !== undefined && prevValue !== nextValue;

    if (!shouldAnimate) {
      group.classList.remove('thumb-animate');
    }

    group.style.setProperty('--thumb-x', `${activeOption.offsetLeft}px`);
    group.style.setProperty('--thumb-w', `${activeOption.offsetWidth}px`);
    group.style.setProperty('--thumb-y', `${activeOption.offsetTop}px`);
    group.style.setProperty('--thumb-h', `${activeOption.offsetHeight}px`);
    group.classList.add('has-thumb');
    group.dataset.thumbValue = nextValue;

    if (!shouldAnimate) {
      void group.offsetWidth;
      const raf = requestAnimationFrame(() => {
        thumbRafs.delete(group);
        if (group.classList.contains('has-thumb')) {
          group.classList.add('thumb-animate');
        }
      });
      thumbRafs.set(group, raf);
    }
  }

  function syncAllThumbs() {
    syncSegmentedThumb($('model'));
    syncSegmentedThumb($('task-tier'));
  }

  function valid(flag) {
    if (!flag) {
      const err = new Error('incomplete');
      err.isIncomplete = true;
      throw err;
    }
  }

  function toErrorInfo(err) {
    return {
      code: text(err?.code) ? err.code : null,
      rawError: err?.isIncomplete ? null : (text(err?.rawError) ? err.rawError : (text(err?.message) ? err.message : null)),
      status: Number.isInteger(err?.status) ? err.status : null,
    };
  }

  function resolveError(info) {
    if (info?.code) {
      const codeKey = `errorCode.${info.code}`;
      const dict = I18n.MESSAGES[lang] || I18n.MESSAGES['zh-CN'];
      if (Object.hasOwn(dict, codeKey)) return dict[codeKey];
    }
    if (text(info?.rawError)) return info.rawError;
    if (info?.status) return t('error.httpStatus', { status: info.status });
    return t('error.incompleteData');
  }

  function readSettings(data) {
    const model = data?.settings?.model;
    const taskTier = data?.settings?.taskTier;
    const { research, self } = data?.overrides ?? {};
    valid(isModel(model) && isTaskTier(taskTier) && isOverride(research) && isOverride(self));
    return { settings: { model, taskTier }, overrides: { research, self } };
  }

  async function request(path, body) {
    const response = await fetchLocal(path, body === undefined ? { method: 'GET', cache: 'no-store' } : {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const err = new Error(text(data?.error) ? data.error : `HTTP ${response.status}`);
      err.code = text(data?.code) ? data.code : null;
      err.rawError = text(data?.error) ? data.error : null;
      err.status = response.status;
      throw err;
    }
    valid(data && typeof data === 'object');
    return data;
  }

  function write(id, message, tone = '') {
    const el = $(id);
    if (!el) return;
    if (el.textContent !== message) el.textContent = message;
    el.dataset.tone = tone;
  }

  function middleTruncatePath(fullPath, maxChars = 44) {
    if (!text(fullPath)) return '';
    const trimmed = fullPath.trim();
    if (trimmed.length <= maxChars) return trimmed;
    const sep = trimmed.includes('\\') ? '\\' : '/';
    const parts = trimmed.split(/[\\/]/).filter(Boolean);
    if (parts.length >= 4) {
      const prefix = /^[A-Za-z]:/.test(parts[0]) ? `${parts[0]}${sep}` : (trimmed.startsWith(sep) ? sep : `${parts[0]}${sep}`);
      const tail = parts.slice(-2).join(sep);
      const candidate = `${prefix}…${sep}${tail}`;
      if (candidate.length <= maxChars + 8) return candidate;
    }
    const keepStart = Math.max(8, Math.floor((maxChars - 1) * 0.4));
    const keepEnd = Math.max(10, maxChars - 1 - keepStart);
    return `${trimmed.slice(0, keepStart)}…${trimmed.slice(-keepEnd)}`;
  }

  const dirtyCount = () => {
    if (!state || !draft) return 0;
    return Number(draft.model !== state.settings.model)
      + Number(draft.taskTier !== state.settings.taskTier)
      + Number(draft.orchestratorMode !== state.orchestratorMode);
  };
  const isDirty = () => dirtyCount() > 0;
  const editable = () => !!state && !busy && release?.status !== 'updated';

  function formatOverrideList() {
    if (!state) return '';
    const { research, self } = state.overrides;
    const items = [
      research && t('override.roleResearch', { model: research }),
      self && t('override.roleSelf', { model: self }),
    ].filter(Boolean);
    return items.join(lang === 'zh-CN' ? '、' : ', ');
  }

  function renderEffectiveStatus() {
    if (!state) {
      write('effective-worker', t(loadError ? 'effective.disconnected' : 'effective.pending'));
      write('effective-policy', '');
      return;
    }

    const rt = state.runtime || {};
    const guard = state.guard || {};
    const overrideItems = formatOverrideList();

    let workerLine;
    if (guard.lite) {
      workerLine = t('effective.nativeLite');
    } else if (overrideItems) {
      workerLine = t('effective.envOverride', { items: overrideItems });
    } else if (state.settings.model !== 'auto') {
      workerLine = t(EFFECTIVE_MODEL_KEYS[state.settings.model]);
    } else if (text(rt.hydrogenId)) {
      workerLine = t('effective.hydrogenId', { id: rt.hydrogenId });
    } else if (rt.hasHydrogen === true) {
      const worker = t('effective.hydrogenWorker');
      workerLine = text(rt.capabilitySource) ? t('effective.withSource', { worker, source: rt.capabilitySource }) : worker;
    } else if (rt.hasHydrogen === false) {
      const worker = t('effective.flashFallback');
      workerLine = text(rt.capabilitySource) ? t('effective.withSource', { worker, source: rt.capabilitySource }) : worker;
    } else {
      workerLine = t('effective.autoPending');
    }
    write('effective-worker', workerLine);

    const envTier = text(guard.taskTierOverride) ? guard.taskTierOverride : null;
    const tierPart = envTier
      ? t('effective.tierEnv', { tier: envTier })
      : state.settings.taskTier === 'auto'
        ? t('effective.tierAuto', { tier: 'M' })
        : t('effective.tierFixed', { tier: state.settings.taskTier });

    let guardKey = 'effective.guardNormal';
    if (guard.mode === 'off') guardKey = 'effective.guardOff';
    else if (guard.mode === 'shadow') guardKey = 'effective.guardShadow';
    else if (guard.lite) guardKey = 'effective.guardLite';

    write('effective-policy', t('effective.policyLine', { tierPart, guardPart: t(guardKey) }));

    const orch = state.orchestrator;
    const orchActive = Boolean(orch?.active || guard.lite);
    const orchBadge = $('orch-badge');
    if (orchBadge) {
      orchBadge.hidden = !orchActive;
      if (orchActive) {
        const policy = orch?.policy === 'lite-full' ? 'lite-full' : 'coexist';
        orchBadge.dataset.policy = policy;
        const badgeLabel = t(policy === 'lite-full' ? 'orch.badgeLiteFull' : 'orch.badgeCoexist');
        const details = [text(orch?.source) ? orch.source : null, text(orch?.model) ? orch.model : null].filter(Boolean).join(' · ');
        orchBadge.textContent = details ? t('orch.badgeMeta', { badge: badgeLabel, details }) : badgeLabel;
      }
    }

    const fb = state.routeFallback;
    const fbBanner = $('route-fallback-banner');
    if (fbBanner) {
      const fbActive = Boolean(fb?.active);
      fbBanner.hidden = !fbActive;
      if (fbActive) {
        const from = text(fb.from) ? fb.from : 'flash';
        const msg = text(fb.reason)
          ? t('fallback.banner', { from, reason: fb.reason })
          : t('fallback.bannerNoReason', { from });
        write('route-fallback-text', msg);
      }
      if ($('reset-fallback')) $('reset-fallback').disabled = !editable() || !fbActive;
    }
  }

  function renderOrchModeDesc() {
    if (!state || !draft) {
      write('orchestrator-mode-desc', t('orchMode.desc.pending'));
      return;
    }
    const envMode = text(state.orchestratorModeEnvOverride) ? state.orchestratorModeEnvOverride : null;
    const activeMode = draft.orchestratorMode === 'lite-full' ? 'lite-full' : 'coexist';
    const desc = t(activeMode === 'lite-full' ? 'orchMode.desc.liteFull' : 'orchMode.desc.coexist');
    if (envMode && isOrchMode(envMode)) {
      const envDesc = t(envMode === 'lite-full' ? 'orchMode.desc.liteFull' : 'orchMode.desc.coexist');
      write('orchestrator-mode-desc', t('orchMode.desc.envOverride', { mode: envMode, desc: envDesc }));
    } else {
      write('orchestrator-mode-desc', desc);
    }
  }

  function formatTokens(n) {
    const num = Number(n) || 0;
    if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}M`;
    if (num >= 10_000) return `${(num / 1000).toFixed(1)}k`;
    return num.toLocaleString('en-US');
  }

  function renderTelemetry() {
    for (const btn of roiScopeButtons()) {
      btn.setAttribute('aria-pressed', String(btn.dataset.roiScope === roiScope));
    }
    const bucket = state?.telemetry?.[roiScope] || state?.telemetry?.recent7d || null;
    if (!bucket) {
      write('roi-offloaded', '0');
      write('roi-offloaded-sub', '—');
      write('roi-blocked', '0');
      write('roi-blocked-sub', '—');
      write('roi-glue', '0');
      write('roi-glue-sub', '—');
      write('roi-tokens', '0');
      write('roi-friction', '—');
      if ($('friction-hint')) $('friction-hint').hidden = true;
      return;
    }
    const offloaded = Number(bucket.totalOffloaded) || (Number(bucket.researchDispatched || 0) + Number(bucket.selfDispatched || 0));
    const blocked = Number(bucket.dumpsBlocked || 0) + Number(bucket.shellBypassBlocked || 0)
      + Number(bucket.thrashBlocked || 0) + Number(bucket.buildBlocked || 0);
    const rate = Math.round(Number(bucket.frictionRate || 0));
    write('roi-offloaded', String(offloaded));
    write('roi-offloaded-sub', t('telemetry.offloadedSub', {
      research: Number(bucket.researchDispatched || 0),
      self: Number(bucket.selfDispatched || 0),
    }));
    write('roi-blocked', String(blocked));
    write('roi-blocked-sub', t('telemetry.blockedSub', {
      dumps: Number(bucket.dumpsBlocked || 0),
      shell: Number(bucket.shellBypassBlocked || 0),
      thrash: Number(bucket.thrashBlocked || 0),
    }));
    write('roi-glue', String(Number(bucket.glueExempted || 0)));
    write('roi-glue-sub', t('telemetry.glueSub', {
      direct: Number(bucket.directBypasses || 0),
      fallback: Number(bucket.routeFallbacks || 0),
    }));
    write('roi-tokens', formatTokens(bucket.estimatedTokensSaved || 0));
    write('roi-friction', t('telemetry.frictionSub', {
      rate,
      denied: Number(bucket.totalDenied || 0),
      total: Number(bucket.totalAllowed || 0) + Number(bucket.totalDenied || 0),
    }));
    const hintEl = $('friction-hint');
    if (hintEl) {
      hintEl.hidden = !bucket.frictionHint;
      if (bucket.frictionHint) write('friction-hint', t('telemetry.frictionHint', { rate }));
    }
  }

  function renderEmergency() {
    const canAct = editable();
    const bt = state?.bypassTurn;
    const armed = Boolean(bt?.armed && Number(bt?.remainingMs || 0) > 0);
    const bypassBtn = $('bypass-turn-btn');
    if (bypassBtn) {
      bypassBtn.disabled = !canAct;
      bypassBtn.classList.toggle('armed', armed);
      const mins = Math.max(1, Math.ceil(Number(bt?.remainingMs || 0) / 60000));
      write('bypass-turn-label', armed ? t('emergency.bypassArmed', { mins }) : t('emergency.bypassArm'));
    }

    const lh = state?.lockHealth;
    const cleanBtn = $('clean-locks-btn');
    if (cleanBtn) {
      cleanBtn.disabled = !canAct;
      write('clean-locks-label', t('emergency.cleanLocks', { count: Number(lh?.totalLocks || 0) }));
    }
    if ($('lock-health-desc')) {
      if (!state || !lh) {
        write('lock-health-desc', t('emergency.locksPending'));
      } else {
        write('lock-health-desc', t('emergency.locksSummary', {
          total: Number(lh.totalLocks || 0),
          stale: Number(lh.staleLocks || 0),
          build: t(lh.buildLockActive ? 'emergency.buildActive' : 'emergency.buildIdle'),
          claims: Number(lh.activeBatchClaimsSessions || 0),
        }));
      }
    }
    const emEl = $('emergency-feedback');
    if (emEl) {
      if (emergencyStatus) {
        const msg = emergencyStatus.key === 'feedback.actionFailed'
          ? t('feedback.actionFailed', { message: resolveError(emergencyStatus.error) })
          : t(emergencyStatus.key, emergencyStatus.vars);
        emEl.hidden = false;
        write('emergency-feedback', msg, emergencyStatus.tone || '');
      } else {
        emEl.hidden = true;
        write('emergency-feedback', '', '');
      }
    }
  }

  function renderModelDesc() {
    if (!state || !draft) {
      write('model-desc', t('effort.pending'));
      return;
    }
    if (draft.model !== 'auto') {
      write('model-desc', t(MODEL_DESC_KEYS[draft.model]));
      return;
    }
    const rt = state.runtime || {};
    const source = text(rt.capabilitySource) ? t('model.desc.source', { source: rt.capabilitySource }) : '';
    if (text(rt.hydrogenId)) {
      write('model-desc', t('model.desc.autoHydrogenId', { id: rt.hydrogenId }));
    } else if (rt.hasHydrogen === true) {
      write('model-desc', t('model.desc.autoHydrogen', { source }));
    } else if (rt.hasHydrogen === false) {
      write('model-desc', t('model.desc.autoFlash', { source }));
    } else {
      write('model-desc', t('model.desc.autoUnknown'));
    }
  }

  function renderTaskTierDesc() {
    if (!state || !draft) {
      write('task-tier-desc', t('taskTier.desc.pending'));
      return;
    }
    const envTier = text(state.guard?.taskTierOverride) ? state.guard.taskTierOverride : null;
    if (draft.taskTier === 'auto') {
      if (envTier && TIER_DESC_KEYS[envTier]) {
        write('task-tier-desc', t('taskTier.desc.autoEnv', { tier: envTier, quota: t(TIER_DESC_KEYS[envTier]) }));
      } else {
        write('task-tier-desc', t('taskTier.desc.auto'));
      }
      return;
    }
    write('task-tier-desc', t(TIER_DESC_KEYS[draft.taskTier]));
  }

  function renderOverrides() {
    if (!state) {
      $('override-badge').hidden = $('override-note').hidden = $('override-banner').hidden = true;
      return;
    }
    const items = formatOverrideList();
    const hasModelOverrides = items.length > 0;
    const hasTierOverride = text(state.guard?.taskTierOverride);
    $('override-badge').hidden = !(hasModelOverrides || hasTierOverride || state.guard?.lite);
    $('override-note').hidden = $('override-banner').hidden = !hasModelOverrides;
    if (hasModelOverrides) {
      write('override-banner', t('override.banner', { items }));
      write('override-note', t('override.note', { items }));
    }
  }

  function renderInstallMeta() {
    if (!state) {
      const hasError = !!loadError;
      write('panel-version', t('version.pending'));
      $('panel-version').setAttribute('aria-label', t('version.ariaPending'));
      write('install-kind', t(hasError ? 'installKind.unknown' : 'installKind.detecting'));
      write('install-target', t(hasError ? 'install.targetDisconnected' : 'install.targetDetecting'));
      $('install-target').removeAttribute('title');
      $('copy-path').disabled = true;
      $('latest-release-link').hidden = true;
      return;
    }

    const panelVer = versionLabel(state.version);
    write('panel-version', panelVer);
    $('panel-version').setAttribute('aria-label', t('version.ariaLabel', { version: panelVer }));
    write('install-kind', t(INSTALL_KIND_KEYS[state.install.kind]));

    const rawTarget = text(state.install.target) ? state.install.target.trim() : '';
    if (rawTarget) {
      write('install-target', middleTruncatePath(rawTarget));
      $('install-target').setAttribute('title', rawTarget);
      $('copy-path').disabled = false;
    } else {
      write('install-target', t('install.targetUnknown'));
      $('install-target').removeAttribute('title');
      $('copy-path').disabled = true;
    }

    const latestVer = state.updateCheck?.latestVersion;
    const currentVer = state.install.version || state.version;
    const hasNewer = text(latestVer) && normalizeVersion(latestVer) !== normalizeVersion(currentVer);
    const releaseUrl = state.updateCheck?.releaseUrl;
    const safeUrl = hasNewer && text(releaseUrl) && /^https?:\/\//i.test(releaseUrl.trim()) ? releaseUrl.trim() : null;
    $('latest-release-link').hidden = !safeUrl;
    if (safeUrl) $('latest-release-link').setAttribute('href', safeUrl);
    else $('latest-release-link').removeAttribute('href');
  }

  function renderUnsupportedReason() {
    const code = state.install.reasonCode;
    if (text(code)) {
      const key = `reasonCode.${code}`;
      const dict = I18n.MESSAGES[lang] || I18n.MESSAGES['zh-CN'];
      if (Object.hasOwn(dict, key)) return dict[key];
    }
    if (text(state.install.reason)) return state.install.reason;
    return t('update.unsupportedFallback');
  }

  function render() {
    const count = dirtyCount();
    const dirty = count > 0;
    const canEdit = editable();
    const updatedLocked = release?.status === 'updated';

    if (loadError) {
      write('connection-text', t('connection.error', { message: resolveError(loadError) }));
    } else if (busy === 'load') {
      write('connection-text', t('connection.loading'));
    }

    for (const radio of modelRadios()) {
      radio.disabled = !canEdit;
      radio.checked = !!draft && radio.value === draft.model;
    }
    for (const radio of tierRadios()) {
      radio.disabled = !canEdit;
      radio.checked = !!draft && radio.value === draft.taskTier;
    }
    for (const btn of orchModeButtons()) {
      btn.disabled = !canEdit;
      btn.setAttribute('aria-pressed', String(!!draft && btn.dataset.orchMode === draft.orchestratorMode));
    }
    syncAllThumbs();

    if (state) {
      const { research, self } = state.overrides;
      const showGuard = draft.model === 'pro' || research === 'pro' || self === 'pro';
      $('pro-guard').hidden = !showGuard;
      $('model').setAttribute('aria-describedby', `model-desc${showGuard ? ' pro-guard' : ''}`);
    } else {
      $('pro-guard').hidden = true;
      $('model').setAttribute('aria-describedby', 'model-desc');
    }

    renderEffectiveStatus();
    renderModelDesc();
    renderTaskTierDesc();
    renderOrchModeDesc();
    renderTelemetry();
    renderEmergency();
    renderOverrides();
    renderInstallMeta();

    $('reload-lock-hint').hidden = !updatedLocked;
    if (updatedLocked) write('reload-lock-hint', t('lock.reloadRequired'));

    $('reset').disabled = !canEdit || (draft?.model === 'auto' && draft?.taskTier === 'auto');
    $('discard').disabled = !canEdit || !dirty;
    $('save').disabled = !canEdit || !dirty;
    $('save-label').textContent = t(busy === 'save' ? 'action.saving' : 'action.save');

    const saveBarVisible = !!state && (dirty || busy === 'save');
    $('save-bar').hidden = !saveBarVisible;
    if (saveBarVisible) {
      write('unsaved-count', t('saveBar.unsaved', { count: Math.max(count, 1) }));
    }

    const saveStateKey = !state ? (busy ? 'state.loading' : 'state.disconnected')
      : busy === 'save' ? 'state.saving'
      : dirty ? 'state.dirty'
      : 'state.saved';
    const saveStateTone = !state ? '' : busy === 'save' ? 'busy' : dirty ? 'dirty' : 'ok';
    write('save-state', t(saveStateKey), saveStateTone);

    const feedbackEl = $('settings-feedback');
    if (settingsStatus) {
      const msg = settingsStatus.key === 'feedback.saveFailed'
        ? t('feedback.saveFailed', { message: resolveError(settingsStatus.error) })
        : t(settingsStatus.key);
      feedbackEl.hidden = false;
      write('settings-feedback', msg, settingsStatus.tone || '');
    } else {
      feedbackEl.hidden = true;
      write('settings-feedback', '', '');
    }

    const latestVer = state?.updateCheck?.latestVersion;
    const currentVer = state?.install?.version || state?.version;
    const hasNewer = text(latestVer) && text(currentVer) && normalizeVersion(latestVer) !== normalizeVersion(currentVer);
    const hasChecked = text(latestVer) && text(currentVer);

    $('update').hidden = updatedLocked;
    $('reload').hidden = !updatedLocked;
    $('update').disabled = !state?.install.canUpdate || !canEdit || dirty;
    $('update-label').textContent = t(
      busy === 'update' ? 'action.updating' : (hasNewer ? 'action.installUpdate' : 'action.update')
    );

    let updateMsg = t('update.default');
    let updateTone = '';
    if (busy === 'update') {
      updateMsg = t('update.checking');
      updateTone = 'busy';
    } else if (release) {
      updateTone = release.tone;
      if (release.status === 'current') {
        updateMsg = t('update.current', { version: versionLabel(release.version) });
      } else if (release.status === 'updated') {
        updateMsg = t('update.updated', {
          previous: versionLabel(release.previousVersion),
          version: versionLabel(release.version),
        });
      } else {
        updateMsg = t('update.failed', { message: resolveError(release.error) });
      }
    } else if (state && !state.install.canUpdate) {
      const reason = renderUnsupportedReason();
      updateMsg = hasNewer
        ? t('update.cachedNewerUnsupported', { version: versionLabel(latestVer), reason })
        : reason;
    } else if (dirty) {
      updateMsg = t('update.dirtyGuard');
    } else if (hasNewer) {
      updateMsg = t('update.cachedNewer', { version: versionLabel(latestVer) });
    } else if (hasChecked) {
      updateMsg = t('update.cachedLatest');
      updateTone = 'ok';
    }
    write('update-feedback', updateMsg, updateTone);

    $('copy-path-label').textContent = t(copiedPath ? 'action.copied' : 'action.copy');
    const copyUse = $('copy-path-icon')?.querySelector('use');
    if (copyUse) copyUse.setAttribute('href', copiedPath ? '#i-check' : '#i-copy');
  }

  function applyLanguage(nextLang, { persist = false } = {}) {
    lang = persist ? I18n.saveLang(nextLang) : (Object.hasOwn(I18n.MESSAGES, nextLang) ? nextLang : I18n.detectLang());
    document.documentElement.lang = lang;
    document.title = t('page.title');
    for (const el of document.querySelectorAll('[data-i18n]')) {
      el.textContent = t(el.dataset.i18n);
    }
    for (const el of document.querySelectorAll('[data-i18n-aria-label]')) {
      el.setAttribute('aria-label', t(el.dataset.i18nAriaLabel));
    }
    for (const el of document.querySelectorAll('[data-i18n-title]')) {
      el.setAttribute('title', t(el.dataset.i18nTitle));
    }
    for (const btn of document.querySelectorAll('.lang-switch button[data-lang]')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.lang === lang));
    }
    render();
  }

  async function load() {
    busy = 'load';
    loadError = null;
    $('retry').hidden = true;
    $('retry').disabled = true;
    $('connection').hidden = false;
    $('connection').dataset.tone = '';
    render();
    try {
      const data = await request('/api/state');
      const config = readSettings(data);
      const install = data.install;
      valid(text(data.csrfToken) && text(data.version) && Object.hasOwn(INSTALL_KIND_KEYS, install?.kind) && typeof install.canUpdate === 'boolean');
      state = {
        ...config,
        version: data.version,
        csrfToken: data.csrfToken,
        install,
        runtime: data.runtime || null,
        guard: data.guard || null,
        updateCheck: data.updateCheck || null,
        orchestratorMode: isOrchMode(data.orchestratorMode) ? data.orchestratorMode : 'coexist',
        orchestratorModeEnvOverride: text(data.orchestratorModeEnvOverride) ? data.orchestratorModeEnvOverride : null,
        orchestrator: data.orchestrator || null,
        routeFallback: data.routeFallback || null,
        bypassTurn: data.bypassTurn || null,
        lockHealth: data.lockHealth || null,
        telemetry: data.telemetry || null,
      };
      draft = { ...config.settings, orchestratorMode: state.orchestratorMode };
      $('connection').hidden = true;
      settingsStatus = null;
      emergencyStatus = null;
    } catch (err) {
      loadError = toErrorInfo(err);
      $('connection').dataset.tone = 'error';
      $('retry').hidden = false;
      $('retry').disabled = false;
      settingsStatus = null;
    } finally {
      busy = '';
      render();
    }
  }

  async function copyInstallPath() {
    const target = state?.install?.target;
    if (!text(target)) return;
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(target);
        ok = true;
      }
    } catch {}
    if (!ok) {
      const area = document.createElement('textarea');
      area.value = target;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      try { ok = document.execCommand('copy'); } catch {}
      area.remove();
    }
    if (ok) {
      copiedPath = true;
      if (copyTimer) clearTimeout(copyTimer);
      render();
      copyTimer = setTimeout(() => {
        copiedPath = false;
        copyTimer = null;
        render();
      }, 1500);
    }
  }

  for (const btn of document.querySelectorAll('.lang-switch button[data-lang]')) {
    btn.addEventListener('click', () => applyLanguage(btn.dataset.lang, { persist: true }));
  }

  $('retry').addEventListener('click', () => { if (!busy) void load(); });
  $('model').addEventListener('change', e => {
    if (!editable() || !isModel(e.target?.value)) return;
    draft = { ...draft, model: e.target.value };
    settingsStatus = null;
    render();
  });
  $('task-tier').addEventListener('change', e => {
    if (!editable() || !isTaskTier(e.target?.value)) return;
    draft = { ...draft, taskTier: e.target.value };
    settingsStatus = null;
    render();
  });
  for (const btn of orchModeButtons()) {
    btn.addEventListener('click', () => {
      const next = btn.dataset.orchMode;
      if (!editable() || !isOrchMode(next)) return;
      draft = { ...draft, orchestratorMode: next };
      settingsStatus = null;
      render();
    });
  }
  for (const btn of roiScopeButtons()) {
    btn.addEventListener('click', () => {
      const next = btn.dataset.roiScope;
      if (next !== 'latestSession' && next !== 'recent7d') return;
      roiScope = next;
      renderTelemetry();
    });
  }
  $('reset').addEventListener('click', () => {
    if (!editable()) return;
    draft = { model: 'auto', taskTier: 'auto', orchestratorMode: state.orchestratorMode };
    settingsStatus = isDirty() ? null : { key: 'feedback.resetClean', tone: '' };
    render();
  });
  $('discard').addEventListener('click', () => {
    if (!editable()) return;
    draft = { ...state.settings, orchestratorMode: state.orchestratorMode };
    settingsStatus = { key: 'feedback.discarded', tone: '' };
    render();
    const checked = modelRadios().find(r => r.checked) || modelRadios()[0];
    checked?.focus();
  });
  $('save').addEventListener('click', async () => {
    if (!editable() || !isDirty()) return;
    busy = 'save';
    settingsStatus = { key: 'feedback.saving', tone: 'busy' };
    render();
    try {
      const payload = {
        csrfToken: state.csrfToken,
        model: draft.model,
        taskTier: draft.taskTier,
      };
      if (draft.orchestratorMode !== state.orchestratorMode) {
        payload.orchestratorMode = draft.orchestratorMode;
      }
      const resData = await request('/api/settings', payload);
      const config = readSettings(resData);
      Object.assign(state, config);
      if (isOrchMode(resData.orchestratorMode)) {
        state.orchestratorMode = resData.orchestratorMode;
      }
      draft = { ...config.settings, orchestratorMode: state.orchestratorMode };
      settingsStatus = { key: standalone ? 'feedback.savedPreview' : 'feedback.saved', tone: 'ok' };
    } catch (err) {
      settingsStatus = { key: 'feedback.saveFailed', error: toErrorInfo(err), tone: 'error' };
    } finally {
      busy = '';
      render();
    }
  });
  $('reset-fallback')?.addEventListener('click', async () => {
    if (!editable()) return;
    busy = 'action';
    emergencyStatus = null;
    render();
    try {
      const res = await request('/api/reset-fallback', { csrfToken: state.csrfToken });
      state.routeFallback = res.routeFallback ?? null;
      emergencyStatus = {
        key: 'feedback.fallbackReset',
        vars: { count: Number(res.result?.clearedSessions || 0) },
        tone: 'ok',
      };
    } catch (err) {
      emergencyStatus = { key: 'feedback.actionFailed', error: toErrorInfo(err), tone: 'error' };
    } finally {
      busy = '';
      render();
    }
  });
  $('bypass-turn-btn')?.addEventListener('click', async () => {
    if (!editable()) return;
    const armed = Boolean(state?.bypassTurn?.armed && Number(state?.bypassTurn?.remainingMs || 0) > 0);
    const action = armed ? 'clear' : 'arm';
    busy = 'action';
    emergencyStatus = null;
    render();
    try {
      const res = await request('/api/bypass-turn', { csrfToken: state.csrfToken, action });
      state.bypassTurn = res.bypassTurn || null;
      if (action === 'arm') {
        const mins = Math.max(1, Math.ceil(Number(state.bypassTurn?.remainingMs || 600000) / 60000));
        emergencyStatus = { key: 'emergency.bypassArmedToast', vars: { mins }, tone: 'ok' };
      } else {
        emergencyStatus = { key: 'emergency.bypassClearedToast', tone: '' };
      }
    } catch (err) {
      emergencyStatus = { key: 'feedback.actionFailed', error: toErrorInfo(err), tone: 'error' };
    } finally {
      busy = '';
      render();
    }
  });
  $('clean-locks-btn')?.addEventListener('click', async () => {
    if (!editable()) return;
    busy = 'action';
    emergencyStatus = null;
    render();
    try {
      const res = await request('/api/clean-locks', { csrfToken: state.csrfToken, includeBatchClaims: false });
      if (res.lockHealth) state.lockHealth = res.lockHealth;
      emergencyStatus = {
        key: 'emergency.locksCleanedToast',
        vars: {
          removed: Number(res.result?.removedLocks || 0),
          remaining: Number(res.result?.remainingLocks ?? res.lockHealth?.totalLocks ?? 0),
        },
        tone: 'ok',
      };
    } catch (err) {
      emergencyStatus = { key: 'feedback.actionFailed', error: toErrorInfo(err), tone: 'error' };
    } finally {
      busy = '';
      render();
    }
  });
  $('update').addEventListener('click', async () => {
    if (!editable() || !state.install.canUpdate || isDirty()) return;
    busy = 'update';
    render();
    try {
      const data = await request('/api/update', { csrfToken: state.csrfToken });
      valid(['current', 'updated'].includes(data.status) && text(data.version) && text(data.previousVersion));
      state.install.version = data.version;
      release = {
        status: data.status,
        version: data.version,
        previousVersion: data.previousVersion,
        tone: 'ok',
      };
    } catch (err) {
      release = { status: 'error', error: toErrorInfo(err), tone: 'error' };
    } finally {
      busy = '';
      render();
      if (release?.status === 'updated') $('reload').focus();
    }
  });
  $('reload').addEventListener('click', () => {
    if (release?.status === 'updated') window.location.reload();
  });
  $('copy-path').addEventListener('click', () => { void copyInstallPath(); });

  window.addEventListener('resize', syncAllThumbs);
  if (typeof ResizeObserver === 'function') {
    const segObserver = new ResizeObserver(() => syncAllThumbs());
    if ($('model')) segObserver.observe($('model'));
    if ($('task-tier')) segObserver.observe($('task-tier'));
  }
  document.fonts?.ready?.then(() => syncAllThumbs()).catch(() => {});

  applyLanguage(lang);
  void load();
})();
