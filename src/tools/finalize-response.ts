import Anthropic from "@anthropic-ai/sdk";
import { QueryResult, RankedResult, rerankWithHaiku, generateAnnotations } from "../agent/rerank";
import { logger } from "../lib/logger";
import type { AgentJobState, StreamCallbacks } from "../agent/agent";
import { withSpan } from "../lib/tracing";

export function deduplicateResults(results: QueryResult[]): QueryResult[] {
  const seen = new Set<string>();
  return results.filter(r => {
    const key = `${r.file_path}:${r.start_line}:${r.end_line}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function mergeByFile(results: RankedResult[]): RankedResult[] {
  const map = new Map<string, RankedResult>();
  for (const r of results) {
    const existing = map.get(r.file_path);
    if (!existing) {
      map.set(r.file_path, { ...r, highlights: [...r.highlights] });
    } else {
      existing.start_line = Math.min(existing.start_line, r.start_line);
      existing.end_line = Math.max(existing.end_line, r.end_line);
      existing.highlights.push(...r.highlights);
    }
  }
  return Array.from(map.values());
}

// Code sections passed to Claude as the finalize_response tool result.
// Includes full code content since query result messages are stripped before the final turn.
export function buildFinalContext(results: QueryResult[]): Array<{ type: "text"; text: string }> {
  return results.map(r => ({ type: "text" as const, text: `### ${r.filename}\n${r.content}` }));
}

export async function handleFinalizeResponse(
  toolUse: Anthropic.ToolUseBlock,
  state: AgentJobState,
  callbacks: StreamCallbacks,
): Promise<Anthropic.ToolResultBlockParam> {
  return withSpan("finalize_response", {}, async (span) => {
    state.hasReranked = true;
    const query = state.enrichedQuery ?? state.prompt;
    const deduped = deduplicateResults(state.mergedResults);

    // Strip query result content from message history; no longer needed
    for (const msg of state.messages) {
      if (msg.role === "user" && Array.isArray(msg.content)) {
        for (const block of msg.content as Anthropic.ToolResultBlockParam[]) {
          if (block.type === "tool_result" && state.queryToolUseIds.has(block.tool_use_id)) {
            block.content = "";
          }
        }
      }
    }
    logger.info({ conversationId: state.conversationId, total: state.mergedResults.length, deduped: deduped.length, query }, "Reranking with Haiku");

    callbacks.onProgress("Reranking…");
    const rerankedResults = await rerankWithHaiku(query, deduped, state.conversationId);

    // send annotation pending signal, then start request
    callbacks.onAnnotations(state.prompt, query, null);
    generateAnnotations(query, rerankedResults, state.conversationId)
      .then(annotation => { callbacks.onAnnotations(state.prompt, query, mergeByFile(annotation)); })
      .catch(err => { logger.warn({ conversationId: state.conversationId, err: String(err) }, "Annotation generation failed"); });

    state.hasRankedContext = true;
    callbacks.onProgress("Generating response…");
    span.setAttributes({ "input.value": JSON.stringify({ query, results_count: deduped.length }), "output.value": JSON.stringify({ ranked_results_count: rerankedResults.length }) });
    return {
      type: "tool_result" as const,
      tool_use_id: toolUse.id,
      content: buildFinalContext(rerankedResults),
    };
  });
}
