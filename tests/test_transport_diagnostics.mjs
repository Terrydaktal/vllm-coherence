import test from "node:test";
import assert from "node:assert/strict";
import { createTransportDiagnostics, transportCauses, transportDiagnosticLines } from "../integrations/pi/qwen-transport-diagnostics.mjs";

test("large tool argument previews are bounded independently for each tool", () => {
  const capture = createTransportDiagnostics();
  const first = { partialArgs: "a".repeat(2049) };
  const second = { partialArgs: first.partialArgs };
  assert.equal(capture.previewToolArguments(first, 1), true);
  assert.equal(capture.previewToolArguments(first, 99), false);
  assert.equal(capture.previewToolArguments(second, 99), true);
  assert.equal(capture.previewToolArguments(first, 101), true);
  assert.equal(capture.previewToolArguments({ partialArgs: "short" }, 102), true);
});

test("buffered argument previews are bounded, safe and scoped to announced calls", () => {
  const capture = createTransportDiagnostics();
  const key = Symbol.for("qwen-r9700:tool-argument-previews:v1");
  const output = { responseId: "response", content: [] };
  const block = { name: "manage_task_plan", id: "trusted-id", arguments: { action: "revise" } };
  const indexes = new Map([[1, block]]);
  const preview = (entries, override = {}) => capture.toolArgumentPreviewUpdate(output, {
    id: "response", choices: [{ index: 0, delta: {}, finish_reason: null }],
    usage: { qwen_tool_argument_previews: entries }, ...override,
  }, indexes);
  const entry = { index: 1, name: block.name,
    text: 'draft\u001b]0;title\u0007\n\u009b\u202e' };
  const receipt = preview([entry]);
  assert.equal(receipt.type, "usage_update");
  assert.deepEqual(receipt[key], [{ id: block.id, name: block.name, text: "draft\\u001b]0;title\\u0007\\u000a\\u009b\\u202e" }]);
  assert.ok(Object.isFrozen(receipt[key]) && Object.isFrozen(receipt[key][0]));
  assert.deepEqual(block.arguments, { action: "revise" });
  assert.equal(JSON.stringify(receipt), JSON.stringify({ type: "usage_update", partial: output }));
  assert.equal(preview([{ ...entry, text: "" }])[key][0].text, "");
  assert.equal(preview([{ ...entry, index: 0 }]), undefined);
  assert.equal(preview([{ ...entry, name: "bash" }]), undefined);
  assert.equal(preview([entry, entry]), undefined, "ambiguous duplicate indices are rejected");
  assert.equal(preview([entry], { id: "other-response" }), undefined);
  assert.equal(preview([entry], { choices: [] }), undefined);
  assert.equal(preview([entry], { choices: [{ index: 1 }] }), undefined);
  assert.equal(preview([entry], { choices: [{ index: 0, finish_reason: "tool_calls" }] }), undefined);
  assert.equal(preview([{ ...entry, text: "æ".repeat(513) }]), undefined);
  const bounded = preview([{ ...entry, text: "🙂".repeat(512) }])[key][0].text;
  assert.equal(Array.from(bounded).length, 512);
  const expanded = preview([{ ...entry, text: "\n".repeat(512) }])[key][0].text;
  assert.equal(expanded.length, 512);
  assert.ok(expanded.endsWith("…"));
  assert.doesNotMatch(expanded, /[\u0000-\u001f]/);
});

const timeout = () => Object.assign(new Error("private URL, authorization or request content"),
  { name: "ConnectTimeoutError", code: "UND_ERR_CONNECT_TIMEOUT" });
const sdkTimeout = () => Object.assign(new Error("Request timed out."), { name: "APIConnectionTimeoutError" });

test("retains the cause the SDK discards, timing the fetch rather than prompt preparation", async () => {
  let clock = 0;
  const original = new TypeError("fetch failed", { cause: timeout() });
  const capture = createTransportDiagnostics({ now: () => clock, wall: () => 1234,
    fetch: async () => { clock += 10559; throw original; } });
  clock = 400;
  await assert.rejects(capture.fetch("http://user:secret@127.0.0.1:18080/v1/chat/completions?key=secret", {}), (e) => e === original);
  const report = capture.failure(sdkTimeout());
  assert.equal(report.phase, "connect");
  assert.equal(report.elapsed_ms, 10559);
  assert.equal(report.request_elapsed_ms, 10959);
  assert.equal(report.timestamp, 1234);
  assert.equal(report.headers_ms, null);
  assert.equal(report.endpoint, "http://127.0.0.1:18080/v1/chat/completions");
  assert.deepEqual(report.causes.map((cause) => cause.code), [undefined, "UND_ERR_CONNECT_TIMEOUT"]);
  const expanded = transportDiagnosticLines(report, true).join("\n");
  assert.match(expanded, /10.56s.*connecting/);
  assert.match(expanded, /No HTTP response headers received/);
  assert.doesNotMatch(JSON.stringify(report) + expanded, /private|authorization|secret|key=/);
});

