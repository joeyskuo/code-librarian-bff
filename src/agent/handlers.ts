import type Anthropic from "@anthropic-ai/sdk";

import { type AgentJobState, type StreamCallbacks } from "../agent/agent";
import { routeToolCall } from "../tools";

export function handleEndTurn(
  turnText: string,
  state: AgentJobState,
  callbacks: StreamCallbacks,
): "continue" | "break" {
  if (state.rankedResults.length === 0 && turnText) callbacks.onDelta(turnText);
  return "break";
}

export async function handleToolUse(
  response: Anthropic.Message,
  state: AgentJobState,
  callbacks: StreamCallbacks,
): Promise<void> {
  const toolUseBlocks = response.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
  const toolResults = await Promise.all(toolUseBlocks.map((toolUse) => routeToolCall(toolUse, state, callbacks)));

  // After run_queries, append the enriched query + instruction alongside the ranked
  // context so data and instructions stay separate
  const finalContent: Anthropic.MessageParam["content"] =
    state.rankedResults.length > 0
      ? [
          ...toolResults,
          {
            type: "text",
            text: `Query: "${state.enrichedQuery ?? state.prompt}"\n\nAnswer the user's question based on the code above.`,
          },
        ]
      : toolResults;
  state.messages.push({ role: "user", content: finalContent });
}
