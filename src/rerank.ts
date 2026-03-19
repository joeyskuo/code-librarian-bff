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

const RERANK_SYSTEM_PROMPT =
  `You are a code search result ranker. Given a query and search results, select the top 5 most ` +
  `relevant and return structured metadata. For each result, identify the specific line ranges within ` +
  `the chunk that are most relevant, using the absolute line numbers provided. Be concise.`;

const rerankTool: Anthropic.Tool = {
  name: "submit_reranked_results",
  description: "Submit the top 5 reranked results with metadata.",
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
            start_line: { type: "integer", description: "start_line value from the input result" },
            end_line:   { type: "integer", description: "end_line value from the input result" },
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

export async function rerankResults(
  prompt: string,
  results: QueryResult[],
  conversationId: string,
): Promise<RankedResult[]> {
  if (results.length <= 5) return results.map(({ content: _c, similarity: _s, ...r }) => ({ ...r, relevance: "", highlights: [] }));

  const resultsText = results
    .map((r, i) => `[${i + 1}] ${r.filename} lines ${r.start_line}-${r.end_line} (similarity: ${r.similarity.toFixed(3)})\n${r.content}`)
    .join("\n\n---\n\n");

  const response = await anthropic.messages.create({
    model: "claude-sonnet-4-6",
    max_tokens: 4096,
    system: RERANK_SYSTEM_PROMPT,
    tools: [rerankTool],
    tool_choice: { type: "tool", name: "submit_reranked_results" },
    messages: [{ role: "user", content: `Query: ${prompt}\n\nSearch results:\n\n${resultsText}` }],
  });

  const { input_tokens, output_tokens } = response.usage;
  await recordUsage(conversationId, input_tokens, output_tokens);
  logger.info({ conversationId, input_tokens, output_tokens }, "Rerank call");

  const toolUse = response.content.find((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
  if (!toolUse) {
    logger.warn({ conversationId }, "Rerank: no tool use in response, using top 5 by similarity");
    return results.slice(0, 5).map(({ content: _c, similarity: _s, ...r }) => ({ ...r, relevance: "", highlights: [] }));
  }

  const { results: ranked } = toolUse.input as { results: RankedResult[] };
  logger.info({ conversationId, count: ranked.length }, "Reranked");
  return ranked.slice(0, 5);
}
