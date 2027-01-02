import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { NotificationOutcome } from "@neore/backend/notifications/validators";
import { useCallback } from "react";

export type NotificationType =
    | "archived_chats"
    | "ask_user"
    | "input_needed"
    | "chat_import"
    | "coding_agent"
    | "command_ended"
    | "connector_sign_in"
    | "daily_brief"
    | "data_export"
    | "device_paired"
    | "eval"
    | "pull_request_watch"
    | "review_request"
    | "secret_request"
    | "sub_agent"
    | "task"
    | "task_stuck"
    | "teammate_message"
    | "tool_approval"
    | "trigger"
    | "usage_alert";

export interface NotificationLike {
    outcome?: NotificationOutcome;
    type: NotificationType;
}

/**
 * The headline of a notification in the viewer's language. The server stores
 * the subject (a task's title, a trigger's name) as `title`; what happened to
 * it is worded here. Push, which cannot reach this catalog, words the same
 * types in `backend/lunora/notifications/push-text.ts`.
 */
const useNotificationHeadline = (): ((notification: NotificationLike) => string) => {
    const { t } = useLingui();

    return useCallback(
        ({ outcome, type }: NotificationLike): string => {
            const failed = outcome === "failure";
            const triggerHeadline: Partial<Record<NotificationOutcome, string>> = {
                failure: t`Trigger run failed`,
                skipped: t`Trigger run skipped`,
                stopped: t`Trigger run stopped`,
            };
            const taskHeadline: Record<NotificationOutcome, string> = {
                failure: t`Task failed`,
                skipped: t`Task skipped`,
                stopped: t`Task stopped`,
                success: t`Task finished`,
                waiting: t`A task waits for you`,
            };

            switch (type) {
                case "archived_chats": {
                    return t`Archived chats will be deleted in a week`;
                }
                case "ask_user": {
                    return t`A question is waiting for you`;
                }
                case "chat_import": {
                    return failed ? t`Chat import failed` : t`Chat import finished`;
                }
                case "coding_agent": {
                    return failed ? t`Coding agent run failed` : t`Coding agent run finished`;
                }
                case "command_ended": {
                    return t`A command on your computer ended`;
                }
                case "connector_sign_in": {
                    return t`A connector needs you to sign in again`;
                }
                case "daily_brief": {
                    return t`Your daily brief`;
                }
                case "data_export": {
                    return failed ? t`Data export failed` : t`Your data export is ready`;
                }
                case "device_paired": {
                    return t`A new device signed in`;
                }
                case "eval": {
                    return failed ? t`Eval run failed` : t`Eval run finished`;
                }
                case "input_needed": {
                    return t`A command on your computer needs you`;
                }
                case "pull_request_watch": {
                    return t`A pull request you watch changed`;
                }
                case "review_request": {
                    return t`Your review was requested`;
                }
                case "secret_request": {
                    return t`The assistant is asking for a secret`;
                }
                case "sub_agent": {
                    return failed ? t`Sub-agent failed` : t`Sub-agent finished`;
                }
                case "task": {
                    return taskHeadline[outcome ?? "success"];
                }
                case "task_stuck": {
                    return t`A task is stuck`;
                }
                case "teammate_message": {
                    return t`Someone wants to add to your reply`;
                }
                case "tool_approval": {
                    return t`A tool call needs your approval`;
                }
                case "trigger": {
                    return triggerHeadline[outcome ?? "success"] ?? t`Trigger run finished`;
                }
                case "usage_alert": {
                    return t`A usage alert was triggered`;
                }
                default: {
                    return t`Notification`;
                }
            }
        },
        [t],
    );
};

/**
 * The text under a notification's subject. A pull request watch stores the reasons it saw as keys, never as words, and each is worded here in
 * the viewer's language; every other type stores its text, shown as it is.
 */
export const useNotificationBody = (): ((notification: { body?: string; type: NotificationType }) => string | undefined) => {
    const { t } = useLingui();

    return useCallback(
        ({ body, type }) => {
            if (type !== "pull_request_watch") {
                return body;
            }

            const words: Record<string, string> = {
                approval: t`Who approves it or asks for changes is different now.`,
                base: t`Its base branch moved.`,
                checks: t`Checks are failing on its latest commit.`,
                conflict: t`It conflicts with its base branch.`,
                merged: t`It was merged.`,
                note: t`Someone else wrote or edited a comment on it.`,
                passed: t`Its checks passed on its latest commit.`,
                rebase: t`It has to be rebased on its base branch before it can merge.`,
                review: t`Someone else reviewed it.`,
                settled: t`The rest of its checks finished after the failure.`,
                unchecked: t`No check has started on its latest commit, so there may be none to wait for.`,
            };

            return (body ?? "")
                .split(",")
                .map((reason) => (Object.hasOwn(words, reason) ? words[reason] : undefined))
                .filter(Boolean)
                .join(" ");
        },
        [t],
    );
};

/**
 * What a notification is about: its stored subject, except for one that stores a bare number, which is worded here. Used wherever the
 * subject is shown or read out.
 */
export const useNotificationSubject = (): ((notification: { title: string; type: NotificationType }) => string) => {
    const { t } = useLingui();

    return useCallback(
        ({ title, type }) => {
            const chats = Number(title);

            if (type !== "archived_chats" || !Number.isSafeInteger(chats)) {
                return title;
            }

            // Inside `t`: a bare `plural()` compiles to the global i18n, which this app never activates.
            // eslint-disable-next-line no-restricted-syntax -- the macro compiles this to a message, not a string conversion
            return t`${plural(chats, { one: "# chat. Open to see it or keep it.", other: "# chats. Open to see them or keep one." })}`;
        },
        [t],
    );
};

export default useNotificationHeadline;
