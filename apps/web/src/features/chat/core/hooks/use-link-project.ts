import { useLingui } from "@lingui/react/macro";
import { cutText } from "@neore/ai/utils/cut-text";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";

import { useCRPC } from "@/lib/lunora/crpc";
import { showWarning } from "@/lib/toast";

import { useModelStore } from "../stores/model-store";

/** The longest part of a link's repository a notice repeats. */
const SHOWN_MAX_CHARS = 100;

/**
 * Files the new chat a prompt link opens in the project that lists the link's repository. The backend reads the repository by the rules
 * for addresses, over the person's own Git servers, and answers only with a project they can read. A project they picked meanwhile
 * stays, and so does a chat they went on to: the answer then comes too late.
 */
export const useLinkProject = (): ((repo: string) => Promise<void>) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const mounted = useRef(false);

    useEffect(() => {
        mounted.current = true;

        return () => {
            mounted.current = false;
        };
    }, []);

    return async (repo) => {
        const shown = cutText(repo, SHOWN_MAX_CHARS);
        const answer = await queryClient
            .fetchQuery(crpc.projects.functions.findRepoProject.queryOptions({ forNewChat: true, url: repo }, { live: false }))
            .then((project) => {
                return { project };
            })
            .catch(() => undefined);

        if (!mounted.current) {
            return;
        }

        if (answer === undefined) {
            showWarning(t`Could not look for a project with ${shown}. The chat starts outside a project.`);
        } else if (answer.project === null) {
            showWarning(t`None of your projects lists ${shown}. The chat starts outside a project.`);
        } else {
            const { projectId } = answer.project;

            useModelStore.getState().setPendingSettings((previous) => (previous?.projectId === undefined ? { ...previous, projectId } : previous));
        }
    };
};
