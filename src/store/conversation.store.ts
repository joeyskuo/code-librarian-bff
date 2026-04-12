import type Anthropic from "@anthropic-ai/sdk";

import { redis } from "../infra/redis";

const SESSION_TTL_SECONDS = 60 * 60 * 2; // 2 hours

export async function getMessages(conversationId: string): Promise<Anthropic.MessageParam[]> {
  const data = await redis.get(`conversation:${conversationId}`);
  return data ? (JSON.parse(data) as Anthropic.MessageParam[]) : [];
}

export async function setMessages(conversationId: string, messages: Anthropic.MessageParam[]): Promise<void> {
  await redis.set(`conversation:${conversationId}`, JSON.stringify(messages), "EX", SESSION_TTL_SECONDS);
}
