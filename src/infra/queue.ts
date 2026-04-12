import { Queue } from "bullmq";
import { config } from "../config";
import { AgentJobData } from "../agent/agent";

export const QUEUE_NAME = "agent";
export const connection = { url: config.REDIS_URL };

export const agentQueue = new Queue<AgentJobData>(QUEUE_NAME, { connection });
