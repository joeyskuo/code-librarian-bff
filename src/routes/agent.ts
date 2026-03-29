import express, { Request, Response } from 'express';
import { logger } from "../lib/logger";
import { EventEmitter } from "events";
import { agentQueue, jobEmitters, makeJobId } from "../infra/queue";
import { generateChallenge, storeChallenge, verifyPoW, POW_DIFFICULTY } from "../auth/pow";
import { openSseStream, subscribeToEmitter } from "../agent/stream";

interface AgentRequest {
    prompt: string;
    conversationId?: string;
}

const router = express.Router();

router.post('/stream', async (req: Request, res: Response) => {
    // check proof of work from headers
    const challenge = req.headers["x-pow-challenge"] as string | undefined;
    const nonce = req.headers["x-pow-nonce"] as string | undefined;

    if (!challenge || !nonce || !await verifyPoW(challenge, nonce)) {
        return res.status(401).json({ error: "Invalid or missing proof of work" });
    }

    // chat interface primary input
    const { prompt, conversationId } = req.body as AgentRequest;

    if (!prompt) {
        return res.status(400).json({ error: "Missing required field: prompt"});
    }

    // continue current conversationId or create new if None
    // create new jobId from hashed conversationId and prompt
    const resolvedConversationId = conversationId ?? crypto.randomUUID();
    const jobId = makeJobId(resolvedConversationId, prompt);
    const isDuplicate = jobEmitters.has(jobId);

    logger.info({ conversationId: resolvedConversationId, jobId, duplicate: isDuplicate }, "Request");

    openSseStream(res);

    let emitter: EventEmitter;

    if (!isDuplicate) {
        emitter = new EventEmitter();
        jobEmitters.set(jobId, emitter);
        await agentQueue.add("agent", { prompt, conversationId: resolvedConversationId }, { jobId });
    } else {
        emitter = jobEmitters.get(jobId)!;
    }

    subscribeToEmitter(req, res, emitter);

    res.end();
})