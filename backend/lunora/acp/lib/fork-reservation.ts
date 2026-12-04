import type { Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { claimOnce, claimRow, hasClaimWithPrefix, releaseClaim } from "../../lib/claim-once";
import { patchRow } from "../../lib/patch";
import { FORK_RESERVATION_TTL_MS } from "./constants";

/**
 * A prompt typed on a paired computer that the backend answered "no fork pending" (`checkForkHold`) is reserved on its source chat until
 * the computer says the prompt is in the agent, or the lease runs out. The answer alone is a snapshot: a fork queued between it and the
 * prompt reaching the agent would copy a session that is about to take a turn the fork's chat does not show. A fork start refuses while
 * a reservation is live (`beginHostFork`, and again in the transaction that queues the fork's session, `openHostFork`).
 *
 * It is one `idempotencyClaims` row per reservation (scope `fork-hold`, key `<threadId>:<reservationId>`, tagged with the owner), so two
 * prompts in flight hold the chat independently and the lease needs no column of its own. Written on the owner's shard, as the fork start reads it.
 */
const SCOPE = "fork-hold";

/** Takes a reservation on the chat and returns its id, which only the computer that asked can release. */
export const reserveForkHold = async (ctx: Pick<MutationCtx, "db">, threadId: Id<"threads">, userId: string): Promise<string> => {
    const reservationId = crypto.randomUUID();

    // A fresh random key is never held, so the claim is always taken.
    await claimOnce(ctx, SCOPE, `${threadId}:${reservationId}`, FORK_RESERVATION_TTL_MS, userId);

    return reservationId;
};

/** Gives a reservation back; one that already lapsed, was released, or never existed is not an error. */
export const releaseForkHoldReservation = async (ctx: Pick<MutationCtx, "db">, threadId: Id<"threads">, reservationId: string): Promise<void> => {
    await releaseClaim(ctx, SCOPE, `${threadId}:${reservationId}`);
};

/**
 * Keeps a live reservation for another lease while the computer's turn-start post is still being retried. Only a reservation that is still
 * live is extended: one that was released, lapsed or never existed is not brought back (`holdClaim` would write it again), so a lost renewal
 * cannot reserve a chat the computer no longer holds. Answers whether it was extended.
 */
export const renewForkHoldReservation = async (ctx: Pick<MutationCtx, "db">, threadId: Id<"threads">, reservationId: string): Promise<boolean> => {
    const existing = await claimRow(ctx, SCOPE, `${threadId}:${reservationId}`);

    if (existing === null) {
        return false;
    }

    await patchRow(ctx.db, "idempotencyClaims", existing, { expiresAt: Math.max(existing.expiresAt, Date.now() + FORK_RESERVATION_TTL_MS) });

    return true;
};

/** Whether any unexpired reservation holds the chat: a fork of it must not copy its agent session now. */
export const hasForkReservation = async (ctx: Pick<MutationCtx, "db">, threadId: Id<"threads">): Promise<boolean> =>
    await hasClaimWithPrefix(ctx, SCOPE, `${threadId}:`);

/** The refusal a fork start answers while a prompt is reserved: the same kind of "try again in a moment" as a fork still being made. */
export const FORK_RESERVED_MESSAGE = "A prompt is being sent to this chat from its computer. Try again in a moment.";
