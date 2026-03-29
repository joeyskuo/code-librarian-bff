import { getMessages, setMessages, isOverBudget, isConversationOverBudget } from "../infra/redis";
import { AgentState, ToolCallbacks } from "../tools";
import { RankedResult } from "./rerank";
import { logger } from "../lib/logger";
import { runTurn } from "./turn";

const MAX_TURNS = 10;

export const BUDGET_EXCEEDED_MESSAGE =
  "I'm sorry, the weekly usage limit has been reached. Please try again on Monday.";

export async function runAgentLoop(
  prompt: string,
  conversationId: string,
  onDelta: (text: string) => void,
  onStatus: (text: string) => void,
  onSources: (originalPrompt: string, query: string, results: RankedResult[]) => void,
  onSourcesPending: () => void,
): Promise<void> {
  if (await isOverBudget()) {
    logger.warn({ conversationId }, "Claude budget exceeded");
    onDelta(BUDGET_EXCEEDED_MESSAGE);
    return;
  }
  if (await isConversationOverBudget(conversationId)) {
    logger.warn({ conversationId }, "Conversation budget exceeded");
    onDelta("I'm sorry, this conversation has reached its token limit. Please start a new conversation.");
    return;
  }

  const messages = await getMessages(conversationId);
  messages.push({ role: "user", content: prompt });

  const state: AgentState = {
    enrichedQuery: undefined,
    allQueryResults: [],
    queryToolUseIds: new Set(),
    inFinalPhase: false,
    hasReranked: false,
    metadataPromise: null,
    messages,
  };

  const callbacks: ToolCallbacks = {
    conversationId,
    prompt,
    onStatus,
    onSources,
    onSourcesPending,
  };

  for (let turn = 1; turn <= MAX_TURNS; turn++) {
    const result = await runTurn(state, callbacks, onDelta, turn);
    if (result === "break") break;
  }

  if (state.metadataPromise) await state.metadataPromise;
  await setMessages(conversationId, messages);
}
