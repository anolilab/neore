/**
 * The ids an organization's policy lists to keep vector search (`models.allowed`) and the provider that serves them
 * (`providers.allowed`). No imports: the gateway adapter and the policy check both read them, and neither may pull the other in.
 */

/** The memory, knowledge and chat-search embedding model, Workers AI `bge-m3`. */
export const EMBEDDING_MODEL_ID = "bge-m3";

/** The reranker, Workers AI `bge-reranker-base` (`services/llm-gateway/src/routes/internal/rerank.ts`). */
export const RERANK_MODEL_ID = "bge-reranker-base";

/** The provider both models are served by, as the gateway's catalog names it. */
export const WORKERS_AI_PROVIDER = "cloudflare";
