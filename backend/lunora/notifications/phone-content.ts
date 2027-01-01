/**
 * What a phone may show for a push that carried only ids (`push-content-http.ts`): the owner's own notification, and
 * for a chat-linked one, whether the chat may still be named in text right now.
 */
import { v } from "lunorash/server";

import { inputHidesText } from "../chat/lib/input-hides-text";
import { latestTurnRows, openRequestsOfLatestTurn } from "../chat/lib/tool-approval-claim";
import { ASK_USER_TOOL_NAME } from "../chat/tools/ask-user-constants";
import { REQUEST_SECRET_TOOL_NAME } from "../chat/tools/request-secret-constants";
import type { Id } from "../_generated/dataModel";
import { internalQuery, type QueryCtx } from "../_generated/server";
import { resolveThreadReadAccess } from "../agent/thread-read-access";
import { ownHostThread } from "../acp/lib/host-thread";
import { allowedFromPhoneAlert } from "../acp/lib/host-channel";
import { hostRequestsNow } from "../acp/lib/waiting-requests";
import { isThreadLocked } from "../lib/thread-lock";
import { linksToLockedThread, threadIdOfLink } from "./locked-link";
import { pushHeadline } from "./push-text";

/** The teammate an approval push names when its chat has no teammate of its own. */
const DEFAULT_TEAMMATE = "Neore";

// The tool name is read back from the call; when it cannot be, the phone localises the title (`push-text.ts`).

/**
 * What a phone shows for a push it got with only the notification id (`push-content-http.ts`): the owner's own
 * notification only, `null` for any other. Text only for a notification that links to a chat, so the chat's lock,
 * delete and share state can be checked when the phone asks; any other stays generic. A notification linking
 * elsewhere can still carry chat content (a task round's answer linked to `/tasks`, the Daily Brief naming chats)
 * with no chat to check, so it never gets text.
 */
export const loadPhonePushContent = internalQuery
    .input({ notificationId: v.id("notifications"), userId: v.string() })
    .output(
        v.union(
            v.null(),
            v.object({ generic: v.literal(true) }),
            // `threadId`: the chat the text is about. Its lock is checked again where the chat lives
            // (`push-content-http.ts`), since a collaborator's chat is on its owner's shard, not here.
            v.object({ body: v.string(), threadId: v.string(), title: v.string() }),
        ),
    )
    .query(async ({ args, ctx }) => {
        // `findFirst`, not `get`: a well-formed string that is no notification id reads as nothing (the same 404 as
        // another user's), never as a lookup error the route would report as an outage.
        const notification = await ctx.db.notifications.findFirst({ where: { _id: args.notificationId } });

        if (notification?.userId !== args.userId) {
            return null;
        }

        const threadId = threadIdOfLink(notification.link);

        if (threadId === undefined || (await linksToLockedThread(ctx.db, notification.link))) {
            return { generic: true as const };
        }

        return { ...pushHeadline(notification), threadId };
    });

/**
 * Whether a phone may show text about a chat right now, read on the shard the chat lives on, for the caller:
 * `open` only when the caller can still read the chat in full (owner, or an unexpired grant: `resolveThreadReadAccess`)
 * and it is neither deleted nor archived; `locked` for a lock or a passcode (both set `lockedAt`); `missing` for
 * anything else (deleted, archived, gone, or no longer the caller's to read). Only `open` lets text through.
 */
export const readThreadLockState = internalQuery
    .input({ threadId: v.string(), userId: v.string() })
    .output(v.union(v.literal("locked"), v.literal("missing"), v.literal("open")))
    .query(async ({ args, ctx }) => {
        const access = await resolveThreadReadAccess(ctx, args.threadId as Id<"threads">, args.userId);

        if (access?.kind === "locked") {
            return "locked" as const;
        }

        if (access?.kind !== "full" || access.thread.deleted === true || access.thread.status === "archived") {
            return "missing" as const;
        }

        return "open" as const;
    });

/**
 * The names a tool approval's push shows on a phone: the tool and the teammate, read where the chat lives. `null` when the
 * approval is no longer pending on its chat (answered, or the conversation moved on), the chat is locked or deleted, or the
 * caller does not own it: no push is sent for any of them.
 */
