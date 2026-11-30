import { createHash, randomBytes } from "node:crypto";
import { createToolCycleRecorder } from "./qwen-tool-cycle-recorder.mjs";

const PROVIDER = Symbol.for("qwen-r9700:tool-cycle-provider:v1");
const TOOL = Symbol.for("qwen-r9700:tool-cycle-tool:v1");
const ARCHIVE = Symbol.for("qwen-r9700:tool-cycle-archive:v1");
const PERSIST = Symbol.for("qwen-r9700:tool-cycle-persist:v1");
const TURN = Symbol.for("qwen-r9700:tool-cycle-turn:v1");
const DISPATCH = Symbol.for("qwen-r9700:tool-cycle-dispatch:v1");
const LIMIT = 64;
const DIGEST = /^[0-9a-f]{64}$/;
const OUTCOMES = new Set(["stop", "toolUse", "length", "error", "aborted"]);
const TOOL_OUTCOMES = new Set(["success", "error", "blocked", "aborted", "invalid", "missing", "truncated"]);
const PROVIDER_POINTS = ["lineageContext", "conversionStart", "conversionEnd", "payloadHooksStart", "payloadHooksEnd",
  "wireObservationStart", "sdkDispatch", "responseHookStart", "responseHookEnd", "firstChunk", "firstContent",
  "streamReadEnd", "responseAssemblyEnd", "terminal"];
const TOOL_PHASES = ["prepareMs", "validationMs", "beforeHookMs", "dispatchWaitMs", "executeMs", "updatesDrainMs",
  "resultHooksMs", "totalMs"];
const finite = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
const ms = (value) => finite(value) ? Math.round(value * 10) / 10 : undefined;
const numeric = (value, keys) => Object.fromEntries(keys.filter((key) => finite(value?.[key])).map((key) => [key, ms(value[key])]));
const from = (end, start) => finite(end) && finite(start) ? ms(end - start) : undefined;
const digest = (value) => typeof value === "string" && DIGEST.test(value) ? value : undefined;

function providerRecord(value, epoch) {
  if (!value || !finite(value.startedAt)) return undefined;
  return {
    startMs: from(value.startedAt, epoch),
    points: numeric(value.points, PROVIDER_POINTS),
    preparation: { ...numeric(value.preparation, ["transformMs", "convertMs", "authMs", "totalMs"]),
      startMs: from(value.preparation?.startedAt, epoch), readyMs: from(value.preparation?.readyAt, epoch) },
    arguments: numeric(value.arguments, ["incrementalCount", "incrementalMs", "finalCount", "finalMs", "rejected"]),
    attempts: Array.isArray(value.attempts) ? value.attempts.slice(-8).map((attempt) => ({
      ...numeric(attempt, ["number", "startedMs", "headersMs", "failedMs", "status"]),
      idSha256: digest(attempt.idSha256),
      failureCode: typeof attempt.failureCode === "string" && attempt.failureCode.length <= 40 &&
        /^(?:UND_ERR_[A-Z_]+|E[A-Z_]+|ABORT_ERR)$/.test(attempt.failureCode)
        ? attempt.failureCode : undefined,
    })) : [],
    attemptCount: ms(value.attemptCount),
    responseIdSha256: digest(value.responseIdSha256),
  };
}

function intervalUnion(intervals) {
  let end = 0, total = 0;
  for (const [left, right] of intervals.sort(([a], [b]) => a - b)) {
    total += Math.max(0, right - Math.max(left, end));
    end = Math.max(end, right);
  }
  return ms(total);
}

function resultSize(content) {
  let textBytes = 0, images = 0;
  for (const block of Array.isArray(content) ? content : []) {
    if (block?.type === "text" && typeof block.text === "string") textBytes += Buffer.byteLength(block.text);
    if (block?.type === "image") images++;
  }
  return { textBytes, images };
}

