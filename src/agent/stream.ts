import { type EventEmitter } from "events";
import { type Request, type Response } from "express";

// set streaming connection by sending headers
export const openSseStream = (res: Response): void => {

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();
}

export const subscribeToEmitter = (req: Request, res: Response, emitter: EventEmitter): void => {

  const send = (data: object) => res.write(`data: ${JSON.stringify(data)}\n\n`);

  const onDelta       = (text: string) => send({ type: "delta", text });
  const onProgress      = (text: string) => send({ type: "status", text });
  const onAnnotations = (originalPrompt: string, query: string, results: unknown) =>
    results === null
      ? send({ type: "sources_pending", originalPrompt })
      : send({ type: "sources", originalPrompt, query, results });
  const onDone            = (conversationId: string) => { send({ type: "done", conversationId }); res.end(); };
  const onError           = (text: string) => { send({ type: "error", text }); res.end(); };

  emitter.on("delta", onDelta);
  emitter.on("status", onProgress);
  emitter.on("sources", onAnnotations);
  emitter.on("done", onDone);
  emitter.on("error", onError);

  req.on("close", () => {
    emitter.off("delta", onDelta);
    emitter.off("status", onProgress);
    emitter.off("sources", onAnnotations);
    emitter.off("done", onDone);
    emitter.off("error", onError);
  })
}