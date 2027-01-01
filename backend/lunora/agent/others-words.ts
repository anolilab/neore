/**
 * The lasting mark on a chat that took in words its owner did not write (`threads.othersWordsAt`), and the stamp that says a chat was
 * created while every writer of such words set it (`threads.wordsMarkVersion`). A reader that hands a chat's replies to someone outside
 * the chat (Neore's own tools for a coding agent on the owner's computer, `acp/own-tools-reads.ts`) needs both: a reply can repeat
 * anything the chat took in, so it reads replies only of a chat stamped with the current version and never marked.
 *
 * Positive evidence only: the stamp is written in the insert of the chats a person starts by typing (`createThreadWithInitialMessage`,
 * `createThread`, a local model's first turn), never by a copy, an import, a branch, a side chat, a switch, a worker or a run, so all of
 * those read as marked whatever their rows hold, and so does every chat created before the stamp existed. A writer found later to
 * bring in other words is fixed by raising {@link WORDS_MARK_VERSION}, which turns every chat stamped before into a marked one.
 *
 * The mark is set once and never cleared: not by an unshare, a delete of the row that set it, a `/clear` or a lock. It is set in the
 * transaction of the write that brings the words in, before anyone can read them as clean:
 *
 * - every `messages` write (insert or patch, whoever writes it) of a user row its owner did not wholly type ({@link isOthersUserRow}),
 *   by the triggers here, so no writer has to remember it;
 * - every `threads` write that opens the chat to others (a public link, an organization share, a group chat, a messenger or outside
 *   conversation), by the triggers here;
 * - a grant to a person, an invite and a guest link, which live in `.global()` tables a trigger here cannot reach, by `markOthersWords`
 *   in their writers (`agent/sharing.ts`, `chat/guest-links.ts`);
 * - an assistant row whose text a session that is not the owner's own supplied (an admin acting as them, a browser extension's grant):
 *   a side answer (`chat/aside.ts`), a reply edit (`agent/branches.ts#editAssistantReplyHandler`), a local model's turn or regenerate
 *   (`chat/local-models.ts`);
 * - a run that reads text another member of the person's organization wrote, which leaves no row in the chat (a project they do not
 *   own, its team notes, another's skill, a knowledge hit from a collection someone shared or a file a sign-in not the owner's own
 *   added), by `agent/others-words-mark.ts`, which also marks every chat above a sub-agent's or worker's. The person's own connectors,
 *   web pages and attachments are their own reach.
 */
import type { TriggerBuilder, TriggerCtx } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { carriesQuotedLines, messageCarriesGuestText, promptCannotBeQuoted } from "../chat/lib/attached-text";
import { GOAL_CONTINUATION_AGENT } from "../chat/goals/shared";

/** The mark version a chat must be stamped with to read as clean. Raise it when a writer of other words is found that did not set the mark. */
export const WORDS_MARK_VERSION = 1;

type MarkRow = Pick<Doc<"threads">, "othersWordsAt" | "wordsMarkVersion">;

/** The stamp for the insert of a chat a person starts by typing; nothing else writes it. */
export const wordsMarkStamp = (): { wordsMarkVersion: number } => {
    return { wordsMarkVersion: WORDS_MARK_VERSION };
};

/**
 * Stamps a chat a person started by typing, for a creator that cannot put {@link wordsMarkStamp} in its insert (`chat/functions.ts#createThread`
 * names the chat's fields in a later write). Safe after the insert: the stamp never clears a mark a write in between set.
 */
export const stampWordsMark = async (ctx: Pick<MutationCtx, "db">, threadId: Id<"threads">): Promise<void> => {
    await ctx.db.patch("threads", threadId, wordsMarkStamp());
};

/** Whether a chat may be read as holding only its owner's words and what was written in reply to them. */
export const holdsOnlyOwnersWords = (thread: MarkRow): boolean => thread.wordsMarkVersion === WORDS_MARK_VERSION && thread.othersWordsAt === undefined;

interface MessageRow {
    agentName?: string;
    maskOwner?: string;
    message?: unknown;
    threadId?: string;
    userId?: string;
}

const roleOf = (row: MessageRow): unknown => (row.message as { role?: unknown } | undefined)?.role;

const textsOf = (message: unknown): string[] => {
    const content = (message as { content?: unknown } | undefined)?.content;

    if (typeof content === "string") {
        return [content];
    }

    return Array.isArray(content) ? content.flatMap((part: { text?: unknown }) => (typeof part.text === "string" ? [part.text] : [])) : [];
};

/**
 * Whether a user row holds words its owner did not wholly type: another author or another person's terms, a guest's note or a
 * teammate's steer, an outside agent's or the app's text (a task's or trigger's prompt with its event), a goal's round (the goal and a
 * review written from tool results), any not-typed mark (a prompt link, the desktop shell, a saved prompt, forwarded messages, Restore
 * to input, a browser extension, an admin acting as the owner, any mark not known), and quoted lines (`>`: a quote chip, a rich paste,
 * text selected in a page), which arrive unmarked. A row with no author counts as another's. Any other role is `false`.
 */
