import Anthropic from "@anthropic-ai/sdk";
import { logger } from "../lib/logger";
import { recordUsage } from "../infra/redis";

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

export interface QueryResult {
  filename: string;
  file_path: string;
  file_url: string;
  content: string;
  similarity: number;
  start_line: number;
  end_line: number;
}

export interface Highlight {
  start_line: number;
  end_line: number;
  description: string;
}

export interface RankedResult {
  filename: string;
  file_path: string;
  file_url: string;
  start_line: number;
  end_line: number;
  relevance: string;
  highlights: Highlight[];
}

// ── Step 1: Haiku rerank ──────────────────────────────────────────────────────
// Selects the top N most relevant entries from the full deduped result set.
// Returns only indices — small output, fast and cheap on Haiku.

const selectTool: Anthropic.Tool = {
  name: "select_results",
  description: "Select the indices of the most relevant results for the query.",
  input_schema: {
    type: "object" as const,
    properties: {
      selected: {
        type: "array",
        description: "1-based indices of the top results in order of relevance (most relevant first)",
        items: { type: "integer" },
      },
    },
    required: ["selected"],
  },
};

export async function rerankWithHaiku(
  query: string,
  results: QueryResult[],
  conversationId: string,
  topN = 5,
): Promise<QueryResult[]> {
  if (results.length <= topN) return results;

  const resultsText = results
    .map((r, i) => `[${i + 1}] ${r.filename} lines ${r.start_line}-${r.end_line}\n${r.content}`)
    .join("\n\n---\n\n");

  const response = await anthropic.messages.create({
    model: "claude-haiku-4-5-20251001",
    max_tokens: 256,
    system: "You are a code search result ranker. Given a query and search results, select the most relevant results.",
    tools: [selectTool],
    tool_choice: { type: "tool", name: "select_results" },
    messages: [{ role: "user", content: `Query: ${query}\n\nSearch results:\n\n${resultsText}` }],
  });

  const { input_tokens, output_tokens } = response.usage;
  await recordUsage(conversationId, input_tokens, output_tokens);
  logger.info({ conversationId, input_tokens, output_tokens, total: results.length, query }, "Haiku rerank");

  const toolUse = response.content.find((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
  if (!toolUse) {
    logger.warn({ conversationId }, "Haiku rerank: no tool use, falling back to similarity sort");
    return results.slice(0, topN);
  }

  const { selected } = toolUse.input as { selected: number[] };
  const top = selected
    .filter(i => i >= 1 && i <= results.length)
    .slice(0, topN)
    .map(i => results[i - 1]);

  logger.info({ conversationId, selected: top.map(r => r.filename) }, "Haiku rerank selected");
  return top;
}

// ── Step 2: Sonnet metadata ───────────────────────────────────────────────────
// Generates relevance sentence + highlight line ranges for the pre-selected top N.
// Runs concurrently with Claude's final streaming response.

const metadataTool: Anthropic.Tool = {
  name: "submit_metadata",
  description: "Submit relevance metadata for the provided code sections.",
  input_schema: {
    type: "object" as const,
    properties: {
      results: {
        type: "array",
        items: {
          type: "object",
          properties: {
            filename:   { type: "string" },
            file_path:  { type: "string" },
            file_url:   { type: "string" },
            start_line: { type: "integer" },
            end_line:   { type: "integer" },
            relevance:  { type: "string", description: "One sentence describing what this file does, framed around the query" },
            highlights: {
              type: "array",
              description: "Specific line ranges within this chunk that are most relevant",
              items: {
                type: "object",
                properties: {
                  start_line:  { type: "integer", description: "Absolute start line in the file" },
                  end_line:    { type: "integer", description: "Absolute end line in the file" },
                  description: { type: "string",  description: "One sentence describing what these specific lines do, framed around the query" },
                },
                required: ["start_line", "end_line", "description"],
              },
            },
          },
          required: ["filename", "file_path", "file_url", "start_line", "end_line", "relevance", "highlights"],
        },
      },
    },
    required: ["results"],
  },
};

export async function generateSourceMetadata(
  query: string,
  results: QueryResult[],
  conversationId: string,
): Promise<RankedResult[]> {
  logger.info({ conversationId, query }, "Haiku metadata start");
  const resultsText = results
    .map((r, i) => `[${i + 1}] ${r.filename} (${r.file_path}) url=${r.file_url} lines ${r.start_line}-${r.end_line}\n${r.content}`)
    .join("\n\n---\n\n");

  const response = await anthropic.messages.create({
    model: "claude-haiku-4-5-20251001",
    max_tokens: 4096,
    system:
      "You are a code analyst. Given a query and a small set of pre-selected code sections, " +
      "generate metadata for each: a one-sentence description of what the file does framed around the query, " +
      "and the specific line ranges within each chunk that are most relevant with a one-sentence description " +
      "of what those lines do framed around the query. Use absolute line numbers. Be concise.",
    tools: [metadataTool],
    tool_choice: { type: "tool", name: "submit_metadata" },
    messages: [{ role: "user", content: `Query: ${query}\n\nCode sections:\n\n${resultsText}` }],
  });

  const { input_tokens, output_tokens } = response.usage;
  await recordUsage(conversationId, input_tokens, output_tokens);
  logger.info({ conversationId, input_tokens, output_tokens, query }, "Haiku metadata");

  const toolUse = response.content.find((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
  if (!toolUse) {
    logger.warn({ conversationId }, "Metadata: no tool use, returning bare results");
    return results.map(({ content: _c, similarity: _s, ...r }) => ({ ...r, relevance: "", highlights: [] }));
  }

  const { results: metadata } = toolUse.input as { results: RankedResult[] };

  // Haiku doesn't receive file_url/file_path in the prompt, so merge them from the source results
  const sourceByPath = new Map(results.map(r => [r.file_path, r]));
  const merged = metadata.map(m => {
    const source = sourceByPath.get(m.file_path);
    return source ? { ...m, file_url: source.file_url } : m;
  });

  logger.info({ conversationId, count: merged.length }, "Metadata generated");
  return merged;
}
