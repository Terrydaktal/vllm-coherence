import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { CacheReusePreview, prepareCacheReusePreviewRequest } from "../integrations/pi/qwen-cache-reuse-preview.mjs";
import { createCacheReuseStatus, setCacheReusePreviewProvider } from "../integrations/pi/qwen-cache-preview-status.mjs";
import { THINKING_PURGE_ENTRY } from "../integrations/pi/qwen-context-policy.mjs";
import { TASK_PLAN_CONTEXT, TASK_PLAN_ENTRY } from "../integrations/pi/qwen-task-plan.mjs";
import { TOOL_OUTPUT_GUIDANCE } from "../integrations/pi/qwen-tool-output-condense.mjs";

const tick = () => new Promise((resolve) => setImmediate(resolve));
const original = { cacheRevision: "cache-a", requestRevision: "prompt-a", request: {} };

test("footer rechecks saved context and cache revisions while ignoring unsent edits", async (t) => {
  const originalBridge = process.env.QWEN_RADIANCE_BRIDGE_URL;
  process.env.QWEN_RADIANCE_BRIDGE_URL = "http://127.0.0.1:18080/qwen-radiance/control";
  setCacheReusePreviewProvider({});
  t.after(() => {
    if (originalBridge === undefined) delete process.env.QWEN_RADIANCE_BRIDGE_URL;
    else process.env.QWEN_RADIANCE_BRIDGE_URL = originalBridge;
    setCacheReusePreviewProvider(undefined);
  });
  const calls = [];
  let now = 0;
  const render = createCacheReuseStatus({ getThinkingLevel: () => "xhigh" }, () => {}, {
    check: (_pi, request, signal) => new Promise(resolve => calls.push({ request, signal, resolve })),
    now: () => now,
  });
  const state = { messages: [], tools: [], systemPrompt: "Synthetic system prompt" };
  let idle = true, leaf = "branch-a", editor = "", editorReads = 0;
  const ctx = {
    isIdle: () => idle, ui: { getEditorText: () => { editorReads++; return editor; } },
    sessionManager: { getLeafId: () => leaf },
    getCacheReusePreviewState: () => state,
  };
  assert.equal(render.read(ctx, "cache-a").state, "checking");
  await tick();
  calls[0].resolve({ matchedTokens: 25, totalTokens: 26 });
  await tick();
  const checked = render.read(ctx, "cache-a");
  assert.equal(checked.matchedTokens, 25);
  for (editor of ["a", "ab", "/compact", "", "!pwd"]) {
    assert.equal(render.read(ctx, "cache-a"), checked);
    await tick();
  }
  assert.equal(calls.length, 1);

  leaf = "branch-b";
  assert.equal(render.read(ctx, "cache-a").state, "checking");
  await tick();
  calls[1].resolve({ matchedTokens: 0, totalTokens: 26 });
  await tick();
  editor = "text after a confirmed miss";
  assert.equal(render.read(ctx, "cache-a").state, "cold");
  assert.equal(editorReads, 0);
  assert.equal(calls.length, 2);

  assert.equal(render.read(ctx, "cache-b").state, "unchecked");
  now += 2_000;
  assert.equal(render.read(ctx, "cache-b").state, "checking");
  await tick();
  idle = false;
  assert.equal(render.read(ctx, "cache-b"), undefined);
  assert.equal(calls[2].signal.aborted, true);
  calls[2].resolve({ matchedTokens: 25, totalTokens: 26 });
  await tick();
  idle = true;
  assert.equal(render.read(ctx, null).state, "unchecked");
});

