import type Anthropic from "@anthropic-ai/sdk";
import type { MessageStream } from "@anthropic-ai/sdk/lib/MessageStream";

import { type AgentJobState, type StreamCallbacks } from "./agent";
import { generateAnnotations } from "./rerank";
import { logger } from "../lib/logger";
import { recordUsage } from "../store/budget.store";
import { mergeByFile } from "../tools";

const THINKING_MESSAGES = [
  "Reading through the code…",
  "Following the data flow…",
  "Putting it together…",
  "Nearly done…",
] as const;

export async function processResponse(
  stream: MessageStream,
  state: AgentJobState,
  callbacks: StreamCallbacks,
  turn: number,
): Promise<{ response: Anthropic.Message; turnText: string }> {
  const { getTurnText, clearStatusInterval } = attachStreamHandlers(stream, state, callbacks);

  const query = state.enrichedQuery ?? state.prompt;
  const [response] = await Promise.all([
    stream.finalMessage().finally(clearStatusInterval),
    state.rankedResults.length > 0
      ? generateAnnotations(query, state.rankedResults, state.conversationId)
          .then((annotation) => callbacks.onAnnotations(state.prompt, query, mergeByFile(annotation)))
          .catch((err) =>
            logger.warn({ conversationId: state.conversationId, err: String(err) }, "Annotation generation failed"),
          )
      : Promise.resolve(),
  ]);

  appendAssistantMessage(response, state);
  await logUsage(response, state.conversationId, turn);

  return { response, turnText: getTurnText() };
}

function attachStreamHandlers(
  stream: MessageStream,
  state: AgentJobState,
  callbacks: StreamCallbacks,
): { getTurnText: () => string; clearStatusInterval: () => void } {
  let turnText = "";
  let firstToken = true;
  let statusInterval: ReturnType<typeof setInterval> | null = null;

  stream.on("text", (text: string) => {
    if (state.rankedResults.length > 0 && firstToken) {
      firstToken = false;
      if (statusInterval) {
        clearInterval(statusInterval);
        statusInterval = null;
      }
      logger.info({ conversationId: state.conversationId }, "Claude TTFT");
    }
    turnText += text;
    if (state.rankedResults.length > 0) callbacks.onDelta(text);
  });

  if (state.rankedResults.length > 0) {
    logger.info({ conversationId: state.conversationId }, "Claude final response start");
    let progressIndex = 0;
    const emitProgress = (index: number): void => {
      const message = THINKING_MESSAGES[index];
      if (message) callbacks.onProgress(message);
    };
    emitProgress(progressIndex);
    statusInterval = setInterval(() => {
      if (progressIndex < THINKING_MESSAGES.length - 1) {
        progressIndex++;
        emitProgress(progressIndex);
      }
    }, 5000);
    // DEBUG: uncomment to dump the full message payload sent to Claude for its final response.
    // fs.writeFileSync(`claude-payload.json`, JSON.stringify(state.messages, null, 2));
  }

  return {
    getTurnText: () => turnText,
    clearStatusInterval: () => {
      if (statusInterval) {
        clearInterval(statusInterval);
        statusInterval = null;
      }
    },
  };
}

function appendAssistantMessage(response: Anthropic.Message, state: AgentJobState): void {
  // After the final response, set a cache breakpoint so follow-up turns read
  // the full conversation (including Claude's answer) from cache.
  if (state.rankedResults.length > 0) {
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
  await recordUsage(
    conversationId,
    input_tokens,
    output_tokens,
    cache_creation_input_tokens ?? 0,
    cache_read_input_tokens ?? 0,
  );
  logger.info(
    {
      conversationId,
      turn,
      input_tokens,
      output_tokens,
      cache_read: cache_read_input_tokens ?? 0,
      cache_write: cache_creation_input_tokens ?? 0,
      stop_reason: response.stop_reason,
    },
    "Claude response",
  );
}
