/**
 * Text the person ATTACHED to a message rather than typed: a document's extracted text and a browser page the
 * extension captured. `/chat/start` and the edit path put both into the user message as plain text parts, so
 * nothing else marks them as content the person did not write — the quick check for low-risk tool calls
 * (`low-risk-approval.ts`) reads this to refuse a run that carries any.
 *
 * Recognised by the label each shape opens with (so history saved before this existed is covered) and, for a page,
 * by its structural marker. A person typing a label by hand is refused too, which only ever asks them.
 */
import { storedOrigin } from "../../acp/lib/stored-origin";
import type { PromptOrigin } from "../../acp/validators";
import {
    ATTACHED_DOCUMENT_LABEL,
    DOCUMENT_LABEL_PREFIX,
    isAppWrittenPart,
    isDocumentLabelLine,
    isOutsideAgentPart,
    isPlaceholderPart,
} from "../../lib/attached-parts";
import { hasLiveDocumentJob } from "../../lib/document-job-id";
import { extractionFailureNote } from "../../lib/extraction-reason";
import { guestNoteIdOf, isGuestTextPart } from "../../lib/guest-text";
import { hasNotTypedMarks, isUnclaimedByComputer, type NotTypedMarks, notTypedMarksOfMessage } from "../../lib/not-typed-text";
import { PAGE_CONTEXT_LABEL } from "./page-context";
import { isVoiceTranscriptPart } from "../../lib/voice-transcript";

/** The text part that carries one attached document's extracted text into the user message. */
export const documentTextPart = (filename: string | undefined, extractedText: string): { text: string; type: "text" } => {
    // One line, so a stored label can be told from typed text by its shape (`isStoredAttachmentText`).
    const name = filename?.replaceAll(/\s+/gu, " ").trim();
    const label = name ? `${DOCUMENT_LABEL_PREFIX} ${name}]` : ATTACHED_DOCUMENT_LABEL;

    return { text: `${label}\n\n${extractedText}`, type: "text" };
};

/** Office and e-book types a model cannot be trusted to open as a file; a failed extraction of one is told to it as a note. Text, images and PDFs keep their raw part. */
const NEEDS_EXTRACTION = new Set([
    "application/epub+zip",
    "application/msword",
    "application/rtf",
    "application/vnd.ms-excel",
    "application/vnd.ms-powerpoint",
    "application/vnd.oasis.opendocument.presentation",
    "application/vnd.oasis.opendocument.spreadsheet",
    "application/vnd.oasis.opendocument.text",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
]);

/**
 * The note that replaces a document whose text could not be read, so the model is told rather than handed a DOCX, PPTX, ODT or
 * XLSX it may not open. `undefined` for a document that was read, one still being read, and any type a model reads as the file (text, images, PDFs).
 * It opens with the document label, so it counts as attached text like the text it stands in for (`isAttachedLine`).
 */
export const unreadDocumentPart = (
    filename: string | undefined,
    file: { extractionJobId?: string; extractionReason?: unknown; extractionStatus?: string; isTooLargeToSend?: boolean; mediaType?: string },
): { text: string; type: "text" } | undefined => {
    // A file too large to send gets a note whatever its type, and before its reading has ended.
    if (file.isTooLargeToSend && file.extractionStatus !== "failed") {
        return documentTextPart(
            filename,
            `${filename ?? "This document"} had not been read yet when this message was sent, and is too large to send as a file, so its contents are not included.`,
        );
    }

    if (file.extractionStatus !== "failed" || !(file.isTooLargeToSend || NEEDS_EXTRACTION.has((file.mediaType ?? "").toLowerCase()))) {
        return undefined;
    }

    return documentTextPart(filename, extractionFailureNote(filename, file.extractionReason, hasLiveDocumentJob(file)));
};

/**
 * What one attached file becomes in the user message: an image as itself, a document's text (`text`, read under the message's
 * budget) with its label, the note of a document that could not be read, or else the raw file. `text` and `unread` are placed
 * at the front of the message by `/chat/start` and at the end by an edit; `kind` says which.
 */
export const attachmentContentPart = (attachment: {
    filename: string | undefined;
    filePart?: object;
    imagePart?: object;
    text?: string;
    unread?: { text: string; type: "text" };
}): { kind: "file" | "image" | "text" | "unread"; part: object } | undefined => {
    if (attachment.imagePart && Object.keys(attachment.imagePart).length > 0) {
        return { kind: "image", part: attachment.imagePart };
    }

    if (attachment.text) {
        return { kind: "text", part: documentTextPart(attachment.filename, attachment.text) };
    }

    if (attachment.unread) {
        return { kind: "unread", part: attachment.unread };
    }

    return attachment.filePart && Object.keys(attachment.filePart).length > 0 ? { kind: "file", part: attachment.filePart } : undefined;
};

