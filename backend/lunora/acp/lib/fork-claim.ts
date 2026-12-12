import type { Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { claimRow, prefixEnd } from "../../lib/claim-once";

/** The claim scope of one fork attempt (key `<userId>:<threadId>:<clientId>`, `threadId` the chat forked). */
const FORK_CLAIM_SCOPE = "host-fork";

/** The scope of the record that names the new chat of a fork attempt (key: the attempt's claim key and `claimedAt`, `result`: the chat's id). */
export const FORK_CHILD_SCOPE = "host-fork-child";

/** The claim key of a fork: the caller, the chat forked and the click. */
export const forkClaimKey = (userId: string, threadId: string, clientId: string): string => `${userId}:${threadId}:${clientId}`;

/** The record key of one attempt: a retry of the same click (same claim key) never replaces the record of an earlier attempt that left a chat behind. */
export const forkChildKey = (claimKey: string, claimedAt: number): string => `${claimKey}:${claimedAt}`;

/** The claim key an attempt's record key was made from. */
export const claimKeyOf = (recordKey: string, claimedAt: number): string => recordKey.slice(0, recordKey.length - `:${claimedAt}`.length);

/** Claims read per page while looking for a live fork of a chat. */
const COPY_PROBE_BATCH = 50;

/**
 * `error.data.code` of a branch switch refused because a fork of the chat is copying its displayed path
 * (`agent/branches.ts#switchBranch`), so a caller can tell it from any other conflict and offer a retry.
 */
export const FORK_COPY_IN_PROGRESS = "FORK_COPY_IN_PROGRESS";

export const FORK_COPY_IN_PROGRESS_MESSAGE = "This chat is being forked. Switch branch once the fork has finished.";

/**
 * Whether a fork of the chat is copying its history now: an attempt whose claim is live AND whose record of the new chat is still there.
 * The record is written with the claim (`beginHostFork`) and dropped in the transaction that queues the fork's session (`openHostFork`) or
 * when the chat is taken back, so a finished fork is not one even while its claim (which a retry of the click reads) is still held. The copy
 * reads the displayed path in batches, so a switch of branch meanwhile would make it a mix of two. A claim that lapsed ends the wait: the
 * attempt's own open is refused then. Reads the chat's claims by key prefix and each live one's record by key.
 */
export const isForkBeingCopied = async (ctx: Pick<QueryCtx, "db">, userId: string, threadId: Id<"threads">): Promise<boolean> => {
    const prefix = `${userId}:${String(threadId)}:`;
    const end = prefixEnd(prefix);
    const now = Date.now();
    let after: string | undefined;

    for (;;) {
        const from = after;
        const claims = await ctx.db
            .query("idempotencyClaims")
            .withIndex("by_scope_key", (q) =>
                (from === undefined ? q.eq("scope", FORK_CLAIM_SCOPE).gte("key", prefix) : q.eq("scope", FORK_CLAIM_SCOPE).gt("key", from)).lt("key", end),
            )
            .take(COPY_PROBE_BATCH);

        for (const claim of claims) {
            if (claim.expiresAt <= now) {
                continue;
            }

            const record = await claimRow(ctx, FORK_CHILD_SCOPE, forkChildKey(claim.key, claim.claimedAt));

            if (record?.claimedAt === claim.claimedAt) {
                return true;
            }
        }

        if (claims.length < COPY_PROBE_BATCH) {
            return false;
        }

        after = claims.at(-1)!.key;
    }
};
