(() => {
const NS = (window.__StepCodePanel ||= {});
const { button, el } = NS;

function copyButton(label, value) {
  const control = button(label, async () => {
    try {
      await navigator.clipboard.writeText(value);
      control.textContent = '已复制';
    } catch { control.textContent = '请选中文本复制'; }
  }, 'quiet');
  return control;
}

function safeHref(raw) {
  if (!/^(?:https?:\/\/|mailto:)/i.test(raw) || /[\u0000-\u0020\\]/.test(raw)) return null;
  try {
    const url = new URL(raw);
    return ['http:', 'https:', 'mailto:'].includes(url.protocol) ? url.href : null;
  } catch { return null; }
}

// Build nodes directly. Even markup inside a link label, a fence or a table cell is text.
function inline(parent, source, depth = 0) {
  if (depth >= 8) { parent.append(source); return; }
  const tokens = /(\x60+)([^\x60\n]+?)\1|(!?)\[([^\]\n]+)\]\(([^()\s]+(?:\([^()\s]*\)[^()\s]*)*)\)|(\*\*|__)(?=\S)(.+?)\6|(\*|_)(?=\S)(.+?)\8/g;
  let end = 0;
  for (const match of source.matchAll(tokens)) {
    parent.append(source.slice(end, match.index));
    if (match[1]) parent.append(el('code', '', match[2]));
    else if (match[4] !== undefined) {
      const href = !match[3] && safeHref(match[5]);
      const label = href ? el('a') : document.createDocumentFragment();
      if (href) { label.href = href; label.rel = 'noopener noreferrer'; label.target = '_blank'; }
      inline(label, match[4], depth + 1);
      parent.append(label);
    } else {
      const node = el(match[6] ? 'strong' : 'em');
      inline(node, match[7] ?? match[9], depth + 1);
      parent.append(node);
    }
    end = match.index + match[0].length;
  }
  parent.append(source.slice(end));
}

const fence = /^ {0,3}(\x60{3,}|~{3,})(.*)$/;
const heading = /^ {0,3}(#{1,6})\s+(.+)$/;
const item = /^\s*([-*+]|\d+[.)])\s+(.+)$/;
const quote = /^\s*> ?/;
function cells(line) {
  return line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(value => value.trim().replace(/\\\|/g, '|'));
}
function tableAt(lines, i) {
  if (!lines[i].includes('|') || !lines[i + 1]?.includes('|')) return false;
  const dividers = cells(lines[i + 1]);
  return dividers.length === cells(lines[i]).length && dividers.every(cell => /^:?-{3,}:?$/.test(cell));
}
function startsBlock(lines, i) {
  const line = lines[i];
  return !line.trim() || fence.test(line) || heading.test(line) || item.test(line) || quote.test(line) || tableAt(lines, i);
}

function blocks(parent, lines, depth) {
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    const opener = line.match(fence);
    const title = line.match(heading);
    const firstItem = line.match(item);
    if (opener) {
      const content = [], marker = opener[1];
      const closing = new RegExp('^ {0,3}' + marker[0] + '{' + marker.length + ',}\\s*$');
      i++;
      while (i < lines.length && !closing.test(lines[i])) content.push(lines[i++]);
      if (i < lines.length) i++;
      const raw = content.join('\n'), box = el('div', 'code-block'), bar = el('div', 'code-tools');
      bar.append(el('span', 'muted', opener[2].trim() || '代码'), copyButton('复制代码', raw));
      const pre = el('pre');
      pre.append(el('code', '', raw));
      box.append(bar, pre);
      parent.append(box);
    } else if (title) {
      const node = el('h' + title[1].length);
      inline(node, title[2]);
      parent.append(node);
      i++;
    } else if (quote.test(line)) {
      const inner = [], node = el('blockquote');
      while (i < lines.length && quote.test(lines[i])) inner.push(lines[i++].replace(quote, ''));
      if (depth < 8) blocks(node, inner, depth + 1);
      else node.textContent = inner.join('\n');
      parent.append(node);
    } else if (tableAt(lines, i)) {
      const wrapper = el('div', 'table-scroll'), table = el('table');
      function row(section, values, tag) {
        const tr = el('tr');
        for (const value of values) {
          const cell = el(tag);
          if (tag === 'th') cell.scope = 'col';
          inline(cell, value);
          tr.append(cell);
        }
        section.append(tr);
      }
      row(table.createTHead(), cells(lines[i]), 'th');
      const body = table.createTBody();
      i += 2;
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) row(body, cells(lines[i++]), 'td');
      wrapper.append(table);
      parent.append(wrapper);
    } else if (firstItem) {
      const ordered = /^\d/.test(firstItem[1]), list = el(ordered ? 'ol' : 'ul');
      if (ordered) list.start = parseInt(firstItem[1], 10);
      let next;
      while (i < lines.length && (next = lines[i].match(item)) && /^\d/.test(next[1]) === ordered) {
        const li = el('li');
        inline(li, next[2]);
        list.append(li);
        i++;
      }
      parent.append(list);
    } else {
      const paragraph = [lines[i++]];
      while (i < lines.length && !startsBlock(lines, i)) paragraph.push(lines[i++]);
      const p = el('p');
      inline(p, paragraph.join('\n'));
      parent.append(p);
    }
  }
}