/** Whether one line opens with an attachment's label. */
export const isAttachedLine = (line: string): boolean => {
    const trimmed = line.trimStart();

    return trimmed.startsWith(DOCUMENT_LABEL_PREFIX) || trimmed.startsWith(ATTACHED_DOCUMENT_LABEL) || trimmed.startsWith(PAGE_CONTEXT_LABEL);
};

/** A label at the start of any line: an attachment can follow typed text in the same string (messenger). */
export const isAttachedContentText = (text: string): boolean => text.split("\n").some((line) => isAttachedLine(line));

/**
 * Whether a text holds an attachment's stored label, for a reader that REPLACES the text (a snapshot). Stricter than
 * {@link isAttachedContentText}, which only refuses to trust a message: a line that merely starts with `[Document:` and
 * has no closing bracket is typed text and stays, so a prompt that quotes the label is not erased.
 */
export const isStoredAttachmentText = (text: string): boolean =>
    text.split("\n").some((line) => isDocumentLabelLine(line) || line.trimStart().startsWith(PAGE_CONTEXT_LABEL));

interface MessageLike {
    content?: unknown;
    role?: unknown;
}

/** A guest's note the owner sent on, marked as not the owner's words (`lib/guest-text.ts`); the mark only ever restricts. */
export const guestTextPart = (
    text: string,
    noteId: string | true,
): { providerOptions: { neore: { guestText: string | true } }; text: string; type: "text" } => {
    return { providerOptions: { neore: { guestText: noteId } }, text, type: "text" };
};

/** The note id a stored user message's guest text carries, so an edit of it keeps the mark; `undefined` for the owner's own. */
export const guestNoteIdOfMessage = (message: MessageLike | undefined): string | true | undefined => {
    if (message?.role !== "user" || !Array.isArray(message.content)) {
        return undefined;
    }

    const parts = message.content as ReadonlyArray<{ providerOptions?: unknown }>;

    // A mark without an id (`true`) is kept as it is.
    return parts.map((part) => guestNoteIdOf(part)).find((id) => id !== undefined) ?? (parts.some((part) => isGuestTextPart(part)) ? true : undefined);
};

/** Whether a stored user message carries guest text the owner sent on (memory never mines it). */
export const messageCarriesGuestText = (message: MessageLike | undefined): boolean => {
    if (message?.role !== "user" || !Array.isArray(message.content)) {
        return false;
    }

    return (message.content as ReadonlyArray<{ providerOptions?: unknown }>).some((part) => isGuestTextPart(part));
};

const hasPageMarker = (part: { providerOptions?: unknown }): boolean => {
    const options = part.providerOptions as { neore?: { pageContext?: unknown } } | undefined;

    return Boolean(options?.neore?.pageContext);
};

type ContentPart = { providerOptions?: unknown; text?: unknown; type?: unknown };

/** Whether a part is attached document or page text, or what a recording says, rather than something the person typed. */
const isAttachedPart = (part: ContentPart): boolean =>
    hasPageMarker(part) || isVoiceTranscriptPart(part) || (part.type === "text" && typeof part.text === "string" && isAttachedContentText(part.text));

/** Whether any user message carries attached document or page text. */
export const messagesCarryAttachedText = (messages: ReadonlyArray<MessageLike>): boolean =>
    messages.some((message) => {
        if (message.role !== "user") {
            return false;
        }

        if (typeof message.content === "string") {
            return isAttachedContentText(message.content);
        }

        if (!Array.isArray(message.content)) {
            return false;
        }

        return (message.content as ReadonlyArray<ContentPart>).some((part) => isAttachedPart(part));
    });

const BLANK_LINE_RE = /^\s*$/u;

/** Any line that opens like a quote (the composer's quote action puts text from an assistant reply in this form, and a space
 * after the marker is optional, so `>I prefer trains` is quoted too), read loosely so a check that fails closed misses none: any
 * leading space (a tab, a no-break space), an escaped `\>` (how a pasted `&gt;` line comes through the composer) or a full-width
 * `＞`. */
const LOOSE_QUOTED_LINE_RE = /^\s*\\?[>＞]/u;

