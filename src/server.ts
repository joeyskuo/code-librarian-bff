import "dotenv/config";
import express, { Request, Response } from "express";
import { runAgent } from "./agent";
import { getAgentSessionId, setAgentSessionId } from "./redis";

for (const key of ["ANTHROPIC_API_KEY", "MCP_URL", "MCP_SECRET_TOKEN"]) {
  if (!process.env[key]) throw new Error(`Missing required env var: ${key}`);
}

const app = express();
app.use(express.json());

const PORT = process.env.PORT ?? 3000;

app.post("/agent", async (req: Request, res: Response) => {
  const { prompt, conversationId } = req.body as { prompt: string; conversationId?: string };

  if (!prompt) {
    res.status(400).json({ error: "prompt is required" });
    return;
  }

  try {
    const resolvedConversationId = conversationId ?? crypto.randomUUID();

    const agentSessionId = conversationId
      ? await getAgentSessionId(conversationId)
      : null;

    const { result, sessionId: newAgentSessionId } = await runAgent(prompt, agentSessionId ?? undefined);

    await setAgentSessionId(resolvedConversationId, newAgentSessionId);

    res.json({ result, conversationId: resolvedConversationId });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: message });
  }
});

app.listen(PORT, () => {
  console.log(`BFF server running on port ${PORT}`);
});
