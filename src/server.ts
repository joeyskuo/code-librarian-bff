import "dotenv/config";
import "./lib/instrumentation";
import cors from "cors";
import express, { json } from "express";

import { bootstrap } from "./bootstrap";
import { config } from "./config";
import { redis } from "./infra/redis";
import { logger } from "./lib/logger";
import agentRoutes from "./routes/agent";
import challengeRoutes from "./routes/challenge";

const app = express();

app.use(cors({ origin: config.CORS_ORIGINS }));
app.use(json({ limit: "16kb" }));

app.get("/health", (_req, res) => {
  res.json({ status: "ok" });
});
app.use("/challenge", challengeRoutes);
app.use("/agent", agentRoutes);

async function start(): Promise<void> {
  await bootstrap();
  const server = app.listen(config.PORT, () => {
    logger.info(`BFF server running on port ${config.PORT}`);
  });

  const shutdown = (): void => {
    logger.info("Shutting down gracefully...");
    server.close(() => {
      void redis.quit().finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(1), 10_000);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

start().catch((err: unknown) => {
  logger.fatal({ err: err instanceof Error ? err.message : String(err) }, "Fatal startup error");
  process.exit(1);
});
