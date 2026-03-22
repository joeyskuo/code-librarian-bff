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

const GENERATING_STATUSES = [
  "Reading through the code…",
  "Following the data flow…",
  "Putting it together…",
  "Nearly done…",
];

// ─── AgentRunner ────────────────────────────────────────────────────────────

class AgentRunner {
  private readonly state: AgentState;
  private readonly callbacks: ToolCallbacks;
  private turns = 0;

  private get messages() { return this.state.messages; }

  constructor(
    private readonly prompt: string,
    private readonly conversationId: string,
    private readonly onDelta: (text: string) => void,
    onStatus: (text: string) => void,
    onSources: (originalPrompt: string, query: string, results: RankedResult[]) => void,
    onSourcesPending: () => void,
  ) {
    this.state = {
      enrichedQuery: undefined,
      allQueryResults: [],
      queryToolUseIds: new Set(),
      inFinalPhase: false,
      hasReranked: false,
      metadataPromise: null,
      messages: [],
    };
    this.callbacks = { conversationId, prompt, onStatus, onSources, onSourcesPending };
  }

  async run(): Promise<void> {
    if (await isOverBudget()) {
      logger.warn({ conversationId: this.conversationId }, "Claude budget exceeded");
      this.onDelta(BUDGET_EXCEEDED_MESSAGE);
      return;
    }
    if (await isConversationOverBudget(this.conversationId)) {
      logger.warn({ conversationId: this.conversationId }, "Conversation budget exceeded");
      this.onDelta("I'm sorry, this conversation has reached its usage limit. Please start a new conversation.");
      return;
    }

    this.state.messages = await getMessages(this.conversationId);
    this.messages.push({ role: "user", content: this.prompt });

    while (this.turns < MAX_TURNS) {
      const result = await this.runTurn();
      if (result === "break") break;
    }

    if (this.state.metadataPromise) await this.state.metadataPromise;
    await setMessages(this.conversationId, this.messages);
  }

  // ── Turn ──────────────────────────────────────────────────────────────────

  private async runTurn(): Promise<"continue" | "break"> {
    const stream = anthropic.messages.stream({
      model: "claude-sonnet-4-6",
      max_tokens: 8096,
      system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
      tools: staticTools,
      // On the final turn, prevent Claude from calling tools while keeping the tools
      // array in the request so the cache key stays consistent with earlier turns.
      ...(this.state.inFinalPhase ? { tool_choice: { type: "none" as const } } : {}),
      messages: this.messages,
    });

    const { getTurnText, clearStatusInterval } = this.attachStreamHandlers(stream);

    // In the final phase, await Claude and metadata generation in parallel.
    // Metadata was kicked off during finalize_response tool handling; using
    // Promise.all here ensures Node.js schedules both concurrently rather
    // than sequencing them if the Anthropic API queues concurrent Sonnet calls.
    const [response] = await Promise.all([
      stream.finalMessage().finally(clearStatusInterval),
      this.state.inFinalPhase && this.state.metadataPromise
        ? this.state.metadataPromise.then(() => null)
        : Promise.resolve(null),
    ]);
    if (this.state.inFinalPhase && this.state.metadataPromise) this.state.metadataPromise = null;

    this.appendAssistantMessage(response);
    await this.recordUsage(response);

    if (response.stop_reason === "end_turn") return this.handleEndTurn(getTurnText());
    if (response.stop_reason === "tool_use") { await this.handleToolUse(response); return "continue"; }
    return "break";
  }

  // ── Stream ────────────────────────────────────────────────────────────────

  private attachStreamHandlers(stream: ReturnType<typeof anthropic.messages.stream>): {
    getTurnText: () => string;
    clearStatusInterval: () => void;
  } {
    let turnText = "";
    let firstToken = true;
    let statusInterval: ReturnType<typeof setInterval> | null = null;

    stream.on("text", (text: string) => {
      if (this.state.inFinalPhase && firstToken) {
        firstToken = false;
        if (statusInterval) { clearInterval(statusInterval); statusInterval = null; }
        logger.info({ conversationId: this.conversationId }, "Claude TTFT");
      }
      turnText += text;
      if (this.state.inFinalPhase) this.onDelta(text);
    });

    if (this.state.inFinalPhase) {
      logger.info({ conversationId: this.conversationId }, "Claude final response start");
      let statusIndex = 0;
      this.callbacks.onStatus(GENERATING_STATUSES[statusIndex]);
      statusInterval = setInterval(() => {
        if (statusIndex < GENERATING_STATUSES.length - 1) {
          statusIndex++;
          this.callbacks.onStatus(GENERATING_STATUSES[statusIndex]);
        }
      }, 5000);
      // DEBUG: uncomment to dump the full message payload sent to Claude for its final response.
      // fs.writeFileSync(`claude-payload.json`, JSON.stringify(this.messages, null, 2));
    }

    return {
      getTurnText: () => turnText,
      clearStatusInterval: () => { if (statusInterval) { clearInterval(statusInterval); statusInterval = null; } },
    };
  }

