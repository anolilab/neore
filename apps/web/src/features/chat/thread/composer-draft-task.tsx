"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { useQueryClient } from "@tanstack/react-query";
import type { FC } from "react";
import { lazy, Suspense, useEffect } from "react";
import { toast } from "sonner";
import { create } from "zustand";

import type { TaskFormValues } from "@/features/tasks/lib/task-board";
import { TITLE_MAX } from "@/features/tasks/lib/task-board";
import { useCRPC } from "@/lib/lunora/crpc";

const DraftTaskDialog = lazy(() => import("@/features/tasks/components/draft-task-dialog"));

interface DraftTaskRequest {
    /** The composer's text when the chip was pressed. */
    draft: string;
    projectId: string | undefined;
    /** The signed-in user, known by the time the chip can be pressed. */
    userId: string;
}

interface DraftTaskStore {
    ask: (request: DraftTaskRequest) => void;
    close: () => void;
    open: (prefill: Partial<TaskFormValues>) => void;
    prefill: Partial<TaskFormValues> | undefined;
    /** The request being read, until its prefill is ready. */
    reading: boolean;
    request: DraftTaskRequest | undefined;
}

/**
 * The task being started from a draft. It lives outside the row that holds the chip, so a mode change or a send that hides the
 * row while the project is read still ends in the open form.
 */
export const useDraftTaskStore = create<DraftTaskStore>()((set, get) => {
    return {
        ask: (request) => {
            if (!get().reading) {
                set({ reading: true, request });
            }
        },
        close: () => set({ prefill: undefined }),
        open: (prefill) => set({ prefill, reading: false, request: undefined }),
        prefill: undefined,
        reading: false,
        request: undefined,
    };
});

/** The first line of the draft, as the task's title. */
const titleOf = (draft: string): string => (draft.trim().split("\n", 1)[0] ?? "").slice(0, TITLE_MAX);

type QueryClient = ReturnType<typeof useQueryClient>;
type Crpc = ReturnType<typeof useCRPC>;

const fetchRepos = async (queryClient: QueryClient, crpc: Crpc, projectId: string) =>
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
    queryClient: QueryClient,
    crpc: Crpc,
    projectId: string,
    userId: string,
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
 * Mounted by the composer's context wrapper, which stays mounted while the row is hidden (another mode, a send in flight): reads
 * the request's project, opens the prefilled task form, and tells the person when the project was left out.
 */
const DraftTaskHost: FC = () => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const request = useDraftTaskStore((state) => state.request);
    const prefill = useDraftTaskStore((state) => state.prefill);

    useEffect(() => {
        if (request === undefined) {
            return;
        }

        // Taken: a re-run of this effect (a new translator) must not read it twice. `reading` stays up until the form opens.
        useDraftTaskStore.setState({ request: undefined });

        const run = async () => {
            let project: Partial<TaskFormValues> = {};

            if (request.projectId !== undefined) {
                const repos = await readProject(queryClient, crpc, request.projectId, request.userId);

                if (repos === "unreadable") {
                    // The project cannot be read (deleted, access revoked): the task opens without it, and says so.
                    toast.error(t`That project could not be read, so the task opens without it.`);
                } else if (repos === "not-writable") {
                    // A teammate's project in the organization: readable, but a task cannot be filed in it.
                    toast.error(t`Tasks cannot be filed in that project, so the task opens without it.`);
                } else {
                    const chosen = repos.find((entry) => entry.isDefault) ?? repos[0];

                    project = { projectId: request.projectId as Id<"projects">, ...(chosen && { branch: chosen.defaultBranch ?? "", repoUrl: chosen.url }) };
                }
            }

            useDraftTaskStore.getState().open({ instructions: request.draft, title: titleOf(request.draft), ...project });
        };

        void run();
    }, [crpc, queryClient, request, t]);

    if (prefill === undefined) {
        return null;
    }

    return (
        <Suspense fallback={null}>
            <DraftTaskDialog onClose={() => useDraftTaskStore.getState().close()} prefill={prefill} />
        </Suspense>
    );
};

export default DraftTaskHost;
