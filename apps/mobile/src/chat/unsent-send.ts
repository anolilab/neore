import { ChatError, isClientMessageIdReused, isFileGone, isStartInProgress } from "./chat-api";

/** The rows after a send the server never accepted: its local prompt and reply rows go, since no read will ever confirm them. */
export const withoutUnsentRows = <T extends { id: string }>(rows: T[], ids: ReadonlyArray<string>): T[] => rows.filter((row) => !ids.includes(row.id));

/** How far a send got: nothing went out yet, the start request went out, or the server answered with the started chat. */
export type SendStage = "accepted" | "before-request" | "requested";

/**
 * What a failed send does with its prompt. `accepted`: the chat started; only the reply failed. `keep`: anything else,
 * whether or not the server took it. The prompt is kept as a returned prompt (`returned-prompts.ts`) with its
 * `clientMessageId` ({@link shouldKeepClientMessageId}), so resending it is the same send: the server saves it once and
 * answers a resend of a saved one with its ids (`duplicate: true`).
 */
export const failedSendOutcome = (stage: SendStage): "accepted" | "keep" => {
    if (stage === "accepted") {
        return "accepted";
    }

    return "keep";
};

/** Whether a prompt kept keeps its `clientMessageId` for a resend: not when the server said the id belongs to another request. */
export const shouldKeepClientMessageId = (error: unknown): boolean => !isClientMessageIdReused(error);

/** The notice that ends the reason of a send that may have reached the server: its prompt is kept, and resending it unchanged is safe. */
export const MAY_HAVE_BEEN_SENT_NOTICE = "It may have been sent: it is kept above the message box. Resending it unchanged will not send it twice.";

/** The reason of a message whose send was out when the app was closed: what became of it was never heard. */
export const APP_CLOSED_MESSAGE = `The app was closed while this message was being sent. ${MAY_HAVE_BEEN_SENT_NOTICE}`;

/** The end of the reason of a send whose id the server says is another request's: a resend takes a new id, so the server cannot tell the two are one. */
const MAY_BE_SENT_TWICE_NOTICE = "It may have been sent before: check the chat first, since resending it can send it twice.";

/** The reason of a message with files the server has no longer, which it says only of a message it never saved. */
export const FILES_GONE_MESSAGE = "Its files are no longer on the server. Remove them to send the text.";

/** The reason of a message whose person took its files out. */
export const FILES_REMOVED_MESSAGE = "Its files were removed. Resend sends the text alone.";

/** A send whose first try was still being saved when the wait ran out. */
export const STILL_SENDING_MESSAGE = `The message is still being sent. ${MAY_HAVE_BEEN_SENT_NOTICE}`;

/** The reason of a send stopped before any try that could have been taken: none went out, or each was refused. Nothing was sent. */
export const STOPPED_BEFORE_SENDING_MESSAGE = "The send was stopped before it was sent.";

/** The start of the reason of a send stopped after a try that may have been taken. */
export const STOPPED_MESSAGE = "The send was stopped.";

/**
 * What a screen reader is told once the checks of a send with no reply stream end. The server acknowledged the send (its start
 * answered), so the message is sent whatever became of the reply: only the reply is in question. "The reply is in the chat" is said
 * only when it was found. A send whose start got no answer is never announced here: `failedSendAnnouncement` says it may have been sent.
 */
export const replyCheckAnnouncement = (outcome: "confirmed" | "unconfirmed"): string => {
    if (outcome === "confirmed") {
        return "Message sent. The reply is in the chat.";
    }

    return "Message sent. The reply is not confirmed yet. Open the chat history to check.";
};

/** What a screen reader is told when a send did not go through: certain only when the server refused it or no try went out. */
export const failedSendAnnouncement = (error: unknown, stage: SendStage, hasEarlierTry = false): string => {
    // An earlier try of this prompt may have been saved, whatever this one answered.
    const isCertain = !hasEarlierTry && (stage !== "requested" || (error instanceof ChatError && error.isRefusal));

    return isCertain
        ? "Message not sent. Resend or discard it above the message box."
        : "Could not confirm the message was sent. Resend or discard it above the message box.";
};

/**
 * Whether a try's failure leaves the prompt possibly saved: a try with no answer, or a 409 that says the first try is still saving it,
 * which only a saved-or-saving prompt gets. A refusal says it was not taken. A later try's refusal does not erase this.
 */
export const hasPromptPossiblySaved = (error: unknown): boolean => !(error instanceof ChatError && error.isRefusal);

/**
 * The reason shown for a failed send. One that may have reached the server says whether resending is safe: it is, since
 * the prompt keeps its `clientMessageId`, unless the request was refused. `hasEarlierTry`: an earlier try of this prompt
 * may have been saved, which the refusal of this one says nothing of.
 */
export const failedSendMessage = (
    error: unknown,
    stage: SendStage,
    { hasEarlierTry = false, isAborted = false }: { hasEarlierTry?: boolean; isAborted?: boolean } = {},
): string => {
    const isPossiblySent = hasEarlierTry || (stage === "requested" && hasPromptPossiblySaved(error));

    // A stopped send's error is the abort, not a failure of the request: say only whether a try that may have been taken went out.
    if (isAborted) {
        return isPossiblySent ? `${STOPPED_MESSAGE} ${MAY_HAVE_BEEN_SENT_NOTICE}` : STOPPED_BEFORE_SENDING_MESSAGE;
    }

    if (isStartInProgress(error)) {
        return STILL_SENDING_MESSAGE;
    }

    if (isFileGone(error)) {
        return FILES_GONE_MESSAGE;
    }

    const message = error instanceof Error ? error.message : "Could not send.";

    if (isPossiblySent && !shouldKeepClientMessageId(error)) {
        return `${message} ${MAY_BE_SENT_TWICE_NOTICE}`;
    }

    return isPossiblySent ? `${message} ${MAY_HAVE_BEEN_SENT_NOTICE}` : message;
};
