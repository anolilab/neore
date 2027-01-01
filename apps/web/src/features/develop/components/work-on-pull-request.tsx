"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { StatusMessage } from "@neore/ui/components/status-message";
import { GitPullRequestIcon } from "@phosphor-icons/react";
import { Link } from "@tanstack/react-router";
import { useId } from "react";

import { useMakeRoomFor } from "../lib/part-room";
import type { PullRequestAddress } from "../lib/use-develop";
import { usePullRequestThreads } from "../lib/use-develop";
import { useStartWork } from "../lib/use-start-work";

/**
 * Work on this PR: opens a thread with the pull request attached, as that thread's first turn — or, when one is
 * already working on it, names it instead of opening a second. Below it, every thread that has worked on this pull
 * request: the one started here, and the ones a coding agent opened it from.
 */
/** The linked threads show in every state, so a closed or merged pull request keeps them; only an open one can start work. */
const WorkOnPullRequest = ({
    address,
    bare = false,
    baseBranch,
    baseSha,
    canStart,
    headBranch,
    headSha,
    hostLabel = "the host",
    requestNoun,
    stale = false,
}: {
    address: PullRequestAddress;
    /** Inside a part of the page that has its own title and frame: this one keeps its heading for a screen reader only. */
    bare?: boolean;
    baseBranch: string;
    /** The base commit the page shows: a thread is started only against a comparison that names one. */
    baseSha: string;
    canStart: boolean;
    headBranch: string;
    headSha: string;
    /** Names the host in a refusal the host gave (access, sign-in, rate limit). */
    hostLabel?: string;
    requestNoun: string;
    /** The page the branches come from is not confirmed current (a refresh was refused, failed or is under way): a thread started now could record the wrong base. The backend holds the start to the comparison sent with it. */
    stale?: boolean;
}) => {
    const { t } = useLingui();
    const titleId = useId();
    const threads = usePullRequestThreads(address);
    const { error, isPending, run } = useStartWork({ address, baseBranch, baseSha, headBranch, headSha, hostLabel, requestNoun, stale });

    useMakeRoomFor(error !== null);

    const rows = threads.data ?? [];

    return (
        <section aria-labelledby={titleId} className={bare ? "space-y-3" : "surface-raised space-y-3 rounded-xl p-4"}>
            <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className={bare ? "sr-only" : "text-sm font-semibold"} id={titleId}>
                    {t`Chats working on this ${requestNoun}`}
                </h3>
                {canStart && (
                    <Button
                        aria-describedby={stale ? `${titleId}-stale` : undefined}
                        disabled={isPending || stale}
                        focusableWhenDisabled
                        onClick={() => run()}
                        size="sm"
                        variant="outline"
                    >
                        <GitPullRequestIcon aria-hidden className="size-4" />
                        {isPending ? t`Opening a chat…` : t`Work on this ${requestNoun}`}
                    </Button>
                )}
            </div>
            <StatusMessage className="text-muted-foreground text-xs" id={`${titleId}-stale`}>
                {canStart && stale && t`Starting work waits for the latest state of this ${requestNoun}.`}
            </StatusMessage>
            <div aria-live="polite" role="status">
                {error !== null && <p className="text-destructive text-sm">{error}</p>}
            </div>
            {threads.isPending && <p className="text-muted-foreground text-xs">{t`Loading chats…`}</p>}
            {threads.isError && (
                <p className="text-destructive text-sm" role="alert">
                    {t`Could not load the chats for this ${requestNoun}.`}
                </p>
            )}
            {!threads.isPending && !threads.isError && rows.length === 0 && (
                <p className="text-muted-foreground text-xs">{t`No chat has worked on this ${requestNoun} yet.`}</p>
            )}
            {rows.length > 0 && (
                <ul className="space-y-1">
                    {rows.map((row) => (
                        <li className="flex flex-wrap items-baseline gap-2 text-sm" key={`${row.kind}-${row.threadId}`}>
                            <Link className="text-primary-text font-medium underline" params={{ threadId: row.threadId }} to="/chat/$threadId">
                                {row.title}
                            </Link>
                            <span className="text-muted-foreground text-xs">
                                {row.kind === "attached" && t`Started here`}
                                {row.kind === "linked" && t`Linked by hand`}
                                {row.kind === "opened" && t`Opened from this chat`}
                            </span>
                        </li>
                    ))}
                </ul>
            )}
        </section>
    );
};

export default WorkOnPullRequest;
