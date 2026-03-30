import Anthropic from "@anthropic-ai/sdk";
import { queryRepositoryCode } from "../clients/code-librarian-client";
import { logger } from "../lib/logger";
import type { AgentJobState, StreamCallbacks } from "../agent/agent";
import { withSpan } from "../lib/tracing";
import { rerankWithHaiku } from "../agent/rerank";
import { deduplicateResults, buildFinalContext } from "./finalize-response";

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
    const deduped = deduplicateResults(results.flat());

    logger.info({ conversationId: state.conversationId, total: deduped.length, query }, "Reranking with Haiku");
    callbacks.onProgress("Reranking…");

    const rerankedResults = await rerankWithHaiku(query, deduped, state.conversationId);
    state.rankedResults = rerankedResults;
    callbacks.onAnnotations(state.prompt, query, null);
    callbacks.onProgress("Generating response…");

    span.setAttributes({ "output.value": JSON.stringify({ results_count: deduped.length, ranked_count: rerankedResults.length }) });

    return { type: "tool_result" as const, tool_use_id: toolUse.id, content: buildFinalContext(rerankedResults) };
  });
}
