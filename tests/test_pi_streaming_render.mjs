import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";

const root = process.env.QWEN_TEST_PI_ROOT ??
  join(homedir(), ".local/share/qwen-r9700/pi/0.84.2/node_modules/@earendil-works");
const installed = existsSync(join(root, "pi-tui/dist/index.js"));
const renderChunks = Symbol.for("pi.tui.renderChunks");
const load = (name) => import(pathToFileURL(join(root, name)));
const modules = async () => {
  const { initTheme, getMarkdownTheme, theme } = await load(
    "pi-coding-agent/dist/modes/interactive/theme/theme.js",
  );
  initTheme("dark", false);
  const tui = await load("pi-tui/dist/index.js");
  const { AssistantMessageComponent } = await load(
    "pi-coding-agent/dist/modes/interactive/components/assistant-message.js",
  );
  return { ...tui, markdownTheme: getMarkdownTheme(), theme, AssistantMessageComponent };
};

const line = (index) => "Step " + index + " checks the **input** and records the result in the cache.";
const thinking = (text) => ({ role: "assistant", content: [{ type: "thinking", thinking: text }] });

test("startup renders the transcript and trust warning without a compaction count banner", { skip: !installed }, async () => {
  const { InteractiveMode } = await load("pi-coding-agent/dist/modes/interactive/interactive-mode.js");
  const entries = [{ type: "compaction", id: "saved-compaction" }];
  const calls = [];
  InteractiveMode.prototype.renderInitialMessages.call({
    sessionManager: { buildContextEntries: () => entries, getEntries: () => entries },
    renderSessionEntries: (entries, options) => calls.push([entries, options]),
    renderProjectTrustWarningIfNeeded: () => calls.push("trust"),
    showStatus: (status) => calls.push(status),
  });
  assert.deepEqual(calls, [[entries, { updateFooter: true, populateHistory: true }], "trust"]);
});

test("Radiance block backgrounds, padding and footers follow streaming, completion and reload", { skip: !installed }, async () => {
  const { AssistantMessageComponent, Container, Editor, markdownTheme, theme } = await modules();
  const component = new AssistantMessageComponent(undefined, false, markdownTheme);
  const reasoning = { type: "thinking", thinking: "Checking the fixture." };
  const answer = { type: "text", text: "The fixture passed." };
  const partial = { role: "assistant", provider: "qwen-r9700", content: [reasoning, answer],
    qwenResponseMetrics: { blocks: [{ index: 0, elapsedMs: 1200, tokens: 5 }] } };
  const strip = (rows) => rows.map(row => stripVTControlCharacters(row).trim());
  component.updateContent(partial, true);
  const streaming = component[renderChunks](80);
  const [reasoningBg, answerBg] = theme.getColorMode() === "truecolor"
    ? ["\x1b[48;2;23;20;28m", "\x1b[48;2;0;0;0m"]
    : ["\x1b[48;5;233m", "\x1b[48;5;16m"];
  const assertRows = (rows, expected) => {
    assert.deepEqual(strip(rows), expected.map(([content]) => content));
    for (const [index, [content, background]] of expected.entries()) {
      assert.ok(rows[index].includes(background), `background of row ${index} (${content || "padding"})`);
    }
  };
  const reasoningRows = [
    ["", reasoningBg], ["Checking the fixture.", reasoningBg], ["", reasoningBg],
    ["Reasoning 1.2s · ~5 tok", reasoningBg], ["", reasoningBg],
  ];
  const answerRows = [["", answerBg], ["The fixture passed.", answerBg]];
  assertRows(streaming.flat(), [...reasoningRows, ...answerRows, ["", answerBg]]);
  component.updateContent({ ...partial, content: [reasoning, { ...answer, text: `${answer.text} More follows.` }] }, true);
  assert.equal(component[renderChunks](80)[0], streaming[0], "the leading padding chunk survives later streaming updates");

  const final = { ...partial, stopReason: "stop", qwenResponseMetrics: {
    blocks: [{ ...partial.qwenResponseMetrics.blocks[0], tokens: 8, exact: true },
      { index: 1, elapsedMs: 2300, tokens: 6, exact: true }],
    total: { elapsedMs: 102000, tokens: 6273, prefilledTokens: 3398 },
  } };
  component.updateContent(final, false);
  const completed = component[renderChunks](80).flat();
  const completedReasoning = reasoningRows.map(([row, bg]) =>
    [row === "Reasoning 1.2s · ~5 tok" ? "Reasoning 1.2s · 8 tok" : row, bg]);
  const totalLabel = "Total 1m 42s · 9,671 tok (6,273 generated · 3,398 prefilled)";
  const completedRows = [
    ...completedReasoning, ...answerRows, ["", answerBg], ["Answer 2.3s · 6 tok", answerBg],
    ["", answerBg], [totalLabel, answerBg],
  ];
  const { InteractiveMode } = await load("pi-coding-agent/dist/modes/interactive/interactive-mode.js");
  const { getEditorTheme } = await load("pi-coding-agent/dist/modes/interactive/theme/theme.js");
  const { UserMessageComponent } = await load("pi-coding-agent/dist/modes/interactive/components/user-message.js");
  const widgets = new Container();
  InteractiveMode.prototype.renderWidgetContainer(widgets, new Map(), true, true);
  const editor = new Editor({ terminal: { rows: 24 } }, getEditorTheme());
  const beforeEditor = strip([...completed, ...widgets.render(80), editor.render(80)[0]]);
  assert.deepEqual(beforeEditor.slice(-3), [totalLabel, "", "─".repeat(80)],
    "the editor's usual single row is the only gap after Total");
  assertRows(completed, completedRows);
  const nextPrompt = new UserMessageComponent("Next prompt.", markdownTheme);
  assert.deepEqual(strip([...completed, ...nextPrompt.render(80)]).slice(-4), [totalLabel, "", "Next prompt.", ""],
    "the following prompt still has its own padding");
  const reopened = new AssistantMessageComponent(JSON.parse(JSON.stringify(final)), false, markdownTheme);
  assertRows(reopened.render(80), completedRows);
  reopened.setHideThinkingBlock(true);
  assertRows(reopened.render(80), [["", reasoningBg], ["Thinking...", reasoningBg], ...completedRows.slice(2)]);
  const totals = (total) => {
    component.updateContent({ ...final, qwenResponseMetrics: { total } }, false);
    return strip(component.render(80)).find(row => row.startsWith("Total "));
  };
  assert.equal(totals({ elapsedMs: 427_000, tokens: 16_608, prefilledTokens: 15_356 }),
    "Total 7m 7s · 31,964 tok (16,608 generated · 15,356 prefilled)");
  assert.equal(totals({ elapsedMs: 6400, tokens: 1234 }), "Total 6.4s · 1,234 tok generated");
  assert.equal(totals({ elapsedMs: 6400, tokens: 1234, prefilledTokens: 10, prefillEstimated: true }),
    "Total 6.4s · ~1,244 tok (1,234 generated · ~10 prefilled)");
  assert.equal(totals({ elapsedMs: 6400, tokens: 1234, estimated: true, prefilledTokens: 0 }),
    "Total 6.4s · ~1,234 tok (~1,234 generated · 0 prefilled)");
});

