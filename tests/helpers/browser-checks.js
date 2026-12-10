/** Browser half of the loopback release test. All actions target the shipped panel inside this iframe. */
const frame = document.querySelector('#panel');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const widths = [360, 400, 460], result = { layouts: 0, widths };
let stage = 'panel startup';

function check(condition, message) {
  if (!condition) throw new Error(message);
}
async function wait(read, label, timeout = 3200) {
  const deadline = performance.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await delay(16);
  } while (performance.now() < deadline);
  throw new Error('Timed out waiting for ' + label);
}
const doc = () => frame.contentDocument;
const q = selector => doc().querySelector(selector);
const qa = selector => [...doc().querySelectorAll(selector)];
const visible = node => Boolean(node?.checkVisibility() && node.getClientRects().length);
const observations = () => fetch('/observations', { cache: 'no-store' }).then(r => r.json());
const post = (path, body) => fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const control = action => post('/control', { action });
const clockRefresh = () => doc().dispatchEvent(new Event('visibilitychange'));
function input(node, value) {
  node.value = value;
  node.dispatchEvent(new Event('input', { bubbles: true }));
}
function press(node, key, extra = {}) {
  node.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, ...extra }));
}
async function tab(name) {
  const selected = q('#tab-' + name);
  selected.click();
  await wait(() => selected.getAttribute('aria-selected') === 'true' && !q('#' + name).inert, name + ' view');
}
async function pick(id) {
  const picker = q('.task-picker select');
  picker.value = id;
  picker.dispatchEvent(new Event('change', { bubbles: true }));
  await wait(() => q('#workbench .job-meta .metadata')?.textContent.includes(id), 'selected job ' + id);
}
const jobCalls = async () => (await observations()).calls.filter(c => c.path === '/api/job');
const afterPaint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));

async function layoutAndTabs() {
  stage = 'narrow-pane geometry and tab keyboard controls';
  const names = ['workbench', 'history', 'settings'];
  for (const width of widths) {
    frame.style.width = width + 'px';
    await afterPaint();
    for (const name of names) {
      await tab(name);
      if (name === 'history') await wait(() => q('.history-row'), 'history content');
      if (name === 'settings') await wait(() => q('.account'), 'account content');
      const root = doc().documentElement;
      check(frame.contentWindow.innerWidth === width, 'incorrect test viewport');
      check(root.scrollWidth <= root.clientWidth && doc().body.scrollWidth <= root.clientWidth, name + ' overflows at ' + width);
      check(q('.topbar').getBoundingClientRect().height === 36, 'header height at ' + width);
      check(!q('#more') && !q('#more-actions'), 'legacy more menu must be removed');
      const logo = q('.topbar img'), actions = q('.topbar-actions'), actionBtns = qa('.topbar-actions > button');
      check(logo && actions && actionBtns.map(b => b.id).join(',') === 'test-connection,toggle-capsule,quick-diagnostics', 'three inline action buttons next to logo');
      check(actions.getBoundingClientRect().left >= logo.getBoundingClientRect().right - 1, 'inline buttons must sit right of logo');
      check(new Set(actionBtns.map(b => Math.round(b.getBoundingClientRect().top))).size === 1, 'inline action buttons must share one row');
      const actionStyle = getComputedStyle(actions);
      check((actionStyle.display === 'flex' || actionStyle.display === 'inline-flex') && actionStyle.flexGrow === '0' && actionStyle.flexShrink === '0', 'inline action container contract');
      for (const button of actionBtns) check(button.title && button.getAttribute('aria-label') && button.querySelector('svg'), button.id + ' icon and accessible name');
      check(actions.getBoundingClientRect().right <= q('#conversation-title').getBoundingClientRect().left + 1, 'actions overlap conversation title');
      check(actions.getBoundingClientRect().right <= q('#access').getBoundingClientRect().left + 1, 'actions overlap access switch');
      for (const [id, label] of [['btn-scroll-top', '回到顶部'], ['btn-scroll-bottom', '滑到底部']]) {
        const control = q('#' + id);
        check(control?.getAttribute('aria-label') === label && control.title === label, id + ' accessible label');
        check(control.querySelector('svg') && !control.textContent.trim(), id + ' must be a pure arrow');
      }
      const fabBox = q('.scroll-fab-group').getBoundingClientRect();
      check(fabBox.left >= 0 && fabBox.right <= width, 'scroll controls overflow at ' + width);
      const visibleText = qa('body *').filter(n => visible(n) && [...n.childNodes].some(c => c.nodeType === 3 && c.textContent.trim()));
      const small = visibleText.find(n => parseFloat(getComputedStyle(n).fontSize) < 12);
      check(!small, 'text below 12px in ' + (small?.className || small?.tagName));
      if (name === 'workbench') {
        const task = q('.active-task'), config = q('.config-strip');
        check(config.getBoundingClientRect().top < task.getBoundingClientRect().top, 'configuration must precede the active task');
        check(config.open, 'configuration starts expanded');
      }
      result.layouts++;
    }
  }
  for (const [key, expected] of [['Home', 'workbench'], ['ArrowLeft', 'settings'], ['ArrowRight', 'workbench'], ['End', 'settings']]) {
    press(q('[role=tab][aria-selected=true]'), key);
    const selected = q('[role=tab][aria-selected=true]');
    check(selected.id === 'tab-' + expected && doc().activeElement === selected && selected.tabIndex === 0, key + ' roving focus');
    check(qa('[role=tab]').filter(t => t.tabIndex === 0).length === 1 && visible(q('#' + expected)), key + ' panel visibility');
  }
}

