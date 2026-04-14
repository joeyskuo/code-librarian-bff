import "dotenv/config";
import "./lib/instrumentation";
import cors from "cors";
import express, { json } from "express";
import { rateLimit } from "express-rate-limit";
import helmet from "helmet";

import { bootstrap } from "./bootstrap";
import { config } from "./config";
import { redis } from "./infra/redis";
import { errorHandler, notFoundHandler, requestId } from "./lib/http";
import { logger } from "./lib/logger";
import agentRoutes from "./routes/agent";
import challengeRoutes from "./routes/challenge";

const app = express();

app.disable("x-powered-by");
app.set("trust proxy", 1);

app.use(requestId);
app.use(helmet());
app.use(cors({ origin: config.CORS_ORIGINS }));
app.use(json({ limit: "16kb" }));

const agentLimiter = rateLimit({
  windowMs: 60_000,
  limit: 30,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many requests, slow down." },
});
const challengeLimiter = rateLimit({
  windowMs: 60_000,
  limit: 60,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many requests, slow down." },
});

app.get("/health", (_req, res) => {
  res.json({ status: "ok" });
});
app.use("/challenge", challengeLimiter, challengeRoutes);
app.use("/agent", agentLimiter, agentRoutes);

app.use(notFoundHandler);
app.use(errorHandler);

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
