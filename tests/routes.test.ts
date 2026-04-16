import "./helpers/redis-mock";
import { createHash } from "crypto";
import request from "supertest";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";

import { addedJobs } from "./helpers/bullmq-mock";
import { createApp } from "../src/app";
import { POW_DIFFICULTY } from "../src/auth/pow";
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

interface ChallengeBody {
  challenge: string;
  difficulty: number;
}

function asChallenge(body: unknown): ChallengeBody {
  return body as ChallengeBody;
}

function asError(body: unknown): { error: string } {
  return body as { error: string };
}

const app = createApp();

describe("GET /health", () => {
  it("returns ok", async () => {
    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok" });
  });

  it("sets a request id header", async () => {
    const res = await request(app).get("/health");
    expect(res.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/u);
  });

  it("echoes an incoming request id", async () => {
    const res = await request(app).get("/health").set("x-request-id", "abc-123");
    expect(res.headers["x-request-id"]).toBe("abc-123");
  });
});

describe("GET /ready", () => {
  it("returns ready when redis responds", async () => {
    const res = await request(app).get("/ready");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ready" });
  });
});

describe("GET /challenge", () => {
  beforeEach(async () => {
    await redis.flushall();
  });

  it("returns a challenge and difficulty", async () => {
    const res = await request(app).get("/challenge");
    const body = asChallenge(res.body);
    expect(res.status).toBe(200);
    expect(body.challenge).toHaveLength(32);
    expect(body.difficulty).toBe(POW_DIFFICULTY);
  });

  it("stores the issued challenge in redis", async () => {
    const res = await request(app).get("/challenge");
    const body = asChallenge(res.body);
    const ttl = await redis.ttl(`pow:${body.challenge}`);
    expect(ttl).toBeGreaterThan(0);
  });
});

describe("unknown routes", () => {
  it("returns 404 json", async () => {
    const res = await request(app).get("/does-not-exist");
    expect(res.status).toBe(404);
    expect(asError(res.body).error).toEqual(expect.any(String));
  });
});

describe("POST /agent/stream", () => {
  beforeEach(async () => {
    await redis.flushall();
    addedJobs.length = 0;
  });

  afterEach(async () => {
    await redis.flushall();
  });

  afterAll(async () => {
    await redis.quit();
  });

  it("rejects requests missing proof-of-work headers", async () => {
    const res = await request(app).post("/agent/stream").send({ prompt: "hi" });
    expect(res.status).toBe(401);
    expect(asError(res.body).error).toMatch(/proof of work/iu);
  });

  it("rejects requests with an invalid nonce", async () => {
    const challengeRes = await request(app).get("/challenge");
    const { challenge } = asChallenge(challengeRes.body);

    const res = await request(app)
      .post("/agent/stream")
      .set("x-pow-challenge", challenge)
      .set("x-pow-nonce", "not-valid")
      .send({ prompt: "hi" });

    expect(res.status).toBe(401);
  });

  it("returns 400 when the body fails schema validation", async () => {
    const challengeRes = await request(app).get("/challenge");
    const { challenge } = asChallenge(challengeRes.body);
    const nonce = mineNonce(challenge);

    const res = await request(app)
      .post("/agent/stream")
      .set("x-pow-challenge", challenge)
      .set("x-pow-nonce", nonce)
      .send({ prompt: "" });

    expect(res.status).toBe(400);
    expect(asError(res.body).error).toMatch(/invalid/iu);
  });

  it("rejects a payload larger than the 16kb limit", async () => {
    const res = await request(app)
      .post("/agent/stream")
      .set("Content-Type", "application/json")
      .send(JSON.stringify({ prompt: "x".repeat(20_000) }));
    expect(res.status).toBe(413);
  });
});