async function topbarActions() {
  stage = 'inline topbar actions and diagnostics shortcut';
  const test = q('#test-connection'), diagnostics = q('#quick-diagnostics'), capsule = q('#toggle-capsule');
  for (const button of [test, diagnostics, capsule]) check(button.title && button.getAttribute('aria-label') && button.querySelector('svg'), button.id + ' accessible icon button');
  const before = (await observations()).calls.length;
  test.click();
  await wait(async () => (await observations()).calls.slice(before).some(call => call.path === '/api/test-connection'), 'test connection action');
  diagnostics.click();
  await wait(() => q('#tab-settings').getAttribute('aria-selected') === 'true' && q('#diagnostics').open
    && doc().activeElement === q('#diagnostics summary'), 'diagnostics shortcut');
  await tab('workbench');
  check(capsule.getAttribute('aria-pressed') === 'true' && capsule.title.includes('隐藏'), 'capsule toggle reflects visible state');
}

function contrast(element) {
  const style = getComputedStyle(element);
  const luminance = color => {
    const rgb = color.match(/[\d.]+/g).slice(0, 3).map(v => Number(v) / 255)
      .map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
    return rgb[0] * .2126 + rgb[1] * .7152 + rgb[2] * .0722;
  };
  const colors = [luminance(style.color), luminance(style.backgroundColor)].sort((a, b) => a - b);
  return (colors[1] + .05) / (colors[0] + .05);
}
async function accountsAndTheme() {
  stage = 'account comparison, sandbox migration and computed contrast';
  await tab('settings');
  const account = q('.account[data-key=step]'), selected = account.querySelector('button.primary');
  const first = q('.account[data-key=stepfun]');
  check(first.getBoundingClientRect().top === account.getBoundingClientRect().top, 'two accounts side by side');
  check(account.querySelector('.balance').textContent === '81 CNY' && first.querySelector('.balance').textContent === '0 CNY', 'distinct account balances');
  check(account.querySelectorAll('li').length === 2 && selected.textContent === '用于本对话', 'pools and local account action');
  const start = (await observations()).calls.length;
  await tab('settings');
  await wait(async () => (await observations()).calls.slice(start).some(c => c.path === '/api/state' && c.query.view === 'settings'), 'settings poll');
  const polled = (await observations()).calls.slice(start);
  check(!polled.some(c => c.path === '/api/history' || c.query.view === 'settings' && c.hasHistory), 'settings fetched history');
  const migration = q('.current-policy .migration');
  check(visible(migration) && q('.current-policy select').disabled, 'legacy sandbox requires a choice');
  migration.querySelector('.actions button').click();
  await wait(() => migration.hidden && !q('.current-policy select').disabled, 'legacy migration');
  check((await observations()).sandbox === 'read-only' && !(await observations()).legacy, 'persisted sandbox choice');
  selected.click();
  await wait(() => account.querySelector('.provider-id').textContent.includes('当前'), 'conversation-only provider');
  check((await observations()).defaultProvider === 'stepfun', 'conversation switch changed CLI defaults');
  account.querySelector('.account-actions button:last-child').click();
  await wait(async () => (await observations()).defaultProvider === 'step', 'explicit CLI opt-in');

  const theme = q('[name=uiTheme]');
  theme.closest('details').open = true;
  async function changeTheme(value) {
    theme.value = value;
    theme.dispatchEvent(new Event('change', { bubbles: true }));
    await wait(() => (doc().documentElement.dataset.theme || 'auto') === value, 'theme ' + value);
  }
  await changeTheme('dark');
  result.normal = contrast(selected);
  // DOM-generated mouse events cannot activate :hover. Add a class alias to each actual
  // hover selector in place, preserving its cascade and specificity without copying colors.
  const rules = [...doc().styleSheets].flatMap(s => [...s.cssRules]).filter(r => r.selectorText?.includes(':hover'));
  const selectors = rules.map(r => r.selectorText);
  try {
    rules.forEach((r, i) => { r.selectorText += ',' + selectors[i].replaceAll(':hover', '.fixture-hover'); });
    selected.classList.add('fixture-hover');
    result.hover = contrast(selected);
  } finally {
    selected.classList.remove('fixture-hover');
    rules.forEach((r, i) => { r.selectorText = selectors[i]; });
  }
  check(result.normal >= 6.5 && result.hover >= 8, 'dark primary contrast ' + [result.normal, result.hover]);
  const colors = () => [q('#access'), first.querySelector('.balance'), q('.notice.warning')]
    .map(node => getComputedStyle(node).color);
  await changeTheme('light');
  const manual = colors();
  doc().documentElement.style.setProperty('--background', '#fafafa');
  await changeTheme('auto');
  check(doc().documentElement.dataset.hostScheme === 'light', 'automatic light host');
  check(JSON.stringify(colors()) === JSON.stringify(manual), 'light status foreground parity');
}