test("short backend idle gaps between other chats' requests do not restart the reuse probe", async (t) => {
  const originalBridge = process.env.QWEN_RADIANCE_BRIDGE_URL;
  process.env.QWEN_RADIANCE_BRIDGE_URL = "http://127.0.0.1:18080/qwen-radiance/control";
  setCacheReusePreviewProvider({});
  t.after(() => {
    if (originalBridge === undefined) delete process.env.QWEN_RADIANCE_BRIDGE_URL;
    else process.env.QWEN_RADIANCE_BRIDGE_URL = originalBridge;
    setCacheReusePreviewProvider(undefined);
  });
  let now = 0, checks = 0;
  const changes = [];
  const render = createCacheReuseStatus({ getThinkingLevel: () => "xhigh" }, (state) => changes.push(state.state), {
    now: () => now,
    check: async () => { checks++; return { matchedTokens: 0, totalTokens: 26 }; },
  });
  const state = { messages: [], tools: [], systemPrompt: "" };
  const ctx = { isIdle: () => true, sessionManager: { getLeafId: () => "branch" },
    getCacheReusePreviewState: () => state };
  assert.equal(render.read(ctx, "idle-before").state, "checking");
  await tick();
  assert.equal(render.read(ctx, "idle-before").state, "cold");

  for (const gap of ["between-one-and-two", "between-two-and-three"]) {
    assert.equal(render.read(ctx, null).state, "unchecked");
    now += 100;
    assert.equal(render.read(ctx, gap).state, "unchecked");
    now += 1_999;
    assert.equal(render.read(ctx, gap).state, "unchecked");
    await tick();
  }
  assert.equal(checks, 1);
  assert.deepEqual(changes, ["checking", "cold", "unchecked"]);

  assert.equal(render.read(ctx, "idle-after").state, "unchecked");
  now += 2_000;
  assert.equal(render.read(ctx, "idle-after").state, "checking");
  await tick();
  assert.equal(render.read(ctx, "idle-after").state, "cold");
  assert.equal(checks, 2);
});

test("idle telemetry refreshes check a revision once and preserve backend counts", async () => {
  const changes = [];
  const calls = [];
  const preview = new CacheReusePreview({
    check: async (request, signal, revisions) => {
      calls.push({ request, signal, revisions });
      return { matchedTokens: 37_464, totalTokens: 37_502, diskRestorePending: true };
    },
    onChange: (value) => changes.push(value.state),
  });
  assert.deepEqual(preview.update(original), { state: "checking" });
  await tick();
  const matched = preview.read();
  assert.deepEqual(matched, {
    state: "matched", matchedTokens: 37_464, totalTokens: 37_502, diskRestorePending: true,
  });
  for (let i = 0; i < 20; i++) assert.equal(preview.update(original), matched);
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].request, original.request);
  assert.deepEqual(calls[0].revisions, { cacheRevision: "cache-a", requestRevision: "prompt-a" });
  assert.deepEqual(changes, ["checking", "matched"]);
});

test("cache changes invalidate the result immediately and discard superseded checks", async () => {
  const pending = [];
  const preview = new CacheReusePreview({
    check: (_, signal) => new Promise((resolve) => pending.push({ signal, resolve })),
  });
  preview.update(original);
  await tick();
  pending[0].resolve({ matchedTokens: 5, totalTokens: 14 });
  await tick();
  assert.equal(preview.read().state, "matched");

  assert.deepEqual(preview.update({ ...original, cacheRevision: "cache-b" }), { state: "checking" });
  await tick();
  preview.update(original);
  await tick();
  assert.equal(pending[1].signal.aborted, true);
  pending[2].resolve({ matchedTokens: 0, totalTokens: 14 });
  await tick();
  pending[1].resolve({ matchedTokens: 5, totalTokens: 14 });
  await tick();
  assert.deepEqual(preview.read(), { state: "cold", matchedTokens: 0, totalTokens: 14, diskRestorePending: false });
});

test("unavailable and malformed results stay unchecked until inputs or connection change", async () => {
  const counts = [{ matchedTokens: 15, totalTokens: 14 }, { matchedTokens: 0, totalTokens: 0 }, undefined];
  const preview = new CacheReusePreview({
    check: async () => {
      if (!counts.length) throw new Error("temporarily unavailable");
      return counts.shift();
    },
  });
  for (const requestRevision of ["a", "b", "c", "d"]) {
    preview.update({ ...original, requestRevision });
    await tick();
    assert.deepEqual(preview.read(), { state: "unchecked" });
    assert.equal(preview.update({ ...original, requestRevision }).state, "unchecked");
  }
  counts.push({ matchedTokens: 14, totalTokens: 14 });
  preview.reset();
  preview.update({ ...original, requestRevision: "d" });
  await tick();
  assert.equal(preview.read().state, "matched");
});

