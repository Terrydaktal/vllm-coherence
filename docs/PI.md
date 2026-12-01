# Pi and persistent sessions

Coherence supplies a patched Pi runtime, extensions and matching backend support.
The [Pi feature overview](../README.md#what-changes-in-pi) describes the user-facing
changes; this guide explains setup, counters and session behavior.

## Start or resume a workspace

Use an SSH host configured with the authenticated 327,952-token backend.
Run the launcher from the workspace whose history you want to use.

```sh
/path/to/vllm-coherence/scripts/pi-remote-qwen-radiance --remote user@gpu-host
/path/to/vllm-coherence/scripts/pi-remote-qwen-radiance --remote user@gpu-host --reuse-existing --session last
```

The first command starts a new chat and starts the backend if needed. The
second resumes the latest session in that workspace. Transcripts are
model-neutral files in `WORKSPACE/.pi/sessions`. A model change can reuse the
transcript, with cache state recomputed when needed. Add `.pi/` to the
workspace's `.gitignore` to keep transcripts private.

The launcher installs Pi 0.84.2 in private state and verifies its patched
runtime on reuse. SSH authentication must work noninteractively. The launcher
reserves an available local port for the API forward.
Progress, temperatures, tool condensation/rehydration, compaction, cache identity
and priority support load with the operating prompt. `--no-context-files` keeps
AGENTS files out of Pi's context. Internal loop interruption is not enabled by
the release launcher.

`--reuse-existing` opens the exact saved session while the GPU host or backend
is offline. Remote authentication, the SSH tunnel and kernel readiness run in
the background. The interface shows **Checking backend connection** while they run.
**Backend offline** is reserved for an observed stopped backend; stale status
or unsuccessful connection checks are labelled as unavailable. Reading
history, inspecting context and local commands remain available. Generation,
compaction and exact context token previews require the authenticated connection
and a ready model before sending conversation data.
Temporary heartbeat and API-probe failures are retried for at most six seconds,
with cancellation preserved. Unsafe metadata, lost connection ownership,
authentication/model mismatches and a confirmed stopped backend still block
submission. Errors identify the failed readiness check instead of calling every
failure an offline backend. These checks send only metadata GET requests.
The status writer publishes by atomic replacement. Readers reopen a retired
file if replacement occurs between opening and validating it, while still
rejecting hardlinks, unsafe permissions and mismatched process identities.
Heartbeat freshness is checked after asynchronous reads complete, so slow local
file I/O cannot turn a newly published receipt into a false future timestamp.

`--reuse-existing` never starts a backend. Use `/backend status` or `/backend
start`, then retry the request once the connection is ready; Pi does not need
restarting. One Python launcher holds the port lease and owns Pi and SSH in both
modes. Its Bash helper exits after authentication and warmup. Starting without
`--reuse-existing` can start a stopped backend and waits for readiness before
opening Pi. Once Pi opens, both modes can reconnect to a running backend and
both close the tunnel when Pi exits. `--preflight-only` still fails when remote
authentication cannot complete.

## Recognize an older running Pi

The terminal title strikes only Pi's application label (`π̶`) when the running
client differs from the currently installed local client. Session and project
names remain readable. Replacing the SDK at the same version, retargeting its
launcher symlink, changing an explicitly loaded extension, or activating a new
Pi-opsec release can trigger the marker. This compares local installed code;
it does not query upstream releases or the model backend.

Titles show the session's full working directory with the home directory
shortened to `~`, for example `π - ~/tasks/emma`, rather than only `emma`.
An optional session name remains before the directory; paths outside home stay
absolute. The terminal may append its own ` - Terminal` suffix.

Checks run asynchronously after filesystem changes, with a one-second debounce
and a thirty-second fallback. Unchanged files reuse content hashes; no check runs
per token or decode round. The baseline survives `/reload` and session switches,
and restoring the matching installation clears the strike. Missing or incomplete
replacement files leave the last established state unchanged. Identity coverage
includes compiled Pi SDK JavaScript and explicitly loaded extension files and
their literal local imports; it does not claim to track every third-party or
dynamically computed import.

New launches load this monitor. Existing processes without it need one `/quit`
and relaunch first; detaching and reconnecting to a running Pi-opsec process keeps
that process. Subsequently a struck label means quit/relaunch to load the current
client. The model backend does not need restarting, and this display-only
extension adds no model prompt text, tools or conversation entries.

### Application build identity

The installer writes `coherence-build.json` beside the installed
`@earendil-works/pi-coding-agent/package.json`. It records the SHA-256 inventory
of compiled Pi SDK JavaScript and the sources of the six verified runtime
patchers. Apply or verify this metadata without reinstalling npm packages with:

```sh
scripts/pi-build-manifest --apply --runtime "$HOME/.local/share/qwen-r9700/pi/0.84.2" --patch-root "$PWD"
scripts/pi-build-manifest --check --runtime "$HOME/.local/share/qwen-r9700/pi/0.84.2" --patch-root "$PWD"
```

`--apply` requires all six runtime patch checks to pass; it records the existing
installation and does not apply missing patches. Run `scripts/install-pi-coding-agent`
when the runtime itself needs patching.

Interactive Pi clients with the build monitor write a private, atomic startup
record at `$XDG_RUNTIME_DIR/pi/processes/<PID>-<startticks>.json`. It preserves
the initial application entry point, package version, SDK fingerprint and selected
extension fingerprint across session switches and reloads. A separate `latest`
section is checked after filesystem changes and every thirty seconds. Declared
extensions, literal local imports and the selected launcher's source are covered;
ordinary auto-loaded user extensions are included when discovery is enabled.
This is a finite source inventory, not a claim to identify every dynamically
computed import or third-party dependency. No conversations or model tensors
enter either record.

ApplicationLauncher compares this evidence independently of Node's ELF build
identity. It distinguishes **Current**, **Restart required**, **Installation
needs updating**, and **Unknown**. Missing, malformed, unsafe or more than
ninety-second-old evidence cannot establish that Pi is current. Visible expanded
Pi details refresh every two seconds; closing the popup stops these reads.
An older Pi process without the recorder needs a normal quit/relaunch: its loaded
build identity cannot be reconstructed from today's installed files.

The runtime record is removed on normal shutdown. Lack of a private, owned
`XDG_RUNTIME_DIR` disables publication while preserving normal Pi behavior.
Pi-opsec packages and verifies the same installed manifest inside its guest;
the guest process record belongs to that guest's runtime directory.

## Quit Pi

`/exit` is an alias for `/quit`: it cancels active work and closes Pi through
its normal graceful shutdown, including session cleanup. It does not stop the
shared model backend.

## Inspect loaded tools

`/tools` lists the tools registered in the current Pi session, with their
descriptions and enabled or disabled status. It reads the live registry each time,
including tools from loaded extensions, so the list reflects the current session
rather than a configured default. This command runs locally, sends no model
request and does not change which tools are enabled. Normal Pi and Pi-opsec use
the same command through the shared Coherence extension.

## Control the backend from Pi

`/backend` and `/backend status` report whether the pinned backend is stopped,
starting, idle, or handling requests. `/backend start` verifies the deployed
release, starts it and waits for the API to become ready. `/backend stop` waits
for active requests to finish, flushes the buffered snapshot tails and sends a
graceful shutdown signal. It never force-kills the model or deletes caches.
These commands affect the shared backend used by all chats.

`/backend` displays a status snapshot with the host and local connection checks,
backend state and uptime, expected and observed model/release identities, GPU
temperatures/utilisation/VRAM, system RAM, active and queued requests, and this
chat's cache coverage. Cache coverage separates resident tokens from the durable
disk checkpoint. The scheduler's observed request state is shown; an exact
queue position is unavailable because the scheduler does not publish one.

Connection information includes the authentication/reconnection stage, last
successful readiness check, retry time and latest recorded failure when present.
Status checks use existing telemetry and bounded host reads; they do not send a
model request or add work to decode rounds. Start/stop still show one progress
line while the operation is pending.

A reachable host can report a stopped backend and current hardware information
even when Pi's model connection is down. A failed host-control or tunnel check
does not establish that the model stopped: its state is shown as unknown unless
confirmed. Last-known values are explicitly labelled with their age, and missing
or stale measurements are not presented as fresh zeroes. Host sample ages are
computed on the host so Pi-opsec's independent clock cannot make them appear fresh.

Start and stop run on the host under one lock, even when multiple Pi windows
request them. Pi reports progress; disconnecting the terminal does not cancel
the host operation. `/backend status` can check its outcome after reconnecting.
Pi-opsec uses the same commands through its fixed host bridge; it needs no GPU
host SSH access. Lifecycle control currently targets the legacy pinned Radiance
deployment used by `pi-remote-qwen-radiance` and Pi-opsec.

The backend retains up to three chat cache banks: one in VRAM and two in pinned
system RAM. Idle time does not evict them. A fourth chat replaces the least
recently used idle bank, and compaction replaces that chat's old generation.
Restarting the backend clears memory residency; restarting Pi alone does not.
RAM buffers are allocated at the first handover, with an 8 GiB system-memory
headroom check; empty slots are filled as additional chats use the backend.

## Read the footer

The footer is one continuous line that wraps to the available width. Its order is
workspace/branch → context → cache → GPU temperatures/fan → VRAM → Pi usage totals →
model/thinking level. Context usage and capacity use full comma-separated numbers,
followed by the percentage; there is no zero-padding or abbreviated context limit.

After compaction, the previous prompt's usage is invalidated. The context counter
shows `?` only until fresh provider prompt usage arrives, then includes the current
stream's output as it grows, before the answer is saved. Cache-read/write tokens
are included once; reasoning is already part of output. Zero, output-only, failed
or mismatched-model partials cannot restore a stale pre-compaction count. This
uses the existing stream updates without a tokenizer request or backend work.

| Cache counter | Meaning |
| --- | --- |
| `VRAM` | Estimated tokens currently reusable from this chat's GPU cache. |
| `RAM` | Additional cached tokens available from system RAM. |
| `Disk` | Tokens covered by the current verified disk snapshot. This backup coverage can overlap GPU/RAM. A full cache miss shows zero reusable disk tokens. |
| `Cold` | Tokens needing prefill according to the idle reuse check or estimated from live request telemetry. |

Consequently, **do not add all four counters together**. A memory-only tail can
make GPU coverage exceed Disk coverage. Compaction changes the generation being
reported; saved coverage for the previous generation is not credited to the new
checkpoint. Unknown or stale measurements appear as unavailable, not zero.

While idle, Pi checks the existing context once per cache and context revision.
The check uses a short fixed suffix. A complete miss shows `Disk 0 · Cold` with
a red token count. A partial cold count over 10,000 uses yellow. The disk
inventory still reports the saved checkpoint. Pi shows `Reuse unchecked` when
the backend or context cannot be verified. The backend first checks the typed
prompt on submission.

The preview uses CPU tokenization and the same prefix matcher as admission.
It reads cache metadata without loading cache blocks and runs independently of
Enter. It requires the cache-preview runtime and the patched Pi SDK. Older
telemetry still supplies physical residency and disk backup counts.

The two temperatures are **junction, then edge**, followed by fan percentage and
`used / total GiB`. Temperatures turn yellow at 100°C, orange at 105°C,
and red at 110°C. The GiB pair reports the GPU's overall memory
allocation, including model weights and caches. The `VRAM` token counter above
describes this chat's cache.
One file-locked probe per host/state reads temperatures, fan and VRAM once per
second for all windows, including the Pi-opsec bridge. Scheduler/cache metadata
refreshes every 0.5 seconds without copying GPU buffers. The footer omits the
`Cache ≈` prefix and trailing `tok`. The middle dots `·` before the cache
counts and GPU temperatures and between the model and thinking level use the
same foreground as the workspace separator. Dots within cache counts and
sensor readings stay dim. A thicker `•` separates GPU memory usage from Pi's
usage totals.

## Read the working spinner

The spinner follows the request's actual backend phase when telemetry is present:
preparing/submitting → admission or GPU queue → handover/cache lookup/restore →
uncached prompt prefill → reasoning, answer or tool-argument generation → tool
execution. Phases that are unnecessary can be skipped.

Queue messages identify the blocking chat and what it is doing. Allocation of
handover RAM, loading cached context, finishing a cache update and computing
uncached tokens have separate labels and timers. Waiting for admission does not
mean a cached prompt is empty; reuse is reported once observed. If telemetry is
missing, the display says the wait is unknown rather than guessing.

Prefill progress is published after each completed GPU chunk, using the same
phase feed for ordinary turns and compaction. A chunk that has only been
scheduled is not counted as processed. Pi reads the feed every 100 ms; the count
stays still while a chunk runs, then advances by the completed amount. Bulk cache
and scheduler snapshots retain their half-second cadence. None of these updates
adds GPU synchronization or interpolates an estimated processed-token count.

A tool continuation ignores the previous response's phase and coarse scheduler
status. Until the backend reports the new request, the spinner says
`preparing next response · awaiting new backend request`, rather than inheriting
the old prompt's ready state. `/qwen-timing` shows the current or last response's
numeric preparation and first-output durations. Backend phase durations are
elapsed times, including the final prompt execution, not isolated GPU kernel times.

During generation, `x t/s, y t/s avg` means a three-second rolling rate followed
by the average after first data. The rate clock excludes observed waits for
another chat, while elapsed time continues to show the full wait. `first data`
is the time from starting the provider request to its first observed output,
including any admission, restoration or prefill before that output.

Usage updates continue while tool arguments are buffered. The spinner distinguishes
`generating edit arguments` from `applying edit`, and times the tool execution.
Reasoning counts appear only when a positive count is known. Backend wait/tool
states replace the generation-rate display when the model is no longer emitting
output.

## Purge earlier thinking, retain future thinking

This is useful when runaway thinking has poisoned a chat with repetitive
reasoning that later turns keep echoing. Purging those earlier thinking blocks
removes that loop-reinforcing history from future model inputs while retaining
new thinking.

Run `/purge-thinking` while the chat is idle to exclude its current thinking
blocks from subsequent prompts. New thinking is retained from that point on,
including across later user messages. The command overrides
`preserve_thinking=false` for this chat branch without changing the global model
configuration or whether the model generates fresh thinking. Use
`/purge-thinking status` to inspect the saved policy; running the purge again
excludes thinking accumulated since the previous purge.

The cutoff is saved as session entry IDs, so it survives restart, resume and
compaction. Normal requests and checkpoint generation apply the same filter.
Prose, tool calls, tool results and user messages remain in context. Original
thinking remains in the saved transcript; existing compaction summaries are not
rewritten. Navigating to a branch before the purge restores that branch's policy.
The next request may need to prefill the suffix after the first removed thinking
block. Later requests can reuse the new prefix normally. No backend restart is
required.

## Choose what stays in context

Run `/context` while the chat is idle to choose individual user or assistant
messages, whole turns, or a range of older messages. This changes what the model
receives without deleting anything from the saved transcript. Excluded messages
remain visible in the picker so they can be restored.

| Key | Action |
| --- | --- |
| Up/Down, Home/End, Page Up/Down | Move through messages, oldest first |
| Space | Select or deselect the highlighted message |
| `t` | Select or deselect the highlighted message's whole turn |
| `r`, move, `r` | Select a range |
| `o` | Select everything from the oldest message through the cursor |
| `a`, `c` | Select all / clear the selection |
| `e`, `s` | Exclude from context / restore to context |
| `h`, `H` | Exclude / restore selected assistant thinking only |
| `u` | Undo the last pending change |
| `p` | Count the exact rendered prompt through the CPU tokenizer |
| Enter, Escape | Save / cancel all pending changes |

Actions use the highlighted message when none are selected. Selecting a tool call
or result for exclusion includes its entire assistant message and all of that
message's tool results. Restoring any member restores the group. Thinking-only
changes leave the calls, results and prose intact. An explicit thinking restore
can undo an earlier `/purge-thinking` decision for that message; purging again
excludes it again. Future thinking remains retained on the Radiance provider.
An interrupted call with missing recorded results must stay excluded until those
results exist; the picker does not synthesize tool results to make it fit.

The picker shows approximate message token counts, clearly excluding the system
prompt, tool schemas and template. Press `p` for exact before/after prompt counts,
including those components. Previewing performs tokenization without generation
or GPU prefill. An unavailable tokenizer leaves selections unchanged.

`/context undo` reverses the last saved picker change; repeat it to step back
through earlier changes. `/context status` reports the current branch's active
exclusions. Decisions are saved as entry IDs, survive reload/resume and apply to
both ordinary requests and checkpoint generation. Navigating to an earlier
branch uses that branch's decisions. Earlier history already represented by a
compaction checkpoint is not available as individual messages in this picker;
restoring an old decision cannot unpack an existing checkpoint.

The first request after a change may need to rebuild the changed cache prefix.
The input draft is not cleared. Invalid saved decisions or unsafe tool pairing
block the provider request rather than silently restore excluded history.
Restart Pi once after installing this feature to load its context-safety runtime
patch; `/reload` alone cannot replace a running runtime. No backend restart is
needed. On `pi-opsec`, exit Pi with `/quit` and reconnect; detaching its terminal
leaves the old Pi process running.

## Compaction transaction

Manual `/compact` and automatic compaction use the same checked transaction:

1. Prepare the checkpoint prompt and verify that the historical token prefix is
   unchanged, allowing cached context to be reused.
2. Calculate the available context capacity for checkpoint output. There is no
   separate fixed summary-token cap; the model's remaining context is the limit.
3. Submit the request and time admission, GPU queue ownership, handover, cache
   lookup/restore, prefill and checkpoint generation separately when observed.
4. Validate required sections, the completion marker and finish status, then
   save the checkpoint and flush the pending KV tail.
5. Commit the conversation's new generation before retiring old snapshots.

A failed validation retains the original transcript. Cleanup failures are shown
and retirement is retried on a subsequent request. Compaction is a model-generated
summary; transactional safety does not make that summary semantically lossless.

The progress widget updates in place, with checkpoint-token counts, a three-second
generation rate and per-phase timers. It disappears when finished; the durable
`Compacted from … tokens` entry records total time. Text already typed in the
editor is preserved across completion of compaction.

## Snapshot reuse and disk writes

Snapshots bind chat identity, compaction generation, token prefix and compatible
runtime identity. The backend reuses compatible GPU state, restores parked RAM
state or loads compressed disk state before computing the missing suffix. An
incompatible snapshot cannot substitute for fresh computation.

Tool continuations preserve the generated assistant prefix rather than rebuilding
it with different tool-call spacing. Reuse verifies the old messages, model,
tokenizer, template and configuration, then checks a private canonical-prefix
witness and the actual streamed assistant/tool fields. JSON serialization alone
may differ; argument values and string contents must remain unchanged. The
current full render must still extend that same canonical prefix, so a new
instruction that changes historical thinking or template controls cannot silently
reuse the previous prefix. Repeated tool turns retain the entire authenticated
generated prefix. Unsupported or ambiguous cases keep the normal rendering path.
The shared template and snapshot data layout are unchanged.

When an answer replaces a reused GPU endpoint, the backend may retain that one
earlier complete endpoint until the next admission. If the latest tail no longer
matches, it can select the earlier boundary after validating the full prefix and
all cache groups. This preserves an actual GDN/convolution checkpoint rather than
attempting to rewind recurrent state. Retention uses existing pool pages, is
limited to one earlier boundary with at most the number of cache groups plus two
exclusive pages, and yields to allocation pressure. Numeric decisions record
`matching_earlier_endpoint` when that fallback succeeds. It is optional; a missing
or incompatible earlier checkpoint still requires normal prefix lookup.

Immutable full-attention blocks are written once and reused. The changing tail
stays in GPU/system RAM and normally flushes after roughly 8,192 new tokens, or
before RAM eviction, clean shutdown, successful compaction or an explicit flush.
The previous complete disk head stays valid until its replacement is verified.
A crash can require recomputing the unflushed tail; clean shutdown must be allowed
to finish flushing it.

Compaction supersedes the old generation rather than accumulating generations
indefinitely. Stale requests cannot reactivate retired generations, and the old
GPU bank is discarded without a redundant save to handover RAM.

Inspect storage with:

```sh
qwen-radiance-cache
qwen-radiance-cache --once
qwen-radiance-cache show CHAT
qwen-radiance-cache purge-tests --dry-run
qwen-radiance-cache purge-tests
qwen-radiance-cache audit
```

The inventory separates current disk usage from cumulative **disk traffic**, and
shows saved token/block coverage, handover/buffered-tail RAM, active Pi processes
and ports. Audit exposes incomplete/duplicate snapshots and failed cleanup. Its
`--help` documents explicit flush and generation-cleanup operations.

`purge-tests` removes snapshots labelled **Synthetic release smoke** or
**Synthetic relay probe** in a qualification directory. It skips tests with
active requests, a GPU/RAM bank or a pending snapshot tail, as well as busy chat
locks; real chat snapshots and transcripts are preserved. A tiny deletion marker,
lock and write counter prevent late writes from recreating purged generations.
An interrupted purge can be retried safely.

The header reports **lifetime disk traffic** across every data ABI, including
deleted chats. It combines each chat's durable `io.json` counter with numeric
history in `snapshot-retirements.json`, counting overlapping copies only once.
Deleting a test cache, retiring an ABI or compacting a chat does not reset this
total. Counts start when write tracking began, exclude metadata/unfinished writes,
and cannot recover unrecorded history from a cache deleted manually. Reading the
history adds no new recording or synchronization to backend generation rounds.

In a terminal, `qwen-radiance-cache` opens a full-screen dashboard. It reads the
same shared `telemetry-v1.json` snapshot as Pi every **100 ms**, displaying each
chat's GPU/RAM/disk/cold and context token counts, scheduler phase, disk sizes and
traffic, plus the shared GPU temperatures and fan percentage.
Chat names form the first column, state the second, followed by the chat ID/ABI
and token counters. The same name/state ordering is used in single reports.
It registers as another consumer of Pi's existing locked monitors, so opening
several dashboards and Pi windows does not multiply scheduler or hardware probes.
Cache and temperature source timestamps retain their original cadence; a faster
screen refresh does not make those probes run more frequently.

The state column shows **CACHED** when there are no cold tokens, **PARTLY CACHED**
when some context is cached and some is cold, and **COLD** when all context needs
processing. One cold token is enough to show PARTLY CACHED; a response can leave
its final sampled token unprocessed. Missing or stale counters show **CACHE
UNKNOWN**. Active request phases and audit warnings/errors remain visible.

**CHECKPOINT PENDING** is a separate flag for processed state buffered in the snapshot
tail but not yet published as a complete disk checkpoint. A chat can therefore
show `CACHED · CHECKPOINT PENDING`, even while idle or outside the GPU. Saving normally
waits for 8,192 additional processed tokens or a forced flush. Live restore and
durable-head counters clear this flag when publication completes, without waiting
for the next disk inventory. The single-report audit's SAVED label describes the
published checkpoint's health rather than full current-context coverage.

Disk sizes, disk-traffic totals, Pi process metadata and audit results refresh
in one background scan every **30 seconds**, with their age shown. This scan
does not block the live display, read model tensors or change any snapshots.
Press **q/Escape** to exit, **arrow/Page keys** to scroll rows and columns,
**r** to request an inventory refresh, or **i** to expand audit issues.
`--once`, `--json` without `watch`, and redirected output retain a single report.
For a live JSON stream use `watch --json`; `--telemetry-state PATH` selects an
explicit Pi telemetry directory, and `--interval` can slow the default 100 ms read.

## Concurrent chats and priority

Normal scheduling lets the active chat finish a model response. When it invokes
a tool, a two-second grace period allows a fast result to continue on the same
GPU bank; a longer tool gives a waiting chat a chance to run. This reduces
handover delays during short tool calls. A handover preserves compatible cache
state in RAM when available, and each waiting window reports the owner/phase.

`/priority` shows the chat's setting. It defaults to 0 and is saved per chat:

- `/priority 0`: normal scheduling.
- `/priority 1`: acquire at a normal response/tool boundary, then hold the GPU
  through tools until the answer finishes, ahead of lower-priority chats.
- `/priority 2`: request preemption of a lower-priority owner at the next safe
  GPU step, then hold through tools until the answer finishes.

Equal priorities retain normal scheduling. An answer includes all its provider
requests and intervening tools. Ownership is released after the whole answer
settles, and does not end at each individual tool call or compaction.

## Tool-output archives and backend errors

Oversized tool outputs get bounded context views after the full result is saved
to an authenticated archive. `rehydrate_tool_result` retrieves exact line ranges
or literal matches, preserving access to evidence without resending every large
tool output on every request.

Every failed Qwen provider request automatically collects bounded backend and
host evidence, including HTTP, incomplete-stream and connection failures.
The collapsed error gives an explanation and recovery step when the evidence
supports one. `Ctrl+O` shows the matching Python traceback, safe SDK code frames,
container health/exit/OOM status, host boot identity and available disk space.
`/backend-error` repeats the lookup explicitly. Successful generation performs
no extra diagnostic lookup or listener probe.

For a connection failure, Pi checks the local TCP listener separately from the
AI host. A refused local endpoint with a healthy remote backend calls for
relaunching Pi to recreate its tunnel or relay. A host boot inside the failed
request's time window is reported as a restart; available kernel records can
identify a fatal CPU machine-check. A previous boot failure is not attributed to
a later request. If SSH or the VM diagnostic relay is unavailable, Pi says which
lookup failed and leaves the underlying cause unconfirmed. A machine-check
identifies the detected failure, not necessarily the hardware/software trigger.

Ordinary request tracebacks are collected without requiring an EngineCore fatal
banner. Disk-full and allocation failures get specific recovery guidance.
The checks run only after an error, share a two-second host result cache, and are
bounded in time and output. Reports are display-only session entries and never
enter the model's context. The lookup cannot recover a traceback that a hard
reset erased or prove a root cause from a socket error alone.

Completed backend requests also append one content-free termination record to
`/dev/shm/qwen-radiance-fair-public-stops.jsonl` on the GPU host. It captures the
core status before cleanup: EOS, configured stop token/string, output/context
limit, abort, error, repetition, or an explicit unknown cause. Records contain
hashed request/chat/generation identities, the completion timestamp, token
counts, limits, sampling settings and final round/acceptance counts. They never
contain token IDs, stop strings, prompts, answers or tool arguments.

To inspect recent terminations without opening a transcript:

```sh
jq -s '.[-10:] | map({finished_at_ms, request_id, chat_id, cause,
  finish_reason, output_tokens, total_tokens, generation_rounds, sampling})' \
  /dev/shm/qwen-radiance-fair-public-stops.jsonl
```

The last termination per generation is also in the completion-only
`qwen-radiance-fair-public-stops-status.json` file, with at most 16 generations.
Its hashed request ID and `finished_at_ms` correlate with
the existing round log to establish whether a response ended before another chat
took the GPU. This explains the backend's stop decision; it does not establish
why the model chose EOS or whether an answer is semantically complete. `aborted`
is the core status and can include an upstream stop-string decision, not only a
client cancellation. API/detokenizer-only causes and a crash before request
cleanup are not inferred from a missing record.

The recorder does no per-token work, GPU readback, synchronization or filesystem
sync. It writes only at completion, using existing CPU metadata. The RAM-backed
log rotates at 1 MiB, retains one previous file and creates files with mode 0600;
it is not durable across reboot. Pending records are bounded to 64. If a capture
or write fails, inference continues and the stop-status file reports
`stop_capture_failures` or `stop_log_dropped`; failed writes do not trigger retry
work on subsequent generation rounds. The existing phase feed remains unchanged,
so currently running Pi and VM readers keep their round/acceptance counters.
A running backend needs the normal
runtime-package update and restart to load this recorder; Pi needs no reload.

An incompatible retained GPU endpoint can no longer prevent a replacement prompt
from being admitted indefinitely at “Checking reusable context”. If allocation
fails after endpoint reuse was rejected, the scheduler releases that optional
checkpoint's pins and retries. Matching continuations, outstanding copies and
transfer-owned pages stay protected; disk snapshots are unchanged. The numeric
cache-pressure record identifies when an unused endpoint was released.

Connection failures also retain an expandable report in the session. It captures
the original transport error codes before the SDK replaces them with a generic
`Request timed out.`, plus the endpoint, attempt duration, response-header timing
and bounded cause chain. `Ctrl+O` shows those details automatically beneath the
failed response. The report is a custom session entry, excluded from model context;
it contains no request/response bodies, headers, URL credentials or free-form
exception text. Local JSON inference requests retry one failed TCP connection
before any HTTP request is sent. Header/stream timeouts, resets, HTTP errors and
consumed request bodies are not replayed; cancellation also stops the retry.
If both connections fail, the report retains both attempts. Restart Pi
after installing the provider patch; `/reload` alone does not reload that module.

Use `/backend status` to inspect the authenticated backend. If it is stopped,
use `/backend start` and retry once it is ready.

A new Coherence installation uses its own snapshot namespace. It does not
automatically import another backend's KV files. State/arithmetic compatibility
must be established before such a migration can reuse model state.

## Tool names

The model sees these descriptive names. `/tools` shows their current enabled
status. Native file and shell tools delegate to the installed Pi implementations.
The content-search tool adds `files_only`; the shell tool adds scoped `grep` and
`find` adapters. Other native argument schemas remain unchanged.

| Previous name | Current name |
| --- | --- |
| `read` | `read_file` |
| `bash` | `run_shell_command` |
| `edit` | `edit_file` |
| `write` | `write_file` |
| `grep` | `search_file_contents` |
| `find` | `find_files` |
| `ls` | `list_directory` |
| `search` | `google_ai_search` |
| `fetch` | `fetch_webpage` |
| `extract` | `extract_webpage_snippets` |
| `qwen_rehydrate_tool_turn` | `rehydrate_tool_result` |
| `session_search` | `pi_session_search` |
| `qwen_plan` | `manage_task_plan` |

Previous names are retained only in the internal history mapping; they are not
registered as tools. On startup, legacy active selections are translated to
their current names without enabling inactive native tools. Historical tool
identity metadata is translated only in outgoing model context, after context
filtering; stored transcripts and archived
bytes are unchanged. Plan permissions, compaction file restoration, shell-task
reminders and archive recursion guards recognize both naming generations.
Historical uses of `read_archived_tool_result` also map to
`rehydrate_tool_result`; new calls use the current name.

The file-search guidance starts with a narrow directory, `literal: true` for exact
paths/symbols/errors, `context: 0` and `limit: 50`; surrounding context is a focused
follow-up. Set `files_only: true` to return each matching filename once, with
the same hidden-file, ignore, glob, literal and case behavior as ordinary native
content searches. `limit` counts files in this mode (default 100, maximum 1,000);
output is bounded to 50KB and the search has a 20-second deadline. `context` is
ignored. No matches remain distinct from search errors, timeout and cancellation.

The shell tool advertises builds, tests and shell operations. Multiple traversal
exclusions or ignored build files use explicit shell `rg`, with narrow scope and
a timeout. Directory exclusions belong on the scanning command: filtering
filenames afterward with `grep -v` does not avoid reading those files.

Model-issued Bash commands for `qwen-r9700` receive private `grep` and `find`
functions. Their built Rust engines perform qualified searches inside one native
process without Node, rg or fd startup. GNU remains the behavior contract:
unsupported options, actions, descriptors or other incompatible semantics retain
native GNU execution. If Rust was not built, grep can use its retained C
adapter or GNU and find uses GNU. These are finite qualified classes, not a claim
that every command is faster on every filesystem.

The functions are not exported: child scripts, other model providers, user `!`
commands, explicit `/usr/bin/grep/find` and `command grep/find` retain system
tools. Pipelines, loops and Bash subshells receive the adapters; other shell
languages receive no hook. No global executable, alias or PATH is replaced.

The standalone [grep2rg](https://github.com/Terrydaktal/grep2rg) and
[find2fd](https://github.com/Terrydaktal/find2fd) repositories own the engines and
full qualification suites. Coherence pins their runtime source and attribution
under `integrations/pi/search-wrappers`, composes their actual hooks in
`qwen-shell-search-wrappers.mjs`, and adds combined Pi/SDK checks. There is no
second Coherence-specific grep engine to maintain.

See [Pi filesystem search](SEARCH_WRAPPERS.md) for source pinning, Rust builds,
provider scope, compatibility fallbacks, explicit historical C/JS experiments,
verification commands and measurement boundaries. Existing Pi processes need a
quit/relaunch to load updated extensions; the inference backend does not need
restarting for these changes.
