import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { availableParallelism, homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { findPaths, searchContents, searchExecutable } from "../integrations/pi/qwen-dedicated-search.mjs";

const sdkRoot = process.env.QWEN_TEST_PI_ROOT ?? join(homedir(), ".local/share/qwen-r9700/pi/0.84.2/node_modules/@earendil-works");
const sdkAvailable = fs.existsSync(join(sdkRoot, "pi-coding-agent/dist/core/tools/index.js"));
const linuxSdk = { skip: process.platform !== "linux" || !sdkAvailable };
const sdk = async () => import(pathToFileURL(join(sdkRoot, "pi-coding-agent/dist/core/tools/index.js")));
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "qwen-dedicated-search-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("rg tool preserves actual Pi matches, truncation, overlapping and trailing context, encodings and line endings", linuxSdk, async t => {
  const root = await fixture(t), formatting = await sdk();
  const native = formatting.createGrepToolDefinition(root);
  const cases = [
    ["adjacent", "a\nHIT one\nHIT two\nb\n", [0, 1, 2], 100],
    ["disjoint", "HIT one\n" + "unmatched\n".repeat(15000) + "HIT two\n", [0, 1, 3], 2],
    ["lone-cr-outside-window", "unseen\rpiece\n" + "row\n".repeat(100) + "HIT\nafter", [1, 3], 2],
    ["crlf-only", "zero\r\nHIT\r\nbottom\r\n", [1, 3], 1],
    ["only-bom", "\ufeffHIT\ngood\n", [1, 3], 2],
    ["lone-cr-eof", "first\nHIT\r", [1, 3], 2],
    ["last-only", "a\nHIT one\nHIT two\ncontext after matches\n", [1, 3], 1],
    ["cr-bom", "\ufeffline one\rline two\nHIT\r\nlast\r", [0, 1, 2], 3],
    ["bare-cr-at-chunk-end", "a".repeat(65535) + "\r\nHIT\nlast", [1], 1],
    ["invalid-utf8", Buffer.from([72, 73, 84, 255, 10, 122, 10]), [0, 1], 2],
    ["utf16", Buffer.from("\ufeffpre\nHIT\n", "utf16le"), [0, 2], 1],
    ["overlong", ("HIT" + "long".repeat(300) + "\n").repeat(115), [0, 1], 110],
    ["empty", "", [0, 1], 1],
    ["no-terminal-newline", "HIT", [1], 1],
  ];
  for (const [path, contents, contexts, limit] of cases) {
    await writeFile(join(root, path), contents);
    for (const context of contexts) {
      const args = { pattern: "hit", literal: true, ignoreCase: true, path, context, limit };
      const expected = await native.execute("oracle", args);
      assert.deepEqual(await searchContents("rg", args, root, undefined, formatting), expected, path + "/" + context);
    }
  }
  for (const literal of [true, false]) {
    const path = "regex-symbols";
    await writeFile(join(root, path), "before\n[a.b]\naxb\nafter");
    const args = { path, pattern: "[a.b]", literal, context: 1, limit: 8 };
    assert.deepEqual(await searchContents("rg", args, root, undefined, formatting), await native.execute("sdk", args));
  }
  await assert.rejects(searchContents("rg", { path: ".", pattern: "[" }, root, undefined, formatting), /regex parse error/);
  await assert.rejects(searchContents("rg", { path: "missing", pattern: "x" }, root, undefined, formatting), /Path not found/);
});

