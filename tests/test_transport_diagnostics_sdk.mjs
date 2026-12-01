// Exercise the installed adapter and real session persistence with synthetic
// requests only. These tests never contact the model or read existing sessions.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createServer } from "node:http";
import { TRANSPORT_ERROR } from "../integrations/pi/qwen-transport-diagnostics.mjs";
import { TRANSPORT_ERROR_ENTRY } from "../integrations/pi/qwen-radiance-errors.mjs";

const root = process.env.QWEN_TEST_PI_ROOT ?? join(homedir(), ".local/share/qwen-r9700/pi/0.84.2/node_modules/@earendil-works");
const mod = (path) => import(pathToFileURL(join(root, path)));
const installed = { skip: !existsSync(join(root, "pi-ai/dist/api/openai-completions.js")), timeout: 20000 };
const model = { id: "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate", name: "Synthetic Radiance", provider: "qwen-r9700",
  api: "openai-completions", baseUrl: "http://fixture.invalid/v1", reasoning: true, input: ["text"],
  contextWindow: 253792, maxTokens: 32768, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const context = { messages: [{ role: "user", content: "SYNTHETIC_PRIVATE_REQUEST", timestamp: 1 }], systemPrompt: "Synthetic fixture." };
const fetchTimeout = async () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("SYNTHETIC_PRIVATE_ERROR"),
  { name: "ConnectTimeoutError", code: "UND_ERR_CONNECT_TIMEOUT" }) }); };

test("installed SDK timeout loses its cause but the provider preserves our safe record", installed, async () => {
  const { stream } = await mod("pi-ai/dist/api/openai-completions.js");
  const message = await stream(model, context, { apiKey: "SYNTHETIC_PRIVATE_KEY", fetch: fetchTimeout, maxRetries: 0 }).result();
  assert.equal(message.stopReason, "error");
  assert.match(message.errorMessage, /Request timed out/);
  assert.equal(message[TRANSPORT_ERROR].phase, "connect");
  assert.equal(message[TRANSPORT_ERROR].causes[1].code, "UND_ERR_CONNECT_TIMEOUT");
  assert.doesNotMatch(JSON.stringify(message[TRANSPORT_ERROR]), /SYNTHETIC_PRIVATE/);
  assert.doesNotMatch(JSON.stringify(message), /UND_ERR_CONNECT_TIMEOUT/);
});

test("real loopback refusal records the Undici socket cause without touching inference", installed, async () => {
  const { stream } = await mod("pi-ai/dist/api/openai-completions.js");
  const server = createServer();
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const port = server.address().port;
  await new Promise((done) => server.close(done));
  const message = await stream({ ...model, baseUrl: `http://127.0.0.1:${port}/v1` }, context,
    { apiKey: "synthetic", maxRetries: 0, timeoutMs: 1000 }).result();
  assert.equal(message.stopReason, "error");
  assert.ok(message[TRANSPORT_ERROR].causes.some((cause) => cause.code === "ECONNREFUSED"));
  assert.equal(message[TRANSPORT_ERROR].phase, "connect");
  assert.equal(message[TRANSPORT_ERROR].headers_ms, null);
});

test("response-stream socket failure preserves partial content and headers timing", installed, async () => {
  const { stream } = await mod("pi-ai/dist/api/openai-completions.js");
  const fetch = async () => new Response(new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode('data: {"choices":[{"index":0,"delta":{"content":"Synthetic partial"},"finish_reason":null}]}\n\n'));
    setTimeout(() => controller.error(new TypeError("terminated", { cause: Object.assign(new Error(), { code: "UND_ERR_SOCKET" }) })), 30);
  } }), { headers: { "Content-Type": "text/event-stream" } });
  const message = await stream(model, context, { apiKey: "synthetic", fetch, maxRetries: 0 }).result();
  assert.equal(message.stopReason, "error");
  assert.equal(message.content[0].text, "Synthetic partial");
  assert.equal(message[TRANSPORT_ERROR].phase, "stream");
  assert.equal(message[TRANSPORT_ERROR].http_status, 200);
  assert.ok(message[TRANSPORT_ERROR].headers_ms >= 0);
});

