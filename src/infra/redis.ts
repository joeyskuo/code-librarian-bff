import Redis from "ioredis";

import { config } from "../config";
import { logger } from "../lib/logger";

export const redis = new Redis(config.REDIS_URL, {
  maxRetriesPerRequest: 3,
});

redis.on("error", (err) => {
  logger.error({ err: err.message }, "Redis client error");
});
