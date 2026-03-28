import Anthropic from "@anthropic-ai/sdk";
import { trace, SpanStatusCode } from "@opentelemetry/api";
import { queryRepositoryCode } from "../clients/code-librarian-client";
import { logger } from "../lib/logger";
import type { AgentState, ToolCallbacks } from "./index";

const tracer = trace.getTracer("code-librarian-bff");

export async function handleRunQueries(
  toolUse: Anthropic.ToolUseBlock,
  state: AgentState,
  callbacks: ToolCallbacks,
): Promise<Anthropic.ToolResultBlockParam> {
  return tracer.startActiveSpan("run_queries", async (span) => {
    try {
      const { queries, repo_url } = toolUse.input as { queries: string[]; repo_url: string };
      const limited = queries.slice(0, 3);
      span.setAttributes({ "input.value": JSON.stringify({ queries: limited, repo_url }) });
      callbacks.onStatus(`Searching…`);
      logger.info({ conversationId: callbacks.conversationId, queries: limited }, "run_queries");
      const results = await Promise.all(limited.map(q => queryRepositoryCode(q, repo_url)));
      const combined = results.flat();
      state.queryToolUseIds.add(toolUse.id);
      state.allQueryResults.push(...combined);
      span.setAttribute("output.value", JSON.stringify({ results_count: combined.length }));
      return { type: "tool_result" as const, tool_use_id: toolUse.id, content: JSON.stringify(combined) };
    } catch (err) {
      span.recordException(err as Error);
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw err;
    } finally {
      span.end();
    }
  });
}
