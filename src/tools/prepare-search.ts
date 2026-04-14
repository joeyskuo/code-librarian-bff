import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";

import type { AgentJobState, StreamCallbacks } from "../agent/agent";
import { checkRepositoryStatus, getRepositoryFileTree, getRepositoryCodeSize } from "../clients/code-librarian-client";
import { logger } from "../lib/logger";
import { withSpan } from "../lib/tracing";
import { getRepoEmbeddingCount, setRepoEmbeddingCount, getRepoMeta, setRepoMetaField } from "../store/repo.store";
import { getCachedToolResult, setCachedToolResult } from "../store/tool.store";

const FILE_COUNT_LIMIT = 80;
const TOTAL_BYTES_LIMIT = 400 * 1024;

const PrepareSearchInputSchema = z.object({
  enriched_query: z.string().trim().min(1),
  repo_url: z.string().trim().min(1),
});

export async function handlePrepareSearch(
  toolUse: Anthropic.ToolUseBlock,
  state: AgentJobState,
  callbacks: StreamCallbacks,
): Promise<Anthropic.ToolResultBlockParam> {
  return withSpan("prepare_search", {}, async (span) => {
    const parsed = PrepareSearchInputSchema.safeParse(toolUse.input);
    if (!parsed.success) {
      return {
        type: "tool_result" as const,
        tool_use_id: toolUse.id,
        content: JSON.stringify({ error: "enriched_query and repo_url are required" }),
        is_error: true,
      };
    }
    const { enriched_query, repo_url } = parsed.data;

    const ownerRepoMatch = /github\.com\/([^/]+\/[^/?#]+)/.exec(repo_url);
    const ownerRepo = ownerRepoMatch?.[1];
    if (!ownerRepo) {
      return {
        type: "tool_result" as const,
        tool_use_id: toolUse.id,
        content: JSON.stringify({ error: "repo_url must be a valid GitHub repository URL" }),
        is_error: true,
      };
    }

    state.enrichedQuery = enriched_query;
    span.setAttributes({ "input.value": JSON.stringify({ enriched_query, repo_url }) });

    callbacks.onProgress("Preparing query\u2026");
    logger.info({ conversationId: state.conversationId, enriched_query }, "prepare_search");

    const fileTreeCacheKey = `get_repository_file_tree:${repo_url}`;

    // Pre-fetch Redis state before kicking off parallel checks
    const [embeddedFileCount, cachedFileTree, repoMeta] = await Promise.all([
      getRepoEmbeddingCount(state.conversationId, ownerRepo),
      getCachedToolResult(state.conversationId, fileTreeCacheKey),
      getRepoMeta(ownerRepo),
    ]);

    if (embeddedFileCount !== null && cachedFileTree !== null) {
      logger.info({ conversationId: state.conversationId, ownerRepo }, "prepare_search (already done)");
      const result = `{"files":${cachedFileTree},"distinct_embedded_file_count":${embeddedFileCount}}`;
      span.setAttribute("output.value", result);
      return {
        type: "tool_result" as const,
        tool_use_id: toolUse.id,
        content: [{ type: "text" as const, text: result, cache_control: { type: "ephemeral" as const } }],
      };
    }

    const TIMEOUT_MS = 30_000;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(TIMEOUT_MS)]);

    // Fetch repo status and file tree; abort if file count exceeds limit
    const checkFileCount = async (): Promise<{ fileTreeJson: string; distinct_embedded_file_count: number }> => {
      let fileTreeJson = cachedFileTree;
      let fileCount = repoMeta.file_count;

      const [dbStatus, fileTree] = await Promise.all([
        checkRepositoryStatus(repo_url, signal),
        fileTreeJson === null || fileCount === undefined
          ? getRepositoryFileTree(repo_url, signal)
          : Promise.resolve(null),
      ]);

      if (fileTree !== null) {
        fileCount = fileTree.files.length;
        fileTreeJson = JSON.stringify(fileTree.files);
        await Promise.all([
          setCachedToolResult(state.conversationId, fileTreeCacheKey, fileTreeJson),
          setRepoMetaField(ownerRepo, "file_count", fileCount),
        ]);
      }

      if (fileTreeJson === null || fileCount === undefined) {
        throw new Error("Failed to resolve file tree or file count");
      }

      logger.info(
        {
          conversationId: state.conversationId,
          ownerRepo,
          distinct_embedded_file_count: dbStatus.distinct_embedded_file_count,
          file_count: fileCount,
        },
        "Repo status",
      );

      if (fileCount > FILE_COUNT_LIMIT) {
        const err = new Error(`Repository has ${fileCount} files, exceeding the limit of ${FILE_COUNT_LIMIT}`);
        controller.abort(err);
        throw err;
      }
      return { fileTreeJson, distinct_embedded_file_count: dbStatus.distinct_embedded_file_count };
    };

    // Fetch total code size; abort if it exceeds limit
    const checkCodeSize = async (): Promise<void> => {
      let totalBytes = repoMeta.total_bytes;

      if (totalBytes === undefined) {
        const codeSize = await getRepositoryCodeSize(repo_url, signal);
        totalBytes = codeSize.total_bytes;
        await setRepoMetaField(ownerRepo, "total_bytes", totalBytes);
      }

      if (totalBytes > TOTAL_BYTES_LIMIT) {
        const err = new Error(
          `Repository is ${(totalBytes / 1024).toFixed(0)} KB, exceeding the limit of ${TOTAL_BYTES_LIMIT / 1024} KB`,
        );
        controller.abort(err);
        throw err;
      }
    };

    let fileTreeJson: string;
    let distinct_embedded_file_count: number;
    try {
      [{ fileTreeJson, distinct_embedded_file_count }] = await Promise.all([checkFileCount(), checkCodeSize()]);
    } catch (err) {
      let reason: string;
      if (err instanceof DOMException && err.name === "TimeoutError") {
        reason = `prepare_search timed out after ${TIMEOUT_MS / 1000}s`;
      } else if (signal.aborted && signal.reason instanceof Error) {
        reason = signal.reason.message;
      } else {
        reason = err instanceof Error ? err.message : String(err);
      }
      logger.warn({ conversationId: state.conversationId, ownerRepo, reason }, "prepare_search failed");
      return {
        type: "tool_result" as const,
        tool_use_id: toolUse.id,
        content: JSON.stringify({ error: reason }),
        is_error: true,
      };
    }

    await setRepoEmbeddingCount(state.conversationId, ownerRepo, distinct_embedded_file_count);
    const result = `{"files":${fileTreeJson},"distinct_embedded_file_count":${distinct_embedded_file_count}}`;
    span.setAttribute("output.value", result);
    return {
      type: "tool_result" as const,
      tool_use_id: toolUse.id,
      content: [{ type: "text" as const, text: result, cache_control: { type: "ephemeral" as const } }],
    };
  });
}
