import "dotenv/config";
import "./lib/instrumentation";
import cors from "cors";
import express, { Request, Response } from "express";
import { EventEmitter } from "events";
import { agentQueue, jobEmitters, makeJobId } from "./infra/queue";
import { generateChallenge, storeChallenge, verifyPoW, POW_DIFFICULTY } from "./auth/pow";
import { logger } from "./lib/logger";

for (const key of ["ANTHROPIC_API_KEY", "CL_API_URL", "CL_API_KEY"]) {
  if (!process.env[key]) throw new Error(`Missing required env var: ${key}`);
}

const app = express();
const allowedOrigins = (process.env.CORS_ORIGINS ?? "").split(",").map((o) => o.trim()).filter(Boolean);
app.use(cors({ origin: allowedOrigins }));
app.use(express.json());

const PORT = process.env.PORT ?? 3000;

app.get("/challenge", async (_req: Request, res: Response) => {
  const challenge = generateChallenge();
  await storeChallenge(challenge);
  res.json({ challenge, difficulty: POW_DIFFICULTY });
});

app.post("/agent/stream", async (req: Request, res: Response) => {
  const challenge = req.headers["x-pow-challenge"] as string | undefined;
  const nonce = req.headers["x-pow-nonce"] as string | undefined;

  if (!challenge || !nonce || !await verifyPoW(challenge, nonce)) {
    res.status(401).json({ error: "Invalid or missing proof of work" });
    return;
  }

  const { prompt, displayPrompt, conversationId } = req.body as { prompt: string; displayPrompt?: string; conversationId?: string };

  if (!prompt) {
    res.status(400).json({ error: "prompt is required" });
    return;
  }

  const resolvedConversationId = conversationId ?? crypto.randomUUID();
  const jobId = makeJobId(resolvedConversationId, prompt);
  const isDuplicate = jobEmitters.has(jobId);

  logger.info({ conversationId: resolvedConversationId, jobId, duplicate: isDuplicate }, "Request");

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();

  const send = (data: object) => res.write(`data: ${JSON.stringify(data)}\n\n`);

  let emitter: EventEmitter;
  if (!isDuplicate) {
    emitter = new EventEmitter();
    emitter.setMaxListeners(20);
    jobEmitters.set(jobId, emitter);
    await agentQueue.add("agent", { prompt, displayPrompt, conversationId: resolvedConversationId }, { jobId });
  } else {
    emitter = jobEmitters.get(jobId)!;
  }

  const onDelta          = (text: string) => send({ type: "delta", text });
  const onStatus         = (text: string) => send({ type: "status", text });
  const onSources        = (originalPrompt: string, query: string, results: unknown) => send({ type: "sources", originalPrompt, query, results });
  const onSourcesPending = (originalPrompt: string) => send({ type: "sources_pending", originalPrompt });
  const onDone           = (convId: string) => { send({ type: "done", conversationId: convId }); res.end(); };
  const onError          = (msg: string)    => { send({ type: "error", text: msg }); res.end(); };

  emitter.on("delta",           onDelta);
  emitter.on("status",          onStatus);
  emitter.on("sources",         onSources);
  emitter.on("sources_pending", onSourcesPending);
  emitter.on("done",            onDone);
  emitter.on("error",           onError);

  req.on("close", () => {
    emitter.off("delta",           onDelta);
    emitter.off("status",          onStatus);
    emitter.off("sources",         onSources);
    emitter.off("sources_pending", onSourcesPending);
    emitter.off("done",            onDone);
    emitter.off("error",           onError);
  });
});

// Drain jobs left in Redis from previous runs — they have no in-memory emitter
// and would be silently skipped by the worker anyway.
agentQueue.drain().then(() => {
  app.listen(PORT, () => {
    logger.info(`BFF server running on port ${PORT}`);
  });
});
