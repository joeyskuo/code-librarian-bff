import Anthropic from "@anthropic-ai/sdk";
import { queryRepositoryCode } from "../clients/code-librarian-client";
import { logger } from "../lib/logger";
import type { AgentJobState, StreamCallbacks } from "../agent/agent";
import { withSpan } from "../lib/tracing";

export async function handleRunQueries(
  toolUse: Anthropic.ToolUseBlock,
  state: AgentJobState,
  callbacks: StreamCallbacks,
): Promise<Anthropic.ToolResultBlockParam> {

  return withSpan("run_queries", {}, async (span) => {

    const { sub_queries, repo_url } = toolUse.input as { sub_queries: string[]; repo_url: string };
    const subQueries = sub_queries.slice(0, 3);
    const query = state.enrichedQuery ?? state.prompt;

    span.setAttributes({ "input.value": JSON.stringify({ queries: subQueries, repo_url }) });

    callbacks.onProgress(`Searching…`);
    logger.info({ conversationId: state.conversationId, queries: subQueries }, "run_queries");

    const results = await Promise.all(subQueries.map(q => queryRepositoryCode(q, repo_url)));
    const combined = results.flat();

    state.queryToolUseIds.add(toolUse.id);  // track for deletion later to reduce token writes
    state.mergedResults.push(...combined);

    span.setAttribute("output.value", JSON.stringify({ results_count: combined.length }));

    return { type: "tool_result" as const, tool_use_id: toolUse.id, content: JSON.stringify(combined) };
  });
}
