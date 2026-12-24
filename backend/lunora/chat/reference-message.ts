/**
 * A media request's reference to an image of THIS chat's own messages: `msg:<messageId>:<partIndex>`.
 *
 * A generated image is a stored chat file (`chatFiles`), not a vault `files` or `documents` row, so `chat/reference-gate.ts`
 * can never accept it. This kind is resolved by the server alone: the client names a message and a position, and the server
 * reads the stored object's key from its own rows. The client's URL for such a reference is never used; `/chat/media` replaces
 * it with one signed from the key, and the job reads the bytes by key (`chat/reference-recheck.ts`).
 *
 * A reference holds only if the message is a finished row of the request's own chat, the part exists and pairs with a chat file
 * row (the pairing the `nsfwStatus` loop of `getThreadUIMessages` uses: the n-th media part of the message with the n-th of its
 * `fileIds`), the file is an image still in use, and the screening cleared it. There is no cross-chat claim: the chat is the one
 * the request is already gated on.
 */
import { MAX_REFERENCE_ID_LENGTH, MESSAGE_REFERENCE_PATTERN } from "@neore/ai/models";
import { v } from "lunorash/server";

import { internalQuery } from "../_generated/server";
import { mediaPartsOf, referenceableImageKey } from "./lib/message-reference-ids";
import { MAX_LENGTH } from "../lib/validators";
import { storedRow } from "../lib/stored-row";

export interface MessageReference {
    messageId: string;
    partIndex: number;
}

/** The message and part a `msg:` reference names, or `null` when `id` is not of that kind or is malformed. */
export const parseMessageReference = (id: string): MessageReference | null => {
    if (id.length > MAX_REFERENCE_ID_LENGTH) {
        return null;
    }

    const match = MESSAGE_REFERENCE_PATTERN.exec(id);

    return match ? { messageId: match[1] as string, partIndex: Number(match[2]) } : null;
};

/** Whether `id` is of the `msg:` kind at all (a malformed one is still not a `file:` or `doc:` row, and is refused with it). */
export const isMessageReferenceKind = (id: string): boolean => id.startsWith("msg:");

/** A media request's references told apart by kind, each with its place in the request's list. */
export interface SplitReferences {
    /** The `msg:` ones, resolved by the server. */
    messages: { index: number; reference: MessageReference }[];
    /** Every other kind: `file:` and `doc:` rows, checked by `chat/reference-gate.ts`, with the URL the client sent. */
    others: { id: string; index: number; url: string }[];
}

/**
 * Tells the `msg:` references from the others, keeping each one's place, or `null` when a `msg:` id is malformed or names the same
 * image as an earlier one (the request is refused: the web can only toggle a tick, so a repeat is a client fault, and it would queue
 * the image twice and count twice against the cap). A `file:` or `doc:` id is not judged here: `chat/reference-gate.ts` owns those. Both the request (`chat/http.ts`) and the job's recheck (`chat/reference-recheck.ts`) split with this, and put the answers
 * back with {@link mergeReferences}, so a new kind or a change of order is made once.
 */
export const splitReferences = (ids: ReadonlyArray<string>, urls: ReadonlyArray<string>): SplitReferences | null => {
    const split: SplitReferences = { messages: [], others: [] };
    const seen = new Set<string>();

    for (const [index, id] of ids.entries()) {
        if (!isMessageReferenceKind(id)) {
            split.others.push({ id, index, url: urls[index] ?? "" });

            continue;
        }

        const reference = parseMessageReference(id);

        if (!reference) {
            return null;
        }

        const image = `${reference.messageId}:${reference.partIndex}`;

        if (seen.has(image)) {
            return null;
        }

        seen.add(image);
        split.messages.push({ index, reference });
    }

    return split;
};

/** The answers for the two groups of {@link splitReferences}, back in the request's own order. */
export const mergeReferences = <T>(split: SplitReferences, messageValues: ReadonlyArray<T>, otherValues: ReadonlyArray<T>, empty: T): T[] => {
    const merged: T[] = [];

    for (let index = 0; index < split.messages.length + split.others.length; index += 1) {
        merged.push(empty);
    }

    for (const [position, { index }] of split.messages.entries()) {
        merged[index] = messageValues[position] ?? empty;
    }

    for (const [position, { index }] of split.others.entries()) {
        merged[index] = otherValues[position] ?? empty;
    }

    return merged;
};

/**
 * The stored object key of each reference, in order, or `refused` when any one fails. Runs on the shard the chat's messages live on.
 */
export const messageReferenceKeys = internalQuery
    .input({
        references: v.array(v.object({ messageId: v.string().max(MAX_LENGTH.id), partIndex: v.number() })),
        threadId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.object({ keys: v.array(v.string()), refused: v.boolean() }))
    .query(async ({ args, ctx }) => {
        const refused = { keys: [] as string[], refused: true };
        const keys: string[] = [];
        const threadId = ctx.db.normalizeId("threads", args.threadId);
        const thread = threadId === null ? null : await ctx.db.get("threads", threadId);

        if (!thread || thread.deleted === true || thread.deletedAt !== undefined || thread.deletingAt !== undefined) {
            return refused;
        }

        for (const reference of args.references) {
            const messageId = ctx.db.normalizeId("messages", reference.messageId);
            const message = messageId === null ? null : await ctx.db.get("messages", messageId);

            if (!message || message.threadId !== thread._id || message.status !== "success") {
                return refused;
            }

            const { partIndex } = reference;
            const part = Number.isSafeInteger(partIndex) && partIndex >= 0 ? mediaPartsOf(message.message)[partIndex] : undefined;
            const fileId = message.fileIds?.[partIndex];

            if (!part || fileId === undefined) {
                return refused;
            }

            const file = storedRow(await ctx.db.chatFiles.findFirst({ consistency: "primary", where: { _id: fileId } }));
            const key = referenceableImageKey({ file, part, rowStatus: message.status });

            if (key === null) {
                return refused;
            }

            keys.push(key);
        }

        return { keys, refused: false };
    });
