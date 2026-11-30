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

test("Pi persists a complete tool continuation through the real extension and provider paths", installed, async (t) => {
  const { createAgentSession } = await mod("pi-coding-agent/dist/core/sdk.js");
  const { SettingsManager } = await mod("pi-coding-agent/dist/core/settings-manager.js");
  const { SessionManager } = await mod("pi-coding-agent/dist/core/session-manager.js");
  const { DefaultResourceLoader } = await mod("pi-coding-agent/dist/core/resource-loader.js");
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
    additionalExtensionPaths: [extension], systemPrompt: "Synthetic tool cycle fixture." });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const localModel = { ...model, baseUrl: "http://127.0.0.1:1/v1" };
  const nonces = [];
  const fetch = async (_url, init) => {
    nonces.push(new Headers(init.headers).get("x-qwen-timing-id"));
    const first = nonces.length === 1;
    const delta = first ? { tool_calls: [0, 1].map((index) => ({ index, id: "synthetic-tool-call-" + index, type: "function",
      function: { name: "fixture_tool", arguments: '{"query":"SYNTHETIC_PRIVATE_TOOL_ARGUMENT"}' } })) }
      : { content: "SYNTHETIC_PRIVATE_ANSWER" };
    const chunk = { id: "chatcmpl-synthetic-" + nonces.length,
      choices: [{ index: 0, delta, finish_reason: first ? "tool_calls" : "stop" }] };
    return new Response("data: " + JSON.stringify(chunk) + "\n\n" + "data: [DONE]\n\n",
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
