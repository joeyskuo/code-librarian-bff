import { type QueryResult, type RankedResult } from "../agent/rerank";

export function deduplicateResults(results: QueryResult[]): QueryResult[] {
  const seen = new Set<string>();
  return results.filter((r) => {
    const key = `${r.file_path}:${r.start_line ?? ""}:${r.end_line ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function mergeByFile(results: RankedResult[]): RankedResult[] {
  const map = new Map<string, RankedResult>();
  for (const r of results) {
    const existing = map.get(r.file_path);
    if (!existing) {
      map.set(r.file_path, { ...r, highlights: [...r.highlights] });
    } else {
      existing.start_line = Math.min(existing.start_line, r.start_line);
      existing.end_line = Math.max(existing.end_line, r.end_line);
      existing.highlights.push(...r.highlights);
    }
  }
  return Array.from(map.values());
}

// Code sections passed to Claude as the run_queries tool result.
export function buildFinalContext(results: QueryResult[]): { type: "text"; text: string }[] {
  return results.map((r) => ({ type: "text" as const, text: `### ${r.filename}\n${r.content}` }));
}
