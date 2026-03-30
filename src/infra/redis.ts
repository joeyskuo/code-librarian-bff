import Redis from "ioredis";

export const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", {
  maxRetriesPerRequest: 5,
});

redis.on("error", () => {}); // suppress unhandled error events; errors surface per-call
