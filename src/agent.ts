import Anthropic from "@anthropic-ai/sdk";
import { SYSTEM_PROMPT } from "./prompts/system-prompt";
import { getMessages, setMessages, isOverBudget, isConversationOverBudget, recordUsage, isEmbedOverBudget, getCachedToolResult, setCachedToolResult, getRepoMeta, setRepoMetaField, isRepoPrepared, markRepoPrepared } from "./redis";
import { QueryResult, RankedResult, rerankWithHaiku, generateSourceMetadata } from "./rerank";
import {
  queryRepositoryCode,
  checkRepositoryStatus,
  getRepositoryFileTree,
  getRepositoryCodeSize,
  embedRepository,
} from "./code-librarian-client";
import { logger } from "./logger";

const MAX_TURNS = 10;
const FILE_COUNT_LIMIT = 80;
const TOTAL_BYTES_LIMIT = 400 * 1024;

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const finalizeResponseTool: Anthropic.Tool = {
  name: "finalize_response",
  description:
    "Call this after all searches are complete. Triggers ranking of all collected results and returns " +
    "the most relevant code sections. You must call this before writing your answer — do not respond to " +
    "the user until you have received the ranked results from this tool.",
  input_schema: {
    type: "object" as const,
    properties: {},
    required: [],
  },
};

const prepareSearchTool: Anthropic.Tool = {
  name: "prepare_search",
  description:
    "Call this once before issuing any queries. Provide an enriched query derived from the user's question " +
    "and the repository URL. Returns the repository file tree to help you form targeted queries. " +
    "The enriched query is recorded as the ground truth for final relevance ranking across all search results.",
  input_schema: {
    type: "object" as const,
    properties: {
      enriched_query: {
        type: "string",
        description:
          "A query grounded in the user's exact question but expanded to include closely related technical terms, " +
          "synonyms, architectural concepts, and domain vocabulary that a high-quality answer would draw on. " +
          "Capture the full intent of the question — not just the surface words — so the final ranked results " +
          "are maximally relevant to what the user actually needs.",
      },
      repo_url: {
        type: "string",
        description: "The GitHub repository URL being searched (e.g. https://github.com/owner/repo)",
      },
    },
    required: ["enriched_query", "repo_url"],
  },
};

const staticTools: Anthropic.Tool[] = [
  {
    name: "query_repository_code",
    description:
      "Search the codebase to find code relevant to answering a question about a repository.\n\n" +
      "Use this to retrieve context from the codebase when answering questions about how something works, " +
      "where logic lives, what a piece of code does, or what technologies and frameworks are used. " +
      "Query with natural language describing what you're trying to understand.\n\n" +
      "repo_url must be a GitHub repository URL (e.g. https://github.com/owner/repo).\n\n" +
      "Returns a list of matches, each with: filename, file_path, file_url, content, similarity (0-1), start_line, end_line.",
    input_schema: {
      type: "object" as const,
      properties: {
        query: { type: "string" },
        repo_url: { type: "string" },
      },
      required: ["query", "repo_url"],
    },
  },
  {
    name: "check_repository_status",
    description:
      "Check if a repository has embeddings, so that it is able to be queried.\n\n" +
      "Use this before querying a repository to confirm it has been embedded. " +
      "If embeddings is 0, the repository must be embedded first using embed_repository.\n\n" +
      "repo_url must be a GitHub repository URL (e.g. https://github.com/owner/repo).\n\n" +
      "Returns: repo (str), embeddings (int).",
    input_schema: {
      type: "object" as const,
      properties: {
        repo_url: { type: "string" },
      },
      required: ["repo_url"],
    },
  },
  {
    name: "embed_repository",
    description:
      "Embed a GitHub repository so it can be queried.\n\n" +
      "Initiates the embedding process for all code files in the repository. " +
      "Run this if check_repository_status shows 0 embeddings.\n\n" +
      "repo_url must be a GitHub repository URL (e.g. https://github.com/owner/repo).\n\n" +
      "Returns: repo (str), status (str), files (int).",
    input_schema: {
      type: "object" as const,
      properties: {
        repo_url: { type: "string" },
      },
      required: ["repo_url"],
    },
  },
  {
    name: "get_repository_code_size",
    description:
      "Get the code size of a repository: file count and total bytes.\n\n" +
      "Use this only if check_repository_status shows 0 embeddings and you need to decide whether " +
      "to proceed with embedding — e.g. if the repo has too many files or exceeds an allowed file size total.\n\n" +
      "repo_url must be a GitHub repository URL (e.g. https://github.com/owner/repo).\n\n" +
      "Returns: repo (str), file_count (int), total_bytes (int).",
    input_schema: {
      type: "object" as const,
      properties: {
        repo_url: { type: "string" },
      },
      required: ["repo_url"],
    },
  },
  prepareSearchTool,
  finalizeResponseTool,
];

