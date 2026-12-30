import type { DraftStore } from "@/chat/draft-store";
import type { WriteControlState } from "@/offline/write-gate";

import type { AttachmentList, SentFile } from "./attachment-list";
import { attachmentText } from "./attachment-text";
import { uploadAttachments } from "./upload-attachments";

/** What a press sends: the message box as it stood then, and its files once they are uploaded. */
export interface ComposedMessage {
    /** The mark the text carried at the press. */
    draftFrom?: ReturnType<DraftStore["draftFrom"]>;
    files: ReadonlyArray<SentFile>;
    /** The comments drafted on an agent's diffs: they are not in the message box, which stays as it is. */
    isComments?: boolean;
    /** The app's own words (Continue), not the message box's, which stays as it is. */
    isFixed?: boolean;
    /** Whether the person typed all of the text, as the box said at the press. */
    isTyped?: boolean;
    text: string;
}

/** Presses Send for a message box: uploads its files first, if it has any, and sends only once all of them are on the server. */
export const sendWithAttachments = async ({
    adding,
    announce,
    attachments,
    draft,
    isBlocked,
    send,
}: {
    /** Set while picked files are still on their way into the message: it does not go out without them. */
    adding: string | undefined;
    announce: (message: string) => void;
    attachments: AttachmentList;
    draft: DraftStore;
    /** Whether a send waits: it then says why itself, and nothing is uploaded. */
    isBlocked: boolean;
    send: (message: ComposedMessage) => Promise<void>;
}): Promise<void> => {
    // Asked of the list, not of the render the press came from: a second press before the next one must not start a second upload.
    if (attachments.isUploading()) {
        return;
    }

    // Past the button, which is off: a decided secret's review sends too.
    if (adding !== undefined) {
        announce(adding);

        return;
    }

    // Read at the press: words dictated before it can still arrive while the files upload, and nobody has read those.
    const written = { draftFrom: draft.draftFrom(), isTyped: draft.isTyped(), text: draft.get() };

    // With no files the send runs at once, in the press itself: a hardware Enter's newline is matched against it.
    if (isBlocked || attachments.list().length === 0) {
        await send({ ...written, files: [] });

        return;
    }

    announce(attachmentText().uploading);

    const files = await uploadAttachments(attachments);

    if (files === undefined) {
        const hasFailed = attachments.list().some((file) => file.failure !== undefined);

        // The file itself shows why, which a screen reader does not reach by itself.
        announce(hasFailed ? attachmentText().uploadFailed : attachmentText().canceled);

        return;
    }

    await send({ ...written, files });
};

/** Takes what was sent out of the message box. Words that arrived since the press stay, unsent; they are the person's own. */
export const clearSent = (draft: DraftStore, sent: string): void => {
    const current = draft.get();
    const rest = current.startsWith(sent) ? current.slice(sent.length).trimStart() : "";

    draft.restart(rest);
};

/** The message box's control while its files upload: off, so nobody types into a message that is on its way. */
export const controlWhile = (isUploading: boolean, control: WriteControlState): WriteControlState => {
    if (isUploading) {
        return { disabled: true, reason: attachmentText().uploading };
    }

    return control;
};
