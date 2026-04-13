import { redis } from "../infra/redis";

const REPO_META_TTL_SECONDS = 60 * 60 * 24; // 24 hours
const SESSION_TTL_SECONDS = 60 * 60 * 2; // 2 hours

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

export async function setRepoMetaField(ownerRepo: string, field: keyof RepoMeta, value: number): Promise<void> {
  const pipeline = redis.pipeline();
  pipeline.hset(`repo:${ownerRepo}`, field, String(value));
  pipeline.expire(`repo:${ownerRepo}`, REPO_META_TTL_SECONDS);
  await pipeline.exec();
}

export async function getRepoEmbeddingCount(conversationId: string, ownerRepo: string): Promise<number | null> {
  const val = await redis.get(`conversation:${conversationId}:repo:${ownerRepo}:embedding_count`);
  return val !== null ? parseInt(val, 10) : null;
}

export async function setRepoEmbeddingCount(
  conversationId: string,
  ownerRepo: string,
  embeddings: number,
): Promise<void> {
  await redis.set(
    `conversation:${conversationId}:repo:${ownerRepo}:embedding_count`,
    String(embeddings),
    "EX",
    SESSION_TTL_SECONDS,
  );
}
