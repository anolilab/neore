"use client";

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Skeleton } from "@neore/ui/components/skeleton";
import type { ReactNode } from "react";
import { useEffect, useLayoutEffect, useRef } from "react";

import { commitUrl } from "../lib/deep-links";
import { commitSubject, shortSha } from "../lib/format";
import type { PullRequestAddress } from "../lib/use-develop";
import { usePullRequestCommits } from "../lib/use-develop";
import CopyLinkButton from "./copy-link-button";
import FailureNotice from "./failure-notice";

/** Failures of a commits read that say the account may not read them. */
const DENIED: ReadonlySet<string> = new Set(["forbidden", "needs_reconnect", "not_connected", "not_found", "signed_out"]);

const CommitsTab = ({
    address,
    baseBranch,
    baseSha,
    commitLimit,
    headSha,
    hostLabel,
    leftOut,
    pullUrl,
}: {
    address: PullRequestAddress;
    /** The branch the pull request merges into: the list is read per head and base, so a retarget never offers a commit it left out. */
    baseBranch: string;
    /** The base branch's current commit, when the pull request detail names it: a base that moved can drop commits from the list. */
    // eslint-disable-next-line sonarjs/no-redundant-optional -- callers hand over a value that may be undefined
    baseSha?: string | undefined;
    commitLimit: number;
    /** The pull request's current head: the list is read per head, so a replaced commit set is never offered for copying. */
    headSha: string;
    hostLabel: string;
    leftOut: number;
    /** The pull request's own page on the host, which a commit's link is built from. */
    pullUrl: string;
}) => {
    const { t } = useLingui();
    const commits = usePullRequestCommits(address, headSha, baseBranch, true, baseSha ?? "");

    // The panel stays mounted across loading and list states. A copy button that held focus goes with the list when another comparison
    // starts loading: focus then moves to the panel instead of falling back to the document.
    const panel = useRef<HTMLDivElement>(null);
    const focusInside = useRef(false);

    // After every render, since a retry takes the focused Try again button away when it succeeds, not only when the list is loading:
    // focus that was in the panel and fell to the document goes back to the panel.
    useLayoutEffect(() => {
        if (focusInside.current && (document.activeElement === null || document.activeElement === document.body)) {
            panel.current?.focus();
        }
    });

    // Focus that leaves the panel for a control elsewhere ends the claim on it; a pointer pressed outside ends it too. Focus that merely falls
    // to the document (a button went, or a browser blurs a control that became disabled) does not: it is what the claim is there to restore.
    useEffect(() => {
        const release = (event: PointerEvent) => {
            if (!panel.current?.contains(event.target as Node | null)) {
                focusInside.current = false;
            }
        };

        document.addEventListener("pointerdown", release);

        return () => document.removeEventListener("pointerdown", release);
    }, []);

    const inPanel = (content: ReactNode) => (
        <div
            className="focus-visible:ring-ring rounded-sm outline-none focus-visible:ring-2"
            onBlur={(event) => {
                if (event.relatedTarget !== null && !event.currentTarget.contains(event.relatedTarget as Node)) {
                    focusInside.current = false;
                }
            }}
            onFocus={() => {
                focusInside.current = true;
            }}
            ref={panel}
            tabIndex={-1}
        >
            {content}
        </div>
    );

    if (commits.isPending) {
        return inPanel(<Skeleton aria-label={t`Loading commits`} className="h-24 w-full rounded-xl" role="status" />);
    }

    const pages = commits.data?.pages ?? [];
    const failure = commits.denial ?? pages.find((page) => page.status !== "ok")?.status ?? (commits.isError ? "host_error" : undefined);
    // A refusal that says access is gone leaves no commit on screen to act on, whichever page it came on.
    const denied = failure !== undefined && DENIED.has(failure);
    const listed = denied ? [] : pages.flatMap((page) => (page.status === "ok" ? page.commits : []));
    const retry = (
        // Not disabled for real while it reads again: a disabled button can lose the focus it holds. It stays focusable and says it is busy.
        <Button
            aria-busy={commits.isFetching}
            disabled={commits.isFetching}
            focusableWhenDisabled
            // A next page that threw never joined the cache: refreshing the listed pages would clear the error and leave it missing, so the
            // page is asked for again. A denial or a failed refresh starts over from the first page.
            onClick={() => (commits.isFetchNextPageError && commits.denial === undefined ? commits.fetchNextPage() : commits.refetch())}
            variant="outline"
        >
            {t`Try again`}
        </Button>
    );

    // A later page that fails leaves the earlier ones on screen, with the failure below them.
    if (failure && listed.length === 0) {
        return inPanel(
            <div className="space-y-3">
                <FailureNotice label={hostLabel} status={failure} />
                {retry}
            </div>,
        );
    }

    return inPanel(
        <div className="space-y-3">
            {leftOut > 0 && (
                <p className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm" role="note">
                    {t`The host lists at most ${plural(commitLimit, { one: "# commit", other: "# commits" })} for one change. ${plural(leftOut, { one: "# more is not shown here.", other: "# more are not shown here." })}`}
                </p>
            )}
            <ol className="surface-raised overflow-hidden rounded-xl">
                {listed.map((commit) => {
                    const link = commitUrl(pullUrl, commit.sha);

                    return (
                        <li className="border-border/50 flex items-baseline gap-3 border-b px-4 py-2.5 text-sm last:border-b-0" key={commit.sha}>
                            <code className="text-muted-foreground shrink-0 font-mono text-xs">{shortSha(commit.sha)}</code>
                            <span className="min-w-0 flex-1 truncate">{commitSubject(commit.message)}</span>
                            <span className="text-muted-foreground max-w-40 min-w-0 truncate text-xs">{commit.authorName}</span>
                            {link !== undefined && <CopyLinkButton label={t`Copy link to commit ${shortSha(commit.sha)}`} url={link} />}
                        </li>
                    );
                })}
            </ol>
            {failure && (
                <>
                    <FailureNotice label={hostLabel} status={failure} />
                    {/* The pages read are asked for again, each held to the comparison of the first, so a list that went stale is not kept. */}
                    {retry}
                </>
            )}
            {commits.hasNextPage && !failure && (
                <Button disabled={commits.isFetchingNextPage} onClick={() => commits.fetchNextPage()} variant="outline">
                    {t`Load more commits`}
                </Button>
            )}
        </div>,
    );
};

export default CommitsTab;
