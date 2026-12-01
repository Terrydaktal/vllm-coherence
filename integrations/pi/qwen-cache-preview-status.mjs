import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { CacheReusePreview, prepareCacheReusePreviewRequest } from "./qwen-cache-reuse-preview.mjs";
import { radianceBridgeUrl } from "./qwen-radiance-bridge.mjs";
import { radianceCachePreviewConnectionRevision, requireRadianceConnection } from "./qwen-radiance-connection.mjs";

const CACHE_QUIET_MS = 2000;
const hookNames = {
  input: ["qwen-searchtool-recovery.mjs"],
  before_agent_start: ["qwen-tool-output-condense.mjs", "qwen-task-plan.ts"],
  context: ["qwen-radiance-compaction.ts", "qwen-task-plan.ts", "qwen-tool-names.ts"],
  before_provider_request: [
    "qwen-progress.mjs", "qwen-gpu-temperature.mjs", "qwen-radiance-compaction.ts",
    "qwen-radiance-cache.mjs", "qwen-latency-audit.mjs",
  ],
};
const allowedHooks = Object.fromEntries(Object.entries(hookNames).map(([event, names]) =>
  [event, names.map(name => fileURLToPath(new URL(name, import.meta.url)))]));
let provider;

export function setCacheReusePreviewProvider(dependencies) {
  provider = dependencies;
}

async function previewResult(response) {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  try {
    if (!response.ok) return undefined;
    const chunks = [];
    let size = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 4096) return undefined;
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function checkCacheReuse(pi, { ctx, bridge }, signal) {
  const state = ctx.getCacheReusePreviewState(allowedHooks, true);
  if (!state) return undefined;
  const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
  if (!auth?.ok || signal.aborted) return undefined;
  const model = { ...ctx.model, baseUrl: auth.baseUrl ?? ctx.model.baseUrl };
  const url = new URL(model.baseUrl);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port ||
      !/^\/v1\/?$/.test(url.pathname) || url.username || url.password || url.search || url.hash) return undefined;
  if (bridge) {
    if (url.origin !== new URL(bridge).origin) return undefined;
  } else {
    if (!process.env.QWEN_RADIANCE_CONNECTION_STATE) return undefined;
    await requireRadianceConnection(model, { signal, maxWaitMs: 2500 });
  }
  const request = await prepareCacheReusePreviewRequest(pi, ctx, { ...provider, auth }, signal, state);
  if (!request || signal.aborted) return undefined;
  const { model: modelId, messages, tools, chat_template_kwargs, cache_salt, kv_transfer_params } = request;
  const headers = new Headers(auth.headers);
  if (auth.apiKey) headers.set("Authorization", `Bearer ${auth.apiKey}`);
  headers.set("Content-Type", "application/json");
  const body = JSON.stringify({ model: modelId, messages, tools, chat_template_kwargs, cache_salt, kv_transfer_params });
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(7000)]);
  for (const wait of [0, 400, 1000]) {
    if (wait) await delay(wait + process.pid % 100, undefined, { signal: deadline });
    const response = await fetch(`${url.origin}/qwen/check-cache-reuse`, {
      method: "POST", headers, redirect: "error", signal: deadline, body,
    });
    const result = await previewResult(response);
    if (result?.status === "checked") return {
      matchedTokens: result.matched_tokens,
      totalTokens: result.total_tokens,
      diskRestorePending: result.disk_restore_pending,
    };
    if (response.status === 429) continue;
    if (result?.status !== "unchecked" ||
        !["preview_busy", "cache_transfer_pending", "scheduler_busy"].includes(result.reason)) return undefined;
  }
  return undefined;
}

export function createCacheReuseStatus(pi, onChange, { check = checkCacheReuse, now = () => performance.now() } = {}) {
  let previous, sequence = 0;
  let observedRevision, checkAfter = 0, needsQuiet = false;
  const preview = new CacheReusePreview({ check: (request, signal) => check(pi, request, signal), onChange });
  const reset = () => {
    previous = undefined;
    observedRevision = undefined;
    checkAfter = 0;
    needsQuiet = false;
    preview.reset();
  };
  return {
    reset,
    read(ctx, revision) {
      if (!ctx?.isIdle?.()) {
        reset();
        return undefined;
      }
      let bridge, connection, state;
      try {
        if (provider && revision) {
          bridge = radianceBridgeUrl();
          connection = bridge ?? radianceCachePreviewConnectionRevision();
          if (connection) state = ctx.getCacheReusePreviewState?.(allowedHooks);
        }
        if (state) {
          // Compare identities and text already in memory. Rebuilding or
          // serializing the conversation happens only after a revision changes.
          const parts = [ctx.sessionManager, ctx.sessionManager.getLeafId(), ctx.model,
            state.messages, state.tools, state.systemPrompt, state.blockImages, state.convertToLlm,
            pi.getThinkingLevel(), ...Object.values(state.hooks ?? {}).flat()];
          if (!previous || parts.length !== previous.length || parts.some((part, index) => part !== previous[index])) {
            previous = parts;
            sequence++;
          }
        }
      } catch {
        state = undefined;
      }
      if (!state) {
        previous = observedRevision = undefined;
        needsQuiet = true;
        preview.reset();
        return preview.read();
      }
      const cacheRevision = revision + ":" + connection;
      if (observedRevision !== cacheRevision) {
        // Active requests revoke the shared idle revision, even for other
        // chats. A short empty queue between requests is not a useful time
        // to project and submit another preview.
        if (observedRevision !== undefined || needsQuiet) {
          checkAfter = now() + CACHE_QUIET_MS;
          preview.reset();
        }
        observedRevision = cacheRevision;
      }
      if (now() < checkAfter) return preview.read();
      needsQuiet = false;
      return preview.update({
        cacheRevision, requestRevision: String(sequence),
        request: { ctx, bridge },
      });
    },
  };
}
