import { open, realpath, stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { resolveWorkspacePath } from './paths.mjs';

const MAX_BYTES = 48 * 1024;
const lineIndexes = new Map();

function encodingOf(head) {
  if (head[0] === 0xff && head[1] === 0xfe) return 'utf-16le';
  if (head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) return 'utf-8-bom';
  let odd = 0, even = 0;
  for (let i = 0; i < head.length; i++) if (!head[i]) { if (i % 2) odd++; else even++; }
  if (odd || even) {
    let breaks = 0, invalidControls = 0;
    for (let i = 0; i + 1 < head.length; i += 2) {
      const unit = head.readUInt16LE(i);
      if (unit === 10 || unit === 13) breaks++;
      else if (unit < 32 && unit !== 9) invalidControls++;
    }
    if (!invalidControls && (breaks || (odd > head.length / 5 && odd > even))) return 'utf-16le';
  }
  return odd + even ? 'binary' : 'utf-8';
}

function utf8Prefix(value, bytes) {
  const buffer = Buffer.from(value);
  if (buffer.length <= bytes) return value;
  let n = Math.max(0, bytes);
  while (n && (buffer[n] & 0xc0) === 0x80) n--;
  return buffer.toString('utf8', 0, n);
}

async function scan(raw, options, allowBinary = false) {
  const resolvedRoot = resolveWorkspacePath('.', options.cwd || '.');
  const path = resolveWorkspacePath(raw, resolvedRoot);
  const start = Math.max(1, Math.trunc(Number(options.startLine)) || 1);
  const end = Math.max(start, Math.min(start + 499, Math.trunc(Number(options.endLine)) || start + 249));
  const budget = Math.max(0, Math.min(MAX_BYTES, Math.floor(Number(options.maxBytes ?? MAX_BYTES)) || 0));
  let file;
  try {
    const canonical = await realpath(path);
    const preInfo = await stat(canonical);
    if (!preInfo.isFile()) throw new Error('需要普通文件。');
    file = await open(canonical, 'r');
    const info = await file.stat();
    if (!info.isFile()) throw new Error('需要普通文件。');
    const key = JSON.stringify([canonical, info.size, info.mtimeMs, info.ino]);
    const cached = lineIndexes.get(key);
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let index = cached;
    if (!index) {
      const { bytesRead } = await file.read(buffer, 0, 4096, 0);
      const head = buffer.subarray(0, bytesRead);
      const encoding = encodingOf(head);
      const bom = encoding === 'utf-8-bom' ? 3 : encoding === 'utf-16le' && head[0] === 0xff && head[1] === 0xfe ? 2 : 0;
      index = { encoding, stride: 128, offsets: [bom], totalLines: 0 };
    }
    const { encoding } = index;
    const meta = { path: canonical, resolvedRoot, encoding, sizeBytes: info.size, ext: extname(path).toLowerCase(), isBinary: encoding === 'binary' };
    if (meta.isBinary) {
      if (allowBinary) return { ...meta, totalLines: 0 };
      throw new Error('二进制文件无法作为文本切片读取。');
    }
    const wide = encoding === 'utf-16le';
    const checkpoint = cached ? Math.min(index.offsets.length - 1, Math.floor((start - 1) / index.stride)) : 0;
    let pos = index.offsets[checkpoint], line = 1 + checkpoint * index.stride;
    let parts = [], partBytes = 0, used = 0, cut = false, endLine = start - 1;
    let lineCut = false;
    const lines = [];
    const collect = (bytes) => {
      if (line < start || line > end || cut || !bytes.length) return;
      const take = Math.min(bytes.length, (budget + 8) * 2 - partBytes);
      if (take) parts.push(Buffer.from(bytes.subarray(0, take)));
      partBytes += take;
      if (take < bytes.length) lineCut = true;
    };
    const finishLine = () => {
      if (line >= start && line <= end && !cut) {
        const body = Buffer.concat(parts, partBytes).toString(wide ? 'utf16le' : 'utf8').replace(/\r$/, '');
        const formatted = String(line) + ': ' + body;
        const available = budget - used - (lines.length ? 1 : 0);
        const value = utf8Prefix(formatted, available);
        cut = lineCut || value !== formatted;
        if (value || !lines.length) {
          used += Buffer.byteLength(value) + (lines.length ? 1 : 0);
          lines.push(value);
          endLine = line;
        }
      }
      parts = []; partBytes = 0; lineCut = false;
    };
    while (pos < info.size && (!cached || (line <= end && !cut))) {
      const length = Math.min(buffer.length, info.size - pos);
      let n = 0;
      while (n < length) {
        const { bytesRead } = await file.read(buffer, n, length - n, pos + n);
        if (!bytesRead) throw new Error('文件在读取期间发生变化。');
        n += bytesRead;
      }
      let from = 0;
      for (let i = 0; i < n; i += wide ? 2 : 1) {
        if (buffer[i] !== 10 || (wide && buffer[i + 1] !== 0)) continue;
        collect(buffer.subarray(from, i));
        finishLine();
        from = i + (wide ? 2 : 1);
        line++;
        if (!cached && (line - 1) % index.stride === 0) {
          index.offsets.push(pos + from);
          if (index.offsets.length >= 4096) {
            index.offsets = index.offsets.filter((_, j) => j % 2 === 0);
            index.stride *= 2;
          }
        }
      }
      collect(buffer.subarray(from, n));
      pos += n;
    }
    if (pos === info.size && info.size) finishLine();
    if (!cached) index.totalLines = info.size ? line : 0;
    lineIndexes.delete(key);
    lineIndexes.set(key, index);
    if (lineIndexes.size > 32) lineIndexes.delete(lineIndexes.keys().next().value);
    return { ...meta, totalLines: index.totalLines, startLine: start, endLine, content: lines.join('\n'),
      truncated: cut, truncatedByBytes: cut, hasMore: endLine < index.totalLines || cut };
  } catch (err) {
    throw Object.assign(new Error(err.message + ' (resolvedRoot=' + resolvedRoot + ')', { cause: err }), { code: err.code, details: { resolvedRoot } });
  } finally { await file?.close(); }
}

export async function readFileSlice(path, options = {}) { return scan(path, options); }

export async function inspectFileMeta(path, options = {}) {
  const { content, startLine, endLine, truncated, truncatedByBytes, hasMore, ...meta } = await scan(path, { ...options, maxBytes: 0 }, true);
  return meta;
}

export async function buildFileRefContext(fileRefs = [], { cwd } = {}) {
  const sections = [], inspectedFiles = [];
  for (const ref of fileRefs.slice(0, 12)) {
    const item = typeof ref === 'string' ? { path: ref } : ref;
    if (!item?.path) continue;
    try {
      const explicit = item.startLine != null || item.endLine != null;
      const slice = await scan(item.path, { cwd, startLine: item.startLine, endLine: item.endLine ?? (explicit ? Number(item.startLine || 1) + 249 : 120),
        maxBytes: explicit ? 24 * 1024 : 14 * 1024 }, true);
      const { content, startLine, endLine, truncated, truncatedByBytes, hasMore, ...meta } = slice;
      inspectedFiles.push(meta);
      if (meta.isBinary) { sections.push('- Binary file: ' + meta.path); continue; }
      const large = !explicit && (meta.totalLines > 120 || meta.sizeBytes > 12 * 1024);
      const label = explicit ? 'Attached Slice' : large ? 'Large File Reference' : 'Attached File';
      const excerpt = large ? utf8Prefix(content.split('\n', 40).join('\n'), 3200) : content;
      sections.push('### ' + label + ': ' + meta.path + ' (total ' + meta.totalLines + ' lines, ' + meta.sizeBytes + ' bytes, showing L' +
        startLine + '-L' + (large ? Math.min(40, endLine) : endLine) + ')' + (item.focus ? '\nFocus: ' + item.focus : '') +
        '\n' + '\x60\x60\x60\n' + excerpt + '\n\x60\x60\x60');
    } catch (err) { sections.push('- File reference ' + item.path + ' error: ' + err.message); }
  }
  return { contextBlock: sections.length ? '\n\n## Referenced Files\n' + sections.join('\n\n') : '', inspectedFiles };
}
