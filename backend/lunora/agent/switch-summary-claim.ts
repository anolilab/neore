/**
 * The claim of the summary a hand-over to another agent makes (`chat/agent-switch.ts`): one call in flight per chat, taken in the
 * transaction that checks the chat is open to model requests, and ended by the paths that close the chat (`agent/model-requests.ts`).
 */
import type { Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { hasClaim, releaseClaim } from "../lib/claim-once";

// model-request-scope: the claim of a model request for the chat (`agent/model-requests.ts`), cancelled by the paths that close the chat.
export const SWITCH_SUMMARY_SCOPE = "switch-summary";
export const SWITCH_SUMMARY_CLAIM_TTL_MS = 2 * 60 * 1000;

/** Whether the summary of a hand-over is being made for this chat. */
export const switchSummaryInFlight = async (ctx: Pick<QueryCtx, "db">, threadId: Id<"threads">): Promise<boolean> =>
    await hasClaim(ctx, SWITCH_SUMMARY_SCOPE, threadId);

/**
 * Ends the claim, for a path that closes the chat. The hand-over that holds it finds the claim gone before it sends, and its write refuses
 * a chat that closed: the chat stays with the agent it had.
 */
export const cancelSwitchSummary = async (ctx: Pick<MutationCtx, "db">, threadId: Id<"threads">): Promise<void> => {
    await releaseClaim(ctx, SWITCH_SUMMARY_SCOPE, threadId);
};
