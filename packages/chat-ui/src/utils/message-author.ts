import { promptOriginOf } from "./prompt-origin";

/**
 * Whether the viewer sent a user message, as the server decides it (`vault/site-login-turn.ts#pathRowRefusal`): a
 * collaborator's turn in a shared chat runs, and saves its prompt, as the collaborator, so a saved row names its sender in
 * `userId`. A saved row naming nobody, or anyone while the viewer is not known yet, is not provably the viewer's; only the
 * composer's own unsaved send (`pending`, no `userId` yet) is theirs without a name.
 */
export const isViewersOwnMessage = (message: { status?: string; userId?: string }, viewerId: string | undefined): boolean => {
    if (message.userId === undefined) {
        return message.status === "pending";
    }

    return message.userId === viewerId;
};

/** The two people a chat's rows are read against: who is looking, and whose chat it is. Either is unknown until its read lands. */
export interface ChatPeople {
    ownerId: string | undefined;
    viewerId: string | undefined;
}

/**
 * Whether a saved user row naming nobody (an older row) is the owner's own prompt because the owner is the one reading it. An
 * organization reader's copy names nobody on every row, and there the viewer is not the owner, so it proves nothing. A row that
 * names someone is decided by `isViewersOwnMessage`.
 */
export const isOwnersPrompt = (message: { userId?: string }, { ownerId, viewerId }: ChatPeople): boolean =>
    message.userId === undefined && viewerId !== undefined && viewerId === ownerId;

/**
 * `userId` when it names a third person in this chat: neither its owner nor the viewer. A shared chat saves a collaborator's prompt,
 * and the reply it starts, under that collaborator, so a row's `userId` says who wrote or ran it. Nothing is claimed while the owner
 * or the viewer is not known yet, and a public viewer's redacted copy names no owner.
 */
export const otherPersonOf = (userId: string | undefined, { ownerId, viewerId }: ChatPeople): string | undefined => {
    if (ownerId === undefined || viewerId === undefined || userId === ownerId || userId === viewerId) {
        return undefined;
    }

    return userId;
};

/** `agentName` of the instruction a goal saves to open a round (`GOAL_CONTINUATION_AGENT` in `@neore/backend/chat/goals`, which this package cannot import). */
const GOAL_AGENT = "neore:goal";

/** Whether a message is the instruction a goal saved to open a round, which nobody typed. */
export const isGoalInstruction = (message: { agentName?: string; role: string }): boolean => message.role === "user" && message.agentName === GOAL_AGENT;

interface PromptMarks {
    appWritten?: unknown;
    guestText?: unknown;
    notTyped?: unknown;
    outsideAgent?: unknown;
}

const marksOf = (part: unknown): PromptMarks => (part as { providerMetadata?: { neore?: PromptMarks } } | null)?.providerMetadata?.neore ?? {};

const isTextPart = (part: unknown): boolean => (part as { type?: unknown } | null)?.type === "text";

/** Text the app wrote (a task's, a trigger's), an outside program sent (the public API) or a guest left as a note (`chat/lib/attached-text.ts`). */
const isOthersText = (part: unknown): boolean => {
    const { appWritten, guestText, outsideAgent } = marksOf(part);

    return appWritten === true || outsideAgent === true || guestText !== undefined;
};

/** Text an admin wrote while acting as the person (`lib/not-typed-text.ts`). */
const isImpersonated = (part: unknown): boolean => (marksOf(part).notTyped as { impersonated?: unknown } | null | undefined)?.impersonated === true;

/** A user message as a chat's page serves it, in the fields that say who wrote it. */
export interface PromptMessage {
    agentName?: string;
    parts: ReadonlyArray<unknown>;
    role: string;
    status?: string;
    userId?: string;
}

/**
 * Whether a message is the viewer's own prompt: they sent it, and the words are not all someone or something else's. Not theirs are a
 * collaborator's, a guest's note, a goal's instruction, and what a schedule, a trigger, an API key or a run nobody was there for sent.
 *
 * A draft that the app filled in and the person sent (a suggestion, a share) is theirs. So is a prompt a paired computer saved without
 * saying who typed it: an imported session holds only those. A file-event hook's prompt has the same mark, so it counts too.
 */
export const isOwnPrompt = (message: PromptMessage, people: ChatPeople): boolean => {
    if (message.role !== "user" || isGoalInstruction(message) || !(isViewersOwnMessage(message, people.viewerId) || isOwnersPrompt(message, people))) {
        return false;
    }

    const { parts } = message;
    const texts = parts.filter((part) => isTextPart(part));

    return (
        promptOriginOf(parts) === undefined && parts.every((part) => !isImpersonated(part)) && (texts.length === 0 || texts.some((part) => !isOthersText(part)))
    );
};
