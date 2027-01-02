"use client";

import { useLingui } from "@lingui/react/macro";
import { isHostCapabilityAvailable } from "@neore/backend/source-control/capabilities";
import type { DevelopHost } from "@neore/backend/source-control/develop-hosts";
import { hostFor } from "@neore/backend/source-control/develop-hosts";
import { REPOSITORY_ADDRESS_MAX_CHARS } from "@neore/backend/source-control/repo-address";
import { Button } from "@neore/ui/components/button";
import { Input } from "@neore/ui/components/input";
import { Skeleton } from "@neore/ui/components/skeleton";
import type { FormEvent } from "react";
import { useId, useState } from "react";

import { Private } from "@/features/hiding/components/private";
import { useShownLogin } from "@/features/hiding/lib/use-shown-login";
import env from "@/lib/env";

import { TOUCH } from "../lib/touch";
import { useRefreshWatchedOnOpen, useWatchedRepositories, useWatchMutations } from "../lib/use-watched";
import type { HostInfo } from "./host-info";

type Watched = NonNullable<ReturnType<typeof useWatchedRepositories>["data"]>["watched"][number];

const webhookUrl = (id: string): string => `${env.VITE_LUNORA_URL}/source-control/webhook/${id}`;

/** Owns the mutation that issues the secret, so the secret it returns is the one this row shows. */
const WebhookSetup = ({ watched }: { watched: Watched }) => {
    const { t } = useLingui();
    const { disableWebhook, enableWebhook } = useWatchMutations();
    const issued = enableWebhook.data?.status === "ok" ? enableWebhook.data : undefined;
    // Which of the host's own fields takes the secret, by how it proves a delivery.
    const steps = {
        sign_in: t`A project administrator adds this under the project's service hooks, as a web hook for each pull request event. Any user name works; the secret goes in the password field. Without it a new review request waits for the next poll, up to 30 minutes. The secret is shown once.`,
        token: t`Add this under the project's webhooks, with the secret as the secret token, and tick merge request events. Without them a new review request waits for the next poll, up to 30 minutes. The secret is shown once.`,
        signature: t`Add this as a webhook on the repository (content type JSON). Choose individual events and tick Pull requests and Pull request reviews: without them a new review request waits for the next poll, up to 30 minutes. The secret is shown once.`,
    };

    return (
        <div className="space-y-2 text-xs">
            {issued && (
                <div className="surface-well space-y-1 rounded-lg p-2">
                    <p>{steps[issued.secretUse ?? "signature"]}</p>
                    <p className="break-all">
                        <span className="font-medium">{t`URL`}:</span> <Private label={t`URL`}>{webhookUrl(issued.id)}</Private>
                    </p>
                    <p className="break-all">
                        <span className="font-medium">{t`Secret`}:</span>{" "}
                        <code>
                            <Private label={t`Secret`}>{issued.secret}</Private>
                        </code>
                    </p>
                </div>
            )}
            <p className="text-muted-foreground">
                {t`A webhook only tells Neore to look again sooner. Polling keeps working without one.`}
                {watched.webhook.seenAt > 0 && ` ${t`Last heard from it`}: ${new Date(watched.webhook.seenAt).toLocaleString()}.`}
            </p>
            <div className="flex flex-wrap gap-2">
                <Button disabled={enableWebhook.isPending} onClick={() => enableWebhook.mutate({ repository: watched.repository })} size="sm" variant="outline">
                    {watched.webhook.enabled ? t`Issue a new secret` : t`Set up a webhook`}
                </Button>
                {watched.webhook.enabled && (
                    <Button
                        disabled={disableWebhook.isPending}
                        onClick={() => disableWebhook.mutate({ repository: watched.repository })}
                        size="sm"
                        variant="outline"
                    >
                        {t`Remove the webhook`}
                    </Button>
                )}
            </div>
        </div>
    );
};