test("a completed Radiance Total gets a separator only when the next prompt is added", { skip: !installed }, async () => {
  const { Container, markdownTheme, theme } = await modules();
  const { InteractiveMode } = await load("pi-coding-agent/dist/modes/interactive/interactive-mode.js");
  const provider = "qwen-r9700";
  const makeMode = () => Object.assign(Object.create(InteractiveMode.prototype), {
    runtimeHost: { session: { model: { provider }, settingsManager: { getShowCacheMissNotices: () => false } } },
    chatContainer: new Container(), isInitialized: true, outputPad: 1, pendingTools: new Map(), completedToolCards: new Map(),
    ui: { requestRender() {} }, footer: { invalidate() {} }, updatePendingMessagesDisplay() {},
    getMarkdownThemeWithSettings: () => markdownTheme, getMarkdownTransformers: () => [],
  });
  const final = { role: "assistant", provider, stopReason: "stop", content: [{ type: "text", text: "Done." }],
    qwenResponseMetrics: { total: { elapsedMs: 1200, tokens: 2 } } };
  const user = { role: "user", content: "Next prompt." };
  const total = "Total 1.2s · 2 tok generated";
  const plain = (row) => stripVTControlCharacters(row).trim();
  const rowsOf = (mode) => mode.chatContainer[renderChunks](80).flat();
  const bareBlank = (row) => plain(row) === "" && !/\x1b\[48;/.test(row);
  const assertGap = (mode) => {
    const rows = rowsOf(mode);
    const index = rows.findIndex((row) => plain(row) === total);
    assert.ok(index >= 0, "the previous answer produced its Total");
    assert.deepEqual(rows.slice(index + 1, index + 4).map(plain), ["", "", user.content]);
    assert.ok(bareBlank(rows[index + 1]), "one uncolored separator follows Total");
    assert.ok(rows[index + 2].includes(theme.getBgAnsi("userMessageBg")), "the prompt then supplies its own colored top row");
    assert.equal(rows.filter(bareBlank).length, 1);
  };
  const live = makeMode();
  await live.handleEvent({ type: "message_start", message: { ...final, qwenResponseMetrics: undefined } });
  await live.handleEvent({ type: "message_end", message: final });
  assert.equal(plain(rowsOf(live).at(-1)), total, "no transcript spacer exists before a prompt");
  await live.handleEvent({ type: "message_start", message: user });
  assertGap(live);

  const reopened = makeMode();
  reopened.renderSessionItems(JSON.parse(JSON.stringify([final, user])));
  assertGap(reopened);

  const withoutTotal = makeMode();
  withoutTotal.renderSessionItems([{ ...final, qwenResponseMetrics: undefined }, user]);
  assert.ok(!rowsOf(withoutTotal).some(bareBlank), "messages without a Total retain their existing spacing");
});

test("Termux Mosh keyboard resizes retain history when the transport supports recall", { skip: !installed }, async () => {
  const { Text, TuiMainScreen } = await modules();
  const keys = ["TERMUX_VERSION", "MOSH_NATIVE_TERMUX", "MOSH_VIEWPORT_RECALL", "TMUX"];
  const saved = keys.map((key) => process.env[key]);
  try {
    for (const [env, replayOnShrink, replayOnGrow] of [
      [{ MOSH_NATIVE_TERMUX: "1" }, false, true],
      [{ MOSH_NATIVE_TERMUX: "1", MOSH_VIEWPORT_RECALL: "1" }, false, false],
      [{ MOSH_NATIVE_TERMUX: "1", MOSH_VIEWPORT_RECALL: "1", TMUX: "socket,123,0" }, true, true],
      [{ MOSH_NATIVE_TERMUX: "1", TMUX: "socket,123,0" }, true, true],
      [{ MOSH_NATIVE_TERMUX: "0" }, true, true],
      [{}, true, true],
      [{ TERMUX_VERSION: "local" }, false, false],
    ]) {
      for (const key of keys) delete process.env[key];
      Object.assign(process.env, env);
      const writes = [];
      const terminal = { columns: 80, rows: 40, write: (data) => writes.push(data), hideCursor() {}, showCursor() {} };
      const ui = new TuiMainScreen(terminal);
      ui.addChild(new Text(Array.from({ length: 150 }, (_, i) => `history-marker-${i}`).join("\n"), 0, 0));
      const editor = new Text("prompt", 0, 0);
      ui.addChild(editor);
      ui.renderNow();
      for (const [cols, rows, replay] of [[80, 32, replayOnShrink], [80, 20, replayOnShrink],
        [80, 40, replayOnGrow], [60, 20, true]]) {
        writes.length = 0;
        terminal.columns = cols;
        terminal.rows = rows;
        editor.setText(`prompt-${cols}x${rows}`);
        ui.renderNow();
        const bytes = writes.join("");
        assert.equal(bytes.includes("\x1b[3J"), replay, JSON.stringify({ env, cols, rows }));
        assert.equal(bytes.includes("history-marker-0"), replay);
        const recall = cols === 80 && rows === 40 && env.MOSH_VIEWPORT_RECALL && !env.TMUX;
        if (recall) {
          assert.ok(bytes.includes("\x1b[>2;20+z"));
          assert.ok(bytes.includes("history-marker-111"));
          assert.ok(!bytes.includes("history-marker-110"));
        } else {
          assert.ok(!bytes.includes("\x1b[>2;"));
        }
        assert.ok(bytes.includes(`prompt-${cols}x${rows}`));
      }
    }
  } finally {
    keys.forEach((key, i) => {
      if (saved[i] === undefined) delete process.env[key];
      else process.env[key] = saved[i];
    });
  }
});

function darkToolResultBackground(theme) {
  if (theme.getColorMode() === "truecolor") return "\x1b[48;2;34;43;34m";
  return theme.getBgAnsi("toolSuccessBg");
}

function toolTimingLine(component, theme, isError) {
  const rows = component.render(100).filter((row) => /^\s*Tool Result \d/m.test(stripVTControlCharacters(row)));
  assert.equal(rows.length, 1, "the card contains exactly one result timing line");
  const [row] = rows;
  const text = stripVTControlCharacters(row);
  assert.match(text, /^ Tool Result \d/, "the timing aligns with the card's content padding");
  const position = text.indexOf("Tool Result ");
  let background;
  for (const match of row.matchAll(/\x1b\[(?:0?|49|48;[0-9;]+)m/g)) {
    if (stripVTControlCharacters(row.slice(0, match.index)).length > position) break;
    background = match[0];
  }
  assert.equal(background, isError ? theme.getBgAnsi("toolErrorBg") : darkToolResultBackground(theme),
    "the timing uses the result section's background");
  return text.trimEnd();
}

async function prefillToolRenderer(t) {
  const filename = join(root, "pi-coding-agent/dist/modes/interactive/components/tool-execution.js");
  const patcher = fileURLToPath(new URL("../scripts/patch-pi-streaming-render", import.meta.url));
  // Exercise the real pinned transforms on a private module fixture. Reversing
  // earlier transforms must reproduce their declared stock/old-release hashes.
  const driver = `
import ast, hashlib, json, runpy, sys
from pathlib import Path
patcher = Path(sys.argv[1])
sys.path.insert(0, str(patcher.parent))
patch = runpy.run_path(str(patcher))
tree = ast.parse(patcher.read_text())
def digest(data): return hashlib.sha256(data).hexdigest()
def undo(name, data):
    function = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == name)
    changes = next(node for node in function.body if isinstance(node, ast.Assign))
    for old, new in reversed(ast.literal_eval(changes.value)):
        if data.count(new) != 1: raise ValueError("ambiguous renderer inverse")
        data = data.replace(new, old)
    return data
relative = "modes/interactive/components/tool-execution.js"
stock_hash, expected, transform = patch["TOOL_PATCHES"][relative]
data = Path(sys.argv[2]).read_bytes()
if digest(data) != expected:
    transform = transform if digest(data) == stock_hash else patch["UPGRADES"][(relative, digest(data))]
    data = transform(data)
if digest(data) != expected: raise ValueError("renderer postimage mismatch")
buffered_tools = undo("separate_tool_timing_fields", data)
centered_tools = undo("display_buffered_tool_arguments", buffered_tools)
painted_tools = undo("center_tool_section_gap", centered_tools)
padded_tools = undo("paint_tool_call_padding", painted_tools)
shaded_tools = undo("pad_tool_call_timing", padded_tools)
timed_tools = undo("shade_tool_result", shaded_tools)
labeled_tools = undo("show_tool_call_timing", timed_tools)
compact_tools = undo("label_tool_timing", labeled_tools)
tool_result_gap = undo("compact_tool_spacing", compact_tools)
streamed_arguments = undo("space_tool_call_and_result", tool_result_gap)
total_only = undo("show_streamed_tool_arguments", streamed_arguments)
split_display = undo("show_total_prefilled_tokens", total_only)
aggregate_only = undo("upgrade_tool_prefill_breakdown", split_display)
current_old = undo("upgrade_tool_prefill", aggregate_only)
oldest = undo("upgrade_tool_execution", current_old)
stock = undo("patch_tool_execution", oldest)
routes = {}
for prior in (stock, oldest, current_old, aggregate_only, split_display, total_only, streamed_arguments, tool_result_gap, compact_tools, labeled_tools, timed_tools, shaded_tools, padded_tools, painted_tools, centered_tools, buffered_tools):
    prior_hash = digest(prior)
    transform = patch["TOOL_PATCHES"][relative][2] if prior_hash == stock_hash else patch["UPGRADES"][(relative, prior_hash)]
    if digest(transform(prior)) != expected: raise ValueError("upgrade routes diverge")
    routes[prior_hash] = expected
print(json.dumps({"source": data.decode(), "routes": routes, "postimage": expected}))
`;
  const fixture = JSON.parse(execFileSync("uv", ["run", "--no-project", "python", "-c", driver, patcher, filename], {
    encoding: "utf8", env: { ...process.env, UV_CACHE_DIR: "/data/.cache/uv" }, maxBuffer: 1024 * 1024,
  }));
  const sourceUrl = pathToFileURL(filename);
  const source = fixture.source.replace(/(from\s+["'])([^"']+)(["'])/g, (_match, prefix, specifier, suffix) => {
    const resolved = specifier === "@earendil-works/pi-tui" ? pathToFileURL(join(root, "pi-tui/dist/index.js"))
      : new URL(specifier, sourceUrl);
    return prefix + resolved.href + suffix;
  });
  const directory = await mkdtemp(join(tmpdir(), "pi-tool-prefill-renderer-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const modulePath = join(directory, "tool-execution.mjs");
  await writeFile(modulePath, source);
  return { ...await import(pathToFileURL(modulePath)), ...fixture };
}

test("tool prefill renderer upgrades stock and all prior renderers to one pinned result", { skip: !installed }, async (t) => {
  const { routes, postimage } = await prefillToolRenderer(t);
  assert.deepEqual(Object.keys(routes).sort(), [
    "032aafe9eecfb218dc140a96e565035ab81281d2a16f39658086d6cbbe0ec4a4",
    "07887c6c0b99c1b951793a67c5f61a59bb14e8669901ab0920ff7ae7e87eabaa",
    "08e5e6806a2e2b36ca67efe0ed5a6fc8ba1d20a9c610da575fe8574a5279cf69",
    "103de43de5be0189218f5c76c84f102c43cb567535279b4aa3cfef179e469f62",
    "18e1c2df6798aa5342649397699398a9d9cc62f18997ea48ac1d42d31229b37f",
    "1951f4d09cfa38ac5fb3bc7887de81ce2889ac51cf83e4ef0be521f752d9b58a",
    "21203806be55bdf0130e00b705a678589215325bec303be0dc999b0a2eedcb9e",
    "358d689acd9ee6e32f6d86a8987783a498efaa898e697bd4399f47f095ec9ad0",
    "7f6a9ad3694d325895a3a537e1cd3e85e43555f8c0f6da8c7e26b00ff64881c8",
    "a9ed62a477a2bb88aaa7b98d5f489f3621dd9c66aa25c54a5cf331f389f051a0",
    "c1ce09cdd851e3e69837ba308d0d64817ab46224569cc7c23b26f9a8070a9bba",
    "e8521bc2f7299b7a306ce97f8d5bcf68a030682aaa99214861579c65298aef62",
    "eaee61aecdddd442c6d3d5066f55a0c52b4a642ba3f619965f6feef7dc130e8c",
    "fd3bedb595c5533dcb97d14173ba0f285868d1a37e3a3645b9dee1ba8c2e0161",
    "e94a1272e473e352792159cf387e8a5b2b7a281fa4f509523f4bc9941619e976",
    "f0c6e68a619352d1b44d970260e6890e2635aec9d838ac7efb9c9b0b1da79d65",
  ].sort());
  assert.ok(Object.values(routes).every((value) => value === postimage));
});

test("buffered arguments temporarily replace only the live tool call display", { skip: !installed }, async (t) => {
  const { Text } = await modules();
  const { ToolExecutionComponent } = await prefillToolRenderer(t);
  const args = { action: "revise" };
  for (const custom of [false, true]) {
    const definition = { name: "manage_task_plan", ...(custom && {
      renderCall: (value) => new Text("Canonical " + JSON.stringify(value), 0, 0),
    }) };
    const card = new ToolExecutionComponent("manage_task_plan", "plan", args, {}, definition,
      { requestRender() {} }, process.cwd());
    const rendered = () => stripVTControlCharacters(card.render(100).join("\n"));
    const initial = rendered();
    const draft = '{"action":"revise","steps":[{"title":"part';
    card.setArgumentPreview(draft);
    assert.ok(rendered().includes("Preview " + draft));
    assert.doesNotMatch(rendered(), /Canonical/);
    assert.strictEqual(card.args, args);
    card.setArgumentPreview("");
    assert.equal(rendered(), initial);

    card.setArgumentPreview(draft);
    const final = { action: "revise", steps: [{ title: "Complete" }] };
    card.updateArgs(final, true);
    assert.match(rendered(), /"title":"Complete"/);
    assert.doesNotMatch(rendered(), /Preview/);
    assert.strictEqual(card.args, final);
    card.setArgumentPreview(draft);
    card.setArgsComplete();
    card.setArgumentPreview(draft);
    assert.doesNotMatch(rendered(), /Preview/);
  }
});

test("Radiance chat joins message blocks and preserves tinted tool-card padding", { skip: !installed }, async () => {
  const { Container, markdownTheme, theme } = await modules();
  const { InteractiveMode } = await load("pi-coding-agent/dist/modes/interactive/interactive-mode.js");
  const makeMode = (provider) => Object.assign(Object.create(InteractiveMode.prototype), {
    runtimeHost: { session: { model: { provider }, sessionManager: { getCwd: () => process.cwd() },
      settingsManager: { getShowCacheMissNotices: () => false, getShowImages: () => false, getImageWidthCells: () => 60 } } },
    isInitialized: true, chatContainer: new Container(), outputPad: 1,
    pendingTools: new Map(), completedToolCards: new Map(), footer: { invalidate() {} }, ui: { requestRender() {} },
    getMarkdownThemeWithSettings: () => markdownTheme,
    getMarkdownTransformers: () => [], getRegisteredToolDefinition: (name) => ({ name }),
  });
  const provider = "qwen-r9700";
  const assistant = (content) => ({ role: "assistant", provider, content, stopReason: "stop" });
  const previous = assistant([{ type: "text", text: "Previous answer." }]);
  const user = { role: "user", content: "Run the fixture." };
  const call = { type: "toolCall", id: "lookup", name: "archive_search", arguments: { query: "fixture" } };
  const lookupStart = assistant([{ type: "thinking", thinking: "Finding the result." },
    { type: "text", text: "I will check the index." }]);
  const lookup = { ...lookupStart, content: [...lookupStart.content, call], stopReason: "toolUse",
    qwenResponseMetrics: { blocks: [{ index: 1, elapsedMs: 1500, tokens: 6 }] } };
  const lookupWithTiming = { ...lookup, qwenResponseMetrics: {
    ...lookup.qwenResponseMetrics, toolCalls: [{ id: call.id, elapsedMs: 700, tokens: 9 }],
  } };
  const result = { role: "toolResult", toolCallId: call.id, content: [{ type: "text", text: "Search result" }] };
  const callAgain = { ...call, id: "lookup-again", arguments: { query: "another fixture" } };
  const callLast = { ...call, id: "lookup-last", arguments: { query: "last fixture" } };
  const secondResult = { ...result, toolCallId: callAgain.id };
  const lastResult = { ...result, toolCallId: callLast.id };
  const next = assistant([{ type: "thinking", thinking: "Verifying the result." }, { type: "text", text: "Done." }]);
  const plain = (row) => stripVTControlCharacters(row).trim();
  const isUnpaintedBlank = (row) => !plain(row) && !/\x1b\[48;[0-9;]+m/.test(row);
  const assertToolSeparators = (rows, count) => {
    const separators = rows.flatMap((row, index) => isUnpaintedBlank(row) ? [index] : []);
    assert.equal(separators.length, count, "only adjacent tool cards get terminal-background separators");
    for (const index of separators) {
      assert.ok(rows[index - 1].includes(darkToolResultBackground(theme)));
      assert.ok(rows[index + 1].includes(theme.getBgAnsi("toolSuccessBg")));
    }
  };

  const reopened = makeMode(provider);
  reopened.renderSessionItems(JSON.parse(JSON.stringify([previous, user, lookupWithTiming, result, next])));
  const restored = reopened.chatContainer[renderChunks](100).flat();
  const restoredText = restored.map(plain).join("\n");
  assert.ok(restored.some((row) => !plain(row)), "existing user and tool padding should still render");
  assert.ok(!restored.some(isUnpaintedBlank), "message transitions should not expose a bare terminal row");
  assert.match(restoredText, /\{"query":"fixture"\}\n\nTool Call 0\.7s · ~9 tok\n\n\nSearch result/);
  assert.match(restoredText, /I will check the index\.\n\nCommentary 1\.5s · ~6 tok/);
  assert.doesNotMatch(restoredText, /Answer 1\.5s/);

  const batch = makeMode(provider);
  batch.renderSessionItems([previous, user, assistant([...lookup.content, callAgain]), result, secondResult,
    assistant([callLast]), lastResult, next]);
  assertToolSeparators(batch.chatContainer[renderChunks](100).flat(), 2);

  const live = makeMode(provider);
  live.addMessageToChat(previous);
  live.addMessageToChat(user);
  await live.handleEvent({ type: "message_start", message: lookupStart });
  const beforeCall = live.chatContainer[renderChunks](100).flat().map(plain).join("\n");
  assert.match(beforeCall, /I will check the index\./);
  assert.doesNotMatch(beforeCall, /\b(?:Commentary|Answer) \d/);
  await live.handleEvent({ type: "message_update", message: lookup,
    assistantMessageEvent: { type: "toolcall_start", contentIndex: 2, partial: lookup } });
  const callStarted = live.chatContainer[renderChunks](100).flat().map(plain).join("\n");
  assert.match(callStarted, /I will check the index\.\n\nCommentary 1\.5s · ~6 tok/);
  assert.doesNotMatch(callStarted, /Answer 1\.5s|Tool Call \d/);
  await live.handleEvent({ type: "message_update", message: lookupWithTiming,
    assistantMessageEvent: { type: "toolcall_end", contentIndex: 2, partial: lookupWithTiming } });
  const callEnded = live.chatContainer[renderChunks](100).flat().map(plain).join("\n");
  assert.match(callEnded, /\{"query":"fixture"\}\n\nTool Call 0\.7s · ~9 tok/);
  await live.handleEvent({ type: "tool_execution_end", toolCallId: call.id, result });
  const streaming = live.chatContainer[renderChunks](100).flat();
  assert.ok(!streaming.some(isUnpaintedBlank));
  assert.match(streaming.map(plain).join("\n"), /\{"query":"fixture"\}\n\nTool Call 0\.7s · ~9 tok\n\n\nSearch result/);
  await live.handleEvent({ type: "tool_execution_start", toolName: call.name, toolCallId: callAgain.id, args: callAgain.arguments });
  await live.handleEvent({ type: "tool_execution_end", toolCallId: callAgain.id, result: secondResult });
  const toolOnly = assistant([callLast]);
  await live.handleEvent({ type: "message_start", message: toolOnly });
  await live.handleEvent({ type: "message_update", message: toolOnly,
    assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, partial: toolOnly } });
  await live.handleEvent({ type: "tool_execution_end", toolCallId: callLast.id, result: lastResult });
  assertToolSeparators(live.chatContainer[renderChunks](100).flat(), 2);

  const afterStatus = makeMode(provider);
  afterStatus.addMessageToChat(previous);
  afterStatus.showStatus("Model ready");
  afterStatus.addMessageToChat(user);
  const withStatus = afterStatus.chatContainer[renderChunks](100).flat();
  const statusIndex = withStatus.findIndex((row) => plain(row) === "Model ready");
  const promptIndex = withStatus.findIndex((row) => plain(row) === user.content);
  assert.ok(statusIndex >= 0 && promptIndex > statusIndex);
  const between = withStatus.slice(statusIndex + 1, promptIndex);
  assert.deepEqual(between.map(isUnpaintedBlank), [true, false], "one terminal row precedes the prompt's tinted padding");
  assert.equal(plain(between[1]), "");
  assert.ok(between[1].includes(theme.getBgAnsi("userMessageBg")));

  const standard = makeMode("openai");
  standard.renderSessionItems([user, { ...lookup, provider: "openai" }, result]);
  assert.ok(standard.chatContainer.render(100).some(isUnpaintedBlank), "other providers retain ordinary spacing");
});

test("default tool cards show partial arguments as they stream", { skip: !installed }, async (t) => {
  const { theme } = await modules();
  const { ToolExecutionComponent } = await prefillToolRenderer(t);
  const { parseStreamingJson } = await load("pi-ai/dist/utils/json-parse.js");
  const cwd = process.cwd();
  const ui = { requestRender() {} };
  const card = new ToolExecutionComponent("archive_search", "search", {}, {}, { name: "archive_search" }, ui, cwd);
  const rendered = () => stripVTControlCharacters(card.render(100).join("\n"));
  assert.match(rendered(), /archive_search/);
  assert.doesNotMatch(rendered(), /\bquery\b/);

  let json = '{"source":"diary","query":"working';
  card.updateArgs(parseStreamingJson(json));
  assert.match(rendered(), /\bsource\b/);
  assert.match(rendered(), /\bdiary\b/);
  assert.match(rendered(), /\bquery\b/);
  assert.match(rendered(), /working\b/);
  assert.doesNotMatch(rendered(), /working set/);

  json += ' set","include_context":false';
  card.updateArgs(parseStreamingJson(json));
  assert.match(rendered(), /working set/);
  assert.match(rendered(), /\binclude_context\b[^\w]*false\b/);
  assert.doesNotMatch(rendered(), /Tool Call \d/);
  assert.equal(card.executionStarted, false);

  card.updateArgs(JSON.parse(json + ',"max_chars":256}'));
  card.setArgsComplete();
  card.setCallTiming({ elapsedMs: 1500, tokens: 42 });
  assert.match(rendered(), /\} *\n *\n *Tool Call 1\.5s · ~42 tok/, "call timing is padded below final arguments");
  assert.match(rendered(), /Tool Call 1\.5s · ~42 tok *\n *$/, "a pending call only has its bottom padding");
  card.setCallTiming(undefined);
  assert.doesNotMatch(rendered(), /Tool Call \d/, "a rejected provisional timing can be cleared");
  card.setCallTiming({ elapsedMs: 1500, tokens: 42 });
  card.markExecutionStarted();
  card.updateResult({ content: [{ type: "text", text: "Searching" }] }, true);
  assert.match(rendered(), /Tool Call 1\.5s · ~42 tok *\n *\n *\n *Searching/, "partial output starts two blank rows after the call timing");
  assert.doesNotMatch(rendered(), /Tool Result \d/);
  card.updateResult({ content: [{ type: "text", text: "Search complete" }], qwenToolElapsedMs: 2500 });
  assert.match(rendered(), /working set/);
  assert.match(rendered(), /\bmax_chars\b[^\w]*256\b/);
  const completedRows = card.render(100);
  const callIndex = completedRows.findIndex((row) => stripVTControlCharacters(row).trimStart().startsWith("Tool Call "));
  assert.ok(callIndex > 0);
  assert.equal(stripVTControlCharacters(completedRows[callIndex - 1]).trim(), "");
  assert.equal(stripVTControlCharacters(completedRows[callIndex + 1]).trim(), "");
  assert.equal(stripVTControlCharacters(completedRows[callIndex + 2]).trim(), "");
  for (const row of completedRows.slice(callIndex - 1, callIndex + 2)) {
    assert.ok(row.startsWith(theme.getBgAnsi("toolSuccessBg")));
  }
  for (const row of completedRows.slice(callIndex + 2)) {
    assert.ok(row.startsWith(darkToolResultBackground(theme)));
  }
  assert.match(stripVTControlCharacters(completedRows.slice(callIndex).join("\n")),
    /Tool Call 1\.5s · ~42 tok *\n *\n *\n *Search complete *\n *\n *Tool Result 2\.5s · ~4 tok/);

  const unregistered = new ToolExecutionComponent("archive_search", "old-search", { query: "saved" }, {}, undefined, ui, cwd);
  unregistered.updateResult({ content: [{ type: "text", text: "Old result" }] });
  assert.match(stripVTControlCharacters(unregistered.render(100).join("\n")), /\} *\n *\n *Old result/);
  unregistered.setCallTiming({ elapsedMs: 300, tokens: 19 });
  const historicalRows = unregistered.render(100);
  assert.match(stripVTControlCharacters(historicalRows.join("\n")),
    /Tool Call 0\.3s · ~19 tok *\n *\n *\n *Old result/);
  const historicalResultIndex = historicalRows.findIndex((row) => stripVTControlCharacters(row).trim() === "Old result");
  assert.ok(historicalRows[historicalResultIndex - 2].startsWith(theme.getBgAnsi("toolSuccessBg")));
  assert.ok(historicalRows[historicalResultIndex - 1].startsWith(darkToolResultBackground(theme)));
  assert.ok(historicalRows[historicalResultIndex].startsWith(darkToolResultBackground(theme)));

  const read = new ToolExecutionComponent("read", "read", { path: "example.txt" }, {}, undefined, ui, cwd);
  const readOutput = stripVTControlCharacters(read.render(100).join("\n"));
  assert.match(readOutput, /read example\.txt/);
  assert.doesNotMatch(readOutput, /"path"/);
});

test("generic tool cards bound previews and show saved arguments when expanded", { skip: !installed }, async (t) => {
  await modules();
  const { ToolExecutionComponent } = await prefillToolRenderer(t);
  const { SessionManager } = await load("pi-coding-agent/dist/core/session-manager.js");
  const ui = { requestRender() {} };
  const definition = { name: "archive_search" };
  const control = "\x1b]52;c;fixture\x07\u009d\u202e";
  const args = { query: "fixture ".repeat(100) + "long-query-end", control };
  const name = definition.name;
  const card = new ToolExecutionComponent(name, "search", args, {}, definition, ui, process.cwd());
  const output = (component) => component.render(160).join("\n");
  card.setExpanded(true);
  assert.doesNotMatch(output(card), /long-query-end/, "streaming args stay bounded in expanded mode");
  card.setArgsComplete();
  card.setExpanded(false);
  assert.doesNotMatch(output(card), /long-query-end/);
  card.setExpanded(true);
  assert.match(output(card), /long-query-end/);
  assert.match(stripVTControlCharacters(output(card)), /\\u001b\]52;c;fixture\\u0007\\u009d\\u202e/i);
  assert.doesNotMatch(output(card), /\x1b\]52|\x07|\u009d|\u202e/);

  const directory = await mkdtemp(join(tmpdir(), "pi-tool-preview-session-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const manager = SessionManager.create(directory, join(directory, "sessions"));
  manager.appendMessage({ role: "user", content: "Synthetic archive search" });
  manager.appendMessage({ role: "assistant", stopReason: "toolUse", content: [{
    type: "toolCall", id: "search", name, arguments: args,
  }] });
  manager.appendMessage({ role: "toolResult", toolCallId: "search", toolName: name,
    content: [{ type: "text", text: "Saved result" }] });
  const reopened = SessionManager.open(manager.getSessionFile());
  const [, assistant, result] = reopened.buildSessionContext().messages;
  const [call] = assistant.content;
  const restored = new ToolExecutionComponent(call.name, call.id, call.arguments, {}, definition, ui, directory);
  restored.updateResult(result);
  restored.setExpanded(true);
  assert.match(output(restored), /long-query-end/);
  assert.match(stripVTControlCharacters(output(restored)), /\} *\n *\n *Saved result/,
    "saved output starts one blank row after the expanded call");
});

test("exact prefill replaces estimates once on the same tool-card background without changing duration", { skip: !installed }, async (t) => {
  const { theme } = await modules();
  const { ToolExecutionComponent } = await prefillToolRenderer(t);
  const { createBashToolDefinition } = await load("pi-coding-agent/dist/core/tools/bash.js");
  const cwd = process.cwd(), definition = createBashToolDefinition(cwd);
  for (const [name, toolDefinition, isError] of [
    ["read", undefined, false], ["run_shell_command", definition, true], ["fixture", undefined, false],
  ]) {
    let renders = 0;
    const component = new ToolExecutionComponent(name, name, {}, {}, toolDefinition,
      { requestRender() { renders++; } }, cwd);
    component.updateResult({ content: [{ type: "text", text: "brief result" }], isError, qwenToolElapsedMs: 4400 });
    assert.equal(toolTimingLine(component, theme, isError), " Tool Result 4.4s · ~3 tok");
    let invalidations = 0;
    const invalidate = component.invalidate.bind(component);
    component.invalidate = () => { invalidations++; invalidate(); };
    assert.equal(component.setPrefilledTokens(600, 1), true);
    assert.equal(invalidations, 1);
    assert.equal(renders, 1);
    for (const expanded of [false, true]) {
      component.setExpanded(expanded);
      assert.equal(toolTimingLine(component, theme, isError), " Tool Result 4.4s · 600 tok prefilled");
    }
    assert.equal(component.setPrefilledTokens(600, 1), false);
    assert.equal(invalidations, 1);
    assert.equal(renders, 1);
    assert.equal(component.setPrefilledTokens(600, 2), true);
    assert.equal(toolTimingLine(component, theme, isError), " Tool Result 4.4s · 600 tok prefilled for batch");
    assert.equal(renders, 2);
    for (const [tokens, batch] of [[-1, 1], [1.5, 1], [NaN, 1], [Infinity, 1],
      [Number.MAX_SAFE_INTEGER + 1, 1], ["600", 1], [600, 0], [600, -1], [600, 1.5], [600, Infinity]]) {
      assert.equal(component.setPrefilledTokens(tokens, batch), false);
    }
    assert.equal(invalidations, 2);
    assert.equal(renders, 2);
    assert.equal(toolTimingLine(component, theme, isError), " Tool Result 4.4s · 600 tok prefilled for batch");
    assert.equal(component.setPrefilledTokens(0, 1), true);
    assert.equal(toolTimingLine(component, theme, isError), " Tool Result 4.4s · 0 tok prefilled");
    assert.equal(component.setPrefilledTokens(63, 1, 7), true);
    assert.equal(toolTimingLine(component, theme, isError), " Tool Result 4.4s · 70 tok prefilled");
    assert.equal(component.setPrefilledTokens(63, 1, 7), false);
    for (const invalid of [-1, 2.5, null, "2"]) {
      assert.equal(component.setPrefilledTokens(63, 1, invalid), false);
    }
    assert.equal(component.setPrefilledTokens(63, 2, 7), false);
    assert.equal(component.setPrefilledTokens(63, 1, 0), true);
    assert.equal(toolTimingLine(component, theme, isError), " Tool Result 4.4s · 63 tok prefilled");
  }
});

test("per-tool prefill survives reload, binds the generating batch, and charges shared tokens once",
  { skip: !installed }, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "pi-card-receipts-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    // Exercise the candidate patch even when the local installed SDK predates it.
    const runtime = join(directory, "runtime");
    execFileSync("cp", ["-a", "--reflink=auto", join(root, "../.."), runtime]);
    const patcher = fileURLToPath(new URL("../scripts/patch-pi-precontinuation-compaction", import.meta.url));
    execFileSync(patcher, ["--apply", runtime]);
    const core = join(runtime, "node_modules/@earendil-works/pi-coding-agent/dist");
    const { SessionManager } = await import(pathToFileURL(join(core, "core/session-manager.js")));
    const { InteractiveMode } = await import(pathToFileURL(join(core, "modes/interactive/interactive-mode.js")));
    const manager = SessionManager.create(directory, join(directory, "sessions"));
    const ids = ["call-a", "call-b"];
    const owner = { role: "assistant", provider: "qwen-r9700", content: ids.map(id => ({
      type: "toolCall", id, name: "fixture", arguments: {},
    })) };
    const branch = manager.appendMessage(owner);
    const appendResults = () => ids.map(id => manager.appendMessage({
      role: "toolResult", toolCallId: id, toolName: "fixture", content: [{ type: "text", text: "ok" }],
    }));
    const otherBranch = appendResults();
    manager.branch(branch);
    const resultIds = appendResults();
    manager.appendCustomEntry("diagnostic", {});
    const toolTokens = [{ toolCallId: ids[0], tokens: 0 }, { toolCallId: ids[1], tokens: 42 }];
    const observation = { toolCallIds: ids, tokens: 1042, toolTokens, sharedTokens: 1000 };
    const response = { role: "assistant", provider: "qwen-r9700", content: [] };
    Object.defineProperty(response, Symbol.for("qwen-r9700:tool-prefill:v1"), { value: observation });
    const aggregate = { toolResultEntryId: resultIds[1], tokens: 1042, batchSize: 2 };
    const receipt = { ...aggregate, sharedTokens: 1000, toolTokens: toolTokens.map((row, index) => ({
      ...row, toolResultEntryId: resultIds[index],
    })) };
    assert.deepEqual(manager.getToolPrefillReceipt(observation), receipt);
    for (const malformed of [
      { sharedTokens: -1 }, { sharedTokens: 1001 }, { sharedTokens: Number.MAX_SAFE_INTEGER + 1 },
      { toolTokens: [toolTokens[1], toolTokens[0]] }, { toolTokens: [toolTokens[0], toolTokens[0]] },
      { toolTokens: [toolTokens[0]] }, { toolTokens: [toolTokens[0], { ...toolTokens[1], tokens: 1.5 }] },
    ]) assert.deepEqual(manager.getToolPrefillReceipt({ ...observation, ...malformed }), aggregate);
    assert.equal(manager.getToolPrefillReceipt({ ...observation, toolCallIds: [ids[1], ids[0]] }), undefined);
    const calls = [];
    const live = { sessionManager: manager, observedToolPrefills: new WeakSet(), toolResultCards: new WeakMap() };
    for (const id of [...resultIds, ...otherBranch]) {
      live.toolResultCards.set(manager.getEntry(id).message, {
        setPrefilledTokens: (...args) => calls.push([id, ...args]),
      });
    }
    InteractiveMode.prototype.applyToolPrefill.call(live, response);
    InteractiveMode.prototype.applyToolPrefill.call(live, response);
    assert.deepEqual(calls, [[resultIds[0], 0, 1, undefined], [resultIds[1], 42, 1, 1000]]);
    const responseId = manager.appendMessage(response);
    const reopened = SessionManager.open(manager.getSessionFile());
    assert.deepEqual(reopened.getEntry(responseId).qwenToolPrefill, receipt);
    assert.doesNotMatch(JSON.stringify(reopened.buildSessionContext().messages), /qwenToolPrefill|toolResultEntryId|sharedTokens/);
    const entries = reopened.buildContextEntries();
    const cards = (history) => {
      let rendered;
      InteractiveMode.prototype.renderSessionEntries.call({
        sessionManager: reopened,
        renderSessionItems(_items, _options, byResult) {
          rendered = resultIds.map(id => byResult.get(reopened.getEntry(id).message));
        },
      }, history);
      return rendered;
    };
    assert.deepEqual(cards(entries), [
      { toolResultEntryId: resultIds[0], tokens: 0, batchSize: 1 },
      { toolResultEntryId: resultIds[1], tokens: 42, batchSize: 1, sharedTokens: 1000 },
    ]);
    const replaceReceipt = (patch) => entries.map(entry => entry.id === responseId
      ? { ...entry, qwenToolPrefill: { ...receipt, ...patch } } : entry);
    assert.deepEqual(cards(replaceReceipt({ sharedTokens: 999 })), [undefined, undefined]);
    assert.deepEqual(cards(replaceReceipt({
      toolTokens: [{ ...receipt.toolTokens[0], toolResultEntryId: otherBranch[0] }, receipt.toolTokens[1]],
    })), [undefined, undefined]);
  });

