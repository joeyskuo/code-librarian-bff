import "./helpers/redis-mock";
import { createHash } from "crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { consumeChallenge, generateChallenge, POW_DIFFICULTY, verifyPoW } from "../src/auth/pow";
import { redis } from "../src/infra/redis";

function mineNonce(challenge: string, difficulty = POW_DIFFICULTY): string {
  for (let i = 0; i < 10_000_000; i++) {
    const nonce = i.toString();
    const hash = createHash("sha256").update(`${challenge}${nonce}`).digest();
    if (countLeadingZeroBits(hash) >= difficulty) return nonce;
  }
  throw new Error("failed to mine a valid nonce");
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

describe("proof of work", () => {
  beforeEach(async () => {
    await redis.flushall();
  });

  afterEach(async () => {
    await redis.flushall();
  });

  it("issues a unique challenge with the expected difficulty", async () => {
    const first = await generateChallenge();
    const second = await generateChallenge();
    expect(first.challenge).toHaveLength(32);
    expect(first.difficulty).toBe(POW_DIFFICULTY);
    expect(first.challenge).not.toBe(second.challenge);
  });

  it("stores the challenge in redis with a TTL", async () => {
    const { challenge } = await generateChallenge();
    const ttl = await redis.ttl(`pow:${challenge}`);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(300);
  });

  it("consumes a challenge atomically on first use", async () => {
    const { challenge } = await generateChallenge();
    expect(await consumeChallenge(challenge)).toBe(true);
    expect(await consumeChallenge(challenge)).toBe(false);
  });

  it("returns false when consuming an unknown challenge", async () => {
    expect(await consumeChallenge("never-issued")).toBe(false);
  });

  it("accepts a valid nonce and consumes the challenge", async () => {
    const { challenge } = await generateChallenge();
    const nonce = mineNonce(challenge);
    expect(await verifyPoW(challenge, nonce)).toBe(true);
    expect(await redis.get(`pow:${challenge}`)).toBeNull();
  });

  it("rejects an invalid nonce and keeps the challenge available", async () => {
    const { challenge } = await generateChallenge();
    expect(await verifyPoW(challenge, "nope")).toBe(false);
    expect(await redis.get(`pow:${challenge}`)).toBe("1");
  });

  it("rejects a replayed challenge", async () => {
    const { challenge } = await generateChallenge();
    const nonce = mineNonce(challenge);
    expect(await verifyPoW(challenge, nonce)).toBe(true);
    expect(await verifyPoW(challenge, nonce)).toBe(false);
  });
});
