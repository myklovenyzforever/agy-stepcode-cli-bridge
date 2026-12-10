(() => {
const NS = (window.__StepCodePanel ||= {});
const {
  button, el, formatTime, get, isComposing, post, scopeKey, setOptions, setText, syncRows,
  createInspector, statusLabels, renderMarkdown
} = NS;

const PAGE_SIZE = 25;
const pages = new Map();
const groupOpen = new Map();
function pageFor(scope) {
  const key = scope.conversationId || scopeKey(scope);
  if (!pages.has(key)) pages.set(key, { filters: { search: '', status: '', since: '', until: '', model: '', scopeMode: 'all' },
    items: [], groups: [], count: 0, cursor: null, hasMore: false, loaded: 0, stamp: null });
  return pages.get(key);
}
function params(filters) {
  const { scopeMode, ...bounds } = { ...filters };
  if (filters.since) bounds.since = new Date(filters.since + 'T00:00:00').getTime();
  if (filters.until) bounds.until = new Date(filters.until + 'T23:59:59.999').getTime();
  return bounds;
}
const roles = { assistant: 'StepCode', user: '用户', system: '系统', toolResult: '工具结果', tool: '工具结果' };
function previewMessages(messages) {
  const fragment = document.createDocumentFragment();
  for (const message of messages.slice(-5)) {
    const content = message.content ?? message.text;
    const text = Array.isArray(content) ? content.filter(p => p?.type === 'text').map(p => p.text).join('\n') : String(content ?? '');
    const item = el('article', 'message');
    item.append(el('h4', '', roles[message.role] || message.role || '消息'), renderMarkdown(text || '无文本内容'));
    fragment.append(item);
  }
  if (!fragment.childElementCount) fragment.append(el('p', 'muted', '暂无线程消息'));
  return fragment;
}

function createHistory(root, ctx) {
  root.innerHTML = `<div class="card"><div class="section-head"><h2>调用记录</h2><span class="count muted"></span></div>
    <form class="history-filters stack"><label>搜索<input type="search" name="search" aria-describedby="search-scope"></label>
      <span class="muted" id="search-scope">搜索范围：预览、路径、Job/Thread ID</span>
      <label>范围<select name="scopeMode"><option value="all">全部对话（按对话分组）</option><option value="current">仅当前对话</option></select></label>
      <label>任务状态<select name="status"></select></label>
      <details><summary>日期与模型</summary><div class="field-grid">
        <label>起始日期<input type="date" name="since"></label><label>截止日期<input type="date" name="until"></label>
        <label class="span-all">模型<input name="model" placeholder="模型 ID 或 provider/model"></label></div></details>
    </form><p class="history-note muted" role="status"></p><div class="history-list"></div>
    <button type="button" class="older" hidden>加载更早</button></div>
    <details class="card thread-index"><summary>当前对话线程</summary><div class="thread-list"></div></details>
    <details class="card clear-history"><summary>清理历史记录</summary><div class="actions">
      <button type="button" data-clear="conversation">清空当前对话</button><button type="button" data-clear="all">清空全部对话</button></div>
      <div class="confirm-clear" hidden><p></p><button type="button" class="danger">确认清空</button><button type="button">取消</button></div></details>
    <dialog class="history-drawer" aria-labelledby="drawer-title"><div class="section-head">
      <h2 id="drawer-title">记录详情</h2><button type="button" class="close-drawer" autofocus>关闭</button></div>
      <p class="drawer-id muted"></p><div class="thread-section"><div class="actions thread-actions">
        <button type="button" class="continue primary">继续此线程</button><button type="button" class="fork">创建分支 (Fork)</button>
        <details class="management"><summary>管理 ▾</summary><div class="actions">
          <button type="button" class="compact">压缩</button><button type="button" class="remove danger">移除</button></div></details></div>
        <div class="confirm-remove notice warning" hidden><p>从该对话的线程列表移除此线程？</p>
          <button type="button" class="confirm danger">确认移除</button><button type="button" class="keep">保留</button></div>
        <form class="continue-form stack" hidden><label>下一条指令<textarea name="prompt" rows="3" required></textarea></label>
          <button type="submit" class="primary">发送到此线程</button></form>
        <h3>最近 5 条消息</h3><div class="thread-preview"></div></div>
      <div class="history-inspector"></div></dialog>`;
  const $ = selector => root.querySelector(selector);
  const form = $('.history-filters'), older = $('.older'), rows = $('.history-list'), drawer = $('dialog');
  const threads = $('.thread-index'), preview = $('.thread-preview'), composer = $('.continue-form');
  const inspector = createInspector($('.history-inspector'), ctx);
  setOptions(form.elements.status, [['', '全部状态'], ...Object.entries(statusLabels)], '');
  let currentPage, pageRequest, timer, wantedStamp, errorText = '', selected, previewRequest, listRequest, threadBusy = false, clearScope;
  const active = () => ctx.view === 'history' && !document.hidden;
  function recordScope(record) {
    return record?.conversationId ? { ...ctx.scope, conversationId: record.conversationId, draftId: null } : ctx.scope;
  }
  function recordAccessEnabled(record) {
    return Boolean(record?.conversationId && record.conversationId !== ctx.scope.conversationId) || Boolean(ctx.state.stepcodeAccess?.enabled);
  }
  function groupedItems() {
    const byId = new Map((currentPage.groups || []).map(group => [group.conversationId, { ...group, items: [] }]));
    for (const row of currentPage.items) {
      const cid = row.conversationId || '__unassigned__';
      const group = byId.get(cid) || { conversationId: cid, conversationTitle: row.conversationTitle || '', items: [] };
      group.items.push(row);
      byId.set(cid, group);
    }
    const groups = [...byId.values()].filter(group => group.items.length);
    const currentId = ctx.scope.conversationId;
    for (const group of groups) {
      group.isCurrent = Boolean(currentId && group.conversationId === currentId);
      group.count ||= group.items.length;
      group.latestAt ||= group.items.map(row => row.finishedAt || row.createdAt).filter(Boolean).sort().at(-1);
    }
    const hasCurrent = groups.some(group => group.isCurrent);
    return groups.sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent) ||
      (Date.parse(b.latestAt) || 0) - (Date.parse(a.latestAt) || 0))
      .map((group, index) => ({ ...group, defaultOpen: hasCurrent ? group.isCurrent : index === 0 }));
  }
  function groupTitle(group) {
    return group.conversationTitle || (group.conversationId === '__unassigned__' ? '未归属对话' : '#' + group.conversationId.slice(0, 8));
  }
  function createGroup(group) {
    const node = el('details', 'conv-group');
    node.dataset.key = group.conversationId;
    node.innerHTML = `<summary class="conv-group-head"><span class="conv-group-title"><strong></strong><span class="badge conv-current" hidden>当前</span></span>
      <span class="conv-group-meta muted"></span></summary><div class="conv-group-items"></div>`;
    node.querySelector('summary').addEventListener('click', () => {
      queueMicrotask(() => groupOpen.set(group.conversationId, node.open));
    });
    return node;
  }
  function updateGroup(node, group) {
    node.dataset.conversationId = group.conversationId;
    node.open = groupOpen.has(group.conversationId) ? groupOpen.get(group.conversationId) : group.defaultOpen;
    setText(node.querySelector('.conv-group-title strong'), groupTitle(group));
    node.querySelector('.conv-current').hidden = !group.isCurrent;
    setText(node.querySelector('.conv-group-meta'), [group.workspaceName, group.count + ' 条', formatTime(group.latestAt)].filter(Boolean).join(' · '));
    const groupRows = node.querySelector('.conv-group-items');
    syncRows(groupRows, group.items, row => row.jobId, () => {
      const row = button('', () => open(currentPage.items.find(item => item.jobId === row.dataset.key)), 'history-row');
      row.append(el('strong'), el('span', 'muted'));
      return row;
    }, (row, item) => {
      setText(row.firstChild, item.promptPreview || item.responsePreview || item.jobId);
      setText(row.lastChild, [statusLabels[item.status] || item.status, item.model, formatTime(item.finishedAt || item.createdAt)].filter(Boolean).join(' · '));
    });
  }
  function paintPage() {
    if (!currentPage) return;
    const { items, count, loaded, hasMore } = currentPage;
    setText($('.count'), loaded ? '共 ' + count + ' 条' : '');
    setText($('.history-note'), errorText || (!loaded ? '正在读取…' : items.length ? '' : '没有符合条件的记录'));
    $('.history-note').hidden = Boolean(loaded && items.length && !errorText);
    syncRows(rows, groupedItems(), group => group.conversationId, createGroup, updateGroup);
    older.hidden = !hasMore;
    older.disabled = Boolean(pageRequest);
    $('[data-clear=conversation]').disabled = !ctx.scope.conversationId;
  }
  async function load(more = false) {
    if (!active() || !currentPage || more && (!currentPage.cursor || pageRequest)) return;
    pageRequest?.abort();
    const controller = new AbortController(), page = currentPage, scope = ctx.scope, stamp = wantedStamp;
    pageRequest = controller;
    errorText = '';
    paintPage();
    try {
      // On a changed head, refresh the pages the reader has already loaded, keeping the cursor chain contiguous.
      const items = more ? [...page.items] : [], pagesToRead = more ? 1 : Math.max(1, page.loaded);
      const groups = more ? new Map((page.groups || []).map(group => [group.conversationId, { ...group }])) : new Map();
      let cursor = more ? page.cursor : null, result, read = 0;
      do {
        result = await get('/api/history', { ...scope, historyScope: page.filters.scopeMode, ...params(page.filters), limit: PAGE_SIZE, cursor }, controller.signal);
        if (pageRequest !== controller || scope !== ctx.scope || page !== currentPage || !active()) return;
        items.push(...(result.items || []));
        for (const group of result.groups || []) groups.set(group.conversationId, { ...groups.get(group.conversationId), ...group });
        cursor = result.hasMore ? result.nextCursor : null;
        read++;
      } while (cursor && read < pagesToRead);
      Object.assign(page, { items: [...new Map(items.map(row => [row.jobId, row])).values()], groups: [...groups.values()], count: result.totalCount,
        hasMore: Boolean(cursor), cursor, loaded: more ? page.loaded + read : read, stamp });
    } catch (error) {
      if (pageRequest === controller && active()) errorText = '读取历史失败。' + error.message;
    } finally {
      if (pageRequest === controller) { pageRequest = null; paintPage(); }
    }
  }
  function applyFilters() {
    clearTimeout(timer);
    if (!active()) return;
    const filters = Object.fromEntries(new FormData(form));
    if (filters.since && filters.until && filters.since > filters.until) {
      errorText = '截止日期须晚于或等于起始日期。'; paintPage(); return;
    }
    if (JSON.stringify(filters) === JSON.stringify(currentPage.filters)) return;
    pageRequest?.abort(); pageRequest = null;
    Object.assign(currentPage, { filters, items: [], groups: [], loaded: 0, count: 0, cursor: null, hasMore: false, stamp: null });
    wantedStamp = null;
    paintPage();
    void ctx.refresh();
  }
  function schedule(event) {
    clearTimeout(timer);
    if (!isComposing(event)) timer = setTimeout(applyFilters, 220);
  }
  form.oninput = schedule;
  form.oncompositionend = schedule;
  form.onchange = event => { if (!isComposing(event)) applyFilters(); };
  form.onsubmit = event => { event.preventDefault(); applyFilters(); };
  older.onclick = () => load(true);

  async function listThreads() {
    listRequest?.abort();
    const scope = ctx.scope, list = $('.thread-list');
    if (!ctx.isCurrent(scope)) return;
    if (!scope.conversationId || !ctx.state.stepcodeAccess?.enabled) {
      list.replaceChildren(el('p', 'muted', '开启当前对话的 StepCode 后可查看线程。')); return;
    }
    const controller = new AbortController();
    listRequest = controller;
    try {
      const result = await post('/api/thread', { ...scope, action: 'list' }, controller.signal);
      if (controller.signal.aborted || scope !== ctx.scope || !active()) return;
      const nodes = (result.threads || []).map(t => button(t.title || t.threadId, () => open(t), 'thread-row'));
      list.replaceChildren(...(nodes.length ? nodes : [el('p', 'muted', '暂无线程')]));
    } catch (error) { if (!controller.signal.aborted) setText(list, error.message); }
  }
  threads.ontoggle = () => { if (threads.open) void listThreads(); };
  function controls() {
    const canAct = Boolean(selected?.threadId && recordAccessEnabled(selected));
    for (const ctrl of drawer.querySelectorAll('.thread-actions button, .confirm-remove button, .continue-form button')) {
      ctrl.disabled = !canAct || threadBusy || Boolean(previewRequest);
    }
  }
  async function readPreview(record) {
    previewRequest?.abort(); previewRequest = null;
    if (!record.threadId) return;
    if (!recordAccessEnabled(record)) {
      setText(preview, '开启该对话的 StepCode 后可预览消息。'); controls(); return;
    }
    const controller = new AbortController(), owner = ctx.scope, scope = recordScope(record);
    previewRequest = controller;
    setText(preview, '正在读取线程消息…');
    controls();
    try {
      const result = await post('/api/thread', { ...scope, action: 'preview', threadId: record.threadId, previewLimit: 5 }, controller.signal);
      if (!controller.signal.aborted && selected === record && ctx.scope === owner) preview.replaceChildren(previewMessages(result.messages || []));
    } catch (error) {
      if (!controller.signal.aborted && selected === record) setText(preview, '读取线程失败。' + error.message);
    } finally { if (previewRequest === controller) { previewRequest = null; controls(); } }
  }
  function open(record) {
    if (!record || !active() || !ctx.isCurrent(ctx.scope)) return;
    selected = record;
    threadBusy = false;
    composer.hidden = true; composer.reset();
    $('.confirm-remove').hidden = true; $('.management').open = false;
    setText($('#drawer-title'), record.jobId ? '记录详情' : '线程详情');
    setText($('.drawer-id'), [record.jobId, record.threadId].filter(Boolean).join(' · '));
    $('.thread-section').hidden = !record.threadId;
    $('.history-inspector').hidden = !record.jobId;
    if (!drawer.open) drawer.showModal();
    if (record.jobId) void inspector.show(record); else inspector.reset();
    void readPreview(record);
  }
  function close() {
    selected = null;
    previewRequest?.abort(); previewRequest = null;
    inspector.reset();
    if (drawer.open) drawer.close();
  }
  drawer.addEventListener('close', () => { if (!drawer.open) close(); });
  $('.close-drawer').onclick = close;
  $('.continue').onclick = () => { composer.hidden = false; composer.elements.prompt.focus(); };
  composer.onsubmit = event => {
    event.preventDefault();
    const prompt = composer.elements.prompt.value.trim(), owner = ctx.scope, record = selected;
    if (!prompt || !record) return;
    const scope = recordScope(record);
    ctx.run(composer.querySelector('button'), async () => {
      const result = await post('/api/run', { ...scope, threadId: record.threadId, prompt, waitSec: 0 });
      if (ctx.scope !== owner || selected !== record) return;
      close();
      if (scope.conversationId === owner.conversationId) ctx.openJob(result.jobId);
      else { ctx.toast('已在原对话继续线程：' + result.jobId); await ctx.refresh(); }
    });
  };
  async function manage(action) {
    const record = selected, owner = ctx.scope, scope = recordScope(record);
    if (!record || threadBusy || previewRequest || !ctx.isCurrent(owner)) return;
    threadBusy = true; controls();
    try {
      const result = await post('/api/thread', { ...scope, action, threadId: record.threadId });
      if (owner !== ctx.scope || selected !== record) return;
      if (action === 'close') { close(); ctx.toast('已移除线程'); }
      if (action === 'fork') {
        if (!result.threadId) throw new Error('未返回分支 ID。');
        open({ ...result.thread, threadId: result.threadId, conversationId: scope.conversationId });
        ctx.toast('已创建分支');
      }
      if (action === 'compact') { $('.management').open = false; await readPreview(record); ctx.toast('线程已压缩'); }
      if (threads.open && scope.conversationId === owner.conversationId) await listThreads();
    } catch (error) { if (selected === record) ctx.toast(error.message); }
    finally { if (selected === record) { threadBusy = false; controls(); } }
  }
  $('.fork').onclick = () => manage('fork');
  $('.compact').onclick = () => manage('compact');
  $('.remove').onclick = () => { $('.confirm-remove').hidden = false; $('.keep').focus(); };
  $('.confirm').onclick = () => manage('close');
  $('.keep').onclick = () => { $('.confirm-remove').hidden = true; $('.remove').focus(); };
  const confirmClear = $('.confirm-clear');
  for (const ctrl of root.querySelectorAll('[data-clear]')) ctrl.onclick = () => {
    clearScope = ctrl.dataset.clear;
    setText(confirmClear.querySelector('p'), clearScope === 'all' ? '清空所有对话的历史记录？' : '清空当前对话的历史记录？');
    confirmClear.hidden = false;
  };
  confirmClear.lastElementChild.onclick = () => { confirmClear.hidden = true; };
  const clear = confirmClear.querySelector('button');
  clear.onclick = () => ctx.run(clear, async () => {
    const scope = ctx.scope, mode = clearScope;
    await post('/api/history/clear', { ...scope, scope: mode });
    if (mode === 'all') pages.clear(); else pages.delete(scope.conversationId);
    if (ctx.scope !== scope) return;
    confirmClear.hidden = true;
    currentPage = null;
    await ctx.refresh();
  });
  return {
    open,
    query: () => ({ historyLimit: 1, historyScope: pageFor(ctx.scope).filters.scopeMode, ...params(pageFor(ctx.scope).filters) }),
    update(state) {
      const page = pageFor(ctx.scope);
      if (currentPage !== page) {
        currentPage = page;
        for (const [key, val] of Object.entries(page.filters)) form.elements[key].value = val;
        errorText = '';
        paintPage();
      }
      wantedStamp = JSON.stringify([state.totalCount, state.items?.[0]?.jobId, state.items?.[0]?.revision, page.filters]);
      if (!pageRequest && (!page.loaded || page.stamp !== wantedStamp)) void load();
      if (drawer.open && selected) {
        if (selected.jobId) void inspector.show(selected);
        controls();
      }
    },
    pause() {
      clearTimeout(timer);
      pageRequest?.abort(); pageRequest = null;
      listRequest?.abort(); listRequest = null;
      close();
      paintPage();
      confirmClear.hidden = true;
    }
  };
}

Object.assign(NS, { createHistory });
})();
