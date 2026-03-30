import { getMessages, setMessages, isConversationOverBudget } from "../store/conversation.store";
import { isOverBudget } from "../store/budget.store";
import { AgentJobState, AgentJobData, StreamCallbacks } from "../agent/agent";
import { logger } from "../lib/logger";
import { runTurn } from "./turn";

const MAX_TURNS = 10;

export const BUDGET_EXCEEDED_MESSAGE =
  "I'm sorry, the weekly usage limit has been reached. Please try again on Monday.";

export async function runAgentLoop(
  agentJobData: AgentJobData,
  streamCallbacks: StreamCallbacks
): Promise<void> {

  const { conversationId, prompt } = agentJobData;
  const { onDelta } = streamCallbacks;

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

  const agentJobState: AgentJobState = {
    enrichedQuery: undefined,
    mergedResults: [],
    queryToolUseIds: new Set(),
    hasRankedContext: false,
    hasReranked: false,
    metadataPromise: null,
    messages,
    prompt,
    conversationId
  };

  for (let turn = 1; turn <= MAX_TURNS; turn++) {
    const result = await runTurn(agentJobState, streamCallbacks, turn);
    if (result === "break") break;
  }

  if (agentJobState.metadataPromise) await agentJobState.metadataPromise;
  await setMessages(conversationId, messages);
}
