(() => {
const NS = (window.__StepCodePanel ||= {});
const {
  clearContent, dateElapsed, el, formatTime, get, getJob, isComposing, ownActive,
  patchContent, post, setOptions, setText, syncRows, uniqueId,
  configSummary, createConfigEditor, copyButton, renderDiff, renderMarkdown
} = NS;

const statusLabels = { running: '运行中', completed: '已完成', failed: '失败', cancelled: '已中止',
  interrupted: '已中断', unknown_outcome: '结果待核实' };
const phases = { starting: '准备中', connecting: '连接中', starting_thread: '创建线程', resuming_thread: '恢复线程',
  running_turn: '执行中', thinking: '思考中', running_tool: '调用工具', running_command: '运行命令',
  editing_files: '修改文件', responding: '回复中', streaming: '输出中', cancelling: '中止中', finalizing: '收尾中' };
const deliveries = { queued_for_start: '待任务启动', delivered: '已送达', duplicate: '已去重', job_ended: '任务已结束' };
const steerDrafts = new Map();
const stepBodies = new Map();
const stepKey = (cid, id, revision, index) => JSON.stringify([cid, id, revision, index]);
const stepIconPaths = {
  plug: 'M5.5 2v3m5-3v3M4 5h8v2a4 4 0 0 1-8 0zM8 11v3',
  thread: 'M3 2v8a3 3 0 0 0 3 3h5m-3-3 3 3-3 2M3 6h8',
  turn: 'm5 3 7 5-7 5z',
  reasoning: 'M5.5 11c0-2-2-2.4-2-5a4.5 4.5 0 0 1 9 0c0 2.6-2 3-2 5zM6 14h4',
  message: 'M2 3h12v8H7l-4 3v-3H2z',
  terminal: 'M2 3h12v10H2zM5 6l2 2-2 2m4 0h3',
  file: 'M4 1.5h5l3.5 3.6V14H4zM9 2v4h3',
  search: 'M7 2a5 5 0 1 0 0 10A5 5 0 0 0 7 2Zm3.8 8.8L14 14',
  web: 'M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0ZM2 8h12M8 2q-5 6 0 12 5-6 0-12Z',
  plan: 'm2 4 1 1 2-2m2 1h7M2 8h2m3 0h7M2 12h2m3 0h7',
  bolt: 'm9.5 1.5-6.3 7.7h4.1l-.8 5.3 6.3-7.7H8.7z',
  wrench: 'M9.5 2a3.5 3.5 0 0 0-4.3 4.3L2 9.5 6.5 14l3.2-3.2A3.5 3.5 0 0 0 14 6.5l-2.4 1-2.1-2.1z'
};
function stepIcon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [key, value] of Object.entries({ width: '13', height: '13', viewBox: '0 0 16 16', fill: 'none',
    stroke: 'currentColor', 'stroke-width': '1.6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(key, value);
  svg.append(document.createElementNS('http://www.w3.org/2000/svg', 'path'));
  svg.firstChild.setAttribute('d', stepIconPaths[name] || stepIconPaths.wrench);
  return svg;
}
function stepIconName(step) {
  const kind = String(step.kind || step.toolName || '').toLowerCase();
  const text = [kind, step.label, step.displayLabel, step.action, step.toolName].filter(Boolean).join(' ').toLowerCase();
  if (/\b(command|terminal|exec|bash)\b|运行命令|执行命令/.test(text)) return 'terminal';
  if (/\b(file|edit|patch|write)\b|编辑文件|修改文件/.test(text)) return 'file';
  if (/\b(search|grep|find|ls)\b|搜索|查找/.test(text)) return 'search';
  if (/\b(web|websearch)\b|网页|联网/.test(text)) return 'web';
  if (/\bplan\b|计划/.test(text)) return 'plan';
  if (/\bsteer\b|纠偏/.test(text)) return 'bolt';
  if (/\b(reasoning|think|thought)\b|思考|推理/.test(text)) return 'reasoning';
  if (/\b(message|note)\b|说明|消息/.test(text)) return 'message';
  if (/\bturn\b|开始本轮/.test(text)) return 'turn';
  if (/\bthread\b|会话|线程/.test(text)) return 'thread';
  if (/\b(system|connect|mcp)\b|连接/.test(text)) return 'plug';
  return 'wrench';
}

function createSteer(root, ctx, getCurrent) {
  root.innerHTML = `<label>追加指令<textarea rows="2" placeholder="向当前任务补充要求"></textarea></label>
    <div class="section-head"><span class="delivery badge" role="status" hidden></span>
    <button type="button" class="primary" title="Ctrl / ⌘ + Enter">发送纠偏</button></div>`;
  const input = root.querySelector('textarea'), send = root.querySelector('button'), badge = root.querySelector('.delivery');
  let draft, key;
  function paint() {
    const job = getCurrent();
    if (!draft || !job) { root.hidden = true; return; }
    root.hidden = job.status !== 'running' && !draft.delivery && !draft.text && !draft.pending;
    const ended = draft.delivery === 'job_ended' || job.status !== 'running';
    input.readOnly = ended;
    send.disabled = ended || draft.pending || !draft.text.trim();
    badge.hidden = !draft.delivery && !draft.pending;
    setText(badge, draft.pending ? '发送中' : deliveries[draft.delivery] || '');
  }
  function submit() {
    const job = getCurrent();
    if (!job || send.disabled || !draft?.text.trim() || !ctx.isCurrent(ctx.scope)) return;
    const active = draft, scope = ctx.scope, text = active.text.trim();
    if (!active.attempt || active.attempt.text !== text) active.attempt = { text, id: uniqueId() };
    const attempt = active.attempt;
    active.pending = true;
    paint();
    void post('/api/steer', { conversationId: scope.conversationId, jobId: job.jobId, steer: text, requestId: attempt.id })
      .then(result => {
        if (!Object.hasOwn(deliveries, result.deliveryState)) throw new Error('未收到送达回执');
        active.delivery = result.deliveryState;
        if (active.attempt === attempt && result.deliveryState !== 'job_ended') {
          active.text = '';
          active.attempt = null;
          if (active === draft) input.value = '';
        }
      }).catch(error => {
        // A lost response may have reached the worker. The next unchanged send reuses this ID.
        if (active === draft && ctx.scope === scope) ctx.toast('纠偏回执获取失败，可重试。' + error.message);
      }).finally(() => { active.pending = false; if (active === draft) paint(); });
  }
  input.addEventListener('input', () => {
    if (!draft) return;
    draft.text = input.value;
    if (draft.attempt?.text !== draft.text.trim()) draft.attempt = null;
    if (draft.delivery !== 'job_ended') draft.delivery = '';
    paint();
  });
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.repeat && !isComposing(event)) {
      event.preventDefault(); submit();
    }
  });
  send.onclick = submit;
  return job => {
    const next = job && ctx.scope.conversationId + '::' + job.jobId;
    if (next !== key) {
      key = next;
      if (job?.status === 'running' && !steerDrafts.has(next)) steerDrafts.set(next, { text: '', attempt: null, delivery: '', pending: false });
      draft = steerDrafts.get(next);
      input.value = draft?.text || '';
    }
    paint();
  };
}

