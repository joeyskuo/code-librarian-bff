import Anthropic from "@anthropic-ai/sdk";
import { trace, SpanStatusCode } from "@opentelemetry/api";
import {
  getCachedToolResult, setCachedToolResult,
  getRepoMeta, setRepoMetaField, getPreparedEmbeddings, markRepoPrepared,
} from "../infra/redis";
import {
  checkRepositoryStatus, getRepositoryFileTree, getRepositoryCodeSize,
} from "../clients/code-librarian-client";
import { logger } from "../lib/logger";
import type { AgentState, ToolCallbacks } from "./index";

const FILE_COUNT_LIMIT = 80;
const TOTAL_BYTES_LIMIT = 400 * 1024;

const tracer = trace.getTracer("code-librarian-bff");

export async function handlePrepareSearch(
  toolUse: Anthropic.ToolUseBlock,
  state: AgentState,
  callbacks: ToolCallbacks,
): Promise<Anthropic.ToolResultBlockParam> {
  return tracer.startActiveSpan("prepare_search", async (span) => {
    try {
      const { enriched_query, repo_url } = toolUse.input as { enriched_query: string; repo_url: string };
      state.enrichedQuery = enriched_query;
      span.setAttributes({ "input.value": JSON.stringify({ enriched_query, repo_url }) });
      callbacks.onStatus("Preparing query…");
      logger.info({ conversationId: callbacks.conversationId, enriched_query }, "prepare_search");

      const ownerRepo = repo_url.match(/github\.com\/([^/]+\/[^/?#]+)/)?.[1] ?? repo_url;
      const fileTreeCacheKey = `get_repository_file_tree:${repo_url}`;

      // Pre-fetch Redis state before kicking off parallel checks
      const [preparedEmbeddings, cachedFileTree, repoMeta] = await Promise.all([
        getPreparedEmbeddings(callbacks.conversationId, ownerRepo),
        getCachedToolResult(callbacks.conversationId, fileTreeCacheKey),
        getRepoMeta(ownerRepo),
      ]);

      if (preparedEmbeddings !== null && cachedFileTree !== null) {
        logger.info({ conversationId: callbacks.conversationId, ownerRepo }, "prepare_search (already done)");
        const result = JSON.stringify({ files: JSON.parse(cachedFileTree), distinct_embedded_file_count: preparedEmbeddings });
        span.setAttribute("output.value", result);
        return { type: "tool_result" as const, tool_use_id: toolUse.id, content: [{ type: "text" as const, text: result, cache_control: { type: "ephemeral" as const } }] };
      }

      const controller = new AbortController();
      const { signal } = controller;

      // Check 1: DB distinct embedded file count vs file_count; abort if file count exceeds limit
      const check1 = async (): Promise<{ fileTreeJson: string; distinct_embedded_file_count: number }> => {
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
            setCachedToolResult(callbacks.conversationId, fileTreeCacheKey, fileTreeJson),
            setRepoMetaField(ownerRepo, "file_count", fileCount),
          ]);
        }

        logger.info({ conversationId: callbacks.conversationId, ownerRepo, distinct_embedded_file_count: dbStatus.distinct_embedded_file_count, file_count: fileCount }, "Repo status");

        if (fileCount! > FILE_COUNT_LIMIT) {
          const err = new Error(`Repository has ${fileCount} files, exceeding the limit of ${FILE_COUNT_LIMIT}`);
          controller.abort(err);
          throw err;
        }
        return { fileTreeJson: fileTreeJson!, distinct_embedded_file_count: dbStatus.distinct_embedded_file_count };
      };

      // Check 2: total bytes; abort if code size exceeds limit
      const check2 = async (): Promise<void> => {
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
        [{ fileTreeJson, distinct_embedded_file_count }] = await Promise.all([check1(), check2()]);
      } catch (err) {
        const reason = signal.aborted && signal.reason instanceof Error
          ? signal.reason.message
          : err instanceof Error ? err.message : String(err);
        logger.warn({ conversationId: callbacks.conversationId, ownerRepo, reason }, "prepare_search aborted");
        return { type: "tool_result" as const, tool_use_id: toolUse.id, content: JSON.stringify({ error: reason }), is_error: true };
      }

      await markRepoPrepared(callbacks.conversationId, ownerRepo, distinct_embedded_file_count);
      const result = JSON.stringify({ files: JSON.parse(fileTreeJson), distinct_embedded_file_count });
      span.setAttribute("output.value", result);
      return { type: "tool_result" as const, tool_use_id: toolUse.id, content: [{ type: "text" as const, text: result, cache_control: { type: "ephemeral" as const } }] };
    } catch (err) {
      span.recordException(err as Error);
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw err;
    } finally {
      span.end();
    }
  });
}
