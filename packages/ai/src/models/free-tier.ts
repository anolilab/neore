/**
 * Workers AI models Cloudflare removed (2026-11-20), by the id a thread, setting or task may still hold, mapped to
 * the registry id whose model now runs it. The rows are hidden (`enabled: false`) and point at the replacement's
 * `modelApiId`, so a saved id keeps working instead of failing on a dead model. Each is free, like the model it was.
 */
export const RETIRED_FREE_TIER_ALIASES: Readonly<Record<string, string>> = {
    "cf-gemma-3-12b": "cf-gemma-4-26b",
    "cf-kimi-k2.5": "cf-qwen3.8-27b",
    "cf-nemotron-3-120b": "cf-qwen3.8-27b",
    "cf-qwen3-30b-a3b": "cf-qwen3.8-27b",
};

/**
 * The text models a user without a paid plan may run on the platform's keys.
 * Everything else (Opus, GPT-5, o3, Gemini Pro, …) needs a paid plan, the
 * user's own provider key, or a custom endpoint. Image, video and music models
 * are not listed: their free use is capped per day by the rate limiter instead.
 * Guests are pinned to `ANONYMOUS_FREE_MODEL` before this is consulted.
 */
/** The id a chat should use for `id`: the model that now runs a retired one, else `id` itself. */
export const resolveRetiredModelId = (id: string): string => (Object.hasOwn(RETIRED_FREE_TIER_ALIASES, id) ? (RETIRED_FREE_TIER_ALIASES[id] as string) : id);

export const FREE_TIER_TEXT_MODELS: ReadonlySet<string> = new Set([
    ...Object.keys(RETIRED_FREE_TIER_ALIASES),
    "cf-gemma-4-26b",
    "cf-glm-4.7-flash",
    "cf-gpt-oss-20b",
    "cf-gpt-oss-120b",
    "cf-granite-4.0-micro",
    "cf-llama-3.3-70b",
    "cf-llama-4-scout",
    "cf-mistral-small-3.1",
    "cf-qwen3.8-27b",
    "deepseek/deepseek-chat-v3.1",
    "gemma3-8b:free",
    "google/gemini-2.0-flash-001",
    "google/gemini-2.0-flash-lite-001",
    "google/gemini-2.5-flash-lite",
    "gpt-oss-20b:free",
    "meta-llama/llama-3.1-8b-instruct",
    "moonshotai/kimi-k2-0905",
    "openai/gpt-4.1-mini",
    "openai/gpt-4.1-nano",
    "openai/gpt-5-nano",
    "openai/gpt-oss-20b",
    "openai/gpt-oss-120b",
    "openrouter/free",
    "qwen3-8b:free",
    "qwen/qwen3-4b",
    "qwen/qwen3.5-flash",
]);

/** Whether running `model` on the platform's keys needs a paid plan. */
export const requiresPaidPlan = (model: { id: string; isPremium?: boolean; mode?: string }): boolean =>
    model.isPremium === true || ((model.mode === undefined || model.mode === "text") && !FREE_TIER_TEXT_MODELS.has(model.id));
