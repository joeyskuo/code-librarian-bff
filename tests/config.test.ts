import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const REQUIRED_KEYS = ["ANTHROPIC_API_KEY", "CL_API_URL", "CL_API_KEY"] as const;

async function loadConfigFresh(): Promise<typeof import("../src/config")> {
  vi.resetModules();
  return await import("../src/config");
}

describe("config", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("parses a valid environment", async () => {
    const { config } = await loadConfigFresh();
    expect(config.ANTHROPIC_API_KEY).toBeDefined();
    expect(config.CL_API_URL).toBeDefined();
    expect(config.CL_API_KEY).toBeDefined();
    expect(config.PORT).toBe(3000);
    expect(config.REDIS_URL).toMatch(/^redis:\/\//u);
  });

  it("coerces PORT to a number", async () => {
    process.env.PORT = "4321";
    const { config } = await loadConfigFresh();
    expect(config.PORT).toBe(4321);
  });

  it("splits CORS_ORIGINS on commas and trims whitespace", async () => {
    process.env.CORS_ORIGINS = " http://a.test , http://b.test,,http://c.test ";
    const { config } = await loadConfigFresh();
    expect(config.CORS_ORIGINS).toEqual(["http://a.test", "http://b.test", "http://c.test"]);
  });

  it("returns an empty CORS list when unset", async () => {
    delete process.env.CORS_ORIGINS;
    const { config } = await loadConfigFresh();
    expect(config.CORS_ORIGINS).toEqual([]);
  });

  it.each(REQUIRED_KEYS)("throws when %s is missing", async (key) => {
    delete process.env[key];
    await expect(loadConfigFresh()).rejects.toThrow(/Invalid environment configuration/u);
  });

  it("rejects an invalid CL_API_URL", async () => {
    process.env.CL_API_URL = "not a url";
    await expect(loadConfigFresh()).rejects.toThrow(/CL_API_URL/u);
  });

  it("rejects a non-numeric PORT", async () => {
    process.env.PORT = "abc";
    await expect(loadConfigFresh()).rejects.toThrow();
  });
});