async function reader(a, rawPatch) {
  stage = 'Markdown, hunk copy, lazy steps and revision cache';
  await tab('workbench');
  await pick(a);
  const reply = q('#workbench .reply');
  await wait(() => reply.querySelector('table'), 'full Markdown');
  check(reply.querySelector('h1').textContent === 'Result' && reply.querySelector('strong').textContent === 'strong', 'Markdown heading and strong');
  check(reply.querySelector('em') && reply.querySelector('li') && reply.querySelector('pre code').textContent === '  sample()', 'Markdown structure');
  check(!reply.querySelector('script, img, [onerror]') && reply.textContent.includes('<script'), 'raw markup must stay text');
  check(reply.querySelectorAll('a').length === 1 && reply.querySelector('a').getAttribute('href') === 'https://example.invalid/', 'URL scheme filtering');
  let clipboard;
  Object.defineProperty(frame.contentWindow.navigator, 'clipboard', { configurable: true, value: { async writeText(value) { clipboard = value; } } });
  const file = await wait(() => q('#workbench .file-diff'), 'full job diff');
  file.open = true;
  await wait(() => q('#workbench .patch'), 'lazy diff');
  const patch = q('#workbench .patch'), wrap = patch.querySelector('[aria-pressed]');
  check(patch.querySelectorAll('section.diff-hunk').length === 2 && patch.querySelectorAll('ins').length === 2 && patch.querySelectorAll('del').length === 2, 'hunk and change structure');
  check(getComputedStyle(patch.querySelector('ins')).whiteSpace === 'pre-wrap', 'wrapped by default');
  wrap.click();
  check(wrap.getAttribute('aria-pressed') === 'false' && getComputedStyle(patch.querySelector('ins')).whiteSpace === 'pre', 'raw patch layout');
  patch.querySelector('.patch-tools button:last-child').click();
  await wait(() => clipboard === rawPatch, 'verbatim CRLF clipboard payload');
  const step = qa('#workbench details.step').find(n => n.firstElementChild.textContent.includes('fixture step'));
  check(step?.querySelector('.step-icon svg'), 'key step must render an SVG icon');
  const reads = async () => (await jobCalls()).filter(c => c.query.id === a && c.query.stepIndex === step.dataset.index);
  check(step && (await reads()).length === 0, 'eager step body request');
  step.open = true;
  await wait(() => step.querySelector('pre')?.textContent === 'verbatim step body', 'first step fetch');
  step.open = false; await afterPaint(); step.open = true; await afterPaint();
  check((await reads()).length === 1, 'cached step was fetched twice');

  const heading = reply.querySelector('h1'), selection = doc().getSelection(), range = doc().createRange();
  range.selectNodeContents(heading);
  selection.removeAllRanges(); selection.addRange(range);
  await control('revise'); clockRefresh();
  await wait(async () => (await reads()).length === 2, 'new revision invalidates step cache');
  check(selection.toString() === 'Result' && reply.querySelector('h1') === heading && !reply.textContent.includes('Updated reply'), 'selection survived revision');
  selection.removeAllRanges();
  await wait(() => reply.textContent.includes('Updated reply'), 'deferred reply update');
  const before = reply.firstElementChild, count = (await jobCalls()).length;
  clockRefresh();
  await wait(async () => (await jobCalls()).slice(count).some(c => c.query.sinceRevision && c.unchanged), 'sinceRevision unchanged receipt');
  check(reply.firstElementChild === before, 'unchanged poll replaced the reply DOM');
  const elapsed = q('#workbench .elapsed');
  await control('hold-state');
  try {
    const start = elapsed.textContent;
    await wait(() => elapsed.textContent !== start, 'local one-second clock', 2100);
  } finally { await control('resume-state'); }
}

