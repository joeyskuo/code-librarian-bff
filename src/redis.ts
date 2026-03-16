import Redis from "ioredis";

const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days

export const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", {
  maxRetriesPerRequest: 5,
});

redis.on("error", () => {}); // suppress unhandled error events; errors surface per-call

export async function getAgentSessionId(conversationId: string): Promise<string | null> {
  return redis.get(`session:${conversationId}`);
}

export async function setAgentSessionId(conversationId: string, agentSessionId: string): Promise<void> {
  await redis.set(`session:${conversationId}`, agentSessionId, "EX", SESSION_TTL_SECONDS);
}
