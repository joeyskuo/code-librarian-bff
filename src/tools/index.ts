import type Anthropic from "@anthropic-ai/sdk";

import { handleEmbedRepository } from "./embed-repository";
import { handlePrepareSearch } from "./prepare-search";
import { handleRunQueries } from "./run-queries";
import { type AgentJobState, type StreamCallbacks } from "../agent/agent";
import { logger } from "../lib/logger";

export { staticTools } from "./definitions";
export { deduplicateResults, mergeByFile, buildFinalContext } from "./finalize-response";

export async function routeToolCall(
  toolUse: Anthropic.ToolUseBlock,
  state: AgentJobState,
  callbacks: StreamCallbacks,
): Promise<Anthropic.ToolResultBlockParam> {
  switch (toolUse.name) {
    case "embed_repository":
      return handleEmbedRepository(toolUse, state, callbacks);

    case "prepare_search":
      return handlePrepareSearch(toolUse, state, callbacks);

    case "run_queries":
      return handleRunQueries(toolUse, state, callbacks);
  }

  logger.warn({ conversationId: state.conversationId, tool: toolUse.name }, "Unknown tool");
  return {
    type: "tool_result" as const,
    tool_use_id: toolUse.id,
    content: JSON.stringify({ error: `Unknown tool: ${toolUse.name}` }),
  };
}
