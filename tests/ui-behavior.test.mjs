import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { HttpBridgeServer } from '../lib/http-bridge.mjs';
import { PLUGIN_ROOT } from '../lib/paths.mjs';
import { browserReport, systemBrowser } from './helpers/browser.mjs';
import { createHub, json, listen, until, write } from './helpers/fixtures.mjs';
import { panelRoutes, servePanel } from './helpers/panel.mjs';

const read = path => readFileSync(join(PLUGIN_ROOT, path), 'utf8');
const web = 'sidecars/panel/web/';
const moduleNames = ['accounts-settings.js', 'history-threads.js', 'job-inspector.js', 'markdown-diff.js', 'state-sync.js'];

test('Sidecar serves exactly the five installed JS modules with the right MIME and caching policy', async () => {
  const panel = await servePanel(() => {});
  try {
    const manifest = read('scripts/install.mjs').match(/\bconst required\s*=\s*\[([\s\S]*?)\];/)[1];
    const required = [...manifest.matchAll(/'([^']+)'/g)].map(m => m[1]);
    assert.deepEqual(readdirSync(join(PLUGIN_ROOT, web, 'modules')).sort(), moduleNames);
    assert.deepEqual(required.filter(p => p.startsWith(web + 'modules/')).sort(), moduleNames.map(n => web + 'modules/' + n));
    for (const dir of ['tests', 'tests/helpers']) {
      for (const file of readdirSync(join(PLUGIN_ROOT, dir)).filter(n => /\.m?js$/.test(n))) assert.ok(required.includes(dir + '/' + file), file);
    }
    for (const name of moduleNames) {
      const res = await fetch(panel.url + '/modules/' + name);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'application/javascript; charset=utf-8');
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(await res.text(), read(web + 'modules/' + name));
    }
    assert.equal((await fetch(panel.url + '/modules/unlisted.js')).status, 404);
    const html = await (await fetch(panel.url)).text();
    assert.ok(html.includes('/preload.js') && html.includes('/app.js'));
    assert.ok(!html.includes('type="module"'), 'sidecar HTML must load classic script so host SafeContentFrame/proxy iframes never block ES module CORS');
    const appRes = await fetch(panel.url + '/app.js');
    assert.equal(appRes.status, 200);
    assert.equal(appRes.headers.get('content-type'), 'application/javascript; charset=utf-8');
    assert.equal(appRes.headers.get('cache-control'), 'no-store');
    const bundle = await appRes.text();
    new vm.Script(bundle, { filename: 'app.js' });
    assert.ok(!/^\s*(?:import|export)\s/m.test(bundle), 'bundled /app.js must be self-contained classic JS without ESM import/export');
    for (const name of moduleNames) assert.ok(bundle.includes('//# sourceURL=/modules/' + name), 'bundle missing ' + name);
    assert.ok(bundle.includes('__ANTIGRAVITY_SIDECAR_SEARCH__'), 'panel scope reader must support SafeContentFrame search fallback');
  } finally { await panel.close(); }
});

test('Sidecar forwards every HTTP API route with its actual verb, scope and body', async () => {
  const routes = panelRoutes((path, { method, body }) => ({ path, method, body }));
  const exposed = [...routes.keys()].filter(key => key.includes(' /api/'));
  const expected = [...read('lib/http-bridge.mjs').matchAll(/case\s+['"](\/api\/[^'"]+)['"]/g)].map(m => m[1]);
  assert.deepEqual(exposed.map(key => key.split(' ')[1]).sort(), expected.sort());
  const stopAtHub = new Proxy({}, { get() { throw new Error('reached Hub'); } });
  const daemon = new HttpBridgeServer({ hub: stopAtHub });
  for (const key of exposed) {
    const [method, path] = key.split(' ');
    const body = { conversationId: null, windowId: 'scope', label: '中 & 文' };
    const forwarded = await routes.get(key)(body);
    assert.equal(forwarded.method, method);
    if (method === 'GET') {
      const url = new URL(forwarded.path, 'http://127.0.0.1');
      assert.equal(url.pathname, path);
      assert.deepEqual(Object.fromEntries(url.searchParams), { ...body, conversationId: '' });
    } else assert.deepEqual([forwarded.path, forwarded.body], [path, body]);
    try { await daemon.dispatchApi(method, path); }
    catch (err) { assert.notEqual(err.statusCode, 404, key); }
  }
  await assert.rejects(daemon.dispatchApi('GET', '/api/unlisted'), { statusCode: 404 });
});

