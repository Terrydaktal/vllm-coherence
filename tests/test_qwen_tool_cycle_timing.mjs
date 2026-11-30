import assert from "node:assert/strict";
import test from "node:test";
import { createToolCycleTiming, toolCycleLines } from "../integrations/pi/qwen-tool-cycle-timing.mjs";

const symbol = (kind) => Symbol.for("qwen-r9700:tool-cycle-" + kind + ":v1");
const digest = "a".repeat(64);
const privateText = "PRIVATE_ARGUMENT_OR_RESULT";

function fixture() {
  let clock = 1000;
  const records = [];
  const recorder = {
    record: (record) => records.push(JSON.parse(JSON.stringify(record))),
    health: () => ({ written: records.length, pending: 0, dropped: 0, errors: 0 }),
    async flush() {},
    path: "numeric-trace.jsonl",
  };
  const timing = createToolCycleTiming({ now: () => clock, recorder, registeredToolNames: () => ["read_file"] });
  return { timing, records, at: (ms) => { clock = 1000 + ms; } };
}

test("persists a joined tool cycle with parallel overlap, actual phases and no private contents", () => {
  const { timing, records, at } = fixture();
  timing.agentStart();
  at(5); timing.request();
  at(15); timing.headers();
  at(20); timing.update({ type: "usage_update", partial: { usage: { output: 1 } } });
  at(25); timing.update({ type: "toolcall_start", contentIndex: 1 });
  at(30); timing.update({ type: "toolcall_delta", contentIndex: 1, delta: privateText });
  at(45); timing.update({ type: "toolcall_end", contentIndex: 1, toolCall: { arguments: privateText } });
  const assistant = { role: "assistant", stopReason: "toolUse", content: privateText, [symbol("persist")]: 7,
    [symbol("turn")]: {} };
  at(50); timing.messageEnd(assistant);
  at(55); timing.toolStart({ toolCallId: privateText, toolName: "read_file", args: privateText });
  at(60); timing.toolStart({ toolCallId: "2", toolName: privateText });
  const dispatch = {};
  at(80); timing.toolEnd({ toolCallId: privateText, result: {
    [symbol("tool")]: { executeMs: 9.5, resultHooksMs: 2, totalMs: 26, outcome: "success", arbitrary: privateText },
    [symbol("dispatch")]: dispatch,
    details: { [symbol("archive")]: { writeArchiveMs: 1.5, archivedBytes: 30000, path: privateText } },
    content: [{ type: "text", text: privateText }],
  } });
  dispatch.extensionMs = 1.1;
  dispatch.subscriberMs = 0.3;
  at(100); timing.toolEnd({ toolCallId: "2", isError: true, result: { content: [] } });
  const saved = { role: "toolResult", toolCallId: privateText, [symbol("persist")]: 10 };
  at(105); timing.messageEnd(saved);
  at(120); timing.turnEnd({ message: assistant, toolResults: [saved] });
  assistant[symbol("turn")].elapsedMs = 7;
  at(140); timing.request();
  at(205); timing.update({ type: "text_delta", delta: privateText });
  at(210); timing.messageEnd({ role: "assistant", stopReason: "stop", responseId: privateText, [symbol("provider")]: {
    startedAt: 1138, preparation: { startedAt: 1130, readyAt: 1137, transformMs: 5, convertMs: 2, totalMs: 7 },
    attempts: [{ number: 1, startedMs: 5, headersMs: 22, status: 200, idSha256: digest, header: privateText }],
    points: { conversionStart: 1, conversionEnd: 2, sdkDispatch: 4, firstContent: 66, terminal: 72, raw: privateText },
    responseIdSha256: digest,
  } });
  timing.finish("agent_settled");
  const [first, second] = records;
  assert.equal(first.cycle_id, second.cycle_id);
  assert.equal(second.previous_response, first.response);
  assert.deepEqual(first.toolBatch, { wallMs: 45, coveredMs: 45, summedMs: 65 });
  assert.deepEqual(first.tools[0].dispatch, { extensionMs: 1.1, subscriberMs: 0.3 });
  assert.equal(first.tools[0].persistenceMs, 10);
  assert.equal(first.tools[0].archive.writeArchiveMs, 1.5);
  assert.equal(first.tools[0].result.textBytes, Buffer.byteLength(privateText));
  assert.equal(first.tools[1].name, "unregistered");
  assert.equal(first.client.firstOutput, 20);
  assert.equal(first.client.firstRenderableOutput, 30);
  assert.deepEqual(first.arguments, [{ index: 1, startedMs: 25, parsedMs: 45 }]);
  assert.equal(second.continuation.totalMs, 105);
  assert.equal(second.continuation.postResultMs, 20);
  assert.equal(second.continuation.beforePreparationMs, 10);
  assert.equal(second.continuation.gateMs, 7);
  assert.equal(second.continuation.unattributedMs, 0);
  assert.equal(second.provider.attempts[0].idSha256, digest);
  assert.doesNotMatch(JSON.stringify(records), /PRIVATE_|"header":|turnGate|toolCallId/i);
  const lines = toolCycleLines(timing.getReport()).join("\n");
  assert.match(lines, /Tool batch ready → next first output · 105\.0 ms/);
  assert.match(lines, /Tool intervals covered.*45\.0 ms/);
  assert.match(lines, /Synchronous subscribers and tool-card preparation · 0\.3 ms/);
  assert.match(lines, /HTTP attempt 1 · 200 · 22\.0 ms/);
  assert.doesNotMatch(lines, /PRIVATE_/);
});

test("seals aborted and missing requests, bounds tools, and never carries a prior session into a continuation", () => {
  const { timing, records, at } = fixture();
  timing.request();
  for (let i = 0; i < 70; i++) timing.toolStart({ toolCallId: i, toolName: "read_file" });
  at(30); timing.messageEnd({ role: "assistant", stopReason: "aborted" });
  timing.reset("session_switch");
  assert.equal(timing.getReport().current, undefined);
  at(50); timing.agentStart();
  at(60); timing.finish("agent_settled");
  assert.equal(records.length, 2);
  assert.equal(records[0].omittedTools, 6);
  assert.equal(records[0].tools.length, 64);
  assert.equal(records[0].outcome, "aborted");
  assert.equal(records[1].outcome, "unobserved");
  assert.equal(records[1].previous_response, null);
  assert.notEqual(records[0].cycle_id, records[1].cycle_id);
  assert.ok(!Object.hasOwn(records[1], "continuation"));
});

test("in-flight provider attempts are visible before headers or message completion", () => {
  const { timing, records, at } = fixture();
  timing.agentStart();
  const provider = { startedAt: 1002, points: { payloadHooksStart: 3 }, attempts: [] };
  at(5); timing.request({ stream: true, [symbol("provider")]: provider });
  at(10); provider.attempts.push({ number: 1, startedMs: 8, idSha256: digest });
  assert.match(toolCycleLines(timing.getReport()).join("\n"), /HTTP attempt 1 · no headers.*backend join/);
  assert.equal(timing.getReport().current.provider.attempts[0].idSha256, digest);
  assert.equal(records.length, 0);
  timing.finish("agent_settled");
  assert.equal(records[0].provider.attempts[0].idSha256, digest);
  assert.equal(records[0].outcome, "unobserved");
});
