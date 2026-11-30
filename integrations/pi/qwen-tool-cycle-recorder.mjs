import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const TOOL_CYCLE_SCHEMA = "urn:coherence:pi-tool-cycle:v1";
const MIB = 1024 * 1024;
const FILE_NAME = /^pi-tool-cycle-([1-9]\d*)-([0-9a-f]{32})\.jsonl(?:\.1)?$/;

function processAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code !== "ESRCH"; }
}

// The consumer supplies an allowlisted numeric summary. No transcript, request,
// tool argument/output or exception object should be passed to this recorder.
export function createToolCycleRecorder({
  directory = join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "qwen-r9700/diagnostics"),
  maxBytes = 2 * MIB, maxPending = 128, maxRecordBytes = 64 * 1024,
  retainInactive = 8, now = () => Date.now(), isProcessAlive = processAlive,
  schedule = (callback) => setImmediate(callback),
} = {}) {
  if (![maxBytes, maxPending, maxRecordBytes].every((value) => Number.isSafeInteger(value) && value > 0) ||
      !Number.isSafeInteger(retainInactive) || retainInactive < 0) throw new TypeError("Invalid recorder bounds");
  const pid = process.pid, uid = process.getuid();
  const trace = randomBytes(16).toString("hex");
  const name = `pi-tool-cycle-${pid}-${trace}.jsonl`, path = join(directory, name);
  const counts = { enqueued: 0, written: 0, dropped: 0, errors: 0, rotations: 0, retired: 0, retention_errors: 0 };
  const pending = [];
  let sequence = 0, scheduled = false, writing, retained = false;
  const health = () => ({ ...counts, pending: pending.length, sequence });

  async function validateFile(file) {
    const metadata = await file.stat();
    if (!metadata.isFile() || metadata.nlink !== 1 || metadata.uid !== uid || metadata.mode & 0o077) {
      throw new Error("Unsafe diagnostic file");
    }
    return metadata;
  }

  async function retireInactive(anchor) {
    // PID reuse conservatively retains a dead window's files. Never remove any
    // files whose PID is alive or whose identity/ownership cannot be validated.
    const groups = new Map();
    for (const entry of await readdir(anchor)) {
      const match = FILE_NAME.exec(entry);
      if (!match || isProcessAlive(Number(match[1]))) continue;
      let file;
      try {
        file = await open(join(anchor, entry), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const metadata = await validateFile(file);
        const key = `${match[1]}-${match[2]}`;
        const group = groups.get(key) ?? { entries: [], modified: 0 };
        group.entries.push(entry); group.modified = Math.max(group.modified, metadata.mtimeMs);
        groups.set(key, group);
      } catch { counts.retention_errors++; }
      finally { await file?.close(); }
    }
    const inactive = [...groups.values()].sort((left, right) => right.modified - left.modified);
    for (const group of inactive.slice(retainInactive)) {
      for (const entry of group.entries) await unlink(join(anchor, entry));
      counts.retired++;
    }
  }

  async function drain() {
    let directoryHandle, file;
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      directoryHandle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const metadata = await directoryHandle.stat();
      if (!metadata.isDirectory() || metadata.uid !== uid) throw new Error("Unsafe diagnostic directory");
      if (metadata.mode & 0o077) await directoryHandle.chmod(0o700);
      // Anchor subsequent file operations to the validated directory inode.
      const anchor = `/proc/self/fd/${directoryHandle.fd}`;
      if (!retained) {
        retained = true;
        try { await retireInactive(anchor); } catch { counts.retention_errors++; }
      }
      const anchoredPath = join(anchor, name);
      while (pending.length) {
        file = await open(anchoredPath, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT |
          constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
        let size = (await validateFile(file)).size;
        while (pending.length) {
          const line = pending[0];
          if (size + line.bytes > maxBytes) {
            await file.close(); file = undefined;
            await rename(anchoredPath, `${anchoredPath}.1`);
            counts.rotations++;
            break;
          }
          // Keep a failed/partially written record in the pending count until
          // completion, so a writer failure cannot silently lose that record.
          await file.writeFile(line.text);
          pending.shift(); counts.written++; size += line.bytes;
        }
        await file?.close(); file = undefined;
      }
    } catch {
      counts.errors++; counts.dropped += pending.length; pending.length = 0;
    } finally {
      try { await file?.close(); } catch { counts.errors++; }
      try { await directoryHandle?.close(); } catch { counts.errors++; }
    }
  }

  function startDrain() {
    if (!writing && pending.length) {
      writing = drain().finally(() => {
        writing = undefined;
        if (pending.length) requestDrain();
      });
    }
    return writing;
  }

  function requestDrain() {
    if (scheduled || writing) return;
    scheduled = true;
    try { schedule(() => { scheduled = false; void startDrain(); }); }
    catch {
      scheduled = false; counts.errors++; counts.dropped += pending.length; pending.length = 0;
    }
  }

  return {
    path,
    health,
    record(record) {
      sequence++;
      if (pending.length >= maxPending) { counts.dropped++; return false; }
      try {
        // Serialize a bounded snapshot before returning: later mutation cannot
        // alter accepted evidence. Disk work starts in a later event-loop turn.
        const text = JSON.stringify({ ...record, schema: TOOL_CYCLE_SCHEMA, pid, trace_id: trace,
          sequence, timestamp_ms: now(), recorder: health() }) + "\n";
        const bytes = Buffer.byteLength(text);
        if (bytes > Math.min(maxBytes, maxRecordBytes)) { counts.dropped++; return false; }
        pending.push({ text, bytes }); counts.enqueued++;
        requestDrain();
        return true;
      } catch { counts.errors++; counts.dropped++; return false; }
    },
    async flush() {
      // Explicit shutdown/test flushing may wait. Ordinary record() never does.
      while (writing || pending.length) await (writing ?? startDrain());
      return health();
    },
  };
}