test("one early hit with trailing context uses the rg window without rescanning a large file", linuxSdk, async t => {
  const root = await fixture(t), formatting = await sdk();
  const path = join(root, "large.txt");
  await writeFile(path, "needle\nsecond\nthird\n" + "0123456789012345678901234567890\n".repeat(262144));
  const openStream = fs.createReadStream;
  const reads = [];
  const mock = t.mock.method(fs, "createReadStream", (file, options) => {
    const stream = openStream(file, options);
    if (file === path) reads.push(stream);
    return stream;
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const args = { pattern: "needle", path, context: 2, limit: 1 };
  const actual = await searchContents("rg", args, root, undefined, formatting);
  assert.deepEqual(actual, await formatting.createGrepToolDefinition(root).execute("native", args));
  assert.equal(reads.length, 0, "no extra file stream for the matched rows");
});

test("fd and rg choose workers without an extra executable invocation, keep Pi native outputs and handle aborts", linuxSdk, async t => {
  const root = await fixture(t), formatting = await sdk();
  const native = formatting.createFindToolDefinition(root);
  await mkdir(join(root, "src"));
  await mkdir(join(root, ".git"));
  await mkdir(join(root, "bin"));
  await writeFile(join(root, ".gitignore"), "ignored.txt\n");
  await writeFile(join(root, "ignored.txt"), "hit");
  await writeFile(join(root, "src/file.txt"), "hit");
  const binaries = {};
  for (const name of ["fd", "rg"]) {
    const real = searchExecutable(name, join(root, "empty"));
    assert.ok(real);
    // Managed binaries capture argv while the real tool still performs every search.
    const script = '#!/bin/sh\nprintf "%s\\n" "$*" >> "' + root + '/calls"\nexec "' + real + '" "$@"\n';
    await writeFile(join(root, "bin", name), script, { mode: 0o700 });
    binaries[name] = searchExecutable(name, root);
    assert.equal(binaries[name], join(root, "bin", name));
  }
  const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(() => {
    if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  });
  const { DefaultResourceLoader } = await import(pathToFileURL(join(sdkRoot, "pi-coding-agent/dist/core/resource-loader.js")));
  const { SettingsManager } = await import(pathToFileURL(join(sdkRoot, "pi-coding-agent/dist/core/settings-manager.js")));
  const loader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager: SettingsManager.inMemory(),
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    additionalExtensionPaths: [fileURLToPath(new URL("../integrations/pi/qwen-tool-names.ts", import.meta.url))] });
  await loader.reload();
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors, []);
  const invoke = (name, args) => loaded.extensions[0].tools.get(name).definition.execute(
    "test", args, undefined, undefined, { cwd: root, model: { provider: "qwen-r9700" } });
  for (const pattern of ["src/*.txt", "file.txt", "missing", "src/"]) {
    const args = { pattern, limit: 1 };
    assert.deepEqual(await invoke("find_files", args), await native.execute("native", args));
  }
  const ctl = new AbortController(); ctl.abort();
  await assert.rejects(findPaths(binaries.fd, { pattern: "*" }, root, ctl.signal, formatting), /Operation aborted/);
  await assert.rejects(searchContents(binaries.rg, { pattern: "x" }, root, ctl.signal, formatting), /Operation aborted/);
  await invoke("search_file_contents", { pattern: "hit", path: "src/file.txt" });
  await invoke("search_file_contents", { pattern: "hit", path: "src" });
  await invoke("search_file_contents", { pattern: "hit", path: "src", files_only: true });
  const calls = fs.readFileSync(join(root, "calls"), "utf8").trimEnd().split("\n");
  assert.equal(calls.length, 7);
  assert.ok(calls.slice(0, 2).every(c => c.startsWith("--threads 1 ")));
  assert.ok(calls.slice(2, 4).every(c => c.startsWith("--threads ")));
  assert.ok(calls[4].startsWith("--threads 1 "));
  assert.ok(calls.slice(5).every(c => c.startsWith("--threads " + Math.min(4, availableParallelism()) + " ")));
  assert.ok(calls.every(c => !c.includes("--version")));
});


test("large text pages match the installed SDK through changes and unsupported cases", linuxSdk, async t => {
  const root = await fixture(t), formatting = await sdk();
  const { readIndexedTextPage } = await import("../integrations/pi/qwen-indexed-read.mjs");
  const native = formatting.createReadToolDefinition(root), path = "transcript.txt", file = join(root, path);
  const good = "✓" + "word ".repeat(12) + "\r\n";
  const base = good.repeat(25000) + "trailing row\n";
  await writeFile(file, base);
  const params = { path, offset: 23002, limit: 50 };
  const oracle = args => native.execute("sdk", args);
  const read = (args, signal) => readIndexedTextPage(args, root, signal, formatting);
  assert.equal(await read(params), undefined, "first read stays native");
  for (const [offset, limit] of [[1,2], [128,2000], [8385,1], [23002,50], [25000,4], [25002,1]]) {
    const args = { path, offset, limit };
    const got = await read(args);
    if (offset === 128) assert.equal(got, undefined, "byte-truncated pages retain SDK output and metadata");
    else assert.deepEqual(got, await oracle(args));
  }
  const ctl = new AbortController(); ctl.abort();
  await assert.rejects(read(params, ctl.signal), /aborted/);
  for (const illegal of [{ offset:0 }, { offset:99999 }, { limit:0 }, { limit:2.5 }, { limit:undefined }, { path:"@"+path }]) {
    assert.equal(await read({ ...params, ...illegal }), undefined);
  }
  const changed = base.replaceAll("word", "TERM");
  await writeFile(file, changed); // Same size, same path, new contents.
  assert.equal(await read(params), undefined);
  assert.deepEqual(await read(params), await oracle(params));
  const replacement = join(root, "replacement.txt");
  await writeFile(replacement, Buffer.concat([Buffer.from(changed), Buffer.from([0xff, 0x61, 10])]));
  await fs.promises.rename(replacement, file);
  const last = { path, offset:25002, limit:2 };
  assert.equal(await read(last), undefined);
  assert.deepEqual(await read(last), await oracle(last));
  await writeFile(file, Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(2*1024*1024)]));
  assert.equal(await read(params), undefined);
  assert.equal(await read(params), undefined, "magic, independent of extension, delegates to Pi's image processing");
});
