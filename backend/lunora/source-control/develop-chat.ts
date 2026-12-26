/** Opening a cloud chat from Develop, about a pull request (`pr-threads.ts`) or an issue (`issue-work.ts`), as its owner would. */
import { v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import type { ActionCtx, MutationCtx } from "../_generated/server";
import { addMessagesHandler } from "../agent/messages";
import { insertThread } from "../agent/table-writes";
import { requestSignIn, requestSignInIsGrant } from "../auth/lib/request-sign-in";
import { notTypedMarksOfStanding, signInStanding } from "../auth/lib/sign-in-standing";
import { ownerNewChatMode } from "../chat/lib/new-chat-mode";
import { hasNotTypedMarks } from "../lib/not-typed-text";
import { MAX_LENGTH } from "../lib/validators";
import { cutText } from "../lib/cut-text";

const MAX_TITLE_CHARS = 200;

/**
 * The sign-in facts of the person who asked, read by the action (an internal mutation has no caller): they decide whether the
 * owner's `full` default may reach the new chat, exactly as `callerRestrictsFull` does.
 */
export const vCaller = {
    impersonated: v.boolean(),
    signIn: v.optional(v.string().max(MAX_LENGTH.id)),
    userId: v.string().max(MAX_LENGTH.id),
    viaGrant: v.boolean(),
};

interface Caller {
    impersonated: boolean;
    signIn?: string;
    userId: string;
    viaGrant: boolean;
}

export const callerOf = async (ctx: Pick<ActionCtx, "auth"> & { user: { impersonatedBy?: string | null; userId: string } }): Promise<Caller> => {
    const identity = await ctx.auth.getIdentity();
    const signIn = requestSignIn(identity);

    return {
        impersonated: Boolean(ctx.user.impersonatedBy),
        ...(signIn !== undefined && { signIn }),
        userId: ctx.user.userId,
        viaGrant: requestSignInIsGrant(identity),
    };
};

/** `callerRestrictsFull` for a caller the action read: an admin acting as the owner, a grant, or a sign-in that is not verifiably the owner's own. */
const callerRestrictsFullBy = async (ctx: MutationCtx, caller: Caller): Promise<boolean> => {
    if (caller.impersonated || caller.viaGrant || caller.signIn === undefined) {
        return true;
    }

    // From the primary: a replica can still hold a session just ended.
    const session = await ctx.db.session.findFirst({ consistency: "primary", where: { _id: caller.signIn as Id<"session"> } }).catch(() => null);

    return hasNotTypedMarks(notTypedMarksOfStanding(signInStanding(session, { now: ctx.now, userId: caller.userId, viaGrant: false })));
};

type FirstTurn = Extract<Parameters<typeof addMessagesHandler>[1]["messages"][number]["message"], { role: "user" }>["content"];

interface NewChat {
    content: FirstTurn;
    /** The first turn quotes text strangers wrote: the chat never starts in `full`, where tools run unasked. The person can raise it. */
    neverFull?: true;
    title: string;
}

/** A new chat of the caller's with `content` as its first turn. The app wrote or gathered that turn: its parts say so themselves. */
export const openDevelopChat = async (ctx: MutationCtx, caller: Caller, chat: NewChat): Promise<Id<"threads">> => {
    const { userId } = caller;
    const { now } = ctx;
    // A new chat starts in the owner's default mode (`ownerNewChatMode`), read before the thread is written.
    const permissionMode = await ownerNewChatMode(ctx, userId, async () => chat.neverFull === true || (await callerRestrictsFullBy(ctx, caller)));
    const threadId = await insertThread(ctx.db, {
        createdBy: userId,
        mode: "text",
        ...(permissionMode && { permissionMode }),
        status: "active",
        tags: ["chat", "develop"],
        title: cutText(chat.title, MAX_TITLE_CHARS),
        updatedAt: now,
        userId,
    });
    const created = await ctx.db.get("threads", threadId);

    // The same audit record any other new thread gets (`chat.createThread`, through `lib/document-history.ts`).
    if (created) {
        await ctx.db.insert("documentHistory", {
            attribution: { action: "insert", source: "manual" },
            doc: created,
            documentId: threadId,
            isDeleted: false,
            tableName: "threads",
            ts: now,
            userId,
        });
    }

    await addMessagesHandler(ctx, {
        fromUser: true,
        messages: [{ message: { content: chat.content, role: "user" }, status: "success" }],
        threadId,
        userId,
    });

    return threadId;
};
