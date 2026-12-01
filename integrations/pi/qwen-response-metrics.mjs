const key = "qwenResponseMetrics";
const toolPrefill = Symbol.for("qwen-r9700:tool-prefill:v1");
const generatedBlockTokens = Symbol.for("qwen-r9700:generated-block-tokens:v1");
const isQwen = (message) => message?.role === "assistant" && message.provider === "qwen-r9700";
const blockText = (block) => block?.type === "thinking" ? block.thinking : block?.type === "text" ? block.text : undefined;
const tokenEstimate = (characters) => Math.ceil(characters / 4);
const toolArgumentCharacters = (block) => JSON.stringify(block.arguments)?.length ?? 0;
const isCompleteToolCall = (block) => block?.type === "toolCall" && typeof block.id === "string" && block.id.length > 0 &&
  typeof block.name === "string" && block.name.length > 0 && block.arguments !== null &&
  typeof block.arguments === "object" && !Array.isArray(block.arguments);
const incompleteToolResponse = (reason) => reason === "aborted" || reason === "error" || reason === "length";

function blockMetric(state, characters = state.characters) {
  const exact = state.exactTokens !== undefined && characters === state.characters;
  return Object.freeze({
    index: state.index,
    elapsedMs: Math.max(0, state.lastAt - state.firstAt),
    tokens: exact ? state.exactTokens : tokenEstimate(characters),
    ...(exact ? { exact: true } : {}),
  });
}

function observeGeneratedBlockCounts(response, counts) {
  if (!counts || response.generatedBlockCounts === counts) return;
  response.generatedBlockCounts = counts;
  // The OpenAI adapter assembles one reasoning and one visible text block.
  // Fall back if a different adapter produces multiple blocks of either kind.
  const occurrences = { reasoning: 0, text: 0 };
  for (const state of response.observed.values()) {
    occurrences[state.type === "thinking" ? "reasoning" : "text"] += 1;
  }
  for (const state of response.observed.values()) {
    const kind = state.type === "thinking" ? "reasoning" : "text";
    const tokens = occurrences[kind] === 1 ? counts[kind] : undefined;
    if (state.exactTokens === tokens) continue;
    state.exactTokens = tokens;
    const completed = response.completed.get(state.index);
    if (tokens === undefined && completed?.receiptOnly) {
      response.completed.delete(state.index);
    } else {
      response.completed.set(state.index, {
        ...completed, metric: blockMetric(state), receiptOnly: completed?.receiptOnly ?? !completed,
      });
    }
    response.snapshot = undefined;
  }
}

function observeTextBlock(response, update, block, now) {
  const { type, contentIndex: index, delta } = update;
  const text = blockText(block);
  const hasDelta = (type === "text_delta" || type === "thinking_delta") &&
    typeof delta === "string" && delta.length > 0 && typeof text === "string";
  const movesToNext = (hasDelta || type === "text_start" || type === "thinking_start" || type === "toolcall_start") &&
    response.active !== undefined && response.active !== index;
  const endsBlock = type === "text_end" || type === "thinking_end";
  const completeIndex = movesToNext ? response.active : endsBlock ? index : undefined;
  const complete = response.observed.get(completeIndex);
  const completed = response.completed.get(completeIndex);
  if (complete && (!completed || movesToNext || completed.receiptOnly)) {
    response.completed.set(completeIndex, { metric: blockMetric(complete), followedByAnotherBlock: movesToNext });
    response.snapshot = undefined;
  }
  if (completeIndex === response.active) response.active = undefined;
  if (!hasDelta) return;

  // The adapter can resume a provisional block after an interleaved delta.
  // A previous receipt only covers the text delivered before that receipt.
  const at = now();
  let state = response.observed.get(index);
  if (!state) {
    state = { index, type: block.type, firstAt: at, lastAt: at, characters: 0 };
    response.observed.set(index, state);
  }
  state.lastAt = at;
  state.characters += delta.length;
  state.exactTokens = undefined;
  if (response.completed.delete(index)) response.snapshot = undefined;
  response.active = index;
}

function messageTokenEstimate(message) {
  let characters = 0;
  for (const block of message.content ?? []) {
    if (block.type === "toolCall") {
      characters += (block.name?.length ?? 0) + toolArgumentCharacters(block);
    } else {
      characters += blockText(block)?.length ?? 0;
    }
  }
  return tokenEstimate(characters);
}

