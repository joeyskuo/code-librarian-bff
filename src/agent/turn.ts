import Anthropic from "@anthropic-ai/sdk";
import { SYSTEM_PROMPT } from "../prompts/system-prompt";
import { recordUsage } from "../redis";
import { staticTools, AgentState, ToolCallbacks } from "../tools";
import { logger } from "../logger";
import { handleEndTurn, handleToolUse } from "./handlers";

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const GENERATING_STATUSES = [
  "Reading through the code…",
  "Following the data flow…",
  "Putting it together…",
  "Nearly done…",
];

export async function runTurn(
  state: AgentState,
  callbacks: ToolCallbacks,
  onDelta: (text: string) => void,
  turn: number,
): Promise<"continue" | "break"> {
  const stream = anthropic.messages.stream({
    model: "claude-sonnet-4-6",
    max_tokens: 8096,
    system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
    tools: staticTools,
    // On the final turn, prevent Claude from calling tools while keeping the tools
    // array in the request so the cache key stays consistent with earlier turns.
    ...(state.inFinalPhase ? { tool_choice: { type: "none" as const } } : {}),
    messages: state.messages,
  });

  const { getTurnText, clearStatusInterval } = attachStreamHandlers(stream, state, callbacks, onDelta);

  // In the final phase, await Claude and metadata generation in parallel.
  // Metadata was kicked off during finalize_response tool handling; using
  // Promise.all here ensures Node.js schedules both concurrently rather
  // than sequencing them if the Anthropic API queues concurrent Sonnet calls.
  const [response] = await Promise.all([
    stream.finalMessage().finally(clearStatusInterval),
    state.inFinalPhase && state.metadataPromise
      ? state.metadataPromise.then(() => null)
      : Promise.resolve(null),
  ]);
  if (state.inFinalPhase && state.metadataPromise) state.metadataPromise = null;

  appendAssistantMessage(response, state);
  await logUsage(response, callbacks.conversationId, turn);

  if (response.stop_reason === "end_turn") return handleEndTurn(getTurnText(), state, callbacks, onDelta);
  if (response.stop_reason === "tool_use") { await handleToolUse(response, state, callbacks); return "continue"; }
  return "break";
}

function attachStreamHandlers(
  stream: ReturnType<typeof anthropic.messages.stream>,
  state: AgentState,
  callbacks: ToolCallbacks,
  onDelta: (text: string) => void,
): { getTurnText: () => string; clearStatusInterval: () => void } {
  let turnText = "";
  let firstToken = true;
  let statusInterval: ReturnType<typeof setInterval> | null = null;

  stream.on("text", (text: string) => {
    if (state.inFinalPhase && firstToken) {
      firstToken = false;
      if (statusInterval) { clearInterval(statusInterval); statusInterval = null; }
      logger.info({ conversationId: callbacks.conversationId }, "Claude TTFT");
    }
    turnText += text;
    if (state.inFinalPhase) onDelta(text);
  });

  if (state.inFinalPhase) {
    logger.info({ conversationId: callbacks.conversationId }, "Claude final response start");
    let statusIndex = 0;
    callbacks.onStatus(GENERATING_STATUSES[statusIndex]);
    statusInterval = setInterval(() => {
      if (statusIndex < GENERATING_STATUSES.length - 1) {
        statusIndex++;
        callbacks.onStatus(GENERATING_STATUSES[statusIndex]);
      }
    }, 5000);
    // DEBUG: uncomment to dump the full message payload sent to Claude for its final response.
    // fs.writeFileSync(`claude-payload.json`, JSON.stringify(state.messages, null, 2));
  }

  return {
    getTurnText: () => turnText,
    clearStatusInterval: () => { if (statusInterval) { clearInterval(statusInterval); statusInterval = null; } },
  };
}

function appendAssistantMessage(response: Anthropic.Message, state: AgentState): void {
  // After the final response, set a cache breakpoint so follow-up turns read
  // the full conversation (including Claude's answer) from cache.
  if (state.inFinalPhase) {
    const content = response.content.map((block, i) => {
      if (i === response.content.length - 1 && block.type === "text") {
        return { type: "text" as const, text: block.text, cache_control: { type: "ephemeral" as const } };
      }
      return block;
    }) as Anthropic.ContentBlockParam[];
    state.messages.push({ role: "assistant", content });
  } else {
    state.messages.push({ role: "assistant", content: response.content });
  }
}

async function logUsage(response: Anthropic.Message, conversationId: string, turn: number): Promise<void> {
  const { input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens } = response.usage;
  await recordUsage(conversationId, input_tokens, output_tokens, cache_creation_input_tokens ?? 0, cache_read_input_tokens ?? 0);
  logger.info({ conversationId, turn, input_tokens, output_tokens, cache_read: cache_read_input_tokens ?? 0, cache_write: cache_creation_input_tokens ?? 0, stop_reason: response.stop_reason }, "Claude response");
}