export const approvalPushNames = async (
    ctx: Pick<QueryCtx, "db">,
    args: { approvalId: string; threadId: string; userId: string },
): Promise<{ approvalId: string; hidesText: boolean; teammate: string; tool: string | null } | null> => {
    const thread = await ctx.db.get("threads", args.threadId as Id<"threads">);

    if (!thread || thread.userId !== args.userId || thread.deleted === true || isThreadLocked(thread) || thread.status === "archived") {
        return null;
    }

    // The request must still be answerable: its approval row belongs to this chat and owner. A request that a claim, an abandon or a
    // purge settled can still sit in the message history, and must not reach the phone with its controls.
    const [run] = await ctx.db
        .query("toolApprovalRuns")
        .withIndex("by_approvalId", (q) => q.eq("approvalId", args.approvalId))
        .take(1);

    if (!run || run.threadId !== args.threadId || run.userId !== args.userId) {
        return null;
    }

    // The request the push was made for, or, once that one is answered, another request of its pause still pending on the latest turn:
    // a pause sends one push, so its Approve and Deny must still reach a live request.
    const answerable = await answerableOfPause(ctx, thread, run);

    if (answerable === undefined) {
        return null;
    }

    return { ...answerable, teammate: await teammateOf(ctx, thread) };
};

/** The teammate is the thread's bot, when it has one; a plain chat is named for the app. */
const teammateOf = async (ctx: Pick<QueryCtx, "db">, thread: { botId?: Id<"bots"> }): Promise<string> => {
    const bot = thread.botId ? await ctx.db.get("bots", thread.botId) : null;

    return bot?.name ?? DEFAULT_TEAMMATE;
};

/**
 * What the phone's alert for a host-run thread's pause may say and offer. The thread must be the caller's own host chat,
 * and the pause's stream (named by the inbox row's key) must still be the thread's live one. The request is the first one still
 * pending on it, read the way `answerHostPermission` reads it (`acp/lib/waiting-requests.ts`), so Approve is offered only when
 * that answer would accept an allow-once option from the phone; a request the computer allows only in its own window, one that was cut,
 * and one that runs a command or proposes a plan (the alert cannot show it) can be declined alone. Nothing the agent wrote about the request (its tool title, command, target, folder, option names)
 * is returned. `{ locked: true }` for the caller's own locked chat (the generic alert then, like a cloud approval's); `{ generic: true }`
 * (the same alert) while the pause's stream is live and still has pending ids but the request cannot be read, so a waiting run is never silent;
 * `null` when nothing is pending any more, the session or the turn ended, or the chat is foreign, gone or archived: no push.
 */
export const hostPermissionPushNames = async (
    ctx: Pick<QueryCtx, "db">,
    args: { streamId: string; threadId: string; userId: string },
): Promise<{ canApprove: boolean; requestId: string; teammate: string } | { generic: true } | { locked: true } | null> => {
    const thread = await ownHostThread(ctx, args.threadId as Id<"threads">, args.userId);

    if (!thread) {
        return null;
    }

    if (isThreadLocked(thread)) {
        return { locked: true };
    }

    if (thread.status === "archived") {
        return null;
    }

    const waiting = await hostRequestsNow(ctx, thread._id);

    // A pause of an earlier turn is over: its stream ended, and the live one (if any) is another turn's.
    if (waiting?.stream._id !== args.streamId || waiting.session?.status === "ended") {
        return null;
    }

    // The stream clears its pending ids as requests are answered: none left is an answered pause, nothing to alert about.
    if ((waiting.stream.hostPendingPermissions?.length ?? 0) === 0) {
        return null;
    }

    // A run nobody is there for: the alert carries no request, only its text, which says where the answer is given (`raiseHostPermissionAlert`).
    if (waiting.stream.hostOrigin?.kind === "unattended") {
        return { generic: true };
    }

    const [first] = waiting.requests;

    // The turn still waits, but its request cannot be read (it sits behind more chunks than the scan looks at, or the thread has no session
    // row): the owner is still told that a run waits, with the generic alert, as before the alert named a request.
    if (!first || !waiting.session) {
        return { generic: true };
    }

    return {
        canApprove: allowedFromPhoneAlert(first) && first.options.some((option) => option.kind === "allow_once"),
        requestId: first.requestId,
        teammate: await teammateOf(ctx, thread),
    };
};