const WatchedRow = ({ onSelect, watched, webhooks }: { onSelect: (repo: string, number: number) => void; watched: Watched; webhooks: boolean }) => {
    const { t } = useLingui();
    const shownLogin = useShownLogin();
    const { unwatch } = useWatchMutations();
    const problems: Record<Exclude<Watched["lastStatus"], "ok">, string> = {
        forbidden: t`No access to this repository.`,
        host_error: t`The host did not answer. Trying again later.`,
        needs_reconnect: t`Sign in to the host again to keep this fresh.`,
        not_connected: t`Connect the host to keep this fresh.`,
        not_found: t`This repository was not found.`,
        rate_limited: t`The host is limiting requests. Trying again later.`,
    };

    const waiting = watched.dirty ? ` · ${t`a change is waiting to be read`}` : "";
    const checkedNote = watched.checkedAt === 0 ? t`Not read yet.` : `${t`Checked`} ${new Date(watched.checkedAt).toLocaleTimeString()}${waiting}`;

    return (
        <li className="space-y-2 p-3">
            <div className="flex items-center justify-between gap-2">
                <span className="truncate text-sm font-medium">{watched.repository}</span>
                <Button
                    aria-label={t`Stop watching ${watched.repository}`}
                    disabled={unwatch.isPending}
                    onClick={() => unwatch.mutate({ repository: watched.repository })}
                    size="sm"
                    variant="ghost"
                >
                    {t`Stop`}
                </Button>
            </div>
            {watched.lastStatus !== "ok" && <p className="text-destructive text-xs">{problems[watched.lastStatus]}</p>}
            <p className="text-muted-foreground text-xs">{checkedNote}</p>
            {watched.requested.length > 0 && (
                <ul aria-label={t`Review requests in ${watched.repository}`} className="surface-raised divide-border/50 divide-y overflow-hidden rounded-xl">
                    {watched.requested.map((request) => (
                        <li key={request.number}>
                            <button
                                className="hover:bg-muted/50 focus-visible:ring-ring w-full px-3 py-1.5 text-left text-xs outline-none focus-visible:ring-2"
                                onClick={() => onSelect(watched.repository, request.number)}
                                type="button"
                            >
                                <span className="block truncate font-medium">{request.title}</span>
                                <span className="text-muted-foreground">
                                    #{request.number} · {shownLogin(request.authorLogin)}
                                </span>
                            </button>
                        </li>
                    ))}
                </ul>
            )}
            {webhooks && <WebhookSetup watched={watched} />}
        </li>
    );
};

/**
 * The repositories the user chose to keep fresh, with the review requests found in each. Read again when this opens
 * (`useRefreshWatchedOnOpen`) and by the backend's polling afterwards; the list is live.
 */
const WatchedRepositories = ({
    address,
    hosts,
    onSelect,
}: {
    /** The server the page is of, `null` for the connector's host: whose form of a repository's name the field shows. */
    address: string | null;
    hosts: ReadonlyArray<DevelopHost<HostInfo>>;
    onSelect: (repo: string, number: number) => void;
}) => {
    const { t } = useLingui();
    const list = useWatchedRepositories(true);
    const { watch } = useWatchMutations();
    const [repo, setRepo] = useState("");
    const errorId = useId();

    useRefreshWatchedOnOpen(true);

    const problems = {
        invalid: t`That is not a repository address.`,
        limit: t`You are watching as many repositories as is allowed.`,
        not_connected: t`That repository is on a server you have not connected. Connect it in the settings first.`,
    };
    const rejected = watch.data === undefined || watch.data.status === "ok" ? undefined : watch.data.status;

    const submit = (event: FormEvent<HTMLFormElement>): void => {
        event.preventDefault();

        if (repo.trim() === "") {
            return;
        }

        watch.mutate({ repository: repo }, { onSuccess: (outcome) => outcome.status === "ok" && setRepo("") });
    };

    return (
        <section aria-label={t`Watched repositories`} className="space-y-3">
            <h2 className="text-sm font-semibold">{t`Watched repositories`}</h2>
            <p className="text-muted-foreground text-xs">{t`Neore keeps these up to date and tells you when someone asks for your review.`}</p>
            <form className="flex gap-2" onSubmit={submit}>
                <Input
                    aria-describedby={rejected && errorId}
                    aria-invalid={rejected !== undefined}
                    aria-label={t`Repository to watch`}
                    maxLength={REPOSITORY_ADDRESS_MAX_CHARS}
                    onChange={(event) => setRepo(event.target.value)}
                    placeholder={address === null ? t`owner/name` : t`${address}/group/name`}
                    value={repo}
                />
                <Button className={TOUCH} disabled={watch.isPending} type="submit" variant="outline">
                    {t`Watch`}
                </Button>
            </form>
            {rejected && (
                <p className="text-destructive text-xs" id={errorId} role="alert">
                    {problems[rejected]}
                </p>
            )}
            {list.isError && !list.data && (
                <p className="text-destructive text-sm" role="alert">
                    {t`Your watched repositories could not be loaded.`}
                </p>
            )}
            {/* repo-rule-disable-next-line live-region-mounted-with-its-message -- a loading placeholder: it is there from the first render and leaves with the data, so there is no text added to a region that was already on the page */}
            {list.isPending && <Skeleton aria-label={t`Loading`} className="h-12 w-full" role="status" />}
            {list.data && list.data.watched.length === 0 && <p className="text-muted-foreground text-sm">{t`You are not watching any repository.`}</p>}
            {list.data && list.data.watched.length > 0 && (
                <ul className="surface-raised divide-border/50 divide-y overflow-hidden rounded-xl">
                    {list.data.watched.map((watched) => (
                        <WatchedRow
                            key={watched.id}
                            onSelect={onSelect}
                            watched={watched}
                            webhooks={isHostCapabilityAvailable(hostFor(hosts, watched.repository, undefined)?.host.capabilities, "freshness.webhooks")}
                        />
                    ))}
                </ul>
            )}
        </section>
    );
};

export default WatchedRepositories;