/**
 * Whether the text holds a blockquote: a forward (`features/chat/forward`), the composer's quote of a reply and a rich
 * paste of a quote all reach the user row as `>` lines with no mark, so a quote is never read as the person's own words.
 * A plain-text paste carries no marker and is not seen here.
 */
export const carriesQuotedLines = (text: string): boolean => text.split("\n").some((line) => LOOSE_QUOTED_LINE_RE.test(line));

/**
 * Which lines are part of a blockquote: those with the marker, and the lines that run on from them without one (a quoted
 * paragraph's lazy continuation in Markdown) until a blank line ends it.
 */
const quotedLines = (lines: ReadonlyArray<string>): boolean[] => {
    let inQuote = false;

    return lines.map((line) => {
        // As loosely as `carriesQuotedLines`: a line that marks the chat as holding a quote is never kept as typed words.
        if (LOOSE_QUOTED_LINE_RE.test(line)) {
            inQuote = true;
        } else if (BLANK_LINE_RE.test(line)) {
            inQuote = false;
        }

        return inQuote;
    });
};

const LEADING_NEWLINES_RE = /^\n+/u;

/** The text without its blockquote lines: quoted words came from elsewhere, not from the person's own typing. */
export const withoutQuotedLines = (text: string): string => {
    const lines = text.split("\n");
    const quoted = quotedLines(lines);

    return lines
        .filter((_, index) => !quoted[index])
        .join("\n")
        .replace(LEADING_NEWLINES_RE, "");
};

/** The text with each blockquote line blanked to spaces of its length, so every other word keeps its offset. */
export const blankQuotedLines = (text: string): string => {
    const lines = text.split("\n");
    const quoted = quotedLines(lines);

    return lines.map((line, index) => (quoted[index] ? " ".repeat(line.length) : line)).join("\n");
};

/**
 * The lines messenger writes about a received attachment into the caption's part (`messenger/media.ts`): a voice
 * transcript's label, a voice message or file it could not read, a file it cannot show the model. Read as such only in
 * a part messenger wrote ({@link messengerTextPart}): typed into the composer, the same line is the person's own words.
 */
const MESSENGER_ATTACHMENT_LINE_RE = /^\s*\[(?:Voice message[ :\]]|Attached file: |Attachment(?: "[^\n]*")? not read: )/u;

/**
 * The text part messenger saves a received message in: the caption with the lines it writes about the attachments
 * (`messenger/media.ts#ingestAttachments`). The mark tells {@link typedTextOf} those lines are not typed.
 */
export const messengerTextPart = (text: string): { providerOptions: { neore: { messenger: true } }; text: string; type: "text" } => {
    return { providerOptions: { neore: { messenger: true } }, text, type: "text" };
};

/** Whether one stored part is messenger's text (`messengerTextPart`). */
const isMessengerPart = (part: ContentPart): boolean => {
    const options = part.providerOptions as { neore?: { messenger?: unknown } } | undefined;

    return options?.neore?.messenger === true;
};

/**
 * The typed lines of one text: up to the first attachment label (or, in messenger's text, its first attachment line),
 * without quoted lines.
 */
const typedLinesOf = (text: string, messengerLines: boolean): string => {
    const lines = text.split("\n");
    const end = lines.findIndex((line) => isAttachedLine(line) || (messengerLines && MESSENGER_ATTACHMENT_LINE_RE.test(line)));

    return withoutQuotedLines(end === -1 ? text : lines.slice(0, end).join("\n")).trimEnd();
};

export interface TypedTextOptions {
    /**
     * The message came in through messenger, so its unmarked text parts are read as messenger's text too: a row saved
     * before {@link messengerTextPart} marked it (the typed-text backfill learns this from the thread).
     */
    messengerOrigin?: boolean;
}

/**
 * What the person TYPED into a user message: its text without attached documents, a captured page, a voice note's transcript, a guest's
 * note, an outside agent's text, a prompt the app wrote, the app's placeholders or a quoted block, each typed part kept as its own paragraph.
 * Typed words can come before an attachment in one text (messenger puts the caption and its attachment lines in one
 * part): they are kept, and the rest is dropped from the first label on. Messenger's own attachment lines end the typed
 * words only in its marked part (`messengerTextPart`) or with `options.messengerOrigin`.
 * A memory quotes only this (`memory/evidence.ts`), and the composer's prompt search indexes, lists and matches only this
 * (stored as `messages.typedText` by `agent/shared.ts#typedTextColumn`), so a sentence from an upload or a quote is never
 * shown as their words.
 */
