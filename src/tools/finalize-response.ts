import Anthropic from "@anthropic-ai/sdk";
import { trace, SpanStatusCode } from "@opentelemetry/api";
import { QueryResult, RankedResult, rerankWithHaiku, generateSourceMetadata } from "../agent/rerank";
import { logger } from "../lib/logger";
import type { AgentState, ToolCallbacks } from "./index";

const tracer = trace.getTracer("code-librarian-bff");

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
// The enriched query and answer instruction are injected as a separate text block alongside
// the tool result in the final user message — keeping data and instructions separate.
export function buildFinalContext(results: QueryResult[]): Array<{ type: "text"; text: string }> {
  return results.map(r => ({ type: "text" as const, text: `### ${r.filename}\n${r.content}` }));
}

export async function handleFinalizeResponse(
  toolUse: Anthropic.ToolUseBlock,
  state: AgentState,
  callbacks: ToolCallbacks,
): Promise<Anthropic.ToolResultBlockParam> {
  return tracer.startActiveSpan("finalize_response", async (span) => {
    try {
      state.hasReranked = true;
      const query = state.enrichedQuery ?? callbacks.prompt;
      const deduped = deduplicateResults(state.allQueryResults);

      // Strip query result content from message history — already accumulated
      // into allQueryResults, no longer needed in context for Claude's final turn.
      for (const msg of state.messages) {
        if (msg.role === "user" && Array.isArray(msg.content)) {
          for (const block of msg.content as Anthropic.ToolResultBlockParam[]) {
            if (block.type === "tool_result" && state.queryToolUseIds.has(block.tool_use_id)) {
              block.content = "";
            }
          }
        }
      }
      logger.info({ conversationId: callbacks.conversationId, total: state.allQueryResults.length, deduped: deduped.length, query }, "Reranking with Haiku");

      callbacks.onStatus("Reranking…");
      const top = await rerankWithHaiku(query, deduped, callbacks.conversationId);

      // Fire Sonnet metadata concurrently with Claude's final response
      callbacks.onSourcesPending();
      state.metadataPromise = generateSourceMetadata(query, top, callbacks.conversationId)
        .then(metadata => { callbacks.onSources(callbacks.prompt, query, mergeByFile(metadata)); })
        .catch(err => { logger.warn({ conversationId: callbacks.conversationId, err: String(err) }, "Metadata generation failed"); });

      state.inFinalPhase = true;
      callbacks.onStatus("Generating response…");
      span.setAttributes({ "input.value": JSON.stringify({ query, results_count: deduped.length }), "output.value": JSON.stringify({ top_count: top.length }) });
      return {
        type: "tool_result" as const,
        tool_use_id: toolUse.id,
        content: buildFinalContext(top),
      };
    } catch (err) {
      span.recordException(err as Error);
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw err;
    } finally {
      span.end();
    }
  });
}
