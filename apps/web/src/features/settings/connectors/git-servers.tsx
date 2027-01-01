"use client";

import { useLingui } from "@lingui/react/macro";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import ConfirmDialog from "@neore/ui/components/confirm-dialog";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPopup, DialogTitle } from "@neore/ui/components/dialog";
import { DialogAction } from "@neore/ui/components/dialog-action";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@neore/ui/components/field";
import { Input } from "@neore/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import type { FC, FormEvent } from "react";
import { useId, useState } from "react";

import { useShownLogin } from "@/features/hiding/lib/use-shown-login";

import type { GitServerInput } from "./hooks/use-git-servers";
import { useGitServers } from "./hooks/use-git-servers";
import RequestNounSetting from "./request-noun-setting";

type Kind = GitServerInput["kind"];
type Servers = NonNullable<ReturnType<typeof useGitServers>["list"]["data"]>["connections"];
type Server = Servers[number];

const LABELS: Record<Kind, string> = { azure: "Azure DevOps", gitlab: "GitLab" };
const DAY_MS = 86_400_000;
/** How long before a token ends the row says so. */
const EXPIRY_NOTICE_MS = 14 * DAY_MS;

const addressOf = (server: Pick<Server, "basePath" | "origin">): string => `${new URL(server.origin).host}${server.basePath}`;

