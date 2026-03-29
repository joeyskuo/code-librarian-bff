import { trace, context, SpanStatusCode } from "@opentelemetry/api";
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

const tracer = trace.getTracer("code-librarian-bff");

export async function runAgentStream(
  prompt: string,
  conversationId: string,
  onDelta: (text: string) => void,
  onStatus: (text: string) => void,
  onSources: (originalPrompt: string, query: string, results: RankedResult[]) => void,
  onSourcesPending: () => void = () => {},
): Promise<void> {
  const agentSpan = tracer.startSpan("agent", {
    attributes: { "langfuse.session.id": conversationId, "input.value": prompt },
  });
  await context.with(trace.setSpan(context.active(), agentSpan), async () => {
    try {
      await runAgentLoop(prompt, conversationId, onDelta, onStatus, onSources, onSourcesPending);
    } catch (err) {
      agentSpan.recordException(err as Error);
      agentSpan.setStatus({ code: SpanStatusCode.ERROR, message: String(err) });
      throw err;
    } finally {
      agentSpan.end();
    }
  });
}