test("unavailable telemetry aborts the current check and hides old results", async () => {
  let pending;
  const preview = new CacheReusePreview({
    check: (_, signal) => new Promise((resolve) => { pending = { resolve, signal }; }),
  });
  preview.update(original);
  await tick();
  assert.deepEqual(preview.update({ ...original, cacheRevision: undefined }), { state: "unchecked" });
  assert.equal(pending.signal.aborted, true);
  pending.resolve({ matchedTokens: 0, totalTokens: 14 });
  await tick();
  assert.deepEqual(preview.read(), { state: "unchecked" });
});

function projectionFixture(t) {
  const id = "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate";
  const model = { id, provider: "qwen-r9700", api: "openai-completions", baseUrl: "http://127.0.0.1:8012/v1" };
  const abi = "a".repeat(64);
  const previousABI = process.env.QWEN_RADIANCE_CACHE_ABI;
  const previousFixed = process.env.QWEN_PI_FIXED_SLOT_RESUME;
  process.env.QWEN_RADIANCE_CACHE_ABI = abi;
  process.env.QWEN_PI_FIXED_SLOT_RESUME = "0";
  t.after(() => {
    if (previousABI === undefined) delete process.env.QWEN_RADIANCE_CACHE_ABI;
    else process.env.QWEN_RADIANCE_CACHE_ABI = previousABI;
    if (previousFixed === undefined) delete process.env.QWEN_PI_FIXED_SLOT_RESUME;
    else process.env.QWEN_PI_FIXED_SLOT_RESUME = previousFixed;
  });
  const assistant = { role: "assistant", content: [
    { type: "thinking", thinking: "old private reasoning" },
    { type: "toolCall", name: "grep", id: "call-a", arguments: { pattern: "exact" } },
  ], timestamp: 10 };
  const tool = { role: "toolResult", toolName: "grep", toolCallId: "call-a",
    content: [{ type: "text", text: "tool result" }], timestamp: 11 };
  const entries = [
    { id: "assistant-1", type: "message", message: assistant },
    { id: "tool-1", type: "message", message: tool },
    { id: "purge", type: "custom", customType: THINKING_PURGE_ENTRY,
      data: { version: 1, entryIds: ["assistant-1"], preserveFutureThinking: true } },
    { id: "plan", type: "custom", customType: TASK_PLAN_ENTRY, data: { version: 1, mode: "plan", plan: null } },
  ];
  const sessionManager = {
    getBranch: () => entries, buildContextEntries: () => entries, getEntries: () => entries,
    getSessionId: () => "synthetic", getSessionFile: () => "/synthetic/session.jsonl",
    getCwd: () => "/synthetic", getSessionName: () => "Synthetic cache reuse",
  };
  const ctx = { model, sessionManager };
  const pi = { getThinkingLevel: () => "xhigh" };
  const state = { messages: [assistant, tool], tools: [{ name: "search_file_contents" }], systemPrompt: "Synthetic system",
    hooks: {
      before_agent_start: ["/extensions/qwen-tool-output-condense.mjs", "/extensions/qwen-task-plan.ts"],
      context: ["/extensions/qwen-task-plan.ts", "/extensions/qwen-radiance-compaction.ts", "/extensions/qwen-tool-names.ts"],
      before_provider_request: ["/extensions/qwen-radiance-compaction.ts", "/extensions/qwen-radiance-cache.mjs"],
    } };
  const captured = [];
  const dependencies = {
    auth: { ok: true, apiKey: "synthetic" },
    convertToLlm: (messages) => messages,
    projectSimpleOpenAICompletions: (requestModel, context, options) => {
      captured.push({ requestModel, context, options });
      return { model: requestModel.id, messages: context.messages, max_tokens: 50,
        chat_template_kwargs: { preserve_reasoning: false } };
    },
  };
  return { model, abi, pi, ctx, state, captured, dependencies };
}

