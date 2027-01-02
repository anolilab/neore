"use client";

import { useLingui } from "@lingui/react/macro";
import { useAuth as useLunoraIdentity } from "@lunora/react";
import { tokenUserId } from "@neore/client-runtime";
import { Button } from "@neore/ui/components/button";
import { Input } from "@neore/ui/components/input";
import { StatusMessage } from "@neore/ui/components/status-message";
import { useMutation, useQueries, useQueryClient } from "@tanstack/react-query";
import type { ComponentProps, FormEvent, ReactNode } from "react";
import { useEffect, useId, useRef, useState } from "react";

import SettingsCard from "@/components/settings/settings-card";
import { useImpersonationState } from "@/features/admin/hooks/use-is-impersonating";
import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { errorCode } from "@/features/chat/guest-links/error-code";
import { useCRPC } from "@/lib/lunora/crpc";

import type { HostProblem } from "./event-webhook-host-input";
import { hostProblemOf } from "./event-webhook-host-input";

export type EventWebhookHostsCardProperties = ComponentProps<typeof SettingsCard>;

interface ApprovedHost {
    createdAt: number;
    host: string;
}

/** One page of approvals as the list procedure returns it. */
interface ApprovalPage {
    continueCursor?: string | null;
    hosts: ApprovedHost[];
    isDone: boolean;
}

/** A ref callback that focuses its element when it mounts. Module-level, so React does not call it again on later renders. */
const focusWhenMounted = (node: HTMLButtonElement | null) => {
    node?.focus();
};

/** One row per host: a merge can leave two approval rows for one host, and the earlier approval is the one shown. */
const oneRowPerHost = (rows: ReadonlyArray<ApprovedHost>): ApprovedHost[] => {
    const byHost = new Map<string, ApprovedHost>();

    for (const row of rows) {
        const seen = byHost.get(row.host);

        if (seen === undefined || row.createdAt < seen.createdAt) {
            byHost.set(row.host, row);
        }
    }

    return [...byHost.values()];
};

type EventWebhookHostsForAccountProperties = EventWebhookHostsCardProperties & { userId: string | undefined };

