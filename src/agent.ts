import Anthropic from "@anthropic-ai/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SYSTEM_PROMPT } from "./prompts/system-prompt";
import { getMessages, setMessages, isOverBudget, isConversationOverBudget, recordUsage, isEmbedOverBudget, getCachedToolResult, setCachedToolResult } from "./redis";
import { rerankResults, RankedResult } from "./rerank";
import { logger } from "./logger";

const MAX_TURNS = 10;
const MCP_URL = process.env.MCP_URL ?? "http://localhost:4000/mcp";

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

async function createMcpClient(): Promise<Client> {
  const client = new Client({ name: "code-librarian-bff", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {
    requestInit: {
      headers: { Authorization: `Bearer ${process.env.MCP_SECRET_TOKEN}` },
    },
  });
  await client.connect(transport);
  return client;
}

export const BUDGET_EXCEEDED_MESSAGE =
  "I'm sorry, the weekly usage limit has been reached. Please try again on Monday.";

export async function runAgentStream(
  prompt: string,
  conversationId: string,
  onDelta: (text: string) => void,
  onStatus: (text: string) => void,
  onSources: (query: string, results: RankedResult[]) => void,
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

  const mcpClient = await createMcpClient();

  try {
    const { tools: mcpTools } = await mcpClient.listTools();
    const tools: Anthropic.Tool[] = mcpTools.map((tool) => ({
      name: tool.name,
      description: tool.description ?? "",
      input_schema: tool.inputSchema as Anthropic.Tool["input_schema"],
    }));

    const ONE_TIME_TOOLS = new Set(["check_repository_status", "get_repository_file_tree"]);

  let turns = 0;

    while (turns < MAX_TURNS) {
      const stream = anthropic.messages.stream({
        model: "claude-sonnet-4-6",
        max_tokens: 8096,
        system: SYSTEM_PROMPT,
        tools,
        messages,
      });

      stream.on("text", onDelta);

      const response = await stream.finalMessage();

      messages.push({ role: "assistant", content: response.content });
      const { input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens } = response.usage;
      await recordUsage(conversationId, input_tokens, output_tokens, cache_creation_input_tokens ?? 0, cache_read_input_tokens ?? 0);
      logger.info({ conversationId, turn: turns + 1, input_tokens, output_tokens, stop_reason: response.stop_reason }, "Claude response");
      turns++;

      if (response.stop_reason === "end_turn") break;

      if (response.stop_reason === "tool_use") {
        onStatus("Searching codebase…");

        const toolUseBlocks = response.content.filter(
          (b): b is Anthropic.ToolUseBlock => b.type === "tool_use",
        );

        const toolResults: Anthropic.ToolResultBlockParam[] = await Promise.all(
          toolUseBlocks.map(async (toolUse) => {
            if (toolUse.name === "embed_repository" && await isEmbedOverBudget()) {
              logger.warn({ conversationId }, "Embed budget exceeded");
              return {
                type: "tool_result" as const,
                tool_use_id: toolUse.id,
                content: JSON.stringify({ error: "Weekly embedding budget exceeded. Please try again on Monday." }),
              };
            }

            if (ONE_TIME_TOOLS.has(toolUse.name)) {
              const cached = await getCachedToolResult(conversationId, toolUse.name);
              if (cached !== null) {
                logger.info({ conversationId, tool: toolUse.name }, "Tool call (cached)");
                return { type: "tool_result" as const, tool_use_id: toolUse.id, content: cached };
              }
            }

            logger.info({ conversationId, tool: toolUse.name }, "Tool call");
            const result = await mcpClient.callTool({
              name: toolUse.name,
              arguments: toolUse.input as Record<string, unknown>,
            });

            if (ONE_TIME_TOOLS.has(toolUse.name)) {
              await setCachedToolResult(conversationId, toolUse.name, JSON.stringify(result.content));
            }

            if (toolUse.name === "query_repository_code") {
              try {
                const text = (result.content as { type: string; text: string }[])
                  .filter(b => b.type === "text").map(b => b.text).join("");
                const queryResults = JSON.parse(text);
                const expandedQuery = (toolUse.input as { query: string }).query;
                const ranked = await rerankResults(expandedQuery, queryResults, conversationId);
                onSources(expandedQuery, ranked);
                return {
                  type: "tool_result" as const,
                  tool_use_id: toolUse.id,
                  content: JSON.stringify(ranked),
                };
              } catch (err) {
                logger.warn({ conversationId, err: String(err) }, "Rerank failed, using raw results");
              }
            }

            return {
              type: "tool_result" as const,
              tool_use_id: toolUse.id,
              content: JSON.stringify(result.content),
            };
          }),
        );

        messages.push({ role: "user", content: toolResults });
      }
    }

    await setMessages(conversationId, messages);
  } finally {
    await mcpClient.close();
  }
}