function toolResultTokenEstimate(result) {
  // Match the tool card's text and image size heuristic when usage is absent.
  let characters = 0;
  for (const block of result.content ?? []) {
    if (block.type === "text") characters += block.text?.length ?? 0;
    else if (block.type === "image") characters += 4800;
  }
  return tokenEstimate(characters);
}

function addToolPrefill(turn, message, ctx, interrupted) {
  const results = turn.pendingToolResults;
  if (!results.length) return;
  const observation = message[toolPrefill];
  const receipt = observation ? ctx?.sessionManager?.getToolPrefillReceipt?.(observation) : undefined;
  if (receipt?.batchSize === results.length &&
      observation.toolCallIds.every((id, index) => id === results[index].toolCallId)) {
    // The batch total already includes the shared tokens displayed on its last card.
    turn.prefilledTokens = (turn.prefilledTokens ?? 0) + receipt.tokens;
  } else {
    if (interrupted) return;
    turn.prefilledTokens = results.reduce((count, result) => count + toolResultTokenEstimate(result), turn.prefilledTokens ?? 0);
    turn.prefillEstimated = true;
  }
  results.length = 0;
}

function observeToolCall(response, update, block, stopReason, now) {
  const { type, contentIndex: index, delta } = update;
  if (type !== "toolcall_start" && type !== "toolcall_delta" && type !== "toolcall_end") return;
  const call = type === "toolcall_end" ? update.toolCall ?? block : block;
  if (call?.type !== "toolCall" || response.completedTools.has(index)) return;
  const hasDelta = type === "toolcall_delta" && typeof delta === "string" && delta.length > 0;
  let state = response.observedTools.get(index);
  const at = !state || hasDelta ? now() : undefined;
  if (!state) {
    state = { firstAt: at, lastAt: at, characters: 0 };
    response.observedTools.set(index, state);
  }
  if (hasDelta) {
    state.lastAt = at;
    state.characters += delta.length;
  }
  if (type === "toolcall_end" && !incompleteToolResponse(stopReason) && isCompleteToolCall(call)) {
    // A buffered call can arrive in one frame. This measures the observed
    // argument stream, where usage-only frames do not identify individual calls.
    const metric = Object.freeze({
      id: call.id,
      elapsedMs: Math.max(0, state.lastAt - state.firstAt),
      tokens: tokenEstimate(call.name.length + (state.characters || toolArgumentCharacters(call))),
    });
    response.completedTools.set(index, { name: call.name, metric });
    response.snapshot = undefined;
  }
}

function finalToolMetrics(response, message) {
  if (!response?.completedTools.size || incompleteToolResponse(message.stopReason)) return [];
  const calls = message.content?.filter(isCompleteToolCall) ?? [];
  const finalIds = new Set(calls.map(({ id }) => id));
  const exactIds = new Set([...response.completedTools.values()].map(({ metric }) => metric.id));
  const metrics = [];
  for (const [index, { name, metric }] of response.completedTools) {
    // Preserve exact ID matches first. If a postprocessor normalized the ID,
    // verify the final call at its original position before rebinding the metric.
    if (finalIds.delete(metric.id)) {
      metrics.push(metric);
      continue;
    }
    const call = message.content?.[index];
    if (isCompleteToolCall(call) && call.name === name && !exactIds.has(call.id) && finalIds.delete(call.id)) {
      metrics.push(Object.freeze({ ...metric, id: call.id }));
    }
  }
  return metrics;
}

