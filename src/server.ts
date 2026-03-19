import "dotenv/config";
import cors from "cors";
import express, { Request, Response } from "express";
import { runAgentStream } from "./agent";
import { logger } from "./logger";

for (const key of ["ANTHROPIC_API_KEY", "MCP_URL", "MCP_SECRET_TOKEN"]) {
  if (!process.env[key]) throw new Error(`Missing required env var: ${key}`);
}

const app = express();
const allowedOrigins = (process.env.CORS_ORIGINS ?? "").split(",").map((o) => o.trim()).filter(Boolean);
app.use(cors({ origin: allowedOrigins }));
app.use(express.json());

const PORT = process.env.PORT ?? 3000;

app.post("/agent/stream",async (req: Request, res: Response) => {
  const { prompt, conversationId } = req.body as { prompt: string; conversationId?: string };

  if (!prompt) {
    res.status(400).json({ error: "prompt is required" });
    return;
  }

  const resolvedConversationId = conversationId ?? crypto.randomUUID();

  logger.info({ conversationId: resolvedConversationId, new: !conversationId }, "Request");

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();

  const send = (data: object) => res.write(`data: ${JSON.stringify(data)}\n\n`);

  try {
    await runAgentStream(
      prompt,
      resolvedConversationId,
      (text) => send({ type: "delta", text }),
      (text) => send({ type: "status", text }),
    );
    send({ type: "done", conversationId: resolvedConversationId });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ conversationId: resolvedConversationId, err: message }, "Stream error");
    send({ type: "error", text: message });
  } finally {
    res.end();
  }
});

app.listen(PORT, () => {
  logger.info(`BFF server running on port ${PORT}`);
});