const EventWebhookHostsForAccount = ({ userId, ...properties }: EventWebhookHostsForAccountProperties) => {
    const { i18n, t } = useLingui();
    const crpc = useCRPC();
    // Requests go out with Lunora's bearer, which can lag the session during a switch: the list is read and changed only once the
    // bearer is this account's own.
    const { token } = useLunoraIdentity();
    const bound = userId !== undefined && tokenUserId(token) === userId;
    // The account each request names, so the server refuses it if its own identity is another. Never sent unbound: reads are disabled
    // and the controls locked until `bound`.
    const requestUserId = userId ?? "";
    const queryClient = useQueryClient();
    const impersonation = useImpersonationState();
    // An admin acting as the owner is refused by the server; the controls wait until that is known to be false.
    const locked = impersonation !== "self" || !bound;
    const listKey = crpc.auth.event_webhook_hosts.listEventWebhookHosts.queryKey({ userId: requestUserId });
    const inputRef = useRef<HTMLInputElement>(null);
    const contentRef = useRef<HTMLDivElement>(null);
    const listRef = useRef<HTMLUListElement>(null);
    const loadMoreRef = useRef<HTMLButtonElement>(null);
    // Whether keyboard focus sits on Load more, which a failed background read removes without any press.
    const loadMoreFocused = useRef(false);
    const tryAgainRef = useRef<HTMLButtonElement>(null);
    // Set when a removal succeeds: focus moves to the host field once the removed row has left the page, if focus was lost with it.
    const focusInputAfterRemoval = useRef(false);
    // Set when Load more is pressed: focus moves to the list when the last page arrives, since the button is then gone.
    const focusListWhenLoaded = useRef(false);
    // The list is read a page at a time. `cursors` holds the continuation of each page the owner asked for after the first. Keyed by
    // the account as well, and one-shot (`live: false`): a live subscription would keep writing one account's hosts into the entry
    // of another, and `gcTime: 0` drops each entry once the card unmounts, so switching back refetches instead of showing the last list.
    const [cursors, setCursors] = useState<ReadonlyArray<string>>([]);
    // Every page of this account's list sits under this key, so a write or a cache update here cannot reach another account's pages.
    const accountKey = [...listKey, userId];
    const pages = useQueries({
        queries: [undefined, ...cursors].map((cursor) => {
            return {
                ...crpc.auth.event_webhook_hosts.listEventWebhookHosts.queryOptions({ cursor, userId: requestUserId }, { live: false }),
                enabled: bound,
                gcTime: 0,
                // No automatic retry: a retry can run after the account has changed, and would then fill this account's cache with another's list. Try again
                // reads the page again, and only while the card is bound to its account.
                retry: false,
                // Another tab or device may have changed the list: read it again when the owner comes back to this one.
                refetchOnWindowFocus: "always",
                queryKey: [...accountKey, cursor ?? null],
            };
        }),
    });
    const data = pages[0]?.data;
    const isError = pages.some((page) => page.isError);
    const isPending = pages[0]?.isPending ?? true;
    const lastQuery = pages.at(-1);
    const lastPage = lastQuery?.data;
    // The next page is named by the last page that loaded. While a page is loading the button stays, disabled, so focus is not lost;
    // a page that failed is read again with Try again, not by appending its cursor a second time.
    const loadingMore = cursors.length > 0 && lastQuery?.isPending === true && lastQuery.fetchStatus !== "paused";
    // Offline, the continuation read waits for the network and resumes by itself when it returns: say so, instead of a load that never ends.
    const waitingForNetwork = cursors.length > 0 && lastQuery?.isPending === true && lastQuery.fetchStatus === "paused";
    // A first read that waits for the network is no plain load either: the owner is told, whether or not there is a continuation yet.
    const offline = pages.some((page) => page.isPending && page.fetchStatus === "paused");
    // Load more waits while any page is read again: a continuation read before a write may name a boundary the write has moved.
    const refreshing = pages.some((page) => page.isFetching);
    // A page that failed leaves its cached continuation stale: Load more waits for Try again, which reads that page again.
    const chainFailed = pages.some((page) => page.isError);
    const nextCursor = !chainFailed && lastPage && !lastPage.isDone && lastPage.continueCursor ? lastPage.continueCursor : null;

    // A control the owner pressed by keyboard may unmount as its request settles: focus then goes to what is left of the card. Focus
    // that is still on a control (Load more while it loads, Try again while it failed) stays where it is.
    useEffect(() => {
        if (!focusListWhenLoaded.current || pages.some((page) => page.isPending || page.isFetching)) {
            return;
        }

        focusListWhenLoaded.current = false;

        const focusWasLost = document.activeElement === null || document.activeElement === document.body;

        if (!focusWasLost) {
            return;
        }

        if (nextCursor !== null) {
            loadMoreRef.current?.focus();

            return;
        }

        if (pages.some((page) => page.isError)) {
            // Try again is rendered only while the card is bound to its account; unbound, focus stays in the card on its content.
            (tryAgainRef.current ?? contentRef.current)?.focus();
        } else {
            (listRef.current ?? inputRef.current)?.focus();
        }
    });

    // Load more leaves the page without a press when a read of a loaded page fails, or when a refresh shows the list is complete or starts
    // it over: focus that sat on it moves to Try again (or the card) after a failure, and to the list or the host field otherwise.
    useEffect(() => {
        if (loadMoreRef.current !== null || !loadMoreFocused.current) {
            return;
        }

        loadMoreFocused.current = false;

        if (document.activeElement !== null && document.activeElement !== document.body) {
            return;
        }

        if (chainFailed) {
            (tryAgainRef.current ?? contentRef.current)?.focus();
        } else {
            (listRef.current ?? inputRef.current)?.focus();
        }
    });

    // A removed row, or a closed prompt, takes its focus with it: the host field takes it back only if focus was lost, not if the owner has moved on.
    useEffect(() => {
        if (!focusInputAfterRemoval.current) {
            return;
        }

        focusInputAfterRemoval.current = false;

        if (document.activeElement === null || document.activeElement === document.body) {
            inputRef.current?.focus();
        }
    });

    // A successful read of the first page starts the list again only if its boundary moved: the later pages still hang off the boundary
    // they were read from. A failed read keeps what is on screen.
    // Every loaded page is read again on window focus, so a later page can move its boundary too: the list starts over when any page's
    // continuation is no longer the one the next page was asked with.
    const continuations = pages.map((page) => page.data?.continueCursor ?? null).join("|");
    const readAts = pages.map((page) => page.dataUpdatedAt).join("|");

    useEffect(() => {
        if (cursors.some((cursor, index) => pages[index]?.data !== undefined && pages[index].data.continueCursor !== cursor)) {
            setCursors([]);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps -- `pages` is a new array on every render; `continuations` and `readAts` change exactly when a page's data does
    }, [cursors, continuations, readAts]);
    // A confirmed change must not wait for connectivity: a queued removal could run after the owner approved the host again elsewhere.
    // `onlineOnly` refuses the write while offline instead of queuing it; `networkMode: "always"` keeps TanStack from pausing it first.
    const addHost = useMutation({
        ...crpc.auth.event_webhook_hosts.addEventWebhookHost.mutationOptions(undefined, { onlineOnly: true }),
        networkMode: "always",
    });
    const removeHost = useMutation({
        ...crpc.auth.event_webhook_hosts.removeEventWebhookHost.mutationOptions(undefined, { onlineOnly: true }),
        networkMode: "always",
    });

    const inputId = useId();
    const hintId = useId();
    const hostErrorId = useId();
    const removeErrorId = useId();
    // The host whose Remove button takes focus back once its confirmation is cancelled.
    const returnFocusTo = useRef<string | null>(null);
    // Counts the owner's edits to the host field, so a rejection that arrives after an edit is not shown against the new text.
    const draftEdits = useRef(0);
    // Counts removals started: an approval saved before one began must not announce itself after the removal has run.
    const removalsStarted = useRef(0);

    const [draft, setDraft] = useState("");
    const [hostError, setHostError] = useState<string | null>(null);
    // Whether `hostError` is about the host name itself: only then is the field invalid. A refusal of a valid host is shown, not tied to it.
    const [hostInvalid, setHostInvalid] = useState(false);
    const [removeError, setRemoveError] = useState<string | null>(null);
    // A refusal of an approval the owner has since edited past: announced for the list, not attached to the field.
    const [approvalNotice, setApprovalNotice] = useState<string | null>(null);
    // Said after an approval is saved, with the host: the list may not show it when it sorts past the pages already loaded.
    const [approvalSaved, setApprovalSaved] = useState<string | null>(null);
    // The host the owner is asked to confirm removing, and the approval date the owner saw: the server refuses if the host was approved again since.
    const [pendingRemoval, setPendingRemoval] = useState<{ approvedAt: number; host: string } | null>(null);

    const problemText = (problem: HostProblem): string => {
        switch (problem) {
            case "empty": {
                return t`Enter a host name.`;
            }
            case "ip_address": {
                return t`Enter a host name, not an IP address.`;
            }
            case "long": {
                return t`The host name is too long.`;
            }
            case "path": {
                return t`Enter the host name only, without a path or @.`;
            }
            case "port": {
                return t`Enter the host name only, without a port.`;
            }
            case "scheme": {
                return t`Enter the host name only, without https://.`;
            }
            default: {
                return t`A host name can contain only letters, digits, dots and hyphens.`;
            }
        }
    };

    // The server's refusal, as a translated message for the codes it names; any other failure keeps the fallback.
    const rejectionText = (error: unknown, fallback: string): string => {
        switch (errorCode(error)) {
            case "ACCOUNT_DELETING": {
                return t`This account is being deleted, so its hosts can't be changed.`;
            }
            case "ACCOUNT_MERGING": {
                return t`This account is being merged, so its hosts can't be changed right now.`;
            }
            case "HOST_LIMIT": {
                return t`This account has reached its limit of approved hosts. Remove one to approve another.`;
            }
            case "INVALID_HOST": {
                return t`Enter a public host name such as hooks.example.com.`;
            }
            case "TOO_MANY_REQUESTS": {
                return t`Too many changes in a short time. Try again shortly.`;
            }
            default: {
                return fallback;
            }
        }
    };

    const refresh = async () => {
        // A read already in flight may have been sent before the write landed: cancel it, so the list is read again after it.
        await queryClient.cancelQueries({ queryKey: accountKey });
        await queryClient.invalidateQueries({ queryKey: accountKey });
    };

    const submit = async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();

        // The Approve button stays focusable while a request runs, so a second press is answered by the first.
        if (addHost.isPending) {
            return;
        }

        const problem = hostProblemOf(draft);

        if (problem !== null) {
            setHostError(problemText(problem));
            setHostInvalid(true);

            return;
        }

        const submitted = draft;
        const editsAtSubmit = draftEdits.current;
        const removalsAtSubmit = removalsStarted.current;

        setHostError(null);
        setHostInvalid(false);
        setApprovalNotice(null);
        setApprovalSaved(null);

        try {
            const saved = (await addHost.mutateAsync({ host: submitted.trim(), userId: requestUserId })) as { host?: string } | undefined;
            const savedHost = saved?.host ?? submitted.trim().toLowerCase();

            // Clears the field only if the owner has not edited it since submitting: the field stays editable while the request runs.
            if (draftEdits.current === editsAtSubmit) {
                setDraft("");
            }

            await refresh();

            if (removalsStarted.current === removalsAtSubmit) {
                setApprovalSaved(savedHost);
            }
        } catch (error_) {
            const reason = rejectionText(error_, t`Could not approve the host. Try again.`);

            // The field changed while the request ran: the refusal is of the earlier text, so it is announced for the list, not on the field.
            if (draftEdits.current === editsAtSubmit) {
                setHostError(reason);
                setHostInvalid(errorCode(error_) === "INVALID_HOST");
            } else {
                setApprovalNotice(reason);
            }
        }
    };

    const cancelRemoval = () => {
        returnFocusTo.current = pendingRemoval?.host ?? null;
        setRemoveError(null);
        setPendingRemoval(null);
    };

    const confirmRemoval = async (host: string, approvedAt: number) => {
        // A second activation while the request runs is no removal: the first one answers for the host.
        if (removeHost.isPending) {
            return;
        }

        setRemoveError(null);
        // The approval notice is about a list that is changing: it does not outlive a removal, nor is it set by a save still refreshing.
        removalsStarted.current += 1;
        setApprovalSaved(null);

        try {
            const result = await removeHost.mutateAsync({ approvedAt, host, userId: requestUserId });

            // Nothing was removed: the list is read again to show why.
            if (!result.removed) {
                // The server reports the newest approval it holds: the prompt stays open on that time, so one more confirm answers for it.
                if (result.approvedAt !== undefined) {
                    setPendingRemoval({ approvedAt: result.approvedAt, host });
                    setRemoveError(t`This host was approved again since you opened this prompt. Confirm to remove that approval.`);

                    return;
                }

                // The host is already absent. The prompt closes with the focused Confirm button, so focus is handed to the host field.
                focusInputAfterRemoval.current = true;
                setPendingRemoval(null);
                setRemoveError(t`This host was already absent, so nothing was removed.`);
                await refresh();

                return;
            }

            setPendingRemoval(null);
            // The row leaves every loaded page at once, so it cannot be removed a second time while the list is read again.
            await queryClient.cancelQueries({ queryKey: accountKey });

            // A cache edit, not a read from the server: each page keeps the time it was read, so the refresh below starts the list over only
            // once a read succeeds.
            const cachedPages = queryClient.getQueryCache().findAll({ queryKey: accountKey });

            for (const query of cachedPages) {
                queryClient.setQueryData<ApprovalPage>(query.queryKey, (page) => page && { ...page, hosts: page.hosts.filter((row) => row.host !== host) }, {
                    updatedAt: query.state.dataUpdatedAt,
                });
            }

            // The row is gone, so focus moves to the field that stays on screen.
            focusInputAfterRemoval.current = true;
            await refresh();
        } catch (error_) {
            setRemoveError(rejectionText(error_, t`Could not remove the host. Try again.`));
        }
    };

    const hosts = oneRowPerHost(pages.flatMap((page) => page.data?.hosts ?? []));

    // A confirmation whose row has left the list (a reset of the later pages, say) is not carried back when the row returns.
    useEffect(() => {
        if (pendingRemoval === null || hosts.some((row) => row.host === pendingRemoval.host)) {
            return;
        }

        // The prompt, and the Confirm button that held focus, leave with the row: the host field takes focus if it was lost.
        focusInputAfterRemoval.current = true;
        setPendingRemoval(null);
    }, [hosts, pendingRemoval]);

    let listBody: ReactNode;

    if (isPending) {
        listBody = (
            <div className="text-muted-foreground py-6 text-center text-sm" role="status">
                {t`Loading approved hosts…`}
            </div>
        );
    } else if (isError && !data) {
        listBody = (
            <div className="text-destructive py-6 text-center text-sm" role="alert">
                {t`Could not load approved hosts. Try again later.`}
            </div>
        );
    } else if (hosts.length > 0) {
        listBody = (
            // Markers are kept (`list-disc`): a list styled without them loses its list semantics in some browsers.
            <ul aria-label={t`Approved hosts`} className="divide-border list-disc divide-y pl-5" ref={listRef} tabIndex={-1}>
                {hosts.map((row) => (
                    <li className="flex flex-wrap items-center justify-between gap-2 py-2" key={row.host}>
                        <div className="min-w-0">
                            <span className="font-mono text-sm break-all">{row.host}</span>
                            <span className="text-muted-foreground block text-xs">
                                {t`Approved ${new Date(row.createdAt).toLocaleDateString(i18n.locale)}`}
                            </span>
                        </div>
                        {pendingRemoval?.host === row.host ? (
                            <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
                                <span
                                    className="min-w-0 break-words"
                                    id={`remove-warning-${row.host}`}
                                >{t`Events to ${row.host} will stop. Its subscriptions are deleted, and approving the host again does not restore them.`}</span>
                                <Button
                                    aria-describedby={`remove-warning-${row.host}`}
                                    className="h-auto max-w-full min-w-0 py-1 text-left break-all whitespace-normal any-pointer-coarse:min-h-11"
                                    disabled={removeHost.isPending || addHost.isPending || locked}
                                    focusableWhenDisabled
                                    onClick={async () => {
                                        await confirmRemoval(pendingRemoval.host, pendingRemoval.approvedAt);
                                    }}
                                    ref={focusWhenMounted}
                                    size="sm"
                                    variant="destructive"
                                >
                                    {t`Confirm removal of ${row.host}`}
                                </Button>
                                <Button
                                    className="any-pointer-coarse:min-h-11"
                                    disabled={removeHost.isPending}
                                    onClick={cancelRemoval}
                                    size="sm"
                                    variant="outline"
                                >
                                    {t`Cancel`}
                                </Button>
                            </div>
                        ) : (
                            <Button
                                aria-label={t`Remove ${row.host}`}
                                className="any-pointer-coarse:min-h-11"
                                disabled={removeHost.isPending || addHost.isPending || locked}
                                onClick={() => {
                                    setRemoveError(null);
                                    // A merge can leave later duplicate rows, which the owner saw as this one host: the latest of them is the approval seen.
                                    const seenAt = Math.max(
                                        ...pages
                                            .flatMap((page) => page.data?.hosts ?? [])
                                            .filter((item) => item.host === row.host)
                                            .map((item) => item.createdAt),
                                    );

                                    setPendingRemoval({ approvedAt: seenAt, host: row.host });
                                }}
                                ref={(node) => {
                                    // Mounts again when a cancelled confirmation closes: focus goes back to its Remove button.
                                    if (!node || returnFocusTo.current !== row.host) {
                                        return;
                                    }

                                    returnFocusTo.current = null;
                                    node.focus();
                                }}
                                size="sm"
                                variant="outline"
                            >
                                {t`Remove`}
                            </Button>
                        )}
                    </li>
                ))}
            </ul>
        );
    } else {
        listBody = (
            <div className="text-muted-foreground py-6 text-center text-sm">
                {t`No hosts approved yet. Events are not sent to a callback until its host is approved.`}
            </div>
        );
    }

    return (
        <SettingsCard {...properties} description={t`Approve the callback hosts that Events webhooks may send to.`} header={t`Event webhook hosts`}>
            <div className="space-y-4" ref={contentRef} tabIndex={-1}>
                {isError && data ? (
                    // The list on screen is the last one read: say so, rather than let it pass for the current list.
                    <p className="text-destructive text-sm" role="alert">
                        {t`Could not load approved hosts. Try again later.`}
                    </p>
                ) : null}
                {impersonation === "impersonating" ? (
                    // The controls below are disabled for this reason, so it is said where they are.
                    <p className="text-muted-foreground text-sm">{t`Callback hosts can't be changed while impersonating.`}</p>
                ) : null}
                {listBody}
                <StatusMessage className="text-muted-foreground text-sm">
                    {offline ? t`You are offline. More hosts load when the connection returns.` : null}
                </StatusMessage>
                {nextCursor || loadingMore || waitingForNetwork ? (
                    <Button
                        aria-busy={loadingMore}
                        className="any-pointer-coarse:min-h-11"
                        disabled={loadingMore || waitingForNetwork || refreshing}
                        focusableWhenDisabled
                        onBlur={(event) => {
                            // A button that unmounts while focused gives no next target: that stays marked, so the effect above can hand focus on.
                            if (event.relatedTarget !== null) {
                                loadMoreFocused.current = false;
                            }
                        }}
                        onClick={() => {
                            if (nextCursor === null) {
                                return;
                            }

                            focusListWhenLoaded.current = true;
                            setCursors((previous) => [...previous, nextCursor]);
                        }}
                        onFocus={() => {
                            loadMoreFocused.current = true;
                        }}
                        ref={loadMoreRef}
                        size="sm"
                        variant="outline"
                    >
                        {loadingMore ? t`Loading more hosts…` : t`Load more hosts`}
                    </Button>
                ) : null}
                {bound && pages.some((page) => page.isError) ? (
                    <Button
                        className="any-pointer-coarse:min-h-11"
                        onClick={() => {
                            focusListWhenLoaded.current = true;

                            // A cursor minted by an older build is refused for good: start the walk over from the first page, which
                            // names a fresh boundary, instead of sending the rejected cursor again.
                            const cursorRefused = pages.some((page) => page.isError && errorCode(page.error) === "INVALID_CURSOR");

                            if (cursorRefused) {
                                setCursors([]);
                                void pages[0]?.refetch();

                                return;
                            }

                            for (const page of pages) {
                                // Read again only for this account: a bearer of another account must not fill its cache.
                                if (bound && page.isError) {
                                    void page.refetch();
                                }
                            }
                        }}
                        ref={tryAgainRef}
                        size="sm"
                        variant="outline"
                    >
                        {t`Try again`}
                    </Button>
                ) : null}
                {/* Always rendered, so a screen reader that is told of the pending approval has a region to hear it from; focus stays on Approve. */}
                <p className="sr-only" role="status">
                    {addHost.isPending ? t`Approving…` : ""}
                </p>
                <StatusMessage className="text-muted-foreground text-sm">{removeHost.isPending ? t`Removing the host…` : null}</StatusMessage>
                <StatusMessage className="text-sm">
                    {approvalSaved ? (
                        <>
                            {t`Approved ${approvalSaved}.`}
                            {/* The same condition that renders Load more, read from the pages now on screen. */}
                            {nextCursor !== null && hosts.every((row) => row.host !== approvalSaved) ? ` ${t`Load more hosts to see it in the list.`}` : null}
                        </>
                    ) : null}
                </StatusMessage>
                {approvalNotice ? (
                    <p className="text-destructive text-sm" role="alert">
                        {approvalNotice}
                    </p>
                ) : null}
                {removeError ? (
                    <p className="text-destructive text-sm" id={removeErrorId} role="alert">
                        {removeError}
                    </p>
                ) : null}
                <form className="space-y-2" onSubmit={submit}>
                    <label className="text-sm font-medium" htmlFor={inputId}>
                        {t`Approve a callback host`}
                    </label>
                    <div className="flex flex-wrap gap-2">
                        <Input
                            aria-describedby={hostError !== null && hostInvalid ? `${hintId} ${hostErrorId}` : hintId}
                            aria-invalid={hostError !== null && hostInvalid ? true : undefined}
                            aria-required
                            autoComplete="off"
                            className="min-w-0 flex-1 any-pointer-coarse:[&_input]:min-h-11"
                            disabled={locked}
                            id={inputId}
                            onChange={(event) => {
                                draftEdits.current += 1;
                                setDraft(event.target.value);
                                // A refusal of the old value says nothing about the new one.
                                setHostError(null);
                                setHostInvalid(false);
                            }}
                            placeholder="hooks.example.com"
                            ref={inputRef}
                            spellCheck={false}
                            value={draft}
                        />
                        <Button
                            className="any-pointer-coarse:min-h-11"
                            disabled={addHost.isPending || removeHost.isPending || locked}
                            focusableWhenDisabled
                            type="submit"
                        >
                            {addHost.isPending ? t`Approving…` : t`Approve host`}
                        </Button>
                    </div>
                    <p className="text-muted-foreground text-xs" id={hintId}>
                        {t`The host name only, such as hooks.example.com. HTTPS on the standard port.`}
                    </p>
                    {hostError ? (
                        <p className="text-destructive text-sm" id={hostErrorId} role="alert">
                            {hostError}
                        </p>
                    ) : null}
                </form>
            </div>
        </SettingsCard>
    );
};

/**
 * The owner's approved callback hosts for Events webhooks. Only the signed-in owner can change the list: the server refuses the
 * API-key path, and refuses both changes to an admin acting as the owner. Removing a host stops deliveries to it, so the
 * removal is confirmed first.
 *
 * The card's state belongs to one account. The body is keyed by the signed-in user, so an account switch remounts it and drops
 * a draft, an error or a pending confirmation that was started for the account before.
 */
const EventWebhookHostsCard = ({ ...properties }: EventWebhookHostsCardProperties) => {
    const { data: session } = useAuthSession();
    const userId = session?.user.id;

    return <EventWebhookHostsForAccount key={userId ?? "signed-out"} {...properties} userId={userId} />;
};

export default EventWebhookHostsCard;
