import "dotenv/config";
import express, { Request, Response } from "express";
import { runAgent } from "./agent";

for (const key of ["ANTHROPIC_API_KEY", "MCP_URL", "MCP_SECRET_TOKEN"]) {
  if (!process.env[key]) throw new Error(`Missing required env var: ${key}`);
}

const app = express();
app.use(express.json());

const PORT = process.env.PORT ?? 3000;

app.post("/agent", async (req: Request, res: Response) => {
  const { prompt, sessionId } = req.body as { prompt: string; sessionId?: string };

  if (!prompt) {
    res.status(400).json({ error: "prompt is required" });
    return;
  }

  try {
    const { result, sessionId: newSessionId } = await runAgent(prompt, sessionId);
    res.json({ result, sessionId: newSessionId });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: message });
  }
});

app.listen(PORT, () => {
  console.log(`BFF server running on port ${PORT}`);
});
