import { randomUUID } from "crypto";
import type { NextFunction, Request, Response } from "express";
import { ZodError } from "zod";

import { logger } from "./logger";
import { isProduction } from "../config";

declare module "express-serve-static-core" {
  interface Request {
    id: string;
  }
}

const REQUEST_ID_HEADER = "x-request-id";
const MAX_REQUEST_ID_LENGTH = 128;

export function requestId(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.header(REQUEST_ID_HEADER);
  const id = incoming && incoming.length <= MAX_REQUEST_ID_LENGTH ? incoming : randomUUID();
  req.id = id;
  res.setHeader(REQUEST_ID_HEADER, id);
  next();
}

export function notFoundHandler(_req: Request, res: Response): void {
  res.status(404).json({ error: "Not found" });
}

export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction): void {
  if (res.headersSent) {
    res.end();
    return;
  }

  if (err instanceof ZodError) {
    res.status(400).json({ error: "Invalid request", issues: err.issues, requestId: req.id });
    return;
  }

  const message = err instanceof Error ? err.message : String(err);
  logger.error({ requestId: req.id, err: message, path: req.path }, "Unhandled request error");

  res.status(500).json({
    error: "Internal server error",
    requestId: req.id,
    ...(isProduction ? {} : { detail: message }),
  });
}
