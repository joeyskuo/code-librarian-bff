import { withSpan } from '../lib/tracing';
import { RankedResult } from "./rerank";
import { runAgentLoop } from "./loop";

export interface AgentStreamParams {
  prompt: string;
  conversationId: string;
  onDelta: (text: string) => void;
  onStatus: (text: string) => void;
  onSources: (originalPrompt: string, query: string, results: RankedResult[]) => void;
  onSourcesPending: () => void;
}

export { BUDGET_EXCEEDED_MESSAGE } from "./loop";

export async function runAgentStream(agentStreamParams: AgentStreamParams): Promise<void> {

  const { prompt, conversationId, onDelta, onStatus, onSources, onSourcesPending } = agentStreamParams;

  await withSpan( "agent", 
                  { "langfuse.session.id": conversationId, "input.value": prompt },
                  () => runAgentLoop(prompt, conversationId, onDelta, onStatus, onSources, onSourcesPending)
  );
}
