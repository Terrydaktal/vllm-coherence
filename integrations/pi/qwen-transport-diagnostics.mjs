import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

// Shared by the provider adapter and the error renderer. Symbols never enter
// assistant JSON/model context; the renderer persists a separate custom entry.
export const TRANSPORT_ERROR = Symbol.for("qwen-r9700:transport-error:v1");
export const TRANSPORT_SCHEMA = "urn:qwen-r9700:transport-error:v1";
const PROVIDER_TIMING = Symbol.for("qwen-r9700:tool-cycle-provider:v1");
const PREPARE_TIMING = Symbol.for("qwen-r9700:tool-cycle-prepare:v1");
const TOOL_PREFILL = Symbol.for("qwen-r9700:tool-prefill:v1");
const GENERATED_BLOCK_TOKENS = Symbol.for("qwen-r9700:generated-block-tokens:v1");
const TOOL_ARGUMENT_PREVIEWS = Symbol.for("qwen-r9700:tool-argument-previews:v1");
const MAX_PREVIEW_CHARACTERS = 512;
const MAX_TOOL_BATCH = 128;
const idDigest = (value) => createHash("sha256").update(value).digest("hex");
const MAX_TIMED_ATTEMPTS = 8;
const CODES = new Set([
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET", "UND_ERR_ABORTED", "UND_ERR_DESTROYED", "UND_ERR_CLOSED",
  "ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "ETIMEDOUT", "EPIPE",
  "ENETUNREACH", "EHOSTUNREACH", "ENOTFOUND", "EAI_AGAIN", "ABORT_ERR",
  "ERR_TLS_CERT_ALTNAME_INVALID", "CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "ERR_SSL_WRONG_VERSION_NUMBER",
]);
const NAMES = new Set([
  "Error", "TypeError", "AggregateError", "AbortError", "TimeoutError",
  "ConnectTimeoutError", "HeadersTimeoutError", "BodyTimeoutError", "SocketError",
  "RequestAbortedError", "APIConnectionTimeoutError", "APIConnectionError", "APIUserAbortError",
]);
const SYSCALLS = new Set(["connect", "read", "write", "getaddrinfo", "getnameinfo"]);
const PHASES = {
  dns: "resolving the server address", connect: "connecting to the server",
  headers: "waiting for response headers", stream: "reading the response stream",
  before_headers: "before response headers arrived",
};
const milliseconds = (value) => Math.round(Math.max(0, value) * 10) / 10;

