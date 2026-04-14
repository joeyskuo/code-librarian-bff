import "dotenv/config";
import "./lib/instrumentation";
import cors from "cors";
import express, { json } from "express";
import { rateLimit } from "express-rate-limit";
import helmet from "helmet";

import { worker } from "./agent/worker";
import { bootstrap } from "./bootstrap";
import { config } from "./config";
import { agentQueue } from "./infra/queue";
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
app.get("/ready", async (_req, res, next) => {
  try {
    const pong: string = await redis.ping();
    if (pong !== "PONG") throw new Error(`redis returned ${pong}`);
    res.json({ status: "ready" });
  } catch (err) {
    next(err);
  }
});
app.use("/challenge", challengeLimiter, challengeRoutes);
app.use("/agent", agentLimiter, agentRoutes);

app.use(notFoundHandler);
app.use(errorHandler);

const SHUTDOWN_TIMEOUT_MS = 30_000;

async function start(): Promise<void> {
  await bootstrap();
  const server = app.listen(config.PORT, () => {
    logger.info(`BFF server running on port ${config.PORT}`);
  });

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "Shutting down gracefully");

    const timer = setTimeout(() => {
      logger.error("Graceful shutdown timed out, forcing exit");
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    timer.unref();

    server.close(async (err) => {
      if (err) logger.error({ err: err.message }, "HTTP server close error");
      try {
        await worker.close();
        await agentQueue.close();
        await redis.quit();
      } catch (closeErr) {
        logger.error({ err: closeErr instanceof Error ? closeErr.message : String(closeErr) }, "Resource close error");
      } finally {
        process.exit(err ? 1 : 0);
      }
    });
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

start().catch((err: unknown) => {
  logger.fatal({ err: err instanceof Error ? err.message : String(err) }, "Fatal startup error");
  process.exit(1);
});
