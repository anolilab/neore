import type { ThreadDoc } from "../../agent/validators";

/**
 * The tags of the chats a person types into: the composer's (`chat`), a local model's (`local`) and a coding agent's on
 * a paired computer (`host`). A chat whose tags are all of these, `chat` among them, holds the person's typed prompts.
 * Every other kind does not, whatever its tags. Their app-written prompts (a sub-agent's or worker's brief, a task's
 * instructions, a trigger's template, an eval case, a pull request chat's opening message) are saved with no `typedText`
 * (`appWrittenTextPart`), and rows saved before that mark lose it to a backfill (`clear-app-written-typed-text`); the kind
 * still tells them apart until that has run, and a kind added later stays out until it is listed here.
 */
const TYPED_CHAT_TAGS: ReadonlySet<string> = new Set(["chat", "host", "local"]);

/** Whether a tagged chat is one a person types into ({@link TYPED_CHAT_TAGS}); a messenger chat never is. */
export const isTypedChatKind = (thread: Pick<ThreadDoc, "externalThreadId" | "messengerConnectionId" | "tags">): boolean => {
    const tags = thread.tags ?? [];

    return (
        thread.externalThreadId === undefined &&
        thread.messengerConnectionId === undefined &&
        tags.includes("chat") &&
        tags.every((tag) => TYPED_CHAT_TAGS.has(tag))
    );
};

/** Chats a sub-agent or a worker runs in (`sub-agents/`): what they post goes to the chat that started them. */
const CHILD_RUN_TAGS: ReadonlySet<string> = new Set(["sub-agent", "worker"]);

/** Whether a chat is a sub-agent's or a worker's, not one the person talks in. */
export const isChildRunThread = (thread: Pick<ThreadDoc, "tags">): boolean => (thread.tags ?? []).some((tag) => CHILD_RUN_TAGS.has(tag));

/**
 * Search results with the person's own chats first and the chats their sub-agents ran in after them, each group in its order. A chat that
 * starts ten sub-agents puts the same words in ten chats; those stay findable without taking the page from the rest.
 */
export const ownChatsFirst = <T>(results: ReadonlyArray<T>, isChildRun: (result: T) => boolean): T[] => [
    ...results.filter((result) => !isChildRun(result)),
    ...results.filter((result) => isChildRun(result)),
];
