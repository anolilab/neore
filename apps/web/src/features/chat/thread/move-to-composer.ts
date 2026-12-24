/**
 * Moves what the person had put into an `askUser` card into the composer of its chat, when they dismiss the card instead of
 * answering: the typed text goes after any draft already there, and each uploaded file becomes a composer attachment, as a
 * restored draft's does. In split view only the focused pane owns the composer, so another chat's lands in its parked draft.
 */

import { stripHiddenText } from "@neore/ai/utils";

import type { PendingAttachment } from "@/features/chat/core/stores/chat-ui-store";
import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { fromStoredAttachment } from "@/features/chat/core/stores/prompt-queue-store";
import { peekComposerDraft, saveComposerDraft } from "@/features/chat/split/composer-drafts";
import { isOwnerLive, restoreLiveComposerFor } from "@/features/chat/split/pane-state";

import type { AttachedFile } from "./use-ask-user-attachments";

const appended = (draft: string, text: string): string => {
    if (text === "") {
        return draft;
    }

    return draft.trim() === "" ? text : `${draft}\n\n${text}`;
};

/** The files the draft does not hold yet: the server dedupes uploads by content, so the same file may be there already. */
const withFiles = (attachments: ReadonlyArray<PendingAttachment>, files: ReadonlyArray<AttachedFile>): PendingAttachment[] => {
    const held = new Set(attachments.map((attachment) => attachment.fileId));
    const added = files
        .filter((file) => !held.has(file.fileId))
        .map((file, index) => fromStoredAttachment({ ...file, kind: file.mediaType.startsWith("image/") ? "image" : "document" }, index));

    return [...attachments, ...added];
};

export const moveToComposer = (threadId: string, text: string, files: ReadonlyArray<AttachedFile>): void => {
    if (isOwnerLive(threadId)) {
        // The chat's parked draft first, or writing into the empty composer would hide it.
        restoreLiveComposerFor(threadId);

        const { composerAttachments, composerText, setComposerText } = useChatUIStore.getState();

        useChatUIStore.setState({ composerAttachments: withFiles(composerAttachments, files) });
        setComposerText(appended(composerText, text));

        return;
    }

    const parked = peekComposerDraft(threadId);

    saveComposerDraft(threadId, {
        ...parked,
        composerAttachments: withFiles(parked?.composerAttachments ?? [], files),
        composerText: appended(parked?.composerText ?? "", stripHiddenText(text).text),
    });
};
