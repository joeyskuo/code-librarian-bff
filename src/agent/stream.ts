import express, { Request, Response } from "express";
import { EventEmitter } from "events";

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
    const onStatus      = (text: string) => send({ type: "status", text });
    const onSources     = (originalPrompt: string, query: string, results: unknown) => 
                                            send({ type: "sources", originalPrompt, query, results });
    const onSourcesPending  = (originalPrompt: string) => send({ type: "sources_pending", originalPrompt });
    const onDone            = (conversationId: string) => { send({ type: "done", conversationId }); res.end(); };
    const onError           = (text: string) => { send({ type: "error", text }); res.end(); };

    emitter.on("delta", onDelta);
    emitter.on("status", onStatus);
    emitter.on("sources", onSources);
    emitter.on("sources_pending", onSourcesPending);
    emitter.on("done", onDone);
    emitter.on("error", onError);

    req.on("close", () => {
        emitter.off("delta", onDelta);
        emitter.off("status", onStatus);
        emitter.off("sources", onSources);
        emitter.off("sources_pending", onSourcesPending);
        emitter.off("done", onDone);
        emitter.off("error", onError);
    })
}