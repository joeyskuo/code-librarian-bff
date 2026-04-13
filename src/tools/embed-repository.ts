import type Anthropic from "@anthropic-ai/sdk";

import type { AgentJobState, StreamCallbacks } from "../agent/agent";
import { embedRepository } from "../clients/code-librarian-client";
import { logger } from "../lib/logger";
import { withSpan } from "../lib/tracing";
import { isEmbedOverBudget } from "../store/budget.store";

export async function handleEmbedRepository(
  toolUse: Anthropic.ToolUseBlock,
  state: AgentJobState,
  callbacks: StreamCallbacks,
): Promise<Anthropic.ToolResultBlockParam> {
  return withSpan("embed_repository", {}, async (span) => {
    if (await isEmbedOverBudget()) {
      logger.warn({ conversationId: state.conversationId }, "Embed budget exceeded");
      return {
        type: "tool_result" as const,
        tool_use_id: toolUse.id,
        content: JSON.stringify({ error: "Weekly embedding budget exceeded. Please try again on Monday." }),
      };
    }

    const input = toolUse.input as Record<string, unknown>;
    const repo_url = typeof input?.repo_url === "string" ? input.repo_url.trim() : "";

    if (!repo_url) {
      return {
        type: "tool_result" as const,
        tool_use_id: toolUse.id,
        content: JSON.stringify({ error: "repo_url is required" }),
        is_error: true,
      };
    }

    span.setAttribute("input.value", JSON.stringify({ repo_url }));
    logger.info({ conversationId: state.conversationId, tool: toolUse.name }, "Tool call");
    callbacks.onProgress("Indexing repository\u2026");

    const embedResult = await embedRepository(repo_url, (path, index, total) => {
      const filename = path.split("/").pop() ?? path;
      callbacks.onProgress(`Embedding ${filename}… (${index}/${total})`);
    });

    span.setAttribute("output.value", JSON.stringify(embedResult));

    return { type: "tool_result" as const, tool_use_id: toolUse.id, content: JSON.stringify(embedResult) };
  });
}
