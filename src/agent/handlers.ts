import Anthropic from "@anthropic-ai/sdk";
import { routeToolCall, deduplicateResults, mergeByFile, buildFinalContext } from "../tools";
import { AgentJobState, StreamCallbacks } from "../agent/agent";
import { rerankWithHaiku } from "./rerank";
import { logger } from "../lib/logger";

export async function handleEndTurn(
  turnText: string,
  state: AgentJobState,
  callbacks: StreamCallbacks,
): Promise<"continue" | "break"> {

  // Fallback: Claude ended without calling finalize_response but had query results.
  // Rerank and inject, then loop for one final response turn.
  if (state.rankedResults.length === 0 && state.mergedResults.length > 0) {

    // remove latest message with stop_reason === "end_turn"
    state.messages.pop();
    state.messages.push({ role: "assistant", content: [{ type: "text", text: "Searches complete." }] });

    const query = state.enrichedQuery ?? state.prompt;
    const deduped = deduplicateResults(state.mergedResults);

    logger.warn({ conversationId: state.conversationId, total: deduped.length, query }, "finalize_response not called. falling back");

    callbacks.onProgress("Reranking…");

    state.rankedResults = await rerankWithHaiku(query, deduped, state.conversationId);
    callbacks.onAnnotations(state.prompt, query, null);

    state.messages.push({ role: "user", content: [
      ...buildFinalContext(state.rankedResults),
      { type: "text", text: `Query: "${query}"\n\nAnswer the user's question based on the code above.` },
    ]});
    state.hasRankedContext = true;
    callbacks.onProgress("Generating response…");
    return "continue";
  }

  if (!state.hasRankedContext && turnText) callbacks.onDelta(turnText);
  return "break";
}

export async function handleToolUse(
  response: Anthropic.Message,
  state: AgentJobState,
  callbacks: StreamCallbacks,
): Promise<void> {
  const toolUseBlocks = response.content.filter(
    (b): b is Anthropic.ToolUseBlock => b.type === "tool_use",
  );
  const toolResults = await Promise.all(
    toolUseBlocks.map(toolUse => routeToolCall(toolUse, state, callbacks)),
  );

  // In the final phase, append the enriched query + instruction as a text block
  // alongside the tool results so data and instructions stay separate.
  const finalContent: Anthropic.MessageParam["content"] = state.hasRankedContext
    ? [...toolResults, { type: "text", text: `Query: "${state.enrichedQuery ?? state.prompt}"\n\nAnswer the user's question based on the code above.` }]
    : toolResults;
  state.messages.push({ role: "user", content: finalContent });
}
