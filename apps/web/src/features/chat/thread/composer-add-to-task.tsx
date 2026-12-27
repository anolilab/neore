"use client";

import { useLingui } from "@lingui/react/macro";
import { CircleNotchIcon, ListChecksIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { use } from "react";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";

import { currentAccount } from "./account-identity";
import { COMPOSER_MENU_ACTION } from "./composer-menu";
import { ComposerMenuContext } from "./composer-menu-context";
import { DraftTaskOwnerContext, useDraftTaskStore } from "./draft-task-store";

/**
 * Starts a task from the draft: asks for the task form with the draft as its instructions and the chosen project, with that
 * project's default repository and branch (`DraftTaskHost` reads and opens it). There is no link between the chat and the task,
 * and the draft stays in the composer. `ready` is false while what the prefill depends on (the effective temporary choice) is
 * not known; the signed-in user must be known too, or the person's own project would read as someone else's.
 */
const ComposerAddToTask: FC<{ projectId: string | undefined; ready: boolean }> = ({ projectId, ready }) => {
    const { t } = useLingui();
    const userId = useAuthSession().data?.user?.id;
    const owner = use(DraftTaskOwnerContext);
    const menu = use(ComposerMenuContext);
    const reading = useDraftTaskStore((state) => (owner === undefined ? false : (state.entries[owner]?.reading ?? false)));
    const ask = useDraftTaskStore((state) => state.ask);
    const unavailable = !ready || userId === undefined || owner === undefined;

    return (
        <button
            aria-busy={reading || unavailable}
            className={COMPOSER_MENU_ACTION}
            disabled={reading || unavailable}
            onClick={(event) => {
                if (userId === undefined || owner === undefined) {
                    return;
                }

                // Read now, not by subscription: the row does not re-render on every key.
                // The form returns focus to `trigger`, and this button is hidden once the menu around it closes.
                ask({
                    account: currentAccount(),
                    draft: useChatUIStore.getState().composerText,
                    owner,
                    projectId,
                    trigger: menu?.trigger.current ?? event.currentTarget,
                    userId,
                });
                menu?.close();
            }}
            type="button"
        >
            {reading ? (
                <CircleNotchIcon aria-hidden="true" className="size-3.5 shrink-0 animate-spin" />
            ) : (
                <ListChecksIcon aria-hidden="true" className="size-3.5 shrink-0" />
            )}
            {t`Add to task`}
        </button>
    );
};

export default ComposerAddToTask;