/** The dialog that takes a server's address and a token for it. `replacing`: the server whose token is given again. */
const ConnectDialog: FC<{ onClose: () => void; replacing: Server | null }> = ({ onClose, replacing }) => {
    const { t } = useLingui();
    const { connect } = useGitServers();
    const id = useId();
    const [kind, setKind] = useState<Kind>(replacing?.kind ?? "gitlab");
    const [address, setAddress] = useState(replacing === null ? "gitlab.com" : addressOf(replacing));
    const [token, setToken] = useState("");
    const [problem, setProblem] = useState<{ field: "address" | "form" | "token"; text: string } | null>(null);
    const items = (["gitlab", "azure"] as const).map((value) => {
        return { label: LABELS[value], value };
    });
    const label = LABELS[kind];
    const tokenHelp: Record<Kind, string> = {
        azure: t`Create a personal access token for this organization with read and write access to Code and Work Items, and read and execute access to Build.`,
        gitlab: t`Create a personal access token with the api scope.`,
    };

    const problemOf = (outcome: { missingScopes?: string[]; status: string }): typeof problem => {
        const scopes = outcome.missingScopes?.join(", ") ?? "";
        const problems: Record<string, NonNullable<typeof problem>> = {
            forbidden: { field: "form", text: t`${label} took the token but refuses this account or this address. Ask its administrator.` },
            host_error: { field: "form", text: t`${label} answered unexpectedly. Try again in a moment.` },
            invalid_address: { field: "address", text: t`That is not the address of a server.` },
            limit: { field: "form", text: t`You have connected as many servers as is allowed. Remove one first.` },
            missing_scope: { field: "token", text: t`The token lacks these permissions: ${scopes}.` },
            not_https: { field: "address", text: t`The address has to start with https://.` },
            not_this_host: { field: "address", text: t`No ${label} server answered at that address.` },
            private_address: { field: "address", text: t`Neore cannot reach a private or local address. The server has to be reachable from the internet.` },
            rate_limited: { field: "form", text: t`${label} is limiting requests. Try again in a few minutes.` },
            token_expired: { field: "token", text: t`That token has expired. Create a new one.` },
            token_refused: { field: "token", text: t`${label} did not accept that token.` },
            unreachable: { field: "address", text: t`No server could be reached at that address.` },
        };

        return problems[outcome.status] ?? { field: "form", text: t`Could not connect. Try again.` };
    };

    const submit = async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        setProblem(null);

        const outcome = await connect.mutateAsync({ address, kind, token }).catch(() => {
            return { status: "failed" as const };
        });

        if (outcome.status === "ok") {
            onClose();
        } else {
            setProblem(problemOf(outcome));
        }
    };

    const errorFor = (field: "address" | "token") => (problem?.field === field ? <FieldError id={`${id}-${field}-error`}>{problem.text}</FieldError> : null);
    const describe = (field: "address" | "token") => [`${id}-${field}-help`, problem?.field === field && `${id}-${field}-error`].filter(Boolean).join(" ");

    return (
        <Dialog onOpenChange={(open) => !open && onClose()} open>
            <DialogPopup>
                <form onSubmit={submit}>
                    <DialogHeader>
                        <DialogTitle>{replacing === null ? t`Connect a Git server` : t`Replace the token`}</DialogTitle>
                        <DialogDescription>
                            {t`Neore uses the token as you, only on this server: to read your changes, and to write what you ask for. It is stored encrypted and never shown again.`}
                        </DialogDescription>
                    </DialogHeader>
                    <FieldGroup className="px-6 py-2">
                        <Field>
                            <FieldLabel htmlFor={`${id}-kind`}>{t`Service`}</FieldLabel>
                            <Select
                                disabled={replacing !== null}
                                items={items}
                                onValueChange={(next) => {
                                    if (next === null) {
                                        return;
                                    }

                                    setKind(next);
                                    setAddress(next === "gitlab" ? "gitlab.com" : "dev.azure.com/");
                                    setProblem(null);
                                }}
                                value={kind}
                            >
                                <SelectTrigger id={`${id}-kind`}>
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    {items.map((item) => (
                                        <SelectItem key={item.value} value={item.value}>
                                            {item.label}
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </Field>
                        <Field>
                            <FieldLabel htmlFor={`${id}-address`}>{t`Address`}</FieldLabel>
                            <Input
                                aria-describedby={describe("address")}
                                aria-invalid={problem?.field === "address"}
                                autoCapitalize="none"
                                disabled={replacing !== null}
                                id={`${id}-address`}
                                inputMode="url"
                                onChange={(event) => setAddress(event.target.value)}
                                required
                                spellCheck={false}
                                value={address}
                            />
                            <FieldDescription id={`${id}-address-help`}>
                                {kind === "gitlab" ? t`gitlab.com, or the address of your own server.` : t`dev.azure.com/ and the name of your organization.`}
                            </FieldDescription>
                            {errorFor("address")}
                        </Field>
                        <Field>
                            <FieldLabel htmlFor={`${id}-token`}>{t`Access token`}</FieldLabel>
                            <Input
                                aria-describedby={describe("token")}
                                aria-invalid={problem?.field === "token"}
                                // Not "off", which browsers ignore here: they would offer to save the token as the sign-in to Neore.
                                autoComplete="new-password"
                                id={`${id}-token`}
                                onChange={(event) => setToken(event.target.value)}
                                required
                                type="password"
                                value={token}
                            />
                            <FieldDescription id={`${id}-token-help`}>{tokenHelp[kind]}</FieldDescription>
                            {errorFor("token")}
                        </Field>
                        {problem?.field === "form" && <FieldError>{problem.text}</FieldError>}
                    </FieldGroup>
                    <DialogFooter>
                        <Button onClick={onClose} type="button" variant="outline">
                            {t`Cancel`}
                        </Button>
                        <DialogAction disabled={connect.isPending} focusableWhenDisabled type="submit">
                            {connect.isPending ? t`Checking the token…` : t`Connect`}
                        </DialogAction>
                    </DialogFooter>
                </form>
            </DialogPopup>
        </Dialog>
    );
};

const ServerRow: FC<{ onRemove: () => void; onReplace: () => void; server: Server }> = ({ onRemove, onReplace, server }) => {
    const { i18n, t } = useLingui();
    const shownLogin = useShownLogin();
    const address = addressOf(server);
    // Read once: a row that stays open for days is no reason to re-render it.
    const [now] = useState(() => Date.now());
    const ends = server.expiresAt === null ? undefined : new Date(server.expiresAt).toLocaleDateString(i18n.locale, { timeZone: "UTC" });
    const hasEnded = server.expiresAt !== null && server.expiresAt <= now;
    const endsSoon = !hasEnded && server.expiresAt !== null && server.expiresAt - now < EXPIRY_NOTICE_MS;

    return (
        <li className="flex flex-wrap items-center justify-between gap-3 py-3">
            <div className="min-w-0 space-y-0.5">
                <p className="truncate text-sm font-medium">{address}</p>
                <p className="text-muted-foreground text-xs">
                    {t`${LABELS[server.kind]}, as ${shownLogin(server.login)}`}
                    {ends !== undefined && !hasEnded && ` · ${t`token ends on ${ends}`}`}
                </p>
            </div>
            <div className="flex items-center gap-2">
                {hasEnded && <Badge variant="destructive">{t`Token expired`}</Badge>}
                {endsSoon && <Badge variant="outline">{t`Ends soon`}</Badge>}
                <Button aria-label={t`Replace token: ${address}`} onClick={onReplace} size="sm" variant="outline">
                    {t`Replace token`}
                </Button>
                <Button aria-label={t`Remove: ${address}`} onClick={onRemove} size="sm" variant="ghost">
                    {t`Remove`}
                </Button>
            </div>
        </li>
    );
};

/** Git servers reached with an access token: GitLab, on gitlab.com or a server of one's own, and Azure DevOps. */
const GitServers: FC = () => {
    const { t } = useLingui();
    const { list, remove } = useGitServers();
    const [connecting, setConnecting] = useState<{ replacing: Server | null } | null>(null);
    const [removing, setRemoving] = useState<Server | null>(null);
    const [removeFailed, setRemoveFailed] = useState(false);
    const servers = list.data?.connections ?? [];
    const removingAddress = removing === null ? "" : addressOf(removing);
    const isFull = list.data !== undefined && servers.length >= list.data.limit;

    return (
        <section aria-labelledby="settings-git-servers" className="space-y-3 pt-6">
            <div className="flex flex-wrap items-start justify-between gap-3 px-1">
                <div className="min-w-0 flex-1 space-y-1">
                    <h3 className="text-sm font-semibold" id="settings-git-servers">{t`Git servers`}</h3>
                    <p className="text-muted-foreground text-sm">
                        {t`Review and merge changes in Develop from GitLab and Azure DevOps. These are connected with an access token instead of a sign-in.`}
                    </p>
                </div>
                <Button disabled={isFull} onClick={() => setConnecting({ replacing: null })} size="sm" variant="outline">
                    {t`Connect a Git server`}
                </Button>
            </div>
            {list.isError && !list.data && (
                <p className="text-destructive px-1 text-sm" role="alert">
                    {t`Your Git servers could not be loaded.`}
                </p>
            )}
            {servers.length > 0 && (
                <ul className="surface-raised divide-border/50 divide-y overflow-hidden rounded-xl px-4" data-slot="settings-card-body">
                    {servers.map((server) => (
                        <ServerRow
                            key={server.id}
                            onRemove={() => {
                                setRemoveFailed(false);
                                setRemoving(server);
                            }}
                            onReplace={() => setConnecting({ replacing: server })}
                            server={server}
                        />
                    ))}
                </ul>
            )}
            <RequestNounSetting />
            {removeFailed && (
                <p className="text-destructive px-1 text-sm" role="alert">
                    {t`Could not remove the server. Try again.`}
                </p>
            )}
            {connecting !== null && <ConnectDialog onClose={() => setConnecting(null)} replacing={connecting.replacing} />}
            <ConfirmDialog
                confirmLabel={t`Remove`}
                description={t`Neore forgets the token, and Develop no longer reads ${removingAddress}. The token stays valid there until you revoke it on the server.`}
                onConfirm={async () => {
                    if (removing === null) {
                        return;
                    }

                    const { id } = removing;

                    setRemoving(null);
                    await remove(id).catch(() => setRemoveFailed(true));
                }}
                onOpenChange={(open) => !open && setRemoving(null)}
                open={removing !== null}
                title={t`Remove ${removingAddress}?`}
            />
        </section>
    );
};

export default GitServers;