export const typedTextOf = (message: MessageLike | undefined, options: TypedTextOptions = {}): string => {
    if (message?.role !== "user") {
        return "";
    }

    const messengerOrigin = options.messengerOrigin === true;

    if (typeof message.content === "string") {
        return typedLinesOf(message.content, messengerOrigin);
    }

    if (!Array.isArray(message.content)) {
        return "";
    }

    return (message.content as ReadonlyArray<ContentPart>)
        .flatMap((part) => {
            const typed = isTypedPart(part) ? typedLinesOf(part.text, messengerOrigin || isMessengerPart(part)) : "";

            return typed.trim() === "" ? [] : [typed];
        })
        .join("\n\n");
};

/** Whether something says that somebody or something else wrote part of the prompt. A prompt a computer saved without saying who typed it (`computer`) passes. */
const isFromElsewhere = (message: MessageLike | undefined): boolean => {
    const marks = notTypedMarksOfMessage(message);

    return messageCarriesOutsideAgentText(message) || messageCarriesAppWrittenText(message) || (hasNotTypedMarks(marks) && !isUnclaimedByComputer(marks));
};

/**
 * Whether a prompt row cannot back a memory at all: an outside agent or the app wrote part of it, or it carries a not-typed mark
 * (`lib/not-typed-text.ts`: a prompt link, the desktop shell, an extension's relay, an admin acting as the owner). Those words
 * reach the row as the owner's own without being typed by them. Read over the whole row, not per part: the extractor reads the
 * whole prompt, so a marked part beside a typed one could still supply a claim that the typed part's words then back. Both
 * ends of a run (`execute.ts`, `recover-finished-reply.ts`) send an empty quotable prompt for such a row, so only steers the
 * owner typed into the run count.
 */
export const promptCannotBeQuoted = (message: MessageLike | undefined): boolean =>
    isFromElsewhere(message) || isUnclaimedByComputer(notTypedMarksOfMessage(message));

/**
 * What {@link promptCannotBeQuoted} says, for the owner's own view of their chat (its title, the issues it links), never for a reader that quotes the words as
 * theirs. In a chat on a computer (`onComputer`) a prompt nobody said they typed, from an imported session or an older app, still counts there.
 */
export const promptCannotNameChat = (message: MessageLike | undefined, { onComputer }: { onComputer: boolean }): boolean =>
    onComputer ? isFromElsewhere(message) : promptCannotBeQuoted(message);

/**
 * Whether one stored part of a user message may hold the person's typing: a text part that is no captured page, no
 * guest's note, no outside agent's text, no prompt the app wrote and no placeholder. {@link typedTextOf}, the one reader of typed words,
 * reads only these parts, and only up to an attachment label in them.
 */
const isTypedPart = (part: ContentPart): part is ContentPart & { text: string } =>
    part.type === "text" &&
    typeof part.text === "string" &&
    !hasPageMarker(part) &&
    !isVoiceTranscriptPart(part) &&
    !isGuestTextPart(part) &&
    !isOutsideAgentPart(part) &&
    !isAppWrittenPart(part) &&
    !isPlaceholderPart(part);

/**
 * A text part an outside agent (the public API) sent: the person did not write it, so no quote may name it as their words.
 * Stored on the part itself (`providerOptions.neore.outsideAgent`), so the saved prompt carries the mark with no column.
 */
export const outsideAgentTextPart = (text: string): { providerOptions: { neore: { outsideAgent: true } }; text: string; type: "text" } => {
    return { providerOptions: { neore: { outsideAgent: true } }, text, type: "text" };
};

/**
 * An outside agent's text ({@link outsideAgentTextPart}) that nobody typed in a chat on a computer: what sent it goes with it, for the person to see who
 * wrote it, and the not-typed mark, which an edit, a resend and a recalled prompt keep. That mark is the one of any text from a sign-in that is not the
 * person's own (`extension`): it only restricts, and a kind of its own would not fit the marks already stored.
 */
export const originTextPart = (
    text: string,
    origin: PromptOrigin,
): { providerOptions: { neore: { notTyped: NotTypedMarks; origin: PromptOrigin; outsideAgent: true } }; text: string; type: "text" } => {
    return { providerOptions: { neore: { notTyped: { draft: "extension" }, origin: storedOrigin(origin), outsideAgent: true } }, text, type: "text" };
};

