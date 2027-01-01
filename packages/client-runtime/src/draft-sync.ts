import { mayBecomeSecret, secretSpans, secretTokenIds } from "@neore/ai/utils";

/**
 * What a device decides by itself about unsent text that follows a person to their other devices: when to save, what may be saved, and what
 * to do with what arrives. Pure, and the same on the web and on the phone; what the server holds is `backend/lunora/drafts/rules.ts`.
 *
 * The copy on the device is always the truth of that device. Nothing here ever empties or replaces a text the server has not taken.
 */

/** A save waits for a pause this long. */
export const DRAFT_SAVE_PAUSE_MS = 3000;

/** Saves while typing are at least this far apart, however often somebody pauses: at most 180 an hour. */
export const DRAFT_SAVE_SPACING_MS = 20_000;

/** A text longer than this is saved only when its box is left: sent anew at each pause, it would cost the person their data. */
export const DRAFT_SAVE_ON_LEAVE_CHARS = 20_000;

/**
 * How long to wait with the save of a text edited at `editedAt`: until the pause is over and the last save far enough back. `undefined`: not
 * while it is being typed. Leaving the box (blur, another chat, a hidden page, the app in the background) saves at once and asks nothing here.
 */
export const draftSaveDelay = ({
    editedAt,
    length,
    now,
    savedAt,
}: {
    editedAt: number;
    length: number;
    now: number;
    savedAt: number | undefined;
}): number | undefined =>
    length > DRAFT_SAVE_ON_LEAVE_CHARS ? undefined : Math.max(0, editedAt + DRAFT_SAVE_PAUSE_MS - now, (savedAt ?? -Infinity) + DRAFT_SAVE_SPACING_MS - now);

/**
 * What of a text may leave the device now. `held`: it holds a secret, or the token of one that was taken out, so none of it goes and the
 * person is told. `later`: what is at the caret may still become a secret; the next save asks again. The same on leaving the box, where
 * `later` means that the text stays here.
 */
export const draftToSave = (text: string, caret?: number): "held" | "later" | "whole" => {
    if (secretTokenIds(text).length > 0 || secretSpans(text).length > 0) {
        return "held";
    }

    return mayBecomeSecret(text, caret) ? "later" : "whole";
};

/** The text in a box and what the device knows of the draft it is. */
export interface LocalDraft {
    /** The organization it was begun in, sent with each save: its rule holds wherever the text is typed on. */
    begunIn?: string;
    draftId: string;
    /** The person changed it since the server last took it or it was taken from the server. */
    isEdited: boolean;
    /** The stored revision it stands on; none until the server has answered once. */
    revision?: number;
    text: string;
}

/** The open draft of the same chat as the server holds it. */
export interface RemoteDraft {
    draftId: string;
    held?: true;
    revision: number;
    text?: string;
}

/**
 * What to do with a chat's draft that arrives:
 * - `nothing`: it is the one here, or its text stays on the other device.
 * - `adopt`: the words are the same; only the id and the revision are taken.
 * - `fill`: it goes into the box by itself.
 * - `offer`: a line says that there is newer text, and the box stays as it is.
 * - `choose`: both changed. Nothing is uploaded from here until the person chose.
 */
export type DraftArrival = "adopt" | "choose" | "fill" | "nothing" | "offer";

/**
 * Judges a draft that arrives for a chat the person has open. `isTyping`: the caret is in the box. Text goes in by itself only where nobody is
 * writing, or into an empty box.
 *
 * Not for the box of a new chat: each device may have begun a chat of its own, so there another device's draft is only ever offered beside
 * the box, and nothing asks which one is right.
 */
export const judgeArrival = (local: LocalDraft | undefined, remote: RemoteDraft, isTyping: boolean): DraftArrival => {
    if (remote.held === true || remote.text === undefined) {
        return "nothing";
    }

    const isSameDraft = local?.draftId === remote.draftId;

    if (local === undefined || local.text === "") {
        // The box was just sent or emptied here, and the server has not heard of it yet: its own words do not come back.
        return isSameDraft ? "nothing" : "fill";
    }

    if (isSameDraft && local.revision === remote.revision) {
        return "nothing";
    }

    if (local.text === remote.text) {
        return "adopt";
    }

    if (local.isEdited || !isSameDraft) {
        return "choose";
    }

    return isTyping ? "offer" : "fill";
};

/**
 * What becomes of the copy here of a draft that is over. `clear`: it is what was sent, emptied or given up for another version, so it goes; one
 * that was not sent with a way back. `keep`: the person has written on since, here or in a later revision than `ended` names, and it goes on as
 * a draft of its own, under a new id.
 */
export const judgeEnd = (local: LocalDraft, ended: { revision: number }): "clear" | "keep" =>
    local.isEdited || local.revision === undefined || local.revision > ended.revision ? "keep" : "clear";
