import RedisMock from "ioredis-mock";
import { vi } from "vitest";

vi.mock("ioredis", () => {
  return { default: RedisMock };
});
