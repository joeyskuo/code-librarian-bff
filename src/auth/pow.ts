import { createHash, randomBytes } from "crypto";

import { redis } from "../infra/redis";

interface ChallengeResponse {
  challenge: string;
  difficulty: number;
}

export const POW_DIFFICULTY = 16; // leading zero bits required
const CHALLENGE_TTL_SECONDS = 300; // 5 minutes

export async function generateChallenge(): Promise<ChallengeResponse> {
  const challenge = randomBytes(16).toString("hex");
  await redis.set(`pow:${challenge}`, "1", "EX", CHALLENGE_TTL_SECONDS);
  return { challenge, difficulty: POW_DIFFICULTY };
}

// Atomically consume the challenge
// returns false if expired or already used
export async function consumeChallenge(challenge: string): Promise<boolean> {
  const result = await redis.getdel(`pow:${challenge}`);
  return result !== null;
}

function countLeadingZeroBits(hash: Buffer): number {
  let count = 0;
  for (const byte of hash) {
    if (byte === 0) {
      count += 8;
      continue;
    }
    count += Math.clz32(byte) - 24;
    break;
  }
  return count;
}

export async function verifyPoW(challenge: string, nonce: string): Promise<boolean> {
  // Verify hash before consuming. if invalid, challenge stays in Redis so the
  // client can retry with a corrected nonce within the TTL window.
  const hash = createHash("sha256").update(`${challenge}${nonce}`).digest();
  if (countLeadingZeroBits(hash) < POW_DIFFICULTY) return false;

  // Hash is valid, atomically consume to prevent replay attacks.
  return await consumeChallenge(challenge);
}
