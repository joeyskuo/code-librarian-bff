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
  onProgress: (text: string) => void;
  onAnnotations: (originalPrompt: string, query: string, results: RankedResult[]) => void;
  onAnnotationsPending: () => void;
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

  await withSpan( "agent", 
                  { "langfuse.session.id": agentJobData.conversationId, "input.value": agentJobData.prompt },
                  () => runAgentLoop(agentJobData, streamCallbacks)
  );
}