/** What the phone job reads for a host pause: see {@link hostPermissionPushNames}. */
export const loadHostPermissionForPush = internalQuery
    .input({ streamId: v.string(), threadId: v.string(), userId: v.string() })
    .output(
        v.union(
            v.null(),
            v.object({ generic: v.literal(true) }),
            v.object({ locked: v.literal(true) }),
            v.object({ canApprove: v.boolean(), requestId: v.string(), teammate: v.string() }),
        ),
    )
    .query(async ({ args, ctx }) => await hostPermissionPushNames(ctx, args));

/** How many pending rows of one thread a pause's push looks through. */
const PAUSE_SIBLING_LIMIT = 50;

/**
 * The first request, of the given run's pause, that is still answerable: pending on its row and an ordinary approval the latest turn
 * still waits on. The run itself comes first. `undefined` when none is. A question and a secret request are answered with text or a
 * value, not approved: the in-app card does the same, so they are never named here.
 */
const answerableOfPause = async (
    ctx: Pick<QueryCtx, "db">,
    thread: { _id: Id<"threads">; activeLeafMessageId?: string; status?: string },
    run: { approvalId: string; pauseId?: string; status: string; threadId: string },
): Promise<{ approvalId: string; hidesText: boolean; tool: string | null } | undefined> => {
    const pending =
        run.pauseId === undefined
            ? []
            : await ctx.db
                  .query("toolApprovalRuns")
                  .withIndex("by_threadId_status_createdAt", (q) => q.eq("threadId", run.threadId).eq("status", "pending"))
                  .take(PAUSE_SIBLING_LIMIT);
    const siblings = pending.filter((row) => row.pauseId === run.pauseId);
    const candidates = [...(run.status === "pending" ? [run] : []), ...siblings.filter((row) => row.approvalId !== run.approvalId)];

    if (candidates.length === 0) {
        return undefined;
    }

    const open = openRequestsOfLatestTurn(await latestTurnRows(ctx, thread._id, thread.activeLeafMessageId));

    for (const candidate of candidates) {
        const request = open.get(candidate.approvalId);

        if (request && request.toolName !== ASK_USER_TOOL_NAME && request.toolName !== REQUEST_SECRET_TOOL_NAME) {
            // `respondToToolApproval` refuses the phone's Approve for a call whose arguments hide text, so its alert offers Deny alone.
            return {
                approvalId: candidate.approvalId,
                hidesText: inputHidesText(request.input, request.toolName ?? undefined),
                tool: request.toolName ?? null,
            };
        }
    }

    return undefined;
};

/**
 * Whether the approval belongs to a sub-agent run that is working, not waiting: a sibling of a request the owner answered,
 * while that answer's continuation runs. Its answer is refused until the run waits again (`claimToolApproval`), so its push
 * is held back. A first push never sees this: the pause's notification is written in the transaction that moves the run
 * to `awaiting` (`recordPendingToolApprovals`); the four-hour reminder and a late push can.
 */
export const subAgentStillWorking = internalQuery
    .input({ approvalId: v.string() })
    .output(v.boolean())
    .query(async ({ args, ctx }) => {
        const [run] = await ctx.db
            .query("toolApprovalRuns")
            .withIndex("by_approvalId", (q) => q.eq("approvalId", args.approvalId))
            .take(1);

        if (!run || run.config.subAgentRunId === undefined) {
            return false;
        }

        const subAgentRun = await ctx.db.get("subAgentRuns", run.config.subAgentRunId);

        return subAgentRun?.status === "queued" || subAgentRun?.status === "running";
    });

/**
 * What the phone job reads for a tool approval: its names, `{ locked: true }` for the caller's own locked chat (the job then sends
 * the generic alert, which never names the tool), or `null` when the approval is answered, foreign or gone (no push at all).
 */
export const loadApprovalForPush = internalQuery
    .input({ approvalId: v.string(), threadId: v.string(), userId: v.string() })
    .output(
        v.union(
            v.null(),
            v.object({ locked: v.literal(true) }),
            v.object({ approvalId: v.string(), hidesText: v.boolean(), teammate: v.string(), tool: v.union(v.string(), v.null()) }),
        ),
    )
    .query(async ({ args, ctx }) => {
        const thread = await ctx.db.get("threads", args.threadId as Id<"threads">);

        if (thread && thread.userId === args.userId && thread.deleted !== true && isThreadLocked(thread)) {
            return { locked: true as const };
        }

        return await approvalPushNames(ctx, args);
    });
