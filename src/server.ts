import "dotenv/config";
import "./lib/instrumentation";
import cors from "cors";
import express from "express";
import { logger } from "./lib/logger";
import { bootstrap } from "./bootstrap";
import agentRoutes from "./routes/agent";
import challengeRoutes from "./routes/challenge";

for (const key of ["ANTHROPIC_API_KEY", "CL_API_URL", "CL_API_KEY"]) {
  if (!process.env[key]) throw new Error(`Missing required env var: ${key}`);
}

const app = express();
const allowedOrigins = (process.env.CORS_ORIGINS ?? "").split(",").map((o) => o.trim()).filter(Boolean);

app.use(cors({ origin: allowedOrigins }));
app.use(express.json({ limit: "16kb" }));

const PORT = process.env.PORT ?? 3000;

app.get("/health", (_req, res) => res.json({ status: "ok" }));
app.use("/challenge", challengeRoutes);
app.use("/agent", agentRoutes);

(async () => {
  await bootstrap();
  app.listen(PORT, () => logger.info(`BFF server running on port ${PORT}`));
})();
