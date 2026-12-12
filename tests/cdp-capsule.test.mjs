import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { CdpCapsuleInjector } from '../lib/cdp-injector.mjs';
import { LoopbackSocket } from '../lib/cdp-socket.mjs';
import { HttpBridgeServer } from '../lib/http-bridge.mjs';
import { PLUGIN_ROOT } from '../lib/paths.mjs';
import { createHub, listen, until } from './helpers/fixtures.mjs';
import { debuggerHost, frame, readFrames, upgrade } from './helpers/debugger.mjs';

test('loopback WebSocket buffers split masked 7/16/64-bit frames, fragmented Unicode and control frames', async () => {
  const http = await listen((_req, res) => res.end());
  let socket, client;
  try {
    // Force transport boundaries even when TCP coalesces consecutive localhost writes.
    class SplitSocket extends LoopbackSocket {
      consume(chunk) {
        for (let start = 0; start < chunk.length;) {
          const end = Math.min(start + (start < 16 ? 1 : 79), chunk.length);
          super.consume(chunk.subarray(start, end));
          start = end;
        }
      }
    }
    http.server.once('upgrade', (req, s) => { socket = s; upgrade(req, s); });
    client = new SplitSocket(http.url.replace('http:', 'ws:') + '/page');
    await once(client, 'open');
    const replies = [];
    readFrames(socket, (op, body, masked) => replies.push({ op, body, masked }));
    for (const text of ['小', '繁'.repeat(300), '🙂'.repeat(20000)]) {
      const message = once(client, 'message');
      socket.write(frame(1, Buffer.from(text), { masked: true }));
      assert.equal((await message)[0].data, text);
    }
    const data = Buffer.from('片🙂尾'), message = once(client, 'message');
    socket.write(Buffer.concat([frame(1, data.subarray(0, 5), { final: false }), frame(9, 'ping'), frame(0, data.subarray(5))]));
    assert.equal((await message)[0].data, data.toString());
    client.send('a'.repeat(300));
    const close = once(client, 'close');
    socket.write(frame(8, Buffer.from([3, 232])));
    await close;
    await until(() => replies.length === 3, 'masked pong, text and close');
    assert.deepEqual(replies.map(r => [r.op, r.masked]), [[10, true], [1, true], [8, true]]);
    assert.equal(replies[0].body.toString(), 'ping');
    assert.deepEqual(replies[2].body, Buffer.from([3, 232]));
    assert.equal(client.totalLength, 0);
  } finally { client?.close(); socket?.destroy(); await http.close(); }
});

async function hostFixture(t) {
  const { hub, root } = createHub(t);
  // Metadata and quotas are unnecessary for a live host discovery test.
  hub.warmMetadata = async () => {};
  const host = await debuggerHost();
  const portFile = join(root, 'DevToolsActivePort');
  writeFileSync(portFile, host.portFile);
  const httpBridge = new HttpBridgeServer({ hub });
  const options = { hub, httpBridge, devToolsPortFiles: [portFile] };
  const injector = new CdpCapsuleInjector(options);
  return { hub, host, options, injector, async close() { try { await injector.dispose(); } finally { await host.close(); } } };
}

test('debugger identity, page eligibility, event-driven discovery and instance-owned hot reload', async t => {
  const f = await hostFixture(t), { host, injector, hub } = f;
  const first = host.add('first', '/c/current');
  hub.store.createJob({ jobId: 'private-other-job', conversationId: 'other-chat', prompt: 'other prompt' });
  const foreign = host.add('foreign', '/settings');
  let newer;
  try {
    host.changeIdentity('/devtools/browser/other');
    await injector.syncNow();
    assert.ok(injector.getStatus().connectionError);
    assert.equal(injector.getStatus().injectionError, null);
    assert.equal(first.overlay, undefined);
    host.changeIdentity('/devtools/browser/fixture');
    first.failEvaluation = true;
    await injector.syncNow();
    assert.ok(injector.getStatus().injectionError);
    assert.equal(injector.getStatus().connectionError, null);
    first.failEvaluation = false;
    injector.start();
    await injector.syncNow();
    assert.ok(first.overlay, host.errors.join('\n'));
    assert.equal(injector.getStatus().injectionError, null);
    assert.equal(foreign.overlay, undefined);
    const state = first.overlay.getState();
    assert.deepEqual(Object.keys(state.conversationStates), ['current']);
    assert.equal(state.otherWindowActiveCount, 1);
    assert.deepEqual(Array.from(state.activeJobs), []);
    for (const key of ['history', 'threads', 'providersSummary', 'models', 'diagnostics']) assert.ok(!(key in state));
    assert.ok(!JSON.stringify(state).includes('other-chat'));
    const late = host.add('created-after-discovery');
    await until(() => late.overlay, 'Target.targetCreated before periodic reconciliation', 2500);
    const oldId = first.overlay.instanceId;
    newer = new CdpCapsuleInjector(f.options);
    await newer.syncNow();
    const newId = first.overlay.instanceId;
    assert.notEqual(newId, oldId);
    await injector.dispose();
    assert.equal(first.overlay.instanceId, newId);
    assert.equal(first.document.getElementById('agy-stepcode-bridge-capsule').dataset.instanceId, newId);
    await newer.dispose();
    assert.equal(first.document.getElementById('agy-stepcode-bridge-capsule'), null);
  } finally { await newer?.dispose(); await f.close(); }
});

