import Anthropic from "@anthropic-ai/sdk";
import { logger } from "./logger";
import { recordUsage } from "./redis";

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

// Sync — sort by similarity descending, take top N unique files.
// Cross-query similarity scores are imperfect but a good free heuristic.
export function selectTopResults(results: QueryResult[], topN = 5): QueryResult[] {
  const sorted = [...results].sort((a, b) => b.similarity - a.similarity);
  const seenFiles = new Set<string>();
  const selected: QueryResult[] = [];
  for (const r of sorted) {
    if (selected.length >= topN) break;
    if (!seenFiles.has(r.file_path)) {
      seenFiles.add(r.file_path);
      selected.push(r);
    }
  }
  return selected;
}

// Haiku call — generates relevance sentence + highlight line ranges for each
// pre-selected result. Input is small (max 5 results). Independent of the
// main agent loop and runs in parallel with Claude's final response.
const METADATA_SYSTEM_PROMPT =
  `You are a code analyst. Given a query and a small set of pre-selected code sections, ` +
  `generate metadata for each: a one-sentence relevance description and the specific line ` +
  `ranges within each chunk that are most relevant, using the absolute line numbers provided. Be concise.`;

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
            relevance:  { type: "string", description: "One sentence describing why this result is relevant to the query" },
            highlights: {
              type: "array",
              description: "Specific line ranges within this chunk that are most relevant",
              items: {
                type: "object",
                properties: {
                  start_line:  { type: "integer", description: "Absolute start line in the file" },
                  end_line:    { type: "integer", description: "Absolute end line in the file" },
                  description: { type: "string",  description: "Two sentences describing why these lines are relevant" },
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
  const resultsText = results
    .map((r, i) => `[${i + 1}] ${r.filename} lines ${r.start_line}-${r.end_line}\n${r.content}`)
    .join("\n\n---\n\n");

  const response = await anthropic.messages.create({
    model: "claude-haiku-4-5-20251001",
    max_tokens: 2048,
    system: METADATA_SYSTEM_PROMPT,
    tools: [metadataTool],
    tool_choice: { type: "tool", name: "submit_metadata" },
    messages: [{ role: "user", content: `Query: ${query}\n\nCode sections:\n\n${resultsText}` }],
  });

  const { input_tokens, output_tokens } = response.usage;
  await recordUsage(conversationId, input_tokens, output_tokens);
  logger.info({ conversationId, input_tokens, output_tokens }, "Metadata call");

  const toolUse = response.content.find((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
  if (!toolUse) {
    logger.warn({ conversationId }, "Metadata: no tool use in response, returning bare results");
    return results.map(({ content: _c, similarity: _s, ...r }) => ({ ...r, relevance: "", highlights: [] }));
  }

  const { results: metadata } = toolUse.input as { results: RankedResult[] };
  logger.info({ conversationId, count: metadata.length }, "Metadata generated");
  return metadata;
}
