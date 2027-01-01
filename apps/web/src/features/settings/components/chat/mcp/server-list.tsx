import { useLingui } from "@lingui/react/macro";
import { urlCarriesLogin } from "@neore/backend/url-login";
import { Avatar, AvatarFallback, AvatarImage } from "@neore/ui/components/avatar";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import { Switch } from "@neore/ui/components/switch";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@neore/ui/components/tooltip";
import cn from "@neore/ui/utils/cn";
import { CircleNotchIcon, KeyIcon, PencilSimpleIcon, PlugChargingIcon, SignOutIcon, TrashIcon } from "@phosphor-icons/react";
import type { FC } from "react";

import { getServerFaviconUrl, getServerInitials } from "@/features/chat/core/utils/mcp";
import { useShownLogin } from "@/features/hiding/lib/use-shown-login";

import { CodingAgentSwitch } from "../coding-agent-switch";
import { TrustServerSwitch } from "../trust-server-switch";
import { StatusIndicator, ToolChips } from "./status-indicator";
import type { MCPServerConfig, MCPServerOwnClient, MCPServerSignIn, ServerStatusInfo } from "./types";
import { isSensitiveKey, maskValue, serverKey } from "./utilities";

export interface MCPServerListProps {
    editingIndex: number | null;
    onDelete: (index: number) => void;
    onEdit: (index: number) => void;
    onEditOwnClient: (server: MCPServerConfig) => void;
    onRemoveOwnClient: (server: MCPServerConfig) => void;
    onSignIn: (server: MCPServerConfig) => void;
    onSignOut: (server: MCPServerConfig) => void;
    onTest: (server: MCPServerConfig) => void;
    onToggle: (index: number, enabled: boolean) => void;
    /** Saved OAuth clients by `serverKey`. */
    ownClients: ReadonlyMap<string, MCPServerOwnClient>;
    /** Server name currently having its saved OAuth client removed, if any. */
    removingOwnClient?: string;
    servers: MCPServerConfig[];
    /** Server name currently starting a sign-in, if any. */
    signingIn?: string;
    /** Stored OAuth sign-ins by server name. */
    signIns: ReadonlyMap<string, MCPServerSignIn>;
    statuses: Record<string, ServerStatusInfo>;
}