test("projection shares context, tool names, task plan, guidance, thinking, and cache identity", async (t) => {
  const { abi, pi, ctx, state, captured, dependencies } = projectionFixture(t);
  const payload = await prepareCacheReusePreviewRequest(pi, ctx, dependencies, undefined, state);
  assert.deepEqual(payload.messages[0].content, [
    { type: "toolCall", name: "search_file_contents", id: "call-a", arguments: { pattern: "exact" } },
  ]);
  assert.equal(payload.messages[1].toolName, "search_file_contents");
  assert.deepEqual(payload.messages[2].content, [{ type: "text", text: "x" }]);
  assert.equal(payload.messages[3].customType, "qwen-independent-tool-batching-v1");
  assert.match(payload.messages[3].content, /independent.*calls together/);
  assert.equal(payload.messages[4].customType, TASK_PLAN_CONTEXT);
  assert.match(payload.messages[4].content, /READ ONLY/);
  assert.equal(captured[0].context.systemPrompt, `Synthetic system\n\n${TOOL_OUTPUT_GUIDANCE}`);
  assert.equal(captured[0].context.tools, state.tools);
  assert.equal(captured[0].options.reasoning, "xhigh");
  assert.deepEqual(payload.chat_template_kwargs, { preserve_reasoning: true, preserve_thinking: true });
  assert.equal(payload.kv_transfer_params.qwen_snapshot_abi, abi);
  const { id, generation } = payload.kv_transfer_params.qwen_chat;
  assert.equal(payload.cache_salt, `qwen-chat-cache-v1:${id}:${generation}`);
  assert.equal(Object.hasOwn(payload, "max_tokens"), false);
  assert.equal(state.messages[0].content[0].thinking, "old private reasoning");
  assert.equal(state.messages[1].toolName, "grep");
});

test("projection declines unsupported or stale inputs", async (t) => {
  const { pi, ctx, state, dependencies, captured } = projectionFixture(t);
  assert.equal(await prepareCacheReusePreviewRequest(pi, ctx, dependencies), undefined);
  assert.equal(await prepareCacheReusePreviewRequest(pi, ctx, dependencies, AbortSignal.abort(), state), undefined);
  assert.equal(await prepareCacheReusePreviewRequest(pi, ctx, dependencies, undefined,
    { ...state, hooks: { ...state.hooks, context: ["/extensions/unknown.mjs"] } }), undefined);
  assert.equal(captured.length, 0);
});