async function steer(a, b) {
  stage = 'per-job Steer drafts, focus, selection, IME and delivery receipts';
  const area = q('#workbench .steer textarea'), send = q('#workbench .steer button'), badge = q('#workbench .delivery');
  const fill = text => { area.focus(); input(area, text); };
  fill('retry draft'); area.setSelectionRange(2, 7);
  area.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
  const old = (await jobCalls()).length;
  clockRefresh();
  await wait(async () => (await jobCalls()).length > old, 'poll during IME');
  check(doc().activeElement === area && area.value === 'retry draft' && area.selectionStart === 2 && area.selectionEnd === 7, 'poll disturbed composing field');
  press(area, 'Enter', { ctrlKey: true });
  area.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
  check(!(await observations()).calls.some(c => c.path === '/api/steer'), 'IME submit sent a request');
  await pick(b); check(area.value === '', 'draft leaked to second job');
  fill('queued draft'); await pick(a); check(area.value === 'retry draft', 'lost first draft');
  await pick(b); check(area.value === 'queued draft', 'lost second draft');
  send.click(); await wait(() => badge.textContent === '待任务启动', 'queued badge');
  await control('open-worker');
  await pick(a);
  send.click();
  await wait(() => !send.disabled && q('#toast-message').textContent.includes('可重试'), 'lost receipt');
  check(area.value === 'retry draft', 'lost receipt erased draft');
  send.click(); await wait(() => badge.textContent === '已去重', 'duplicate badge');
  const attempts = (await observations()).calls.filter(c => c.body?.steer === 'retry draft');
  check(attempts.length === 2 && attempts[0].body.requestId && attempts[0].body.requestId === attempts[1].body.requestId, 'retry changed requestId');
  fill('new instruction'); press(area, 'Enter', { ctrlKey: true });
  await wait(() => badge.textContent === '已送达', 'delivered badge');
  fill('end before delivery'); send.click();
  await wait(() => badge.textContent === '任务已结束' && area.readOnly, 'ended badge');
}

