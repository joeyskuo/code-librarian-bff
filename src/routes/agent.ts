import express, { Request, Response } from 'express';
import { generateChallenge, storeChallenge, verifyPoW, POW_DIFFICULTY } from "../auth/pow";

interface AgentRequest {
    prompt: string;
    displayPrompt?: string;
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

    const { prompt, displayPrompt, conversationId } = req.body as AgentRequest;
    res.end();
})