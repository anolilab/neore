import { isRecord } from "./child-updates";
import { RpcError } from "./rpc-error";

/**
 * ACP's "Quota exceeded": the agent's account has used up its limit. Told by the code, never by the message's words.
 *
 * Defined by `@agentclientprotocol/sdk` 2.15.0 (`schema/v1/schema.unstable.json`, error data `QuotaExceededErrorData`), unstable and newer
 * than the SDK this app pins. Both adapters send it on a prompt, with `data.resetsAt` (RFC 3339, left out when unknown):
 * `@agentclientprotocol/claude-agent-acp` 0.119.2 (`dist/quota-status.js` `exceededError`, when the rate-limit event rejected the request)
 * and `@agentclientprotocol/codex-acp` 2.17.0 (`dist/index.js` `QuotaExceededError`, for a usage or spend limit; no data for a spend limit).
 */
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
