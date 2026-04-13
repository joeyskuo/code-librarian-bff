import { propagation, context } from "@opentelemetry/api";
import { z } from "zod";

import { type QueryResult, QueryResultSchema } from "../agent/rerank";
import { config } from "../config";

const DEFAULT_TIMEOUT_MS = 30_000;

function normalizeGitHubUrl(url: string): string {
  const match = /github\.com\/([^/]+\/[^/]+)/.exec(url);
  if (!match?.[1]) throw new Error(`Invalid GitHub repo URL: ${JSON.stringify(url)}`);
  return `https://github.com/${match[1]}`;
}

function apiHeaders(): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json", "X-API-KEY": config.CL_API_KEY };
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
});
const FileErrorEventSchema = z.object({
  type: z.literal("file_error"),
  path: z.string(),
  index: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
});
const DoneEventSchema = z.object({
  type: z.literal("done"),
  repo: z.string(),
  status: z.string(),
  files: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative().optional(),
});
const EmbedStreamEventSchema = z.discriminatedUnion("type", [FileEventSchema, FileErrorEventSchema, DoneEventSchema]);

export type RepoStatus = z.infer<typeof RepoStatusSchema>;
export type RepoFileTree = z.infer<typeof RepoFileTreeSchema>;
export type RepoCodeSize = z.infer<typeof RepoCodeSizeSchema>;
export type EmbedResult = z.infer<typeof EmbedResultSchema>;

export async function queryRepositoryCode(query: string, repo_url: string): Promise<QueryResult[]> {
  const res = await fetch(`${config.CL_API_URL}/repo/query`, {
    method: "POST",
    headers: apiHeaders(),
    body: JSON.stringify({ query, repo_url: normalizeGitHubUrl(repo_url) }),
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });

  if (!res.ok) throw new Error(`repo/query failed: ${res.status} ${res.statusText}`);

  return QueryResultsSchema.parse(await res.json());
}

export async function checkRepositoryStatus(repo_url: string, signal?: AbortSignal): Promise<RepoStatus> {
  const url = new URL(`${config.CL_API_URL}/repo/status`);

  url.searchParams.set("repo_url", normalizeGitHubUrl(repo_url));

  const timeout = AbortSignal.timeout(DEFAULT_TIMEOUT_MS);
  const res = await fetch(url, {
    headers: apiHeaders(),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!res.ok) throw new Error(`repo/status failed: ${res.status} ${res.statusText}`);

  return RepoStatusSchema.parse(await res.json());
}

export async function getRepositoryFileTree(repo_url: string, signal?: AbortSignal): Promise<RepoFileTree> {
  const url = new URL(`${config.CL_API_URL}/repo/file-tree`);

  url.searchParams.set("repo_url", normalizeGitHubUrl(repo_url));

  const timeout = AbortSignal.timeout(DEFAULT_TIMEOUT_MS);
  const res = await fetch(url, {
    headers: apiHeaders(),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!res.ok) throw new Error(`repo/file-tree failed: ${res.status} ${res.statusText}`);

  return RepoFileTreeSchema.parse(await res.json());
}

export async function getRepositoryCodeSize(repo_url: string, signal?: AbortSignal): Promise<RepoCodeSize> {
  const url = new URL(`${config.CL_API_URL}/repo/code-size`);

  url.searchParams.set("repo_url", normalizeGitHubUrl(repo_url));

  const timeout = AbortSignal.timeout(DEFAULT_TIMEOUT_MS);
  const res = await fetch(url, {
    headers: apiHeaders(),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!res.ok) throw new Error(`repo/code-size failed: ${res.status} ${res.statusText}`);

  return RepoCodeSizeSchema.parse(await res.json());
}

export async function embedRepository(
  repo_url: string,
  onProgress?: (path: string, index: number, total: number) => void,
): Promise<EmbedResult> {
  const res = await fetch(`${config.CL_API_URL}/repo/embed`, {
    method: "POST",
    headers: apiHeaders(),
    body: JSON.stringify({ repo_url: normalizeGitHubUrl(repo_url) }),
    signal: AbortSignal.timeout(180_000),
  });

  if (!res.ok) throw new Error(`repo/embed failed: ${res.status} ${res.statusText}`);
  if (!res.body) throw new Error("repo/embed: response has no body");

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
        result = EmbedResultSchema.parse({
          repo: event.data.repo,
          status: event.data.status,
          files: event.data.files,
          failed: event.data.failed ?? 0,
        });
      }
    }
  }

  if (!result) throw new Error("repo/embed: stream ended without done event");
  return result;
}