function jobMetadata(job) {
  const usage = job.tokenUsage || {}, speed = job.speed || {}, cost = usage.cost?.total ?? usage.cost;
  const context = usage.contextUsage;
  const values = [
    ['Job ID', job.jobId], ['线程', job.threadId], ['工作目录', job.cwd],
    ['模型 / 档位', [job.modelFullId || job.model, job.reasoningEffort].filter(Boolean).join(' · ')],
    ['选择来源', ({ agent_auto: '按需分配', ui_lock: '面板设置', user_forced: '本次指定', merged: '合并配置' })[job.selectionSource]],
    ['执行权限', job.legacySandboxNeedsConfirm ? '旧权限待确认' : job.sandbox], ['开始', formatTime(job.createdAt)],
    ['首字耗时', job.ttftMs != null ? (job.ttftMs / 1000).toFixed(1) + ' 秒' : ''],
    ['输出速度', speed.avgTokPerSec ? speed.avgTokPerSec + ' tok/s' : ''],
    ['Tokens', usage.totalTokens ?? usage.total], ['输入 / 输出', usage.outputTokens != null ? (usage.inputTokens ?? 0) + ' / ' + usage.outputTokens : ''],
    ['缓存命中', usage.cachedInputTokens ?? usage.cacheReadTokens], ['上下文', context?.percent != null ? context.percent + '%' : ''],
    ['费用', typeof cost === 'number' ? String(cost) + ' ' + (usage.costCurrency || usage.cost?.currency || '') : ''],
    ['中止原因', job.cancelReason], ['归档错误', job.archiveError]
  ];
  const list = el('dl');
  for (const [key, value] of values) if (value != null && value !== '') list.append(el('dt', '', key), el('dd', '', value));
  return list;
}

