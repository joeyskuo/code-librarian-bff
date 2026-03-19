import { createHash, randomBytes } from "crypto";
import { redis } from "./redis";

export const POW_DIFFICULTY = 16; // leading zero bits required
const CHALLENGE_TTL_SECONDS = 300; // 5 minutes

export function generateChallenge(): string {
  return randomBytes(16).toString("hex");
}

export async function storeChallenge(challenge: string): Promise<void> {
  await redis.set(`pow:${challenge}`, "1", "EX", CHALLENGE_TTL_SECONDS);
}

// Atomically consume the challenge — returns false if expired or already used
export async function consumeChallenge(challenge: string): Promise<boolean> {
  const result = await redis.getdel(`pow:${challenge}`);
  return result !== null;
}

function countLeadingZeroBits(hash: Buffer): number {
  let count = 0;
  for (const byte of hash) {
    if (byte === 0) { count += 8; continue; }
    count += Math.clz32(byte) - 24;
    break;
  }
  return count;
}

export async function verifyPoW(challenge: string, nonce: string): Promise<boolean> {
  const valid = await consumeChallenge(challenge);
  if (!valid) return false;
  const hash = createHash("sha256").update(`${challenge}${nonce}`).digest();
  return countLeadingZeroBits(hash) >= POW_DIFFICULTY;
}
