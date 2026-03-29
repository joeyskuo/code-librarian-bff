import { Queue, Worker } from "bullmq";
import { createHash } from "crypto";
import { EventEmitter } from "events";
import { runAgentStream, AgentStreamParams } from "../agent/agent";
import { logger } from "../lib/logger";

interface AgentJobData {
  prompt: string;
  conversationId: string;
}

const QUEUE_NAME = "agent";

const connection = { url: process.env.REDIS_URL ?? "redis://localhost:6379" };

export const agentQueue = new Queue<AgentJobData>(QUEUE_NAME, { connection });

export const jobEmitters = new Map<string, EventEmitter>();

export function createJobId(conversationId: string, prompt: string): string {
  return createHash("sha256").update(`${conversationId}:${prompt}`).digest("hex").slice(0, 16);
}

export const worker = new Worker<AgentJobData>(
  "run",
  async (job) => {
    const emitter = jobEmitters.get(job.id!);
    if (!emitter) {
      logger.info({ jobId: job.id }, "No emitter found — stale job from previous run, skipping");
      return;
    }
    const { prompt, conversationId } = job.data;

    const agentStreamParams: AgentStreamParams = {
      prompt,
      conversationId,
      onDelta: (text) => emitter.emit("delta", text),
      onStatus: (text) => emitter.emit("status", text),
      onSources: (originalPrompt, query, results) => emitter.emit("sources", originalPrompt, query, results),
      onSourcesPending: () => emitter.emit("sources_pending", job.data.prompt)
    }

    try {
      await runAgentStream(agentStreamParams);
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
