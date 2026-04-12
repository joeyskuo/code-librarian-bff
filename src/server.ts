import "dotenv/config";
import "./lib/instrumentation";
import cors from "cors";
import express from "express";
import { config } from "./config";
import { logger } from "./lib/logger";
import { bootstrap } from "./bootstrap";
import { redis } from "./infra/redis";
import agentRoutes from "./routes/agent";
import challengeRoutes from "./routes/challenge";

const app = express();

app.use(cors({ origin: config.CORS_ORIGINS }));
app.use(express.json({ limit: "16kb" }));

app.get("/health", (_req, res) => res.json({ status: "ok" }));
app.use("/challenge", challengeRoutes);
app.use("/agent", agentRoutes);

(async () => {
  await bootstrap();
  const server = app.listen(config.PORT, () => logger.info(`BFF server running on port ${config.PORT}`));

  const shutdown = () => {
    logger.info("Shutting down gracefully...");
    server.close(() => {
      redis.quit().finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(1), 10_000);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
})();
