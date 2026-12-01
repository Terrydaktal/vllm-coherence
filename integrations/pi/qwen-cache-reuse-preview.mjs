import { basename } from "node:path";
import { filterContext } from "./qwen-context-policy.mjs";
import { withRadianceChat } from "./qwen-radiance-cache.mjs";
import { withFutureThinking } from "./qwen-radiance-thinking.mjs";
import { filterTaskPlanMessages, taskPlanStartMessage } from "./qwen-task-plan.mjs";
import { canonicalizeToolMessages } from "./qwen-tool-names.mjs";
import { batchGuidanceMessage, toolOutputGuidedPrompt } from "./qwen-tool-output-condense.mjs";

const MODEL = "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate";
const contextTransforms = {
  "qwen-task-plan.ts": filterTaskPlanMessages,
  "qwen-radiance-compaction.ts": filterContext,
  "qwen-tool-names.ts": canonicalizeToolMessages,
};
const payloadTransforms = {
  "qwen-radiance-compaction.ts": withFutureThinking,
  "qwen-radiance-cache.mjs": withRadianceChat,
};
const unchecked = Object.freeze({ state: "unchecked" });
const checking = Object.freeze({ state: "checking" });
const revision = (value) => typeof value === "string" && value.length > 0;
const tokenCount = (value) => Number.isSafeInteger(value) && value >= 0;

/** Project the existing context with a fixed user-message boundary. */
export async function prepareCacheReusePreviewRequest(pi, ctx, dependencies, signal, state) {
  const { convertToLlm, projectSimpleOpenAICompletions, auth: suppliedAuth } = dependencies;
  if (ctx.model?.id !== MODEL || ctx.model.provider !== "qwen-r9700" ||
      ctx.model.api !== "openai-completions" || !process.env.QWEN_RADIANCE_CACHE_ABI ||
      process.env.QWEN_PI_FIXED_SLOT_RESUME === "1") return undefined;
  if (typeof projectSimpleOpenAICompletions !== "function" || !state?.hooks ||
      !Array.isArray(state.messages) || !Array.isArray(state.tools) ||
      typeof state.systemPrompt !== "string") return undefined;

  const auth = suppliedAuth ?? await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
  if (!auth?.ok || signal?.aborted) return undefined;
  const model = { ...ctx.model, baseUrl: auth.baseUrl ?? ctx.model.baseUrl };
  const now = Date.now();
  const appended = [{ role: "user", content: [{ type: "text", text: "x" }], timestamp: now }];
  let systemPrompt = state.systemPrompt;
  for (const path of state.hooks.before_agent_start ?? []) {
    const extension = basename(path);
    if (extension === "qwen-tool-output-condense.mjs") {
      systemPrompt = toolOutputGuidedPrompt(systemPrompt, ctx);
      const guidance = batchGuidanceMessage(ctx);
      if (guidance) appended.push({ role: "custom", ...guidance, timestamp: now });
    }
    if (extension === "qwen-task-plan.ts") {
      const plan = taskPlanStartMessage(ctx);
      if (plan) appended.push({ role: "custom", ...plan, timestamp: now });
    }
  }

  // Apply the validated hooks in the order chosen by this launch profile.
  let messages = structuredClone([...state.messages, ...appended]);
  for (const path of state.hooks.context ?? []) {
    const transform = contextTransforms[basename(path)];
    if (!transform) return undefined;
    messages = transform(messages, ctx);
  }
  const converted = await (state.convertToLlm ?? convertToLlm)(messages);
  if (signal?.aborted) return undefined;
  let payload = await projectSimpleOpenAICompletions(model, {
    systemPrompt, messages: converted, tools: state.tools,
  }, { ...auth, reasoning: pi.getThinkingLevel(), sessionId: ctx.sessionManager.getSessionId?.() });
  if (!payload || signal?.aborted) return undefined;

  for (const path of state.hooks.before_provider_request ?? []) {
    const transform = payloadTransforms[basename(path)];
    if (transform) payload = transform(payload, ctx);
  }
  if (!payload.kv_transfer_params?.qwen_chat) return undefined;
  // The patched real provider removes fixed output budgets after payload hooks.
  delete payload.max_tokens;
  delete payload.max_completion_tokens;
  delete payload.thinking_token_budget;
  return payload;
}

/** Keep one preview for the current request and cache revisions. */
export class CacheReusePreview {
  #current;
  #value = unchecked;
  #check;
  #onChange;
  constructor({ check, onChange = () => {} }) {
    this.#check = check;
    this.#onChange = onChange;
  }

  read() {
    return this.#value;
  }

  #publish(value) {
    if (this.#value === value) return;
    this.#value = Object.freeze(value);
    this.#onChange(this.#value);
  }

  #cancel() {
    const current = this.#current;
    this.#current = undefined;
    current?.controller.abort();
  }

  reset() {
    this.#cancel();
    this.#publish(unchecked);
  }

  update({ cacheRevision, requestRevision, request } = {}) {
    if (!revision(cacheRevision) || !revision(requestRevision)) {
      this.reset();
      return this.read();
    }
    if (this.#current?.cacheRevision === cacheRevision && this.#current.requestRevision === requestRevision) {
      return this.read();
    }

    this.#cancel();
    const controller = new AbortController();
    const current = { cacheRevision, requestRevision, controller };
    this.#current = current;
    this.#publish(checking);
    queueMicrotask(() => this.#run(current, request));
    return this.read();
  }

  async #run(current, request) {
    if (this.#current !== current) return;
    const { controller, cacheRevision, requestRevision } = current;
    let result;
    try {
      result = await this.#check(request, controller.signal, { cacheRevision, requestRevision });
    } catch {
      // Leave this revision unchecked. The next relevant change can try again.
    }
    if (this.#current !== current) return;
    const { matchedTokens, totalTokens, diskRestorePending } = result ?? {};
    if (!tokenCount(matchedTokens) || !tokenCount(totalTokens) || totalTokens === 0 || matchedTokens > totalTokens) {
      this.#publish(unchecked);
      return;
    }
    this.#publish({
      state: matchedTokens === 0 ? "cold" : "matched",
      matchedTokens,
      totalTokens,
      diskRestorePending: matchedTokens !== 0 && diskRestorePending === true,
    });
  }
}