function createInspector(root, ctx) {
  const view = root.closest('[role=tabpanel]').id;
  root.innerHTML = `<p class="empty">正在读取当前任务…</p><article class="inspector card" hidden>
    <header class="job-head"><div class="section-head"><span class="badge job-status"></span><time class="elapsed muted"></time></div>
      <h2 class="task-title"></h2></header>
    <div class="notice warning recovery" hidden><strong>任务结果待核实</strong><p></p><button type="button">检查线程与记录</button></div>
    <p class="notice error job-error" hidden></p><p class="detail-error muted" role="status" hidden></p>
    <section class="reply-section"><div class="section-head"><h3>回复</h3><span class="reply-copy"></span></div>
      <div class="reply-scroll" tabindex="0" aria-label="任务回复"><div class="reply"></div></div>
      <button type="button" class="back-to-latest" hidden>回到最新</button><p class="truncation muted" hidden>回复归档已截断</p></section>
    <section class="steps-section"><h3>关键步骤</h3><div class="steps"></div><p class="no-steps muted">暂无步骤</p></section>
    <section class="diff-section"><h3>文件差异</h3><div class="diff"></div></section>
    <div class="steer stack" hidden></div>
    <details class="job-meta"><summary>任务信息与提示词</summary><div class="metadata"></div><pre class="prompt"></pre><div class="prompt-copy"></div>
      <details class="reasoning" hidden><summary>思考记录</summary><pre></pre></details></details>
    <button type="button" class="cancel-job danger" hidden>中止任务</button></article>`;
  const $ = s => root.querySelector(s);
  const article = $('article'), scroll = $('.reply-scroll'), reply = $('.reply'), jump = $('.back-to-latest');
  let job, scope, owner, request, lifetime, follow = true;
  const pendingSteps = new Map();
  const steer = createSteer($('.steer'), ctx, () => job);
  function visible() { return owner === ctx.scope && ctx.view === view && root.isConnected && !document.hidden; }
  function tailChanged() {
    if (scroll.clientHeight) follow = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 32;
    jump.hidden = !job || job.status !== 'running' || follow;
  }
  scroll.addEventListener('scroll', tailChanged, { passive: true });
  jump.onclick = () => { scroll.scrollTop = scroll.scrollHeight; tailChanged(); scroll.focus({ preventScroll: true }); };
  $('.recovery button').onclick = () => {
    const threadId = job.threadId || job.recovery?.threadId;
    if (threadId) return ctx.openHistory({ ...job, threadId });
    $('.job-meta').open = true;
    $('.job-meta summary').focus();
  };
  const cancel = $('.cancel-job');
  cancel.onclick = () => ctx.commit(cancel, '/api/cancel', { conversationId: scope.conversationId, jobId: job.jobId }, '已请求中止当前任务');

  async function loadStep(node) {
    if (!node.open || !job || !visible()) return;
    const id = job.jobId, revision = job.revision, index = Number(node.dataset.index), owner = lifetime;
    const cid = scope.conversationId, key = stepKey(cid, id, revision, index);
    const body = node.querySelector('.step-body');
    if (body.dataset.loaded === key || body.dataset.failed === key) return;
    try {
      let result = stepBodies.get(key);
      if (!result) {
        let pending = pendingSteps.get(key);
        if (!pending) {
          pending = get('/api/job', { ...scope, id, stepIndex: index }, owner.signal);
          pendingSteps.set(key, pending);
        }
        try { result = await pending; }
        finally { if (pendingSteps.get(key) === pending) pendingSteps.delete(key); }
        if (owner.signal.aborted) return;
        stepBodies.set(stepKey(cid, id, result.revision ?? revision, index), result);
        if (stepBodies.size > 64) stepBodies.delete(stepBodies.keys().next().value);
      }
      if (!visible() || !node.isConnected || lifetime !== owner || job.revision !== revision || !node.open) return;
      if (result.revision != null && String(result.revision) !== String(revision)) return;
      const step = result.step || {}, text = [step.command, step.detail].filter(Boolean).join('\n');
      patchContent(body, key, () => {
        const content = document.createDocumentFragment();
        if (text) content.append(copyButton('复制步骤', text));
        content.append(el('pre', '', text || '无附加正文'));
        return content;
      });
      body.dataset.loaded = key;
    } catch (error) {
      if (visible() && lifetime === owner && node.isConnected && !owner.signal.aborted) {
        body.dataset.failed = key;
        setText(body, '读取失败，重新展开可重试。' + error.message);
      }
    }
  }
  function createStep(step) {
    const node = el(step.hasDetail === false ? 'div' : 'details', 'step');
    const title = el(node.tagName === 'DETAILS' ? 'summary' : 'span', 'step-title');
    const icon = el('span', 'step-icon');
    const label = el('span', 'step-label');
    title.append(icon, label, el('span', 'step-badges'));
    node.append(title);
    if (node.tagName === 'DETAILS') {
      node.append(el('div', 'step-body', '正在读取步骤…'));
      node.addEventListener('toggle', () => {
        if (node.open) { delete node.querySelector('.step-body').dataset.failed; void loadStep(node); }
      });
    }
    return node;
  }
  function render() {
    const running = job.status === 'running', content = job.responseText || job.liveText || job.replyPreview || job.responsePreview || '';
    setText($('.task-title'), (job.promptPreview || job.prompt || 'StepCode 任务').split('\n')[0]);
    $('.task-title').title = job.prompt || job.promptPreview || '';
    const status = $('.job-status');
    setText(status, running ? phases[job.phase] || '运行中' : statusLabels[job.status] || job.status);
    status.className = 'badge job-status' + (job.status === 'failed' ? ' error' : job.status === 'unknown_outcome' ? ' warning' : '');
    dateElapsed($('.elapsed'), job);
    $('.recovery').hidden = job.status !== 'unknown_outcome';
    setText($('.recovery p'), job.recovery?.message || '请先检查线程消息和已记录的文件差异，再决定如何继续。');
    setText($('.recovery button'), job.threadId || job.recovery?.threadId ? '检查线程与记录' : '查看归档任务信息');
    $('.job-error').hidden = !job.error;
    setText($('.job-error'), job.error);
    cancel.hidden = !running;
    cancel.disabled = ['cancelling', 'finalizing'].includes(job.phase);
    steer(job);
    if (scope.conversationId !== ctx.scope.conversationId) $('.steer').hidden = true;
    const replyText = content || (running ? '等待 StepCode 回复…' : '暂无回复');
    const changed = patchContent(reply, replyText, () => renderMarkdown(replyText));
    if (changed && follow && running) scroll.scrollTop = scroll.scrollHeight;
    tailChanged();
    patchContent($('.reply-copy'), content, () => content ? copyButton('复制回复', content) : '');
    $('.truncation').hidden = !job.logTruncated;
    const steps = (job.steps || []).map((s, i) => ({ ...s, index: s.index ?? i }));
    $('.no-steps').hidden = Boolean(steps.length);
    syncRows($('.steps'), steps, s => [s.index, s.hasDetail !== false].join(':'), createStep, (node, step) => {
      node.dataset.index = String(step.index);
      const label = step.displayLabel || step.label || step.toolName || step.kind || '步骤 ' + (step.index + 1);
      setText(node.querySelector('.step-label'), label + (step.exitCode != null ? ' · 退出码 ' + step.exitCode : ''));
      const icon = node.querySelector('.step-icon'), name = stepIconName(step);
      if (icon.dataset.icon !== name) {
        icon.replaceChildren(stepIcon(name));
        icon.dataset.icon = name;
      }
      const badges = node.querySelector('.step-badges'), kind = String(step.kind || step.toolName || '').toLowerCase();
      let badge = '', tone = '';
      if (/\b(command|terminal|exec|bash)\b|运行命令|执行命令/.test([kind, step.label, step.displayLabel].join(' ').toLowerCase())) {
        const state = String(step.status || '').toLowerCase();
        if (['running', 'pending', 'started'].includes(state)) { badge = '进行中'; tone = 'running'; }
        else if (['failed', 'error'].includes(state) || step.exitCode != null && Number(step.exitCode) !== 0) { badge = '失败'; tone = 'error'; }
        else if (['done', 'completed', 'success', 'finished'].includes(state) || step.exitCode != null) { badge = '已完成'; }
      } else if (/\b(file|edit|patch|write)\b|编辑文件|修改文件/.test([kind, step.label, step.displayLabel].join(' ').toLowerCase())) badge = '改动';
      setText(badges, badge);
      badges.className = 'step-badges' + (tone ? ' ' + tone : '');
      if (node.open) void loadStep(node);
    });
    const diff = { fileDiffs: job.fileDiffs, changedFiles: job.changedFiles, diffText: job.diffText, diffStat: job.diffStat,
      diffAttribution: job.diffAttribution, diffNote: job.diffNote, patchesTruncated: job.patchesTruncated };
    patchContent($('.diff'), JSON.stringify(diff), () => renderDiff(diff));
    patchContent($('.metadata'), JSON.stringify([job.jobId, job.revision, job.status]), () => jobMetadata(job));
    const prompt = job.prompt || job.promptPreview || '';
    patchContent($('.prompt'), prompt, () => prompt);
    patchContent($('.prompt-copy'), prompt, () => prompt ? copyButton('复制提示词', prompt) : '');
    $('.reasoning').hidden = !job.reasoningBuffer;
    patchContent($('.reasoning pre'), job.reasoningBuffer || '', () => job.reasoningBuffer || '');
  }
  function pause() {
    request?.abort(); request = null;
    lifetime?.abort();
    lifetime = new AbortController();
    pendingSteps.clear();
  }
  function reset() {
    pause();
    job = scope = owner = null;
    follow = true;
    $('.steps').replaceChildren();
    for (const slot of [reply, $('.diff'), $('.metadata'), $('.reply-copy'), $('.prompt'), $('.prompt-copy'), $('.reasoning pre')]) clearContent(slot);
    for (const detail of article.querySelectorAll('details[open]')) detail.open = false;
    article.hidden = true;
    $('.empty').hidden = false;
    steer(null);
  }
  async function show(record) {
    if (!record) {
      if (job) reset();
      setText($('.empty'), ctx.scope.conversationId ? '当前对话暂无任务。' : '发送首条消息后，可在这里查看任务。');
      return;
    }
    const nextOwner = ctx.scope;
    const nextCid = record.conversationId || nextOwner.conversationId || null;
    const nextScope = nextCid && nextCid !== nextOwner.conversationId
      ? { ...nextOwner, conversationId: nextCid, draftId: null }
      : nextOwner;
    if (job?.jobId !== record.jobId || owner !== nextOwner || (scope?.conversationId || null) !== (nextScope?.conversationId || null)) {
      reset();
      owner = nextOwner;
      scope = nextScope;
      job = { ...record, revision: undefined };
      article.hidden = false;
      $('.empty').hidden = true;
      $('.detail-error').hidden = true;
      render();
    }
    if (request || !visible()) return;
    const controller = new AbortController();
    request = controller;
    try {
      const detail = await getJob(scope, record.jobId, job.revision, controller.signal);
      if (controller !== request || !visible()) return;
      $('.detail-error').hidden = true;
      if (!detail) {
        for (const node of article.querySelectorAll('.step[open]')) void loadStep(node);
        return;
      }
      job = detail;
      render();
    } catch (error) {
      if (controller === request && visible()) {
        setText($('.detail-error'), '暂时无法读取任务详情。' + error.message);
        $('.detail-error').hidden = false;
      }
    } finally { if (request === controller) request = null; }
  }
  return { show, reset, pause };
}

