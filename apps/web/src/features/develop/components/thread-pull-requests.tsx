"use client";

import { Plural, useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { useUnlockProof } from "@neore/client-runtime";
import { Alert, AlertDescription, AlertTitle } from "@neore/ui/components/alert";
import { Button } from "@neore/ui/components/button";
import { Dialog, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogPopup, DialogTitle } from "@neore/ui/components/dialog";
import { DialogAction } from "@neore/ui/components/dialog-action";
import { Input } from "@neore/ui/components/input";
import { Label } from "@neore/ui/components/label";
import cn from "@neore/ui/utils/cn";
import { skipToken, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { GitPullRequestArrow, GitPullRequestCreate } from "lucide-react";
import type { ReactNode, RefObject } from "react";
import { useEffect, useId, useRef, useState } from "react";

import useAfterFirstPaint from "@/hooks/use-after-first-paint";
import { focusIsLost, useReportFocusLossWithin } from "@/lib/focus-loss";
import { useCRPC } from "@/lib/lunora/crpc";

import { createDialogVisits } from "../lib/dialog-visit";
import { MAX_PULL_REQUESTS_PER_ATTACH, parsePullRequestAddresses } from "../lib/pull-request-address";
import { linkKey, MAX_STATUS_READS, pickStatusReads } from "../lib/status-reads";
import type { PullRequestAddress } from "../lib/use-develop";
import { useAttachPullRequests, useThreadPullRequests } from "../lib/use-develop";
import { useRequestWords } from "../lib/use-request-noun";
import type { HostInfo } from "./host-info";
import PullRequestFixes from "./pull-request-fixes";
import ThreadPullRequestCatchUp from "./thread-pull-request-catch-up";

const pullRequestKey = (link: PullRequestAddress): string => `${link.repository}#${String(link.number)}`;

/**
 * A row's status controls (what blocks it, Catch up). A read that drops the row out of the newest few unmounts all of them at
 * once, so none of their own effects can move focus: this reports it, a focused popover's item too.
 */
const StatusControls = ({ children, onFocusLost }: { children: ReactNode; onFocusLost: () => void }) => {
    const within = useReportFocusLossWithin(onFocusLost);

    return (
        <span className="contents" onFocus={within.onFocus}>
            {children}
        </span>
    );
};

type LinkedAddress = PullRequestAddress & { requestNoun?: HostInfo["requestNoun"] };

interface LinkedPullRequestProps {
    link: LinkedAddress;
    /** The row went away while something in it held focus. */
    onFocusLost: () => void;
    readStatus: boolean;
    threadId: string;
}

/**
 * One linked pull request: its link, and what blocks it. The link takes focus when a read removes the focused chip, and when
 * the row stops reading its status (a newer link pushed it out of the newest few) while one of its controls held focus.
 */
const LinkedPullRequest = ({ link, onFocusLost, readStatus, threadId }: LinkedPullRequestProps) => {
    const { t } = useLingui();
    const { requestNoun } = useRequestWords(link.requestNoun);
    const linkRef = useRef<HTMLAnchorElement>(null);
    const controlsLostFocus = useRef(false);
    const within = useReportFocusLossWithin(onFocusLost);

    useEffect(() => {
        if (!controlsLostFocus.current) {
            return;
        }

        controlsLostFocus.current = false;

        if (focusIsLost()) {
            linkRef.current?.focus();
        }
    });

    return (
        <li className="inline-flex items-center gap-1" data-linked-pull-request={pullRequestKey(link)} onFocus={within.onFocus}>
            <Link
                aria-label={t`Open the ${requestNoun} ${link.repository}#${link.number}`}
                className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1 text-xs hover:underline"
                ref={linkRef}
                search={{ number: link.number, repository: link.repository }}
                to="/develop"
            >
                <GitPullRequestArrow aria-hidden className="size-3" />
                <span>
                    {link.repository}#{link.number}
                </span>
            </Link>
            <StatusControls
                onFocusLost={() => {
                    controlsLostFocus.current = true;
                }}
            >
                <PullRequestFixes
                    address={{ number: link.number, repository: link.repository }}
                    readStatus={readStatus}
                    returnFocusTo={linkRef}
                    threadId={threadId}
                />
                {readStatus && <ThreadPullRequestCatchUp link={link} returnFocusTo={linkRef} threadId={threadId} />}
            </StatusControls>
        </li>
    );
};

/**
 * The linked pull requests, the newest few reading their status. When a row goes away while it holds focus (it was unlinked),
 * focus moves to the link of the next row that is still there, else the one before it, else to `fallbackFocus`; focus that is
 * somewhere else is left where it is.
 */
export const LinkedPullRequestList = ({
    compact = false,
    fallbackFocus,
    links,
    threadId,
}: {
    /** One row that never wraps: links past the width are clipped, not stacked under the header. */
    compact?: boolean;
    fallbackFocus: RefObject<HTMLElement | null>;
    links: ReadonlyArray<LinkedAddress & { statusReadAt?: number }>;
    threadId: string;
}) => {
    const listRef = useRef<HTMLUListElement>(null);
    // The links that read the host when the view opens (the least recently read), and the links it already had: a link added while it
    // is open is read too. A read that stamps its link does not move the reads of this view.
    const [view] = useState(() => {
        return {
            known: new Set(links.map((link) => linkKey(link))),
            reads: pickStatusReads(links, MAX_STATUS_READS),
        };
    });
    // The row that went away holding focus, and the rows of the last commit, in order, to find its neighbours.
    const lostRow = useRef<string | undefined>(undefined);
    const shownRows = useRef<ReadonlyArray<string>>([]);
    const keys = links.map((link) => pullRequestKey(link));

    useEffect(() => {
        const lost = lostRow.current;
        const before = shownRows.current;

        lostRow.current = undefined;
        shownRows.current = keys;

        if (lost === undefined || !focusIsLost()) {
            return;
        }

        const at = before.indexOf(lost);
        const neighbours = [...before.slice(at + 1), ...before.slice(0, Math.max(at, 0)).toReversed()].filter((key) => keys.includes(key));
        const rows = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-linked-pull-request]") ?? [])];
        const row = neighbours.map((key) => rows.find((node) => node.dataset.linkedPullRequest === key)).find((node) => node !== undefined);

        (row?.querySelector<HTMLElement>("a") ?? fallbackFocus.current)?.focus();
    });

    if (links.length === 0) {
        return null;
    }

    // Compact: one row that scrolls sideways, with no bar, so a link that Tab reaches past the edge scrolls into view.
    return (
        <ul
            className={cn("flex items-center gap-2", compact ? "max-w-80 min-w-0 flex-nowrap overflow-x-auto [scrollbar-width:none]" : "flex-wrap")}
            ref={listRef}
        >
            {links.map((link) => {
                const key = linkKey(link);

                return (
                    <LinkedPullRequest
                        key={pullRequestKey(link)}
                        link={link}
                        onFocusLost={() => {
                            lostRow.current = pullRequestKey(link);
                        }}
                        readStatus={view.reads.has(key) || !view.known.has(key)}
                        threadId={threadId}
                    />
                );
            })}
        </ul>
    );
};

type AttachStatus =
    | "already_linked"
    | "attached"
    | "forbidden"
    | "host_error"
    | "needs_reconnect"
    | "not_connected"
    | "not_found"
    | "pull_request_full"
    | "rate_limited"
    | "thread_full";

/**
 * The pull requests a thread is linked to, in the chat header: each opens the pull request in Develop, an open one
 * shows what blocks it with an action that writes a fix prompt into the composer, and a dialog links more by hand. Only the thread's owner sees it, and the list is asked for after first paint, so the header does
 * not add to the queries that wait for it.
 */

/**
 * `compact` is the header's form: one row that never wraps, the Link button an icon with its name kept for screen readers. The
 * thread's context box shows the full button.
 *
 * `showLinkButton: false` offers the Link button only once the thread has a linked pull request (the header: an ordinary chat has
 * no code to link); the linked ones always show.
 */
const ThreadPullRequests = ({
    compact = false,
    showLinkButton = true,
    threadId,
}: {
    compact?: boolean;
    showLinkButton?: boolean;
    threadId: string | undefined;
}) => {
    const { t } = useLingui();
    const dialogId = useId();
    const ready = useAfterFirstPaint();
    const crpc = useCRPC();
    const unlockProof = useUnlockProof(threadId);
    const access = useQuery(
        crpc.chat.sharing.getThreadAccess.queryOptions(ready && threadId !== undefined ? { threadId: threadId as Id<"threads">, unlockProof } : skipToken),
    );
    const links = useThreadPullRequests(ready ? threadId : undefined);
    const { requestNoun, requestNouns, requestTitles } = useRequestWords();
    const attach = useAttachPullRequests();
    const [open, setOpen] = useState(false);
    const [text, setText] = useState("");
    // `success` is what was linked; `failures` names each pull request that was not, with the reason.
    // A count is kept as a number and worded at render, so it reads in the language the person chose.
    const [success, setSuccess] = useState<number | string | null>(null);
    const [failures, setFailures] = useState<string[]>([]);
    const [inputProblem, setInputProblem] = useState(false);
    const [busy, setBusy] = useState(false);
    const [visits] = useState(createDialogVisits);
    const linkButtonRef = useRef<HTMLButtonElement>(null);
    // Once shown, the button stays (the focus fallback when the last linked pull request goes away): a thread that stops having a link
    // keeps the way to add one.
    const [linkButtonShown, setLinkButtonShown] = useState(false);
    const wantsLinkButton = showLinkButton || (links.data?.length ?? 0) > 0;

    if (wantsLinkButton && !linkButtonShown) {
        setLinkButtonShown(true);
    }

    // Only the owner can link: the attach action refuses anyone else, so the control is not shown to them.
    if (threadId === undefined || access.data?.isOwner !== true) {
        return null;
    }

    const statusText: Record<AttachStatus, string> = {
        already_linked: t`Already linked to this thread.`,
        attached: t`Linked to this thread.`,
        forbidden: t`You cannot see that ${requestNoun} on the host.`,
        host_error: t`The host did not answer. Try again.`,
        needs_reconnect: t`Reconnect your Git host in settings to link a ${requestNoun}.`,
        not_connected: t`Connect your Git host in settings to link a ${requestNoun}.`,
        not_found: t`The host has no ${requestNoun} at that address.`,
        pull_request_full: t`This ${requestNoun} already has as many threads linked as it can keep.`,
        rate_limited: t`The host is limiting requests. Try again shortly.`,
        thread_full: t`This thread already has as many ${requestNouns} linked as it can keep.`,
    };

    const reset = () => {
        setSuccess(null);
        setFailures([]);
        setInputProblem(false);
    };

    const submit = async () => {
        const parsed = parsePullRequestAddresses(text);

        if (parsed === null) {
            reset();
            setInputProblem(true);
            setFailures([t`Enter ${requestNouns} as owner/name#123, or paste their links.`]);

            return;
        }

        if (parsed.length === 0) {
            return;
        }

        if (parsed.length > MAX_PULL_REQUESTS_PER_ATTACH) {
            reset();
            setInputProblem(true);
            setFailures([t`Link at most ${MAX_PULL_REQUESTS_PER_ATTACH} ${requestNouns} at a time.`]);

            return;
        }

        setBusy(true);
        reset();

        const visit = visits.current();

        try {
            const outcome = await attach({ pullRequests: parsed, threadId });

            // Closed (and maybe opened again) while the host answered: this result is not the new visit's.
            if (!visits.isCurrent(visit)) {
                return;
            }

            const linked = outcome.results.filter((result) => result.status === "attached").length;
            const alreadyLinked = outcome.results.some((result) => result.status === "already_linked");
            const failed = outcome.results.filter((result) => result.status !== "attached" && result.status !== "already_linked");

            // Every failure is named with its reason, and the input is kept, so a retry does not mean typing the addresses again.
            // A pull request entered twice fails twice the same way: it is named once, which also keeps each line's key unique.
            setFailures([
                ...new Set(
                    failed.map((result) => {
                        const address = `${result.repository}#${String(result.number)}`;
                        const reason = statusText[result.status];

                        return t`${address}: ${reason}`;
                    }),
                ),
            ]);

            if (linked > 0) {
                setSuccess(linked);
            } else if (alreadyLinked) {
                setSuccess(statusText.already_linked);
            }

            if (failed.length === 0) {
                setText("");
            }
        } catch {
            if (visits.isCurrent(visit)) {
                setFailures([t`Could not link. Try again.`]);
            }
        } finally {
            if (visits.isCurrent(visit)) {
                setBusy(false);
            }
        }
    };

    // The compact row keeps the room its link button needs, plus the gap when linked requests share the row; none when the button is absent.
    let compactMinWidth = "min-w-0";

    if (linkButtonShown || wantsLinkButton) {
        compactMinWidth = (links.data?.length ?? 0) > 0 ? "min-w-9" : "min-w-7";
    }

    return (
        <div className={cn("flex items-center gap-2", compact ? ["flex-nowrap", compactMinWidth] : "flex-wrap")}>
            {links.isPending && links.fetchStatus === "fetching" && (
                <span className="sr-only" role="status">
                    {t`Loading the linked ${requestNouns}…`}
                </span>
            )}
            {links.isError && (
                <p className="text-destructive inline-flex items-center gap-2 text-xs" role="alert">
                    {t`Could not load the linked ${requestNouns}.`}
                    <Button onClick={async () => await links.refetch()} size="sm" variant="ghost">
                        {t`Try again`}
                    </Button>
                </p>
            )}
            <LinkedPullRequestList compact={compact} fallbackFocus={linkButtonRef} links={links.data ?? []} threadId={threadId} />
            {(linkButtonShown || wantsLinkButton) && (
                <Button
                    className={cn(compact && "size-7 shrink-0 p-0")}
                    onClick={() => setOpen(true)}
                    ref={linkButtonRef}
                    size="sm"
                    title={compact ? t`Link ${requestNoun}` : undefined}
                    variant="ghost"
                >
                    {compact && <GitPullRequestCreate aria-hidden="true" className="size-4" />}
                    <span className={cn(compact && "sr-only")}>{t`Link ${requestNoun}`}</span>
                </Button>
            )}
            <Dialog
                onOpenChange={(next) => {
                    // Opening or closing ends the visit: a request still in flight writes nothing into the next one.
                    visits.next();

                    // A new visit starts clean: the last visit's result is not this one's, and nothing of it is still linking.
                    if (next) {
                        reset();
                        setBusy(false);
                    }

                    setOpen(next);
                }}
                open={open}
            >
                <DialogPopup>
                    <DialogHeader>
                        <DialogTitle>{t`Link ${requestNouns}`}</DialogTitle>
                        <DialogDescription>{t`Add ${requestNouns} that already exist to this thread. Each one is read from the host with your own connection first.`}</DialogDescription>
                    </DialogHeader>
                    <div className="space-y-1 px-6">
                        <Label htmlFor={`${dialogId}-input`}>{requestTitles}</Label>
                        <Input
                            aria-describedby={inputProblem ? `${dialogId}-problem` : undefined}
                            aria-invalid={inputProblem || undefined}
                            disabled={busy}
                            id={`${dialogId}-input`}
                            onChange={(event) => {
                                setText(event.target.value);
                                setInputProblem(false);
                            }}
                            placeholder="owner/name#123"
                            required
                            value={text}
                        />
                    </div>
                    <div aria-live="polite" className="px-6" role="status">
                        {success !== null && (
                            <p className="text-sm">
                                {typeof success === "number" ? (
                                    <Plural one={`# ${requestNoun} linked.`} other={`# ${requestNouns} linked.`} value={success} />
                                ) : (
                                    success
                                )}
                            </p>
                        )}
                        {busy && <p className="text-muted-foreground text-sm">{t`Linking…`}</p>}
                    </div>
                    {failures.length > 0 && (
                        <div className="px-6" id={`${dialogId}-problem`}>
                            <Alert role="alert" variant="destructive">
                                <AlertTitle>{t`Not linked`}</AlertTitle>
                                <AlertDescription>
                                    <ul className="list-disc pl-4">
                                        {failures.map((failure) => (
                                            <li key={failure}>{failure}</li>
                                        ))}
                                    </ul>
                                </AlertDescription>
                            </Alert>
                        </div>
                    )}
                    <DialogFooter>
                        <DialogClose render={<Button variant="outline" />}>{t`Close`}</DialogClose>
                        <DialogAction disabled={busy || text.trim() === ""} onClick={submit}>
                            {busy ? t`Linking…` : t`Link`}
                        </DialogAction>
                    </DialogFooter>
                </DialogPopup>
            </Dialog>
        </div>
    );
};

export default ThreadPullRequests;
