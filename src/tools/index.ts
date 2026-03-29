import Anthropic from "@anthropic-ai/sdk";
import { isEmbedOverBudget } from "../infra/redis";
import { AgentJobState, StreamCallbacks } from "../agent/agent";
import { logger } from "../lib/logger";
import { handlePrepareSearch } from "./prepare-search";
import { handleRunQueries } from "./run-queries";
import { handleFinalizeResponse } from "./finalize-response";
import { handleEmbedRepository } from "./embed-repository";

export { staticTools } from "./definitions";
export { deduplicateResults, mergeByFile, buildFinalContext } from "./finalize-response";

export async function routeToolCall(
  toolUse: Anthropic.ToolUseBlock,
  state: AgentJobState,
  callbacks: StreamCallbacks,
): Promise<Anthropic.ToolResultBlockParam> {
  if (toolUse.name === "embed_repository") {
    if (await isEmbedOverBudget()) {
      logger.warn({ conversationId: state.conversationId }, "Embed budget exceeded");
      return {
        type: "tool_result" as const,
        tool_use_id: toolUse.id,
        content: JSON.stringify({ error: "Weekly embedding budget exceeded. Please try again on Monday." }),
      };
    }
    return handleEmbedRepository(toolUse, callbacks, state.conversationId);
  }

  if (toolUse.name === "prepare_search") {
    return handlePrepareSearch(toolUse, state, callbacks);
  }

  if (toolUse.name === "finalize_response" && !state.hasReranked) {
    return handleFinalizeResponse(toolUse, state, callbacks);
  }

  if (toolUse.name === "run_queries") {
    return handleRunQueries(toolUse, state, callbacks);
  }

  logger.warn({ conversationId: state.conversationId, tool: toolUse.name }, "Unknown tool");
  return { type: "tool_result" as const, tool_use_id: toolUse.id, content: JSON.stringify({ error: `Unknown tool: ${toolUse.name}` }) };
}
