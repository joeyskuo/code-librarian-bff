import "dotenv/config";
import "./lib/instrumentation";
import cors from "cors";
import express from "express";
import { agentQueue } from "./infra/queue";
import { logger } from "./lib/logger";
import agentRoutes from "./routes/agent";
import challengeRoutes from "./routes/challenge";

for (const key of ["ANTHROPIC_API_KEY", "CL_API_URL", "CL_API_KEY"]) {
  if (!process.env[key]) throw new Error(`Missing required env var: ${key}`);
}

const app = express();
const allowedOrigins = (process.env.CORS_ORIGINS ?? "").split(",").map((o) => o.trim()).filter(Boolean);
app.use(cors({ origin: allowedOrigins }));
app.use(express.json());

const PORT = process.env.PORT ?? 3000;

app.use("/challenge", challengeRoutes);
app.use("/agent", agentRoutes);

// Drain jobs left in Redis from previous runs — they have no in-memory emitter
// and would be silently skipped by the worker anyway.
agentQueue.drain().then(() => {
  app.listen(PORT, () => {
    logger.info(`BFF server running on port ${PORT}`);
  });
});
