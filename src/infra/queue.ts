import { Queue, Worker } from "bullmq";
import { createHash } from "crypto";
import { EventEmitter } from "events";
import { runAgentStream } from "../agent/agent";
import { logger } from "../lib/logger";

interface AgentJobData {
  prompt: string;
  displayPrompt?: string;
  conversationId: string;
}

const connection = { url: process.env.REDIS_URL ?? "redis://localhost:6379" };

export const agentQueue = new Queue<AgentJobData>("agent", { connection });

export const jobEmitters = new Map<string, EventEmitter>();

export function createJobId(conversationId: string, prompt: string): string {
  return createHash("sha256").update(`${conversationId}:${prompt}`).digest("hex").slice(0, 16);
}

export const worker = new Worker<AgentJobData>(
  "agent",
  async (job) => {
    const emitter = jobEmitters.get(job.id!);
    if (!emitter) {
      logger.info({ jobId: job.id }, "No emitter found — stale job from previous run, skipping");
      return;
    }

    try {
      await runAgentStream(
        job.data.prompt,
        job.data.conversationId,
        (text) => emitter.emit("delta", text),
        (text) => emitter.emit("status", text),
        (originalPrompt, query, results) => emitter.emit("sources", job.data.displayPrompt ?? originalPrompt, query, results),
        () => emitter.emit("sources_pending", job.data.displayPrompt ?? job.data.prompt),
      );
      emitter.emit("done", job.data.conversationId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error({ jobId: job.id, err: message }, "Job failed");
      emitter.emit("error", message);
    } finally {
      jobEmitters.delete(job.id!);
    }
  },
  { connection, concurrency: 10, lockDuration: 300000, lockRenewTime: 60000, removeOnComplete: { count: 100 }, removeOnFail: { count: 50 } },
);