async function scrollControls() {
  stage = 'page and long-reply scroll arrows with toast clearance';
  await tab('workbench');
  frame.style.width = '360px';
  await afterPaint();
  const page = doc().scrollingElement, reply = q('#workbench .reply-scroll');
  const top = q('#btn-scroll-top'), bottom = q('#btn-scroll-bottom');
  page.scrollTo(0, 0); reply.scrollTop = 0;
  reply.dispatchEvent(new Event('scroll')); page.dispatchEvent(new Event('scroll'));
  await wait(() => top.hidden && !bottom.hidden, 'scroll arrows at the top');
  bottom.click();
  await wait(() => page.scrollHeight - page.clientHeight - page.scrollTop <= 4
    && reply.scrollHeight - reply.clientHeight - reply.scrollTop <= 4, 'smooth scroll to bottom', 4000);
  check(!top.hidden, 'up arrow missing at the bottom');
  top.click();
  await wait(() => page.scrollTop === 0 && reply.scrollTop === 0, 'smooth scroll to top', 4000);
  await afterPaint();
  check(reply.scrollHeight > reply.clientHeight + 40, 'fixture reply must overflow .reply-scroll (' + reply.scrollHeight + '/' + reply.clientHeight + ')');
  page.scrollTo(0, 0); reply.scrollTop = 80; reply.dispatchEvent(new Event('scroll'));
  await wait(() => !top.hidden, 'reply-only scroll shows the up arrow');
  top.click();
  await wait(() => reply.scrollTop <= 4, 'up arrow resets the long reply', 4000);

  q('#toast').hidden = false; q('#undo').hidden = true;
  q('#toast-message').textContent = '滚动按钮与 Toast 共存检查';
  await afterPaint(); await afterPaint();
  const fab = q('.scroll-fab-group').getBoundingClientRect(), notice = q('#toast').getBoundingClientRect();
  check(fab.bottom <= notice.top || fab.top >= notice.bottom || fab.right <= notice.left || fab.left >= notice.right, 'scroll arrows overlap the toast');
  q('#toast').hidden = true;
  await afterPaint();
}

async function history() {
  stage = 'grouped history by conversation, scope, filters, cursor, inline previews, Fork and Continue';
  await tab('history');
  await wait(() => !q('.older').disabled && visible(q('.older')), 'older records button');
  const groups = qa('.conv-group');
  check(groups.length === 2 && groups[0].dataset.key === 'pane' && groups[0].open, 'current conversation group must be expanded first');
  check(qa('.history-row').length === 25, 'initial page size');
  const otherGroup = q('.conv-group[data-key="other-chat"]');
  check(otherGroup && !otherGroup.open && otherGroup.textContent.includes('另一个历史对话'), 'other conversation grouped and collapsed by default');
  otherGroup.querySelector('summary').click();
  await afterPaint();
  check(otherGroup.open, 'conversation group can be expanded manually');
  const refreshAt = (await observations()).calls.length;
  await tab('history');
  await wait(async () => (await observations()).calls.slice(refreshAt).some(call => call.path === '/api/state' && call.query.view === 'history'), 'grouped history refresh');
  check(q('.conv-group[data-key="other-chat"]').open, 'manual expansion must survive refresh');

  q('[data-key="other-history-0"]').click();
  await wait(() => q('.history-drawer').open && q('.history-inspector .job-status')?.textContent.includes('失败'), 'cross-conversation record details');
  q('.close-drawer').click();
  await wait(() => !q('.history-drawer').open, 'close cross-conversation details');

  const scopeSelect = q('.history-filters [name="scopeMode"]');
  check(scopeSelect.value === 'all', 'history scope defaults to all conversations');
  scopeSelect.value = 'current';
  scopeSelect.dispatchEvent(new Event('change', { bubbles: true }));
  await wait(() => qa('.conv-group').length === 1 && q('.conv-group')?.dataset.key === 'pane'
    && !q('.older').disabled && visible(q('.older')), 'current-conversation filter');
  q('.older').click();
  await wait(() => q('[data-key="history-00"]'), 'current-conversation second page');
  const pageCalls = (await observations()).calls.filter(call => call.path === '/api/history');
  check(pageCalls.some(call => call.query.cursor && call.query.conversationId === 'pane' && call.query.historyScope === 'current'), 'page missing scoped cursor');

  scopeSelect.value = 'all';
  scopeSelect.dispatchEvent(new Event('change', { bubbles: true }));
  await wait(() => qa('.conv-group').length === 2 && q('.conv-group[data-key="other-chat"]')?.open, 'all-conversation scope restores groups and state');
  const search = q('.history-filters [name="search"]');
  input(search, '跨对话记录');
  await wait(() => qa('.conv-group').length === 1 && q('.conv-group')?.dataset.key === 'other-chat' && qa('.history-row').length === 3, 'search intersects grouped history');
  input(search, '');
  await wait(() => qa('.conv-group').length === 2, 'clearing search restores groups');
  const status = q('.history-filters [name="status"]');
  status.value = 'failed';
  status.dispatchEvent(new Event('change', { bubbles: true }));
  await wait(() => qa('.conv-group').length === 1 && q('.conv-group')?.dataset.key === 'other-chat' && qa('.history-row').length === 1, 'status intersects grouped history');
  status.value = '';
  status.dispatchEvent(new Event('change', { bubbles: true }));
  await wait(() => qa('.conv-group').length === 2 && !q('.older').disabled && visible(q('.older')), 'clearing status restores groups');

  q('.older').click();
  await wait(() => qa('.history-row').length > 25, 'second page');
  const rows = qa('.history-row');
  check(new Set(rows.map(node => node.dataset.key)).size === rows.length, 'duplicate cursor records');
  q('[data-key="history-00"]').click();
  await wait(() => q('.history-drawer').open && q('.thread-preview code') && !q('.fork').disabled, 'inline preview');
  check(qa('.thread-preview .message').length === 5 && q('.thread-preview code').textContent === '  value', 'five-message formatted preview');
  q('.fork').click();
  await wait(() => !q('.drawer-id').textContent.includes('history-thread') && !q('.continue').disabled, 'new fork');
  const forkId = q('.drawer-id').textContent;
  q('.continue').click();
  const next = q('.continue-form textarea');
  check(visible(next) && doc().activeElement === next, 'inline Continue focus');
  input(next, 'continue fixture');
  q('.continue-form').requestSubmit();
  await wait(async () => (await observations()).calls.some(call => call.path === '/api/run' && call.body?.threadId === forkId), 'Continue bound to fork');
  await wait(() => q('#tab-workbench').getAttribute('aria-selected') === 'true', 'return to continued job');
}

