import { Queue } from "bullmq";

import { type AgentJobData } from "../agent/agent";
import { config } from "../config";

export const QUEUE_NAME = "agent";
export const connection = { url: config.REDIS_URL };

export const agentQueue = new Queue<AgentJobData>(QUEUE_NAME, { connection });
