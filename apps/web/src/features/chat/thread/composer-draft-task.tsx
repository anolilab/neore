"use client";

import { useLingui } from "@lingui/react/macro";
import { getErrorCode, isForbiddenError, isUnauthorizedError } from "@lunora/react";
import type { Id } from "@neore/backend/dataModel";
import { useQueryClient } from "@tanstack/react-query";
import type { FC } from "react";
import { lazy, Suspense, useEffect, useMemo } from "react";

import type { TaskFormValues } from "@/features/tasks/lib/task-board";
import { TITLE_MAX } from "@/features/tasks/lib/task-board";
import { useCRPC } from "@/lib/lunora/crpc";

import { currentAccount, sameAccount } from "./account-identity";
import { draftTaskReturnFocusFor, useDraftTaskStore } from "./draft-task-store";

const DraftTaskDialog = lazy(() => import("@/features/tasks/components/draft-task-dialog"));

/** The first line of the draft, as the task's title. */
const titleOf = (draft: string): string => (draft.trim().split("\n", 1)[0] ?? "").slice(0, TITLE_MAX);

type QueryClient = ReturnType<typeof useQueryClient>;
type Crpc = ReturnType<typeof useCRPC>;

const fetchRepos = async (queryClient: QueryClient, crpc: Crpc, projectId: string) =>
    await queryClient.fetchQuery({
        ...crpc.projects.functions.listProjectRepos.queryOptions({ projectId: projectId as Id<"projects"> }, { live: false }),
        staleTime: 0,
    });

/** Whether a read failed because the person can no longer see the project: not found (the backend's answer for both), forbidden or signed out. */
const lostAccess = (error: unknown): boolean => getErrorCode(error) === "NOT_FOUND" || isForbiddenError(error) || isUnauthorizedError(error);

/**
 * What the task form may take from the project: its repositories, when the project can be read and the person may file tasks
 * in it (`writableProject`: their own, or an organization project nobody owns), else why not. The project and its repositories
 * are read apart: a repository list that fails after the project was confirmed leaves the project in, and only the repository out.
 * The helper keeps the component free of `try`.
 */
const readProject = async (
    queryClient: QueryClient,
    crpc: Crpc,
    projectId: string,
    userId: string,
): Promise<"unreadable" | "not-writable" | "repositories-failed" | Awaited<ReturnType<typeof fetchRepos>>> => {
    try {
        // From the primary: a replica that has not yet seen a project just created or shared would answer none, and the form would drop it.
        const project = await queryClient.fetchQuery({
            ...crpc.projects.functions.getProject.queryOptions({ primary: true, projectId: projectId as Id<"projects"> }, { live: false }),
            staleTime: 0,
        });

        if (!project) {
            return "unreadable";
        }

        if (project.userId && project.userId !== userId) {
            return "not-writable";
        }
    } catch {
        return "unreadable";
    }

    try {
        return await fetchRepos(queryClient, crpc, projectId);
    } catch (error) {
        // Access lost between the two reads (the project was deleted, or the person was removed from it): as unreadable as if the
        // first read had said so. Any other failure leaves the project, which was confirmed, and drops only the repositories.
        return lostAccess(error) ? "unreadable" : "repositories-failed";
    }
};

/**
 * Mounted by the composer's context wrapper, which stays mounted while the row is hidden (another mode, a send in flight): reads
 * the request's project, opens the prefilled task form, and tells the person when the project was left out.
 */
const DraftTaskHost: FC<{ owner: string }> = ({ owner }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    // Only this composer's request and form: the same store serves every pane.
    const entry = useDraftTaskStore((state) => state.entries[owner]);
    const request = entry?.request;
    const prefill = entry?.prefill;
    // This composer's own return-focus target: another pane's press cannot overwrite it.
    const returnFocus = useMemo(() => draftTaskReturnFocusFor(owner), [owner]);

    // Leaving the composer drops what it issued or shows, a row that only hides does not.
    useEffect(() => () => useDraftTaskStore.getState().detach(owner), [owner]);

    useEffect(() => {
        if (request === undefined) {
            return;
        }

        // Taken: a re-run of this effect (a new translator) must not read it twice. `reading` stays up until the form opens.
        useDraftTaskStore.getState().take(owner);

        const run = async () => {
            let project: Partial<TaskFormValues> = {};
            let note: string | undefined;

            if (request.projectId !== undefined) {
                const repos = await readProject(queryClient, crpc, request.projectId, request.userId);

                // Reset, left or replaced while the project was read: nothing is said, and nothing opens.
                if (!useDraftTaskStore.getState().isCurrent(owner, request.token)) {
                    return;
                }

                switch (repos) {
                    case "not-writable": {
                        // A teammate's project in the organization: readable, but a task cannot be filed in it.
                        note = t`Tasks cannot be filed in that project, so the task opens without it.`;

                        break;
                    }
                    case "repositories-failed": {
                        // The project is readable and writable: it stays, and only the repository and branch defaults are left out.
                        project = { projectId: request.projectId as Id<"projects"> };
                        note = t`That project's repositories could not be read, so the task opens without a repository.`;

                        break;
                    }
                    case "unreadable": {
                        // The project cannot be read (deleted, access revoked): the task opens without it, and says so.
                        note = t`That project could not be read, so the task opens without it.`;

                        break;
                    }
                    default: {
                        const chosen = repos.find((repo) => repo.isDefault) ?? repos[0];

                        project = {
                            projectId: request.projectId as Id<"projects">,
                            ...(chosen && { branch: chosen.defaultBranch ?? "", repoUrl: chosen.url }),
                        };
                    }
                }
            }

            useDraftTaskStore.getState().open(request.token, owner, { instructions: request.draft, title: titleOf(request.draft), ...project }, note);
        };

        void run();
    }, [crpc, owner, queryClient, request, t]);

    if (prefill === undefined) {
        return null;
    }

    return (
        <Suspense fallback={null}>
            <DraftTaskDialog
                accountUnchanged={() => sameAccount(entry?.account, currentAccount())}
                finalFocus={returnFocus}
                notice={entry?.note}
                onClose={() => useDraftTaskStore.getState().close(owner, entry?.prefillToken ?? 0)}
                prefill={prefill}
            />
        </Suspense>
    );
};

export default DraftTaskHost;
