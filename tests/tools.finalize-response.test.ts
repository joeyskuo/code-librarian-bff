import { describe, expect, it } from "vitest";

import { type QueryResult, type RankedResult } from "../src/agent/rerank";
import { buildFinalContext, deduplicateResults, mergeByFile } from "../src/tools/finalize-response";

function queryResult(overrides: Partial<QueryResult> = {}): QueryResult {
  return {
    filename: "foo.ts",
    file_path: "src/foo.ts",
    file_url: "https://github.com/owner/repo/blob/main/src/foo.ts",
    content: "content",
    similarity: 0.5,
    start_line: 10,
    end_line: 20,
    ...overrides,
  };
}

function rankedResult(overrides: Partial<RankedResult> = {}): RankedResult {
  return {
    filename: "foo.ts",
    file_path: "src/foo.ts",
    file_url: "https://github.com/owner/repo/blob/main/src/foo.ts",
    start_line: 10,
    end_line: 20,
    relevance: "relevant",
    highlights: [],
    ...overrides,
  };
}

describe("deduplicateResults", () => {
  it("removes duplicates by path and line range", () => {
    const a = queryResult();
    const b = queryResult({ filename: "bar.ts", file_path: "src/bar.ts" });
    const dup = queryResult();
    expect(deduplicateResults([a, b, dup])).toEqual([a, b]);
  });

  it("keeps entries that share a path but have different line ranges", () => {
    const a = queryResult({ start_line: 10, end_line: 20 });
    const b = queryResult({ start_line: 30, end_line: 40 });
    expect(deduplicateResults([a, b])).toHaveLength(2);
  });

  it("preserves input order", () => {
    const a = queryResult({ file_path: "src/a.ts" });
    const b = queryResult({ file_path: "src/b.ts" });
    const c = queryResult({ file_path: "src/c.ts" });
    expect(deduplicateResults([c, a, b]).map((r) => r.file_path)).toEqual(["src/c.ts", "src/a.ts", "src/b.ts"]);
  });

  it("returns an empty array when given no input", () => {
    expect(deduplicateResults([])).toEqual([]);
  });
});

describe("mergeByFile", () => {
  it("expands the line range to cover every entry for the same file", () => {
    const a = rankedResult({ start_line: 20, end_line: 30 });
    const b = rankedResult({ start_line: 5, end_line: 10 });
    const [merged] = mergeByFile([a, b]);
    expect(merged).toMatchObject({ start_line: 5, end_line: 30 });
  });

  it("concatenates highlights across entries", () => {
    const a = rankedResult({
      highlights: [{ start_line: 1, end_line: 2, description: "a" }],
    });
    const b = rankedResult({
      highlights: [{ start_line: 3, end_line: 4, description: "b" }],
    });
    const [merged] = mergeByFile([a, b]);
    expect(merged?.highlights).toHaveLength(2);
  });

  it("does not merge across different files", () => {
    const a = rankedResult({ file_path: "src/a.ts" });
    const b = rankedResult({ file_path: "src/b.ts" });
    expect(mergeByFile([a, b])).toHaveLength(2);
  });

  it("does not mutate the source highlights array", () => {
    const highlights = [{ start_line: 1, end_line: 2, description: "a" }];
    const a = rankedResult({ highlights });
    const b = rankedResult({ highlights: [{ start_line: 3, end_line: 4, description: "b" }] });
    mergeByFile([a, b]);
    expect(highlights).toHaveLength(1);
  });
});

describe("buildFinalContext", () => {
  it("wraps each result as a text block with filename heading", () => {
    const r = queryResult({ filename: "foo.ts", content: "line1" });
    expect(buildFinalContext([r])).toEqual([{ type: "text", text: "### foo.ts\nline1" }]);
  });

  it("returns an empty array when given no input", () => {
    expect(buildFinalContext([])).toEqual([]);
  });
});