export function createToolCycleTiming({ now = () => performance.now(), recorder = createToolCycleRecorder(),
  registeredToolNames = () => [] } = {}) {
  let cycle, active, previous, last, lastPredecessor;
  let tools = new Map(), calls = new Map();
  const elapsed = () => from(now(), cycle.start);
  const mark = (key) => { if (active) active.client[key] ??= elapsed(); };
  const lookupName = (name) => typeof name === "string" && /^[a-zA-Z0-9_.-]{1,80}$/.test(name) &&
    registeredToolNames().includes(name) ? name : "unregistered";

  function beginResponse() {
    cycle ??= { id: randomBytes(16).toString("hex"), start: now(), sequence: 0 };
    active = { kind: "response", cycle_id: cycle.id, response: ++cycle.sequence,
      previous_response: previous?.response ?? null, client: {},
      tools: [], arguments: [], omittedTools: 0, omittedArguments: 0 };
  }

  function snapshot(record, predecessor) {
    if (!record) return undefined;
    const { turnGate, providerLive, liveResponseDigest, ...fields } = record;
    const provider = record.provider ?? providerRecord(providerLive, cycle.start);
    const copy = { ...fields, continuationGateMs: ms(turnGate?.elapsedMs),
      provider: provider && { ...provider, responseIdSha256: provider.responseIdSha256 ?? liveResponseDigest },
      client: { ...record.client }, tools: record.tools.map(({ dispatch, ...tool }) => ({
        ...tool, dispatch: dispatch && numeric(dispatch, ["extensionMs", "subscriberMs"]),
      })),
      arguments: record.arguments.map((call) => ({ ...call })) };
    const toolSpans = copy.tools.filter((tool) => finite(tool.readyMs) && finite(tool.startedMs) && tool.readyMs >= tool.startedMs);
    if (toolSpans.length) {
      copy.toolBatch = { wallMs: ms(Math.max(...toolSpans.map((t) => t.readyMs)) - Math.min(...toolSpans.map((t) => t.startedMs))),
        coveredMs: intervalUnion(toolSpans.map((t) => [t.startedMs, t.readyMs])),
        summedMs: ms(toolSpans.reduce((total, t) => total + t.readyMs - t.startedMs, 0)) };
    }
    if (predecessor?.tools.length) {
      const end = predecessor.client.resultsReady;
      if (finite(end)) {
        const provider = copy.provider;
        const prepStart = provider?.preparation?.startMs;
        const prepReady = provider?.preparation?.readyMs;
        const fetchStarted = provider?.attempts[0]?.number === 1
          ? provider.startMs + provider.attempts[0].startedMs : undefined;
        const first = copy.client.firstOutput;
        const limit = first ?? copy.client.terminal;
        const boundaries = [end, predecessor.client.turnEnd, prepStart, prepReady, provider?.startMs, fetchStarted, limit];
        const intervals = [];
        if (finite(limit)) for (let i = 1; i < boundaries.length; i++) {
          const [left, right] = [boundaries[i - 1], boundaries[i]];
          if (finite(left) && finite(right) && left >= end && right <= limit && right >= left) intervals.push([left, right]);
        }
        copy.continuation = {
          fromResponse: predecessor.response,
          totalMs: from(limit, end),
          firstOutputObserved: finite(first),
          postResultMs: from(predecessor.client.turnEnd, end),
          beforePreparationMs: from(prepStart, predecessor.client.turnEnd),
          providerToFetchMs: from(fetchStarted, provider?.startMs),
          fetchToBoundaryMs: from(limit, fetchStarted),
          unattributedMs: from(from(limit, end), intervalUnion(intervals)),
          compactionMs: from(predecessor.client.compactionEnd, predecessor.client.compactionStart),
          gateMs: ms(predecessor.continuationGateMs),
        };
      }
    }
    return copy;
  }

  function seal(boundary) {
    if (!active) return;
    mark("terminal");
    active.boundary = boundary;
    active.outcome ??= "unobserved";
    const record = snapshot(active, previous);
    recorder.record(record);
    lastPredecessor = previous;
    last = record;
    previous = record;
    active = undefined;
    tools.clear();
    calls.clear();
  }

  return {
    agentStart() {
      cycle ??= { id: randomBytes(16).toString("hex"), start: now(), sequence: 0 };
      if (active) mark("nextAgentStart");
    },
    request(payload) {
      seal("next_request");
      beginResponse();
      active.providerLive = payload?.[PROVIDER];
      mark("payloadHook");
    },
    headers() { mark("headersHook"); },
    update(event) {
      if (!active) return;
      const type = event?.type;
      const id = event?.partial?.responseId;
      if (!active.liveResponseDigest && typeof id === "string" && id.length > 0 && id.length <= 256) {
        active.liveResponseDigest = createHash("sha256").update(id).digest("hex");
      }
      if (type !== "done" && type !== "error" && event?.partial?.usage?.output > 0) mark("firstOutput");
      if (["thinking_delta", "text_delta", "toolcall_delta"].includes(type) && typeof event.delta === "string" && event.delta.length) {
        mark("firstOutput");
        mark("firstRenderableOutput");
      }
      if (!["toolcall_start", "toolcall_end"].includes(type) || !Number.isSafeInteger(event.contentIndex)) return;
      let call = calls.get(event.contentIndex);
      if (!call && active.arguments.length < LIMIT) {
        call = { index: event.contentIndex };
        active.arguments.push(call);
        calls.set(event.contentIndex, call);
      }
      if (!call) { if (type === "toolcall_start") active.omittedArguments++; return; }
      call[type === "toolcall_start" ? "startedMs" : "parsedMs"] ??= elapsed();
    },
    messageEnd(message) {
      if (!active && cycle && message?.role === "assistant" && message[PROVIDER]) beginResponse();
      if (!active) return;
      if (message?.role === "assistant") {
        mark("assistantReady");
        active.outcome = OUTCOMES.has(message.stopReason) ? message.stopReason : "unobserved";
        active.provider = providerRecord(message[PROVIDER], cycle.start);
        active.usage = numeric(message.usage, ["input", "output", "reasoning", "cacheRead"]);
      }
      if (message?.role === "toolResult") {
        const tool = tools.get(message.toolCallId);
        if (tool) tool.messageHookMs ??= elapsed();
        mark("firstResultMessage");
        active.client.lastResultMessage = elapsed();
      }
    },
    toolStart(event) {
      if (!active || tools.has(event.toolCallId)) return;
      if (active.tools.length >= LIMIT) { active.omittedTools++; return; }
      const tool = { ordinal: active.tools.length + 1, name: lookupName(event.toolName), startedMs: elapsed() };
      tools.set(event.toolCallId, tool);
      active.tools.push(tool);
    },
    toolEnd(event) {
      if (!active) return;
      const tool = tools.get(event.toolCallId);
      if (tool && tool.readyMs === undefined) {
        const phases = event.result?.[TOOL];
        const archive = event.result?.details?.[ARCHIVE];
        Object.assign(tool, { readyMs: elapsed(), result: resultSize(event.result?.content), phases: numeric(phases, TOOL_PHASES),
          outcome: TOOL_OUTCOMES.has(phases?.outcome) ? phases.outcome : event.isError ? "error" : "success",
          dispatch: event.result?.[DISPATCH],
          archive: archive && numeric(archive, ["readFullResultMs", "inspectMs", "writeArchiveMs", "summaryMs", "archivedBytes"]) });
      }
      active.client.resultsReady = elapsed();
    },
    turnEnd(event) {
      if (!active) return;
      mark("turnEnd");
      active.assistantPersistenceMs = ms(event.message?.[PERSIST]);
      for (const message of event.toolResults ?? []) {
        const tool = tools.get(message.toolCallId);
        if (tool) tool.persistenceMs = ms(message[PERSIST]);
      }
      // The gate can run after this callback. Read only its process-local
      // timing cell when publishing the record, never retain the message.
      active.turnGate = event.message?.[TURN];
    },
    compactionStart() { mark("compactionStart"); },
    compactionEnd() { mark("compactionEnd"); },
    agentEnd() { mark("agentEnd"); },
    finish(boundary) {
      if (!active && cycle && cycle.sequence === 0 && boundary === "agent_settled") beginResponse();
      seal(boundary);
      cycle = previous = undefined;
    },
    getReport() {
      return { current: active ? snapshot(active, previous) : last, previous: active ? previous : lastPredecessor,
        path: recorder.path, health: recorder.health() };
    },
    async close() { this.finish("shutdown"); await recorder.flush(); },
    reset(boundary) { this.finish(boundary); last = lastPredecessor = undefined; },
  };
}

