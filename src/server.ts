import "dotenv/config";
import "./lib/instrumentation";

import { worker } from "./agent/worker";
import { createApp } from "./app";
import { bootstrap } from "./bootstrap";
import { config } from "./config";
import { agentQueue } from "./infra/queue";
import { redis } from "./infra/redis";
import { logger } from "./lib/logger";

const SHUTDOWN_TIMEOUT_MS = 30_000;

async function start(): Promise<void> {
  await bootstrap();
  const app = createApp();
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
