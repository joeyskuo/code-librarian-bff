import Anthropic from "@anthropic-ai/sdk";
import { AgentState, ToolCallbacks, routeToolCall, deduplicateResults, mergeByFile, buildFinalContext } from "../tools";
import { rerankWithHaiku, generateSourceMetadata } from "./rerank";
import { logger } from "../lib/logger";

export async function handleEndTurn(
  turnText: string,
  state: AgentState,
  callbacks: ToolCallbacks,
  onDelta: (text: string) => void,
): Promise<"continue" | "break"> {
  // Fallback: Claude ended without calling finalize_response but had query results.
  // Rerank and inject, then loop for one final response turn.
  if (!state.hasReranked && state.allQueryResults.length > 0) {
    state.hasReranked = true;
    state.messages.pop();
    state.messages.push({ role: "assistant", content: [{ type: "text", text: "Searches complete." }] });
    const query = state.enrichedQuery ?? callbacks.prompt;
    const deduped = deduplicateResults(state.allQueryResults);
    logger.warn({ conversationId: callbacks.conversationId, total: deduped.length, query }, "finalize_response not called — falling back");
    callbacks.onStatus("Reranking…");
    const top = await rerankWithHaiku(query, deduped, callbacks.conversationId);

    callbacks.onSourcesPending();
    state.metadataPromise = generateSourceMetadata(query, top, callbacks.conversationId)
      .then(metadata => { callbacks.onSources(callbacks.prompt, query, mergeByFile(metadata)); })
      .catch(err => { logger.warn({ conversationId: callbacks.conversationId, err: String(err) }, "Fallback metadata failed"); });

    state.messages.push({ role: "user", content: [
      ...buildFinalContext(top),
      { type: "text", text: `Query: "${query}"\n\nAnswer the user's question based on the code above.` },
    ]});
    state.inFinalPhase = true;
    callbacks.onStatus("Generating response…");
    return "continue";
  }

  if (!state.inFinalPhase && turnText) onDelta(turnText);
  return "break";
}

export async function handleToolUse(
  response: Anthropic.Message,
  state: AgentState,
  callbacks: ToolCallbacks,
): Promise<void> {
  const toolUseBlocks = response.content.filter(
    (b): b is Anthropic.ToolUseBlock => b.type === "tool_use",
  );
  const toolResults = await Promise.all(
    toolUseBlocks.map(toolUse => routeToolCall(toolUse, state, callbacks)),
  );

  // In the final phase, append the enriched query + instruction as a text block
  // alongside the tool results so data and instructions stay separate.
  const finalContent: Anthropic.MessageParam["content"] = state.inFinalPhase
    ? [...toolResults, { type: "text", text: `Query: "${state.enrichedQuery ?? callbacks.prompt}"\n\nAnswer the user's question based on the code above.` }]
    : toolResults;
  state.messages.push({ role: "user", content: finalContent });
}
