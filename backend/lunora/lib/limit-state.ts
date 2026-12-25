/** What is left of one fixed-window limit, read without taking anything: the reader every screen and tool that shows a limit uses. */
import type { QueryCtx } from "../_generated/server";
import { createRatelimit, RATE_LIMIT_CONFIGS, type RateLimitKey } from "./rate-limiter";

export interface LimitState {
    left: number;
    limit: number;
    /** Epoch ms. Absent while nothing was taken: an untouched window has not started. */
    resetsAt?: number;
}

export const readLimitState = async (ctx: Pick<QueryCtx, "db" | "now">, key: RateLimitKey, identifier: string): Promise<LimitState> => {
    const { rate } = RATE_LIMIT_CONFIGS[key];
    const { remaining, reset } = await createRatelimit(key, ctx.db as never, "closed", () => ctx.now).getRemaining(identifier);
    const left = Math.floor(remaining);

    return { left, limit: rate, ...(left < rate && { resetsAt: reset }) };
};
