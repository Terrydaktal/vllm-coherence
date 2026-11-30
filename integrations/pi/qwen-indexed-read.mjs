// The native read tool owns output formatting for images, unrestricted reads,
// truncation and errors. Only accelerate repeated, bounded text pages.
import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { resolve } from "node:path";

const MIN_BYTES = 1024 * 1024;
const MAX_BYTES = 1024 * 1024 * 1024;
const READ_BYTES = 256 * 1024;
const MAX_ANCHORS = 32768;
const entries = new Map();

function sameFile(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size &&
    left.ctimeNs === right.ctimeNs && left.mtimeNs === right.mtimeNs;
}

async function buildIndex(file, size, signal) {
  // Even a file made entirely of newline bytes uses at most 128 KiB of anchors.
  const stride = Math.max(128, Math.ceil((size + 1) / MAX_ANCHORS));
  const offsets = [0], buffer = Buffer.allocUnsafe(READ_BYTES);
  let total = 1, position = 0;
  while (position < size) {
    signal?.throwIfAborted();
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - position), position);
    if (!bytesRead) return;
    if (position === 0) {
      // Every image accepted by Pi starts with one of these signatures.
      // Hand possible images to the SDK even if their filename looks like text.
      if (bytesRead < 4 || buffer[0] === 0xff || buffer[0] === 0x89 || /^(?:GIF|RIFF|BM)/.test(buffer.toString("latin1", 0, 4))) return;
    }
    for (let i = 0; i < bytesRead; i++) {
      if (buffer[i] !== 10) continue;
      if (total % stride === 0) offsets.push(position + i + 1);
      total++;
    }
    position += bytesRead;
  }
  return { total, stride, offsets: Uint32Array.from(offsets) };
}

async function readWindow(file, index, offset, end, size, signal, maxBytes) {
  const slot = Math.floor((offset - 1) / index.stride);
  let line = slot * index.stride + 1, position = index.offsets[slot], bytes = 0;
  const parts = [], buffer = Buffer.allocUnsafe(32 * 1024);
  while (position < size) {
    signal?.throwIfAborted();
    const { bytesRead } = await file.read(buffer, 0, Math.min(size - position, buffer.length), position);
    if (!bytesRead) return;
    let start = line >= offset ? 0 : bytesRead, stop = bytesRead;
    for (let i = 0; i < bytesRead; i++) {
      if (buffer[i] !== 10) continue;
      if (line++ === end) { stop = i; break; }
      if (line === offset) start = i + 1;
    }
    if (stop > start) {
      bytes += stop - start;
      if (bytes > maxBytes) return;
      parts.push(Buffer.from(buffer.subarray(start, stop)));
    }
    if (line > end) break;
    position += bytesRead;
  }
  return Buffer.concat(parts, bytes).toString("utf8");
}

export async function readIndexedTextPage(params, cwd, signal, sdk) {
  const { path, offset = 1, limit } = params;
  if (typeof path !== "string" || !path || /^[@~]|^file:|[\u00a0\u2000-\u200a\u202f\u205f\u3000]/u.test(path) ||
      !Number.isSafeInteger(offset) || offset < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 2000) return;
  const name = resolve(cwd, path);
  let file;
  try {
    signal?.throwIfAborted();
    const info = await stat(name, { bigint: true });
    if (!info.isFile() || info.size < MIN_BYTES || info.size > MAX_BYTES) return;
    const entry = entries.get(name);
    if (!entry || !sameFile(entry.info, info)) {
      if (entries.size >= 8) entries.delete(entries.keys().next().value);
      entries.set(name, { info });
      return; // One-off reads pay no index build cost.
    }
    entries.delete(name); entries.set(name, entry);
    file = await open(name, constants.O_RDONLY | constants.O_NONBLOCK);
    if (!sameFile(await file.stat({ bigint: true }), info)) return;
    let index = entry.index;
    if (!index) {
      if (entry.building) return;
      entry.building = true;
      try { index = await buildIndex(file, Number(info.size), signal); }
      finally { entry.building = false; }
    }
    if (!index || offset > index.total) return;
    const end = Math.min(index.total, offset + limit - 1);
    const page = await readWindow(file, index, offset, end, Number(info.size), signal, sdk.DEFAULT_MAX_BYTES);
    if (!sameFile(await file.stat({ bigint: true }), info) || !sameFile(await stat(name, { bigint: true }), info)) return;
    entry.index = index;
    signal?.throwIfAborted();
    if (page === undefined || sdk.truncateHead(page).truncated) return;
    const more = end < index.total ? `\n\n[${index.total - end} more lines in file. Use offset=${end + 1} to continue.]` : "";
    return { content: [{ type: "text", text: page + more }], details: undefined };
  } catch {
    if (signal?.aborted) throw new Error("Operation aborted");
    // Native path resolution, file changes, and unusual files retain SDK behavior.
  } finally { await file?.close(); }
}
