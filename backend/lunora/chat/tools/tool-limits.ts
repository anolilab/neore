/**
 * The limits a chat tool draws on by itself, keyed in one place, so what `checkLimits` says is left is what the tool is charged to.
 * They are counted on the shard the run is on, unlike the daily limits of `chat/lib/daily-limit.ts`, which are on the user's own.
 */
import type { RateLimitKey } from "../../lib/rate-limiter";

export type ToolLimit = "browser/action" | "chat/dailyMusic" | "chat/dailyVideo" | "sandbox/execute";

/** `userTier` is the tool context's own (`ToolCtx.userTier`): a run that set none draws on the free limit. */
export const toolLimitKey = (limit: ToolLimit, userTier: string | undefined): RateLimitKey =>
    `${limit}:${userTier === "premium" || userTier === "ultra" ? "premium" : "free"}`;
