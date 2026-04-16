import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  checkRepositoryStatus,
  embedRepository,
  getRepositoryCodeSize,
  getRepositoryFileTree,
  queryRepositoryCode,
} from "../src/clients/code-librarian-client";

interface MockInit {
  status?: number;
  statusText?: string;
  body?: unknown;
  stream?: Uint8Array[];
}

interface FetchCall {
  url: URL | string;
  init: RequestInit;
}

function mockFetch(init: MockInit = {}): FetchCall[] {
  const status = init.status ?? 200;
  const statusText = init.statusText ?? "OK";
  const ok = status >= 200 && status < 300;

  let body: ReadableStream<Uint8Array> | null = null;
  if (init.stream) {
    const chunks = [...init.stream];
    body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = chunks.shift();
        if (next) controller.enqueue(next);
        else controller.close();
      },
    });
  }

  const response = {
    ok,
    status,
    statusText,
    body,
    json: () => Promise.resolve(init.body),
  } as unknown as Response;

  const calls: FetchCall[] = [];
  const fn: typeof fetch = (url, fetchInit) => {
    calls.push({ url: url as URL | string, init: fetchInit ?? {} });
    return Promise.resolve(response);
  };
  globalThis.fetch = fn;
  return calls;
}

const encoder = new TextEncoder();

describe("code-librarian client URL normalization", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("strips extra path segments from a github url", async () => {
    const calls = mockFetch({ body: [] });
    await queryRepositoryCode("hello", "https://github.com/owner/repo/tree/main/src");
    const body = JSON.parse(calls[0]!.init.body as string) as { repo_url: string };
    expect(body.repo_url).toBe("https://github.com/owner/repo");
  });

  it("rejects a non-github url", async () => {
    mockFetch({ body: [] });
    await expect(queryRepositoryCode("hi", "https://gitlab.com/owner/repo")).rejects.toThrow(
      /Invalid GitHub repo URL/u,
    );
  });

  it("sends the X-API-KEY header", async () => {
    const calls = mockFetch({ body: [] });
    await queryRepositoryCode("hello", "https://github.com/owner/repo");
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers["X-API-KEY"]).toBeDefined();
  });
});

describe("queryRepositoryCode", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("parses an array of query results", async () => {
    mockFetch({
      body: [
        {
          filename: "foo.ts",
          file_path: "src/foo.ts",
          file_url: "https://github.com/owner/repo/blob/main/src/foo.ts",
          content: "code",
          similarity: 0.9,
          start_line: 1,
          end_line: 5,
        },
      ],
    });
    const results = await queryRepositoryCode("q", "https://github.com/owner/repo");
    expect(results).toHaveLength(1);
    expect(results[0]?.filename).toBe("foo.ts");
  });

  it("throws when the response is not ok", async () => {
    mockFetch({ status: 500, statusText: "Internal" });
    await expect(queryRepositoryCode("q", "https://github.com/owner/repo")).rejects.toThrow(/500/u);
  });

  it("throws when the payload fails schema validation", async () => {
    mockFetch({ body: [{ filename: "foo.ts" }] });
    await expect(queryRepositoryCode("q", "https://github.com/owner/repo")).rejects.toThrow();
  });
});

describe("checkRepositoryStatus", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("parses a status payload", async () => {
    mockFetch({ body: { repo: "owner/repo", distinct_embedded_file_count: 12 } });
    const result = await checkRepositoryStatus("https://github.com/owner/repo");
    expect(result).toEqual({ repo: "owner/repo", distinct_embedded_file_count: 12 });
  });

  it("passes the repo_url as a query parameter", async () => {
    const calls = mockFetch({ body: { repo: "owner/repo", distinct_embedded_file_count: 0 } });
    await checkRepositoryStatus("https://github.com/owner/repo");
    const requestedUrl = calls[0]!.url as URL;
    expect(requestedUrl.searchParams.get("repo_url")).toBe("https://github.com/owner/repo");
  });
});

describe("getRepositoryFileTree", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("parses a file tree", async () => {
    mockFetch({ body: { repo: "owner/repo", truncated: false, files: ["a.ts", "b.ts"] } });
    const tree = await getRepositoryFileTree("https://github.com/owner/repo");
    expect(tree.files).toEqual(["a.ts", "b.ts"]);
    expect(tree.truncated).toBe(false);
  });
});

describe("getRepositoryCodeSize", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("parses a size payload", async () => {
    mockFetch({ body: { repo: "owner/repo", file_count: 5, total_bytes: 1024 } });
    const size = await getRepositoryCodeSize("https://github.com/owner/repo");
    expect(size).toEqual({ repo: "owner/repo", file_count: 5, total_bytes: 1024 });
  });
});

describe("embedRepository", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("reports progress for file events and returns the final result", async () => {
    const events = [
      { type: "file", path: "a.ts", index: 0, total: 2 },
      { type: "file", path: "b.ts", index: 1, total: 2 },
      { type: "done", repo: "owner/repo", status: "ok", files: 2, failed: 0 },
    ];
    const lines = events.map((e) => JSON.stringify(e) + "\n").join("");
    mockFetch({ stream: [encoder.encode(lines)] });

    const progress: [string, number, number][] = [];
    const result = await embedRepository("https://github.com/owner/repo", (p, i, t) => progress.push([p, i, t]));

    expect(progress).toEqual([
      ["a.ts", 0, 2],
      ["b.ts", 1, 2],
    ]);
    expect(result).toEqual({ repo: "owner/repo", status: "ok", files: 2, failed: 0 });
  });

  it("defaults failed to 0 when the done event omits it", async () => {
    const line = JSON.stringify({ type: "done", repo: "owner/repo", status: "ok", files: 1 }) + "\n";
    mockFetch({ stream: [encoder.encode(line)] });
    const result = await embedRepository("https://github.com/owner/repo");
    expect(result.failed).toBe(0);
  });

  it("skips malformed JSON lines without failing", async () => {
    const lines = "not-json\n" + JSON.stringify({ type: "done", repo: "owner/repo", status: "ok", files: 0 }) + "\n";
    mockFetch({ stream: [encoder.encode(lines)] });
    const result = await embedRepository("https://github.com/owner/repo");
    expect(result.repo).toBe("owner/repo");
  });

  it("throws when the stream ends without a done event", async () => {
    const line = JSON.stringify({ type: "file", path: "a.ts", index: 0, total: 1 }) + "\n";
    mockFetch({ stream: [encoder.encode(line)] });
    await expect(embedRepository("https://github.com/owner/repo")).rejects.toThrow(/stream ended/u);
  });

  it("throws on non-ok response", async () => {
    mockFetch({ status: 503, statusText: "Unavailable" });
    await expect(embedRepository("https://github.com/owner/repo")).rejects.toThrow(/503/u);
  });
});

describe("fetch polyfill guard", () => {
  beforeEach(() => {
    if (typeof globalThis.fetch !== "function") throw new Error("fetch is not available in test runtime");
  });
  it("has fetch available", () => {
    expect(typeof globalThis.fetch).toBe("function");
  });
});
