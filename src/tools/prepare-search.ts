import Anthropic from "@anthropic-ai/sdk";
import { getCachedToolResult, setCachedToolResult, getPreparedEmbeddings, markRepoPrepared } from "../store/conversation.store";
import { getRepoMeta, setRepoMetaField } from "../store/repo.store";
import {
  checkRepositoryStatus, getRepositoryFileTree, getRepositoryCodeSize,
} from "../clients/code-librarian-client";
import { logger } from "../lib/logger";
import type { AgentJobState, StreamCallbacks } from "../agent/agent";
import { withSpan } from "../lib/tracing";

const FILE_COUNT_LIMIT = 80;
const TOTAL_BYTES_LIMIT = 400 * 1024;

export async function handlePrepareSearch(
  toolUse: Anthropic.ToolUseBlock,
  state: AgentJobState,
  callbacks: StreamCallbacks,
): Promise<Anthropic.ToolResultBlockParam> {

  return withSpan("prepare_search", {}, async (span) => {

    const { enriched_query, repo_url } = toolUse.input as { enriched_query: string; repo_url: string };

    state.enrichedQuery = enriched_query;
    span.setAttributes({ "input.value": JSON.stringify({ enriched_query, repo_url }) });

    callbacks.onProgress("Preparing query…");
    logger.info({ conversationId: state.conversationId, enriched_query }, "prepare_search");

    const ownerRepo = repo_url.match(/github\.com\/([^/]+\/[^/?#]+)/)?.[1] ?? repo_url;
    const fileTreeCacheKey = `get_repository_file_tree:${repo_url}`;

    // Pre-fetch Redis state before kicking off parallel checks
    const [preparedEmbeddings, cachedFileTree, repoMeta] = await Promise.all([
      getPreparedEmbeddings(state.conversationId, ownerRepo),
      getCachedToolResult(state.conversationId, fileTreeCacheKey),
      getRepoMeta(ownerRepo),
    ]);

    if (preparedEmbeddings !== null && cachedFileTree !== null) {
      logger.info({ conversationId: state.conversationId, ownerRepo }, "prepare_search (already done)");
      const result = JSON.stringify({ files: JSON.parse(cachedFileTree), distinct_embedded_file_count: preparedEmbeddings });
      span.setAttribute("output.value", result);
      return { type: "tool_result" as const, tool_use_id: toolUse.id, content: [{ type: "text" as const, text: result, cache_control: { type: "ephemeral" as const } }] };
    }

    const controller = new AbortController();
    const { signal } = controller;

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

      logger.info({ conversationId: state.conversationId, ownerRepo, distinct_embedded_file_count: dbStatus.distinct_embedded_file_count, file_count: fileCount }, "Repo status");

      if (fileCount! > FILE_COUNT_LIMIT) {
        const err = new Error(`Repository has ${fileCount} files, exceeding the limit of ${FILE_COUNT_LIMIT}`);
        controller.abort(err);
        throw err;
      }
      return { fileTreeJson: fileTreeJson!, distinct_embedded_file_count: dbStatus.distinct_embedded_file_count };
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
        const err = new Error(`Repository is ${(totalBytes / 1024).toFixed(0)} KB, exceeding the limit of ${TOTAL_BYTES_LIMIT / 1024} KB`);
        controller.abort(err);
        throw err;
      }
    };

    let fileTreeJson: string;
    let distinct_embedded_file_count: number;
    try {
      [{ fileTreeJson, distinct_embedded_file_count }] = await Promise.all([checkFileCount(), checkCodeSize()]);
    } catch (err) {
      const reason = signal.aborted && signal.reason instanceof Error
        ? signal.reason.message
        : err instanceof Error ? err.message : String(err);
      logger.warn({ conversationId: state.conversationId, ownerRepo, reason }, "prepare_search aborted");
      return { type: "tool_result" as const, tool_use_id: toolUse.id, content: JSON.stringify({ error: reason }), is_error: true };
    }

    await markRepoPrepared(state.conversationId, ownerRepo, distinct_embedded_file_count);
    const result = JSON.stringify({ files: JSON.parse(fileTreeJson), distinct_embedded_file_count });
    span.setAttribute("output.value", result);
    return { type: "tool_result" as const, tool_use_id: toolUse.id, content: [{ type: "text" as const, text: result, cache_control: { type: "ephemeral" as const } }] };
  });
}
