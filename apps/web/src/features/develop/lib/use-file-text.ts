import { api } from "@neore/backend/api";
import { linesOfText } from "@neore/client-runtime";
import { useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";

import { useAction } from "@/lib/lunora/crpc";

import type { ReadFailureStatus } from "../components/failure-notice";
import type { PullRequestAddress } from "./use-develop";
import { DEVELOP_QUERY_ROOT, useDevelopUser } from "./use-develop";

/** Why the lines around a change cannot be shown. `different`: the file is not the one the patch was made from. */
export type FileTextProblem = "different" | "moved" | "not_a_file" | "not_changed" | "not_text" | "too_large" | ReadFailureStatus;

export type FileText = { lines: ReadonlyArray<string> } | { problem: FileTextProblem };

/** Reads the files a pull request changes, for the lines around the changes. */
export interface FileTextReader {
    /** The text at the head on screen. Kept by nobody but the caller: no cache holds a file's text. */
    read: (file: { headSha: string; page: number; path: string }) => Promise<FileText>;
    /** Reads the pull request again, as the page does when it has moved on: the files follow its new head. */
    refresh: () => Promise<void>;
    /** Whose reads these are. */
    userId: string | undefined;
}

export const useFileText = (address: PullRequestAddress): FileTextReader => {
    const getText = useAction(api.source_control.functions.getPullRequestFileText);
    const queryClient = useQueryClient();
    const userId = useDevelopUser();
    const { number, repository } = address;

    return useMemo(() => {
        return {
            read: async (file) => {
                const answer = await getText({ number, repository, ...file }).catch(() => null);

                // One read under another account than the session's is nothing to show to this one.
                if (answer === null || answer.readAs !== userId) {
                    return { problem: "host_error" };
                }

                if (answer.status === "ok") {
                    return { lines: linesOfText(answer.text) };
                }

                return { problem: answer.status === "refused" ? answer.reason : answer.status };
            },
            refresh: async () => {
                await queryClient.invalidateQueries({ queryKey: [DEVELOP_QUERY_ROOT, userId, "pull", { number, repository }] });
            },
            userId,
        };
    }, [getText, number, queryClient, repository, userId]);
};
