import Anthropic from "@anthropic-ai/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SYSTEM_PROMPT } from "./prompts/system-prompt";
import { getMessages, setMessages, isOverBudget, recordUsage } from "./redis";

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
): Promise<void> {
  if (await isOverBudget()) {
    onDelta(BUDGET_EXCEEDED_MESSAGE);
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
      await recordUsage(
        response.usage.input_tokens,
        response.usage.output_tokens,
        response.usage.cache_creation_input_tokens ?? 0,
        response.usage.cache_read_input_tokens ?? 0,
      );
      turns++;

      if (response.stop_reason === "end_turn") break;

      if (response.stop_reason === "tool_use") {
        onStatus("Searching codebase…");

        const toolUseBlocks = response.content.filter(
          (b): b is Anthropic.ToolUseBlock => b.type === "tool_use",
        );

        const toolResults: Anthropic.ToolResultBlockParam[] = await Promise.all(
          toolUseBlocks.map(async (toolUse) => {
            const result = await mcpClient.callTool({
              name: toolUse.name,
              arguments: toolUse.input as Record<string, unknown>,
            });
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

export async function runAgent(prompt: string, conversationId: string): Promise<string> {
  if (await isOverBudget()) {
    return BUDGET_EXCEEDED_MESSAGE;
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

    let finalResult = "";
    let turns = 0;

    while (turns < MAX_TURNS) {
      const response = await anthropic.messages.create({
        model: "claude-sonnet-4-6",
        max_tokens: 8096,
        system: SYSTEM_PROMPT,
        tools,
        messages,
      });

      messages.push({ role: "assistant", content: response.content });
      await recordUsage(
        response.usage.input_tokens,
        response.usage.output_tokens,
        response.usage.cache_creation_input_tokens ?? 0,
        response.usage.cache_read_input_tokens ?? 0,
      );
      turns++;

      if (response.stop_reason === "end_turn") {
        const textBlock = response.content.find((b): b is Anthropic.TextBlock => b.type === "text");
        finalResult = textBlock?.text ?? "";
        break;
      }

      if (response.stop_reason === "tool_use") {
        const toolUseBlocks = response.content.filter(
          (b): b is Anthropic.ToolUseBlock => b.type === "tool_use",
        );

        const toolResults: Anthropic.ToolResultBlockParam[] = await Promise.all(
          toolUseBlocks.map(async (toolUse) => {
            const result = await mcpClient.callTool({
              name: toolUse.name,
              arguments: toolUse.input as Record<string, unknown>,
            });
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
    return finalResult;
  } finally {
    await mcpClient.close();
  }
}