test("prefill receipts without a historical duration do not invent execution time", { skip: !installed }, async (t) => {
  await modules();
  const { ToolExecutionComponent } = await prefillToolRenderer(t);
  let renders = 0;
  const component = new ToolExecutionComponent("fixture", "old-result", {}, {}, undefined,
    { requestRender() { renders++; } }, process.cwd());
  component.updateResult({ content: [{ type: "text", text: "historical result" }] });
  assert.equal(component.setPrefilledTokens(1200, 3), true);
  const output = stripVTControlCharacters(component.render(100).join("\n"));
  assert.match(output, /Tool Result 1,200 tok prefilled for batch/);
  assert.doesNotMatch(output, /\b\d+(?:\.\d+)?s\b|undefined|NaN/);
  assert.equal(renders, 1);
  assert.equal(component.setPrefilledTokens(998, 1, 15), true);
  const sharedOutput = stripVTControlCharacters(component.render(100).join("\n"));
  assert.match(sharedOutput, /Tool Result 1,013 tok prefilled/);
  assert.doesNotMatch(sharedOutput, /\b\d+(?:\.\d+)?s\b|shared tok/);
  component.updateResult({ content: [{ type: "text", text: "historical result" }], qwenToolElapsedMs: 4400 });
  assert.match(stripVTControlCharacters(component.render(100).join("\n")), /Tool Result 4\.4s · 1,013 tok prefilled/);
});

