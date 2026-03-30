import Anthropic from "@anthropic-ai/sdk";
import { embedRepository } from "../clients/code-librarian-client";
import { logger } from "../lib/logger";
import type { StreamCallbacks } from "../agent/agent";
import { withSpan } from "../lib/tracing";


export async function handleEmbedRepository(
  toolUse: Anthropic.ToolUseBlock,
  callbacks: StreamCallbacks,
  conversationId: string,
): Promise<Anthropic.ToolResultBlockParam> {

  return withSpan("embed_repository", {}, async (span) => {

    callbacks.onStatus("Indexing repository…");

    logger.info({ conversationId, tool: toolUse.name }, "Tool call");

    const { repo_url } = toolUse.input as { repo_url: string };
    span.setAttribute("input.value", JSON.stringify({ repo_url }));

    const embedResult = await embedRepository(repo_url, (path, index, total) => {
      const filename = path.split("/").pop() || path;
      callbacks.onStatus(`Embedding ${filename}… (${index}/${total})`);
    });

    span.setAttribute("output.value", JSON.stringify(embedResult));

    return { type: "tool_result" as const, tool_use_id: toolUse.id, content: JSON.stringify(embedResult) };
  });
}
