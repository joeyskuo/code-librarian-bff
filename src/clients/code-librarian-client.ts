import { propagation, context } from "@opentelemetry/api";
import { z } from "zod";

import { type QueryResult, QueryResultSchema } from "../agent/rerank";
import { config } from "../config";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_SEARCH_LIMIT = 8;

function parseGitHubRepo(url: string): { owner: string; repo: string } {
  const match = /github\.com\/([^/]+)\/([^/?#]+)/.exec(url);
  if (!match?.[1] || !match[2]) throw new Error(`Invalid GitHub repo URL: ${JSON.stringify(url)}`);
  return { owner: match[1], repo: match[2].replace(/\.git$/, "") };
}

function repoBase(repo_url: string): string {
  const { owner, repo } = parseGitHubRepo(repo_url);
  return `${config.CL_API_URL}/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

function apiHeaders(): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json", "X-API-Key": config.CL_API_KEY };
  propagation.inject(context.active(), headers);
  return headers;
}

const RepoStatusSchema = z.object({
  repo: z.string(),
  distinct_embedded_file_count: z.number().int().nonnegative(),
});

const RepoFileTreeSchema = z.object({
  repo: z.string(),
  truncated: z.boolean(),
  files: z.array(z.string()),
});

const RepoCodeSizeSchema = z.object({
  repo: z.string(),
  file_count: z.number().int().nonnegative(),
  total_bytes: z.number().int().nonnegative(),
});

const EmbedResultSchema = z.object({
  repo: z.string(),
  status: z.string(),
  files: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
});

const QueryResultsSchema = z.array(QueryResultSchema);

const FileEventSchema = z.object({
  type: z.literal("file"),
  path: z.string(),
  index: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  tokens: z.number().int().nonnegative().optional(),
});
const FileErrorEventSchema = z.object({
  type: z.literal("file_error"),
  path: z.string(),
  index: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  error: z.string().optional(),
});
const DoneEventSchema = z.object({
  type: z.literal("done"),
  repo: z.string(),
  status: z.string(),
  files: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
});
const EmbedStreamEventSchema = z.discriminatedUnion("type", [FileEventSchema, FileErrorEventSchema, DoneEventSchema]);

export type RepoStatus = z.infer<typeof RepoStatusSchema>;
export type RepoFileTree = z.infer<typeof RepoFileTreeSchema>;
export type RepoCodeSize = z.infer<typeof RepoCodeSizeSchema>;
export type EmbedResult = z.infer<typeof EmbedResultSchema>;

export async function queryRepositoryCode(query: string, repo_url: string): Promise<QueryResult[]> {
  const res = await fetch(`${repoBase(repo_url)}/search`, {
    method: "POST",
    headers: apiHeaders(),
    body: JSON.stringify({ query, limit: DEFAULT_SEARCH_LIMIT }),
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });

  if (!res.ok) throw new Error(`repo search failed: ${res.status} ${res.statusText}`);

  return QueryResultsSchema.parse(await res.json());
}

export async function checkRepositoryStatus(repo_url: string, signal?: AbortSignal): Promise<RepoStatus> {
  const timeout = AbortSignal.timeout(DEFAULT_TIMEOUT_MS);
  const res = await fetch(repoBase(repo_url), {
    headers: apiHeaders(),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!res.ok) throw new Error(`repo status failed: ${res.status} ${res.statusText}`);

  return RepoStatusSchema.parse(await res.json());
}

export async function getRepositoryFileTree(repo_url: string, signal?: AbortSignal): Promise<RepoFileTree> {
  const timeout = AbortSignal.timeout(DEFAULT_TIMEOUT_MS);
  const res = await fetch(`${repoBase(repo_url)}/files`, {
    headers: apiHeaders(),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!res.ok) throw new Error(`repo files failed: ${res.status} ${res.statusText}`);

  return RepoFileTreeSchema.parse(await res.json());
}

export async function getRepositoryCodeSize(repo_url: string, signal?: AbortSignal): Promise<RepoCodeSize> {
  const timeout = AbortSignal.timeout(DEFAULT_TIMEOUT_MS);
  const res = await fetch(`${repoBase(repo_url)}/size`, {
    headers: apiHeaders(),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!res.ok) throw new Error(`repo size failed: ${res.status} ${res.statusText}`);

  return RepoCodeSizeSchema.parse(await res.json());
}

export async function embedRepository(
  repo_url: string,
  onProgress?: (path: string, index: number, total: number) => void,
): Promise<EmbedResult> {
  const res = await fetch(`${repoBase(repo_url)}/index`, {
    method: "POST",
    headers: apiHeaders(),
    signal: AbortSignal.timeout(180_000),
  });

  if (!res.ok) throw new Error(`repo index failed: ${res.status} ${res.statusText}`);
  if (!res.body) throw new Error("repo index: response has no body");

  const reader: ReadableStreamDefaultReader<Uint8Array> = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let result: EmbedResult | null = null;

  while (true) {
    const { done, value } = await reader.read();

    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop()!;

    for (const line of lines) {
      if (!line.trim()) continue;

      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }

      const event = EmbedStreamEventSchema.safeParse(parsed);
      if (!event.success) continue;

      if (event.data.type === "file" || event.data.type === "file_error") {
        if (onProgress) onProgress(event.data.path, event.data.index, event.data.total);
      } else {
        result = EmbedResultSchema.parse(event.data);
      }
    }
  }

  if (!result) throw new Error("repo index: stream ended without done event");
  return result;
}
