import Anthropic from "@anthropic-ai/sdk";

export const finalizeResponseTool: Anthropic.Tool = {
  name: "finalize_response",
  description:
    "Call this after all searches are complete. Triggers ranking of all collected results and returns " +
    "the most relevant code sections. You must call this before writing your answer. Do not respond to " +
    "the user until you have received the ranked results from this tool.",
  input_schema: {
    type: "object" as const,
    properties: {},
    required: [],
  },
};

export const prepareSearchTool: Anthropic.Tool = {
  name: "prepare_search",
  description:
    "Call this once before issuing any queries. Provide an enriched query derived from the user's question " +
    "and the repository URL. Returns the repository file tree and distinct_embedded_file_count (number of uniquely indexed files). " +
    "If distinct_embedded_file_count is 0, use embed_repository before querying. " +
    "The enriched query is recorded as the ground truth for final relevance ranking across all search results.",
  input_schema: {
    type: "object" as const,
    properties: {
      enriched_query: {
        type: "string",
        description:
          "A query grounded in the user's exact question but expanded to include closely related technical terms, " +
          "synonyms, architectural concepts, and domain vocabulary that a high-quality answer would draw on. " +
          "Capture the full intent of the question, not just the surface words, so the final ranked results " +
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

export const runQueriesTool: Anthropic.Tool = {
  name: "run_queries",
  description:
    "Run up to 3 targeted semantic searches against the repository in parallel.\n\n" +
    "Use the file tree from prepare_search to write sub-queries that reference specific files, " +
    "directories, or modules. Issue all sub-queries in a single call; each should cover a " +
    "distinct aspect of the question.\n\n" +
    "repo_url must be a GitHub repository URL (e.g. https://github.com/owner/repo).\n\n" +
    "Returns combined matches with: filename, file_path, file_url, content, similarity (0-1), start_line, end_line.",
  input_schema: {
    type: "object" as const,
    properties: {
      sub_queries: {
        type: "array",
        description: "Up to 3 targeted sub-queries, each focused on a distinct aspect of the question.",
        items: { type: "string" },
      },
      repo_url: { type: "string" },
    },
    required: ["sub_queries", "repo_url"],
  },
};

export const embedRepositoryTool: Anthropic.Tool = {
  name: "embed_repository",
  description:
    "Embed a GitHub repository so it can be queried.\n\n" +
    "Initiates the embedding process for all code files in the repository. " +
    "Run this if prepare_search returns distinct_embedded_file_count: 0.\n\n" +
    "repo_url must be a GitHub repository URL (e.g. https://github.com/owner/repo).\n\n" +
    "Returns: repo (str), status (str), files (int).",
  input_schema: {
    type: "object" as const,
    properties: {
      repo_url: { type: "string" },
    },
    required: ["repo_url"],
  },
};

export const staticTools: Anthropic.Tool[] = [
  runQueriesTool,
  embedRepositoryTool,
  prepareSearchTool,
  finalizeResponseTool,
];
