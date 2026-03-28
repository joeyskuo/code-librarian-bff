import express, { Request, Response } from 'express';
import { logger } from "../lib/logger";
import { agentQueue, jobEmitters, makeJobId } from "../infra/queue";
import { generateChallenge, storeChallenge, verifyPoW, POW_DIFFICULTY } from "../auth/pow";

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

    const resolvedConversationId = conversationId ?? crypto.randomUUID();
    const jobId = makeJobId(resolvedConversationId, prompt);
    const isDuplicate = jobEmitters.has(jobId);

    logger.info({ conversationId: resolvedConversationId, jobId, duplicate: isDuplicate }, "Request");

    res.end();
})