  // ── Response handling ─────────────────────────────────────────────────────

  private appendAssistantMessage(response: Anthropic.Message): void {
    // After the final response, set a cache breakpoint so follow-up turns read
    // the full conversation (including Claude's answer) from cache.
    if (this.state.inFinalPhase) {
      const content = response.content.map((block, i) => {
        if (i === response.content.length - 1 && block.type === "text") {
          return { type: "text" as const, text: block.text, cache_control: { type: "ephemeral" as const } };
        }
        return block;
      }) as Anthropic.ContentBlockParam[];
      this.messages.push({ role: "assistant", content });
    } else {
      this.messages.push({ role: "assistant", content: response.content });
    }
  }

  private async recordUsage(response: Anthropic.Message): Promise<void> {
    const { input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens } = response.usage;
    await recordUsage(this.conversationId, input_tokens, output_tokens, cache_creation_input_tokens ?? 0, cache_read_input_tokens ?? 0);
    logger.info({ conversationId: this.conversationId, turn: ++this.turns, input_tokens, output_tokens, cache_read: cache_read_input_tokens ?? 0, cache_write: cache_creation_input_tokens ?? 0, stop_reason: response.stop_reason }, "Claude response");
  }

  private async handleEndTurn(turnText: string): Promise<"continue" | "break"> {
    // Fallback: Claude ended without calling finalize_response but had query results.
    // Rerank and inject, then loop for one final response turn.
    if (!this.state.hasReranked && this.state.allQueryResults.length > 0) {
      this.state.hasReranked = true;
      this.messages.pop();
      this.messages.push({ role: "assistant", content: [{ type: "text", text: "Searches complete." }] });
      const query = this.state.enrichedQuery ?? this.prompt;
      const deduped = deduplicateResults(this.state.allQueryResults);
      logger.warn({ conversationId: this.conversationId, total: deduped.length, query }, "finalize_response not called — falling back");
      this.callbacks.onStatus("Reranking…");
      const top = await rerankWithHaiku(query, deduped, this.conversationId);

      this.callbacks.onSourcesPending();
      this.state.metadataPromise = generateSourceMetadata(query, top, this.conversationId)
        .then(metadata => { this.callbacks.onSources(this.prompt, query, mergeByFile(metadata)); })
        .catch(err => { logger.warn({ conversationId: this.conversationId, err: String(err) }, "Fallback metadata failed"); });

      this.messages.push({ role: "user", content: [
        ...buildFinalContext(top),
        { type: "text", text: `Query: "${query}"\n\nAnswer the user's question based on the code above.` },
      ]});
      this.state.inFinalPhase = true;
      this.callbacks.onStatus("Generating response…");
      return "continue";
    }

    if (!this.state.inFinalPhase && turnText) this.onDelta(turnText);
    return "break";
  }

  private async handleToolUse(response: Anthropic.Message): Promise<void> {
    const toolUseBlocks = response.content.filter(
      (b): b is Anthropic.ToolUseBlock => b.type === "tool_use",
    );
    const toolResults = await Promise.all(
      toolUseBlocks.map(toolUse => routeToolCall(toolUse, this.state, this.callbacks)),
    );

    // In the final phase, append the enriched query + instruction as a text block
    // alongside the tool results so data and instructions stay separate.
    const finalContent: Anthropic.MessageParam["content"] = this.state.inFinalPhase
      ? [...toolResults, { type: "text", text: `Query: "${this.state.enrichedQuery ?? this.prompt}"\n\nAnswer the user's question based on the code above.` }]
      : toolResults;
    this.messages.push({ role: "user", content: finalContent });
  }
}

// ─── Public API ───────────────────────────────────────────────────────────────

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
      await new AgentRunner(prompt, conversationId, onDelta, onStatus, onSources, onSourcesPending).run();
    } catch (err) {
      agentSpan.recordException(err as Error);
      agentSpan.setStatus({ code: SpanStatusCode.ERROR, message: String(err) });
      throw err;
    } finally {
      agentSpan.end();
    }
  });
}
