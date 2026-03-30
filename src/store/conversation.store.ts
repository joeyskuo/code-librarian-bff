import type Anthropic from "@anthropic-ai/sdk";
import { redis } from "../infra/redis";

const SESSION_TTL_SECONDS = 60 * 60 * 2; // 2 hours

export async function getMessages(conversationId: string): Promise<Anthropic.MessageParam[]> {
  const data = await redis.get(`conversation:${conversationId}`);
  return data ? JSON.parse(data) : [];
}

export async function setMessages(conversationId: string, messages: Anthropic.MessageParam[]): Promise<void> {
  await redis.set(`conversation:${conversationId}`, JSON.stringify(messages), "EX", SESSION_TTL_SECONDS);
}

export async function isConversationOverBudget(conversationId: string): Promise<boolean> {
  const CONVERSATION_BUDGET_USD = 0.50;
  const total = await redis.get(`conversation:${conversationId}:cost`);
  return total !== null && parseFloat(total) >= CONVERSATION_BUDGET_USD;
}

export async function getCachedToolResult(conversationId: string, toolName: string): Promise<string | null> {
  return redis.get(`conversation:${conversationId}:tool:${toolName}`);
}

export async function setCachedToolResult(conversationId: string, toolName: string, result: string): Promise<void> {
  await redis.set(`conversation:${conversationId}:tool:${toolName}`, result, "EX", SESSION_TTL_SECONDS);
}

export async function getPreparedEmbeddings(conversationId: string, ownerRepo: string): Promise<number | null> {
  const val = await redis.get(`conversation:${conversationId}:prepared:${ownerRepo}`);
  return val !== null ? parseInt(val, 10) : null;
}

export async function markRepoPrepared(conversationId: string, ownerRepo: string, embeddings: number): Promise<void> {
  await redis.set(`conversation:${conversationId}:prepared:${ownerRepo}`, String(embeddings), "EX", SESSION_TTL_SECONDS);
}

export async function recordConversationCost(conversationId: string, cost: number): Promise<void> {
  const pipeline = redis.pipeline();
  pipeline.incrbyfloat(`conversation:${conversationId}:cost`, cost);
  pipeline.expire(`conversation:${conversationId}:cost`, SESSION_TTL_SECONDS);
  await pipeline.exec();
}
