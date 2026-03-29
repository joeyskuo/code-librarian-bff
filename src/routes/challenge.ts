import express, { Request, Response } from 'express';
import { generateChallenge } from "../auth/pow";

const router = express.Router();

router.get('/', async (_req: Request, res: Response) => {
  const challengeResponse = await generateChallenge();
  res.json(challengeResponse);
});

export default router;