test('dispose waits for discovery and page sync in flight and invalidates stale generations', async t => {
  for (const stage of ['discovery', 'snapshot']) {
    const f = await hostFixture(t);
    const page = f.host.add(stage);
    let release, entered;
    const started = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const owner = stage === 'discovery' ? f.injector : f.hub;
    const method = stage === 'discovery' ? '_discoverTargets' : 'getCapsuleSnapshot';
    const original = owner[method].bind(owner);
    t.mock.method(owner, method, async (...args) => { entered(); await gate; return original(...args); });
    try {
      const syncing = f.injector.syncNow();
      await started;
      let disposed = false;
      const teardown = f.injector.dispose().then(() => { disposed = true; });
      await delay(15);
      assert.equal(disposed, false);
      release();
      await Promise.all([syncing, teardown]);
      await f.injector.syncNow();
      assert.equal(f.injector.getStatus().mountedTargets, 0);
      assert.equal(page.overlay, undefined);
    } finally { release(); await f.close(); }
  }
});

test('capsule DOM uses the source logo, fixed natural width, local clock, running speed, always-visible quota refresh and clamped fallback', async t => {
  const f = await hostFixture(t), page = f.host.add('display', '/c/current');
  const refreshed = [];
  t.mock.method(f.hub, 'refreshQuota', async (force, cid) => {
    refreshed.push({ force, cid });
    const quota = { primary: { remainingPercent: 77 }, checkedAt: Date.now(), available: true };
    f.hub.providerState(cid).cache.quota = quota;
    return quota;
  });
  try {
    await f.injector.syncNow();
    assert.ok(page.shadow, f.host.errors.join('\n'));
    const id = name => page.shadow.getElementById(name);
    const asset = readFileSync(join(PLUGIN_ROOT, 'assets/logo.svg'), 'utf8');
    assert.equal(page.context.__AGYStepCodeBridgeConfig.brandSvg, asset);
    assert.ok(page.shadow.markup.includes(asset), 'the injected capsule embeds the unmodified asset bytes');
    const update = changes => page.overlay.updateState({ ...page.overlay.getState(), ...changes });
    const host = page.document.getElementById('agy-stepcode-bridge-capsule');
    assert.equal(host.style.height, '24px');
    assert.equal(host.style.flex, '0 0 auto');
    assert.equal(host.style.width, 'max-content');
    assert.equal(host.style.minWidth, 'max-content');
    assert.equal(host.style.maxWidth, 'none');
    assert.equal(host.nextElementSibling, page.peer);
    assert.equal(id('root').dataset.density, undefined);
    assert.equal(id('cap-menu-button'), null);
    assert.equal(id('cap-menu'), null);
    page.bar.width = 225;
    update({ effectiveDefaults: { model: 'stepfun/step-5', agentAutoReasoningEffort: true, maxAutoReasoningEffort: 'max' } });
    assert.equal(id('root').dataset.density, undefined);
    assert.equal(host.style.maxWidth, 'none');
    assert.equal(id('cap-model').textContent, 'step-5');
    assert.equal(id('cap-effort').textContent, '按需≤max');
    assert.equal(id('cap-clock').hidden, true);
    assert.equal(id('cap-speed').hidden, true);
    assert.equal(id('cap-run-sep').hidden, true);
    update({ quota: { primary: { remainingPercent: 82 } } });
    assert.equal(id('cap-quota').hidden, false);
    assert.equal(id('cap-quota').textContent, '余 82%');
    assert.equal(id('cap-quota').className, '');
    update({ quota: { primary: { remainingPercent: 9 } } });
    assert.equal(id('cap-quota').textContent, '余 9%');
    assert.equal(id('cap-quota').className, 'warn');
    id('cap-refresh').click();
    await until(() => refreshed.length === 1 && id('cap-quota').textContent === '余 77%', 'inline quota refresh');
    update({
      quota: { quotaStatus: 'cross_origin_blocked' },
      activeJobs: [{ conversationId: 'current', model: 'stepfun/step-5', reasoningEffort: 'xhigh', phase: 'thinking', startedAt: Date.now() - 8000, liveTokPerSec: 84.6 }],
    });
    assert.equal(id('cap-quota').hidden, false);
    assert.equal(id('cap-quota').textContent, '额度受限');
    assert.equal(id('cap-quota').className, 'error');
    assert.equal(id('cap-model').textContent, 'step-5');
    assert.equal(id('cap-effort').textContent, 'xhigh');
    assert.equal(id('cap-run-sep').hidden, false);
    assert.equal(id('cap-clock').hidden, false);
    assert.equal(id('cap-speed').hidden, false);
    assert.equal(id('cap-speed').textContent, '84.6 t/s');
    const clock = [...page.intervals].find(([, ms]) => ms <= 1000)[0];
    const firstTick = id('cap-clock').textContent;
    await delay(1020); clock();
    assert.notEqual(id('cap-clock').textContent, firstTick);
    update({ activeJobs: [] });
    assert.ok(!page.intervals.has(clock));
    assert.equal(id('cap-clock').hidden, true);
    assert.equal(id('cap-speed').hidden, true);
    assert.equal(id('cap-run-sep').hidden, true);
    page.bar.remove(); update({});
    assert.equal(host.dataset.dock, 'fixed');
    const rect = host.getBoundingClientRect();
    assert.ok(rect.left >= 8 && rect.right <= page.context.innerWidth - 8);
  } finally { await f.close(); }
});

