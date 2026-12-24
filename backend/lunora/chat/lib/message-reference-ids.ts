/**
 * The server's own id for each image of a chat's messages, as a media request names it (`msg:<rowId>:<n>`, resolved by
 * `chat/reference-message.ts`).
 *
 * The thread query merges the rows of one turn into one UI message, so a client cannot tell which row an image came from: counting
 * the parts itself names the wrong row for an image of a later row. The query walks the stored rows instead, pairs the n-th media
 * part of each row with the n-th of its `fileIds` (the pairing the resolver reads) and stamps the id on the UI part.
 *
 * What makes an image referenceable is ONE function, {@link referenceableImageKey}, which the stamper here and the resolver
 * (`messageReferenceKeys`) both call, so an image is offered exactly when the server would take it.
 */
import type { QueryCtx as QueryContext } from "../../_generated/server";
import { toStorageRef } from "../../lib/storage-ref";

/** The row fields the walk reads. */
export interface ReferenceRow {
    _id: string;
    fileIds?: ReadonlyArray<string>;
    message?: unknown;
    order: number;
    status: string;
    stepOrder: number;
}

/** A UI message as the walk reads it: its turn and its parts. */
export interface ReferenceUIMessage {
    order?: number;
    parts: ReadonlyArray<unknown>;
    role: string;
}

/** What the screening may have said of a file that is still offered: cleared, or never judged (a row from before it). */
const OFFERED = new Set<string | undefined>(["safe", undefined]);

/** The fields of a `chatFiles` row the decision reads. */
export interface ReferenceFile {
    discardingAt?: number | null;
    mediaType: string;
    nsfwStatus?: string | null;
    storageId: string;
}

export interface MediaPart {
    data?: unknown;
    image?: unknown;
    type: string;
}

const isMediaPart = (part: unknown): part is MediaPart =>
    typeof part === "object" && part !== null && ((part as { type?: unknown }).type === "file" || (part as { type?: unknown }).type === "image");

/** The media parts of a stored row's `message`, in order: the n-th pairs with the n-th of the row's `fileIds`. */
export const mediaPartsOf = (message: unknown): MediaPart[] => {
    const { content } = (message ?? {}) as { content?: unknown };

    return Array.isArray(content) ? content.filter((part) => isMediaPart(part)) : [];
};

/** The part's own value (`storage:<key>`, or an older signed URL that holds the key in its path). */
const partValue = (part: MediaPart): string | undefined => {
    const value = part.data ?? part.image;

    return typeof value === "string" ? value : undefined;
};

/**
 * The stored object key of a media part when it may be named as a reference, or `null`. A row must be finished; its file must exist,
 * not be discarding, be an image, and be cleared by the screening (`safe` or never judged); and the part must be that file's own
 * object (a pairing that drifted, a tool result's file joined to `fileIds`, is refused, not guessed). The one decision: the resolver
 * answers with it and the thread query offers an id by it.
 */
export const referenceableImageKey = ({
    file,
    part,
    rowStatus,
}: {
    file: ReferenceFile | null | undefined;
    part: MediaPart;
    rowStatus: string;
}): string | null => {
    if (rowStatus !== "success" || !file || (file.discardingAt !== undefined && file.discardingAt !== null)) {
        return null;
    }

    if (!file.mediaType.startsWith("image/") || !OFFERED.has(file.nsfwStatus ?? undefined)) {
        return null;
    }

    const value = partValue(part);

    return value !== undefined && (value === toStorageRef(file.storageId) || value.includes(file.storageId)) ? file.storageId : null;
};

const rowContent = (row: ReferenceRow): { role: unknown } => {
    const { role } = (row.message ?? {}) as { role?: unknown };

    return { role };
};

/** The chat files of `fileIds` by id, in one read: `chatFiles` is `.global()`, so each read is a D1 round trip. */
export const loadChatFiles = async (context: Pick<QueryContext, "db">, fileIds: ReadonlyArray<string>): Promise<Map<string, ReferenceFile>> => {
    const files = new Map<string, ReferenceFile>();
    const wanted = [...new Set(fileIds)];

    if (wanted.length === 0) {
        return files;
    }

    const { page } = await context.db.chatFiles.findMany({ where: { _id: { in: wanted as never } } });

    for (const file of page) {
        files.set(file._id as string, file as unknown as ReferenceFile);
    }

    return files;
};

/** The chat file ids of the rows' media parts, for one screening read together with the page's own. */
export const referenceFileIds = (rows: ReadonlyArray<ReferenceRow>): string[] => rows.flatMap((row) => row.fileIds ?? []);

/**
 * Stamps `referenceId` on the media parts of the assistant UI messages in `messages`, in place, for each image the resolver would take.
 * `files` is the chat files by id: a file with no row there is never offered.
 */
export const stampReferenceIds = (
    messages: ReadonlyArray<ReferenceUIMessage>,
    rows: ReadonlyArray<ReferenceRow>,
    files: ReadonlyMap<string, ReferenceFile>,
): void => {
    const rowsByOrder = new Map<number, ReferenceRow[]>();

    for (const row of rows) {
        const { role } = rowContent(row);

        if (role === "user" || role === "system") {
            continue;
        }

        rowsByOrder.set(row.order, [...(rowsByOrder.get(row.order) ?? []), row]);
    }

    for (const message of messages) {
        const turn = message.role === "assistant" && message.order !== undefined ? rowsByOrder.get(message.order) : undefined;

        if (!turn) {
            continue;
        }

        const slots = turn
            .toSorted((a, b) => a.stepOrder - b.stepOrder)
            .flatMap((row) =>
                mediaPartsOf(row.message).map((part, index) => {
                    const fileId = row.fileIds?.[index];

                    return {
                        id: `msg:${row._id}:${String(index)}`,
                        key: referenceableImageKey({ file: fileId === undefined ? undefined : files.get(fileId), part, rowStatus: row.status }),
                    };
                }),
            );
        const parts = message.parts.filter((part) => isMediaPart(part));

        // The UI message holds exactly the media parts of its rows; any other count means the two disagree, and nothing is stamped.
        if (parts.length !== slots.length) {
            continue;
        }

        for (const [position, part] of parts.entries()) {
            const slot = slots[position];
            const { url } = part as { url?: unknown };
            const tail = slot?.key?.split("/").at(-1);

            // The shown part must also be that object: its signed URL still holds the key's last segment.
            if (slot?.key && tail && typeof url === "string" && url.includes(tail)) {
                (part as { referenceId?: string }).referenceId = slot.id;
            }
        }
    }
};