export default function qwenResponseMetrics(pi, { now = () => performance.now() } = {}) {
  let turn;
  let response;
  const newTurn = () => ({ startedAt: now(), userSeen: false, tokens: 0, estimated: false,
    seenMessages: new WeakSet(), seenResponses: new Set(), pendingToolResults: [],
    prefilledTokens: undefined, prefillEstimated: false });
  const reset = () => { turn = response = undefined; };
  for (const event of ["session_start", "session_switch", "session_shutdown", "agent_settled"]) {
    pi.on(event, reset);
  }

  // Automatic retries and compaction can restart the agent without a new user
  // message. Keep their time and output in the same turn until it settles.
  pi.on("agent_start", () => { turn ??= newTurn(); });
  pi.on("message_start", ({ message }) => {
    if (message?.role === "user") {
      if (!turn || turn.userSeen || turn.seenAssistant) turn = newTurn();
      turn.userSeen = true;
      response = undefined;
    } else if (isQwen(message)) {
      turn ??= newTurn();
      turn.seenAssistant = true;
      response = {
        observed: new Map(), active: undefined, completed: new Map(), snapshot: undefined,
        observedTools: new Map(), completedTools: new Map(),
      };
    }
  });

  pi.on("message_update", ({ message, assistantMessageEvent: update }) => {
    if (!response || !isQwen(message) || !update) return;
    const { contentIndex: index } = update;
    if (Number.isSafeInteger(index) && index >= 0) {
      const block = message.content?.[index];
      observeToolCall(response, update, block, message.stopReason, now);
      observeTextBlock(response, update, block, now);
    }
    observeGeneratedBlockCounts(response, update[generatedBlockTokens]);

    if (response.completed.size || response.completedTools.size) {
      response.snapshot ??= Object.freeze({
        blocks: Object.freeze([...response.completed.values()].map(({ metric }) => metric)),
        ...(response.completedTools.size ? {
          toolCalls: Object.freeze([...response.completedTools.values()].map(({ metric }) => metric)),
        } : {}),
      });
      message[key] = response.snapshot;
    } else if (message[key]) {
      delete message[key];
    }
  });

  pi.on("message_end", ({ message }, ctx) => {
    if (!turn || turn.seenMessages.has(message)) return;
    if (message?.role === "toolResult" && turn.seenAssistant) {
      turn.seenMessages.add(message);
      turn.pendingToolResults.push(message);
      return;
    }
    if (!isQwen(message)) return;
    const id = typeof message.responseId === "string" && message.responseId ? message.responseId : undefined;
    if (id && turn.seenResponses.has(id)) return;
    turn.seenMessages.add(message);
    if (id) turn.seenResponses.add(id);

    const interrupted = message.stopReason === "aborted" || message.stopReason === "error";
    addToolPrefill(turn, message, ctx, interrupted);
    const blocks = [];
    for (const state of response?.observed.values() ?? []) {
      const block = message.content?.[state.index];
      const text = blockText(block);
      if (block?.type === state.type && text?.length &&
          (!interrupted || state.exactTokens !== undefined || response.completed.get(state.index)?.followedByAnotherBlock)) {
        blocks.push(blockMetric(state, text.length));
      }
    }
    const output = message.usage?.output;
    if (Number.isSafeInteger(output) && output > 0) {
      turn.tokens += output;
      // A stopped stream can have reported only a prefix of the output.
      turn.estimated ||= interrupted;
    } else {
      // A rejected or compacted response may be stripped before persistence.
      // Only consult the observed lengths when there is no reported usage.
      let estimate = messageTokenEstimate(message);
      if (interrupted && response) {
        let streamedCharacters = 0;
        for (const state of response.observed.values()) streamedCharacters += state.characters;
        estimate = Math.max(estimate, tokenEstimate(streamedCharacters));
      }
      turn.tokens += estimate;
      turn.estimated ||= estimate > 0;
    }
    const finished = message.stopReason === "stop" &&
      (message.content ?? []).some((block) => block.type === "text" && block.text?.trim()) &&
      !message.content.some((block) => block.type === "toolCall");
    const total = finished ? Object.freeze({ elapsedMs: Math.max(0, now() - turn.startedAt), tokens: turn.tokens,
      ...(turn.estimated ? { estimated: true } : {}),
      ...(turn.prefilledTokens !== undefined ? { prefilledTokens: turn.prefilledTokens } : {}),
      ...(turn.prefillEstimated ? { prefillEstimated: true } : {}) }) : undefined;
    const toolCalls = finalToolMetrics(response, message);
    if (finished) reset();
    else response = undefined;
    if (blocks.length || total || toolCalls.length) {
      const metrics = Object.freeze({
        blocks: Object.freeze(blocks),
        ...(total ? { total } : {}),
        ...(toolCalls.length ? { toolCalls: Object.freeze(toolCalls) } : {}),
      });
      return { message: { ...message, [key]: metrics } };
    }
    if (Object.hasOwn(message, key)) {
      const finalMessage = { ...message };
      delete finalMessage[key];
      return { message: finalMessage };
    }
  });
}
