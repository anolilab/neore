"use client";

import { useLingui } from "@lingui/react/macro";
import { ListTodoIcon, Loader2Icon } from "lucide-react";
import type { FC } from "react";
import { use } from "react";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";

import { currentAccount } from "./account-identity";
import { CONTEXT_CHIP_CLASS } from "./composer-context-chip";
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
    const reading = useDraftTaskStore((state) => (owner === undefined ? false : (state.entries[owner]?.reading ?? false)));
    const ask = useDraftTaskStore((state) => state.ask);
    const unavailable = !ready || userId === undefined || owner === undefined;

    return (
        <button
            aria-busy={reading || unavailable}
            className={CONTEXT_CHIP_CLASS}
            disabled={reading || unavailable}
            onClick={(event) => {
                if (userId !== undefined && owner !== undefined) {
                    // Read now, not by subscription: the row does not re-render on every key.
                    ask({ account: currentAccount(), draft: useChatUIStore.getState().composerText, owner, projectId, trigger: event.currentTarget, userId });
                }
            }}
            type="button"
        >
            {reading ? (
                <Loader2Icon aria-hidden="true" className="size-3 shrink-0 animate-spin" />
            ) : (
                <ListTodoIcon aria-hidden="true" className="size-3 shrink-0 opacity-60" />
            )}
            <span className="@max-[22rem]/context:sr-only">{t`Add to task`}</span>
        </button>
    );
};

export default ComposerAddToTask;
