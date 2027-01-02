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
import { stripHiddenText } from "@neore/ai/utils";
import { v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { checkRateLimit } from "../lib/rate-limiter";
import { MAX_LENGTH } from "../lib/validators";
import { handsOverKeysPrompt } from "./lib/codex-keys";
import { releaseForkHoldReservation, renewForkHoldReservation, reserveForkHold } from "./lib/fork-reservation";
import { activeMove } from "./lib/move-marker";
import { isCodex } from "./lib/origin";
import { owedHandoffOf } from "./lib/pending-handoff";
import { sessionOfThread } from "./lib/sessions";
import { hasUndecidedFork } from "./lib/undecided-fork";

const vForkHoldResult = v.union(
    v.object({
        outcome: v.literal("answered"),
        pending: v.boolean(),
        pendingHandoff: v.optional(v.object({ keyWords: v.optional(v.boolean()), text: v.string() })),
        reservationId: v.optional(v.string()),
    }),
    v.object({ outcome: v.literal("limited") }),
    v.object({ outcome: v.literal("refused") }),
);

/**
 * The handoff the session's agent has not been sent yet (`pendingHandoffOf`), as the send path puts it in front of a prompt, for a prompt typed
 * on the computer: the backend's send path is the only reader of it, so a local prompt would reach the agent without it. Asked only of a chat
 * that was ever handed over (`hasHandoff`) and of the thread's newest session, so an ordinary chat pays for no row walk. The prompt that carries
 * it is what ends the wait (`ingest.ts`), not this answer, so a question that is not followed by a prompt leaves it pending.
 */
const pendingHandoffFor = async (
    ctx: QueryCtx,
    thread: Doc<"threads">,
    session: Doc<"acpSessions">,
): Promise<{ keyWords?: true; text: string } | undefined> => {
    if (thread.hasHandoff !== true) {
        return undefined;
    }

    const newest = await sessionOfThread(ctx, thread._id);

    if (newest?._id !== session._id) {
        return undefined;
    }

    const owed = await owedHandoffOf(ctx, thread);
    const text = owed === undefined ? "" : stripHiddenText(owed.text).text;

    if (text === "") {
        return undefined;
    }

    // As a prompt sent from the app says it (`keyWords`, `send.ts`): the computer gives Codex none of a key's words.
    const handsOverKeys = owed?.hasTurns === true && (await handsOverKeysPrompt(ctx, thread));

    // A prompt typed there goes to Codex without them, since the answer has no way to refuse it.
    if (handsOverKeys && isCodex(session.agentKey, session.agentLabel)) {
        return undefined;
    }

    return { text, ...(handsOverKeys && { keyWords: true as const }) };
};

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

        // The chat is being moved into a worktree of its own: a prompt typed now would start a turn in the session that is about to end, and nothing
        // may reserve the chat meanwhile. Every desktop reads `pending: true` as "not now", a hook's trigger included (it asks again until the move ends).
        if (activeMove(await sessionOfThread(ctx, thread._id), ctx.now) !== undefined) {
            return { outcome: "answered" as const, pending: true };
        }

        // In the same transaction as the check, so a fork queued after it finds the reservation and one queued before it was seen above.
        const reservationId = await reserveForkHold(ctx, thread._id, device.userId);
        const pendingHandoff = await pendingHandoffFor(ctx, thread, session);

        return { outcome: "answered" as const, pending: false, ...(pendingHandoff !== undefined && { pendingHandoff }), reservationId };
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
