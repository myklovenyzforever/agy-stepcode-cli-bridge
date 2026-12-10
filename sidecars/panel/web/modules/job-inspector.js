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
    ['选择来源', ({ agent_auto: 'Gemini 智能选择', ui_lock: '面板设置', user_forced: '本次指定', merged: '合并配置' })[job.selectionSource]],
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
  let job, scope, request, lifetime, follow = true;
  const pendingSteps = new Map();
  const steer = createSteer($('.steer'), ctx, () => job);
  function visible() { return ctx.scope === scope && ctx.view === view && root.isConnected && !document.hidden; }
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
    node.append(el(node.tagName === 'DETAILS' ? 'summary' : 'span', 'step-title'));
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
      setText(node.firstChild, label + (step.exitCode ? ' · 退出码 ' + step.exitCode : ''));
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
    job = scope = null;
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
    if (job?.jobId !== record.jobId || scope !== ctx.scope) {
      reset();
      scope = ctx.scope;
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
  root.innerHTML = `<div class="active-task"></div><label class="task-picker" hidden>切换任务<select></select></label>
    <details class="config-strip"><summary><span>模型 · 档位 · 权限</span><span class="edit-label">编辑</span></summary>
    <div class="config-editor stack"></div></details><p class="other-work muted" hidden></p>`;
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
    if (strip.open) config(state);
    void inspector.show(record);
    picker.hidden = unique.size < 2;
    setOptions(select, [...unique.values()].map(j => [j.jobId, (statusLabels[j.status] || j.status) + ' · ' + (j.promptPreview || j.jobId)]), record?.jobId);
    const other = root.querySelector('.other-work');
    other.hidden = !state.otherWindowActiveCount;
    setText(other, '其他窗口运行中 · ' + (state.otherWindowActiveCount || 0));
  }
  return { update, pause: inspector.pause, reset() { inspector.reset(); strip.open = false; selected = null; },
    select(id) { selected = id; } };
}

Object.assign(NS, { statusLabels, createInspector, createWorkbench });
})();
