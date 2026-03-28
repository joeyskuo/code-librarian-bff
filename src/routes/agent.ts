import express, { Request, Response } from 'express';


const router = express.Router();

router.post('/stream', async (req: Request, res: Response) => {
    res.end();
})