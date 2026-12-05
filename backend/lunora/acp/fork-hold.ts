/**
 * Whether a chat on a paired computer has a fork still waiting for its agent's report (`hasUndecidedFork`), asked by
 * that computer before it hands a prompt typed in its own window to the agent (`POST /hosts/fork-hold`, `acp/http.ts`).
 * A turn taken now would be in the source's agent session before the fork is decided, and the fork would hold it while
 * its chat does not show it: the same gap `sendToHostFor` closes for a prompt sent from the app.
 *
 * The question names the desktop's own session id; the chat is the thread of the session this DEVICE reported
 * (`by_deviceId_hostSessionId`), so a computer can only ask about its own chats, and the owner comparisons below refuse a row
 * that belongs to anyone else (the harness is one database for every shard, so they, not shard isolation, are what a test proves).
 * The answer is a boolean, and, when it is "clear", the id of a reservation of the source chat (`lib/fork-reservation.ts`): the
 * answer is a snapshot, so the chat is held against a fork until the computer releases it (`releaseForkHold`) or its lease lapses.
 */
import { v } from "lunorash/server";

import { internalMutation } from "../_generated/server";
import { checkRateLimit } from "../lib/rate-limiter";
import { MAX_LENGTH } from "../lib/validators";
import { releaseForkHoldReservation, renewForkHoldReservation, reserveForkHold } from "./lib/fork-reservation";
import { hasUndecidedFork } from "./lib/undecided-fork";

const vForkHoldResult = v.union(
    v.object({ outcome: v.literal("answered"), pending: v.boolean(), reservationId: v.optional(v.string()) }),
    v.object({ outcome: v.literal("limited") }),
    v.object({ outcome: v.literal("refused") }),
);

/**
 * The caller has verified the device's signature (`verifyHostPost`). A session the backend does not know (its open has not been
 * applied yet) belongs to no thread, and a fork needs a thread to be a fork of: it answers "not pending".
 */
export const checkForkHold = internalMutation
    .input({ deviceId: v.string().max(MAX_LENGTH.id), sessionId: v.string().max(MAX_LENGTH.id) })
    .output(vForkHoldResult)
    .mutation(async ({ args, ctx }) => {
        // Keyed by the VERIFIED device, so a forged question cannot spend a victim's budget; the same budget as its posts.
        const limited = await checkRateLimit(ctx, "hosts/ingest:free", { key: args.deviceId });

        if (!limited.ok) {
            return { outcome: "limited" as const };
        }

        const deviceId = ctx.db.normalizeId("devices", args.deviceId);
        const device = deviceId ? await ctx.db.devices.findFirst({ where: { _id: deviceId } }) : null;

        if (!device?.encryptedSecret) {
            return { outcome: "refused" as const };
        }

        const session = await ctx.db.acpSessions.findFirst({ where: { deviceId: device._id, hostSessionId: args.sessionId } });

        if (!session) {
            return { outcome: "answered" as const, pending: false };
        }

        const thread = session.userId === device.userId ? await ctx.db.threads.findFirst({ where: { _id: session.threadId } }) : null;

        if (!thread || thread.userId !== device.userId) {
            return { outcome: "refused" as const };
        }

        if (await hasUndecidedFork(ctx, thread._id)) {
            return { outcome: "answered" as const, pending: true };
        }

        // In the same transaction as the check, so a fork queued after it finds the reservation and one queued before it was seen above.
        return { outcome: "answered" as const, pending: false, reservationId: await reserveForkHold(ctx, thread._id, device.userId) };
    });

/**
 * The computer's prompt is in the agent (or was refused): gives the reservation `checkForkHold` made back. The session and its chat are
 * resolved from the verified device as for the question, so a computer releases only what it could have taken; a reservation that lapsed
 * or never existed releases nothing and is not an error. No rate limit: it spends nothing and only lets a fork through sooner.
 */
export const releaseForkHold = internalMutation
    .input({ deviceId: v.string().max(MAX_LENGTH.id), reservationId: v.string().max(MAX_LENGTH.id), sessionId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ released: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        const deviceId = ctx.db.normalizeId("devices", args.deviceId);
        const device = deviceId ? await ctx.db.devices.findFirst({ where: { _id: deviceId } }) : null;
        const session = device?.encryptedSecret ? await ctx.db.acpSessions.findFirst({ where: { deviceId: device._id, hostSessionId: args.sessionId } }) : null;

        if (!device || !session || session.userId !== device.userId) {
            return { released: false };
        }

        await releaseForkHoldReservation(ctx, session.threadId, args.reservationId);

        return { released: true };
    });

/**
 * The computer's turn-start post is still being retried, so the prompt is not recorded yet: extends the reservation `checkForkHold` made by
 * another lease, only while it is still live. A reservation that was released, lapsed or never existed answers `renewed: false` and is not
 * brought back, which tells the computer to stop. The device, session and chat are resolved as for a release, so a computer renews only what it
 * could have taken. No rate limit: it spends nothing, and the computer's own 2-minute bound ends the renewals.
 */
export const renewForkHold = internalMutation
    .input({ deviceId: v.string().max(MAX_LENGTH.id), reservationId: v.string().max(MAX_LENGTH.id), sessionId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ renewed: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        const deviceId = ctx.db.normalizeId("devices", args.deviceId);
        const device = deviceId ? await ctx.db.devices.findFirst({ where: { _id: deviceId } }) : null;
        const session = device?.encryptedSecret ? await ctx.db.acpSessions.findFirst({ where: { deviceId: device._id, hostSessionId: args.sessionId } }) : null;

        if (!device || !session || session.userId !== device.userId) {
            return { renewed: false };
        }

        return { renewed: await renewForkHoldReservation(ctx, session.threadId, args.reservationId) };
    });