export const isOthersUserRow = (row: MessageRow, ownerId: string): boolean => {
    if (roleOf(row) !== "user") {
        return false;
    }

    const message = row.message as Parameters<typeof promptCannotBeQuoted>[0];

    return (
        row.userId !== ownerId ||
        (row.maskOwner !== undefined && row.maskOwner !== ownerId) ||
        row.agentName === GOAL_CONTINUATION_AGENT ||
        messageCarriesGuestText(message) ||
        promptCannotBeQuoted(message) ||
        textsOf(row.message).some((text) => carriesQuotedLines(text))
    );
};

type Writer = Pick<MutationCtx, "db"> | Pick<TriggerCtx, "db">;

/** Sets the mark on a chat that does not carry it yet; a chat already marked keeps its first time. */
export const markOthersWords = async (ctx: Writer, threadId: Id<"threads">, now: number): Promise<void> => {
    const thread = (await ctx.db.get("threads", threadId)) as MarkRow | null;

    if (thread !== null && thread.othersWordsAt === undefined) {
        await ctx.db.patch("threads", threadId, { othersWordsAt: now });
    }
};

/** Chats a sub-agent chain can hold above one child: its depth cap (`SUB_AGENT_MAX_DEPTH`) and one to spare. */
const MAX_LEAD_STEPS = 4;

/**
 * Marks every chat above a sub-agent's or worker's chat, up to the chat the person talks in: what reached the child reaches each of them
 * through its report. A chat that is no child marks nothing.
 */
export const markLeadChain = async (ctx: Pick<MutationCtx, "db">, childThreadId: Id<"threads">, now: number): Promise<void> => {
    let current: string = childThreadId;

    for (let step = 0; step < MAX_LEAD_STEPS; step += 1) {
        const run = await ctx.db
            .query("subAgentRuns")
            .withIndex("by_childThreadId", (q) => q.eq("childThreadId", current))
            .first();
        const lead = run === null ? null : ctx.db.normalizeId("threads", run.parentThreadId);

        if (lead === null) {
            return;
        }

        await markOthersWords(ctx, lead, now);
        current = lead;
    }
};

const markForRow = async (context: TriggerCtx, row: MessageRow): Promise<void> => {
    if (roleOf(row) !== "user" || typeof row.threadId !== "string") {
        return;
    }

    const thread = (await context.db.get("threads", row.threadId)) as (MarkRow & { userId?: string }) | null;

    if (thread === null || thread.othersWordsAt !== undefined) {
        return;
    }

    if (typeof thread.userId !== "string" || isOthersUserRow(row, thread.userId)) {
        await context.db.patch("threads", row.threadId, { othersWordsAt: Date.now() });
    }
};

/** The `messages` triggers: every user row written or rewritten is judged against its chat's owner. */
export const othersWordsMessageTriggers = (t: TriggerBuilder) => {
    return {
        othersWordsMessageInsert: t.afterInsert(async (context, event) => {
            await markForRow(context, event.doc as unknown as MessageRow);
        }),
        othersWordsMessageUpdate: t.afterUpdate(async (context, event) => {
            await markForRow(context, event.doc as unknown as MessageRow);
        }),
    };
};

interface OpenRow extends MarkRow {
    externalThreadId?: string;
    groupChat?: unknown;
    isPublic?: boolean;
    messengerConnectionId?: string;
    orgSharedWith?: string;
    publicAccessToken?: string;
}

/** Whether a chat row is open to someone other than its owner: a public link, an organization share, a group or an outside conversation. */
export const isOpenToOthers = (row: OpenRow): boolean =>
    row.isPublic === true ||
    row.publicAccessToken !== undefined ||
    row.orgSharedWith !== undefined ||
    row.groupChat !== undefined ||
    row.externalThreadId !== undefined ||
    row.messengerConnectionId !== undefined;

const markOpenThread = async (context: TriggerCtx, id: string, row: OpenRow): Promise<void> => {
    if (row.othersWordsAt === undefined && isOpenToOthers(row)) {
        await context.db.patch("threads", id, { othersWordsAt: Date.now() });
    }
};

/** The `threads` triggers: a chat opened to others is marked in the same write. The patch fires them again, and then finds the mark. */
export const othersWordsThreadTriggers = (t: TriggerBuilder) => {
    return {
        othersWordsThreadInsert: t.afterInsert(async (context, event) => {
            await markOpenThread(context, event.id as string, event.doc as unknown as OpenRow);
        }),
        othersWordsThreadUpdate: t.afterUpdate(async (context, event) => {
            await markOpenThread(context, event.id as string, event.doc as unknown as OpenRow);
        }),
    };
};