test("completed tool timers stay on the card and estimate only the final model-facing result", { skip: !installed }, async () => {
  const { theme } = await modules();
  const { ToolExecutionComponent } = await load("pi-coding-agent/dist/modes/interactive/components/tool-execution.js");
  const { createBashToolDefinition } = await load("pi-coding-agent/dist/core/tools/bash.js");
  const cwd = process.cwd();
  const ui = { requestRender() {} };
  const bash = createBashToolDefinition(cwd);
  const result = { content: [{ type: "text", text: "brief result" }], details: { archived: "x".repeat(10_000) } };
  const partial = { content: [{ type: "text", text: "raw output\n".repeat(1000) }] };
  for (const [name, definition, isError] of [
    ["bash", undefined, false], ["run_shell_command", bash, true], ["read", undefined, false],
  ]) {
    const tool = new ToolExecutionComponent(name, name, { command: "true", path: "synthetic" }, {}, definition, ui, cwd);
    tool.markExecutionStarted();
    tool.updateResult(partial, true);
    let pending;
    try {
      pending = stripVTControlCharacters(tool.render(100).join("\n"));
    } finally {
      tool.updateResult({ ...result, isError });
    }
    assert.doesNotMatch(pending, /\bTool (?:Call|Result) \d|\b\d+ tok\b/);
    if (name !== "read") assert.match(pending, /Elapsed \d+\.\ds/);
    for (const expanded of [false, true]) {
      tool.setExpanded(expanded);
      assert.match(toolTimingLine(tool, theme, isError), /^ Tool Result \d+\.\ds · ~3 tok$/);
    }
  }
  const restored = new ToolExecutionComponent("read", "restored", { path: "synthetic" }, {}, undefined, ui, cwd);
  restored.updateResult(result);
  assert.doesNotMatch(stripVTControlCharacters(restored.render(100).join("\n")), /\bTool (?:Call|Result) \d/);
});

