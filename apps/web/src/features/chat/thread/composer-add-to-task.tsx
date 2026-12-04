"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { useQueryClient } from "@tanstack/react-query";
import { ListTodoIcon, Loader2Icon } from "lucide-react";
import type { FC } from "react";
import { lazy, Suspense, useState } from "react";
import { toast } from "sonner";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import type { TaskFormValues } from "@/features/tasks/lib/task-board";
import { TITLE_MAX } from "@/features/tasks/lib/task-board";
import { useCRPC } from "@/lib/lunora/crpc";

import { CONTEXT_CHIP_CLASS } from "./composer-context-chip";

const DraftTaskDialog = lazy(() => import("@/features/tasks/components/draft-task-dialog"));

/** The first line of the draft, as the task's title. */
const titleOf = (draft: string): string => (draft.trim().split("\n", 1)[0] ?? "").slice(0, TITLE_MAX);

const fetchRepos = async (queryClient: ReturnType<typeof useQueryClient>, crpc: ReturnType<typeof useCRPC>, projectId: string) =>
    await queryClient.fetchQuery({
        ...crpc.projects.functions.listProjectRepos.queryOptions({ projectId: projectId as Id<"projects"> }, { live: false }),
        staleTime: 0,
    });

/**
 * What the task form may take from the project: its repositories, when the project can be read and the person may file tasks
 * in it (`writableProject`: their own, or an organization project nobody owns), else why not. The helper keeps the component
 * free of `try`.
 */
const readProject = async (
    queryClient: ReturnType<typeof useQueryClient>,
    crpc: ReturnType<typeof useCRPC>,
    projectId: string,
    userId: string | undefined,
): Promise<"unreadable" | "not-writable" | Awaited<ReturnType<typeof fetchRepos>>> => {
    try {
        const project = await queryClient.fetchQuery({
            ...crpc.projects.functions.getProject.queryOptions({ projectId: projectId as Id<"projects"> }, { live: false }),
            staleTime: 0,
        });

        if (!project) {
            return "unreadable";
        }

        if (project.userId && project.userId !== userId) {
            return "not-writable";
        }

        return await fetchRepos(queryClient, crpc, projectId);
    } catch {
        return "unreadable";
    }
};

/**
 * Starts a task from the draft: opens the task form with the draft as its instructions and the chosen project, with that
 * project's default repository and branch. There is no link between the chat and the task, and the draft stays in the composer.
 */
const ComposerAddToTask: FC<{ projectId: string | undefined }> = ({ projectId }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const [prefill, setPrefill] = useState<Partial<TaskFormValues> | undefined>(undefined);
    const [reading, setReading] = useState(false);
    const userId = useAuthSession().data?.user?.id;

    const open = async () => {
        // Read now, not by subscription: the row does not re-render on every key.
        const draft = useChatUIStore.getState().composerText;
        let project: Partial<TaskFormValues> = {};

        if (projectId !== undefined) {
            setReading(true);

            const repos = await readProject(queryClient, crpc, projectId, userId);

            setReading(false);

            if (repos === "unreadable") {
                // The project cannot be read (deleted, access revoked): the task opens without it, and says so.
                toast.error(t`That project could not be read, so the task opens without it.`);
            } else if (repos === "not-writable") {
                // A teammate's project in the organization: readable, but a task cannot be filed in it.
                toast.error(t`Tasks cannot be filed in that project, so the task opens without it.`);
            } else {
                const chosen = repos.find((entry) => entry.isDefault) ?? repos[0];

                project = { projectId: projectId as Id<"projects">, ...(chosen && { branch: chosen.defaultBranch ?? "", repoUrl: chosen.url }) };
            }
        }

        setPrefill({ instructions: draft, title: titleOf(draft), ...project });
    };

    return (
        <>
            <button aria-busy={reading} className={CONTEXT_CHIP_CLASS} disabled={reading} onClick={open} type="button">
                {reading ? (
                    <Loader2Icon aria-hidden="true" className="size-3 shrink-0 animate-spin" />
                ) : (
                    <ListTodoIcon aria-hidden="true" className="size-3 shrink-0 opacity-60" />
                )}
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
