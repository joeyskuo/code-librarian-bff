import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";

import { config } from "../config";
import { logger } from "../lib/logger";
import { recordUsage } from "../store/budget.store";

const anthropic = new Anthropic({ apiKey: config.ANTHROPIC_API_KEY });

export const QueryResultSchema = z.object({
  filename: z.string(),
  file_path: z.string(),
  file_url: z.string(),
  content: z.string(),
  similarity: z.number(),
  start_line: z.number().int().nullable(),
  end_line: z.number().int().nullable(),
});

export const HighlightSchema = z.object({
  start_line: z.number().int(),
  end_line: z.number().int(),
  description: z.string(),
});

export const RankedResultSchema = z.object({
  filename: z.string(),
  file_path: z.string(),
  file_url: z.string(),
  start_line: z.number().int(),
  end_line: z.number().int(),
  relevance: z.string(),
  highlights: z.array(HighlightSchema),
});

export type QueryResult = z.infer<typeof QueryResultSchema>;
export type Highlight = z.infer<typeof HighlightSchema>;
export type RankedResult = z.infer<typeof RankedResultSchema>;

function formatRange(start: number | null, end: number | null): string {
  if (start === null || end === null) return "(line range unknown)";
  return `lines ${start}-${end}`;
}

// ── Step 1: Haiku rerank ──────────────────────────────────────────────────────
// Selects the top N most relevant entries from the full deduped result set.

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

const SelectedOutputSchema = z.object({
  selected: z.array(z.number().int().positive()),
});

const AnnotationsOutputSchema = z.object({
  results: z.array(RankedResultSchema),
});

export async function rerankWithHaiku(
  query: string,
  results: QueryResult[],
  conversationId: string,
  topN = 5,
): Promise<QueryResult[]> {
  if (results.length <= topN) return results;

  const resultsText = results
    .map((r, i) => `[${i + 1}] ${r.filename} ${formatRange(r.start_line, r.end_line)}\n${r.content}`)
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

  const parsed = SelectedOutputSchema.safeParse(toolUse.input);
  if (!parsed.success) {
    logger.warn({ conversationId, issues: parsed.error.issues }, "Haiku rerank: invalid tool output, falling back");
    return results.slice(0, topN);
  }
  const top: QueryResult[] = [];
  for (const index of parsed.data.selected) {
    if (top.length >= topN) break;
    const entry = results[index - 1];
    if (entry) top.push(entry);
  }

  logger.info({ conversationId, selected: top.map((r) => r.filename) }, "Haiku rerank selected");
  return top;
}

// ── Step 2: Haiku annotations ───────────────────────────────────────────────────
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
            filename: { type: "string" },
            file_path: { type: "string" },
            file_url: { type: "string" },
            start_line: { type: "integer" },
            end_line: { type: "integer" },
            relevance: {
              type: "string",
              description: "One sentence describing what this file does, framed around the query",
            },
            highlights: {
              type: "array",
              description: "Specific line ranges within this chunk that are most relevant",
              items: {
                type: "object",
                properties: {
                  start_line: { type: "integer", description: "Absolute start line in the file" },
                  end_line: { type: "integer", description: "Absolute end line in the file" },
                  description: {
                    type: "string",
                    description: "One sentence describing what these specific lines do, framed around the query",
                  },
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

export async function generateAnnotations(
  query: string,
  results: QueryResult[],
  conversationId: string,
): Promise<RankedResult[]> {
  logger.info({ conversationId, query }, "Haiku annotations start");
  const resultsText = results
    .map(
      (r, i) =>
        `[${i + 1}] ${r.filename} (${r.file_path}) url=${r.file_url} ${formatRange(r.start_line, r.end_line)}\n${r.content}`,
    )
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
  logger.info({ conversationId, input_tokens, output_tokens, query }, "Haiku annotations");

  const toolUse = response.content.find((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
  if (!toolUse) {
    logger.warn({ conversationId }, "Metadata (Annotations): no tool use, returning bare results");
    return results.map(({ content: _c, similarity: _s, start_line, end_line, ...r }) => ({
      ...r,
      start_line: start_line ?? 0,
      end_line: end_line ?? 0,
      relevance: "",
      highlights: [],
    }));
  }

  const parsed = AnnotationsOutputSchema.safeParse(toolUse.input);
  if (!parsed.success) {
    logger.warn({ conversationId, issues: parsed.error.issues }, "Haiku annotations: invalid tool output");
    return results.map(({ content: _c, similarity: _s, start_line, end_line, ...r }) => ({
      ...r,
      start_line: start_line ?? 0,
      end_line: end_line ?? 0,
      relevance: "",
      highlights: [],
    }));
  }

  // Haiku doesn't receive file_url/file_path in the prompt, so merge them from the source results
  const sourceByPath = new Map(results.map((r) => [r.file_path, r]));
  const merged = parsed.data.results.map((a) => {
    const source = sourceByPath.get(a.file_path);
    return source ? { ...a, file_url: source.file_url } : a;
  });

  logger.info({ conversationId, count: merged.length }, "Annotations generated");
  return merged;
}
