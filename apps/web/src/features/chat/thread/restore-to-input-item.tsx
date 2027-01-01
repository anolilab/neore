"use client";

/**
 * "Restore to input" action for a user message: puts its text and attachments
 * back into the composer to edit and send as a new message. Unlike "Edit" it
 * does not rewrite the thread.
 */

import { isGuestTextPart } from "@neore/backend/guest-text";
import { draftFromOfMarks } from "@neore/backend/not-typed-text";
import { isCommandReport } from "@neore/chat-ui/utils/command-report";
import { isViewersOwnMessage } from "@neore/chat-ui/utils/message-author";
import type { FC } from "react";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { extractComposerRestorePayload, requestComposerRestore } from "@/features/chat/core/utils/composer-restore";
import { notTypedMarksOf } from "@/features/chat/core/utils/draft-origin";
import type { UIMessage } from "@/lib/agent";

import { MessageEntry } from "./message-entry";

/** A guest's note the owner sent on: its mark rides on the text part, as the UI part's `providerMetadata`. */
const carriesGuestText = (message: UIMessage): boolean =>
    message.parts.some((part) => part.type === "text" && isGuestTextPart({ providerOptions: part.providerMetadata }));

/**
 * Back into the composer; text the viewer did not type keeps its mark there (an admin's as `impersonated`), so its next
 * send is marked. Another person's message in a shared chat (any the viewer cannot be shown to have sent,
 * `isViewersOwnMessage`) is `collaborator`: sent from here it would read as the viewer's own words.
 */
const restore = (message: UIMessage, viewerId: string | undefined): void => {
    const draftFrom = draftFromOfMarks(notTypedMarksOf(message)) ?? (isViewersOwnMessage(message, viewerId) ? undefined : "collaborator");

    requestComposerRestore({ ...extractComposerRestorePayload(message), ...(draftFrom !== undefined && { draftFrom }) });
};

const RestoreToInputItem: FC<{ message: UIMessage }> = ({ message }) => {
    const { data: sessionData } = useAuthSession();

    // In the composer a guest's words, or a command's output, would go out again as the owner's own.
    if (carriesGuestText(message) || message.parts.some((part) => isCommandReport(part))) {
        return null;
    }

    return <MessageEntry id="restoreInput" onClick={() => restore(message, sessionData?.user?.id)} />;
};

export default RestoreToInputItem;