export const MCPServerList: FC<MCPServerListProps> = ({
    editingIndex,
    onDelete,
    onEdit,
    onEditOwnClient,
    onRemoveOwnClient,
    onSignIn,
    onSignOut,
    onTest,
    onToggle,
    ownClients,
    removingOwnClient,
    servers,
    signingIn,
    signIns,
    statuses,
}) => {
    const { t } = useLingui();
    const shownLogin = useShownLogin();

    if (servers.length === 0) {
        return (
            <div className="text-muted-foreground border-border/50 py-3 text-sm not-first:border-t">{t`No MCP servers configured. Add a server to extend AI capabilities.`}</div>
        );
    }

    return (
        <>
            {servers.map((server, index) => {
                const key = serverKey(server);
                const statusInfo = statuses[key];
                const isTesting = statusInfo?.status === "connecting";
                // A sign-in is only this server's when the url still matches.
                const signIn = signIns.get(server.name);
                const ownSignIn = signIn && signIn.serverUrl === server.url ? signIn : undefined;
                const isSignedIn = ownSignIn?.status === "connected";
                const offerSignIn = !isSignedIn && (statusInfo?.requiresOAuth === true || ownSignIn !== undefined);
                const ownClient = ownClients.get(key);

                return (
                    <div
                        className={cn(
                            "@container/settings-row border-border/50 py-3 transition-colors not-first:border-t",
                            editingIndex === index && "bg-muted/40 -mx-3 rounded-lg px-3",
                        )}
                        key={key}
                    >
                        <div className="flex flex-col gap-3 @lg/settings-row:grid @lg/settings-row:grid-cols-[minmax(0,1fr)_auto] @lg/settings-row:items-center @lg/settings-row:gap-8">
                            <button
                                className="flex min-w-0 cursor-pointer items-center gap-3 bg-transparent text-left"
                                onClick={() => onEdit(index)}
                                type="button"
                            >
                                <Avatar className="size-7 shrink-0" size="sm">
                                    {(server.icon || getServerFaviconUrl(server.url)) && <AvatarImage src={server.icon || getServerFaviconUrl(server.url)} />}
                                    <AvatarFallback>{getServerInitials(server.name)}</AvatarFallback>
                                </Avatar>
                                <div className="min-w-0 flex-1">
                                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                        <span className="min-w-0 text-sm font-medium break-words">{server.name}</span>
                                        <Badge className="px-1.5 py-0" variant="outline">
                                            {server.protocol.toUpperCase()}
                                        </Badge>
                                        {statusInfo && <StatusIndicator info={statusInfo} />}
                                        {isSignedIn && (
                                            <Badge className="px-1.5 py-0" variant="secondary">
                                                {ownSignIn.accountLabel ? t`Signed in · ${shownLogin(ownSignIn.accountLabel)}` : t`Signed in`}
                                            </Badge>
                                        )}
                                        {ownSignIn && !isSignedIn && (
                                            <Badge className="px-1.5 py-0" variant="destructive">
                                                {t`Sign-in expired`}
                                            </Badge>
                                        )}
                                    </div>
                                    <p className="text-muted-foreground truncate text-xs" title={server.url}>
                                        {server.url}
                                    </p>
                                    {urlCarriesLogin(server.url) && (
                                        <p className="text-destructive text-xs">{t`Not connected: put the login in a header, not in the address`}</p>
                                    )}
                                    {server.headers && server.headers.length > 0 && (
                                        <p className="text-muted-foreground text-xs">
                                            {t`${server.headers.length} custom headers`}
                                            {server.headers.some((h) => isSensitiveKey(h.key))
                                                ? ` \u{B7} ${server.headers.flatMap((h) => (isSensitiveKey(h.key) ? [`${h.key}: ${maskValue(h.value)}`] : [])).join(", ")}`
                                                : ""}
                                        </p>
                                    )}
                                </div>
                            </button>
                            <div className="flex flex-wrap items-center gap-1">
                                {offerSignIn && (
                                    <Button
                                        aria-busy={signingIn === server.name}
                                        disabled={signingIn === server.name}
                                        onClick={() => onSignIn(server)}
                                        size="sm"
                                        variant="outline"
                                    >
                                        {signingIn === server.name ? (
                                            <CircleNotchIcon aria-hidden="true" className="mr-1 size-3.5 animate-spin" />
                                        ) : (
                                            <KeyIcon aria-hidden="true" className="mr-1 size-3.5" />
                                        )}
                                        {t`Sign in`}
                                        <span className="sr-only">{t`to ${server.name}`}</span>
                                    </Button>
                                )}
                                {ownSignIn && (
                                    <Button
                                        aria-label={t`Sign out of ${server.name}`}
                                        className="size-8 p-0"
                                        onClick={() => onSignOut(server)}
                                        size="sm"
                                        variant="ghost"
                                    >
                                        <SignOutIcon aria-hidden="true" className="size-3.5" />
                                    </Button>
                                )}
                                <TooltipProvider>
                                    <Tooltip>
                                        <TooltipTrigger
                                            render={
                                                <Button
                                                    aria-label={t`Test connection`}
                                                    className="size-8 p-0"
                                                    disabled={isTesting}
                                                    onClick={() => onTest(server)}
                                                    size="sm"
                                                    variant="ghost"
                                                >
                                                    {isTesting ? (
                                                        <CircleNotchIcon aria-hidden="true" className="size-3.5 animate-spin" />
                                                    ) : (
                                                        <PlugChargingIcon aria-hidden="true" className="size-3.5" />
                                                    )}
                                                </Button>
                                            }
                                        />
                                        <TooltipContent side="top">{t`Test connection`}</TooltipContent>
                                    </Tooltip>
                                </TooltipProvider>
                                <Switch
                                    aria-label={t`Toggle ${server.name}`}
                                    checked={server.enabled}
                                    onCheckedChange={(checked) => onToggle(index, checked)}
                                />
                                <Button
                                    aria-label={t`Delete ${server.name}`}
                                    className="text-destructive hover:text-destructive size-8 p-0"
                                    onClick={() => onDelete(index)}
                                    size="sm"
                                    variant="ghost"
                                >
                                    <TrashIcon aria-hidden="true" className="size-4" />
                                </Button>
                            </div>
                        </div>

                        {ownClient && (
                            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
                                <p className="text-muted-foreground min-w-0 text-xs break-all">
                                    {ownClient.hasSecret ? t`OAuth client ${ownClient.clientId} · secret saved` : t`OAuth client ${ownClient.clientId}`}
                                </p>
                                <Button
                                    aria-label={t`Edit the OAuth client of ${server.name}`}
                                    onClick={() => onEditOwnClient(server)}
                                    size="xs"
                                    variant="ghost"
                                >
                                    <PencilSimpleIcon aria-hidden="true" />
                                    {t`Edit`}
                                </Button>
                                <Button
                                    aria-busy={removingOwnClient === server.name}
                                    aria-label={t`Remove the OAuth client of ${server.name}`}
                                    className="text-destructive hover:text-destructive"
                                    disabled={removingOwnClient === server.name}
                                    onClick={() => onRemoveOwnClient(server)}
                                    size="xs"
                                    variant="ghost"
                                >
                                    <TrashIcon aria-hidden="true" />
                                    {t`Remove`}
                                </Button>
                            </div>
                        )}

                        {/* Tool chips — show when we have test results */}
                        {statusInfo?.status === "connected" && statusInfo.tools.length > 0 && <ToolChips tools={statusInfo.tools} />}

                        <CodingAgentSwitch server={{ url: server.url }} sharesAddress={servers.some((other) => other !== server && other.url === server.url)} />
                        <TrustServerSwitch server={{ kind: "mcp", name: server.name, url: server.url }} />
                    </div>
                );
            })}
        </>
    );
};
