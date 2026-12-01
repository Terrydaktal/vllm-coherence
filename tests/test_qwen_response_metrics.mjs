import assert from "node:assert/strict";
import test from "node:test";
import installResponseMetrics from "../integrations/pi/qwen-response-metrics.mjs";

const reasoning = (thinking) => ({ type: "thinking", thinking });
const answer = (text) => ({ type: "text", text });
const assistant = (content, usage, stopReason) => ({ role: "assistant", provider: "qwen-r9700",
  api: "openai-completions", content, usage, stopReason });
const blockTokens = Symbol.for("qwen-r9700:generated-block-tokens:v1");

function fixture(sessionManager) {
  const handlers = new Map();
  let now = 0;
  installResponseMetrics({ on: (type, handler) => handlers.set(type, handler) }, { now: () => now });
  function emit(type, at, event = {}) {
    now = at;
    return handlers.get(type)?.({ type, ...event }, { sessionManager });
  }
  return { emit, update: (at, type, contentIndex, message, delta, counts) => {
    emit("message_update", at, { message,
      assistantMessageEvent: { type, contentIndex, delta, partial: message, [blockTokens]: counts } });
    return message.qwenResponseMetrics;
  } };
}

test("reasoning closes at the first answer delta and the turn total spans tool continuations", () => {
  const { emit, update } = fixture();
  emit("agent_start", 100);
  emit("message_start", 100, { message: { role: "user" } });
  emit("message_start", 200, { message: assistant([]) });
  const first = assistant([reasoning("Checking"), { type: "toolCall", arguments: { query: "x" } }], { output: 12 }, "toolUse");
  update(220, "thinking_delta", 0, assistant([reasoning("Check")]), "Check");
  update(620, "thinking_delta", 0, assistant([reasoning("Checking")]), "ing");
  assert.deepEqual(update(700, "toolcall_start", 1, first), { blocks: [{ index: 0, elapsedMs: 400, tokens: 2 }] });
  const toolTurn = emit("message_end", 900, { message: first }).message.qwenResponseMetrics;
  assert.equal(toolTurn.total, undefined);

  emit("message_start", 2000, { message: assistant([]) });
  update(2300, "thinking_delta", 0, assistant([reasoning("Ready")]), "Ready");
  update(2800, "thinking_delta", 0, assistant([reasoning("Ready now")]), " now");
  const next = assistant([reasoning("Ready now"), answer("Done")]);
  assert.deepEqual(update(3200, "text_start", 1, next), { blocks: [{ index: 0, elapsedMs: 500, tokens: 3 }] });
  update(3200, "text_delta", 1, next, "Done");
  update(3500, "text_delta", 1, assistant([reasoning("Ready now"), answer("Done!")]), "!");
  const last = assistant([reasoning("Ready now"), answer("Done!")], { output: 19 }, "stop");
  const receipt = emit("message_end", 3700, { message: last }).message.qwenResponseMetrics;
  assert.deepEqual(receipt.blocks, [{ index: 0, elapsedMs: 500, tokens: 3 }, { index: 1, elapsedMs: 300, tokens: 2 }]);
  assert.deepEqual(receipt.total, { elapsedMs: 3600, tokens: 31 });
});

test("completed backend boundaries update live block counts and persist exact metrics", () => {
  const { emit, update } = fixture();
  emit("agent_start", 100);
  emit("message_start", 200, { message: assistant([]) });
  update(300, "thinking_delta", 0, assistant([reasoning("Check")]), "Check");
  const mixed = assistant([reasoning("Check now"), answer("Done")], { output: 15 });
  update(400, "text_delta", 1, mixed, "Done");
  update(400, "thinking_delta", 0, mixed, " now");
  const live = update(410, "usage_update", undefined, mixed, undefined, { reasoning: 9 });
  assert.deepEqual(live.blocks.find(({ index }) => index === 0), { index: 0, elapsedMs: 100, tokens: 9, exact: true });
  const final = assistant(mixed.content, { output: 19 }, "stop");
  update(500, "usage_update", undefined, final, undefined, { reasoning: 9, text: 5 });
  const saved = emit("message_end", 510, { message: final }).message;
  assert.deepEqual(JSON.parse(JSON.stringify(saved)).qwenResponseMetrics, {
    blocks: [{ index: 0, elapsedMs: 100, tokens: 9, exact: true }, { index: 1, elapsedMs: 0, tokens: 5, exact: true }],
    total: { elapsedMs: 410, tokens: 19 },
  });
});

test("withdrawn exact counts fall back and additional deltas cannot inherit an older receipt", () => {
  const { emit, update } = fixture();
  emit("agent_start", 100);
  emit("message_start", 200, { message: assistant([]) });
  const partial = assistant([reasoning("Check")]);
  update(220, "thinking_delta", 0, partial, "Check");
  update(240, "usage_update", undefined, partial, undefined, { reasoning: 7 });
  assert.equal(partial.qwenResponseMetrics.blocks[0].exact, true);
  update(250, "usage_update", undefined, partial, undefined, {});
  assert.equal(partial.qwenResponseMetrics, undefined);
  const larger = assistant([reasoning("Check again")], { output: 20 }, "stop");
  update(260, "usage_update", undefined, partial, undefined, { reasoning: 7 });
  update(270, "thinking_delta", 0, larger, " again");
  const saved = emit("message_end", 280, { message: larger }).message;
  assert.deepEqual(saved.qwenResponseMetrics.blocks, [{ index: 0, elapsedMs: 50, tokens: 3 }]);
});