function deduplicateResults(results: QueryResult[]): QueryResult[] {
  const seen = new Set<string>();
  return results.filter(r => {
    const key = `${r.file_path}:${r.start_line}:${r.end_line}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function mergeByFile(results: RankedResult[]): RankedResult[] {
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

// Code sections passed to Claude as the finalize_response tool result.
// Includes full code content since query result messages are stripped before the final turn.
// The enriched query and answer instruction are injected as a separate text block alongside
// the tool result in the final user message — keeping data and instructions separate.
function buildFinalContext(results: QueryResult[]): Array<{ type: "text"; text: string }> {
  return results.map(r => ({ type: "text" as const, text: `### ${r.filename}\n${r.content}` }));
}

export const BUDGET_EXCEEDED_MESSAGE =
  "I'm sorry, the weekly usage limit has been reached. Please try again on Monday.";

export async function runAgentStream(
  prompt: string,
  conversationId: string,
  onDelta: (text: string) => void,
  onStatus: (text: string) => void,
  onSources: (originalPrompt: string, query: string, results: RankedResult[]) => void,
  onSourcesPending: () => void = () => {},
): Promise<void> {
  if (await isOverBudget()) {
    logger.warn({ conversationId }, "Claude budget exceeded");
    onDelta(BUDGET_EXCEEDED_MESSAGE);
    return;
  }

  if (await isConversationOverBudget(conversationId)) {
    logger.warn({ conversationId }, "Conversation budget exceeded");
    onDelta("I'm sorry, this conversation has reached its usage limit. Please start a new conversation.");
    return;
  }

  const messages = await getMessages(conversationId);
  messages.push({ role: "user", content: prompt });

  let enrichedQuery: string | undefined;
  const allQueryResults: QueryResult[] = [];
  const queryToolUseIds = new Set<string>();
  let inFinalPhase = false;
  let hasReranked = false;
  let metadataPromise: Promise<void> | null = null;

  let turns = 0;

  while (turns < MAX_TURNS) {
    const stream = anthropic.messages.stream({
      model: "claude-sonnet-4-6",
      max_tokens: 8096,
      system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
      tools: staticTools,
      // On the final turn, prevent Claude from calling tools while keeping the tools
      // array in the request so the cache key stays consistent with earlier turns.
      ...(inFinalPhase ? { tool_choice: { type: "none" as const } } : {}),
      messages,
    });

    // Buffer text; stream live only in the final phase so Claude's intermediate
    // reasoning/tool-calling turns are not sent to the client prematurely.
    const GENERATING_STATUSES = [
      "Reading through the code…",
      "Following the data flow…",
      "Putting it together…",
      "Nearly done…",
    ];

    let turnText = "";
    let firstToken = true;
    let statusInterval: ReturnType<typeof setInterval> | null = null;
    stream.on("text", text => {
      if (inFinalPhase && firstToken) {
        firstToken = false;
        if (statusInterval) { clearInterval(statusInterval); statusInterval = null; }
        logger.info({ conversationId }, "Claude TTFT");
      }
      turnText += text;
      if (inFinalPhase) onDelta(text);
    });

    if (inFinalPhase) {
      logger.info({ conversationId }, "Claude final response start");
      let statusIndex = 0;
      onStatus(GENERATING_STATUSES[statusIndex]);
      statusInterval = setInterval(() => {
        if (statusIndex < GENERATING_STATUSES.length - 1) {
          statusIndex++;
          onStatus(GENERATING_STATUSES[statusIndex]);
        }
      }, 5000);
      // DEBUG: uncomment to dump the full message payload sent to Claude for its final response.
      // fs.writeFileSync(`claude-payload.json`, JSON.stringify(messages, null, 2));
    }

    // In the final phase, await Claude and metadata generation in parallel.
    // Metadata was kicked off during finalize_response tool handling; using
    // Promise.all here ensures Node.js schedules both concurrently rather
    // than sequencing them if the Anthropic API queues concurrent Sonnet calls.
    const [response] = await Promise.all([
      stream.finalMessage().finally(() => { if (statusInterval) { clearInterval(statusInterval); statusInterval = null; } }),
      inFinalPhase && metadataPromise ? metadataPromise.then(() => null) : Promise.resolve(null),
    ]);
    if (inFinalPhase && metadataPromise) metadataPromise = null;

    // After the final response, set a cache breakpoint so follow-up turns read
    // the full conversation (including Claude's answer) from cache.
    if (inFinalPhase) {
      const content = response.content.map((block, i) => {
        if (i === response.content.length - 1 && block.type === "text") {
          return { type: "text" as const, text: block.text, cache_control: { type: "ephemeral" as const } };
        }
        return block;
      }) as Anthropic.ContentBlockParam[];
      messages.push({ role: "assistant", content });
    } else {
      messages.push({ role: "assistant", content: response.content });
    }
    const { input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens } = response.usage;
    await recordUsage(conversationId, input_tokens, output_tokens, cache_creation_input_tokens ?? 0, cache_read_input_tokens ?? 0);
    logger.info({ conversationId, turn: turns + 1, input_tokens, output_tokens, cache_read: cache_read_input_tokens ?? 0, cache_write: cache_creation_input_tokens ?? 0, stop_reason: response.stop_reason }, "Claude response");
    turns++;

    if (response.stop_reason === "end_turn") {
      // Fallback: Claude ended without calling finalize_response but had query results.
      // Rerank and inject, then loop for one final response turn.
      if (!hasReranked && allQueryResults.length > 0) {
        hasReranked = true;
        messages.pop();
        messages.push({ role: "assistant", content: [{ type: "text", text: "Searches complete." }] });
        const query = enrichedQuery ?? prompt;
        const deduped = deduplicateResults(allQueryResults);
        logger.warn({ conversationId, total: deduped.length, query }, "finalize_response not called — falling back");
        onStatus("Reranking…");
        const top = await rerankWithHaiku(query, deduped, conversationId);

        onSourcesPending();
        metadataPromise = generateSourceMetadata(query, top, conversationId)
          .then(metadata => { onSources(prompt, query, mergeByFile(metadata)); })
          .catch(err => { logger.warn({ conversationId, err: String(err) }, "Fallback metadata failed"); });

        messages.push({ role: "user", content: [
          ...buildFinalContext(top),
          { type: "text", text: `Query: "${query}"\n\nAnswer the user's question based on the code above.` },
        ] });
        inFinalPhase = true;
        onStatus("Generating response…");
      } else {
        if (!inFinalPhase && turnText) onDelta(turnText);
        break;
      }
      continue;
    }

    if (response.stop_reason === "tool_use") {
      const toolUseBlocks = response.content.filter(
        (b): b is Anthropic.ToolUseBlock => b.type === "tool_use",
      );

      const toolResults: Anthropic.ToolResultBlockParam[] = await Promise.all(
        toolUseBlocks.map(async (toolUse) => {
          // Embed budget gate
          if (toolUse.name === "embed_repository" && await isEmbedOverBudget()) {
            logger.warn({ conversationId }, "Embed budget exceeded");
            return {
              type: "tool_result" as const,
              tool_use_id: toolUse.id,
              content: JSON.stringify({ error: "Weekly embedding budget exceeded. Please try again on Monday." }),
            };
          }

          // Synthetic prepare_search — validate repo limits and return file tree.
          // Two checks run in parallel with a shared AbortController so either can
          // cancel the other's in-flight requests as soon as a limit is exceeded.
          if (toolUse.name === "prepare_search") {
            const { enriched_query, repo_url } = toolUse.input as { enriched_query: string; repo_url: string };
            enrichedQuery = enriched_query;
            onStatus("Preparing query…");
            logger.info({ conversationId, enriched_query }, "prepare_search");

            const ownerRepo = repo_url.match(/github\.com\/([^/]+\/[^/?#]+)/)?.[1] ?? repo_url;
            const fileTreeCacheKey = `get_repository_file_tree:${repo_url}`;

            // Pre-fetch Redis state before kicking off parallel checks
            const [prepared, cachedFileTree, repoMeta] = await Promise.all([
              isRepoPrepared(conversationId, ownerRepo),
              getCachedToolResult(conversationId, fileTreeCacheKey),
              getRepoMeta(ownerRepo),
            ]);

            if (prepared && cachedFileTree !== null) {
              logger.info({ conversationId, ownerRepo }, "prepare_search (already done)");
              return { type: "tool_result" as const, tool_use_id: toolUse.id, content: [{ type: "text", text: cachedFileTree, cache_control: { type: "ephemeral" } }] };
            }

            const controller = new AbortController();
            const { signal } = controller;

            // Check 1: DB embedding count vs file_count; abort if file count exceeds limit
            const check1 = async (): Promise<string> => {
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
                  setCachedToolResult(conversationId, fileTreeCacheKey, fileTreeJson),
                  setRepoMetaField(ownerRepo, "file_count", fileCount),
                ]);
              }

              logger.info({ conversationId, ownerRepo, embeddings: dbStatus.embeddings, file_count: fileCount }, "Repo status");

              if (fileCount! > FILE_COUNT_LIMIT) {
                const err = new Error(`Repository has ${fileCount} files, exceeding the limit of ${FILE_COUNT_LIMIT}`);
                controller.abort(err);
                throw err;
              }
              return fileTreeJson!;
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
            try {
              [fileTreeJson] = await Promise.all([check1(), check2()]);
            } catch (err) {
              const reason = signal.aborted && signal.reason instanceof Error
                ? signal.reason.message
                : err instanceof Error ? err.message : String(err);
              logger.warn({ conversationId, ownerRepo, reason }, "prepare_search aborted");
              return { type: "tool_result" as const, tool_use_id: toolUse.id, content: JSON.stringify({ error: reason }), is_error: true };
            }

            await markRepoPrepared(conversationId, ownerRepo);
            return { type: "tool_result" as const, tool_use_id: toolUse.id, content: [{ type: "text", text: fileTreeJson, cache_control: { type: "ephemeral" } }] };
          }

          // finalize_response: select top results (sync), fire metadata generation in
          // background (parallel with Claude's streaming response), return brief file
          // list to Claude immediately so it can start answering without waiting.
          if (toolUse.name === "finalize_response" && !hasReranked) {
            hasReranked = true;
            const query = enrichedQuery ?? prompt;
            const deduped = deduplicateResults(allQueryResults);

            // Strip query result content from message history — already accumulated
            // into allQueryResults, no longer needed in context for Claude's final turn.
            for (const msg of messages) {
              if (msg.role === "user" && Array.isArray(msg.content)) {
                for (const block of msg.content as Anthropic.ToolResultBlockParam[]) {
                  if (block.type === "tool_result" && queryToolUseIds.has(block.tool_use_id)) {
                    block.content = "";
                  }
                }
              }
            }
            logger.info({ conversationId, total: allQueryResults.length, deduped: deduped.length, query }, "Reranking with Haiku");

            onStatus("Reranking…");
            const top = await rerankWithHaiku(query, deduped, conversationId);

            // Fire Sonnet metadata concurrently with Claude's final response
            onSourcesPending();
            metadataPromise = generateSourceMetadata(query, top, conversationId)
              .then(metadata => { onSources(prompt, query, mergeByFile(metadata)); })
              .catch(err => { logger.warn({ conversationId, err: String(err) }, "Metadata generation failed"); });

            inFinalPhase = true;
            onStatus("Generating response…");
            return {
              type: "tool_result" as const,
              tool_use_id: toolUse.id,
              content: buildFinalContext(top),
            };
          }

          // Direct API tool dispatch
          if (toolUse.name === "query_repository_code") {
            const { query: q, repo_url } = toolUse.input as { query: string; repo_url: string };
            const preview = q.length > 40 ? q.slice(0, 40) + "…" : q;
            onStatus(`Querying for "${preview}"`);
            logger.info({ conversationId, tool: toolUse.name }, "Tool call");
            const queryResults = await queryRepositoryCode(q, repo_url);
            queryToolUseIds.add(toolUse.id);
            allQueryResults.push(...queryResults);
            return { type: "tool_result" as const, tool_use_id: toolUse.id, content: JSON.stringify(queryResults) };
          }

          if (toolUse.name === "check_repository_status") {
            const { repo_url } = toolUse.input as { repo_url: string };
            const cacheKey = `check_repository_status:${repo_url}`;
            const cached = await getCachedToolResult(conversationId, cacheKey);
            if (cached !== null) {
              logger.info({ conversationId, tool: toolUse.name }, "Tool call (cached)");
              return { type: "tool_result" as const, tool_use_id: toolUse.id, content: cached };
            }
            onStatus("Checking repository…");
            logger.info({ conversationId, tool: toolUse.name }, "Tool call");
            const statusResult = await checkRepositoryStatus(repo_url);
            const content = JSON.stringify(statusResult);
            await setCachedToolResult(conversationId, cacheKey, content);
            return { type: "tool_result" as const, tool_use_id: toolUse.id, content };
          }

          if (toolUse.name === "embed_repository") {
            onStatus("Indexing repository…");
            logger.info({ conversationId, tool: toolUse.name }, "Tool call");
            const { repo_url } = toolUse.input as { repo_url: string };
            const embedResult = await embedRepository(repo_url, (path, index, total) => {
              const filename = path.split("/").pop() || path;
              onStatus(`Embedding ${filename}… (${index}/${total})`);
            });
            return { type: "tool_result" as const, tool_use_id: toolUse.id, content: JSON.stringify(embedResult) };
          }

          if (toolUse.name === "get_repository_code_size") {
            onStatus("Thinking…");
            logger.info({ conversationId, tool: toolUse.name }, "Tool call");
            const { repo_url } = toolUse.input as { repo_url: string };
            const sizeResult = await getRepositoryCodeSize(repo_url);
            return { type: "tool_result" as const, tool_use_id: toolUse.id, content: JSON.stringify(sizeResult) };
          }

          logger.warn({ conversationId, tool: toolUse.name }, "Unknown tool");
          return { type: "tool_result" as const, tool_use_id: toolUse.id, content: JSON.stringify({ error: `Unknown tool: ${toolUse.name}` }) };
        }),
      );

      // In the final phase, append the enriched query + instruction as a text block
      // alongside the tool results so data and instructions stay separate.
      const finalContent: Anthropic.MessageParam["content"] = inFinalPhase
        ? [...toolResults, { type: "text", text: `Query: "${enrichedQuery ?? prompt}"\n\nAnswer the user's question based on the code above.` }]
        : toolResults;
      messages.push({ role: "user", content: finalContent });
    }
  }

  if (metadataPromise) await metadataPromise;
  await setMessages(conversationId, messages);
}
