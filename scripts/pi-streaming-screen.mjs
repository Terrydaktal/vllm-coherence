export const RENDER_CHUNKS = Symbol.for("pi.tui.renderChunks");
const SCROLLBACK_SOURCE = Symbol.for("pi.tui.scrollbackSource");
let capture;

function componentRows(component, width) {
  return typeof component[RENDER_CHUNKS] === "function"
    ? component[RENDER_CHUNKS](width)
    : [component.render(width)];
}

export function renderChunks(component, width) {
  const source = capture && component[SCROLLBACK_SOURCE];
  if (!source) return componentRows(component, width);
  const { key, text, streaming } = source;
  const previous = capture.previous?.get(key);
  let pinned = capture.pins?.get(key) ?? previous?.pinned;
  if (pinned && !text.startsWith(pinned.text)) pinned = undefined;
  if (!pinned && !streaming && !previous?.streaming) return componentRows(component, width);

  let chunks, continuation;
  if (pinned) {
    const suffix = text.slice(pinned.text.length);
    if (!suffix.trim()) {
      chunks = pinned.chunks;
    } else {
      if (previous?.component === component && previous.pinned === pinned) {
        continuation = previous.continuation;
      }
      if (continuation) {
        continuation.setStreamingText(suffix);
      } else {
        continuation = new component.constructor(suffix, component.paddingX, component.paddingY,
          component.theme, component.defaultTextStyle, component.options);
      }
      chunks = [...pinned.chunks, ...componentRows(continuation, width)];
    }
  } else {
    chunks = componentRows(component, width);
  }
  capture.sources.set(key, { text, streaming, chunks, pinned, component, continuation });
  return chunks;
}

// A terminal cannot edit archived rows. Freeze the old visual rendering at
// the source offset it actually displayed, then render any new suffix once.
// This avoids trying to align arbitrary Markdown reflow by equal-looking rows.
export function pinScrollbackSources(previous, sources) {
  if (!previous || !sources) return undefined;
  const pins = new Map();
  for (const [key, current] of sources) {
    const old = previous.get(key);
    if (!old || !current.text.startsWith(old.text) ||
        (current.text === old.text && (!old.streaming || current.streaming))) continue;
    const rows = old.chunks.flat();
    const updated = current.chunks.flat();
    if (!rows.length || rows.every((row, i) => row === updated[i])) continue;
    pins.set(key, { text: old.text, chunks: old.chunks });
  }
  return pins.size ? pins : undefined;
}

function commonPrefix(chunks, previousChunks, limit) {
  let rows = 0;
  for (let i = 0; rows < limit && i < chunks.length && i < previousChunks.length; i++) {
    const current = chunks[i];
    const previous = previousChunks[i];
    const count = Math.min(current.length, previous.length, limit - rows);
    if (current !== previous) {
      for (let j = 0; j < count; j++) {
        if (current[j] !== previous[j]) return rows + j;
      }
    }
    rows += count;
    if (current.length !== previous.length) break;
  }
  return rows;
}

export function prepareScreenFrame(tui, width, height, pins) {
  if (tui.hasOverlayEntries) {
    return { lines: tui.render(width), chunks: undefined, reusedPrefix: 0, sources: undefined };
  }

  const previous = tui.previousWidth === width && tui.previousHeight === height
    ? tui.previousScrollbackSources : undefined;
  const priorCapture = capture;
  const sources = new Map();
  let rendered;
  capture = { previous, pins, sources };
  try {
    rendered = renderChunks(tui, width);
  } finally {
    capture = priorCapture;
  }
  // Only opt in when a component provides immutable, potentially reusable rows.
  // Snapshot any mutable rows so a custom component may safely reuse its array.
  const chunks = rendered.some(Object.isFrozen)
    ? rendered.map((rows) => Object.isFrozen(rows) ? rows : rows.slice())
    : undefined;
  let reusedPrefix = 0;
  if (chunks && tui.previousRenderChunks && tui.previousWidth === width &&
      tui.previousHeight === height && tui.previousKittyImageIds.size === 0) {
    const rowCount = chunks.reduce((total, rows) => total + rows.length, 0);
    // Cursor extraction removes a marker in the visible viewport. Keep both
    // the previous and current viewport raw, even if no content changed there.
    const limit = Math.max(0, Math.min(tui.previousLines.length, rowCount) - height);
    reusedPrefix = commonPrefix(chunks, tui.previousRenderChunks, limit);
  }

  const lines = reusedPrefix ? tui.previousLines.slice(0, reusedPrefix) : [];
  let row = 0;
  for (const chunk of rendered) {
    for (let i = Math.max(0, reusedPrefix - row); i < chunk.length; i++) {
      lines.push(chunk[i]);
    }
    row += chunk.length;
  }
  return { lines, chunks, reusedPrefix, sources };
}