/** What sent a stored message, or undefined for one the person sent: the one question whether nobody typed it. A kind this build does not know counts too. */
export const promptOriginOf = (message: { content?: unknown } | undefined): PromptOrigin | undefined =>
    (Array.isArray(message?.content) ? (message.content as ReadonlyArray<ContentPart>) : [])
        .map((part) => (part.providerOptions as { neore?: { origin?: PromptOrigin } } | undefined)?.neore?.origin)
        .find((origin) => typeof origin === "object" && origin !== null);

/**
 * A prompt nobody typed that the person sends again, as it was or edited: their own act, so no outside agent's text, but what sent it first stays with it and it
 * was not typed.
 */
export const sentAgainTextPart = (
    text: string,
    origin: PromptOrigin,
    marks: NotTypedMarks,
): { providerOptions: { neore: { notTyped: NotTypedMarks; origin: PromptOrigin } }; text: string; type: "text" } =>
    withOrigin({ text, type: "text" }, origin, marks);

/** `part` as {@link sentAgainTextPart} saves it, with what its `providerOptions.neore` already holds. */
export const withOrigin = <P extends object>(
    part: P,
    origin: PromptOrigin,
    marks: NotTypedMarks,
): P & { providerOptions: { neore: { notTyped: NotTypedMarks; origin: PromptOrigin } } } => {
    const { neore } = ((part as { providerOptions?: unknown }).providerOptions ?? {}) as { neore?: Record<string, unknown> };

    return { ...part, providerOptions: { neore: { ...neore, notTyped: { draft: "extension", ...marks }, origin: storedOrigin(origin) } } };
};

/** Whether a stored user message carries an outside agent's text (`outsideAgentTextPart`). */
export const messageCarriesOutsideAgentText = (message: MessageLike | undefined): boolean => {
    if (message?.role !== "user" || !Array.isArray(message.content)) {
        return false;
    }

    return (message.content as ReadonlyArray<ContentPart>).some((part) => isOutsideAgentPart(part));
};

/** `message` with its text marked as an outside agent's ({@link outsideAgentTextPart}), beside whatever marks its parts have. */
export const asOutsideAgentText = <M extends { content?: unknown }>(message: M): M => {
    const parts = (typeof message.content === "string" ? [{ text: message.content, type: "text" }] : message.content) as ReadonlyArray<ContentPart>;

    return {
        ...message,
        content: parts.map((part) => {
            if (part.type !== "text") {
                return part;
            }

            const options = part.providerOptions as { neore?: object } | undefined;

            return { ...part, providerOptions: { ...options, neore: { ...options?.neore, outsideAgent: true } } };
        }),
    };
};

/**
 * Who wrote the task whose run a prompt is: `key`, an API key (`tasks:write`), so its words are a key's; `owner`, the person, with nothing of others beside
 * them. Unset for every other prompt the app writes, and for a task from before this was kept.
 */
export type TaskAuthor = "key" | "owner";

const taskAuthorOf = (message: MessageLike | undefined): TaskAuthor | undefined =>
    (Array.isArray(message?.content) ? (message.content as ReadonlyArray<ContentPart>) : [])
        .map((part) => (part.providerOptions as { neore?: { taskBy?: TaskAuthor } } | undefined)?.neore?.taskBy)
        .find((author) => author !== undefined);

/**
 * Whether a stored prompt holds a stranger's words, for a chat that goes on with an agent on a computer: what nobody typed there ({@link promptOriginOf}), what an
 * API key sent in the cloud, which names no key ({@link outsideAgentTextPart}), and any prompt of a copied chat, since a copy does not say which of them a key wrote.
 */
export const isStrangersPrompt = (message: MessageLike | undefined): boolean =>
    promptOriginOf(message) !== undefined || messageCarriesOutsideAgentText(message) || notTypedMarksOfMessage(message).draft === "collaborator";

/**
 * Whether a stored prompt holds what an API key sent: on a computer its origin says so, on a cloud model the outside agent's mark, in a run the mark of a task a key
 * made. A copy of a shared chat does not say which of its prompts a key wrote, so each of them counts.
 */
export const isKeyPrompt = (message: MessageLike | undefined): boolean => {
    const origin = promptOriginOf(message);

    if (origin !== undefined) {
        return origin.kind === "api_key";
    }

    // A copy's rows are a guest's text with no note, and a collaborator's; the mark alone is also on what a person put back into the box (`restore-to-input-item.tsx`).
    const isCopied = notTypedMarksOfMessage(message).draft === "collaborator" && guestNoteIdOfMessage(message) === true;

    return messageCarriesOutsideAgentText(message) || taskAuthorOf(message) === "key" || isCopied;
};

