/**
 * Built-ins that exist to wait for a person — `askUser` and `requestSecret` pause the run until
 * the user answers, whatever their mode (the tools themselves always need approval).
 * A headless run has nobody to answer, so they are removed there even when the
 * user set them to `auto` — except `askUser` in a run that pauses for its owner (a one-shot sub-agent child,
 * `headlessCanAsk`), where the owner answers in a conversation (`resolveToolPermissionWithGrant`). `mergePullRequest` is here for the same reason: a merge is approved by a person every time, so
 * a run nobody is at never has it, and no time-boxed allow covers it. So is `signInWithSavedLogin`: the person approves
 * every sign-in with a saved login.
 */
export const BUILTIN_TOOLS_NEEDING_A_PERSON: ReadonlySet<string> = new Set(["askUser", "mergePullRequest", "requestSecret", "signInWithSavedLogin"]);

/**
 * Built-ins a run nobody is at never has, though a person may still allow them for an hour or a day: `remember` saves and
 * `forget` deletes only on a request the user typed in the message they just sent, which a run nobody is at has none of.
 * `scheduleFollowUp` creates something that runs later, only on the card its owner approves: a routine must never create a routine.
 * `createAgent` stores instructions for later runs, only on the card its owner approves, and `updateProject` changes the
 * instructions every chat of a project reads. `linkIssue` puts a link the owner will click into their chat, and with nobody there
 * its address could come from any page the run read. `sendSecret` hands a secret to the person at the chat for a day, so a run
 * nobody is at has nobody to hand it to. `keepChatAfterMerge` changes what the owner's archive setting does to their chat, in a
 * turn they started.
 * `waitForPerson` says that a command on the person's computer needs them: a run nobody is at has no such command.
 * `listChats` and `arrangeChats` read and move the chats of the owner's sidebar, for the owner who asked.
 */
export const BUILTIN_TOOLS_NOT_HEADLESS: ReadonlySet<string> = new Set([
    "arrangeChats",
    "createAgent",
    "forget",
    "keepChatAfterMerge",
    "linkIssue",
    "listChats",
    "remember",
    "scheduleFollowUp",
    "sendSecret",
    "updateProject",
    "waitForPerson",
]);

/**
 * Built-ins that answer with the user's private data only in a chat that is theirs alone, each by its own check when it
 * runs. A chat shared or locked after that check would still store the result, so the step save checks the chat again and
 * stores the tool's own refusal in its place (`private-tool-results.ts`). A new such tool joins by its name here and its
 * refusal there. `checkLimits` answers in any chat, but tells the person's numbers only in one that is theirs alone.
 */
export const BUILTIN_TOOLS_PRIVATE_CHAT_ONLY = [
    "arrangeChats",
    "checkLimits",
    "createAgent",
    "forget",
    "listChats",
    "procedure_read",
    "remember",
    "scheduleFollowUp",
    "searchMemory",
    "searchPastChats",
    "updateProject",
] as const;

/**
 * The tool that reads one of the owner's learned procedures a run lists (`chat/tools/procedure-read.ts`). It exists only in a run
 * that listed some, as `instruction_read` does for a project's files, so it is not in the built-in list.
 */
export const PROCEDURE_READ_TOOL = "procedure_read";

/** Why a private-chat-only tool's result was withheld at save: the chat was locked, shared, or is no longer the user's alone otherwise. */
export type WithheldReason = "locked" | "not_private" | "shared";

/** The reason as the model is told it, beside what was written or deleted. */
export const WITHHELD_REASON_NOTES: Record<WithheldReason, string> = {
    locked: "the chat was locked",
    not_private: "the chat is no longer the user's alone",
    shared: "the chat was shared with someone else",
};

/** Whether the chat's owner started this turn themselves: not a collaborator, a guest or an admin acting as them. */
export const isOwnersOwnTurn = (run: { runTurn?: { impersonated?: boolean }; startedBy?: string; userId?: string }): boolean =>
    run.runTurn?.impersonated !== true && (run.startedBy === undefined || run.startedBy === run.userId);
