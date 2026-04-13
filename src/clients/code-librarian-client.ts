import { propagation, context } from "@opentelemetry/api";

import { type QueryResult } from "../agent/rerank";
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

export interface RepoStatus {
  repo: string;
  distinct_embedded_file_count: number;
}

export interface RepoFileTree {
  repo: string;
  truncated: boolean;
  files: string[];
}

export interface RepoCodeSize {
  repo: string;
  file_count: number;
  total_bytes: number;
}

export interface EmbedResult {
  repo: string;
  status: string;
  files: number;
  failed: number;
}

interface EmbedStreamEvent {
  type: string;
  path?: string;
  index?: number;
  total?: number;
  repo?: string;
  status?: string;
  files?: number;
  failed?: number;
}

export async function queryRepositoryCode(query: string, repo_url: string): Promise<QueryResult[]> {
  const res = await fetch(`${config.CL_API_URL}/repo/query`, {
    method: "POST",
    headers: apiHeaders(),
    body: JSON.stringify({ query, repo_url: normalizeGitHubUrl(repo_url) }),
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });

  if (!res.ok) throw new Error(`repo/query failed: ${res.status} ${res.statusText}`);

  return res.json() as Promise<QueryResult[]>;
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

  return res.json() as Promise<RepoStatus>;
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

  return res.json() as Promise<RepoFileTree>;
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

  return res.json() as Promise<RepoCodeSize>;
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

      let event: EmbedStreamEvent;
      try {
        event = JSON.parse(line) as EmbedStreamEvent;
      } catch {
        continue;
      }

      if ((event.type === "file" || event.type === "file_error") && onProgress) {
        onProgress(event.path!, event.index!, event.total!);
      } else if (event.type === "done") {
        result = { repo: event.repo!, status: event.status!, files: event.files!, failed: event.failed ?? 0 };
      }
    }
  }

  if (!result) throw new Error("repo/embed: stream ended without done event");
  return result;
}