function createWorkbench(root, ctx) {
  root.innerHTML = `<details class="config-strip" open><summary><span>模型 · 档位 · 权限</span><span class="edit-label">编辑</span></summary>
    <div class="config-editor stack"></div></details><label class="task-picker" hidden>切换任务<select></select></label>
    <div class="active-task"></div><p class="other-work muted" hidden></p>`;
  const strip = root.querySelector('.config-strip'), picker = root.querySelector('.task-picker'), select = picker.querySelector('select');
  const config = createConfigEditor(root.querySelector('.config-editor'), ctx);
  const inspector = createInspector(root.querySelector('.active-task'), ctx);
  let selected, owner;
  select.onchange = () => { selected = select.value; update(ctx.state); };
  strip.addEventListener('toggle', () => { if (strip.open) { config(ctx.state); void ctx.loadModels(); } });
  function update(state) {
    if (owner !== ctx.scope) { selected = null; owner = ctx.scope; }
    const current = ctx.scope.conversationId;
    const active = ownActive(state, current);
    const recent = (state.conversationHistory ?? state.history ?? []).filter(row => current && (!row.conversationId || row.conversationId === current));
    const unique = new Map([...active, ...recent].map(job => [job.jobId, job]));
    const record = unique.get(selected) || active[0] || recent[0];
    setText(strip.querySelector('summary span'), configSummary(state));
    strip.querySelector('summary').title = (current ? '当前对话' : '新对话默认') + ' · ' + configSummary(state);
    if (strip.open) { config(state); void ctx.loadModels(); }
    void inspector.show(record);
    picker.hidden = unique.size < 2;
    setOptions(select, [...unique.values()].map(j => [j.jobId, (statusLabels[j.status] || j.status) + ' · ' + (j.promptPreview || j.jobId)]), record?.jobId);
    const other = root.querySelector('.other-work');
    other.hidden = !state.otherWindowActiveCount;
    setText(other, '其他窗口运行中 · ' + (state.otherWindowActiveCount || 0));
  }
  return { update, pause: inspector.pause, reset() { inspector.reset(); strip.open = true; selected = null; },
    select(id) { selected = id; } };
}

Object.assign(NS, { statusLabels, createInspector, createWorkbench });
})();
