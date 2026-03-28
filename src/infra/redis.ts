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
  file_count: number;
  total_bytes: number;
}

export async function getRepoMeta(ownerRepo: string): Promise<Partial<RepoMeta>> {
  const data = await redis.hgetall(`repo:${ownerRepo}`);
  if (!data || Object.keys(data).length === 0) return {};
  const result: Partial<RepoMeta> = {};
  if ("file_count" in data) result.file_count = parseInt(data.file_count, 10);
  if ("total_bytes" in data) result.total_bytes = parseInt(data.total_bytes, 10);
  return result;
}

// Returns the cached embedding count if prepare_search has already run for this repo, null otherwise.
export async function getPreparedEmbeddings(conversationId: string, ownerRepo: string): Promise<number | null> {
  const val = await redis.get(`conversation:${conversationId}:prepared:${ownerRepo}`);
  return val !== null ? parseInt(val, 10) : null;
}

export async function markRepoPrepared(conversationId: string, ownerRepo: string, embeddings: number): Promise<void> {
  await redis.set(`conversation:${conversationId}:prepared:${ownerRepo}`, String(embeddings), "EX", SESSION_TTL_SECONDS);
}

// Writes a single field so parallel checks don't clobber each other.
export async function setRepoMetaField(ownerRepo: string, field: keyof RepoMeta, value: number): Promise<void> {
  const pipeline = redis.pipeline();
  pipeline.hset(`repo:${ownerRepo}`, field, String(value));
  pipeline.expire(`repo:${ownerRepo}`, REPO_META_TTL_SECONDS);
  await pipeline.exec();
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
