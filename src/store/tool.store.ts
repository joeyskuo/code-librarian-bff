import { redis } from "../infra/redis";

const SESSION_TTL_SECONDS = 60 * 60 * 2; // 2 hours

export async function getCachedToolResult(conversationId: string, toolName: string): Promise<string | null> {
  return redis.get(`conversation:${conversationId}:tool:${toolName}`);
}

export async function setCachedToolResult(conversationId: string, toolName: string, result: string): Promise<void> {
  await redis.set(`conversation:${conversationId}:tool:${toolName}`, result, "EX", SESSION_TTL_SECONDS);
}