function codeFrames(stack) {
  if (typeof stack !== "string") return [];
  const frames = [];
  for (const line of stack.slice(0, 16384).split("\n").slice(1)) {
    // Keep V8 code locations, excluding the exception message, URL credentials,
    // request data, eval arguments and arbitrary free-form stack annotations.
    const match = /^\s+at (?:(?:async )?([\w.$<>]+) )?\(?((?:file:\/\/)?\/[^\x00-\x1f():?#]{1,320}\.(?:[cm]?js|tsx?)|node:[\w/._-]{1,160}):(\d+):(\d+)\)?$/.exec(line);
    if (!match) continue;
    const location = match[2];
    if (!location.startsWith("node:") && !location.includes("/node_modules/") && !location.includes("/integrations/pi/")) continue;
    frames.push({ ...(match[1] ? { function: match[1] } : {}), location, line: Number(match[3]), column: Number(match[4]) });
    if (frames.length === 8) break;
  }
  return frames;
}

export function transportCauses(error) {
  const pending = [{ error, parent: null }], seen = new Set(), result = [];
  while (pending.length && result.length < 12) {
    const { error: current, parent } = pending.shift();
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    const node = { parent, name: NAMES.has(current.name) ? current.name : "Error" };
    if (CODES.has(current.code)) node.code = current.code;
    if (Number.isSafeInteger(current.errno)) node.errno = current.errno;
    if (SYSCALLS.has(current.syscall)) node.syscall = current.syscall;
    if (typeof current.address === "string" && isIP(current.address)) node.address = current.address;
    if (Number.isInteger(current.port) && current.port > 0 && current.port <= 65535) node.port = current.port;
    const frames = codeFrames(current.stack);
    if (frames.length) node.frames = frames;
    const index = result.push(node) - 1;
    pending.push({ error: current.cause, parent: index });
    if (Array.isArray(current.errors)) {
      for (const child of current.errors.slice(0, 12)) pending.push({ error: child, parent: index });
    }
  }
  // Deliberately exclude free-form messages, stack text, bodies and headers. Fetch
  // errors can embed the full URL (including credentials) or application data.
  return result;
}

function endpoint(input) {
  try {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (!["http:", "https:"].includes(url.protocol)) return "unavailable";
    const path = ["/v1/chat/completions", "/chat/completions", "/v1/completions"].includes(url.pathname)
      ? url.pathname : "/[path omitted]";
    return url.origin + path;
  } catch { return "unavailable"; }
}

function replayableLocalRequest(input, init) {
  // Stream bodies and Request objects may have been consumed. The SDK supplies
  // a URL and a serialized JSON string, which remains usable after a failed SYN.
  if (!(typeof input === "string" || input instanceof URL) ||
      (init?.body !== undefined && init.body !== null && typeof init.body !== "string")) return false;
  try {
    const url = new URL(input);
    return url.protocol === "http:" && url.hostname === "127.0.0.1" && !url.username && !url.password &&
      ["/v1/chat/completions", "/v1/completions"].includes(url.pathname);
  } catch { return false; }
}

function failedBeforeSend(causes) {
  return causes.some((cause) => cause.code === "UND_ERR_CONNECT_TIMEOUT" ||
    (cause.code === "ECONNREFUSED" && cause.syscall === "connect"));
}

function trailingToolCallIds(messages) {
  if (!Array.isArray(messages) || messages.at(-1)?.role !== "tool") return undefined;
  const ids = [];
  for (let i = messages.length - 1; i >= 0 && messages[i]?.role === "tool"; i--) {
    const id = messages[i].tool_call_id;
    if (typeof id !== "string" || id.length === 0 || id.length > 512 || ids.length === MAX_TOOL_BATCH) return undefined;
    ids.push(id);
  }
  if (ids.length && new Set(ids).size === ids.length) return Object.freeze(ids.reverse());
}

function toolPrefillBreakdown(detail, toolCallIds, total) {
  if (detail?.total_tokens !== total || !Number.isSafeInteger(detail.shared_tokens) ||
      detail.shared_tokens < 0 || detail.shared_tokens > total ||
      !Array.isArray(detail.tools) || detail.tools.length !== toolCallIds.length) return;

  const counts = new Map(toolCallIds.map((id) => [id, undefined]));
  let remaining = total - detail.shared_tokens;
  for (const entry of detail.tools) {
    const id = entry?.tool_call_id;
    if (!counts.has(id) || counts.get(id) !== undefined ||
        !Number.isSafeInteger(entry.tokens) || entry.tokens < 0 || entry.tokens > remaining) return;
    counts.set(id, entry.tokens);
    remaining -= entry.tokens;
  }
  if (remaining !== 0) return;
  return {
    sharedTokens: detail.shared_tokens,
    toolTokens: Object.freeze(toolCallIds.map((toolCallId) => Object.freeze({ toolCallId, tokens: counts.get(toolCallId) }))),
  };
}

function generatedBlockCounts(blocks, total) {
  if (!Array.isArray(blocks) || blocks.length > 2 || !Number.isSafeInteger(total) || total < 0) return {};
  const counts = {};
  const seen = new Set();
  let remaining = total;
  for (const block of blocks) {
    const { kind, tokens } = block ?? {};
    if ((kind !== "reasoning" && kind !== "text") || seen.has(kind)) return {};
    seen.add(kind);
    if (tokens === null) continue;
    if (!Number.isSafeInteger(tokens) || tokens <= 0 || tokens > remaining) return {};
    counts[kind] = tokens;
    remaining -= tokens;
  }
  return counts;
}

function previewText(value) {
  if (typeof value !== "string" || value.length > MAX_PREVIEW_CHARACTERS * 2 ||
      Array.from(value).length > MAX_PREVIEW_CHARACTERS) return undefined;
  const safe = value.toWellFormed().replace(
    /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,
    (character) => "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"),
  );
  const characters = Array.from(safe);
  return characters.length <= MAX_PREVIEW_CHARACTERS
    ? safe : characters.slice(0, MAX_PREVIEW_CHARACTERS - 1).join("") + "…";
}

export function createTransportDiagnostics({ fetch: customFetch, signal,
  now = () => performance.now(), wall = () => Date.now() } = {}) {
  const started = now();
  let attempt, attemptCount = 0, retriedConnect = false;
  const failures = [];
  const toolPreviews = new WeakMap();
  let timing;
  let toolCallIds;
  return {
    instrumentProvider(output, context) {
      timing = { startedAt: started, points: {}, attempts: [], arguments: {
        incrementalCount: 0, incrementalMs: 0, finalCount: 0, finalMs: 0, rejected: 0,
      }, preparation: context[PREPARE_TIMING] };
      Object.defineProperty(output, PROVIDER_TIMING, { value: timing });
      this.mark("lineageContext");
    },
    bindPayload(payload) {
      // Payload hooks often spread the object. An enumerable symbol follows
      // that copy while remaining outside JSON and the prompt projection.
      if (timing) Object.defineProperty(payload, PROVIDER_TIMING, { value: timing, enumerable: true });
    },
    trackToolPrefill(payload) {
      // Use the final provider payload, after prompt filtering and extension hooks.
      toolCallIds = trailingToolCallIds(payload?.messages);
    },
    observeToolPrefill(output, chunk) {
      const id = output.responseId;
      if (!toolCallIds || typeof id !== "string" || id.length === 0 || id.length > 256 ||
          chunk.id !== id || !Array.isArray(chunk.choices) ||
          Object.hasOwn(output, TOOL_PREFILL)) return;
      const finalUsage = chunk.choices.length === 0;
      const choice = chunk.choices[0];
      if (!finalUsage && (chunk.choices.length !== 1 || choice?.index !== 0 ||
          choice.delta?.role !== "assistant" || choice.finish_reason != null)) return;
      const input = chunk.usage?.prompt_tokens;
      const cached = chunk.usage?.prompt_tokens_details?.cached_tokens;
      // Pi's normalized usage defaults absent cache details to zero. Only
      // an explicit cache count from the backend proves the split.
      if (!Number.isSafeInteger(input) || input <= 0 || !Number.isSafeInteger(cached) ||
          cached < 0 || cached > input) return;
      const tokens = input - cached;
      const breakdown = toolPrefillBreakdown(chunk.usage.qwen_tool_prefill, toolCallIds, tokens);
      // An early role frame is authoritative only with a validated breakdown.
      // Ordinary streaming usage leaves the existing final-usage fallback open.
      if (!finalUsage && !breakdown) return;
      Object.defineProperty(output, TOOL_PREFILL, {
        value: Object.freeze({ toolCallIds, tokens, ...breakdown }),
      });
    },
    generatedBlockUsageUpdate(output, chunk) {
      const blocks = chunk.usage?.qwen_generated_blocks;
      if (blocks === undefined || typeof output.responseId !== "string" || !output.responseId ||
          chunk.id !== output.responseId || !Array.isArray(chunk.choices) || chunk.choices.length > 1 ||
          (chunk.choices.length === 1 && chunk.choices[0]?.index !== 0)) return;
      const counts = generatedBlockCounts(blocks, chunk.usage.completion_tokens);
      const previous = output[GENERATED_BLOCK_TOKENS];
      if (previous?.reasoning === counts.reasoning && previous?.text === counts.text) return;
      const receipt = Object.freeze(counts);
      Object.defineProperty(output, GENERATED_BLOCK_TOKENS, { value: receipt, configurable: true });
      return { type: "usage_update", partial: output, [GENERATED_BLOCK_TOKENS]: receipt };
    },
    toolArgumentPreviewUpdate(output, chunk, toolsByIndex) {
      const previews = chunk.usage?.qwen_tool_argument_previews;
      if (!Array.isArray(previews) || previews.length === 0 || previews.length > MAX_TOOL_BATCH ||
          typeof output.responseId !== "string" || !output.responseId || chunk.id !== output.responseId ||
          !Array.isArray(chunk.choices) || chunk.choices.length !== 1 ||
          chunk.choices[0]?.index !== 0 || chunk.choices[0]?.finish_reason != null) return;
      const updates = [];
      const seen = new Set();
      for (const entry of previews) {
        const { index, name } = entry ?? {};
        if (!Number.isSafeInteger(index) || index < 0 || index >= MAX_TOOL_BATCH || seen.has(index)) return;
        seen.add(index);
        const block = toolsByIndex.get(index);
        if (typeof name !== "string" || !name || name !== block?.name ||
            typeof block.id !== "string" || !block.id) continue;
        const text = previewText(entry.text);
        if (text !== undefined) updates.push(Object.freeze({ id: block.id, name, text }));
      }
      if (!updates.length) return;
      // A preview belongs to this event only. It never modifies the tool-call
      // block, the strict JSON buffer, or the object saved in the transcript.
      return { type: "usage_update", partial: output, [TOOL_ARGUMENT_PREVIEWS]: Object.freeze(updates) };
    },
    mark(stage) {
      if (timing) timing.points[stage] = milliseconds(now() - started);
    },
    chunk(choice) {
      if (!timing || timing.points.firstContent !== undefined) return;
      timing.points.firstChunk ??= milliseconds(now() - started);
      const delta = choice?.delta;
      if (delta?.content || delta?.reasoning_content || delta?.reasoning || delta?.reasoning_text ||
          delta?.tool_calls?.length) timing.points.firstContent = milliseconds(now() - started);
    },
    clock: now,
    previewToolArguments(block, at) {
      const previous = toolPreviews.get(block);
      if (block.partialArgs.length > 2048 && previous !== undefined && at - previous < 100) return false;
      toolPreviews.set(block, at);
      return true;
    },
    argumentParse(since, final = false, accepted = true) {
      if (!timing) return;
      const kind = final ? "final" : "incremental";
      timing.arguments[kind + "Count"]++;
      timing.arguments[kind + "Ms"] += Math.max(0, now() - since);
      if (!accepted) timing.arguments.rejected++;
    },
    finishProvider(output) {
      if (!timing) return;
      this.mark("terminal");
      if (typeof output.responseId === "string" && output.responseId.length > 0 && output.responseId.length <= 256) {
        timing.responseIdSha256 = idDigest(output.responseId);
      }
    },
    async fetch(input, init) {
      // One recorder per provider request, so concurrent chats and SDK retries
      // cannot borrow another request's exception or last-success timings.
      const reconnectable = replayableLocalRequest(input, init);
      // A timeout on a followed redirect would not prove that the original
      // POST was unsent. The fixed local inference endpoint never redirects.
      const request = reconnectable ? { ...init, redirect: "error" } : init;
      for (;;) {
        signal?.throwIfAborted();
        init?.signal?.throwIfAborted();
        const current = attempt = { number: ++attemptCount, started: now(), timestamp: wall(), endpoint: endpoint(input) };
        let outgoing = request;
        let measured;
        if (timing) {
          measured = { number: current.number, startedMs: milliseconds(current.started - started) };
          if (reconnectable) {
            // The relay/server can join this physical fetch even if no SSE ID
            // arrives. The request body and model inputs are unchanged.
            const nonce = randomBytes(16).toString("hex");
            const headers = new Headers(request.headers);
            headers.set("x-qwen-timing-id", nonce);
            outgoing = { ...request, headers };
            measured.idSha256 = idDigest(nonce);
          }
          timing.attempts.push(measured);
          if (timing.attempts.length > MAX_TIMED_ATTEMPTS) timing.attempts.shift();
          timing.attemptCount = current.number;
        }
        try {
          const response = await (customFetch ?? globalThis.fetch)(input, outgoing);
          current.headers_ms = milliseconds(now() - current.started);
          current.status = response.status;
          if (measured) Object.assign(measured, { headersMs: current.headers_ms, status: current.status });
          return response; // No stream wrapping, body copies, or per-token hooks.
        } catch (error) {
          current.failed_ms = milliseconds(now() - current.started);
          current.causes = transportCauses(error);
          if (measured) {
            measured.failedMs = current.failed_ms;
            measured.failureCode = current.causes.find((cause) => cause.code)?.code;
          }
          failures.push({ attempt: current.number, elapsed_ms: current.failed_ms, causes: current.causes });
          if (failures.length > 4) failures.shift();
          if (retriedConnect || signal?.aborted || init?.signal?.aborted ||
              !reconnectable || !failedBeforeSend(current.causes)) throw error;
          // One reconnect, before any HTTP request was sent. Header/body
          // timeouts, resets and interrupted generations are never replayed.
          retriedConnect = true;
          await delay(50, undefined, { signal: init?.signal ?? signal });
        }
      }
    },
    failure(error) {
      if (!attempt || signal?.aborted) return undefined;
      const causes = attempt.causes ?? transportCauses(error);
      const codes = causes.map((cause) => cause.code);
      // HTTP/provider/format errors aren't transport failures. A successful
      // retry also must not inherit an earlier failed connection's diagnosis.
      if (!attempt.causes && !codes.some((code) => CODES.has(code)) &&
          !["APIConnectionTimeoutError", "APIConnectionError", "AbortError"].includes(error?.name)) return undefined;
      const phase = codes.some((code) => ["ENOTFOUND", "EAI_AGAIN"].includes(code)) ? "dns" :
        codes.includes("UND_ERR_CONNECT_TIMEOUT") || causes.some((cause) => cause.syscall === "connect") ? "connect" :
        codes.includes("UND_ERR_HEADERS_TIMEOUT") ? "headers" :
        attempt.headers_ms !== undefined ? "stream" : "before_headers";
      return {
        schema: TRANSPORT_SCHEMA, id: randomUUID(), timestamp: attempt.timestamp, failed_at: wall(),
        endpoint: attempt.endpoint, phase, attempt: attempt.number,
        elapsed_ms: attempt.failed_ms ?? milliseconds(now() - attempt.started),
        request_elapsed_ms: milliseconds(now() - started),
        headers_ms: attempt.headers_ms ?? null, http_status: attempt.status ?? null,
        sdk_error: NAMES.has(error?.name) ? error.name : "Error", causes,
        previous_attempts: failures.filter((value) => value.attempt < attempt.number),
      };
    },
  };
}

export function transportDiagnosticLines(report, expanded) {
  const code = report.causes?.map((cause) => cause.code).filter(Boolean).join(" → ") || report.sdk_error;
  const summary = `Connection failure: ${code} · ${(report.elapsed_ms / 1000).toFixed(2)}s · ${PHASES[report.phase] ?? "transport stage unknown"}`;
  if (!expanded) return [`${summary} (ctrl+o to expand)`];
  const lines = [summary, `Endpoint: ${report.endpoint}`, `Request started ${new Date(report.timestamp).toISOString()} · incident ${report.id}`,
    ...(report.failed_at ? [`Connection failed ${new Date(report.failed_at).toISOString()}`] : []),
    `Attempt ${report.attempt} · ${(report.request_elapsed_ms / 1000).toFixed(2)}s since provider request began`,
    report.headers_ms === null ? "No HTTP response headers received; backend admission is unconfirmed." :
      `HTTP ${report.http_status} headers after ${(report.headers_ms / 1000).toFixed(2)}s; failure occurred in the response stream.`,
    `SDK error: ${report.sdk_error}`, "Underlying cause chain:"];
  for (const [index, cause] of (report.causes ?? []).entries()) {
    lines.push(`  ${index}: ${cause.name}${cause.code ? ` [${cause.code}]` : ""}` +
      `${cause.parent === null ? "" : ` · cause of ${cause.parent}`}` +
      `${cause.syscall ? ` · ${cause.syscall}` : ""}${cause.address ? ` · ${cause.address}` : ""}` +
      `${cause.port ? `:${cause.port}` : ""}${cause.errno !== undefined ? ` · errno ${cause.errno}` : ""}`);
    for (const frame of cause.frames ?? []) lines.push(`     at ${frame.function ? frame.function + " " : ""}${frame.location}:${frame.line}:${frame.column}`);
  }
  for (const previous of report.previous_attempts ?? []) {
    lines.push(`Earlier attempt ${previous.attempt}: ${(previous.elapsed_ms / 1000).toFixed(2)}s · ` +
      previous.causes.map((cause) => cause.code ?? cause.name).join(" → "));
  }
  return lines;
}
