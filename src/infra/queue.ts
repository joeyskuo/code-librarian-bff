import { Queue } from "bullmq";
import { AgentJobData } from "../agent/agent";
import { REDIS_URL } from "./redis";

export const QUEUE_NAME = "agent";
export const connection = { url: REDIS_URL };

export const agentQueue = new Queue<AgentJobData>(QUEUE_NAME, { connection });