test('titlebar shrink-0 wrapper keeps fixed natural capsule width without ratcheting', async t => {
  const f = await hostFixture(t), page = f.host.add('titlebar-shrink', '/c/current', { titlebar: true });
  try {
    await f.injector.syncNow();
    assert.ok(page.shadow, f.host.errors.join('\n'));
    const host = page.document.getElementById('agy-stepcode-bridge-capsule');
    assert.equal(host.parentElement, page.group);
    assert.equal(host.style.flex, '0 0 auto');
    assert.equal(host.style.width, 'max-content');
    assert.equal(host.style.maxWidth, 'none');
    for (let i = 0; i < 6; i++) {
      page.group.width = i % 2 ? 12 : 24;
      page.overlay.updateState({ ...page.overlay.getState() });
      const box = host.getBoundingClientRect();
      assert.ok(box.width >= 120, 'capsule width collapsed to ' + box.width + 'px on layout ' + i);
      assert.equal(host.style.maxWidth, 'none');
      assert.equal(page.shadow.getElementById('root').dataset.density, undefined);
      assert.ok(host.nextElementSibling === page.peer, 'capsule must stay before the window controls');
    }
  } finally { await f.close(); }
});

test('two blank capsule windows can pre-arm independently, hide and undo locally, then claim the first new CID', async t => {
  const f = await hostFixture(t);
  const left = f.host.add('left'), right = f.host.add('right');
  const posted = [];
  const call = f.options.httpBridge.dispatchApi.bind(f.options.httpBridge);
  t.mock.method(f.options.httpBridge, 'dispatchApi', async (...args) => {
    const result = await call(...args);
    posted.push({ path: args[1], body: args[3], result });
    return result;
  });
  try {
    f.hub.setConversationAccess({ conversationId: 'existing', enabled: false });
    await f.injector.syncNow();
    assert.ok(left.overlay && right.overlay, f.host.errors.join('\n'));
    assert.notEqual(left.overlay.getState().windowId, right.overlay.getState().windowId);
    for (const page of [left, right]) page.shadow.getElementById('cap-switch').click();
    await until(() => left.overlay.getState().pendingToken && right.overlay.getState().pendingToken, 'both draft receipts');
    assert.notEqual(left.overlay.getState().pendingToken, right.overlay.getState().pendingToken);
    left.overlay.hide();
    const portal = await until(() => left.document.getElementById('agy-stepcode-bridge-portal'), 'draft hide receipt');
    assert.equal(left.shadow, undefined);
    assert.ok(right.shadow);
    assert.equal(f.hub.store.getSettings().enableWindowOverlay, true);
    portal.shadowRoot.getElementById('undo').click();
    await until(() => left.shadow && posted.filter(p => p.path.endsWith('visibility')).length === 2, 'draft undo');
    const [hide, undo] = posted.filter(p => p.path.endsWith('visibility'));
    assert.equal(hide.body.scope, 'draft');
    assert.deepEqual(undo.body, hide.result.undoPayload);
    f.host.navigate(left, '/c/new-chat');
    f.host.navigate(right, '/c/existing');
    await until(() => left.overlay.getState().conversationId === 'new-chat' && right.overlay.getState().conversationId === 'existing', 'first registration');
    assert.equal(f.hub.getConversationAccess('new-chat').enabled, true);
    assert.equal(f.hub.getConversationAccess('existing').enabled, false);
    assert.equal(left.overlay.getState().stepcodeAccess.enabled, true);
  } finally { await f.close(); }
});

