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
 */
export const RETIRED_MODEL_ALIASES: Readonly<Record<string, string>> = {
    "anthropic/claude-opus-4": "anthropic/claude-opus-4.6",
    "anthropic/claude-opus-4.5:thinking": "anthropic/claude-opus-4.5",
    "anthropic/claude-opus-4.6:thinking": "anthropic/claude-opus-4.6",
    "anthropic/claude-sonnet-4": "anthropic/claude-sonnet-4.6",
    "anthropic/claude-sonnet-4.5:thinking": "anthropic/claude-sonnet-4.5",
    "anthropic/claude-sonnet-4.6:thinking": "anthropic/claude-sonnet-4.6",
    "claude-opus-4": "anthropic/claude-opus-4.6",
    "claude-sonnet-4": "anthropic/claude-sonnet-4.6",
    "cf-gemma-3-12b": "cf-gemma-4-26b",
    "cf-kimi-k2.5": "cf-qwen3.8-27b",
    "cf-nemotron-3-120b": "cf-qwen3.8-27b",
    "cf-qwen3-30b-a3b": "cf-qwen3.8-27b",
};

/** The id that runs `id`: the replacement of a retired one, else `id` itself. */
export const resolveRetiredModelId = (id: string): string => (Object.hasOwn(RETIRED_MODEL_ALIASES, id) ? (RETIRED_MODEL_ALIASES[id] as string) : id);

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