test("completed tool timers survive a saved session reopening", { skip: !installed }, async (t) => {
  const { theme } = await modules();
  const { runAgentLoop } = await load("pi-agent-core/dist/agent-loop.js");
  const { SessionManager } = await load("pi-coding-agent/dist/core/session-manager.js");
  const { ToolExecutionComponent } = await load("pi-coding-agent/dist/modes/interactive/components/tool-execution.js");
  const { projectSimpleOpenAICompletions } = await load("pi-ai/dist/api/openai-completions.js");
  const directory = await mkdtemp(join(tmpdir(), "pi-tool-timing-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const model = { id: "fixture", api: "openai-completions", provider: "openai", input: ["text"],
    reasoning: false, contextWindow: 16_000, maxTokens: 4096, baseUrl: "http://fixture.invalid/v1" };
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const ui = { requestRender() {} };
  let now = 1000;
  t.mock.method(globalThis.performance, "now", () => now);
  const tools = ["fixture_success", "fixture_error"].map((name) => ({
    name, description: "A synthetic tool", parameters: { type: "object", properties: {} },
    execute: async () => {
      now += 150.4;
      if (name === "fixture_error") throw new Error("Synthetic execution failure");
      return { content: [{ type: "text", text: "Uncondensed result" }], details: {} };
    },
  }));
  const calls = tools.map(({ name }, index) => ({ type: "toolCall", id: `tool-${index}`, name, arguments: {} }));

  for (const toolExecution of ["sequential", "parallel"]) {
    const sessionDirectory = join(directory, toolExecution);
    const manager = SessionManager.create(directory, sessionDirectory);
    const context = { systemPrompt: "Synthetic tool timing", messages: [], tools };
    const cards = new Map();
    const completed = new Map();
    let requests = 0;
    await runAgentLoop([{ role: "user", content: "Run the synthetic tools", timestamp: 1 }], context, {
      model, toolExecution, convertToLlm: (messages) => messages,
      afterToolCall: () => ({ content: [{ type: "text", text: "brief result" }] }),
    }, async (event) => {
      if (event.type === "message_end") manager.appendMessage(event.message);
      if (event.type === "tool_execution_start") {
        const card = new ToolExecutionComponent(event.toolName, event.toolCallId, {}, {}, undefined, ui, directory);
        card.markExecutionStarted();
        cards.set(event.toolCallId, card);
      }
      if (event.type === "tool_execution_end") {
        completed.set(event.toolCallId, event);
        cards.get(event.toolCallId).updateResult({ ...event.result, isError: event.isError });
      }
    }, undefined, async () => {
      const isFirst = requests++ === 0;
      const message = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
        content: isFirst ? calls : [{ type: "text", text: "Finished" }],
        stopReason: isFirst ? "toolUse" : "stop", timestamp: requests + 1, usage };
      return {
        async *[Symbol.asyncIterator]() { yield { type: "done", message }; },
        async result() { return message; },
      };
    });

    const filename = manager.getSessionFile();
    const original = await readFile(filename);
    const reopened = SessionManager.open(filename, sessionDirectory);
    const messages = reopened.buildSessionContext().messages;
    const results = messages.filter((message) => message.role === "toolResult");
    assert.equal(results.length, 2, toolExecution);
    for (const message of results) {
      const { toolCallId, toolName, qwenToolElapsedMs, isError } = message;
      assert.ok(Number.isSafeInteger(qwenToolElapsedMs) && qwenToolElapsedMs > 0, "elapsed time was saved as integer milliseconds");
      if (toolExecution === "sequential") assert.equal(qwenToolElapsedMs, 150, "the recorded interval is rounded");
      assert.equal(qwenToolElapsedMs, completed.get(toolCallId).result.qwenToolElapsedMs);
      assert.equal(isError, toolName === "fixture_error");
      const restored = new ToolExecutionComponent(toolName, toolCallId, {}, {}, undefined, ui, directory);
      restored.updateResult(message);
      const expected = ` Tool Result ${(qwenToolElapsedMs / 1000).toFixed(1)}s · ~3 tok`;
      assert.equal(toolTimingLine(restored, theme, isError), expected);
      assert.equal(toolTimingLine(cards.get(toolCallId), theme, isError), expected);
    }
    const withoutTiming = messages.map(({ qwenToolElapsedMs, ...message }) => message);
    const wire = (messages) => JSON.stringify(projectSimpleOpenAICompletions(model, { ...context, messages }, {}));
    assert.equal(wire(messages), wire(withoutTiming), "display timing does not change the provider payload");
    assert.deepEqual(await readFile(filename), original, "reopening and rendering do not write to the transcript");
  }
});

