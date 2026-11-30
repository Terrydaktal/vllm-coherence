import assert from "node:assert/strict";
import { constants } from "node:fs";
import { access, chmod, link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { createToolCycleRecorder, TOOL_CYCLE_SCHEMA } from "../integrations/pi/qwen-tool-cycle-recorder.mjs";

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "qwen-tool-cycle-recorder-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
const records = async (path) => (await readFile(path, "utf8")).trim().split("\n").map((line) => JSON.parse(line));

test("enqueue is filesystem-free and persisted rows are private immutable snapshots", async (t) => {
  const root = await fixture(t), directory = join(root, "diagnostics");
  const scheduled = [];
  const recorder = createToolCycleRecorder({ directory, now: () => 1234, schedule: (callback) => scheduled.push(callback) });
  assert.match(basename(recorder.path), new RegExp(`^pi-tool-cycle-${process.pid}-[0-9a-f]{32}\\.jsonl$`));
  const row = { cycle: 7, tools: [{ duration_ms: 123 }], schema: "untrusted", pid: -1, trace_id: "untrusted", sequence: -1 };
  assert.equal(recorder.record(row), true);
  row.tools[0].duration_ms = 999;
  assert.equal(scheduled.length, 1);
  await assert.rejects(access(directory), { code: "ENOENT" });
  await recorder.flush();
  const [written] = await records(recorder.path);
  assert.equal(written.schema, TOOL_CYCLE_SCHEMA);
  assert.equal(written.pid, process.pid);
  assert.match(written.trace_id, /^[0-9a-f]{32}$/);
  assert.equal(written.timestamp_ms, 1234);
  assert.equal(written.sequence, 1);
  assert.equal(written.tools[0].duration_ms, 123);
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.equal((await stat(recorder.path)).mode & 0o777, 0o600);
  assert.equal(recorder.health().written, 1);
});

test("queue overflow is nonblocking and its sequence gap and health remain observable", async (t) => {
  const directory = await fixture(t);
  const recorder = createToolCycleRecorder({ directory, maxPending: 2, schedule() {} });
  assert.equal(recorder.record({ cycle: 1 }), true);
  assert.equal(recorder.record({ cycle: 2 }), true);
  assert.equal(recorder.record({ cycle: 3 }), false);
  assert.equal(recorder.health().pending, 2);
  assert.equal(recorder.health().dropped, 1);
  await recorder.flush();
  assert.equal(recorder.record({ cycle: 4 }), true);
  await recorder.flush();
  const rows = await records(recorder.path);
  assert.deepEqual(rows.map((row) => row.sequence), [1, 2, 4]);
  assert.equal(rows.at(-1).recorder.dropped, 1);
  assert.equal(recorder.health().pending, 0);
  assert.equal(recorder.health().enqueued, 3);
  assert.equal(recorder.health().written, 3);
});

test("rotation keeps exactly two files within the byte bound and preserves complete newest rows", async (t) => {
  const directory = await fixture(t);
  const recorder = createToolCycleRecorder({ directory, maxBytes: 640, schedule() {} });
  for (let cycle = 1; cycle <= 8; cycle++) recorder.record({ cycle, padding: "x".repeat(100) });
  await recorder.flush();
  assert.deepEqual((await readdir(directory)).sort(), [basename(recorder.path), basename(recorder.path) + ".1"].sort());
  for (const path of [recorder.path, recorder.path + ".1"]) assert.ok((await stat(path)).size <= 640);
  const retained = [...await records(recorder.path + ".1"), ...await records(recorder.path)];
  assert.deepEqual(retained.map((row) => row.cycle), [7, 8]);
  assert.equal(recorder.health().written, 8);
  assert.equal(recorder.health().rotations, 7);
});

test("oversized, unserializable and failed-clock records fail visibly without throwing", async (t) => {
  const directory = await fixture(t);
  const recorder = createToolCycleRecorder({ directory, maxRecordBytes: 512, schedule() {} });
  assert.equal(recorder.record({ padding: "x".repeat(1024) }), false);
  const circular = {}; circular.self = circular;
  assert.equal(recorder.record(circular), false);
  assert.equal(recorder.record({ cycle: 3 }), true);
  await recorder.flush();
  assert.equal(recorder.health().dropped, 2);
  assert.equal(recorder.health().errors, 1);
  assert.equal((await records(recorder.path))[0].recorder.dropped, 2);
  const failing = createToolCycleRecorder({ directory, now() { throw new Error("clock unavailable"); } });
  assert.equal(failing.record({ cycle: 1 }), false);
  assert.equal(failing.health().errors, 1);
  assert.equal(failing.health().dropped, 1);
});

for (const kind of ["symlink", "hardlink"]) test(`${kind} at the selected file cannot receive diagnostic writes`, async (t) => {
  const directory = await fixture(t), target = join(directory, "unrelated");
  await writeFile(target, "keep original bytes", { mode: 0o600 });
  const recorder = createToolCycleRecorder({ directory });
  await (kind === "symlink" ? symlink(target, recorder.path) : link(target, recorder.path));
  assert.equal(recorder.record({ cycle: 1 }), true);
  await recorder.flush();
  assert.equal(await readFile(target, "utf8"), "keep original bytes");
  assert.equal(recorder.health().written, 0);
  assert.equal(recorder.health().dropped, 1);
  assert.equal(recorder.health().errors, 1);
});

test("symlink directories and non-regular files fail without blocking or following targets", async (t) => {
  const root = await fixture(t), real = join(root, "real"), directory = join(root, "alias");
  await mkdir(real, { mode: 0o700 }); await symlink(real, directory);
  const recorder = createToolCycleRecorder({ directory });
  recorder.record({ cycle: 1 }); await recorder.flush();
  assert.equal(recorder.health().errors, 1);
  assert.deepEqual(await readdir(real), []);
  const blocked = createToolCycleRecorder({ directory: real });
  await mkdir(blocked.path);
  blocked.record({ cycle: 1 }); await blocked.flush();
  assert.equal(blocked.health().written, 0);
  assert.equal(blocked.health().errors, 1);
});

test("owned diagnostic directories are privatized and broad-readable files are refused", async (t) => {
  const directory = await fixture(t);
  await chmod(directory, 0o755);
  const recorder = createToolCycleRecorder({ directory });
  await writeFile(recorder.path, "existing bytes", { mode: 0o644 });
  recorder.record({ cycle: 1 }); await recorder.flush();
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.equal(await readFile(recorder.path, "utf8"), "existing bytes");
  assert.equal(recorder.health().errors, 1);
});

test("inactive retention keeps newest pairs and every active recorder without touching unrelated files", async (t) => {
  const directory = await fixture(t), names = [];
  for (let index = 1; index <= 3; index++) {
    const name = `pi-tool-cycle-${100 + index}-${String(index).repeat(32)}.jsonl`;
    names.push(name);
    for (const suffix of ["", ".1"]) {
      const path = join(directory, name + suffix);
      await writeFile(path, "historical numeric records\n", { mode: 0o600 });
      await utimes(path, new Date(index * 1000), new Date(index * 1000));
    }
  }
  const unrelated = join(directory, "pi-prefix-lineage-unrelated.jsonl");
  await writeFile(unrelated, "preserve", { mode: 0o600 });
  const recorder = createToolCycleRecorder({ directory, retainInactive: 1,
    isProcessAlive: (pid) => pid === process.pid || pid === 101 });
  recorder.record({ cycle: 1 }); await recorder.flush();
  const remaining = await readdir(directory);
  for (const name of [names[0], names[2]]) {
    assert.ok(remaining.includes(name)); assert.ok(remaining.includes(name + ".1"));
  }
  assert.ok(!remaining.includes(names[1])); assert.ok(!remaining.includes(names[1] + ".1"));
  assert.equal(await readFile(unrelated, "utf8"), "preserve");
  assert.equal(recorder.health().retired, 1);
  assert.equal(recorder.health().retention_errors, 0);
});

test("concurrent record and flush calls drain every accepted row once", async (t) => {
  const directory = await fixture(t);
  const recorder = createToolCycleRecorder({ directory });
  for (let cycle = 1; cycle <= 40; cycle++) recorder.record({ cycle });
  const first = recorder.flush();
  await new Promise((done) => setImmediate(done));
  for (let cycle = 41; cycle <= 80; cycle++) recorder.record({ cycle });
  await Promise.all([first, recorder.flush()]);
  const rows = await records(recorder.path);
  assert.deepEqual(rows.map((row) => row.cycle), Array.from({ length: 80 }, (_, index) => index + 1));
  assert.equal(recorder.health().written, 80);
  assert.equal(recorder.health().pending, 0);
  await access(recorder.path, constants.R_OK);
});