type AppWrittenTextPart = { providerOptions: { neore: { appWritten: true; commandOutput?: true; taskBy?: TaskAuthor } }; text: string; type: "text" };

/**
 * A prompt the app wrote and saves as a user row though no person typed it in the composer: a task's instructions, a
 * trigger's rendered template, a sub-agent's or worker's brief, an eval case, a goal round's instruction and a pull request
 * chat's opening message. Stored on the part (`providerOptions.neore.appWritten`), so `typedTextOf` leaves it out: the row
 * has no `typedText`, no prompt search lists it, and no memory quotes it ({@link promptCannotBeQuoted}).
 */
export const appWrittenTextPart = (text: string, taskBy?: TaskAuthor, marks?: { commandOutput?: true }): AppWrittenTextPart => {
    return { providerOptions: { neore: { appWritten: true, ...(taskBy !== undefined && { taskBy }), ...marks } }, text, type: "text" };
};

/** A user message holding only {@link appWrittenTextPart}, as a run's `prompt` (it is saved as given). */
export const appWrittenPrompt = (text: string, taskBy?: TaskAuthor, marks?: { commandOutput?: true }): [{ content: [AppWrittenTextPart]; role: "user" }] => [
    { content: [appWrittenTextPart(text, taskBy, marks)], role: "user" },
];

/**
 * A background command's report that woke the chat (`devices/wake.ts`): nobody typed it, and it quotes what a computer
 * printed. A stored part carries the mark under `providerOptions`, a served one under `providerMetadata`.
 */
export const isCommandOutputPart = (part: { providerMetadata?: unknown; providerOptions?: unknown }): boolean =>
    [part.providerMetadata, part.providerOptions].some((meta) => (meta as { neore?: { commandOutput?: unknown } } | undefined)?.neore?.commandOutput === true);

/** Whether a stored message is a command's report ({@link isCommandOutputPart}). */
export const messageCarriesCommandOutput = (message: MessageLike | undefined): boolean =>
    message?.role === "user" && Array.isArray(message.content) && (message.content as ReadonlyArray<ContentPart>).some((part) => isCommandOutputPart(part));

/** Whether a stored user message carries text the app wrote (`appWrittenTextPart`). */
export const messageCarriesAppWrittenText = (message: MessageLike | undefined): boolean => {
    if (message?.role !== "user" || !Array.isArray(message.content)) {
        return false;
    }

    return (message.content as ReadonlyArray<ContentPart>).some((part) => isAppWrittenPart(part));
};

/** Whether the app wrote this prompt from something other than a task the person wrote themselves, so its words may be anybody's. */
export const carriesOthersAppText = (message: MessageLike | undefined): boolean => messageCarriesAppWrittenText(message) && taskAuthorOf(message) !== "owner";

/**
 * Whether an `askUser` answer in these messages carried a file the model was shown. The answer's files are read for the one continuation
 * that answers (`lib/ask-user-files.ts`) and handed to the model as input that is never saved, so what the row keeps is the tool's own
 * output, which names the files that were attached (`attachedFiles`) and those it could not read (`unreadFiles`): a file the model read
 * is one named in the first and not in the second. A saved answer whose output is only text, or whose files were all unread, carried
 * nothing the person did not type. Anything of another shape that names `attachedFiles` counts: fail closed.
 */
export const askUserShowedFiles = (messages: ReadonlyArray<{ content?: unknown; role?: unknown }>): boolean =>
    messages.some(
        (message) =>
            message.role === "tool" &&
            Array.isArray(message.content) &&
            (message.content as ReadonlyArray<{ output?: unknown; toolName?: unknown; type?: unknown }>).some((part) => {
                if (part.type !== "tool-result" || part.toolName !== "askUser") {
                    return false;
                }

                const output = part.output as { value?: unknown } | undefined;
                const value = (output?.value ?? output) as string | null | undefined | { attachedFiles?: unknown; unreadFiles?: unknown };

                if (typeof value === "object" && value !== null) {
                    const attached = Array.isArray(value.attachedFiles) ? value.attachedFiles.length : 0;
                    const unread = Array.isArray(value.unreadFiles) ? value.unreadFiles.length : 0;

                    return attached > unread;
                }

                return JSON.stringify(part.output ?? null).includes("attachedFiles");
            }),
    );
