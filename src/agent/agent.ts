import type Anthropic from "@anthropic-ai/sdk";

import { runAgentLoop } from "./loop";
import { type QueryResult, type RankedResult } from "./rerank";
import { withSpan } from "../lib/tracing";

export interface AgentJobData {
  prompt: string;
  conversationId: string;
}

export interface StreamCallbacks {
  onDelta: (text: string) => void;
  onProgress: (text: string) => void;
  onAnnotations: (originalPrompt: string, query: string, results: RankedResult[] | null) => void;
}

export interface AgentJobState extends AgentJobData {
  enrichedQuery: string | undefined;
  rankedResults: QueryResult[];
  messages: Anthropic.MessageParam[];
};

export async function runAgentStream(agentJobData: AgentJobData, streamCallbacks: StreamCallbacks): Promise<void> {

  await withSpan( "agent", 
                  { "langfuse.session.id": agentJobData.conversationId, "input.value": agentJobData.prompt },
                  () => runAgentLoop(agentJobData, streamCallbacks)
  );
}
