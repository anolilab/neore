/** The images a composer's draft or a saved prompt hands to a local model. */
import type { PendingAttachment } from "@/features/chat/core/stores/chat-ui-store";

import type { HistoryPart } from "./run-local-turn";
import { imageUrlOf } from "./run-local-turn";

export interface AttachedImages {
    /** The uploaded files, for the saved prompt. */
    fileIds: string[];
    images: (Blob | string)[];
}

/**
 * The draft's attachments as images, or `undefined` when one is something else: a local model takes text and images only.
 * `urlOf` answers for a file restored after a reload, which has an id and no bytes in this browser.
 */
export const attachedImages = async (
    attachments: ReadonlyArray<Pick<PendingAttachment, "file" | "fileId" | "restoredSize" | "type">>,
    urlOf: (fileId: string) => Promise<string | null>,
): Promise<AttachedImages | undefined> => {
    if (attachments.some((attachment) => attachment.type !== "image" || attachment.fileId === undefined)) {
        return undefined;
    }

    const images = await Promise.all(
        attachments.map(async ({ file, fileId, restoredSize }): Promise<Blob | string | null> =>
            restoredSize === undefined ? file : await urlOf(fileId as string),
        ),
    );

    // A file its owner can no longer read (deleted, or in a chat locked since) is not sent as if it were not there.
    if (images.includes(null)) {
        return undefined;
    }

    return { fileIds: attachments.map(({ fileId }) => fileId as string), images: images.filter((image) => image !== null) };
};

/** A saved prompt's images, for a regenerate or an edit of it. */
export const savedPromptImages = (parts: ReadonlyArray<HistoryPart>): string[] => parts.map((part) => imageUrlOf(part)).filter((url) => url !== undefined);
