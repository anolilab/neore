/**
 * A tap on one of a tool approval's phone actions. The server sends the alert with the `tool_approval` category and the
 * approval's ids (`backend/lunora/notifications/phone-delivery.ts`); this reads the tap and answers the approval. It holds
 * no device API, so it runs the same in a test.
 */

/** The category the server names on an approval alert. Must match `TOOL_APPROVAL_CATEGORY` on the backend. */
export const TOOL_APPROVAL_CATEGORY = "tool_approval";

/** The category of an approval only answered in the chat (`forget`): deny alone. Must match `TOOL_DENY_ONLY_CATEGORY` on the backend. */
export const TOOL_DENY_ONLY_CATEGORY = "tool_approval_deny_only";

/**
 * The categories of an alert for a coding agent waiting on a permission (a host-run chat): approve and deny, or deny alone when the
 * request can only be declined from the phone. Their own ids, apart from a cloud approval's, so a build without them shows no buttons.
 * Must match `HOST_PERMISSION_CATEGORY` and `HOST_PERMISSION_DENY_ONLY_CATEGORY` on the backend.
 */
export const HOST_PERMISSION_CATEGORY = "host_permission";
export const HOST_PERMISSION_DENY_ONLY_CATEGORY = "host_permission_deny_only";

export const APPROVE_ACTION = "approve";
export const DENY_ACTION = "deny";

export interface ApprovalAnswer {
    approvalId: string;
    decision: "approve" | "deny";
    threadId: string;
}

/** A tap on a host-run chat's permission alert: the request the alert was about, and the chat it waits in. */
export interface HostPermissionAnswer {
    decision: "approve" | "deny";
    requestId: string;
    threadId: string;
}

/** The part of a response this reads: the action tapped, and the alert's data. */
export interface NotificationTap {
    actionIdentifier: string;
    notification: { request: { content: { data?: unknown } } };
}

/** The decision an action names, or `undefined` for an action that does not answer an approval. */
const decisionOf = (action: string): ApprovalAnswer["decision"] | undefined => {
    if (action === APPROVE_ACTION) {
        return "approve";
    }

    return action === DENY_ACTION ? "deny" : undefined;
};

const stringField = (data: unknown, key: string): string | undefined => {
    if (typeof data !== "object" || data === null) {
        return undefined;
    }

    const value: unknown = Object.entries(data).find(([name]) => name === key)?.[1];

    return typeof value === "string" && value.length > 0 ? value : undefined;
};

/**
 * A thread id as the server issues it: a bounded run of URL-safe characters. Anything else in an alert's data is not one, so the tap
 * is declined before any write is made with it.
 */
const THREAD_ID_FORMAT = /^[\w-]{1,64}$/u;

export const isThreadId = (value: string): boolean => THREAD_ID_FORMAT.test(value);

/**
 * Answers the approval a tap on approve or deny names. Returns `false` for any other tap, including the default tap that
 * opens the app, for an alert missing either id, and for an answer the caller skipped (it returns `false`, for example once
 * the account is signing out). The answer is made only for a tap with both ids present.
 */
export const answerApprovalFromTap = async (tap: NotificationTap, answer: (value: ApprovalAnswer) => Promise<boolean | undefined>): Promise<boolean> => {
    const decision = decisionOf(tap.actionIdentifier);
    const { data } = tap.notification.request.content;

    if (decision === undefined) {
        return false;
    }

    const approvalId = stringField(data, "approvalId");
    const threadId = stringField(data, "threadId");

    if (approvalId === undefined || threadId === undefined || !isThreadId(threadId)) {
        return false;
    }

    const handled = await answer({ approvalId, decision, threadId });

    return handled !== false;
};

/** The longest request id the server takes (`answerHostPermission`); a longer one in an alert's data is not one. */
const REQUEST_ID_MAX_LENGTH = 128;

/**
 * Answers the request a tap on approve or deny names on a host-run chat's permission alert, the way {@link answerApprovalFromTap} does
 * for a cloud approval: `false` for any other tap, for an alert missing its request or chat id, and for an answer the caller skipped.
 * The data carries the request's id and never its text; what Approve selects is read when the tap is answered (`host-permission-answer.ts`).
 */
export const answerHostPermissionFromTap = async (tap: NotificationTap, answer: (value: HostPermissionAnswer) => Promise<boolean | undefined>): Promise<boolean> => {
    const decision = decisionOf(tap.actionIdentifier);
    const { data } = tap.notification.request.content;

    if (decision === undefined) {
        return false;
    }

    const requestId = stringField(data, "hostRequestId");
    const threadId = stringField(data, "threadId");

    if (requestId === undefined || threadId === undefined || requestId.length > REQUEST_ID_MAX_LENGTH || !isThreadId(threadId)) {
        return false;
    }

    const handled = await answer({ decision, requestId, threadId });

    return handled !== false;
};