test("streaming Markdown matches Pi's canonical render at syntax transitions", { skip: !installed }, async () => {
  const { Markdown, markdownTheme } = await modules();
  const style = { color: markdownTheme.italic, italic: true };
  const texts = [
    ["A heading on", " two lines\nsecond line", "\n---\n", "\n**after**"],
    ["Stable paragraph.\n\n| a | b |\n", "|---|", "---|\n| x | y |\n", "| p | q |\n", "\nA second paragraph.\n"],
    ["Prose paragraph.\n\n- item one\n", "\n  continued item\n", "  - nested **item**\n", "- second\n", "\nFollow up.\n"],
    ["Opening text.\n\n\`\`\`js\nlet val", "ue = 0;\n\`", "\`", "\`\n", "\nA paragraph.\n"],
    ["See [existing][ref].\n\nText.\n\nAnother paragraph.\n", "\nFourth paragraph.\n\n", "[ref]: https://example.com\n"],
    ["A *long\n", "spanning emphasis*.\n\n", "> quote line\n", "> second line\n\n", "Unicode e\u0301 界 🤝.\n"],
    ["Long\tword with tabs.\r\n\r\nNext text.\r", "\n", "\nNew block.\n"],
    ["An equation with $x^", "2$ and inline code \`x", " + y\`.\n\n", "$$\nx+1\n", "$$\n\nNew paragraph."],
  ];
  for (const parts of texts) {
    const stream = new Markdown("", 1, 0, markdownTheme, style, { streamingAppend: true });
    let text = "";
    for (const part of parts) {
      text += part;
      const baseline = new Markdown(text, 1, 0, markdownTheme, style);
      stream.setStreamingText(text);
      for (const width of [110, 41, 110]) {
        assert.deepEqual(stream[renderChunks](width).flat(), baseline.render(width), JSON.stringify(text));
      }
    }
    stream.setStreamingText("Replacement after compaction.");
    assert.deepEqual(stream.render(110), new Markdown("Replacement after compaction.", 1, 0, markdownTheme, style).render(110));
  }
});

