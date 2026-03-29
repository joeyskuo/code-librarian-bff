import express, { Request, Response } from 'express';
import { generateChallenge, POW_DIFFICULTY } from "../auth/pow";

const router = express.Router();

router.get('/', async (_req: Request, res: Response) => {
  const challenge = await generateChallenge();
  res.json({ challenge, difficulty: POW_DIFFICULTY });
});

export default router;