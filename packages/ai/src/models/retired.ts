/**
 * Workers AI models Cloudflare removed (2026-11-20), by the id a thread, setting, task or workflow node may still
 * hold, mapped to the registry id whose model now runs it. A retired id is a second name for the replacement, not a
 * row of its own: `MODEL_LOOKUP` and the gateway's lookups answer it with the replacement's row, so every check that
 * reads a row (plan, filters, capabilities) sees a live model. The replacement is free whenever the retired model was.
 */
export const RETIRED_MODEL_ALIASES: Readonly<Record<string, string>> = {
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