const sdk = process.env.QWEN_TEST_PI_ROOT ?? join(homedir(), ".local/share/qwen-r9700/pi/0.84.2/node_modules/@earendil-works");
const compatModule = join(sdk, "pi-ai/dist/compat.js");
test("reopening after a readiness error uses earlier usage to decide whether to preview", {
  skip: !existsSync(join(sdk, "pi-coding-agent/dist/core/sdk.js")), timeout: 20000,
}, async (t) => {
  const mod = (name) => import(pathToFileURL(join(sdk, "pi-coding-agent/dist/core", name)));
  const [{ createAgentSession }, { SettingsManager }, { SessionManager }, { DefaultResourceLoader }] = await Promise.all([
    mod("sdk.js"), mod("settings-manager.js"), mod("session-manager.js"), mod("resource-loader.js"),
  ]);
  t.mock.method(globalThis, "fetch", () => assert.fail("preview validation must stay local"));
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  const model = { id: "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate", name: "Synthetic preview", provider: "qwen-r9700",
    api: "openai-completions", baseUrl: "http://fixture.invalid/v1", input: ["text"], reasoning: true,
    contextWindow: 327952, maxTokens: 32768, cost };
  const modelRuntime = { getModel: () => model, getAvailableSnapshot: () => [model], hasConfiguredAuth: () => true,
    isUsingOAuth: () => false, getAuth: async () => ({ auth: { apiKey: "synthetic" }, env: {} }),
    streamSimple: () => assert.fail("preview validation must not start inference") };
  const reserveTokens = 32768;
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: true, reserveTokens },
    retry: { enabled: false } }, { projectTrusted: true });
  const usage = (input, output) => ({ input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost });
  const assistant = { role: "assistant", api: model.api, provider: model.provider, model: model.id };
  const readiness = "Backend connection unavailable: waiting for the connection worker to verify readiness.";
  const cases = [
    { name: "a readiness error with room for the next prompt", previousTokens: 183501, error: readiness, admitted: true },
    { name: "the pending prompt exceeds the compaction threshold", previousTokens: model.contextWindow - reserveTokens,
      error: readiness, admitted: false },
    { name: "an actual context overflow", previousTokens: 183501, error: "The input exceeds the context window.", admitted: false },
  ];
  for (const { name, previousTokens, error, admitted } of cases) {
    await t.test(name, async (st) => {
      const directory = await mkdtemp(join(tmpdir(), "pi-cache-preview-reopen-"));
      st.after(() => rm(directory, { recursive: true, force: true }));
      const manager = SessionManager.create(directory, join(directory, "sessions"));
      const kept = manager.appendMessage({ role: "user", content: "Initial synthetic prompt.", timestamp: Date.now() - 1 });
      const checkpoint = manager.appendCompaction("Synthetic checkpoint.", kept, 300000);
      const responseTime = Date.parse(manager.getEntry(checkpoint).timestamp) + 1;
      manager.appendMessage({ ...assistant, timestamp: responseTime, stopReason: "stop", usage: usage(previousTokens - 10, 10),
        content: [{ type: "text", text: "Successful synthetic answer." }] });
      manager.appendMessage({ role: "user", content: "Pending synthetic prompt.", timestamp: responseTime + 1 });
      manager.appendMessage({ ...assistant, timestamp: responseTime + 2, stopReason: "error", errorMessage: error, usage: usage(0, 0), content: [] });
      const path = manager.getSessionFile();
      const resourceLoader = new DefaultResourceLoader({ cwd: directory, agentDir: directory, settingsManager,
        noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
        systemPrompt: "Synthetic cache-preview fixture." });
      await resourceLoader.reload();
      const { session } = await createAgentSession({ cwd: directory, agentDir: directory, model, modelRuntime,
        resourceLoader, sessionManager: SessionManager.open(path), settingsManager, tools: [] });
      st.after(() => session.dispose());
      await session.bindExtensions({ mode: "tui" });

      const ctx = session.extensionRunner.createContext();
      const reopened = ctx.getCacheReusePreviewState({}, false);
      assert.equal(reopened.messages.at(-1).errorMessage, error);
      const saved = await readFile(path);
      assert.equal(Boolean(ctx.getCacheReusePreviewState({}, true)), admitted);
      assert.deepEqual(await readFile(path), saved);
    });
  }
});

test("installed provider projection matches real OpenAI-compatible serialization", {
  skip: !existsSync(compatModule),
}, async (t) => {
  const { projectSimpleOpenAICompletions, streamSimpleOpenAICompletions } = await import(pathToFileURL(compatModule));
  if (!projectSimpleOpenAICompletions) {
    t.skip("installed Pi SDK has no cache projection patch");
    return;
  }
  const model = { id: "synthetic-cache-preview", provider: "synthetic", api: "openai-completions",
    baseUrl: "http://fixture.invalid/v1", maxTokens: 4096, contextWindow: 16384, reasoning: true, input: ["text"],
    compat: { thinkingFormat: "qwen-chat-template" } };
  const context = { systemPrompt: "Synthetic instructions", messages: [{ role: "user", content: "Test message", timestamp: 1 }],
    tools: [{ name: "lookup", description: "Lookup test data", parameters: { type: "object", properties: {} } }] };
  let body;
  const options = { apiKey: "synthetic", reasoning: "high", maxRetries: 0,
    fetch: async (_url, request) => {
      body = JSON.parse(request.body);
      return Response.json({ error: { message: "synthetic rejection" } }, { status: 400 });
    } };
  const projected = await projectSimpleOpenAICompletions(model, context, options);
  assert.equal(body, undefined);
  await streamSimpleOpenAICompletions(model, context, options).result();
  assert.deepEqual(body, JSON.parse(JSON.stringify(projected)));
});
