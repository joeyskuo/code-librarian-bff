import "dotenv/config";
import "./lib/instrumentation";
import cors from "cors";
import express, { Request, Response } from "express";
import { EventEmitter } from "events";
import { agentQueue, jobEmitters, makeJobId } from "./infra/queue";
import { generateChallenge, storeChallenge, verifyPoW, POW_DIFFICULTY } from "./auth/pow";
import { logger } from "./lib/logger";
import agentRoutes from "./routes/agent";

for (const key of ["ANTHROPIC_API_KEY", "CL_API_URL", "CL_API_KEY"]) {
  if (!process.env[key]) throw new Error(`Missing required env var: ${key}`);
}

const app = express();
const allowedOrigins = (process.env.CORS_ORIGINS ?? "").split(",").map((o) => o.trim()).filter(Boolean);
app.use(cors({ origin: allowedOrigins }));
app.use(express.json());

const PORT = process.env.PORT ?? 3000;

app.get("/challenge", async (_req: Request, res: Response) => {
  const challenge = generateChallenge();
  await storeChallenge(challenge);
  res.json({ challenge, difficulty: POW_DIFFICULTY });
});

app.use("/agent", agentRoutes);

// Drain jobs left in Redis from previous runs — they have no in-memory emitter
// and would be silently skipped by the worker anyway.
agentQueue.drain().then(() => {
  app.listen(PORT, () => {
    logger.info(`BFF server running on port ${PORT}`);
  });
});
