import express, { Request, Response } from "express";
import { EventEmitter } from "events";

// set streaming connection by sending headers
export const openSseStream = (res: Response): void => {

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders();
}

export const subscribeToEmitter = (req: Request, res: Response, emitter: Emitter): void => {
}