function luminance(hex) {
  const rgb = hex.match(/[a-f0-9]{2}/gi).map(v => parseInt(v, 16) / 255)
    .map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
  return rgb[0] * .2126 + rgb[1] * .7152 + rgb[2] * .0722;
}

test('Node-side contrast and tab/panel contracts also run without an installed browser', () => {
  const css = read(web + 'styles.css'), html = read(web + 'index.html');
  const dark = name => luminance(css.match(new RegExp('--base-' + name + ':\\s*light-dark\\(#[a-f0-9]+,\\s*(#[a-f0-9]+)\\)', 'i'))[1]);
  const fg = dark('primary-fg');
  for (const [name, minimum] of [['primary', 6.5], ['primary-hover', 8]]) {
    assert.ok((dark(name) + .05) / (fg + .05) >= minimum);
  }
  const attrs = tag => Object.fromEntries([...tag.matchAll(/([\w-]+)="([^"]*)"/g)].map(m => [m[1], m[2]]));
  const tags = [...html.matchAll(/<(?:nav|button|section)\b[^>]*>/g)].map(m => attrs(m[0]));
  assert.equal(tags.filter(t => t.role === 'tablist').length, 1);
  const tabs = tags.filter(t => t.role === 'tab');
  assert.equal(tabs.length, 3);
  assert.equal(tabs.filter(t => t.tabindex === '0' && t['aria-selected'] === 'true').length, 1);
  for (const tab of tabs) assert.ok(tags.some(p => p.role === 'tabpanel' && p.id === tab['aria-controls'] && p['aria-labelledby'] === tab.id));
  const topbar = html.match(/<header class="topbar">([\s\S]*?)<\/header>/)[1];
  assert.ok(!topbar.includes('id="more"') && !topbar.includes('id="more-actions"'), 'topbar must not contain the old more menu');
  const actionIds = ['test-connection', 'toggle-capsule', 'quick-diagnostics'];
  const positions = ['<img src="/logo.svg"', '<div class="topbar-actions"', '<h1 id="conversation-title"', '<button id="access"', '<button id="cancel-arm"']
    .map(token => topbar.indexOf(token));
  assert.ok(positions.every((position, index) => position >= 0 && (!index || position > positions[index - 1])), 'topbar controls are out of order');
  for (const id of actionIds) {
    const tag = topbar.match(new RegExp('<button id="' + id + '"[^>]*>'))[0];
    assert.ok(tag.includes('type="button"') && tag.includes('title="') && tag.includes('aria-label="'), id + ' accessible button contract');
    assert.ok(topbar.includes('id="' + id + '"'));
  }
  assert.ok(topbar.match(/id="toggle-capsule"[^>]*aria-pressed="true"/), 'capsule toggle must expose its visible state');
  assert.ok(!read(web + 'app.js').includes('more-actions'), 'app.js still references the removed popover');
  assert.ok(css.includes('.scroll-fab-group') && css.includes('--toast-height') && css.includes('.scroll-fab:hover'), 'scroll arrow styles are incomplete');
});

test('system headless browser exercises the live Sidecar and the capsule at measured widths', { timeout: 60000 }, async t => {
  const exe = systemBrowser();
  if (!exe) return t.skip('System Chrome/Edge/Chromium is unavailable');
  const costs = await listen((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ code: 200, data: { budget_pool_usages: [
      { pool_name: 'project', total: 100, used: req.url === '/team' ? 19 : 100, cost_currency: 'CNY' },
      { pool_name: 'extra', total: 10, used: 1, cost_currency: 'CNY' },
    ] } }));
  });
  t.after(costs.close);
  const { hub, home, work } = createHub(t, {}, f => {
    const config = json(join(f.home, 'models.json'));
    for (const [id, p] of Object.entries(config.providers)) Object.assign(p, { baseUrl: costs.url + '/v1',
      apiKey: 'fixture-' + id + '-model-key', costApiUrl: costs.url + (id === 'step' ? '/team' : '/self') });
    write(join(f.home, 'models.json'), config);
    write(join(f.data, 'settings.json'), { defaultSandbox: 'workspace-write', uiTheme: 'auto' });
  });
  const scope = { conversationId: 'pane', cwd: work };
  hub.setConversationAccess({ ...scope, enabled: true, workspacePath: work });
  hub.store.updateConversationState('pane', { title: '当前测试对话', workspacePath: work, workspaceName: 'TestWork' });
  hub.store.updateConversationState('other-chat', { title: '另一个历史对话', workspacePath: work, workspaceName: 'OtherWork' });
  const threadId = 'history-thread', sessionFile = join(home, 'history-thread.jsonl');
  const messages = Array.from({ length: 7 }, (_, i) => ({ role: i % 2 ? 'user' : 'assistant', content: 'message ' + i + '\n\n```js\n  value\n```' }));
  write(sessionFile, { id: threadId, file: sessionFile, messages });
  hub.store.saveThreadMeta(threadId, { ...scope, sessionFile });
  for (let i = 0; i < 28; i++) {
    const jobId = 'history-' + String(i).padStart(2, '0');
    hub.store.createJob({ ...scope, threadId, jobId, prompt: '历史记录 ' + i, model: 'step-5' });
    hub.store.finishJob(jobId, { status: 'completed', responseText: 'done' });
  }
  hub.setConversationAccess({ conversationId: 'other-chat', enabled: true, workspacePath: work });
  for (let i = 0; i < 3; i++) {
    const jobId = 'other-history-' + i;
    hub.store.createJob({ conversationId: 'other-chat', cwd: work, jobId, prompt: '跨对话记录 ' + i, model: 'step-5' });
    hub.store.finishJob(jobId, { status: i === 0 ? 'failed' : 'completed', responseText: 'other done' });
  }
  const start = prompt => hub.startAndWaitJob({ ...scope, prompt, mode: 'review', waitSec: 0 });
  const { jobId: a } = await start('Task A [hold] [keep-running]');
  await until(() => hub.runner.jobs.get(a)?.accepted && hub.store.getActiveJob(a)?.steps.some(s => s.status === 'done' && s.kind === 'tool'), 'first running task');
  const { jobId: b } = await start('Task B [wait-for-start] [hold] [keep-running]');
  const markdown = ['# Result', '**strong** and *emphasis*', '', '<script type="text/plain">inert marker</script>',
    '[unsafe](javascript:void) [allowed](https://example.invalid/)', '', '- item', '', '| key | value |', '| --- | --- |', '| A | B |',
    '', '```js', '  sample()', '```', '', ...Array.from({ length: 14 }, (_, i) => '长回复段落 ' + (i + 1) + '：用于验证顶部和底部快捷箭头滚动控制。')].join('\n');
  const patch = ['diff --git a/file b/file', '--- a/file', '+++ b/file', '@@ -1 +1 @@', '-old', '+' + 'long'.repeat(120),
    '@@ -9 +9 @@', '-second', '+replacement', ''].join('\r\n');
  hub.store.setReply(a, markdown);
  hub.store.appendStep(a, 'tool', 'fixture step', 'verbatim step body');
  hub.store.appendFilePatch(a, { path: 'file', patch, status: 'M' });
  const calls = [], api = new HttpBridgeServer({ hub });
  let loseReceipt = true, snapshotGate, releaseSnapshots, report;
  const reported = new Promise(resolve => { report = resolve; });
  const observe = () => ({ calls, a, b, patch, defaultProvider: hub.local.config.defaultProvider,
    provider: hub.resolveEffectiveParams(scope).provider, sandbox: hub.resolveEffectiveParams(scope).sandbox,
    legacy: hub.resolveEffectiveParams(scope).legacySandboxNeedsConfirm, overlayEnabled: hub.store.getSettings().enableWindowOverlay });
  const fixtureRoutes = new Map([
    // Block every /modules/* path to prove the panel boots from the single classic /app.js bundle alone.
    ...moduleNames.map(name => ['GET /modules/' + name, () => new Response('blocked', { status: 404 })]),
    ['GET /harness', () => new Response('<!doctype html><meta charset="utf-8"><title>Bridge regression</title><iframe id="panel" style="width:460px;height:800px;border:0" src="/?conversationId=pane&windowId=pane-window"></iframe><script type="module" src="/browser-checks.js"></script>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } })],
    ['GET /browser-checks.js', () => new Response(read('tests/helpers/browser-checks.js'), { headers: { 'Content-Type': 'application/javascript' } })],
    ['GET /overlay.js', () => new Response(read('sidecars/panel/overlay-client.js'), { headers: { 'Content-Type': 'application/javascript' } })],
    ['GET /new', () => new Response('<!doctype html><meta charset="utf-8"><title>Fixture - Antigravity</title><body style="margin:0"><header data-testid="title-menu-bar" style="display:flex;width:490px;align-items:center;justify-content:flex-end"><div id="agy-codex-bridge-capsule" style="width:100px;height:24px;flex:none">Codex</div></header>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } })],
    ['GET /observations', observe],
    ['POST /control', ({ action }) => {
      if (action === 'open-worker') writeFileSync(join(home, 'accept-prompt'), '');
      else if (action === 'revise') { hub.store.setReply(a, markdown + '\n\nUpdated reply'); hub.store.upsertStep(a, 'revision-check', { label: 'extra', detail: 'updated detail' }); }
      else if (action === 'hold-state') snapshotGate = new Promise(resolve => { releaseSnapshots = resolve; });
      else if (action === 'resume-state') { snapshotGate = null; releaseSnapshots?.(); }
      else throw new Error('Unknown fixture action');
      return { ok: true };
    }],
    ['POST /report', value => { report(value); return { ok: true }; }],
  ]);
  const panel = await servePanel(async (path, { method, body }) => {
    const url = new URL(path, 'http://127.0.0.1'), query = Object.fromEntries(url.searchParams);
    if (url.pathname === '/api/state' && snapshotGate) await snapshotGate;
    if (url.pathname === '/api/steer' && body.steer === 'end before delivery') await hub.waitJob(body.jobId, { ...scope, cancel: true, waitSec: 3 });
    if (url.pathname === '/api/test-connection') {
      const value = { ok: true, message: '连接正常' };
      calls.push({ path: url.pathname, query, body, hasHistory: false });
      return value;
    }
    const value = await api.dispatchApi(method, url.pathname, query, body);
    calls.push({ path: url.pathname, query, body, unchanged: value.unchanged, deliveryState: value.deliveryState,
      revision: value.revision, undoPayload: value.undoPayload, hasHistory: 'history' in value });
    if (body?.steer === 'retry draft' && loseReceipt) {
      loseReceipt = false;
      throw Object.assign(new Error('Fixture dropped the delivery receipt'), { statusCode: 503 });
    }
    return value;
  }, fixtureRoutes);
  try {
    const report = await browserReport(exe, panel.url + '/harness', reported);
    assert.equal(report.ok, true, (report.stage || 'startup') + ': ' + (report.error || 'missing result'));
    assert.deepEqual(report.widths, [360, 400, 460]);
    assert.equal(report.layouts, 9);
    assert.ok(report.normal >= 6.5 && report.hover >= 8);
    t.diagnostic('Chromium ' + report.browser + ' · 9 layouts · dark primary ' + report.normal.toFixed(2) + ':1 / hover ' + report.hover.toFixed(2) + ':1');
  } finally { releaseSnapshots?.(); await panel.close(); }
});