test("raw exception fields are bounded and allowlisted, including aggregate causes and cycles", () => {
  const error = Object.assign(new Error("SECRET"), { code: "SECRET", name: "SECRET", syscall: "SECRET",
    address: "SECRET", port: "SECRET", errno: "SECRET", headers: { auth: "SECRET" }, stack: "SECRET" });
  error.cause = error;
  const root = new AggregateError([error, Object.assign(new Error("SECRET"),
    { code: "ECONNREFUSED", syscall: "connect", address: "127.0.0.1", port: 18080, errno: -111 })], "SECRET");
  const causes = transportCauses(root);
  assert.equal(causes.length, 3);
  assert.equal(causes[2].parent, 0);
  assert.equal(causes[2].code, "ECONNREFUSED");
  assert.doesNotMatch(JSON.stringify(causes), /SECRET/);
  assert.equal(transportCauses(new AggregateError(Array.from({ length: 100 }, timeout))).length, 12);
});

test("expanded diagnostics retain safe code locations without exception text or eval data", () => {
  const error = Object.assign(new Error("PRIVATE_REQUEST"), { code: "UND_ERR_SOCKET", stack:
    "TypeError: PRIVATE_REQUEST\n" +
    "    at fetch (node:internal/deps/undici/undici:12501:13)\n" +
    "    at async stream (/opt/pi/node_modules/provider/adapter.js:17:4)\n" +
    "    at eval (PRIVATE_REQUEST)\n" +
    "    at secret (https://user:PRIVATE_KEY@host/file.js:1:2)\n" });
  const causes = transportCauses(error);
  assert.equal(causes[0].frames.length, 2);
  const text = transportDiagnosticLines({ elapsed_ms: 10, request_elapsed_ms: 10,
    timestamp: 1, endpoint: "http://127.0.0.1:8013/v1/chat/completions", phase: "stream",
    attempt: 1, headers_ms: 1, http_status: 200, sdk_error: "TypeError", causes }, true).join("\n");
  assert.match(text, /undici:12501:13/);
  assert.match(text, /adapter.js:17:4/);
  assert.doesNotMatch(JSON.stringify(causes) + text, /PRIVATE|user:/);
});

test("retains streaming failure timings without wrapping or reading the response body", async () => {
  let clock = 0;
  const response = new Response("synthetic stream");
  const capture = createTransportDiagnostics({ now: () => clock, fetch: async () => { clock = 125; return response; } });
  assert.equal(await capture.fetch("http://127.0.0.1/v1/chat/completions", {}), response);
  assert.equal(response.bodyUsed, false);
  clock = 4000;
  const report = capture.failure(new TypeError("terminated", { cause: Object.assign(new Error(), { code: "UND_ERR_BODY_TIMEOUT" }) }));
  assert.equal(report.phase, "stream");
  assert.equal(report.headers_ms, 125);
  assert.equal(report.elapsed_ms, 4000);
  assert.equal(report.http_status, 200);
});

test("an SDK abort before headers is not misreported as a proved connect timeout", async () => {
  const capture = createTransportDiagnostics({ fetch: async () => { throw new DOMException("aborted", "AbortError"); } });
  await assert.rejects(capture.fetch("http://127.0.0.1/v1/chat/completions", {}));
  assert.equal(capture.failure(sdkTimeout()).phase, "before_headers");
});

test("cancellation and nontransport HTTP/parser errors do not become connection incidents", async () => {
  const controller = new AbortController();
  const capture = createTransportDiagnostics({ signal: controller.signal, fetch: async () => { throw timeout(); } });
  await assert.rejects(capture.fetch("http://127.0.0.1", {}));
  controller.abort();
  assert.equal(capture.failure(sdkTimeout()), undefined);
  const success = createTransportDiagnostics({ fetch: async () => new Response("{}", { status: 400 }) });
  assert.equal(success.failure(new Error("prompt capture intentionally stopped")), undefined);
  await success.fetch("http://127.0.0.1", {});
  assert.equal(success.failure(new Error("HTTP 400")), undefined);
  assert.equal(success.failure(new Error("Stream ended without finish_reason")), undefined);
});

