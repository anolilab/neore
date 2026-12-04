"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { useQueryClient } from "@tanstack/react-query";
import { ListTodoIcon } from "lucide-react";
import type { FC } from "react";
import { lazy, Suspense, useState } from "react";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import type { TaskFormValues } from "@/features/tasks/lib/task-board";
import { TITLE_MAX } from "@/features/tasks/lib/task-board";
import { useCRPC } from "@/lib/lunora/crpc";

import { CONTEXT_CHIP_CLASS } from "./composer-context-chip";

const DraftTaskDialog = lazy(() => import("@/features/tasks/components/draft-task-dialog"));

/** The first line of the draft, as the task's title. */
const titleOf = (draft: string): string => (draft.trim().split("\n", 1)[0] ?? "").slice(0, TITLE_MAX);

/**
 * Starts a task from the draft: opens the task form with the draft as its instructions and the chosen project, with that
 * project's default repository and branch. There is no link between the chat and the task, and the draft stays in the composer.
 */
const ComposerAddToTask: FC<{ projectId: string | undefined }> = ({ projectId }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const [prefill, setPrefill] = useState<Partial<TaskFormValues> | undefined>(undefined);

    const open = async () => {
        // Read now, not by subscription: the row does not re-render on every key.
        const draft = useChatUIStore.getState().composerText;
        let repo: { branch: string; repoUrl: string } | undefined;

        if (projectId !== undefined) {
            try {
                const repos = await queryClient.fetchQuery({
                    ...crpc.projects.functions.listProjectRepos.queryOptions({ projectId: projectId as Id<"projects"> }, { live: false }),
                    staleTime: 0,
                });
                const chosen = repos.find((entry) => entry.isDefault) ?? repos[0];

                repo = chosen && { branch: chosen.defaultBranch ?? "", repoUrl: chosen.url };
            } catch {
                // No repository is no reason to refuse: the form still opens, and its picker offers one.
            }
        }

        setPrefill({
            instructions: draft,
            title: titleOf(draft),
            ...(projectId !== undefined && { projectId: projectId as Id<"projects"> }),
            ...repo,
        });
    };

    return (
        <>
            <button className={CONTEXT_CHIP_CLASS} onClick={open} type="button">
                <ListTodoIcon aria-hidden="true" className="size-3 shrink-0 opacity-60" />
                <span className="@max-[22rem]/context:sr-only">{t`Add to task`}</span>
            </button>
            {prefill && (
                <Suspense fallback={null}>
                    <DraftTaskDialog onClose={() => setPrefill(undefined)} prefill={prefill} />
                </Suspense>
            )}
        </>
    );
};

export default ComposerAddToTask;
