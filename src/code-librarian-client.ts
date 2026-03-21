import { QueryResult } from "./rerank";

const CL_API_URL = process.env.CL_API_URL ?? "";
const CL_API_KEY = process.env.CL_API_KEY ?? "";

function normalizeGitHubUrl(url: string): string {
  const match = url.match(/github\.com\/([^/]+\/[^/]+)/);
  if (!match) throw new Error(`Invalid GitHub repo URL: ${JSON.stringify(url)}`);
  return `https://github.com/${match[1]}`;
}

function apiHeaders(): Record<string, string> {
  return { "Content-Type": "application/json", "X-API-KEY": CL_API_KEY };
}

export interface RepoStatus {
  repo: string;
  embeddings: number;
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
}

export async function queryRepositoryCode(query: string, repo_url: string): Promise<QueryResult[]> {
  const res = await fetch(`${CL_API_URL}/query-repo`, {
    method: "POST",
    headers: apiHeaders(),
    body: JSON.stringify({ query, repo_url: normalizeGitHubUrl(repo_url) }),
  });
  if (!res.ok) throw new Error(`query-repo failed: ${res.status} ${res.statusText}`);
  return res.json() as Promise<QueryResult[]>;
}

export async function checkRepositoryStatus(repo_url: string, signal?: AbortSignal): Promise<RepoStatus> {
  const url = new URL(`${CL_API_URL}/repo-status`);
  url.searchParams.set("repo_url", normalizeGitHubUrl(repo_url));
  const res = await fetch(url, { headers: apiHeaders(), signal });
  if (!res.ok) throw new Error(`repo-status failed: ${res.status} ${res.statusText}`);
  return res.json() as Promise<RepoStatus>;
}

export async function getRepositoryFileTree(repo_url: string, signal?: AbortSignal): Promise<RepoFileTree> {
  const url = new URL(`${CL_API_URL}/repo-file-tree`);
  url.searchParams.set("repo_url", normalizeGitHubUrl(repo_url));
  const res = await fetch(url, { headers: apiHeaders(), signal });
  if (!res.ok) throw new Error(`repo-file-tree failed: ${res.status} ${res.statusText}`);
  return res.json() as Promise<RepoFileTree>;
}

export async function getRepositoryCodeSize(repo_url: string, signal?: AbortSignal): Promise<RepoCodeSize> {
  const url = new URL(`${CL_API_URL}/repo-code-size`);
  url.searchParams.set("repo_url", normalizeGitHubUrl(repo_url));
  const res = await fetch(url, { headers: apiHeaders(), signal });
  if (!res.ok) throw new Error(`repo-code-size failed: ${res.status} ${res.statusText}`);
  return res.json() as Promise<RepoCodeSize>;
}

export async function embedQuery(query: string, repo_url: string, signal?: AbortSignal): Promise<void> {
  const res = await fetch(`${CL_API_URL}/embed-query`, {
    method: "POST",
    headers: apiHeaders(),
    body: JSON.stringify({ query, repo_url: normalizeGitHubUrl(repo_url) }),
    signal,
  });
  if (!res.ok) throw new Error(`embed-query failed: ${res.status} ${res.statusText}`);
}

export async function embedRepository(
  repo_url: string,
  onProgress?: (path: string, index: number, total: number) => void,
): Promise<EmbedResult> {
  const res = await fetch(`${CL_API_URL}/embed-repo`, {
    method: "POST",
    headers: apiHeaders(),
    body: JSON.stringify({ repo_url: normalizeGitHubUrl(repo_url) }),
    signal: AbortSignal.timeout(180_000),
  });
  if (!res.ok) throw new Error(`embed-repo failed: ${res.status} ${res.statusText}`);

  const reader = res.body!.getReader();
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
      const event = JSON.parse(line) as { type: string; path?: string; index?: number; total?: number; repo?: string; status?: string; files?: number };
      if (event.type === "file" && onProgress) {
        onProgress(event.path!, event.index!, event.total!);
      } else if (event.type === "done") {
        result = { repo: event.repo!, status: event.status!, files: event.files! };
      }
    }
  }

  if (!result) throw new Error("embed-repo: stream ended without done event");
  return result;
}
