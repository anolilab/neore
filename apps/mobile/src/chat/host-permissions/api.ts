/**
 * A coding agent's permission requests on the phone: the ones the live turn waits on (`getHostPendingPermissions`, owner only) and the
 * person's answer (`answerHostPermission`, with no `channel`: the card shows the whole request, unlike the phone's alert).
 */
import type { LunoraClient, ReturnOf, Unsubscribe } from "@lunora/client";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";

import { isDefiniteRefusal } from "@/notifications/host-permission-answer";
import { isThreadRefusal } from "@/offline/message-read";

import type { HostPermissionText } from "./text";

export type PermissionClient = Pick<LunoraClient, "mutation" | "subscribe">;

export type HostPermission = ReturnOf<typeof api.acp.remote.getHostPendingPermissions>[number];

/** One of the agent's own options, or a decline that names none: the computer says no for the agent. */
export type PermissionChoice = { decline: true } | { optionId: string; planShown?: true; resumedShown?: true };

/** Live: the requests the turn waits on, oldest first. Empty when the chat is refused; a reload gap (no value) leaves the last answer. */
export const watchHostPermissions = (client: PermissionClient, threadId: string, onRequests: (requests: HostPermission[]) => void): Unsubscribe =>
    client.subscribe(
        api.acp.remote.getHostPendingPermissions,
        { threadId: threadId as Id<"threads"> },
        (requests: HostPermission[] | undefined) => {
            if (requests !== undefined) {
                onRequests(requests);
            }
        },
        {
            onError: (error: unknown) => {
                if (isThreadRefusal(error)) {
                    onRequests([]);
                }
            },
        },
    );

/** Whether the agent's `execute` call came without its command: the person cannot read what would run, so it is never allowed here. */
export const isCommandMissing = (request: HostPermission): boolean => request.toolKind === "execute" && request.command === undefined;

/** Whether the request asks to leave the agent's plan mode and brought no plan to read, so it is never allowed here. */
export const isPlanMissing = (request: HostPermission): boolean =>
    request.planMissing === true || (request.toolKind === "switch_mode" && (request.plan === undefined || request.plan.trim() === ""));

/** The allow-once choice, or `undefined` when this request may only be declined here. No other allow is ever offered. */
export const allowChoice = (request: HostPermission): PermissionChoice | undefined => {
    const option
        = isCommandMissing(request) || isPlanMissing(request) || request.incomplete === true ? undefined : request.options.find(({ kind }) => kind === "allow_once");

    // The card shows the plan whole and says that a session was resumed, which the server asks of whoever allows it.
    return option && {
        optionId: option.optionId,
        ...request.plan !== undefined && { planShown: true as const },
        ...request.resumed === true && { resumedShown: true as const },
    };
};

export const declineChoice = (request: HostPermission): PermissionChoice => {
    const option = request.options.find(({ kind }) => kind === "reject_once");

    return option ? { optionId: option.optionId } : { decline: true };
};

/** Sends one answer, once. Never rejects: `undefined` when the computer was asked, else the words for why not. */
export const answerPermission = async (
    client: PermissionClient,
    { choice, requestId, text, threadId }: { choice: PermissionChoice; requestId: string; text: HostPermissionText; threadId: string },
): Promise<string | undefined> => {
    try {
        // `onlineOnly`: an answer held for later must not allow anything the person is no longer looking at.
        const result = await client.mutation(api.acp.remote.answerHostPermission, { ...choice, requestId, threadId: threadId as Id<"threads"> }, { onlineOnly: true });

        return result.sent ? undefined : text[result.reason ?? "busy"];
    } catch (error) {
        // A lost connection says nothing about whether the answer was queued.
        return isDefiniteRefusal(error) ? text.failed : text.unconfirmed;
    }
};
