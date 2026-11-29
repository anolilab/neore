/**
 * Whether a chat on a paired computer has a fork still waiting for its agent's report (`hasUndecidedFork`), asked by
 * that computer before it hands a prompt typed in its own window to the agent (`POST /hosts/fork-hold`, `acp/http.ts`).
 * A turn taken now would be in the source's agent session before the fork is decided, and the fork would hold it while
 * its chat does not show it: the same gap `sendToHostFor` closes for a prompt sent from the app.
 *
 * The question names the desktop's own session id; the chat is the thread of the session this DEVICE reported
 * (`by_deviceId_hostSessionId`), so a computer can only ask about its own chats, and the owner comparisons below refuse a row
 * that belongs to anyone else (the harness is one database for every shard, so they, not shard isolation, are what a test proves).
 * The answer is a boolean and nothing else.
 */
import { v } from "lunorash/server";

import { internalMutation } from "../_generated/server";
import { checkRateLimit } from "../lib/rate-limiter";
import { MAX_LENGTH } from "../lib/validators";
import { hasUndecidedFork } from "./lib/undecided-fork";

const vForkHoldResult = v.union(
    v.object({ outcome: v.literal("answered"), pending: v.boolean() }),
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

        return { outcome: "answered" as const, pending: await hasUndecidedFork(ctx, thread._id) };
    });
