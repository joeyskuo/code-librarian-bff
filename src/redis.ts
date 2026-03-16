import Redis from "ioredis";
import type Anthropic from "@anthropic-ai/sdk";

const SESSION_TTL_SECONDS = 60 * 60 * 2; // 2 hours

export const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", {
  maxRetriesPerRequest: 5,
});

redis.on("error", () => {}); // suppress unhandled error events; errors surface per-call

export async function getMessages(conversationId: string): Promise<Anthropic.MessageParam[]> {
  const data = await redis.get(`conversation:${conversationId}`);
  return data ? JSON.parse(data) : [];
}

export async function setMessages(conversationId: string, messages: Anthropic.MessageParam[]): Promise<void> {
  await redis.set(`conversation:${conversationId}`, JSON.stringify(messages), "EX", SESSION_TTL_SECONDS);
}
