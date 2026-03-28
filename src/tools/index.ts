import Anthropic from "@anthropic-ai/sdk";
import { isEmbedOverBudget } from "../infra/redis";
import { QueryResult, RankedResult } from "../agent/rerank";
import { logger } from "../lib/logger";
import { handlePrepareSearch } from "./prepare-search";
import { handleRunQueries } from "./run-queries";
import { handleFinalizeResponse } from "./finalize-response";
import { handleEmbedRepository } from "./embed-repository";

export { staticTools } from "./definitions";
export { deduplicateResults, mergeByFile, buildFinalContext } from "./finalize-response";

export type AgentState = {
  enrichedQuery: string | undefined;
  allQueryResults: QueryResult[];
  queryToolUseIds: Set<string>;
  inFinalPhase: boolean;
  hasReranked: boolean;
  metadataPromise: Promise<void> | null;
  messages: Anthropic.MessageParam[];
};

export type ToolCallbacks = {
  conversationId: string;
  prompt: string;
  onStatus: (text: string) => void;
  onSources: (originalPrompt: string, query: string, results: RankedResult[]) => void;
  onSourcesPending: () => void;
};

export async function routeToolCall(
  toolUse: Anthropic.ToolUseBlock,
  state: AgentState,
  callbacks: ToolCallbacks,
): Promise<Anthropic.ToolResultBlockParam> {
  if (toolUse.name === "embed_repository") {
    if (await isEmbedOverBudget()) {
      logger.warn({ conversationId: callbacks.conversationId }, "Embed budget exceeded");
      return {
        type: "tool_result" as const,
        tool_use_id: toolUse.id,
        content: JSON.stringify({ error: "Weekly embedding budget exceeded. Please try again on Monday." }),
      };
    }
    return handleEmbedRepository(toolUse, callbacks);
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

  logger.warn({ conversationId: callbacks.conversationId, tool: toolUse.name }, "Unknown tool");
  return { type: "tool_result" as const, tool_use_id: toolUse.id, content: JSON.stringify({ error: `Unknown tool: ${toolUse.name}` }) };
}
