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

// Pricing for claude-sonnet-4-6 (per million tokens)
const INPUT_COST_PER_M = 3.0;
const OUTPUT_COST_PER_M = 15.0;

function secondsUntilNextMonday(): number {
  const now = new Date();
  const nextMonday = new Date(now);
  nextMonday.setUTCHours(0, 0, 0, 0);
  const daysUntilMonday = (8 - nextMonday.getUTCDay()) % 7 || 7;
  nextMonday.setUTCDate(nextMonday.getUTCDate() + daysUntilMonday);
  return Math.floor((nextMonday.getTime() - now.getTime()) / 1000);
}

const WEEKLY_BUDGET_KEY = "usage:weekly_cost";
const WEEKLY_BUDGET_USD = 5.0;

export async function isOverBudget(): Promise<boolean> {
  const total = await redis.get(WEEKLY_BUDGET_KEY);
  return total !== null && parseFloat(total) >= WEEKLY_BUDGET_USD;
}

const EMBED_WEEKLY_BUDGET_KEY = "usage:weekly_embed_cost";
const EMBED_WEEKLY_BUDGET_USD = 5.0;

export async function isEmbedOverBudget(): Promise<boolean> {
  const total = await redis.get(EMBED_WEEKLY_BUDGET_KEY);
  return total !== null && parseFloat(total) >= EMBED_WEEKLY_BUDGET_USD;
}

const CONVERSATION_BUDGET_USD = 0.50;

export async function isConversationOverBudget(conversationId: string): Promise<boolean> {
  const total = await redis.get(`conversation:${conversationId}:cost`);
  return total !== null && parseFloat(total) >= CONVERSATION_BUDGET_USD;
}

export async function getCachedToolResult(conversationId: string, toolName: string): Promise<string | null> {
  return redis.get(`conversation:${conversationId}:tool:${toolName}`);
}

export async function setCachedToolResult(conversationId: string, toolName: string, result: string): Promise<void> {
  await redis.set(`conversation:${conversationId}:tool:${toolName}`, result, "EX", SESSION_TTL_SECONDS);
}

const REPO_META_TTL_SECONDS = 60 * 60 * 24; // 24 hours

export interface RepoMeta {
  files: string[];
  truncated: boolean;
  file_count: number;
  total_bytes: number;
}

export async function getRepoMeta(ownerRepo: string): Promise<RepoMeta | null> {
  const data = await redis.get(`repo:${ownerRepo}`);
  return data ? JSON.parse(data) as RepoMeta : null;
}

export async function setRepoMeta(ownerRepo: string, meta: RepoMeta): Promise<void> {
  await redis.set(`repo:${ownerRepo}`, JSON.stringify(meta), "EX", REPO_META_TTL_SECONDS);
}

const CACHE_WRITE_COST_PER_M = 3.75;
const CACHE_READ_COST_PER_M = 0.30;

export async function recordUsage(
  conversationId: string,
  inputTokens: number,
  outputTokens: number,
  cacheWriteTokens = 0,
  cacheReadTokens = 0,
): Promise<void> {
  const cost =
    (inputTokens / 1_000_000) * INPUT_COST_PER_M +
    (outputTokens / 1_000_000) * OUTPUT_COST_PER_M +
    (cacheWriteTokens / 1_000_000) * CACHE_WRITE_COST_PER_M +
    (cacheReadTokens / 1_000_000) * CACHE_READ_COST_PER_M;

  const weeklyTtl = await redis.ttl(WEEKLY_BUDGET_KEY);
  const pipeline = redis.pipeline();
  pipeline.incrbyfloat(WEEKLY_BUDGET_KEY, cost);
  if (weeklyTtl < 0) {
    pipeline.expire(WEEKLY_BUDGET_KEY, secondsUntilNextMonday());
  }
  pipeline.incrbyfloat(`conversation:${conversationId}:cost`, cost);
  pipeline.expire(`conversation:${conversationId}:cost`, SESSION_TTL_SECONDS);
  await pipeline.exec();
}