test("installed provider reconnects before submission without duplicating the model request", installed, async (t) => {
  const { stream } = await mod("pi-ai/dist/api/openai-completions.js");
  let received = 0, attempts = 0;
  const ids = [];
  const server = createServer((request, response) => {
    received++;
    assert.equal(request.headers["x-qwen-timing-id"], ids.at(-1));
    request.resume();
    request.on("end", () => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end('data: {"choices":[{"index":0,"delta":{"content":"Recovered once"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const fetch = async (...args) => {
    ids.push(new Headers(args[1].headers).get("x-qwen-timing-id"));
    if (++attempts === 1) return fetchTimeout();
    return globalThis.fetch(...args);
  };
  const result = await stream({ ...model, baseUrl: `http://127.0.0.1:${server.address().port}/v1` }, context,
    { apiKey: "synthetic", fetch, maxRetries: 0 }).result();
  assert.equal(result.stopReason, "stop");
  assert.equal(result.content[0].text, "Recovered once");
  assert.equal(received, 1);
  assert.equal(attempts, 2);
  assert.equal(result[TRANSPORT_ERROR], undefined);
  const timing = result[Symbol.for("qwen-r9700:tool-cycle-provider:v1")];
  assert.equal(timing.attemptCount, 2);
  assert.equal(new Set(ids).size, 2);
  for (const [index, id] of ids.entries()) {
    assert.match(id, /^[a-f0-9]{32}$/);
    assert.equal(timing.attempts[index].idSha256, createHash("sha256").update(id).digest("hex"));
  }
  assert.equal(timing.attempts[1].status, 200);
  assert.ok(timing.points.firstContent >= timing.points.responseHookEnd);
  assert.ok(timing.points.terminal >= timing.points.firstContent);
  assert.doesNotMatch(JSON.stringify(result), /attemptCount|firstContent|idSha256/);
});

test("throttled tool previews preserve all raw arguments and reject incomplete JSON", installed, async (t) => {
  const { stream } = await mod("pi-ai/dist/api/openai-completions.js");
  t.mock.method(performance, "now", () => 500);
  const argumentsText = JSON.stringify({ text: "synthetic".repeat(700) });
  for (const complete of [true, false]) {
    const json = complete ? argumentsText : argumentsText.slice(0, -1);
    const fragments = json.match(/.{1,256}/g);
    const frames = fragments.map((part, index) => ({
      id: "chatcmpl-argument-preview",
      choices: [{ index: 0, finish_reason: index === fragments.length - 1 ? "tool_calls" : null,
        delta: { tool_calls: [{ index: 0, id: "fixture-call", type: "function",
          function: { name: "fixture_tool", arguments: part } }] } }],
    }));
    const response = frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n";
    const result = stream(model, context, { apiKey: "synthetic", maxRetries: 0,
      fetch: async () => new Response(response, { headers: { "Content-Type": "text/event-stream" } }) });
    const rawDeltas = [];
    for await (const event of result) {
      if (event.type === "toolcall_delta") rawDeltas.push(event.delta);
    }
    const message = await result.result();
    const parseTiming = message[Symbol.for("qwen-r9700:tool-cycle-provider:v1")].arguments;
    assert.equal(rawDeltas.join(""), json);
    assert.ok(parseTiming.incrementalCount < fragments.length);
    assert.equal(message.stopReason, complete ? "toolUse" : "error");
    if (complete) assert.deepEqual(message.content[0].arguments, JSON.parse(argumentsText));
  }
});

test("buffered tool arguments update the live preview without changing the final call", installed, async () => {
  const { stream } = await mod("pi-ai/dist/api/openai-completions.js");
  const previewKey = Symbol.for("qwen-r9700:tool-argument-previews:v1");
  const name = "manage_task_plan";
  const id = "fixture-composite-call";
  const header = '{"action":"revise"';
  const final = { action: "revise", steps: [{ title: "confirmed step" }] };
  const closed = ',"steps":[{"title":"confirmed step"}]}';
  const partial = '{"action":"revise","steps":[{"title":"draft';
  const provisional = '{"action":"revise","steps":[{"title":"draft only"}]}';

  for (const complete of [true, false]) {
    const responseId = `chatcmpl-buffered-preview-${complete}`;
    const chunk = (delta, completion_tokens, previews, finish_reason = null) => ({
      id: responseId, choices: [{ index: 0, delta, finish_reason }],
      usage: { prompt_tokens: 50, completion_tokens, total_tokens: 50 + completion_tokens,
        ...(previews ? { qwen_tool_argument_previews: previews } : {}) },
    });
    const call = (argumentsText) => ({ tool_calls: [{ index: 0, id, type: "function",
      function: { name, arguments: argumentsText } }] });
    const frames = [
      chunk(call(header), 10),
      chunk({}, 12, [{ index: 0, name: "another_tool", text: "mismatched preview" }]),
      chunk({}, 15, [{ index: 0, name, text: partial }]),
      chunk({}, 19, [{ index: 0, name, text: provisional }]),
      chunk(call(complete ? closed : closed.slice(0, -1)), 23, [{ index: 0, name, text: "" }]),
      chunk({}, 23, undefined, "tool_calls"),
    ];
    const response = frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n";
    const result = stream(model, context, { apiKey: "synthetic", maxRetries: 0,
      fetch: async () => new Response(response, { headers: { "Content-Type": "text/event-stream" } }) });
    const previews = [], rawDeltas = [];
    for await (const event of result) {
      if (event[previewKey]) previews.push(...event[previewKey]);
      if (event.type === "toolcall_delta") rawDeltas.push(event.delta);
    }
    assert.deepEqual(previews, [partial, provisional, ""].map(text => ({ id, name, text })));
    assert.equal(rawDeltas.join(""), header + (complete ? closed : closed.slice(0, -1)));
    const message = await result.result();
    assert.equal(message.stopReason, complete ? "toolUse" : "error");
    assert.doesNotMatch(JSON.stringify(message), /draft only|mismatched preview/);
    if (complete) assert.deepEqual(message.content[0].arguments, final);
  }
});

test("the installed SDK reads per-tool prefill from final SSE usage", installed, async () => {
  const { stream } = await mod("pi-ai/dist/api/openai-completions.js");
  const ids = ["fixture-first", "fixture-second"];
  const name = "fixture_tool";
  const messages = [...context.messages, {
    role: "assistant", api: model.api, provider: model.provider, model: model.id, stopReason: "toolUse",
    content: ids.map((id) => ({ type: "toolCall", id, name, arguments: {} })), timestamp: 2,
  }, ...ids.map((toolCallId) => ({ role: "toolResult", toolCallId, toolName: name, isError: false,
    content: [{ type: "text", text: "synthetic result" }], timestamp: 3 }))];
  const fetch = async (_url, init) => {
    assert.deepEqual(JSON.parse(init.body).messages.slice(-2).map((m) => m.tool_call_id), ids);
    const id = "chatcmpl-tool-prefill";
    const frames = [
      { id, choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] },
      { id, choices: [], usage: { prompt_tokens: 1030, completion_tokens: 1, total_tokens: 1031,
        prompt_tokens_details: { cached_tokens: 1000 }, qwen_tool_prefill: { total_tokens: 30, shared_tokens: 3,
          tools: [{ tool_call_id: ids[1], tokens: 7 }, { tool_call_id: ids[0], tokens: 20 }] } } },
    ];
    return new Response(frames.map((frame) => "data: " + JSON.stringify(frame) + "\n\n").join("") + "data: [DONE]\n\n",
      { headers: { "Content-Type": "text/event-stream" } });
  };
  const result = await stream(model, { ...context, messages }, { apiKey: "synthetic", fetch, maxRetries: 0 }).result();
  assert.equal(result.stopReason, "stop");
  assert.deepEqual(result[Symbol.for("qwen-r9700:tool-prefill:v1")], { toolCallIds: ids, tokens: 30,
    sharedTokens: 3, toolTokens: [{ toolCallId: ids[0], tokens: 20 }, { toolCallId: ids[1], tokens: 7 }] });
  assert.doesNotMatch(JSON.stringify(result), /qwen_tool_prefill|toolTokens|sharedTokens/);
});

test("Pi updates tool cards and reasoning footers while streaming and persists final timings", installed, async (t) => {
  const { createAgentSession } = await mod("pi-coding-agent/dist/core/sdk.js");
  const { SettingsManager } = await mod("pi-coding-agent/dist/core/settings-manager.js");
  const { SessionManager } = await mod("pi-coding-agent/dist/core/session-manager.js");
  const { DefaultResourceLoader } = await mod("pi-coding-agent/dist/core/resource-loader.js");
  const { InteractiveMode } = await mod("pi-coding-agent/dist/modes/interactive/interactive-mode.js");
  const { stream } = await mod("pi-ai/dist/api/openai-completions.js");
  const directory = await mkdtemp(join(tmpdir(), "tool-cycle-sdk-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const extension = join(directory, "trace.mjs");
  const logs = join(directory, "numeric");
  await writeFile(extension, [
    'import install from ' + JSON.stringify(resolve("integrations/pi/qwen-progress.mjs")) + ';',
    'import { createToolCycleTiming } from ' + JSON.stringify(resolve("integrations/pi/qwen-tool-cycle-timing.mjs")) + ';',
    'import { createToolCycleRecorder } from ' + JSON.stringify(resolve("integrations/pi/qwen-tool-cycle-recorder.mjs")) + ';',
    'export default function (pi) {',
    '  const recorder = createToolCycleRecorder({ directory: ' + JSON.stringify(logs) + ' });',
    '  const timing = createToolCycleTiming({ recorder, registeredToolNames: () => ["fixture_tool"] });',
    '  install(pi, { scheduler: { read: () => ({ available: false }) }, cycleTiming: timing });',
    '  pi.registerTool({ name: "fixture_tool", label: "Fixture", description: "Synthetic test tool",',
    '    parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },',
    '    execute: async () => ({ content: [{ type: "text", text: "SYNTHETIC_PRIVATE_TOOL_RESULT" }], details: {} }) });',
    '}',
  ].join("\n"));
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }, { projectTrusted: true });
  const resourceLoader = new DefaultResourceLoader({ cwd: directory, agentDir: directory, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    additionalExtensionPaths: [resolve("integrations/pi/qwen-response-metrics.mjs"), extension], systemPrompt: "Synthetic tool cycle fixture." });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const localModel = { ...model, baseUrl: "http://127.0.0.1:1/v1" };
  const nonces = [];
  const ids = ["synthetic-tool-call-0", "synthetic-tool-call-1"];
  const fetch = async (_url, init) => {
    assert.doesNotMatch(init.body, /qwenResponseMetrics|qwen_generated_blocks/);
    nonces.push(new Headers(init.headers).get("x-qwen-timing-id"));
    const id = "chatcmpl-synthetic-" + nonces.length;
    const chunk = (delta, finish_reason = null) => ({ id, choices: [{ index: 0, delta, finish_reason }] });
    const frames = nonces.length === 1 ? [chunk({ reasoning_content: "SYNTHETIC_PRIVATE_PRE_TOOL_REASONING" }),
      { ...chunk({ tool_calls: ids.map((id, index) => ({ index, id, type: "function",
        function: { name: "fixture_tool", arguments: '{"query":"SYNTHETIC_PRIVATE_TOOL_ARGUMENT"}' } })) }, "tool_calls"),
        usage: { prompt_tokens: 100000, completion_tokens: 43, total_tokens: 100043,
          qwen_generated_blocks: [{ kind: "reasoning", tokens: 12 }] } }] : [
      { ...chunk({ role: "assistant", content: "" }), usage: {
        prompt_tokens: 100600, completion_tokens: 0, total_tokens: 100600,
        prompt_tokens_details: { cached_tokens: 100000 }, qwen_tool_prefill: { total_tokens: 600, shared_tokens: 25,
          tools: [{ tool_call_id: ids[0], tokens: 100 }, { tool_call_id: ids[1], tokens: 475 }] },
      } },
      chunk({ reasoning_content: "SYNTHETIC_PRIVATE_REASONING" }),
      { ...chunk({ content: "SYNTHETIC_PRIVATE_ANSWER" }),
        usage: { prompt_tokens: 100600, completion_tokens: 32, total_tokens: 100632,
          qwen_generated_blocks: [{ kind: "reasoning", tokens: 15 }] } },
      { ...chunk({}, "stop"),
        usage: { prompt_tokens: 100600, completion_tokens: 61, total_tokens: 100661,
          qwen_generated_blocks: [{ kind: "reasoning", tokens: 15 }, { kind: "text", tokens: 24 }] } },
    ];
    return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n",
      { headers: { "Content-Type": "text/event-stream" } });
  };
  const modelRuntime = { getModel: () => localModel, getAvailableSnapshot: () => [localModel], hasConfiguredAuth: () => true,
    isUsingOAuth: () => false, getAuth: async () => ({ auth: { apiKey: "synthetic" }, env: {} }),
    streamSimple: (m, context, options) => stream(m, context, { ...options, apiKey: "synthetic", fetch, maxRetries: 0 }) };
  const sessionManager = SessionManager.create(directory, join(directory, "sessions"));
  const { session } = await createAgentSession({ cwd: directory, agentDir: directory, model: localModel, modelRuntime,
    resourceLoader, sessionManager, settingsManager, tools: ["fixture_tool"] });
  t.after(() => session.dispose());
  await session.bindExtensions({ uiContext: { notify: () => {} } });
  const updatedCards = [];
  const generatedToolCalls = [];
  let cardsAtReasoningStart;
  let metricsAtAnswerStart;
  let reasoningMetricsWhileAnswerStreams;
  const live = { sessionManager, observedToolPrefills: new WeakSet(), toolResultCards: new WeakMap() };
  session.subscribe((event) => {
    const update = event.assistantMessageEvent;
    if (update?.type === "toolcall_end") {
      const id = event.message.content[update.contentIndex].id;
      generatedToolCalls.push(event.message.qwenResponseMetrics?.toolCalls?.find(call => call.id === id));
    }
    if (event.type === "message_end" && event.message.role === "toolResult") {
      const id = event.message.toolCallId;
      live.toolResultCards.set(event.message, {
        setPrefilledTokens: (tokens, batchSize, sharedTokens) => { updatedCards.push({ id, tokens, batchSize, sharedTokens }); },
      });
    }
    if (event.assistantMessageEvent?.type === "thinking_start") cardsAtReasoningStart = updatedCards.slice();
    if (event.assistantMessageEvent?.type === "text_start") metricsAtAnswerStart = event.message.qwenResponseMetrics;
    const blockCounts = update?.[Symbol.for("qwen-r9700:generated-block-tokens:v1")];
    if (metricsAtAnswerStart && blockCounts?.reasoning === 15 && blockCounts.text === undefined) {
      reasoningMetricsWhileAnswerStreams = event.message.qwenResponseMetrics?.blocks[0];
    }
    if (event.type === "message_update" || event.type === "message_end") {
      InteractiveMode.prototype.applyToolPrefill.call(live, event.assistantMessageEvent?.partial ?? event.message);
    }
  });
  await session.prompt("SYNTHETIC_PRIVATE_PROMPT");
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  assert.equal(nonces.length, 2);
  const [file] = await readdir(logs);
  const persisted = await readFile(join(logs, file), "utf8");
  const [toolTurn, continuation] = persisted.trim().split("\n").map(JSON.parse);
  assert.equal(toolTurn.outcome, "toolUse");
  assert.equal(toolTurn.tools[0].name, "fixture_tool");
  assert.equal(toolTurn.tools[0].outcome, "success");
  for (const duration of [toolTurn.tools[0].phases.executeMs, toolTurn.tools[0].persistenceMs,
    toolTurn.tools[0].dispatch.extensionMs, toolTurn.continuationGateMs, continuation.provider.preparation.transformMs]) {
    assert.ok(Number.isFinite(duration) && duration >= 0);
  }
  assert.ok(toolTurn.provider.arguments.finalCount > 0);
  assert.equal(continuation.cycle_id, toolTurn.cycle_id);
  assert.equal(continuation.previous_response, toolTurn.response);
  assert.equal(continuation.continuation.firstOutputObserved, true);
  assert.equal(continuation.provider.attempts[0].idSha256, createHash("sha256").update(nonces[1]).digest("hex"));
  assert.doesNotMatch(persisted, /SYNTHETIC_PRIVATE|synthetic-tool-call|chatcmpl-synthetic/);
  const reopened = SessionManager.open(sessionManager.getSessionFile());
  const entries = reopened.getBranch();
  const toolResults = entries.filter((entry) => entry.type === "message" && entry.message.role === "toolResult");
  const assistant = entries.filter((entry) => entry.type === "message" && entry.message.role === "assistant");
  assert.equal(assistant.length, 2);
  assert.deepEqual(assistant[0].message.qwenResponseMetrics.blocks.map(row => row.index), [0]);
  assert.equal(assistant[0].message.qwenResponseMetrics.total, undefined);
  const toolCalls = assistant[0].message.qwenResponseMetrics.toolCalls;
  assert.deepEqual(toolCalls, generatedToolCalls, "tool call generation metrics are available at the live boundary and survive reload");
  assert.deepEqual(toolCalls.map(call => call.id), ids);
  assert.ok(toolCalls.every(call => call.elapsedMs >= 0 && Number.isSafeInteger(call.tokens) && call.tokens > 0));
  assert.equal(metricsAtAnswerStart?.blocks.length, 1);
  assert.equal(metricsAtAnswerStart.blocks[0].index, 0);
  assert.equal(reasoningMetricsWhileAnswerStreams?.tokens, 15);
  assert.equal(reasoningMetricsWhileAnswerStreams?.exact, true);
  assert.equal(assistant[0].message.qwenResponseMetrics.blocks[0].tokens, 12);
  const final = assistant[1].message.qwenResponseMetrics;
  assert.deepEqual(final.blocks.map(row => [row.index, row.tokens, row.exact]), [
    [0, 15, true],
    [1, 24, true],
  ]);
  assert.equal(final.total.tokens, 104);
  assert.equal(final.total.estimated, undefined);
  assert.equal(final.total.prefilledTokens, 600, "saved turn includes both results and their shared tokens once");
  assert.equal(final.total.prefillEstimated, undefined);
  assert.ok(final.total.elapsedMs >= final.blocks[0].elapsedMs + final.blocks[1].elapsedMs);
  assert.equal(toolResults.length, 2);
  assert.equal(toolResults.at(-1).message.toolCallId, ids[1]);
  assert.deepEqual(updatedCards, [
    { id: ids[0], tokens: 100, batchSize: 1, sharedTokens: undefined },
    { id: ids[1], tokens: 475, batchSize: 1, sharedTokens: 25 },
  ]);
  assert.deepEqual(cardsAtReasoningStart, updatedCards);
  assert.deepEqual(entries.filter((entry) => entry.qwenToolPrefill).map((entry) => entry.qwenToolPrefill), [
    { toolResultEntryId: toolResults.at(-1).id, tokens: 600, batchSize: 2, sharedTokens: 25, toolTokens: [
      { toolCallId: ids[0], tokens: 100, toolResultEntryId: toolResults[0].id },
      { toolCallId: ids[1], tokens: 475, toolResultEntryId: toolResults[1].id },
    ] },
  ]);
  assert.doesNotMatch(JSON.stringify(reopened.buildSessionContext().messages), /qwenToolPrefill|toolResultEntryId/);
  InteractiveMode.prototype.renderSessionEntries.call({
    sessionManager: reopened,
    renderSessionItems(_messages, _options, prefillByResult) {
      assert.equal(prefillByResult.get(toolResults[0].message)?.tokens, 100);
      assert.equal(prefillByResult.get(toolResults[1].message)?.tokens, 475);
      assert.equal(prefillByResult.get(toolResults[1].message)?.sharedTokens, 25);
    },
  }, reopened.buildContextEntries());
});

test("transport report survives session persistence and expands outside model context", installed, async (t) => {
  const { createAgentSession } = await mod("pi-coding-agent/dist/core/sdk.js");
  const { SettingsManager } = await mod("pi-coding-agent/dist/core/settings-manager.js");
  const { SessionManager } = await mod("pi-coding-agent/dist/core/session-manager.js");
  const { DefaultResourceLoader } = await mod("pi-coding-agent/dist/core/resource-loader.js");
  const { CustomEntryComponent } = await mod("pi-coding-agent/dist/modes/interactive/components/custom-entry.js");
  const { initTheme } = await mod("pi-coding-agent/dist/modes/interactive/theme/theme.js");
  const { stream } = await mod("pi-ai/dist/api/openai-completions.js");
  initTheme("dark", false);
  const directory = await mkdtemp(join(tmpdir(), "transport-errors-sdk-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const extension = join(directory, "errors.ts");
  const backendEvidence = { schema: "urn:qwen-r9700:backend-error:v1", status: "unavailable", incident: null,
    backend: { ready: true, running: true }, diagnosis: { kind: "host_restarted",
      summary: "AI host restarted during this request. Boot reported a fatal CPU error on CPU 9.",
      recovery: "Check /backend status, then restart Pi to recreate its connection." } };
  await writeFile(extension, `import { Text } from "@earendil-works/pi-tui";
import { installRadianceErrors } from ${JSON.stringify(resolve("integrations/pi/qwen-radiance-errors.mjs"))};
export default function (pi) { installRadianceErrors(pi, { Text, probe: async () => (${JSON.stringify(backendEvidence)}) }); }
`);
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }, { projectTrusted: true });
  const resourceLoader = new DefaultResourceLoader({ cwd: directory, agentDir: directory, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    additionalExtensionPaths: [extension], systemPrompt: "Synthetic connection failure fixture." });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const modelRuntime = { getModel: () => model, getAvailableSnapshot: () => [model], hasConfiguredAuth: () => true,
    isUsingOAuth: () => false, getAuth: async () => ({ auth: { apiKey: "synthetic" }, env: {} }),
    streamSimple: (m, context, options) => stream(m, context, { ...options, apiKey: "synthetic", fetch: fetchTimeout, maxRetries: 0 }) };
  const sessionManager = SessionManager.create(directory, join(directory, "sessions"));
  const { session } = await createAgentSession({ cwd: directory, agentDir: directory, model, modelRuntime,
    resourceLoader, sessionManager, settingsManager, tools: [] });
  t.after(() => session.dispose());
  const events = [];
  session.subscribe((event) => events.push(event));
  await session.bindExtensions({ uiContext: { notify: () => {} } });
  await session.prompt("Synthetic request.");
  const saved = (await readFile(sessionManager.getSessionFile(), "utf8")).trim().split("\n").map(JSON.parse);
  const entries = saved.filter((entry) => entry.type === "custom" && entry.customType === TRANSPORT_ERROR_ENTRY);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].data.causes[1].code, "UND_ERR_CONNECT_TIMEOUT");
  assert.doesNotMatch(JSON.stringify(saved), /SYNTHETIC_PRIVATE/);
  const reopened = SessionManager.open(sessionManager.getSessionFile());
  assert.doesNotMatch(JSON.stringify(reopened.buildSessionContext().messages), /UND_ERR_CONNECT_TIMEOUT|transport-error|fixture.invalid|fatal CPU error/);
  const errorIndex = events.findIndex((event) => event.type === "message_end" && event.message.role === "assistant");
  assert.ok(events.findIndex((event) => event.type === "entry_appended") > errorIndex);
  const renderer = resourceLoader.getExtensions().extensions.find((ext) => ext.entryRenderers?.has(TRANSPORT_ERROR_ENTRY)).entryRenderers.get(TRANSPORT_ERROR_ENTRY);
  const component = new CustomEntryComponent(entries[0], renderer);
  assert.match(component.render(100).join("\n"), /ctrl\+o to expand/);
  assert.match(component.render(100).join("\n"), /AI host restarted/);
  assert.match(component.render(100).join("\n"), /restart Pi/);
  component.setExpanded(true);
  assert.match(component.render(100).join("\n"), /Underlying cause chain/);
});
