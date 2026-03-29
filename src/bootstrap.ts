import { agentQueue } from "./infra/queue";

export const bootstrap = async (): Promise<void> => {
  await agentQueue.drain();
}