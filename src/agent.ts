import { query } from "@anthropic-ai/claude-agent-sdk";
import { SYSTEM_PROMPT } from "./prompts/system-prompt";

const MCP_URL = process.env.MCP_URL ?? "http://localhost:4000/mcp";

export interface AgentResult {
  result: string;
  sessionId: string;
}

export async function runAgent(
  prompt: string,
  sessionId?: string,
): Promise<AgentResult> {
  const options: Parameters<typeof query>[0]["options"] = {
    model: "claude-sonnet-4-6",
    systemPrompt: SYSTEM_PROMPT,
    maxTurns: 20,
    allowedTools: ["mcp__codeLibrarian__*"],
    env: { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY },
    mcpServers: {
      codeLibrarian: {
        type: "http",
        url: MCP_URL,
        headers: { Authorization: `Bearer ${process.env.MCP_SECRET_TOKEN}` },
      },
    },
    ...(sessionId ? { resume: sessionId } : {}),
  };

  let capturedSessionId = sessionId ?? "";
  let finalResult = "";

  for await (const message of query({ prompt, options })) {
    if (message.type === "system" && message.subtype === "init") {
      capturedSessionId = message.session_id;
      continue;
    }

    if ("result" in message) {
      finalResult = message.result;
    }
  }

  return { result: finalResult, sessionId: capturedSessionId };
}
