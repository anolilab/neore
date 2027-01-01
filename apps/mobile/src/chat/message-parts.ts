import { isCommandReport } from "@neore/chat-ui/utils/command-report";
import { isVoiceTranscript } from "@neore/chat-ui/utils/voice-transcript";

import { commandEndedText } from "./command-ended-text";

/** The `type` of one stored message part; undefined for a value that is not an object. */
const partKind = (part: unknown): unknown => {
    if (typeof part !== "object" || part === null) {
        return undefined;
    }

    return (part as { type?: unknown }).type;
};

/** A background command's report that woke the chat: nobody typed it, and what it quotes is not shown or shared here. */
const isReport = (part: unknown): boolean => partKind(part) === "text" && isCommandReport(part as { type: string });

/** The role a message is drawn with: a command's report is a line across the chat, from nobody, as a divider is. */
export const shownRoleOf = ({ parts, role }: { parts: unknown[]; role: string }): string => {
    const holdsReport = parts.some((part) => isReport(part));

    return holdsReport ? "system" : role;
};

/** Stands for an attachment that is not shown as a file: in a saved copy, or one with no address to get it from. */
export const ATTACHMENT_LABEL = "[Attachment]";

/** The line for a turn a coding agent began itself, between two messages (`data-ownTurn`, the backend's `own-turn-shape.ts`): nobody typed what follows. */
const ownTurnText = (part: unknown): string => {
    const label = (part as { data?: { agentLabel?: unknown } | null }).data?.agentLabel;

    return `${typeof label === "string" && label !== "" ? label : "The agent"} continued on its own`;
};

/** What one stored message part shows: its text, a label for an attachment, or the line of a divider. */
const partText = (part: unknown): string => {
    const kind = partKind(part);

    if (kind === "data-ownTurn") {
        return ownTurnText(part);
    }

    if (isReport(part)) {
        return commandEndedText();
    }

    if (kind === "text") {
        return String((part as { text?: unknown }).text ?? "");
    }

    return kind === "image" || kind === "file" ? ATTACHMENT_LABEL : "";
};

const isTranscript = (part: unknown): boolean => partKind(part) === "text" && isVoiceTranscript(part as { type: string });

/** What a message's voice note says, or `undefined` for a message without one. It was heard, not typed, so it is shown apart. */
export const voiceTranscriptOf = (parts: unknown[]): string | undefined => partText(parts.find((part) => isTranscript(part))) || undefined;

/** What the reader shows for a message: its text, with a label where an attachment is that `isShown` does not say is shown as a file. */
export const displayTextOf = (parts: unknown[], isShown: (part: unknown) => boolean = () => false): string =>
    parts
        .filter((part) => !isShown(part) && !isTranscript(part))
        .map((part) => partText(part))
        .join("");

/**
 * Whether a text part carries the page the user attached to the message. Its text is the serialized page, which is
 * not the prompt, so it is never shared.
 */
const isPageContext = (part: unknown): boolean => {
    const metadata = (part as { providerMetadata?: { neore?: { pageContext?: unknown } } } | null)?.providerMetadata;

    return metadata?.neore?.pageContext !== undefined;
};

/**
 * The text parts only, a voice note's words among them, which is all the share sheet receives. Attachments and the attached page are never shared.
 * Parts are joined with a space and empty ones skipped, the same rule the server uses for a message's text.
 */
export const shareTextOf = (parts: unknown[]): string =>
    parts
        .filter((part) => partKind(part) === "text" && !isPageContext(part) && !isReport(part))
        .map((part) => partText(part))
        .filter(Boolean)
        .join(" ");
