import Anthropic from "@anthropic-ai/sdk";

import { config } from "../config";
import { SYSTEM_PROMPT } from "../prompts/system-prompt";
import { staticTools } from "../tools";
import { type AgentJobState, type StreamCallbacks } from "./agent";
import { handleEndTurn, handleToolUse } from "./handlers";
import { processResponse } from "./response";

const anthropic = new Anthropic({ apiKey: config.ANTHROPIC_API_KEY });

export async function runTurn(
  state: AgentJobState,
  callbacks: StreamCallbacks,
  turn: number,
): Promise<"continue" | "break"> {
  const stream = anthropic.messages.stream({
    model: "claude-sonnet-4-6",
    max_tokens: 8096,
    system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
    tools: staticTools,
    // On the final turn, prevent Claude from calling tools while keeping the tools
    // array in the request so the cache key stays consistent with earlier turns.
    ...(state.rankedResults.length > 0 ? { tool_choice: { type: "none" as const } } : {}),
    messages: state.messages,
  });

  const { response, turnText } = await processResponse(stream, state, callbacks, turn);

  if (response.stop_reason === "end_turn") return handleEndTurn(turnText, state, callbacks);
  if (response.stop_reason === "tool_use") {
    await handleToolUse(response, state, callbacks);
    return "continue";
  }
  return "break";
}
