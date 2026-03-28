import Anthropic from "@anthropic-ai/sdk";
import { trace, SpanStatusCode } from "@opentelemetry/api";
import { embedRepository } from "../clients/code-librarian-client";
import { logger } from "../lib/logger";
import type { ToolCallbacks } from "./index";

const tracer = trace.getTracer("code-librarian-bff");

export async function handleEmbedRepository(
  toolUse: Anthropic.ToolUseBlock,
  callbacks: ToolCallbacks,
): Promise<Anthropic.ToolResultBlockParam> {
  return tracer.startActiveSpan("embed_repository", async (span) => {
    try {
      callbacks.onStatus("Indexing repository…");
      logger.info({ conversationId: callbacks.conversationId, tool: toolUse.name }, "Tool call");
      const { repo_url } = toolUse.input as { repo_url: string };
      span.setAttribute("input.value", JSON.stringify({ repo_url }));
      const embedResult = await embedRepository(repo_url, (path, index, total) => {
        const filename = path.split("/").pop() || path;
        callbacks.onStatus(`Embedding ${filename}… (${index}/${total})`);
      });
      span.setAttribute("output.value", JSON.stringify(embedResult));
      return { type: "tool_result" as const, tool_use_id: toolUse.id, content: JSON.stringify(embedResult) };
    } catch (err) {
      span.recordException(err as Error);
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw err;
    } finally {
      span.end();
    }
  });
}
