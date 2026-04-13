import { agentQueue } from "./infra/queue";
import { redis } from "./infra/redis";

export const bootstrap = async (): Promise<void> => {
  await redis.ping();
  await agentQueue.drain();
};