test('blank new-conversation page mounts on titlebar-only shell without sidecar and adopts isolated panel draft actions', async t => {
  const f = await hostFixture(t);
  const blank = f.host.add('blank-titlebar-only', '/new', { titlebarOnly: true, hasSidecar: false });
  try {
    await f.injector.syncNow();
    assert.ok(blank.overlay && blank.shadow, 'blank titlebar-only window must mount capsule even with sidecar closed: ' + f.host.errors.join('\n'));
    const host = blank.document.getElementById('agy-stepcode-bridge-capsule');
    assert.equal(host.parentElement, blank.group);
    assert.equal(host.dataset.dock, 'titlebar');
    const cdpScope = { windowId: blank.overlay.getState().windowId, draftId: blank.overlay.getState().draftId };
    assert.ok(cdpScope.windowId && cdpScope.draftId);
    // An isolated cross-origin sidecar panel has synthetic windowId/draftId and requests adoptDraftScope.
    const panelState = await f.hub.getState({ view: 'workbench', conversationId: null, windowId: 'panel-local', draftId: 'panel-draft', adoptDraftScope: '1' });
    assert.deepEqual(panelState.resolvedDraftScope, cdpScope);
    assert.equal(panelState.draftCapsuleHidden, false);
    // Hiding the draft capsule from the sidecar panel using the adopted scope hides the real topbar capsule.
    const hideResult = await f.hub.setCapsuleVisibility({ scope: 'draft', ...panelState.resolvedDraftScope, visible: false });
    await f.injector.syncNow();
    assert.equal(blank.document.getElementById('agy-stepcode-bridge-capsule'), null, 'topbar capsule must disappear when sidecar hides draft');
    // Replaying the undo payload restores the live topbar capsule.
    await f.hub.setCapsuleVisibility(hideResult.undoPayload);
    await f.injector.syncNow();
    assert.ok(blank.document.getElementById('agy-stepcode-bridge-capsule'), 'undo must restore topbar capsule');
    // With two blank windows, adoptDraftScope resolves uniquely when only one window has the sidecar open, and stays null when ambiguous.
    const second = f.host.add('second-blank', '/new', { titlebarOnly: true, hasSidecar: false });
    await f.injector.syncNow();
    assert.equal((await f.hub.getState({ view: 'workbench', conversationId: null, windowId: 'panel-local', draftId: 'panel-draft', adoptDraftScope: '1' })).resolvedDraftScope, undefined);
    second.hostFlags.hasSidecar = true;
    f.host.navigate(second, '/new');
    await until(() => second.overlay && f.hub.draftWindows.get(second.overlay.getState().windowId)?.hasSidecar === true, 'second blank sidecar registration');
    const targeted = await f.hub.getState({ view: 'workbench', conversationId: null, windowId: 'panel-local', draftId: 'panel-draft', adoptDraftScope: '1' });
    assert.deepEqual(targeted.resolvedDraftScope, { windowId: second.overlay.getState().windowId, draftId: second.overlay.getState().draftId });
  } finally { await f.close(); }
});
