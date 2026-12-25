/** The counters a server publishes at `/metrics` (the Prometheus text format), as the load and cache figures the window shows. */

/** Prompt tokens a server had cached, of all it was sent, since it started. 0 to 1; absent when it counts none. */
export interface CacheHealth {
    hitRate: number;
}

export interface ServerLoad {
    /** Requests being answered now. */
    running: number;
    /** How many the server answers at once, when it says. */
    slots?: number;
    /** Requests waiting inside the server. */
    waiting: number;
}

const SAMPLE = /^([A-Z_a-z][\w:]*)(?:\{[^}]*\})?\s+([\d+.Ee-]+)/u;

/** Each metric's total over its labels: a server with several models or slots prints one line for each. */
export const readMetrics = (text: string): Map<string, number> => {
    const totals = new Map<string, number>();

    for (const line of text.split("\n")) {
        const [, name, raw] = SAMPLE.exec(line) ?? [];
        const value = Number(raw);

        if (name !== undefined && Number.isFinite(value)) {
            totals.set(name, (totals.get(name) ?? 0) + value);
        }
    }

    return totals;
};

const share = (cached: number | undefined, all: number | undefined): CacheHealth | undefined =>
    cached !== undefined && all !== undefined && all > 0 ? { hitRate: Math.min(1, cached / all) } : undefined;

export const cacheOf = (metrics: ReadonlyMap<string, number>): CacheHealth | undefined => {
    const cached = metrics.get("llamacpp:prompt_tokens_cached_total");

    if (cached !== undefined) {
        // `prompt_tokens_total` counts only what had to be processed, not what the cache held.
        return share(cached, cached + (metrics.get("llamacpp:prompt_tokens_total") ?? 0));
    }

    return (
        share(metrics.get("vllm:prefix_cache_hits_total"), metrics.get("vllm:prefix_cache_queries_total")) ??
        // Before vLLM 0.8.
        share(metrics.get("vllm:gpu_prefix_cache_hits_total"), metrics.get("vllm:gpu_prefix_cache_queries_total"))
    );
};

export const loadOf = (metrics: ReadonlyMap<string, number>): ServerLoad | undefined => {
    const running = metrics.get("llamacpp:requests_processing") ?? metrics.get("vllm:num_requests_running");

    if (running === undefined) {
        return undefined;
    }

    return { running, waiting: metrics.get("llamacpp:requests_deferred") ?? metrics.get("vllm:num_requests_waiting") ?? 0 };
};
