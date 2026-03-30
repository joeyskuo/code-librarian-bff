import { Worker } from "bullmq";
import { createHash } from "crypto";
import { EventEmitter } from "events";
import { runAgentStream, AgentJobData, StreamCallbacks } from "./agent";
import { logger } from "../lib/logger";

import { QUEUE_NAME, connection } from "../infra/queue";

export const jobEmitters = new Map<string, EventEmitter>();

export function createJobId(conversationId: string, prompt: string): string {
  return createHash("sha256").update(`${conversationId}:${prompt}`).digest("hex").slice(0, 16);
}

export const worker = new Worker<AgentJobData>(
  QUEUE_NAME,
  async (job) => {
    const emitter = jobEmitters.get(job.id!);
    if (!emitter) {
      logger.info({ jobId: job.id }, "No emitter found. stale job from previous run, skipping");
      return;
    }
    const streamCallbacks: StreamCallbacks = {
      onDelta: (text) => emitter.emit("delta", text),
      onProgress: (text) => emitter.emit("status", text),
      onAnnotations: (originalPrompt, query, results) => emitter.emit("sources", originalPrompt, query, results),
      onAnnotationsPending: () => emitter.emit("sources_pending", job.data.prompt),
    };

    try {
      await runAgentStream(job.data, streamCallbacks);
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
