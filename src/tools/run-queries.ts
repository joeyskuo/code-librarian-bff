import type Anthropic from "@anthropic-ai/sdk";

import { deduplicateResults, buildFinalContext } from "./finalize-response";
import type { AgentJobState, StreamCallbacks } from "../agent/agent";
import { rerankWithHaiku } from "../agent/rerank";
import { queryRepositoryCode } from "../clients/code-librarian-client";
import { logger } from "../lib/logger";
import { withSpan } from "../lib/tracing";

export async function handleRunQueries(
  toolUse: Anthropic.ToolUseBlock,
  state: AgentJobState,
  callbacks: StreamCallbacks,
): Promise<Anthropic.ToolResultBlockParam> {
  return withSpan("run_queries", {}, async (span) => {
    const input = toolUse.input as Record<string, unknown>;
    const repo_url = typeof input?.repo_url === "string" ? input.repo_url.trim() : "";
    const rawQueries = Array.isArray(input?.sub_queries) ? input.sub_queries : [];
    const subQueries = rawQueries.filter((q): q is string => typeof q === "string" && q.trim().length > 0).slice(0, 3);

    if (!repo_url || subQueries.length === 0) {
      return {
        type: "tool_result" as const,
        tool_use_id: toolUse.id,
        content: JSON.stringify({ error: "repo_url and at least one sub_query are required" }),
        is_error: true,
      };
    }

    const query = state.enrichedQuery ?? state.prompt;

    span.setAttributes({ "input.value": JSON.stringify({ queries: subQueries, repo_url }) });

    callbacks.onProgress(`Searching…`);
    logger.info({ conversationId: state.conversationId, queries: subQueries }, "run_queries");

    const results = await Promise.all(subQueries.map((q) => queryRepositoryCode(q, repo_url)));
    const deduped = deduplicateResults(results.flat());

    logger.info({ conversationId: state.conversationId, total: deduped.length, query }, "Reranking with Haiku");
    callbacks.onProgress("Reranking…");

    const rerankedResults = await rerankWithHaiku(query, deduped, state.conversationId);
    state.rankedResults = rerankedResults;
    callbacks.onAnnotations(state.prompt, query, null);
    callbacks.onProgress("Generating response…");

    span.setAttributes({
      "output.value": JSON.stringify({ results_count: deduped.length, ranked_count: rerankedResults.length }),
    });

    return { type: "tool_result" as const, tool_use_id: toolUse.id, content: buildFinalContext(rerankedResults) };
  });
}