const duration = (value) => finite(value) ? value.toFixed(1) + " ms" : "not observed";

export function toolCycleLines({ current, previous, path, health }) {
  if (!current) return [];
  const lines = ["Tool-cycle trace " + current.cycle_id.slice(0, 12) + " · response " + current.response];
  const write = (label, value) => { if (finite(value)) lines.push(label + " · " + duration(value)); };
  const batch = (current.tools.length ? current : previous);
  if (batch?.tools.length) {
    write("Assistant ready → tool dispatch", from(batch.tools[0].startedMs, batch.client.assistantReady));
    write("Tool batch wall time", batch.toolBatch?.wallMs);
    write("Tool intervals covered (parallel overlap counted once)", batch.toolBatch?.coveredMs);
    for (const tool of batch.tools) {
      lines.push("Tool " + tool.ordinal + " · " + tool.name + " · " + (tool.outcome ?? "in progress") + " · " +
        duration(tool.phases?.totalMs ?? from(tool.readyMs, tool.startedMs)));
      for (const [key, label] of Object.entries({ prepareMs: "Preparation", validationMs: "Argument validation",
        beforeHookMs: "Tool policy hooks", dispatchWaitMs: "Dispatch wait", executeMs: "Execution",
        updatesDrainMs: "Progress update drain", resultHooksMs: "Result hooks and normalization" })) write("  " + label, tool.phases?.[key]);
      write("  Archive write and verification", tool.archive?.writeArchiveMs);
      write("  Full result load", tool.archive?.readFullResultMs);
      write("  Result inspection", tool.archive?.inspectMs);
      write("  Condensed summary assembly", tool.archive?.summaryMs);
      write("  End-event extension hooks", tool.dispatch?.extensionMs);
      write("  Synchronous subscribers and tool-card preparation", tool.dispatch?.subscriberMs);
      write("  Session persistence", tool.persistenceMs);
      if (tool.result) lines.push("  Result · " + tool.result.textBytes.toLocaleString("en-GB") + " text bytes · " + tool.result.images + " images");
    }
  }
  const { continuation, provider, client } = current;
  write("Tool batch ready → next first output", continuation?.firstOutputObserved ? continuation.totalMs : undefined);
  write("Result publication and turn bookkeeping", continuation?.postResultMs);
  write("Turn end → context preparation", continuation?.beforePreparationMs);
  write("Compaction (within continuation wait)", continuation?.compactionMs);
  write("Continuation gate (within continuation wait)", continuation?.gateMs);
  write("Provider start → first HTTP attempt", continuation?.providerToFetchMs);
  write("First HTTP attempt → client boundary (including retries)", continuation?.fetchToBoundaryMs);
  write("Tool-to-output time lacking a client boundary", continuation?.unattributedMs);
  if (continuation && !continuation.firstOutputObserved && finite(continuation.totalMs)) {
    write("Tool batch ready → boundary without output", continuation.totalMs);
  }
  if (provider) {
    const p = provider.points;
    write("Context transform", provider.preparation.transformMs);
    write("Agent messages → model messages", provider.preparation.convertMs);
    write("Provider authentication resolution", provider.preparation.authMs);
    write("Context ready → provider adapter", from(provider.startMs, provider.preparation.readyMs));
    write("Initial prompt lineage observation", p.lineageContext);
    write("Provider payload construction", from(p.conversionEnd, p.conversionStart));
    write("Converted prompt lineage observation", from(p.payloadHooksStart, p.conversionEnd));
    write("Payload extension hooks", from(p.payloadHooksEnd, p.payloadHooksStart));
    write("SDK input lineage observation", from(p.sdkDispatch, p.wireObservationStart));
    write("SDK request serialization and wire observation", from(provider.attempts[0]?.startedMs, p.sdkDispatch));
    for (const attempt of provider.attempts) {
      const identity = attempt.idSha256 ? " · backend join " + attempt.idSha256 : "";
      lines.push("HTTP attempt " + attempt.number + " · " + (attempt.status ?? attempt.failureCode ?? "no headers") +
        " · " + duration(attempt.headersMs ?? attempt.failedMs) + identity);
    }
    write("Response header hooks", from(p.responseHookEnd, p.responseHookStart));
    write("Provider start → first parsed SSE chunk", p.firstChunk);
    write("Provider start → first SSE content", p.firstContent);
    write("Provider start → Pi first renderable output", from(client.firstRenderableOutput, provider.startMs));
    write("Stream complete → response assembled", from(p.responseAssemblyEnd, p.streamReadEnd));
    write("Assistant message persistence", current.assistantPersistenceMs);
    write("Incremental tool argument parsing", provider.arguments.incrementalMs);
    write("Final tool argument parsing", provider.arguments.finalMs);
    if (finite(provider.arguments.rejected) && provider.arguments.rejected) lines.push("Rejected tool argument blocks · " + provider.arguments.rejected);
    if (provider.responseIdSha256) lines.push("Backend response join · " + provider.responseIdSha256);
  } else lines.push("Native provider timings · not observed yet");
  for (const call of (current.arguments.length ? current : previous)?.arguments ?? []) {
    write("Tool arguments stream window (block " + call.index + ")", from(call.parsedMs, call.startedMs));
  }
  lines.push("Response outcome · " + (current.outcome ?? "in progress"));
  if (current.omittedTools || current.omittedArguments) lines.push("Trace limit reached · additional tools or argument blocks omitted");
  lines.push("Recorder · " + health.written + " written · " + health.pending + " pending · " + health.dropped +
    " dropped · " + health.errors + " errors");
  lines.push(path);
  return lines;
}