test("missing usage leaves an estimated total and an aborted block does not report a completed turn", () => {
  const { emit, update } = fixture();
  emit("agent_start", 100);
  emit("message_start", 200, { message: assistant([]) });
  const partial = assistant([answer("Partial")]);
  update(300, "text_delta", 0, partial, "Partial");
  const stopped = emit("message_end", 500, { message: { ...partial, stopReason: "aborted" } });
  assert.equal(stopped?.message.qwenResponseMetrics?.total, undefined);

  emit("agent_end", 550);
  emit("agent_settled", 600);
  emit("agent_start", 700);
  emit("message_start", 700, { message: { role: "user" } });
  emit("message_start", 800, { message: assistant([]) });
  const estimated = assistant([answer("Finished")], undefined, "stop");
  update(900, "text_delta", 0, estimated, "Finished");
  assert.deepEqual(emit("message_end", 1000, { message: estimated }).message.qwenResponseMetrics.total,
    { elapsedMs: 300, tokens: 2, estimated: true });
});

test("turn totals count each tool batch once and mark estimates separately", () => {
  const { emit } = fixture({ getToolPrefillReceipt: (observation) => ({
    batchSize: observation.toolCallIds.length, tokens: observation.tokens,
  }) });
  const call = (id) => ({ type: "toolCall", id, name: "fetch", arguments: {} });
  const result = (toolCallId) => ({ role: "toolResult", toolCallId,
    content: [{ type: "text", text: "A result" }] });
  const withPrefill = (message, toolCallIds, tokens) => Object.defineProperty(message,
    Symbol.for("qwen-r9700:tool-prefill:v1"), { value: { toolCallIds, tokens } });
  const finish = (at, message) => emit("message_end", at, { message });
  emit("agent_start", 100);
  emit("message_start", 200, { message: assistant([]) });
  finish(400, assistant([call("first"), call("second")], { output: 5 }, "toolUse"));
  finish(500, result("first"));
  finish(600, result("second"));
  finish(700, withPrefill(assistant([], { output: 0 }, "error"), ["first", "second"], 100));
  finish(800, withPrefill(assistant([call("third")], { output: 10 }, "toolUse"), ["first", "second"], 100));
  finish(900, result("third"));
  finish(1000, withPrefill(assistant([call("fourth")], { output: 15 }, "toolUse"), ["third"], 120));
  finish(1100, result("fourth"));
  const { total } = finish(1200, assistant([answer("Done")], { output: 20 }, "stop")).message.qwenResponseMetrics;
  assert.deepEqual(total, { elapsedMs: 1100, tokens: 50, prefilledTokens: 222, prefillEstimated: true });

  emit("agent_start", 1300);
  emit("message_start", 1400, { message: assistant([]) });
  finish(1500, assistant([call("cached")], { output: 2 }, "toolUse"));
  finish(1600, result("cached"));
  const cached = finish(1700, withPrefill(assistant([answer("Done")], { output: 2 }, "stop"), ["cached"], 0));
  assert.deepEqual(cached.message.qwenResponseMetrics.total, { elapsedMs: 400, tokens: 4, prefilledTokens: 0 });
});

test("tool call generation keeps separate spans and counts across a batch", () => {
  const first = { type: "toolCall", id: "first", name: "find_files", arguments: { pattern: "one" } };
  const second = { type: "toolCall", id: "second", name: "archive_search", arguments: { query: "two" } };
  const a = ['{ "pattern":', ' "one" }'];
  const b = '{"query":"two"}';
  const expected = [
    { id: "first", elapsedMs: 700, tokens: Math.ceil((first.name.length + a.join("").length) / 4) },
    { id: "second", elapsedMs: 50, tokens: Math.ceil((second.name.length + b.length) / 4) },
  ];

  for (const stopReason of ["toolUse", "length", "aborted", "error"]) {
    const { emit, update } = fixture();
    emit("agent_start", 100);
    emit("message_start", 200, { message: assistant([]) });
    const partial = assistant([first, second]);
    update(300, "toolcall_start", 0, partial);
    update(400, "toolcall_delta", 0, partial, a[0]);
    update(500, "toolcall_start", 1, partial);
    update(550, "toolcall_delta", 1, partial, b);
    assert.equal(partial.qwenResponseMetrics, undefined);
    update(1000, "toolcall_delta", 0, partial, a[1]);
    assert.deepEqual(update(1250, "toolcall_end", 0, partial).toolCalls, expected.slice(0, 1));
    assert.deepEqual(update(1600, "toolcall_end", 1, partial).toolCalls, expected);

    const final = { ...partial, content: [{ ...first, id: "normalized-first" }, second], usage: { output: 34 }, stopReason };
    const receipt = emit("message_end", 1700, { message: final }).message.qwenResponseMetrics;
    assert.deepEqual(receipt?.toolCalls, stopReason === "toolUse"
      ? [{ ...expected[0], id: "normalized-first" }, expected[1]] : undefined, stopReason);
  }
});
