import cors from "cors";
import express, { json } from "express";
import { rateLimit } from "express-rate-limit";
import helmet from "helmet";

import { config } from "./config";
import { redis } from "./infra/redis";
import { errorHandler, notFoundHandler, requestId } from "./lib/http";
import agentRoutes from "./routes/agent";
import challengeRoutes from "./routes/challenge";

export function createApp(): express.Express {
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

  return app;
}
