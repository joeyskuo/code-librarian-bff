import Anthropic from "@anthropic-ai/sdk";
import { withSpan } from "../lib/tracing";
import { QueryResult, RankedResult } from "./rerank";
import { runAgentLoop } from "./loop";

export interface AgentJobData {
  prompt: string;
  conversationId: string;
}

export interface StreamCallbacks {
  onDelta: (text: string) => void;
  onStatus: (text: string) => void;
  onSources: (originalPrompt: string, query: string, results: RankedResult[]) => void;
  onSourcesPending: () => void;
}

export interface AgentJobState extends AgentJobData {
  enrichedQuery: string | undefined;
  mergedResults: QueryResult[];
  queryToolUseIds: Set<string>;
  inFinalPhase: boolean;
  hasReranked: boolean;
  metadataPromise: Promise<void> | null;
  messages: Anthropic.MessageParam[];
};

export async function runAgentStream(agentJobData: AgentJobData, streamCallbacks: StreamCallbacks): Promise<void> {

  const { conversationId, prompt } = agentJobData;

  await withSpan( "agent", 
                  { "langfuse.session.id": conversationId, "input.value": prompt },
                  () => runAgentLoop(agentJobData, streamCallbacks)
  );
}
