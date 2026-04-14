import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";

import { deduplicateResults, buildFinalContext } from "./finalize-response";
import type { AgentJobState, StreamCallbacks } from "../agent/agent";
import { rerankWithHaiku } from "../agent/rerank";
import { queryRepositoryCode } from "../clients/code-librarian-client";
import { logger } from "../lib/logger";
import { withSpan } from "../lib/tracing";

const RunQueriesInputSchema = z.object({
  repo_url: z.string().trim().min(1),
  sub_queries: z
    .array(z.string().trim().min(1))
    .min(1)
    .max(3)
    .transform((arr) => arr.slice(0, 3)),
});

export async function handleRunQueries(
  toolUse: Anthropic.ToolUseBlock,
  state: AgentJobState,
  callbacks: StreamCallbacks,
): Promise<Anthropic.ToolResultBlockParam> {
  return withSpan("run_queries", {}, async (span) => {
    const parsed = RunQueriesInputSchema.safeParse(toolUse.input);
    if (!parsed.success) {
      return {
        type: "tool_result" as const,
        tool_use_id: toolUse.id,
        content: JSON.stringify({ error: "repo_url and at least one sub_query are required" }),
        is_error: true,
      };
    }
    const { repo_url, sub_queries: subQueries } = parsed.data;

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
