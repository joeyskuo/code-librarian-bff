import { query } from "@anthropic-ai/claude-agent-sdk";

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
    model: "claude-opus-4-6",
    maxTurns: 20,
    mcpServers: {
      codeLibrarian: {
        type: "http",
        url: MCP_URL,
        // Add auth headers here if needed:
        // headers: { Authorization: `Bearer ${process.env.MCP_API_KEY}` },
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