async function hideUndo() {
  stage = 'scoped capsule hide and verbatim Undo from the inline topbar button';
  async function roundtrip(scope) {
    const prior = (await observations()).calls.filter(c => c.path === '/api/capsule-visibility').length;
    const toggle = q('#toggle-capsule');
    const initiallyVisible = toggle.getAttribute('aria-pressed') === 'true';
    toggle.click();
    await wait(() => visible(q('#undo')) && toggle.getAttribute('aria-pressed') === String(!initiallyVisible), 'Undo receipt and capsule state');
    check(toggle.title.includes(initiallyVisible ? '显示' : '隐藏'), 'capsule title follows visibility');
    q('#undo').click();
    const recent = await wait(async () => {
      const calls = (await observations()).calls.filter(c => c.path === '/api/capsule-visibility').slice(prior);
      return calls.length === 2 && calls;
    }, 'Undo replay');
    await wait(() => toggle.getAttribute('aria-pressed') === String(initiallyVisible), 'capsule state restored');
    check(recent[0].body.scope === scope && !recent[0].body.visible, 'wrong hiding scope');
    check(JSON.stringify(recent[1].body) === JSON.stringify(recent[0].undoPayload), 'Undo altered Hub payload');
    check((await observations()).overlayEnabled, 'local hide changed global overlay');
  }
  await roundtrip('conversation');
  frame.src = '/?conversationId=&windowId=blank&draftId=own-draft';
  await wait(() => q('#conversation-title')?.textContent === '新建对话' && !q('#toggle-capsule').disabled, 'blank panel scope');
  await roundtrip('draft');
}