test("retry and concurrent request records stay separate", async () => {
  let attempts = 0;
  const a = createTransportDiagnostics({ fetch: async () => { if (++attempts < 3) throw timeout(); return new Response(""); } });
  const b = createTransportDiagnostics({ fetch: async () => { throw Object.assign(new Error(), { code: "ECONNRESET" }); } });
  await Promise.all([assert.rejects(a.fetch("http://127.0.0.1:8012", {})), assert.rejects(b.fetch("http://127.0.0.1:8013", {}))]);
  await assert.rejects(a.fetch("http://127.0.0.1:8012", {}));
  const report = a.failure(sdkTimeout());
  assert.equal(report.attempt, 2);
  assert.equal(report.previous_attempts.length, 1);
  assert.equal(b.failure(sdkTimeout()).causes[0].code, "ECONNRESET");
  assert.notEqual(report.id, b.failure(sdkTimeout()).id);
  await a.fetch("http://127.0.0.1:8012", {});
  assert.equal(a.failure(new Error("HTTP/format error after recovery")), undefined);
});

const local = "http://127.0.0.1:18080/v1/chat/completions";

test("prefill uses explicit usage from the matching tool continuation", () => {
  const capture = createTransportDiagnostics();
  const key = Symbol.for("qwen-r9700:tool-prefill:v1");
  const output = { responseId: "chatcmpl-continuation" };
  const tool = { role: "tool", tool_call_id: "call-one" };
  const usage = { prompt_tokens: 100600, prompt_tokens_details: { cached_tokens: 100000 } };
  capture.trackToolPrefill({ messages: [tool, { role: "user", content: "new request" }] });
  capture.observeToolPrefill(output, { id: output.responseId, choices: [], usage });
  assert.equal(output[key], undefined);

  capture.trackToolPrefill({ messages: [tool, { ...tool, tool_call_id: "call-two" }] });
  capture.observeToolPrefill(output, { id: output.responseId, choices: [], usage: { prompt_tokens: 100600 } });
  capture.observeToolPrefill(output, { id: "other-response", choices: [], usage });
  capture.observeToolPrefill(output, { id: output.responseId, choices: [{ delta: {} }], usage });
  assert.equal(output[key], undefined);
  capture.observeToolPrefill(output, { id: output.responseId, choices: [], usage });
  assert.deepEqual(output[key], { tokens: 600, toolCallIds: ["call-one", "call-two"] });
  assert.equal(JSON.stringify(output), '{"responseId":"chatcmpl-continuation"}');

  const cold = { responseId: "cold" };
  capture.trackToolPrefill({ messages: [tool] });
  capture.observeToolPrefill(cold, { id: cold.responseId, choices: [],
    usage: { prompt_tokens: 100600, prompt_tokens_details: { cached_tokens: 0 } } });
  assert.equal(cold[key].tokens, 100600);
});

test("exact tool prefill is scoped to the wire batch and conserved against final usage", () => {
  const key = Symbol.for("qwen-r9700:tool-prefill:v1");
  const ids = ["call-B", "__proto__"];
  const tool = (id, tokens) => ({ tool_call_id: id, tokens });
  const detail = { total_tokens: 9, shared_tokens: 2, tools: [tool(ids[1], 0), tool(ids[0], 7)] };
  function capture(detail, total = 9) {
    const provider = createTransportDiagnostics();
    provider.trackToolPrefill({ messages: ids.map((id) => ({ role: "tool", tool_call_id: id })) });
    const output = { responseId: "synthetic-prefill" };
    provider.observeToolPrefill(output, { id: output.responseId, choices: [], usage: {
      prompt_tokens: 1000 + total, prompt_tokens_details: { cached_tokens: 1000 }, qwen_tool_prefill: detail,
    } });
    assert.equal(JSON.stringify(output), '{"responseId":"synthetic-prefill"}');
    return output[key];
  }
  const receipt = capture(detail);
  assert.deepEqual(receipt, { toolCallIds: ids, tokens: 9, sharedTokens: 2, toolTokens: [
    { toolCallId: ids[0], tokens: 7 }, { toolCallId: ids[1], tokens: 0 },
  ] });
  assert.ok(Object.isFrozen(receipt.toolTokens) && receipt.toolTokens.every(Object.isFrozen));
  assert.deepEqual(capture({ total_tokens: 0, shared_tokens: 0, tools: ids.map((id) => tool(id, 0)) }, 0).toolTokens,
    ids.map((toolCallId) => ({ toolCallId, tokens: 0 })));
  for (const invalid of [undefined, null, {}, { ...detail, total_tokens: 8 }, { ...detail, shared_tokens: -1 },
    { ...detail, shared_tokens: 10 }, { ...detail, shared_tokens: "2" }, { ...detail, tools: [] },
    { ...detail, tools: [null, tool(ids[1], 7)] }, { ...detail, tools: [tool("another-call", 7), tool(ids[1], 0)] },
    { ...detail, tools: [tool(ids[0], 0), tool(ids[0], 7)] },
    ...[-1, 6, 7.5, "7", Number.MAX_SAFE_INTEGER + 1].map((n) => ({ ...detail, tools: [tool(ids[0], n), tool(ids[1], 0)] })),
  ]) {
    assert.deepEqual(capture(invalid), { toolCallIds: ids, tokens: 9 });
  }
});

