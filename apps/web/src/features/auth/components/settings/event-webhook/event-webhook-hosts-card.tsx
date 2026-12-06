"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Input } from "@neore/ui/components/input";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ComponentProps, FormEvent, ReactNode } from "react";
import { useId, useRef, useState } from "react";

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
    const queryClient = useQueryClient();
    const impersonation = useImpersonationState();
    // An admin acting as the owner is refused by the server; the controls wait until that is known to be false.
    const locked = impersonation !== "self";
    const listKey = crpc.auth.event_webhook_hosts.listEventWebhookHosts.queryKey({});
    // Keyed by the account as well: a list cached for the previous account must not be shown as this one's.
    const { data, isError, isPending } = useQuery({
        ...crpc.auth.event_webhook_hosts.listEventWebhookHosts.queryOptions({}),
        enabled: userId !== undefined,
        queryKey: [...listKey, userId],
    });
    const addHost = useMutation(crpc.auth.event_webhook_hosts.addEventWebhookHost.mutationOptions());
    const removeHost = useMutation(crpc.auth.event_webhook_hosts.removeEventWebhookHost.mutationOptions());

    const inputId = useId();
    const hintId = useId();
    const hostErrorId = useId();
    const removeErrorId = useId();
    const inputRef = useRef<HTMLInputElement>(null);
    // The host whose Remove button takes focus back once its confirmation is cancelled.
    const returnFocusTo = useRef<string | null>(null);

    const [draft, setDraft] = useState("");
    const [hostError, setHostError] = useState<string | null>(null);
    const [removeError, setRemoveError] = useState<string | null>(null);
    const [pendingRemoval, setPendingRemoval] = useState<string | null>(null);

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
                return t`This account is being deleted, so no host can be approved.`;
            }
            case "ACCOUNT_MERGING": {
                return t`This account is being merged, so its hosts can't be changed right now.`;
            }
            case "HOST_LIMIT": {
                return t`This account has reached its limit of approved hosts. Remove one to approve another.`;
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
        await queryClient.invalidateQueries({ queryKey: listKey });
    };

    const submit = async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();

        const problem = hostProblemOf(draft);

        if (problem !== null) {
            setHostError(problemText(problem));

            return;
        }

        const submitted = draft;

        setHostError(null);

        try {
            await addHost.mutateAsync({ host: submitted.trim() });
            // Clears only what was submitted: the field stays editable while the request runs, and text typed since stays.
            setDraft((current) => (current === submitted ? "" : current));
            await refresh();
        } catch (error_) {
            setHostError(rejectionText(error_, t`Could not approve the host. Try again.`));
        }
    };

    const cancelRemoval = () => {
        returnFocusTo.current = pendingRemoval;
        setRemoveError(null);
        setPendingRemoval(null);
    };

    const confirmRemoval = async (host: string) => {
        setRemoveError(null);

        try {
            await removeHost.mutateAsync({ host });
            setPendingRemoval(null);
            // The row is gone, so focus moves to the field that stays on screen.
            inputRef.current?.focus();
            await refresh();
        } catch (error_) {
            setRemoveError(rejectionText(error_, t`Could not remove the host. Try again.`));
        }
    };

    const hosts = data ? oneRowPerHost(data.hosts) : [];

    let listBody: ReactNode;

    if (isPending) {
        listBody = <div className="text-muted-foreground py-6 text-center text-sm">{t`Loading approved hosts…`}</div>;
    } else if (isError && !data) {
        listBody = (
            <div className="text-destructive py-6 text-center text-sm" role="alert">
                {t`Could not load approved hosts. Try again later.`}
            </div>
        );
    } else if (hosts.length > 0) {
        listBody = (
            <ul aria-label={t`Approved hosts`} className="divide-border divide-y">
                {hosts.map((row) => (
                    <li className="flex flex-wrap items-center justify-between gap-2 py-2" key={row.host}>
                        <div className="min-w-0">
                            <span className="font-mono text-sm break-all">{row.host}</span>
                            <span className="text-muted-foreground block text-xs">
                                {t`Approved ${new Date(row.createdAt).toLocaleDateString(i18n.locale)}`}
                            </span>
                        </div>
                        {pendingRemoval === row.host ? (
                            <div className="flex flex-wrap items-center gap-2 text-sm">
                                <span>{t`Events to this host will stop.`}</span>
                                <Button
                                    disabled={removeHost.isPending || locked}
                                    onClick={async () => {
                                        await confirmRemoval(row.host);
                                    }}
                                    ref={focusWhenMounted}
                                    size="sm"
                                    variant="destructive"
                                >
                                    {t`Confirm removal`}
                                </Button>
                                <Button disabled={removeHost.isPending} onClick={cancelRemoval} size="sm" variant="outline">
                                    {t`Cancel`}
                                </Button>
                            </div>
                        ) : (
                            <Button
                                aria-label={t`Remove ${row.host}`}
                                disabled={removeHost.isPending || locked}
                                onClick={() => {
                                    setRemoveError(null);
                                    setPendingRemoval(row.host);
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
        <SettingsCard
            {...properties}
            description={t`Approve the callback hosts that Events webhooks may send to.`}
            header={t`Event webhook hosts`}
            instructions={impersonation === "impersonating" ? t`Callback hosts can't be changed while impersonating.` : undefined}
        >
            <div className="space-y-4">
                {listBody}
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
                            aria-describedby={hostError === null ? hintId : `${hintId} ${hostErrorId}`}
                            aria-invalid={hostError === null ? undefined : true}
                            autoComplete="off"
                            className="min-w-0 flex-1"
                            disabled={locked}
                            id={inputId}
                            onChange={(event) => {
                                setDraft(event.target.value);
                                // A refusal of the old value says nothing about the new one.
                                setHostError(null);
                            }}
                            placeholder="hooks.example.com"
                            ref={inputRef}
                            spellCheck={false}
                            value={draft}
                        />
                        <Button disabled={addHost.isPending || locked} type="submit">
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