test("one growing long paragraph reuses displayed rows without truncating it", { skip: !installed }, async () => {
  const { Markdown, markdownTheme } = await modules();
  const stream = new Markdown("", 1, 0, markdownTheme, undefined, { streamingAppend: true });
  const text = Array.from({ length: 1400 }, (_, i) => line(i)).join("\n");
  stream.setStreamingText(text);
  const first = stream[renderChunks](110);
  const extended = text + "\n" + line(1400);
  stream.setStreamingText(extended);
  const second = stream[renderChunks](110);
  const unchangedRows = second.filter((rows) => Object.isFrozen(rows) && first.includes(rows))
    .reduce((count, rows) => count + rows.length, 0);
  assert.ok(unchangedRows >= 1272, String(unchangedRows));
  const baseline = new Markdown(extended, 1, 0, markdownTheme);
  assert.deepEqual(second.flat(), baseline.render(110));
  // A new Setext underline may legitimately change the whole open paragraph.
  stream.setStreamingText(extended + "\n---\n");
  baseline.setText(extended + "\n---\n");
  assert.deepEqual(stream.render(110), baseline.render(110));
});

test("assistant streaming stays in normal scrollback with stock terminal output", { skip: !installed }, async () => {
  const { AssistantMessageComponent, Container, Text, TuiMainScreen } = await modules();
  function frame(plain) {
    const writes = [];
    const terminal = { columns: 106, rows: 19, write: (text) => writes.push(text), hideCursor() {}, showCursor() {} };
    const ui = new TuiMainScreen(terminal);
    if (plain) {
      // Use the legacy frame path while preserving its ordinary child output.
      ui.render = (width) => Container.prototype.render.call(ui, width);
    }
    const chat = new Container();
    const assistant = new AssistantMessageComponent();
    const editor = new Text("Editor", 1, 0);
    chat.addChild(assistant);
    ui.addChild(new Text("Synthetic session", 1, 0));
    ui.addChild(chat);
    ui.addChild(editor);
    return { ui, assistant, terminal, writes, editor };
  }
  const incremental = frame(false);
  const baseline = frame(true);
  let text = Array.from({ length: 240 }, (_, index) => line(index)).join("\n");
  const first = thinking(text);
  for (const view of [incremental, baseline]) {
    view.assistant.updateContent(first, true);
    view.ui.renderNow();
  }
  assert.ok(incremental.writes.join("").includes("Step 0 checks"));
  let shared = 0;
  for (let index = 240; index < 246; index++) {
    const prior = incremental.assistant[renderChunks](106);
    text += "\n" + line(index);
    const message = thinking(text);
    for (const view of [incremental, baseline]) {
      view.writes.length = 0;
      view.assistant.updateContent(message, true);
      view.editor.setText("Editor " + index);
      view.ui.renderNow();
    }
    shared += incremental.assistant[renderChunks](106).filter((rows) => prior.includes(rows)).length;
    assert.equal(incremental.assistant.lastMessage, message);
    assert.deepEqual(incremental.ui.previousLines, baseline.ui.previousLines);
    assert.deepEqual(incremental.writes, baseline.writes);
    assert.ok(!incremental.writes.join("").includes("\x1b[3J"));
    assert.ok(!incremental.writes.join("").includes("Step 0 checks"));
    assert.ok(incremental.writes.join("").includes("Step " + index + " checks"));
  }
  assert.ok(shared > 0);
  for (const view of [incremental, baseline]) {
    view.writes.length = 0;
    view.assistant.updateContent(thinking(text), false);
    view.terminal.columns = 81;
    view.ui.renderNow();
    view.assistant.setHideThinkingBlock(true);
    view.ui.renderNow();
    view.assistant.setHideThinkingBlock(false);
    view.ui.renderNow();
  }
  assert.deepEqual(incremental.ui.previousLines, baseline.ui.previousLines);
  assert.deepEqual(incremental.writes, baseline.writes);
});

test("structural Markdown updates preserve written scrollback and refresh the visible answer", { skip: !installed }, async () => {
  const { AssistantMessageComponent, Text, TuiMainScreen, markdownTheme } = await modules();
  const writes = [];
  const terminal = { columns: 72, rows: 20, write: (data) => writes.push(data), hideCursor() {}, showCursor() {} };
  const ui = new TuiMainScreen(terminal);
  const assistant = new AssistantMessageComponent(undefined, false, markdownTheme);
  const editor = new Text("Editor", 0, 0);
  ui.addChild(assistant);
  ui.addChild(editor);

  const reference = "long-reference-label-for-testing-reflows-across-rows";
  const paragraphs = Array.from({ length: 80 }, (_, i) => `Paragraph-fixture-${100 + i}.`);
  let text = `Opening [earlier link][${reference}]. Repeat [another link][${reference}].\n\n` +
    paragraphs.join("\n\n") + `\n\nVisible [recent link][${reference}].`;
  const transcript = () => stripVTControlCharacters(ui.previousLines.join("\n")).replace(/\s+/g, " ");
  const render = (streaming = true, force = false) => {
    writes.length = 0;
    const message = { role: "assistant", provider: "qwen-r9700", content: [{ type: "text", text }] };
    if (!streaming) message.qwenResponseMetrics = { total: { elapsedMs: 2500, tokens: 400 } };
    assistant.updateContent(message, streaming);
    ui.renderNow(force);
    assert.equal(assistant.lastMessage.content[0].text, text);
    return writes.join("");
  };
  const verifyParagraphs = () =>
    assert.deepEqual(transcript().match(/Paragraph-fixture-\d{3}\./g), paragraphs);
  const assertNoReplay = (bytes, reason) => {
    assert.ok(!bytes.includes("\x1b[3J"), reason);
    assert.ok(!bytes.includes(paragraphs[0]), "terminal writes must not duplicate committed history");
  };

  render();
  assert.match(transcript(), /\[earlier link\]/);
  assert.match(transcript(), /\[recent link\]/);
  text += "\n\nThis [local link][visible] is still onscreen.";
  assertNoReplay(render(), "a plain append must not clear scrollback");
  assert.match(transcript(), /\[local link\]/);
  text += "\n\n[visible]: https://example.invalid/local";
  assertNoReplay(render(), "a visible-only Markdown change must not clear scrollback");
  assert.match(transcript(), /This local link is still onscreen\./);
  const boundary = ui.previousViewportTop;
  assert.ok(boundary > 100);
  const committed = ui.previousLines.slice(0, boundary);

  text += `\n\n[${reference}]: https://example.invalid/\n\nTail after the definition.`;
  assertNoReplay(render(), "a reflow of an old reference must not clear scrollback");
  assert.deepEqual(ui.previousLines.slice(0, boundary), committed);
  assert.match(transcript(), /recent link/, "the already-streamed tail remains intact");
  assert.match(transcript(), /Tail after the definition\./);
  verifyParagraphs();

  text += "\n\nLast streamed paragraph.";
  assertNoReplay(render(), "a new streamed paragraph still reaches the visible tail");
  assertNoReplay(render(false), "final Markdown and timing must not clear scrollback");
  assert.deepEqual(ui.previousLines.slice(0, boundary), committed);
  assert.match(transcript(), /Last streamed paragraph\./);
  assert.match(transcript(), /Total 2\.5s · 400 tok generated/);
  verifyParagraphs();

  editor.setText("Next prompt");
  writes.length = 0;
  ui.renderNow();
  assertNoReplay(writes.join(""), "an idle footer or editor update must not replay the old answer");
  assert.match(transcript(), /Next prompt/);
  verifyParagraphs();

  terminal.columns = 90;
  assert.ok(render(false).includes("\x1b[3J"), "a real resize still reflows and redraws the transcript");
  assert.match(transcript(), /Opening earlier link\./);
  verifyParagraphs();
  assert.ok(render(false, true).includes("\x1b[3J"), "an explicit redraw remains available");
  verifyParagraphs();
});