async function realCapsule() {
  stage = 'actual fixed-width capsule geometry, brand, running speed/duration, quota refresh and clamped fallback';
  frame.style.width = '600px';
  frame.src = '/new';
  await wait(() => q('[data-testid=title-menu-bar]'), 'loopback host');
  const win = frame.contentWindow;
  const svg = await (await fetch('/logo.svg')).text();
  win.__AGYStepCodeBridgeConfig = { brandSvg: svg, windowId: 'real-layout' };
  const script = doc().createElement('script');
  script.src = '/overlay.js';
  doc().body.append(script);
  const host = await wait(() => q('#agy-stepcode-bridge-capsule'), 'mount real capsule');
  const shadow = host.shadowRoot, root = shadow.getElementById('root'), bar = q('[data-testid=title-menu-bar]'), peer = q('#agy-codex-bridge-capsule');
  const svgNode = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement;
  check(shadow.querySelector('.brand-icon svg').isEqualNode(doc().importNode(svgNode, true)), 'brand DOM differs from source asset');
  const width = win.innerWidth;
  win.__AGYStepCodeBridgeOverlay.updateState({
    windowId: 'real-layout',
    conversationId: null,
    effectiveDefaults: { model: 'stepfun/step-5', agentAutoReasoningEffort: true, maxAutoReasoningEffort: 'max' },
    quota: { primary: { remainingPercent: 94 } },
    activeJobs: [],
  });
  check(!root.dataset.density && !shadow.getElementById('cap-menu-button'), 'adaptive density or menu button must not exist');
  check(host.style.maxWidth === 'none' && host.style.flex === '0 0 auto', 'capsule must keep fixed natural width');
  check(shadow.getElementById('cap-model').textContent === 'step-5' && shadow.getElementById('cap-effort').textContent === '按需≤max', 'model and effort missing');
  check(shadow.getElementById('cap-quota').textContent === '余 94%' && visible(shadow.getElementById('cap-refresh')), 'quota refresh button missing');
  check(shadow.getElementById('cap-clock').hidden && shadow.getElementById('cap-speed').hidden, 'clock and speed must stay hidden when idle');
  const idleBox = host.getBoundingClientRect(), idleNeighbor = peer.getBoundingClientRect();
  check(win.innerWidth === width && idleBox.height === 24 && idleBox.right <= idleNeighbor.left, 'idle capsule overlap or wrong height');
  bar.style.width = '360px';
  await new Promise(resolve => win.requestAnimationFrame(() => win.requestAnimationFrame(resolve)));
  check(Math.abs(host.getBoundingClientRect().width - idleBox.width) < 1 && !root.dataset.density, 'capsule width shrank adaptively');
  bar.style.width = '490px';
  win.history.pushState({}, '', '/c/real-run');
  win.__AGYStepCodeBridgeOverlay.updateState({
    windowId: 'real-layout',
    conversationId: 'real-run',
    stepcodeAccess: { enabled: true },
    effectiveDefaults: { model: 'stepfun/step-5', reasoningEffort: 'max' },
    quota: { primary: { remainingPercent: 94 } },
    activeJobs: [{ conversationId: 'real-run', model: 'stepfun/step-5', reasoningEffort: 'max', phase: 'streaming', startedAt: Date.now() - 5000, liveTokPerSec: 92.4 }],
  });
  check(!shadow.getElementById('cap-clock').hidden && !shadow.getElementById('cap-speed').hidden && shadow.getElementById('cap-speed').textContent === '92.4 t/s', 'running clock and speed missing');
  const runBox = host.getBoundingClientRect(), runNeighbor = peer.getBoundingClientRect();
  check(runBox.height === 24 && runBox.right <= runNeighbor.left && runNeighbor.right <= bar.getBoundingClientRect().right + 1, 'running capsule overlap or wrong height');
  bar.remove();
  await wait(() => host.dataset.dock === 'fixed', 'fixed fallback');
  const box = host.getBoundingClientRect();
  check(box.left >= 8 && box.right <= width - 8 && box.height === 24, 'unclamped fallback');
  win.__AGYStepCodeBridgeOverlay.dispose();
  win.__AGYStepCodeBridgeConfig = { windowId: 'standalone' };
  const standalone = doc().createElement('script');
  standalone.src = '/overlay.js';
  doc().body.append(standalone);
  await wait(() => {
    const logo = q('#agy-stepcode-bridge-capsule')?.shadowRoot.querySelector('.brand-icon img');
    return logo?.naturalWidth > 0 && new URL(logo.currentSrc).pathname === '/logo.svg';
  }, 'standalone capsule loads the same logo asset');
  win.__AGYStepCodeBridgeOverlay.dispose();
}

try {
  await wait(() => q('#access') && !q('#access').disabled, 'initial Hub response');
  const { a, b, patch } = await observations();
  await layoutAndTabs();
  await topbarActions();
  await accountsAndTheme();
  await reader(a, patch);
  await scrollControls();
  await steer(a, b);
  await history();
  await hideUndo();
  await realCapsule();
  await post('/report', { ok: true, ...result, browser: navigator.userAgent.match(/(?:HeadlessChrome|Chrome)\/([\d.]+)/)?.[1] });
} catch (error) {
  await post('/report', { ok: false, stage, error: String(error.message), ...result });
}
