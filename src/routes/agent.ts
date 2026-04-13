import { EventEmitter } from "events";
import { Router, type Request, type Response } from "express";
import { z } from "zod";

import { openSseStream, subscribeToEmitter } from "../agent/stream";
import { jobEmitters, createJobId } from "../agent/worker";
import { verifyPoW } from "../auth/pow";
import { agentQueue } from "../infra/queue";
import { logger } from "../lib/logger";

const AgentRequestSchema = z.object({
  prompt: z.string().trim().min(1, "prompt is required").max(4000, "prompt is too long"),
  conversationId: z.string().uuid().optional(),
});

const router = Router();

router.post("/stream", async (req: Request, res: Response): Promise<void> => {
  const challenge = req.headers["x-pow-challenge"];
  const nonce = req.headers["x-pow-nonce"];

  if (typeof challenge !== "string" || typeof nonce !== "string" || !(await verifyPoW(challenge, nonce))) {
    res.status(401).json({ error: "Invalid or missing proof of work" });
    return;
  }

  const parsed = AgentRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request body", issues: parsed.error.issues });
    return;
  }
  const { prompt, conversationId } = parsed.data;

  const resolvedConversationId = conversationId ?? crypto.randomUUID();
  const jobId = createJobId(resolvedConversationId, prompt);
  const existing = jobEmitters.get(jobId);

  logger.info({ conversationId: resolvedConversationId, jobId, duplicate: existing !== undefined }, "Request");

  openSseStream(res);

  let emitter: EventEmitter;
  if (existing) {
    emitter = existing;
  } else {
    emitter = new EventEmitter();
    jobEmitters.set(jobId, emitter);
    await agentQueue.add("run", { prompt, conversationId: resolvedConversationId }, { jobId });
  }

  subscribeToEmitter(req, res, emitter);
});

export default router;
