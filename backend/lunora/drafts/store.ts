/**
 * The rows of `composerDrafts`: how one is found, ended and removed. Nothing here decides who may ask; `functions.ts` does. The text leaves
 * this folder only through its two reads and the person's own export (`access.guard.test.ts` lists every file that may name the table).
 *
 * Rows live on the shard of the person who typed, one a draft. A draft is `open` or, once its message was sent or its box emptied, `ended`:
 * an ended row holds no text and tells a device that was away that its copy is over. A row that is missing says nothing.
 */
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { DRAFT_SYNC } from "../env";
import { decryptKey, encryptKey } from "../lib/encryption";
import { patchRow } from "../lib/patch";
import { DELETE_BATCH } from "./policy";
import { type DraftBase, type DraftEnd, draftExpiry, isBaseOf, isDraftSyncChosen, MAX_NEW_CHAT_DRAFTS } from "./rules";

export type DraftRow = Doc<"composerDrafts">;
type Reader = Pick<QueryCtx, "db">;

const PURPOSE = "drafts";

export const sealDraft = async (text: string): Promise<string> => await encryptKey(text, PURPOSE);

/** The text of an open draft; none for one that is held back on its device. */
export const readDraftBody = async (row: DraftRow): Promise<string | undefined> => (row.text === undefined ? undefined : await decryptKey(row.text, PURPOSE));

export const findDraft = async (ctx: Reader, userId: string, draftId: string): Promise<DraftRow | null> =>
    await ctx.db
        .query("composerDrafts")
        .withIndex("by_user_draft", (q) => q.eq("userId", userId).eq("draftId", draftId))
        .unique();

/** The open drafts of one box, newest first: at most one in a chat, a few in the box for a new chat. An expired one counts as gone. */
export const openDrafts = async (ctx: Pick<QueryCtx, "db" | "now">, userId: string, slot: string): Promise<DraftRow[]> => {
    const { page: rows } = await ctx.db.composerDrafts.findMany({
        limit: MAX_NEW_CHAT_DRAFTS + 1,
        where: { expiresOn: { gt: ctx.now }, slot, state: "open", userId },
    });

    return rows.toSorted((a, b) => b.updatedAt - a.updatedAt);
};

/** What the person chose; `userSettings` is on their shard, so a switch-off and a save are decided one after the other. */
export const readDraftChoice = async (ctx: Reader, userId: string): Promise<{ isOn: boolean; settings: Doc<"userSettings"> | null }> => {
    const settings = await ctx.db
        .query("userSettings")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .unique();

    return { isOn: isDraftSyncChosen(settings?.draftSyncEnabled), settings };
};

/** The last revision that is over where no row tells: the one the device had. It may know of none, and then no other device's copy is over. */
const lastOver = (base: DraftBase): number => base.revision ?? 0;

/**
 * Ends a draft: its text goes, and what is left tells the other devices that their copy is over, and why. A row past its day is ended whoever
 * wrote it last, and then only up to the revision of `base`: what another device added since was not sent.
 */
export const endDraftRow = async (ctx: Pick<MutationCtx, "db" | "now">, row: DraftRow, endedAs: DraftEnd, base: DraftBase): Promise<void> => {
    await patchRow(ctx.db, "composerDrafts", row, {
        draftFrom: undefined,
        endedAs,
        expiresOn: draftExpiry("ended", ctx.now),
        held: undefined,
        left: undefined,
        revision: isBaseOf(row, base) ? row.revision + 1 : lastOver(base),
        state: "ended",
        text: undefined,
        updatedAt: ctx.now,
    });
};

/**
 * Notes a draft the server never saw as over: its first save can still be on the way, and must not bring back what was sent or emptied.
 */
export const noteEndedDraft = async (
    ctx: Pick<MutationCtx, "db" | "now">,
    { base, draftId, endedAs, slot, userId }: { base: DraftBase; draftId: string; endedAs: DraftEnd; slot: string; userId: string },
): Promise<void> => {
    await ctx.db.insert("composerDrafts", {
        draftId,
        endedAs,
        expiresOn: draftExpiry("ended", ctx.now),
        revision: lastOver(base),
        saveId: draftId,
        slot,
        state: "ended",
        updatedAt: ctx.now,
        userId,
    });
};

/** What a send says of the draft its text came from (`ChatStartBody.draft`). */
export interface SentDraft extends DraftBase {
    id: string;
}

const DRAFT_ID = /^[\w-]{8,255}$/u;

/** A request's `draft`. One that cannot be read is left out, never refused: the message matters more than the draft it came from. */
export const parseSentDraft = (value: unknown): SentDraft | undefined => {
    if (typeof value !== "object" || value === null) {
        return undefined;
    }

    const { id, revision, unanswered } = value as { id?: unknown; revision?: unknown; unanswered?: unknown };

    return typeof id === "string" && DRAFT_ID.test(id)
        ? {
              id,
              ...(typeof revision === "number" && Number.isSafeInteger(revision) && { revision }),
              ...(typeof unanswered === "string" && DRAFT_ID.test(unanswered) && { unanswered }),
          }
        : undefined;
};

/**
 * Ends the draft of a message, in the transaction that saves the message: from then on no device shows it. Only the draft the message was
 * written from: when another device has changed it since, that text was not sent and stays.
 *
 * Runs on the shard the message is saved on, which is the sender's own only in their own chat: the caller asks that first.
 */
export const endSentDraft = async (ctx: Pick<MutationCtx, "db" | "now">, userId: string, slot: string, sent: SentDraft): Promise<void> => {
    if (!DRAFT_SYNC) {
        return;
    }

    const { isOn } = await readDraftChoice(ctx, userId);

    if (!isOn) {
        return;
    }

    const row = await findDraft(ctx, userId, sent.id);

    if (row === null) {
        await noteEndedDraft(ctx, { base: sent, draftId: sent.id, endedAs: "sent", slot, userId });
    } else if (row.state === "open" && (row.expiresOn <= ctx.now || isBaseOf(row, sent))) {
        await endDraftRow(ctx, row, "sent", sent);
    }
};

/** Ended drafts one call removes of a chat: they hold no text, and what is left of a long chat's expires. */
const ENDED_BATCH = 200;

/**
 * Removes what the server holds of a chat's box: the chat is deleted, locked or made temporary. By the chat alone, since the rows of its
 * box are its owner's, on this shard. A box has one open draft, so one call takes every text.
 */
export const deleteDraftsOfThread = async (ctx: Pick<MutationCtx, "db">, threadId: string): Promise<void> => {
    const { page: open } = await ctx.db.composerDrafts.findMany({ limit: DELETE_BATCH, where: { slot: threadId, state: "open" } });
    const { page: ended } = await ctx.db.composerDrafts.findMany({ limit: ENDED_BATCH, where: { slot: threadId, state: "ended" } });

    for (const row of [...open, ...ended]) {
        await ctx.db.delete("composerDrafts", row._id);
    }
};