test("an open Markdown block can change syntax without replaying or losing streamed text", { skip: !installed }, async () => {
  const { AssistantMessageComponent, TuiMainScreen, markdownTheme } = await modules();
  const writes = [];
  const terminal = { columns: 72, rows: 20, write: (data) => writes.push(data), hideCursor() {}, showCursor() {} };
  const ui = new TuiMainScreen(terminal);
  const assistant = new AssistantMessageComponent(undefined, false, markdownTheme);
  ui.addChild(assistant);

  const markers = Array.from({ length: 160 }, (_, i) => `Syntax-fixture-${100 + i}`);
  let text = markers.map((marker) => `${marker} belongs to the same paragraph.`).join("\n");
  const render = (streaming = true) => {
    writes.length = 0;
    assistant.updateContent({ role: "assistant", provider: "qwen-r9700", content: [{ type: "text", text }] }, streaming);
    ui.renderNow();
    const transcript = stripVTControlCharacters(ui.previousLines.join("\n")).replace(/\s+/g, " ");
    assert.deepEqual(transcript.match(/Syntax-fixture-\d{3}/g), markers);
    return { transcript, bytes: writes.join("") };
  };

  render();
  const prefix = ui.previousLines.slice(0, ui.previousViewportTop);
  assert.ok(prefix.length > 100);
  // This Setext underline can restyle the entire open paragraph, including
  // rows already in terminal scrollback, leaving no same-style anchor there.
  text += "\n---\n\nNew streamed continuation.";
  let frame = render();
  assert.ok(!frame.bytes.includes("\x1b[3J"));
  assert.ok(!frame.bytes.includes(markers[0]));
  assert.deepEqual(ui.previousLines.slice(0, prefix.length), prefix);
  assert.match(frame.transcript, /New streamed continuation\./);
  text += " This sentence was appended after the syntax change.";
  frame = render(false);
  assert.ok(!frame.bytes.includes("\x1b[3J"));
  assert.match(frame.transcript, /New streamed continuation\. This sentence was appended after the syntax change\./);
  assert.equal(assistant.lastMessage.content[0].text, text);
});

test("fullscreen retains its own scroll position through streamed appends and resize", { skip: !installed }, async () => {
  const { ScrollView, TuiAltScreen } = await modules();
  const terminal = { columns: 70, rows: 25, write() {} };
  const ui = new TuiAltScreen(terminal);
  const paragraphs = Array.from({ length: 200 }, (_, i) => `Synthetic fullscreen row ${i}`);
  const view = new ScrollView({ render: () => paragraphs, invalidate() {} }, { follow: "end", primary: true });
  ui.requestRender = () => {};
  ui.altScreenActive = true;
  ui.setLayoutRoot(view);
  ui.renderNow();
  ui.scrollBy(-120);
  const anchor = view.scrollTop;
  assert.equal(anchor, 55);
  assert.equal(ui.isFollowingOutput, false);
  for (let i = 0; i < 5; i++) {
    paragraphs.push(`Streamed row ${i}`);
    ui.renderNow();
    assert.equal(view.scrollTop, anchor);
  }
  terminal.rows = 30;
  ui.renderNow();
  assert.equal(view.scrollTop, anchor);
});

test("visible answer rows remain incremental with Pi's default Mermaid transformer and still match final rendering", { skip: !installed }, async () => {
  const { AssistantMessageComponent, markdownTheme, theme } = await modules();
  const { createMermaidMarkdownTransformer } = await load("pi-coding-agent/dist/modes/interactive/components/mermaid.js");
  let mode = "streaming";
  const mermaid = createMermaidMarkdownTransformer({ getMode: () => mode, theme });
  const custom = (text, context) => mermaid(text, context);
  const view = (transformers) => new AssistantMessageComponent(undefined, false, markdownTheme, "Thinking...", 1, transformers);
  const current = view([mermaid]), reference = view([custom]);
  const source = Array.from({ length: 270 }, (_, i) => line(i)).join("\n\n");
  let text = source;
  const snapshot = (text) => ({ role: "assistant", content: [{ type: "text", text }] });
  const frame = (streaming = true, width = 88) => {
    const message = snapshot(text);
    current.updateContent(message, streaming);
    reference.updateContent(message, streaming);
    const chunks = current[renderChunks](width);
    assert.deepEqual(chunks.flat(), reference[renderChunks](width).flat());
    return chunks;
  };
  const first = frame();
  text += "\n\nOne more paragraph.";
  assert.ok(frame().some((rows) => first.includes(rows) && rows.length >= 128));
  // Retain the original Mermaid transform for actual diagrams, unusual Markdown
  // and narrower terminal widths, including a switch out of streamed diagrams.
  text += "\n\nA list\n\n- initial\n- data\n\n~~~MeRmAiD\ngraph TD\n A-->B\n~~~";
  frame();
  frame(true, 18);
  text += "\n\nUse a [reference][x].\n\n[x]: https://example.com\n\n[x]: https://example.org";
  frame();
  mode = "final";
  frame();
  frame(false);
  text = "Replacement\r\n\r\n\tfirst. ";
  frame();

  const customView = view([(text, context) => context.isStreaming ? "custom preview" : "custom final"]);
  customView.updateContent(snapshot("Initial"), true);
  assert.match(stripVTControlCharacters(customView.render(80).join("")), /custom preview/);
  customView.updateContent(snapshot("Initial"), false);
  assert.match(stripVTControlCharacters(customView.render(80).join("")), /custom final/);
});

test("usage-only frames retain footer and exact prefill updates without rebuilding either tool card", { skip: !installed }, async () => {
  const { InteractiveMode } = await load("pi-coding-agent/dist/modes/interactive/interactive-mode.js");
  const names = ["first", "second"], seen = [], bodies = [], prefills = [], timings = [], previews = [], commits = [];
  let renders = 0;
  const mode = Object.create(InteractiveMode.prototype);
  Object.assign(mode, { isInitialized: true, pendingTools: new Map(names.map((id) => [id, {
    toolName: "read_file",
    updateArgs: (args, committed) => {
      seen.push([id, args]);
      if (committed) commits.push(id);
    },
    setArgumentPreview: (text) => previews.push([id, text]),
    setCallTiming: (timing) => timings.push([id, timing]),
  }])), footer: { invalidate() {} }, ui: { requestRender() { renders++; } },
    streamingComponent: { updateContent: (msg) => bodies.push(msg) },
    applyToolPrefill: (msg) => prefills.push(msg),
  });
  const content = names.map((id) => ({ type: "toolCall", id, name: "read_file", arguments: { path: id } }));
  const timing = { id: names[0], elapsedMs: 700, tokens: 9 };
  const msg = { role: "assistant", provider: "qwen-r9700", content, qwenResponseMetrics: { toolCalls: [timing] } };
  const submit = (type, contentIndex) => mode.handleEvent({ type: "message_update", message: msg,
    assistantMessageEvent: { type, contentIndex, partial: msg } });
  await submit("usage_update");
  assert.equal(mode.streamingMessage, msg);
  assert.deepEqual(prefills, [msg]);
  assert.equal(renders, 1);
  assert.equal(bodies.length, 0);
  assert.deepEqual(seen, []);
  assert.deepEqual(timings, []);
  await submit("toolcall_delta", 1);
  await submit("toolcall_end", 0);
  assert.deepEqual(seen, [["second", content[1].arguments], ["first", content[0].arguments]]);
  assert.deepEqual(timings, [["first", timing]]);
  assert.equal(bodies.length, 0);
  msg.content.push({ type: "text", text: "continued" });
  await submit("text_delta", 2);
  assert.equal(bodies.length, 1);
  assert.equal(seen.length, 2);
  await mode.handleEvent({ type: "message_update", message: msg, assistantMessageEvent: {
    type: "usage_update", partial: msg, [Symbol.for("qwen-r9700:generated-block-tokens:v1")]: { text: 1 },
  } });
  assert.equal(bodies.length, 2, "a generated block count redraws the assistant immediately");
  assert.equal(seen.length, 2, "generated block counts do not rebuild tool cards");
  await mode.handleEvent({ type: "message_update", message: msg, assistantMessageEvent: {
    type: "usage_update", partial: msg,
    [Symbol.for("qwen-r9700:tool-argument-previews:v1")]: [
      { id: "second", name: "read_file", text: '{"path":"draft' },
      { id: "first", name: "wrong_tool", text: "ignored" },
      { id: "missing", name: "read_file", text: "ignored" },
    ],
  } });
  assert.deepEqual(previews, [["second", '{"path":"draft']]);
  assert.equal(seen.length, 2, "previews do not substitute the canonical argument object");
  assert.equal(bodies.length, 2, "previews do not rebuild the assistant body");
  await mode.handleEvent({ type: "message_update", message: msg, assistantMessageEvent: {
    type: "toolcall_delta", contentIndex: 1, partial: msg, delta: '"path":"complete"}',
  } });
  assert.deepEqual(commits, ["first", "second"], "real deltas clear previews on the exact affected card");
});
