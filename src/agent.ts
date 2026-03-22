import Anthropic from "@anthropic-ai/sdk";
import { trace, context, SpanStatusCode } from "@opentelemetry/api";
import { SYSTEM_PROMPT } from "./prompts/system-prompt";
import { getMessages, setMessages, isOverBudget, isConversationOverBudget, recordUsage } from "./redis";
import { rerankWithHaiku, generateSourceMetadata, RankedResult } from "./rerank";
import { logger } from "./logger";
import {
  staticTools, routeToolCall, AgentState, ToolCallbacks,
  deduplicateResults, mergeByFile, buildFinalContext,
} from "./tools";

const MAX_TURNS = 10;

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const tracer = trace.getTracer("code-librarian-bff");

export const BUDGET_EXCEEDED_MESSAGE =
  "I'm sorry, the weekly usage limit has been reached. Please try again on Monday.";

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
      await runAgentStreamInner(prompt, conversationId, onDelta, onStatus, onSources, onSourcesPending);
    } catch (err) {
      agentSpan.recordException(err as Error);
      agentSpan.setStatus({ code: SpanStatusCode.ERROR, message: String(err) });
      throw err;
    } finally {
      agentSpan.end();
    }
  });
}

async function runAgentStreamInner(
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
    onDelta("I'm sorry, this conversation has reached its usage limit. Please start a new conversation.");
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

  const GENERATING_STATUSES = [
    "Reading through the code…",
    "Following the data flow…",
    "Putting it together…",
    "Nearly done…",
  ];

  let turns = 0;

  while (turns < MAX_TURNS) {
    const stream = anthropic.messages.stream({
      model: "claude-sonnet-4-6",
      max_tokens: 8096,
      system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
      tools: staticTools,
      // On the final turn, prevent Claude from calling tools while keeping the tools
      // array in the request so the cache key stays consistent with earlier turns.
      ...(state.inFinalPhase ? { tool_choice: { type: "none" as const } } : {}),
      messages,
    });

    // Buffer text; stream live only in the final phase so Claude's intermediate
    // reasoning/tool-calling turns are not sent to the client prematurely.
    let turnText = "";
    let firstToken = true;
    let statusInterval: ReturnType<typeof setInterval> | null = null;
    stream.on("text", text => {
      if (state.inFinalPhase && firstToken) {
        firstToken = false;
        if (statusInterval) { clearInterval(statusInterval); statusInterval = null; }
        logger.info({ conversationId }, "Claude TTFT");
      }
      turnText += text;
      if (state.inFinalPhase) onDelta(text);
    });

    if (state.inFinalPhase) {
      logger.info({ conversationId }, "Claude final response start");
      let statusIndex = 0;
      onStatus(GENERATING_STATUSES[statusIndex]);
      statusInterval = setInterval(() => {
        if (statusIndex < GENERATING_STATUSES.length - 1) {
          statusIndex++;
          onStatus(GENERATING_STATUSES[statusIndex]);
        }
      }, 5000);
      // DEBUG: uncomment to dump the full message payload sent to Claude for its final response.
      // fs.writeFileSync(`claude-payload.json`, JSON.stringify(messages, null, 2));
    }

    // In the final phase, await Claude and metadata generation in parallel.
    // Metadata was kicked off during finalize_response tool handling; using
    // Promise.all here ensures Node.js schedules both concurrently rather
    // than sequencing them if the Anthropic API queues concurrent Sonnet calls.
    const [response] = await Promise.all([
      stream.finalMessage().finally(() => { if (statusInterval) { clearInterval(statusInterval); statusInterval = null; } }),
      state.inFinalPhase && state.metadataPromise ? state.metadataPromise.then(() => null) : Promise.resolve(null),
    ]);
    if (state.inFinalPhase && state.metadataPromise) state.metadataPromise = null;

    // After the final response, set a cache breakpoint so follow-up turns read
    // the full conversation (including Claude's answer) from cache.
    if (state.inFinalPhase) {
      const content = response.content.map((block, i) => {
        if (i === response.content.length - 1 && block.type === "text") {
          return { type: "text" as const, text: block.text, cache_control: { type: "ephemeral" as const } };
        }
        return block;
      }) as Anthropic.ContentBlockParam[];
      messages.push({ role: "assistant", content });
    } else {
      messages.push({ role: "assistant", content: response.content });
    }

    const { input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens } = response.usage;
    await recordUsage(conversationId, input_tokens, output_tokens, cache_creation_input_tokens ?? 0, cache_read_input_tokens ?? 0);
    logger.info({ conversationId, turn: turns + 1, input_tokens, output_tokens, cache_read: cache_read_input_tokens ?? 0, cache_write: cache_creation_input_tokens ?? 0, stop_reason: response.stop_reason }, "Claude response");
    turns++;

    if (response.stop_reason === "end_turn") {
      // Fallback: Claude ended without calling finalize_response but had query results.
      // Rerank and inject, then loop for one final response turn.
      if (!state.hasReranked && state.allQueryResults.length > 0) {
        state.hasReranked = true;
        messages.pop();
        messages.push({ role: "assistant", content: [{ type: "text", text: "Searches complete." }] });
        const query = state.enrichedQuery ?? prompt;
        const deduped = deduplicateResults(state.allQueryResults);
        logger.warn({ conversationId, total: deduped.length, query }, "finalize_response not called — falling back");
        onStatus("Reranking…");
        const top = await rerankWithHaiku(query, deduped, conversationId);

        onSourcesPending();
        state.metadataPromise = generateSourceMetadata(query, top, conversationId)
          .then(metadata => { onSources(prompt, query, mergeByFile(metadata)); })
          .catch(err => { logger.warn({ conversationId, err: String(err) }, "Fallback metadata failed"); });

        messages.push({ role: "user", content: [
          ...buildFinalContext(top),
          { type: "text", text: `Query: "${query}"\n\nAnswer the user's question based on the code above.` },
        ] });
        state.inFinalPhase = true;
        onStatus("Generating response…");
      } else {
        if (!state.inFinalPhase && turnText) onDelta(turnText);
        break;
      }
      continue;
    }

    if (response.stop_reason === "tool_use") {
      const toolUseBlocks = response.content.filter(
        (b): b is Anthropic.ToolUseBlock => b.type === "tool_use",
      );

      const toolResults = await Promise.all(
        toolUseBlocks.map(toolUse => routeToolCall(toolUse, state, callbacks)),
      );

      // In the final phase, append the enriched query + instruction as a text block
      // alongside the tool results so data and instructions stay separate.
      const finalContent: Anthropic.MessageParam["content"] = state.inFinalPhase
        ? [...toolResults, { type: "text", text: `Query: "${state.enrichedQuery ?? prompt}"\n\nAnswer the user's question based on the code above.` }]
        : toolResults;
      messages.push({ role: "user", content: finalContent });
    }
  }

  if (state.metadataPromise) await state.metadataPromise;
  await setMessages(conversationId, messages);
}
