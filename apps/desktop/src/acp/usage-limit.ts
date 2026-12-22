import { isRecord } from "./child-updates";
import { RpcError } from "./rpc-error";

/** ACP's "quota exceeded": the agent's account has used up its limit. Told by the code, never by the message's words. */
const QUOTA_EXCEEDED = -32_003;

export interface UsageLimit {
    /** When the agent says the account can run again, epoch ms. Absent when it did not say: never guessed. */
    resetAt?: number;
}

/** The usage limit a prompt's failure stands for, or undefined for any other failure. */
export const usageLimitOf = (error: unknown): UsageLimit | undefined => {
    if (!(error instanceof RpcError) || error.code !== QUOTA_EXCEEDED) {
        return undefined;
    }

    const resetsAt = isRecord(error.data) ? error.data.resetsAt : undefined;
    const resetAt = typeof resetsAt === "string" ? Date.parse(resetsAt) : NaN;

    return Number.isSafeInteger(resetAt) && resetAt > 0 ? { resetAt } : {};
};
