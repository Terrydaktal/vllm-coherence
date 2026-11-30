import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";

const root = process.env.QWEN_TEST_PI_ROOT ??
  join(homedir(), ".local/share/qwen-r9700/pi/0.84.2/node_modules/@earendil-works");
const installed = existsSync(join(root, "pi-tui/dist/index.js"));
const renderChunks = Symbol.for("pi.tui.renderChunks");
const modules = async () => {
  const load = (name) => import(pathToFileURL(join(root, name)));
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
