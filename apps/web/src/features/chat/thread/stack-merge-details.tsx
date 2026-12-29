"use client";

import { useLingui } from "@lingui/react/macro";
import type { FC } from "react";
import { useId } from "react";

import { useRequestWords } from "@/features/develop/lib/use-request-noun";

import { spelled } from "../requests/unseen-text";

/** The stack a merge call names, as the person approves it: exactly what the run is held to. */
export interface StackMergeInput {
    baseBranch: string;
    baseSha: string;
    /** The pull request the call merges, the top of `pullRequests`. */
    number: number | undefined;
    pullRequests: { headSha: string; number: number }[];
    repository: string | undefined;
}

const COMMIT = /^[0-9a-f]{40,64}$/u;

/**
 * The stack of a `mergePullRequest` call's input, or `null` when it names none (a plain merge, shown as any other call) or names one
 * that does not have the tool's shape: the card never shows a list the run would not be held to.
 */
export const readStackMergeInput = (input: unknown): StackMergeInput | null => {
    const { number, repository, stack } = (input ?? {}) as { number?: unknown; repository?: unknown; stack?: unknown };
    const { baseBranch, baseSha, pullRequests } = (stack ?? {}) as { baseBranch?: unknown; baseSha?: unknown; pullRequests?: unknown };

    if (typeof baseBranch !== "string" || typeof baseSha !== "string" || !COMMIT.test(baseSha) || !Array.isArray(pullRequests) || pullRequests.length === 0) {
        return null;
    }

    const listed = pullRequests.map((entry: unknown) => entry as { headSha?: unknown; number?: unknown });

    if (listed.some((entry) => typeof entry.number !== "number" || typeof entry.headSha !== "string" || !COMMIT.test(entry.headSha))) {
        return null;
    }

    return {
        baseBranch,
        baseSha,
        number: typeof number === "number" ? number : undefined,
        pullRequests: listed.map((entry) => {
            return { headSha: entry.headSha as string, number: entry.number as number };
        }),
        repository: typeof repository === "string" ? repository : undefined,
    };
};

/** Every pull request a stack merge lands, from the bottom up, each with the head commit it is held to, and the base it merges into. */
const StackMergeDetails: FC<{ stack: StackMergeInput }> = ({ stack }) => {
    const { t } = useLingui();
    const { requestNoun } = useRequestWords();
    const listId = useId();

    return (
        <div className="mt-2 space-y-1 text-sm">
            <p id={listId}>
                {t`This ${requestNoun} is in a stack: merging it also merges every open one below it. All of these land in ${spelled(stack.baseBranch, "command")} (at ${stack.baseSha.slice(0, 7)}), from the bottom up:`}
            </p>
            <ol aria-labelledby={listId} className="list-decimal space-y-0.5 pl-5">
                {stack.pullRequests.map((entry) => (
                    <li key={entry.number}>
                        {stack.repository === undefined ? "" : `${spelled(stack.repository, "command")} `}
                        <span className="font-medium">#{entry.number}</span>{" "}
                        <span className="text-muted-foreground font-mono text-xs">{entry.headSha.slice(0, 7)}</span>
                    </li>
                ))}
            </ol>
            <p className="text-muted-foreground text-xs">{t`If any of them, or the base branch, changed before you approve, nothing is merged. Changes made while the merge is still running are not checked, except on the top one.`}</p>
        </div>
    );
};

export default StackMergeDetails;
