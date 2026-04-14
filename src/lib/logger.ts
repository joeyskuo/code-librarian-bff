import { pino } from "pino";

import { config, isProduction } from "../config";

const REDACT_PATHS = [
  'req.headers["x-api-key"]',
  'req.headers["authorization"]',
  'req.headers["cookie"]',
  'req.headers["x-pow-nonce"]',
  'req.headers["x-pow-challenge"]',
  "*.ANTHROPIC_API_KEY",
  "*.CL_API_KEY",
  "*.apiKey",
  "*.api_key",
];

export const logger = pino({
  level: process.env.LOG_LEVEL ?? (isProduction ? "info" : "debug"),
  base: { env: config.NODE_ENV },
  redact: { paths: REDACT_PATHS, censor: "[REDACTED]" },
  ...(isProduction
    ? {}
    : {
        transport: {
          target: "pino-pretty",
          options: {
            colorize: true,
            ignore: "pid,hostname,env",
            messageFormat: "{msg}",
          },
        },
      }),
});
