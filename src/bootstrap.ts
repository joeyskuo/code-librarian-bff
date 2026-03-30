import { redis } from "./infra/redis";
import { agentQueue } from "./infra/queue";

export const bootstrap = async (): Promise<void> => {
  await redis.ping();
  await agentQueue.drain();
}