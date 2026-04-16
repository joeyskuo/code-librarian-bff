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

describe("code-librarian client URL handling", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("extracts owner/repo from a github url with extra path segments", async () => {
    const calls = mockFetch({ body: [] });
    await queryRepositoryCode("hello", "https://github.com/owner/repo/tree/main/src");
    const url = String(calls[0]!.url);
    expect(url).toContain("/v1/repos/owner/repo/search");
  });

  it("strips a trailing .git from the repo name", async () => {
    const calls = mockFetch({ body: [] });
    await queryRepositoryCode("hello", "https://github.com/owner/repo.git");
    const url = String(calls[0]!.url);
    expect(url).toContain("/v1/repos/owner/repo/search");
  });

  it("rejects a non-github url", async () => {
    mockFetch({ body: [] });
    await expect(queryRepositoryCode("hi", "https://gitlab.com/owner/repo")).rejects.toThrow(
      /Invalid GitHub repo URL/u,
    );
  });

  it("sends the X-API-Key header", async () => {
    const calls = mockFetch({ body: [] });
    await queryRepositoryCode("hello", "https://github.com/owner/repo");
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers["X-API-Key"]).toBeDefined();
  });
});

describe("queryRepositoryCode", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("posts query and limit (without repo_url) to the search endpoint", async () => {
    const calls = mockFetch({ body: [] });
    await queryRepositoryCode("hello", "https://github.com/owner/repo");
    expect(calls[0]!.init.method).toBe("POST");
    const body = JSON.parse(calls[0]!.init.body as string) as { query: string; limit: number; repo_url?: string };
    expect(body.query).toBe("hello");
    expect(body.limit).toBeGreaterThan(0);
    expect(body.repo_url).toBeUndefined();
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

  it("accepts results with null line numbers", async () => {
    mockFetch({
      body: [
        {
          filename: "foo.ts",
          file_path: "src/foo.ts",
          file_url: "https://github.com/owner/repo/blob/main/src/foo.ts",
          content: "code",
          similarity: 0.9,
          start_line: null,
          end_line: null,
        },
      ],
    });
    const results = await queryRepositoryCode("q", "https://github.com/owner/repo");
    expect(results[0]?.start_line).toBeNull();
    expect(results[0]?.end_line).toBeNull();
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

  it("targets the /v1/repos/{owner}/{repo} path", async () => {
    const calls = mockFetch({ body: { repo: "owner/repo", distinct_embedded_file_count: 0 } });
    await checkRepositoryStatus("https://github.com/owner/repo");
    const url = String(calls[0]!.url);
    expect(url).toMatch(/\/v1\/repos\/owner\/repo$/u);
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

  it("targets the /files subpath", async () => {
    const calls = mockFetch({ body: { repo: "owner/repo", truncated: false, files: [] } });
    await getRepositoryFileTree("https://github.com/owner/repo");
    expect(String(calls[0]!.url)).toMatch(/\/v1\/repos\/owner\/repo\/files$/u);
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

  it("targets the /size subpath", async () => {
    const calls = mockFetch({ body: { repo: "owner/repo", file_count: 0, total_bytes: 0 } });
    await getRepositoryCodeSize("https://github.com/owner/repo");
    expect(String(calls[0]!.url)).toMatch(/\/v1\/repos\/owner\/repo\/size$/u);
  });
});

describe("embedRepository", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("posts to the /index subpath", async () => {
    const line = JSON.stringify({ type: "done", repo: "owner/repo", status: "indexed", files: 0, failed: 0 }) + "\n";
    const calls = mockFetch({ stream: [encoder.encode(line)] });
    await embedRepository("https://github.com/owner/repo");
    expect(calls[0]!.init.method).toBe("POST");
    expect(String(calls[0]!.url)).toMatch(/\/v1\/repos\/owner\/repo\/index$/u);
  });

  it("reports progress for file events and returns the final result", async () => {
    const events = [
      { type: "file", path: "a.ts", index: 1, total: 2, tokens: 100 },
      { type: "file", path: "b.ts", index: 2, total: 2, tokens: 200 },
      { type: "done", repo: "owner/repo", status: "indexed", files: 2, failed: 0 },
    ];
    const lines = events.map((e) => JSON.stringify(e) + "\n").join("");
    mockFetch({ stream: [encoder.encode(lines)] });

    const progress: [string, number, number][] = [];
    const result = await embedRepository("https://github.com/owner/repo", (p, i, t) => progress.push([p, i, t]));

    expect(progress).toEqual([
      ["a.ts", 1, 2],
      ["b.ts", 2, 2],
    ]);
    expect(result).toEqual({ repo: "owner/repo", status: "indexed", files: 2, failed: 0 });
  });

  it("reports progress for file_error events", async () => {
    const events = [
      { type: "file_error", path: "broken.ts", index: 1, total: 1, error: "boom" },
      { type: "done", repo: "owner/repo", status: "indexed", files: 0, failed: 1 },
    ];
    const lines = events.map((e) => JSON.stringify(e) + "\n").join("");
    mockFetch({ stream: [encoder.encode(lines)] });

    const progress: [string, number, number][] = [];
    const result = await embedRepository("https://github.com/owner/repo", (p, i, t) => progress.push([p, i, t]));

    expect(progress).toEqual([["broken.ts", 1, 1]]);
    expect(result.failed).toBe(1);
  });

  it("skips malformed JSON lines without failing", async () => {
    const lines =
      "not-json\n" +
      JSON.stringify({ type: "done", repo: "owner/repo", status: "indexed", files: 0, failed: 0 }) +
      "\n";
    mockFetch({ stream: [encoder.encode(lines)] });
    const result = await embedRepository("https://github.com/owner/repo");
    expect(result.repo).toBe("owner/repo");
  });

  it("throws when the stream ends without a done event", async () => {
    const line = JSON.stringify({ type: "file", path: "a.ts", index: 1, total: 1, tokens: 1 }) + "\n";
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
