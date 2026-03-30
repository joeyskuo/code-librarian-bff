import { redis } from "../infra/redis";

// Pricing for claude-sonnet-4-6 (per million tokens)
const INPUT_COST_PER_M = 3.0;
const OUTPUT_COST_PER_M = 15.0;
const CACHE_WRITE_COST_PER_M = 3.75;
const CACHE_READ_COST_PER_M = 0.30;

const WEEKLY_BUDGET_KEY = "usage:weekly_cost";
const WEEKLY_BUDGET_USD = 5.0;

const EMBED_WEEKLY_BUDGET_KEY = "usage:weekly_embed_cost";
const EMBED_WEEKLY_BUDGET_USD = 5.0;

const CONVERSATION_BUDGET_USD = 0.50;
const SESSION_TTL_SECONDS = 60 * 60 * 2; // 2 hours

function secondsUntilNextMonday(): number {
  const now = new Date();
  const nextMonday = new Date(now);
  nextMonday.setUTCHours(0, 0, 0, 0);
  const daysUntilMonday = (8 - nextMonday.getUTCDay()) % 7 || 7;
  nextMonday.setUTCDate(nextMonday.getUTCDate() + daysUntilMonday);
  return Math.floor((nextMonday.getTime() - now.getTime()) / 1000);
}

export async function isOverBudget(): Promise<boolean> {
  const total = await redis.get(WEEKLY_BUDGET_KEY);
  return total !== null && parseFloat(total) >= WEEKLY_BUDGET_USD;
}

export async function isEmbedOverBudget(): Promise<boolean> {
  const total = await redis.get(EMBED_WEEKLY_BUDGET_KEY);
  return total !== null && parseFloat(total) >= EMBED_WEEKLY_BUDGET_USD;
}

export async function isConversationOverBudget(conversationId: string): Promise<boolean> {
  const total = await redis.get(`conversation:${conversationId}:cost`);
  return total !== null && parseFloat(total) >= CONVERSATION_BUDGET_USD;
}

export async function recordConversationCost(conversationId: string, cost: number): Promise<void> {
  const pipeline = redis.pipeline();
  pipeline.incrbyfloat(`conversation:${conversationId}:cost`, cost);
  pipeline.expire(`conversation:${conversationId}:cost`, SESSION_TTL_SECONDS);
  await pipeline.exec();
}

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
  await pipeline.exec();

  await recordConversationCost(conversationId, cost);
}
