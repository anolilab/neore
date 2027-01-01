/**
 * Models a provider no longer serves, by the id a thread, setting, task or workflow node may still hold, mapped to
 * the registry id whose model now runs it. A retired id is a second name for the replacement, not a row of its own:
 * `MODEL_LOOKUP` and the gateway's lookups answer it with the replacement's row, so every check that reads a row
 * (plan, filters, capabilities) sees a live model. The replacement is free whenever the retired model was.
 *
 * - Workers AI models Cloudflare removed (2026-11-20).
 * - Claude models OpenRouter no longer lists (checked 2026-12-24): Claude Opus 4 and Sonnet 4 run on their 4.6
 *   successor, and the `:thinking` variants on their own model, which takes the effort control instead. The short
 *   `claude-opus-4` and `claude-sonnet-4` are the ids the gateway's Auto routing answered with before, so a client
 *   that pins a later request on one keeps working.
 * - 69 more models OpenRouter no longer lists (checked 2026-12-30), each on the successor chosen for it; `o3` is the short
 *   id Auto routing answered with.
 *
 * What each was called is in `retired-names.ts`, apart from this map, so a page that only resolves an id does not load the names.
 */
const ALIASES = {
    "anthropic/claude-opus-4": "anthropic/claude-opus-4.6",
    "anthropic/claude-opus-4.5:thinking": "anthropic/claude-opus-4.5",
    "anthropic/claude-opus-4.6:thinking": "anthropic/claude-opus-4.6",
    "anthropic/claude-sonnet-4": "anthropic/claude-sonnet-4.6",
    "anthropic/claude-sonnet-4.5:thinking": "anthropic/claude-sonnet-4.5",
    "anthropic/claude-sonnet-4.6:thinking": "anthropic/claude-sonnet-4.6",
    "arcee-ai/trinity-large-preview": "openai/gpt-oss-120b",
    "arcee-ai/trinity-mini": "openai/gpt-oss-120b",
    "bytedance-seed/seed-1.6": "bytedance-seed/seed-2.0-mini",
    "bytedance-seed/seed-1.6-flash": "bytedance-seed/seed-2.0-mini",
    "bytedance-seed/seed-1.8": "bytedance-seed/seed-2.0-mini",
    "cf-gemma-3-12b": "cf-gemma-4-26b",
    "cf-kimi-k2.5": "cf-qwen3.8-27b",
    "cf-nemotron-3-120b": "cf-qwen3.8-27b",
    "cf-qwen3-30b-a3b": "cf-qwen3.8-27b",
    "claude-opus-4": "anthropic/claude-opus-4.6",
    "claude-sonnet-4": "anthropic/claude-sonnet-4.6",
    "cohere/command-a:thinking": "cohere/command-a",
    "deepseek/deepseek-r1": "deepseek/deepseek-r1-0528",
    "deepseek/deepseek-r1-distill-qwen-32b": "deepseek/deepseek-r1-0528",
    "deepseek/deepseek-v3.2-exp:thinking": "deepseek/deepseek-v3.2-exp",
    "deepseek/deepseek-v3.2:thinking": "deepseek/deepseek-v3.2",
    "gemma3-8b:free": "cf-gemma-4-26b",
    "google/gemini-2.0-flash-001": "google/gemini-2.5-flash-lite",
    "google/gemini-2.0-flash-lite-001": "google/gemini-2.5-flash-lite",
    "google/gemini-2.5-flash": "google/gemini-3-flash-preview",
    "google/gemini-2.5-flash:thinking": "google/gemini-3-flash-preview",
    "google/gemini-2.5-pro": "google/gemini-3.1-pro-preview",
    "google/gemini-2.5-pro:thinking": "google/gemini-3.1-pro-preview",
    "google/gemini-3-flash-preview:thinking": "google/gemini-3-flash-preview",
    "google/gemini-3-pro-preview": "google/gemini-3.1-pro-preview",
    "gpt-oss-20b:free": "openai/gpt-oss-20b",
    "inception/mercury": "openai/gpt-oss-20b",
    "kwaipilot/kat-coder-pro-v1": "qwen/qwen3-coder-next",
    "minimax/minimax-m1-80k": "minimax/minimax-m2.5",
    "minimax/minimax-m2": "minimax/minimax-m2.5",
    "minimax/minimax-m2.1": "minimax/minimax-m2.5",
    "minimax/minimax-m2.1-lightning": "minimax/minimax-m2.5",
    "mistralai/devstral-2512": "mistralai/mistral-large-2512",
    "mistralai/devstral-small-2512": "mistralai/ministral-14b-2512",
    "mistralai/magistral-medium-2506": "mistralai/mistral-large-2512",
    "mistralai/magistral-small-2506": "mistralai/mistral-large-2512",
    "mistralai/ministral-3b-2501": "mistralai/ministral-14b-2512",
    "mistralai/ministral-8b-2501": "mistralai/ministral-14b-2512",
    "mistralai/mistral-medium-latest": "mistralai/mistral-large-2512",
    "moonshotai/kimi-k2": "moonshotai/kimi-k2.5",
    "moonshotai/kimi-k2-0905": "cf-qwen3.8-27b",
    "moonshotai/kimi-k2-thinking": "moonshotai/kimi-k2.5",
    "moonshotai/kimi-k2.5:thinking": "moonshotai/kimi-k2.5",
    o3: "openai/gpt-5.1",
    "openai/gpt-5-codex": "openai/gpt-5.1-codex",
    "openai/gpt-5-medium": "openai/gpt-5",
    "openai/gpt-5.1:thinking": "openai/gpt-5.1",
    "openai/gpt-5.2:thinking": "openai/gpt-5.2",
    "openai/o3": "openai/gpt-5.1",
    "openai/o4-mini": "openai/gpt-5-mini",
    "qwen3-8b:free": "cf-qwen3.8-27b",
    "qwen/qwen3-4b": "cf-qwen3.8-27b",
    "qwen/qwen3-4b:thinking": "qwen/qwen3-32b",
    "qwen/qwen3-32b:thinking": "qwen/qwen3-32b",
    "qwen/qwen3-235b-a22b": "qwen/qwen3-next-80b-a3b-instruct",
    "qwen/qwen3-235b-a22b-thinking-2507": "qwen/qwen3.5-397b-a17b",
    "qwen/qwen3-coder-plus": "qwen/qwen3-coder",
    "qwen/qwen3-max": "qwen/qwen3.5-397b-a17b",
    "qwen/qwen3-max-preview": "qwen/qwen3.5-397b-a17b",
    "qwen/qwen3-max:thinking": "qwen/qwen3.5-397b-a17b",
    "qwen/qwen3-next-80b-a3b:thinking": "qwen/qwen3-next-80b-a3b-instruct",
    "qwen/qwen3-vl-30b-instruct": "qwen/qwen3.5-397b-a17b",
    "qwen/qwen3-vl-30b-instruct:thinking": "qwen/qwen3.5-397b-a17b",
    "qwen/qwen3-vl-72b-instruct": "qwen/qwen3.5-397b-a17b",
    "qwen/qwen3-vl-72b-instruct:thinking": "qwen/qwen3.5-397b-a17b",
    "qwen/qwen3.5-flash": "cf-qwen3.8-27b",
    "qwen/qwen3.5-plus": "qwen/qwen3.5-397b-a17b",
    "stepfun/step-3.5-flash": "openai/gpt-oss-120b",
    "x-ai/grok-4-fast": "x-ai/grok-4.3",
    "x-ai/grok-4-fast:thinking": "x-ai/grok-4.3",
    "x-ai/grok-4.1-fast:thinking": "x-ai/grok-4.3",
    "x-ai/grok-code-fast-1": "x-ai/grok-4.3",
    "z-ai/glm-4.5": "z-ai/glm-4.6",
    "z-ai/glm-4.5v": "z-ai/glm-4.6v",
    "z-ai/glm-4.6v-flash": "z-ai/glm-4.6v",
    "z-ai/glm-5:thinking": "z-ai/glm-5",
};

export type RetiredModelId = keyof typeof ALIASES;

export const RETIRED_MODEL_ALIASES: Readonly<Record<string, string>> = ALIASES;

/** Whether `id` is a model a provider no longer serves. */
export const isRetiredModelId = (id: string): id is RetiredModelId => Object.hasOwn(ALIASES, id);

/** Which model runs `id` now: the replacement of a retired one, else `id` itself. For anything about a call still to be made. */
export const resolveRetiredModelId = (id: string): string => (isRetiredModelId(id) ? ALIASES[id] : id);

/**
 * A map that also answers a retired id with the replacement's value. Only `get` and `has` know the aliases:
 * iteration, `size` and `keys` list the real entries, so an alias never reaches a picker, a catalog or a routing pool.
 */
export class RetiredAliasMap<V> extends Map<string, V> {
    override get(key: string): V | undefined {
        return super.get(key) ?? super.get(resolveRetiredModelId(key));
    }

    override has(key: string): boolean {
        return super.has(key) || super.has(resolveRetiredModelId(key));
    }
}