test("early tool prefill requires an authoritative breakdown on the matching assistant role frame", () => {
  const key = Symbol.for("qwen-r9700:tool-prefill:v1");
  const output = { responseId: "chatcmpl-tool-continuation" };
  const capture = createTransportDiagnostics();
  capture.trackToolPrefill({ messages: [{ role: "tool", tool_call_id: "call-one" }] });
  const usage = { prompt_tokens: 106, prompt_tokens_details: { cached_tokens: 100 } };
  const choices = [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }];
  const breakdown = { total_tokens: 6, shared_tokens: 1, tools: [{ tool_call_id: "call-one", tokens: 5 }] };
  const early = { id: output.responseId, choices, usage: { ...usage, qwen_tool_prefill: breakdown } };
  for (const frame of [
    { ...early, usage },
    { ...early, id: "different-response" },
    { ...early, choices: [{ index: 0, delta: { content: "ordinary text" } }] },
    { ...early, choices: [{ ...choices[0], finish_reason: "stop" }] },
    { ...early, usage: { prompt_tokens: 106, qwen_tool_prefill: breakdown } },
    { ...early, usage: { ...usage, qwen_tool_prefill: { ...breakdown, shared_tokens: 2 } } },
  ]) {
    capture.observeToolPrefill(output, frame);
    assert.equal(output[key], undefined);
  }
  capture.observeToolPrefill(output, early);
  const receipt = output[key];
  assert.deepEqual(receipt, { toolCallIds: ["call-one"], tokens: 6, sharedTokens: 1,
    toolTokens: [{ toolCallId: "call-one", tokens: 5 }] });
  capture.observeToolPrefill(output, { ...early, choices: [], usage });
  assert.equal(output[key], receipt);
});

test("one failed local handshake retries the same JSON before submission", async () => {
  const attempts = [];
  const response = new Response("synthetic stream");
  const capture = createTransportDiagnostics({ fetch: async (input, init) => {
    attempts.push([input, init]);
    if (attempts.length === 1) throw new TypeError("fetch failed", { cause: timeout() });
    return response;
  } });
  const init = { method: "POST", body: '{"fixture":true}' };
  assert.equal(await capture.fetch(local, init), response);
  assert.deepEqual(attempts, [[local, { ...init, redirect: "error" }], [local, { ...init, redirect: "error" }]]);
  assert.equal(response.bodyUsed, false);
  assert.equal(capture.failure(new Error("later format failure")), undefined);
});

test("repeated connect timeout stops after two attempts and keeps both diagnostics", async () => {
  let attempts = 0;
  const capture = createTransportDiagnostics({ fetch: async () => { attempts++; throw timeout(); } });
  await assert.rejects(capture.fetch(local, { method: "POST", body: "{}" }));
  assert.equal(attempts, 2);
  const report = capture.failure(sdkTimeout());
  assert.equal(report.attempt, 2);
  assert.equal(report.previous_attempts.length, 1);
  assert.equal(report.phase, "connect");
});

test("failures after possible submission are never replayed", async () => {
  for (const code of ["ECONNRESET", "EPIPE", "ETIMEDOUT", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]) {
    let attempts = 0;
    const capture = createTransportDiagnostics({ fetch: async () => {
      attempts++; throw Object.assign(new Error(), { code });
    } });
    await assert.rejects(capture.fetch(local, { method: "POST", body: "{}" }));
    assert.equal(attempts, 1, code);
  }
});

test("remote endpoints, credentials and consumed or streaming bodies do not get retried", async () => {
  for (const [input, init] of [
    ["https://remote.invalid/v1/chat/completions", { body: "{}" }],
    ["http://secret@127.0.0.1/v1/chat/completions", { body: "{}" }],
    [new Request(local, { method: "POST", body: "{}" }), undefined],
    [local, { body: new ReadableStream() }],
  ]) {
    let attempts = 0;
    const capture = createTransportDiagnostics({ fetch: async () => { attempts++; throw timeout(); } });
    await assert.rejects(capture.fetch(input, init));
    assert.equal(attempts, 1);
  }
});

test("cancellation during reconnect backoff prevents another connection", async () => {
  const controller = new AbortController();
  let attempts = 0;
  const capture = createTransportDiagnostics({ signal: controller.signal, fetch: async () => {
    attempts++;
    setTimeout(() => controller.abort(), 5);
    throw timeout();
  } });
  await assert.rejects(capture.fetch(local, { body: "{}", signal: controller.signal }), { name: "AbortError" });
  assert.equal(attempts, 1);
  assert.equal(capture.failure(sdkTimeout()), undefined);
});
