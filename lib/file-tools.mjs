/**
 * @fileoverview Large-file safe inspection, line-range slicing, and outline helpers for Windows & cross-drive files.
 */

import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import { normalizeWindowsPath } from './paths.mjs';

const DEFAULT_SLICE_LINES = 250;
const MAX_SLICE_LINES = 500;
const MAX_SLICE_BYTES = 48 * 1024;
const PREVIEW_MAX_CHARS = 3200;

function fileEncoding(head) {
  if (head[0] === 0xff && head[1] === 0xfe) return 'utf-16le';
  if (head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) return 'utf-8-bom';
  let oddZero = 0, evenZero = 0;
  for (let i = 0; i < head.length; i++) {
    if (head[i] === 0) { if (i % 2) oddZero++; else evenZero++; }
  }
  if (oddZero > head.length / 5 && evenZero === 0) return 'utf-16le';
  return oddZero + evenZero ? 'binary' : 'utf-8';
}

function scanFile(rawPath, selection) {
  const path = normalizeWindowsPath(rawPath);
  if (!path || !existsSync(path) || !statSync(path).isFile()) throw new Error('找不到指定的文本文件。');
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    const headSize = readSync(fd, buf, 0, 4096, 0);
    const encoding = fileEncoding(buf.subarray(0, headSize));
    const meta = { path, sizeBytes: statSync(path).size, encoding, ext: extname(path).toLowerCase(), isBinary: encoding === 'binary', totalLines: 0 };
    if (meta.isBinary) {
      if (selection) throw new Error('二进制文件无法作为文本切片读取。');
      return meta;
    }
    const decoder = new TextDecoder(encoding === 'utf-16le' ? 'utf-16le' : 'utf-8');
    let line = 1, current = '', offset = 0, outBytes = 0, truncatedByBytes = false;
    const lines = [];
    const wanted = () => selection && !truncatedByBytes && line >= selection.start && line <= selection.end;
    const finishLine = () => {
      if (wanted()) {
        const value = current.endsWith('\r') ? current.slice(0, -1) : current;
        const display = value.length > 2400 ? value.slice(0, 2400) + ' …[line truncated]' : value;
        const formatted = `${line}: ${display}`;
        const bytes = Buffer.byteLength(formatted) + 1;
        if (lines.length && outBytes + bytes > selection.maxBytes) truncatedByBytes = true;
        else { lines.push(formatted); outBytes += bytes; }
      }
      current = '';
    };
    function scan(text) {
      let pos = 0;
      while (pos < text.length) {
        const newline = text.indexOf('\n', pos);
        const end = newline === -1 ? text.length : newline;
        if (wanted()) current += text.slice(pos, Math.min(end, pos + 2401 - current.length));
        if (newline === -1) break;
        finishLine();
        line++;
        pos = end + 1;
      }
    }
    let read;
    while ((read = readSync(fd, buf, 0, buf.length, offset)) > 0) {
      scan(decoder.decode(buf.subarray(0, read), { stream: true }));
      offset += read;
    }
    scan(decoder.decode());
    if (offset) finishLine();
    meta.totalLines = offset ? line : 0;
    if (!selection) return meta;
    const endLine = selection.start + lines.length - 1;
    return { ...meta, startLine: selection.start, endLine, truncatedByBytes, hasMore: endLine < meta.totalLines, content: lines.join('\n') };
  } finally { closeSync(fd); }
}

export function inspectFileMeta(path) { return scanFile(path); }

export function readFileSlice(path, { startLine = 1, endLine, maxBytes = MAX_SLICE_BYTES } = {}) {
  const start = Math.max(1, Math.floor(Number(startLine)) || 1);
  const end = Math.max(start, Math.min(start + MAX_SLICE_LINES - 1, Math.floor(Number(endLine)) || start + DEFAULT_SLICE_LINES - 1));
  return scanFile(path, { start, end, maxBytes: Math.min(MAX_SLICE_BYTES, maxBytes) });
}

/**
 * Prepare concise structured context blocks for file references attached to stepcode_run.
 */
export function buildFileRefContext(fileRefs = []) {
  if (!Array.isArray(fileRefs) || fileRefs.length === 0) {
    return { contextBlock: '', inspectedFiles: [] };
  }

  const sections = [];
  const inspectedFiles = [];

  for (const ref of fileRefs.slice(0, 12)) {
    const rawPath = typeof ref === 'string' ? ref : ref?.path;
    if (!rawPath) continue;
    try {
      const meta = inspectFileMeta(rawPath);
      inspectedFiles.push(meta);
      if (meta.isBinary) {
        sections.push(`- File: \`${meta.path}\` (${meta.sizeBytes} bytes, binary — inspect via specialized tool if needed)`);
        continue;
      }

      const explicitStart = typeof ref === 'object' ? ref?.startLine : null;
      const explicitEnd = typeof ref === 'object' ? ref?.endLine : null;
      const focus = typeof ref === 'object' ? String(ref?.focus || '').trim() : '';

      if (explicitStart != null || explicitEnd != null) {
        const slice = readFileSlice(meta.path, {
          startLine: explicitStart || 1,
          endLine: explicitEnd || (explicitStart ? Number(explicitStart) + 249 : 250),
          maxBytes: 24 * 1024,
        });
        sections.push(
          `### Attached Slice: \`${meta.path}\` (total ${meta.totalLines} lines, ${meta.sizeBytes} bytes, showing L${slice.startLine}-L${slice.endLine})${focus ? `\nFocus: ${focus}` : ''}\n\`\`\`\n${slice.content}\n\`\`\``
        );
      } else if (meta.totalLines <= 120 && meta.sizeBytes <= 12 * 1024) {
        const slice = readFileSlice(meta.path, { startLine: 1, endLine: meta.totalLines, maxBytes: 14 * 1024 });
        sections.push(
          `### Attached File: \`${meta.path}\` (${meta.totalLines} lines, ${meta.sizeBytes} bytes)${focus ? `\nFocus: ${focus}` : ''}\n\`\`\`\n${slice.content}\n\`\`\``
        );
      } else {
        const head = readFileSlice(meta.path, { startLine: 1, endLine: 40, maxBytes: PREVIEW_MAX_CHARS });
        sections.push(
          `### Large File Reference: \`${meta.path}\` (${meta.totalLines} lines, ${meta.sizeBytes} bytes, encoding=${meta.encoding})${focus ? `\nFocus: ${focus}` : ''}\n` +
            `Do NOT dump the whole file at once. Read in 200-300 line slices or search with \`rg -n\` first. Preview L1-L${head.endLine}:\n\`\`\`\n${head.content}\n\`\`\``
        );
      }
    } catch (err) {
      sections.push(`- File reference \`${rawPath}\` error: ${err.message}`);
    }
  }

  return {
    contextBlock: sections.length > 0 ? `\n\n## Referenced Files\n${sections.join('\n\n')}` : '',
    inspectedFiles,
  };
}
