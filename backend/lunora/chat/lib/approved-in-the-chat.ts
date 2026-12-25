/**
 * The tools whose approval is given only on the chat's own card, because only the card shows what is being approved: `forget` names the
 * memories it deletes, `arrangeChats` the chats it moves, `scheduleFollowUp` the exact schedule and the stored prompt, `createAgent` the stored instructions,
 * `updateProject` the change to the project, `mergePullRequest` the head commit and, for a pull request of a stack, every pull request that lands with it. The phone's alert offers them no Approve
 * (`notifications/phone-delivery.ts`), and `respondToToolApproval` refuses an approve that names the phone's action as its channel.
 *
 * What this does and does not do: the channel is declared by the client, so it is no security boundary against the account's own owner,
 * who can send any request the phone app can. It stops the honest phone app (and any client that names its channel truthfully) from
 * approving a call whose details it cannot show. Deny is always accepted.
 */
export const APPROVED_IN_THE_CHAT: ReadonlySet<string> = new Set([
    "arrangeChats",
    "createAgent",
    "forget",
    "mergePullRequest",
    "scheduleFollowUp",
    "updateProject",
]);

/** Where an answer to a tool approval came from, when not the chat's own card: a tap on an action of the phone's push alert. */
export type ApprovalChannel = "push-action";

/** Why an answer is refused for coming from `channel`, in words for the person; `undefined` when it may go on. */
export const channelRefusal = (channel: ApprovalChannel | undefined, decision: string, toolName: string | null): string | undefined => {
    if (channel !== "push-action" || decision === "deny" || toolName === null || !APPROVED_IN_THE_CHAT.has(toolName)) {
        return undefined;
    }

    return "This approval shows details that only the chat can show. Open the chat to read them and approve it there.";
};
