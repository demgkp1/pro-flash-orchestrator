// Optional browser smoke; no installs, external requests, real settings or releases.
// NODE_PATH may point at existing Playwright; PANEL_BROWSER selects Chromium; PANEL_SCREENSHOT is optional.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { startPanel } from '../sidecars/panel/main.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const token = 'ui-smoke-only';
const currentVersion = '0.8.0', nextVersion = '0.8.1';
let settings = { model: 'auto', taskTier: 'auto' }, overrides = { research: null, self: 'flash_lite' };
let install = { kind: 'workspace', target: '/示例工作区/.gemini/plugins/pro-flash-orchestrator', version: currentVersion, canUpdate: true };
let saveError = true, updateResult = 'error', updateGate, releaseUpdate;
const actions = {
  readPanelSettings: () => ({ model: settings.model }),
  readTaskTierSetting: () => ({ tier: settings.taskTier }),
  panelModelOverrides: () => overrides,
  inspectPanelInstall: () => install,
  writePanelSettings(next) { if (saveError) throw Error('fixture write failure'); settings = { ...settings, model: next.model }; return { model: settings.model }; },
  writeTaskTierSetting(next) { if (saveError) throw Error('fixture write failure'); settings = { ...settings, taskTier: next.tier }; return { tier: settings.taskTier }; },
  async updateFromPanel() {
    if (updateResult === 'error') throw Error('fixture update failure');
    if (updateResult === 'current') return { status: 'current', version: install.version, previousVersion: install.version };
    await updateGate;
    const previousVersion = install.version; install = { ...install, version: nextVersion };
    return { status: 'updated', version: install.version, previousVersion };
  },
};
const browser = await chromium.launch(process.env.PANEL_BROWSER ? { executablePath: process.env.PANEL_BROWSER } : { channel: 'chrome' });
let host, preview, count = 0;
function pass(label) { console.log(`ok ${++count} - ${label}`); }
try {
  host = await startPanel({ preview: false, uiToken: token, actions });
  preview = await startPanel({ preview: true, actions });
  const url = s => `http://127.0.0.1:${s.address().port}`;
  const context = await browser.newContext({ colorScheme: 'dark', locale: 'zh-CN', viewport: { width: 800, height: 760 } });
  const requests = [], errors = [], outside = [];
  await context.route('**/*', async route => {
    const u = new URL(route.request().url());
    if (![url(host), url(preview)].includes(u.origin)) { outside.push(u.origin); return route.abort(); }
    return route.continue();
  });
  const page = await context.newPage();
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', r => { if (new URL(r.url()).pathname.startsWith('/api/')) requests.push(r); });
  const $ = id => page.locator(`#${id}`);
  const policy = page.locator('details#advanced-policy > summary');
  const modelRadio = v => page.locator(`input[name="model"][value="${v}"]`);
  const tierRadio = v => page.locator(`input[name="taskTier"][value="${v}"]`);
  const selectedModel = () => page.locator('input[name="model"]:checked').inputValue();
  const selectedTier = () => page.locator('input[name="taskTier"]:checked').inputValue();
  const selectModel = v => modelRadio(v).locator('..').click();
  const selectTier = v => tierRadio(v).locator('..').click();
  const langBtn = lang => page.locator(`.lang-switch button[data-lang="${lang}"]`);
  const message = (id, text) => $(id).filter({ hasText: text }).waitFor();
  const dirty = () => message('save-state', '未保存');
  const mutations = () => requests.filter(r => r.method() === 'POST');
  await page.goto(`${url(host)}/?token=${token}`); await message('save-state', '已保存');
  assert.equal(await page.title(), 'Pro-Flash Orchestrator');
  assert.equal(await page.locator('h1').innerText(), 'Pro-Flash Orchestrator');
  assert.deepEqual(requests.map(r => [r.method(), new URL(r.url()).pathname]), [['GET', '/api/state']]);
  assert.equal(requests[0].headers()['x-sidecar-token'], token);
  const { csrfToken } = await (await requests[0].response()).json();
  assert.equal(await $('panel-version').innerText(), `v${currentVersion}`);
  assert.equal(await selectedModel(), 'auto');
  assert.equal(await selectedTier(), 'auto');
  assert.equal(await $('save-bar').isHidden(), true);
  assert.match(await $('model-desc').innerText(), /自动/);
  pass('preload bridge precedes app; authenticated local state GET only');

  assert.equal(await page.locator('[role="radiogroup"]').count(), 2);
  assert.deepEqual(await page.locator('input[name="model"]').evaluateAll(inputs => inputs.map(i => i.value)), ['auto', 'flash', 'inherit', 'flash_lite', 'pro']);
  assert.deepEqual(await page.locator('input[name="taskTier"]').evaluateAll(inputs => inputs.map(i => i.value)), ['auto', 'S', 'M', 'L', 'XL']);
  for (const [value, descPart] of [['flash_lite', '宿主默认'], ['flash', 'High'], ['inherit', '继承当前主会话模型'], ['pro', 'XHigh']]) {
    await selectModel(value); await dirty();
    assert.equal(await $('save-bar').isVisible(), true);
    await message('model-desc', descPart);
    assert.equal(await $('pro-guard').isVisible(), value === 'pro');
  }
  await selectTier('L'); await dirty();
  await message('task-tier-desc', '直读 5 · 直改 3 · 并发 5 · 2 批次');
  await message('unsaved-count', '2 项未保存');
  assert.match(await $('pro-guard').innerText(), /\[FORCE-PRO\]/);
  assert.equal(await $('override-banner').isVisible(), true);
  assert.equal(await $('override-badge').isVisible(), true);
  await policy.click(); await message('override-note', '执行 flash_lite'); await policy.click();
  assert.equal(await $('update').isDisabled(), true);
  assert.equal(mutations().length, 0);
  pass('model and task-tier segmented radios, exact order, read-only status and environment state, Pro guard');

  await $('save').click(); await message('settings-feedback', '草稿已保留');
  assert.equal(await selectedModel(), 'pro'); assert.equal(await selectedTier(), 'L');
  assert.deepEqual(settings, { model: 'auto', taskTier: 'auto' });
  saveError = false; overrides = { research: 'pro', self: null };
  await $('save').click(); await message('settings-feedback', '设置已保存。');
  assert.equal(await $('save-bar').isHidden(), true);
  assert.deepEqual(mutations().at(-1).postDataJSON(), { csrfToken, model: 'pro', taskTier: 'L' });
  assert.deepEqual(settings, { model: 'pro', taskTier: 'L' });
  await policy.click(); await message('override-note', '调研 pro');
  if (process.env.PANEL_SCREENSHOT) {
    await page.setViewportSize({ width: 420, height: 900 });
    await page.screenshot({ path: process.env.PANEL_SCREENSHOT, fullPage: true });
    await page.setViewportSize({ width: 800, height: 760 });
  }
  const beforeReset = mutations().length;
  await $('reset').click(); await dirty(); assert.equal(mutations().length, beforeReset);
  await policy.click();
  assert.equal(await selectedModel(), 'auto'); assert.equal(await selectedTier(), 'auto');
  assert.equal(await $('pro-guard').isVisible(), true);
  await $('discard').click(); assert.equal(await selectedModel(), 'pro'); assert.equal(await selectedTier(), 'L');
  overrides = { research: null, self: null };
  await policy.click(); await $('reset').click(); await policy.click();
  await $('save').click(); await message('settings-feedback', '设置已保存。');
  assert.deepEqual(settings, { model: 'auto', taskTier: 'auto' });
  assert.equal(await $('pro-guard').isHidden(), true);
  assert.equal(await $('override-banner').isHidden(), true);
  assert.equal(await $('override-badge').isHidden(), true);
  assert.equal(mutations().length, beforeReset + 1);
  pass('save failures keep drafts; reset and discard stay local; save sends model, taskTier and CSRF and refreshes overrides');

  await $('update').click(); await message('update-feedback', '更新未确认');
  assert.equal(await $('reload').isHidden(), true);
  updateResult = 'current'; await $('update').click(); await message('update-feedback', `没有可用更新，已保留本机 v${currentVersion}。`);
  assert.doesNotMatch(await $('update-feedback').innerText(), /已是最新/);
  assert.equal(await $('reload').isHidden(), true);
  updateGate = new Promise(resolve => { releaseUpdate = resolve; });
  updateResult = 'updated';
  const updateRequest = page.waitForRequest(r => r.method() === 'POST' && r.url().endsWith('/api/update'));
  await $('update').click(); await message('update-label', '更新中');
  assert.equal(await $('update').isDisabled(), true);
  assert.equal(await modelRadio('auto').isDisabled(), true);
  assert.equal(await tierRadio('auto').isDisabled(), true);
  assert.deepEqual((await updateRequest).postDataJSON(), { csrfToken });
  releaseUpdate(); await $('reload').waitFor(); await message('update-feedback', `已从 v${currentVersion} 更新至 v${nextVersion}`);
  assert.equal(await $('reload-lock-hint').isVisible(), true);
  assert.equal(await $('panel-version').innerText(), `v${currentVersion}`); // Open panel hasn't reloaded yet.
  await $('reload').click(); await message('panel-version', `v${nextVersion}`);
  pass('only explicit update POST; error/current/in-flight/success and real reload remain distinct');

  await langBtn('en').click();
  await message('save-state', 'Saved');
  assert.equal(await page.title(), 'Pro-Flash Orchestrator');
  assert.equal(await page.locator('h1').innerText(), 'Pro-Flash Orchestrator');
  assert.equal(await page.evaluate(() => document.documentElement.lang), 'en');
  assert.equal(await langBtn('en').getAttribute('aria-pressed'), 'true');
  assert.equal(await langBtn('zh-CN').getAttribute('aria-pressed'), 'false');
  assert.equal(await $('effective-label').innerText(), 'Effective');
  assert.equal(await $('model-label').innerText(), 'Worker Model');
  assert.match(await $('model-desc').innerText(), /^Auto/);
  assert.equal(await page.evaluate(() => localStorage.getItem('pfo.panel.lang')), 'en');
  await page.reload(); await message('save-state', 'Saved');
  assert.equal(await page.evaluate(() => document.documentElement.lang), 'en');
  assert.equal(await $('effective-label').innerText(), 'Effective');
  await langBtn('zh-CN').click(); await message('save-state', '已保存');
  assert.equal(await page.evaluate(() => document.documentElement.lang), 'zh-CN');
  assert.equal(await page.evaluate(() => localStorage.getItem('pfo.panel.lang')), 'zh-CN');
  await page.goto(`${url(host)}/?token=${token}&lang=en`); await message('save-state', 'Saved');
  assert.equal(await page.evaluate(() => document.documentElement.lang), 'en');
  await page.goto(`${url(host)}/?token=${token}`); await message('save-state', '已保存');
  pass('bilingual UI switching, query override and localStorage persistence');

  await page.route('**/api/state', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      version: currentVersion,
      settings: { model: 'auto', taskTier: 'auto' },
      overrides: { research: null, self: null },
      install: { kind: 'git', target: '/repo', version: currentVersion, canUpdate: false, reasonCode: 'GIT_CHECKOUT' },
      runtime: { hasHydrogen: true, capabilitySource: 'cache', hydrogenId: null },
      guard: { mode: 'enforce', lite: false, taskTierOverride: null },
      updateCheck: { latestVersion: '0.9.0', releaseUrl: 'https://github.com/example/repo/releases/tag/v0.9.0', checkedAt: '2026-11-26T00:00:00Z' },
      csrfToken,
    }),
  }));
  await page.reload(); await message('install-kind', 'Git 工作树');
  await message('effective-worker', 'Hydrogen Worker · 来源 cache');
  await message('model-desc', 'Hydrogen Worker');
  await message('update-feedback', '有新版 v0.9.0');
  assert.equal(await $('latest-release-link').getAttribute('href'), 'https://github.com/example/repo/releases/tag/v0.9.0');
  await message('update-feedback', 'git pull');
  await langBtn('en').click();
  await message('update-feedback', 'Git worktrees cannot be updated');
  await langBtn('zh-CN').click();
  await page.unroute('**/api/state');
  pass('runtime hydrogen status, updateCheck release link and localized reasonCode');

  await page.route('**/api/state', route => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: '<img onerror="bad()">本机未就绪' }) }));
  await page.reload(); await $('retry').waitFor(); await message('connection-text', '<img');
  assert.equal(await $('connection').locator('img').count(), 0); assert.equal(await $('save').isDisabled(), true);
  await page.unroute('**/api/state'); await $('retry').click(); await message('save-state', '已保存');
  const longTarget = `/测试工作树/${'路径'.repeat(90)}`;
  install = { ...install, kind: 'git', canUpdate: false, target: longTarget, reason: 'Git 工作树不能在此更新。' };
  const postCount = mutations().length;
  await page.goto(`${url(preview)}/`); await message('install-kind', 'Git 工作树');
  assert.equal(await $('update').isDisabled(), true); assert.equal(requests.at(-1).headers()['x-sidecar-token'], undefined);
  assert.equal(await $('install-target').getAttribute('title'), longTarget);
  assert.equal(await $('copy-path').isEnabled(), true);
  await page.setViewportSize({ width: 320, height: 700 }); await page.emulateMedia({ colorScheme: 'light' });
  await policy.click();
  await modelRadio('auto').focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await selectedModel(), 'flash');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.equal(await $('reset').isVisible(), true); assert.equal(mutations().length, postCount);
  await $('discard').click(); assert.equal(await selectedModel(), 'auto'); assert.equal(await selectedTier(), 'auto');
  assert.deepEqual(errors, []); assert.deepEqual(outside, []);
  pass('recoverable load errors, browser preview, keyboard segmented radios and narrow-screen layout');
  console.log(`${count} browser smoke groups passed.`);
} finally {
  // A failed assertion while the mock updater is waiting must not hang cleanup.
  releaseUpdate?.();
  await browser.close();
  for (const s of [host, preview]) if (s) { s.closeAllConnections(); await new Promise(resolve => s.close(resolve)); }
}