function renderMarkdown(value) {
  const root = el('div', 'markdown');
  blocks(root, String(value ?? '').replace(/\r\n?/g, '\n').split('\n'), 0);
  return root;
}

function renderPatch(raw) {
  const box = el('div', 'patch wrap'), bar = el('div', 'patch-tools');
  const wrap = button('自动换行', () => wrap.setAttribute('aria-pressed', String(box.classList.toggle('wrap'))), 'quiet');
  wrap.setAttribute('aria-pressed', 'true');
  bar.append(wrap, copyButton('复制原始补丁', raw));
  box.append(bar);
  let hunk, lines;
  for (const line of raw.replace(/\r\n?/g, '\n').split('\n')) {
    if (line.startsWith('@@')) {
      hunk = el('section', 'diff-hunk');
      hunk.setAttribute('aria-label', line);
      lines = el('div', 'diff-lines');
      hunk.append(el('h4', 'hunk-header', line), lines);
      box.append(hunk);
      continue;
    }
    if (line.startsWith('diff --git ')) hunk = null;
    if (!hunk) { box.append(el('div', 'diff-meta', line)); continue; }
    const add = line.startsWith('+'), remove = line.startsWith('-');
    const row = el(add ? 'ins' : remove ? 'del' : 'div', 'diff-line ' + (add ? 'addition' : remove ? 'deletion' : 'context'));
    if (add || remove) row.append(el('span', 'sr-only', add ? '新增 ' : '删除 '));
    row.append(line);
    lines.append(row);
  }
  return box;
}

function renderDiff(job) {
  const root = el('div', 'diff-files');
  const attribution = { observed: '观察到的变更', incomplete: '采集不完整', unattributable: '无法归因' };
  if (job.diffAttribution) root.append(el('span', 'badge attribution', attribution[job.diffAttribution] || job.diffAttribution));
  if (job.diffNote) root.append(el('p', 'diff-note badge muted', job.diffNote));
  const files = job.fileDiffs?.length ? job.fileDiffs : job.changedFiles || [];
  if (files.length > 1 && job.diffText) root.append(copyButton('复制全部补丁', job.diffText));
  for (const file of files) {
    const detail = el('details', 'file-diff'), summary = el('summary');
    summary.append(el('span', 'badge', file.status || 'M'), el('span', '', file.path || '补丁'));
    if (file.added != null || file.removed != null) summary.append(el('span', 'muted', ' +' + (file.added ?? 0) + ' / −' + (file.removed ?? 0)));
    detail.append(summary);
    const raw = file.patch || file.diffText || file.diff;
    if (file.binary || file.truncated || file.previewOnly) detail.append(el('p', 'muted', file.binary ? '二进制变更' : '补丁仅包含已采集的部分'));
    if (raw) detail.addEventListener('toggle', () => {
      if (detail.open && !detail.querySelector('.patch')) detail.append(renderPatch(raw));
    });
    else detail.append(el('p', 'muted', '无文本补丁'));
    root.append(detail);
  }
  if (job.diffText && !job.fileDiffs?.some(file => file.patch || file.diffText || file.diff)) root.append(renderPatch(job.diffText));
  if (job.diffStat) root.append(el('pre', 'diff-stat', job.diffStat));
  if (!files.length && !job.diffText && !job.diffStat) root.append(el('p', 'muted', '暂无文件差异'));
  if (job.patchesTruncated) root.append(el('p', 'muted', '归档补丁已截断'));
  return root;
}

Object.assign(NS, { copyButton, renderMarkdown, renderPatch, renderDiff });
})();
