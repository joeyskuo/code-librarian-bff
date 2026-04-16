import { vi } from "vitest";

interface AddedJob {
  name: string;
  data: unknown;
  opts: { jobId?: string };
}

export const addedJobs: AddedJob[] = [];

vi.mock("bullmq", () => {
  class Queue {
    add(name: string, data: unknown, opts: { jobId?: string } = {}): Promise<AddedJob> {
      const job = { name, data, opts };
      addedJobs.push(job);
      return Promise.resolve(job);
    }
    close(): Promise<void> {
      return Promise.resolve();
    }
  }

  class Worker {
    close(): Promise<void> {
      return Promise.resolve();
    }
    on(): this {
      return this;
    }
  }

  return { Queue, Worker };
});
