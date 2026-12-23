/**
 * How many replies may wait for sub-agents at once. A waiting reply holds a `jobs` queue invocation, which every
 * reply, task round and approval shares, so waits take one of a few places: one per user, and
 * {@link WAIT_FOR_SUB_AGENTS_MAX_WAITING} across everyone.
 *
 * The places are claims on the `__root__` shard, so one transaction decides for every user. A claim lapses on its
 * own, so a wait whose worker died frees its place without anyone releasing it.
 */
import { v } from "lunorash/server";

import { internalMutation } from "../_generated/server";
import { claimFence, releaseClaim } from "../lib/claim-once";
import { MAX_LENGTH } from "../lib/validators";
import { WAIT_FOR_SUB_AGENTS_MAX_WAITING } from "./logic";

const SCOPE = "sub-agent-wait";
const userKey = (userId: string): string => `user:${userId}`;
const slotKey = (slot: number): string => `slot:${String(slot)}`;

export const acquireWaitSlot = internalMutation
    .input({ ttlMs: v.number(), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.union(v.null(), v.object({ claimedAt: v.number(), slot: v.number(), userClaimedAt: v.number() })))
    .mutation(async ({ args: { ttlMs, userId }, ctx }) => {
        const userClaimedAt = await claimFence(ctx, SCOPE, userKey(userId), { ttlMs, userId });

        if (userClaimedAt === null) {
            return null;
        }

        for (let slot = 0; slot < WAIT_FOR_SUB_AGENTS_MAX_WAITING; slot += 1) {
            const claimedAt = await claimFence(ctx, SCOPE, slotKey(slot), { ttlMs, userId });

            if (claimedAt !== null) {
                return { claimedAt, slot, userClaimedAt };
            }
        }

        await releaseClaim(ctx, SCOPE, userKey(userId), userClaimedAt);

        return null;
    });

export const releaseWaitSlot = internalMutation
    .input({ claimedAt: v.number(), slot: v.number(), userClaimedAt: v.number(), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args: { claimedAt, slot, userClaimedAt, userId }, ctx }) => {
        await releaseClaim(ctx, SCOPE, slotKey(slot), claimedAt);
        await releaseClaim(ctx, SCOPE, userKey(userId), userClaimedAt);

        return null;
    });
