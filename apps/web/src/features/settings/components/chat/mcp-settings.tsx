"use client";

import { useLingui } from "@lingui/react/macro";
import { api } from "@neore/backend/api";
import { urlCarriesLogin } from "@neore/backend/url-login";
import { ArrowSquareOutIcon, PlusIcon } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FC } from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import SettingsCard from "@/components/settings/settings-card";
import { useAction, useCRPC, useLunoraActionOptions } from "@/lib/lunora/crpc";

import { OwnClientDialog } from "./mcp/own-client-dialog";
import { consumeMcpInstallRequests } from "./mcp/pending-install";
import { MCPServerCatalog } from "./mcp/server-catalog";
import { MCPServerForm } from "./mcp/server-form";
import { MCPServerList } from "./mcp/server-list";
import TrustServerDialog from "./mcp/trust-server-dialog";
import type { CatalogServer, MCPHeader, MCPProtocol, MCPServerConfig, MCPServerFormData, ServerStatusInfo } from "./mcp/types";
import { catalogServerToFormData, EMPTY_SERVER, findMissingSetupField, hasUnresolvedPlaceholder, isValidUrl, serverKey } from "./mcp/utilities";
import McpImportDialog from "./mcp-import-dialog";

interface MCPTestResult {
    error?: string;
    latencyMs: number;
    ok: boolean;
    requiresOAuth?: boolean;
    tools: string[];
}

/** Tools a notice names before it counts the rest. */
const MAX_NAMED_TOOLS = 10;

/** What a save that ended allows tells the person. `firstStep`: what the server needs before Tool Permissions lists its tools again. */
const useEndedAllowsText = () => {
    const { t } = useLingui();

    return useCallback(
        (endedAllows: string[], firstStep?: "sign-in" | "switch-on"): string => {
            const namesText = endedAllows.slice(0, MAX_NAMED_TOOLS).join(", ");
            const more = endedAllows.length - MAX_NAMED_TOOLS;
            const tools = more > 0 ? t`${namesText}, +${more} more` : namesText;
            const text = t`No longer always allowed, because the server's name or address changed: ${tools}. Tasks and triggers run without a tool that asks first. Allow it again under Tool Permissions.`;

            if (firstStep === undefined) {
                return text;
            }

            return `${text} ${firstStep === "sign-in" ? t`Sign in to the server first.` : t`Switch the server on first.`}`;
        },
        [t],
    );
};

const MCPSettings: FC = () => {
    const { t } = useLingui();
    const endedAllowsText = useEndedAllowsText();
    const crpc = useCRPC();
    const { data: aiPreferences } = useQuery(crpc.auth.functions.getAIUserPreferences.queryOptions({}));
    const { mutateAsync: updateAIUserPreferences } = useMutation(crpc.auth.functions.updateAIUserPreferences.mutationOptions());
    const testMCPAction = useAction(api.chat.functions.testMCPServerConnection);
    const testConnectionMutation = useMutation({ mutationFn: testMCPAction });
    const { mutateAsync: testConnection } = testConnectionMutation;
    const { data: signIns } = useQuery(crpc.connectors.mcp_servers.listMcpServerSignIns.queryOptions({}));
    const {
        isPending: isStartingSignIn,
        mutateAsync: startSignIn,
        variables: signInVariables,
    } = useMutation(useLunoraActionOptions(api.connectors.mcp_servers.startMcpServerOAuth));
    const { data: ownClients } = useQuery(crpc.connectors.mcp_oauth_clients.listMcpOAuthClients.queryOptions({}));
    const {
        isPending: isRemovingOwnClient,
        mutateAsync: removeOwnClient,
        variables: removeVariables,
    } = useMutation(crpc.connectors.mcp_oauth_clients.deleteMcpOAuthClient.mutationOptions());
    const { mutateAsync: signOut } = useMutation(useLunoraActionOptions(api.connectors.mcp_servers.signOutMcpServer));
    const queryClient = useQueryClient();

    const [isAdding, setIsAdding] = useState(false);
    const [editingIndex, setEditingIndex] = useState<number | null>(null);
    const [formData, setFormData] = useState<MCPServerFormData>(EMPTY_SERVER);

    // A server the skill Agent Builder handed over opens the add form prefilled;
    // the user still reviews and saves it like any catalogue install.
    useEffect(
        () =>
            consumeMcpInstallRequests((server) => {
                setEditingIndex(null);
                setFormData(catalogServerToFormData(server));
                setIsAdding(true);
            }),
        [],
    );

    // Connection status per server (keyed by "name::url" for stability)
    const [serverStatuses, setServerStatuses] = useState<Record<string, ServerStatusInfo>>({});

    // Memoised: a fresh `[]` every render invalidated every callback below.
    const servers: MCPServerConfig[] = useMemo(() => aiPreferences?.mcpServers ?? [], [aiPreferences?.mcpServers]);
    const configuredUrls = useMemo(() => new Set(servers.map((s) => s.url)), [servers]);

    // ── OAuth sign-in ──────────────────────────────────────────────────────

    const signInsByName = useMemo(() => new Map((signIns ?? []).map((signIn) => [signIn.serverName, signIn])), [signIns]);
    // Keyed by name AND url, as a sign-in is: a client saved for a server before it was re-pointed is not this server's.
    const ownClientsByKey = useMemo(
        () => new Map((ownClients?.clients ?? []).map((client) => [serverKey({ name: client.serverName, url: client.serverUrl }), client])),
        [ownClients],
    );

    // The dialog for a server's own OAuth client: opened by a sign-in that needs one (it carries the redirect address and goes on to
    // sign in once saved) or from the server's row, to edit.
    const [ownClientRequest, setOwnClientRequest] = useState<
        | { kind: "edit"; server: MCPServerConfig }
        | {
              authorizationServerHost: string;
              kind: "needs_client";
              redirectUri: string;
              server: MCPServerConfig;
              trusted?: { authorizationServerHosts: string[]; mcpServerHost: string };
          }
        | null
    >(null);

    // A server whose sign-in lives on another site waits here for the user to trust it.
    const [pendingTrust, setPendingTrust] = useState<{ authorizationServerHosts: string[]; mcpServerHost: string; server: MCPServerConfig } | null>(null);

    const beginSignIn = useCallback(
        async (server: MCPServerConfig, trusted?: { authorizationServerHosts: string[]; mcpServerHost: string }) => {
            try {
                const started = await startSignIn({
                    serverName: server.name,
                    ...(trusted && { trustAuthorizationServerHosts: trusted.authorizationServerHosts, trustedForServerHost: trusted.mcpServerHost }),
                });

                if (started.kind === "confirm") {
                    setPendingTrust({ authorizationServerHosts: started.authorizationServerHosts, mcpServerHost: started.mcpServerHost, server });

                    return;
                }

                if (started.kind === "needs_client") {
                    // The person registers a client at the redirect address and brings its id back; the sign-in then starts again,
                    // with the same trust they just gave.
                    setOwnClientRequest({
                        authorizationServerHost: started.authorizationServerHost,
                        kind: "needs_client",
                        redirectUri: started.redirectUri,
                        server,
                        ...(trusted && { trusted }),
                    });

                    return;
                }

                // The server's consent screen, which returns to /dashboard/settings/connectors/callback.
                globalThis.location.assign(started.url);
            } catch (error) {
                toast.error(error instanceof Error && error.message ? error.message : t`Could not start sign-in`);
            }
        },
        [startSignIn, t],
    );

    // ── Own OAuth client ───────────────────────────────────────────────────

    const handleOwnClientSaved = useCallback(() => {
        setOwnClientRequest(null);
        queryClient.invalidateQueries({ queryKey: crpc.connectors.mcp_oauth_clients.listMcpOAuthClients.queryKey({}) }).catch(() => undefined);

        if (ownClientRequest?.kind !== "needs_client") {
            toast.success(t`OAuth client saved`);

            return;
        }

        beginSignIn(ownClientRequest.server, ownClientRequest.trusted).catch(() => undefined);
    }, [beginSignIn, crpc, ownClientRequest, queryClient, t]);

    const handleEditOwnClient = useCallback((server: MCPServerConfig) => {
        setOwnClientRequest({ kind: "edit", server });
    }, []);

    const handleRemoveOwnClient = useCallback(
        async (server: MCPServerConfig) => {
            try {
                await removeOwnClient({ serverName: server.name });
                await queryClient.invalidateQueries({ queryKey: crpc.connectors.mcp_oauth_clients.listMcpOAuthClients.queryKey({}) });
                toast.success(t`OAuth client removed. A sign-in you already have keeps working.`);
            } catch (error) {
                toast.error(error instanceof Error && error.message ? error.message : t`Could not remove the OAuth client`);
            }
        },
        [crpc, queryClient, removeOwnClient, t],
    );

    const handleSignIn = useCallback(
        (server: MCPServerConfig) => {
            beginSignIn(server).catch(() => undefined);
        },
        [beginSignIn],
    );

    const handleTrustConfirmed = useCallback(() => {
        if (!pendingTrust) {
            return;
        }

        setPendingTrust(null);
        beginSignIn(pendingTrust.server, pendingTrust).catch(() => undefined);
    }, [beginSignIn, pendingTrust]);

    /** Best-effort: the grant is revoked at the server and forgotten here. Quiet unless asked for. */
    const revokeSignIn = useCallback(
        async (serverName: string, announce: boolean) => {
            if (!signInsByName.has(serverName)) {
                return;
            }

            try {
                await signOut({ serverName });
                await queryClient.invalidateQueries({ queryKey: crpc.connectors.mcp_servers.listMcpServerSignIns.queryKey({}) });

                if (announce) {
                    toast.success(t`Signed out of ${serverName}`);
                }
            } catch (error) {
                if (announce) {
                    toast.error(error instanceof Error && error.message ? error.message : t`Could not sign out`);
                }
            }
        },
        [crpc, queryClient, signInsByName, signOut, t],
    );

    const handleSignOut = useCallback(
        (server: MCPServerConfig) => {
            revokeSignIn(server.name, true).catch(() => undefined);
        },
        [revokeSignIn],
    );

    // ── Form handlers ──────────────────────────────────────────────────────

    const resetForm = useCallback(() => {
        setFormData(EMPTY_SERVER);
        setIsAdding(false);
        setEditingIndex(null);
    }, []);

    const handleSave = useCallback(async () => {
        if (!formData.name.trim()) {
            toast.error(t`Server name is required`);

            return;
        }

        const missingField = findMissingSetupField(formData);

        if (missingField) {
            toast.error(t`${missingField.label} is required`);

            return;
        }

        if (!formData.url.trim()) {
            toast.error(t`Server URL is required`);

            return;
        }

        if (!isValidUrl(formData.url) || (formData.setup && hasUnresolvedPlaceholder(formData.url))) {
            toast.error(t`Invalid URL format`);

            return;
        }

        // Before the sign-in is revoked below: a refused address must not end it. A saved address left as it is passes (the server leaves a
        // stored entry alone too), so an unrelated edit of an older entry still saves.
        const saved = editingIndex === null ? undefined : servers[editingIndex];

        if (urlCarriesLogin(formData.url.trim()) && saved?.url !== formData.url.trim()) {
            toast.error(t`Put the login in a header, not in the server URL`);

            return;
        }

        const iconTrimmed = formData.icon.trim();

        if (iconTrimmed && !isValidUrl(iconTrimmed)) {
            toast.error(t`Invalid icon URL format`);

            return;
        }

        const cleanHeaders = formData.headers.filter((h) => h.key.trim() && h.value.trim());

        // `setup` is install-time UI state and is deliberately not persisted.
        const serverData = {
            enabled: formData.enabled,
            headers: cleanHeaders.length > 0 ? cleanHeaders : undefined,
            icon: iconTrimmed || undefined,
            name: formData.name.trim(),
            protocol: formData.protocol,
            url: formData.url.trim(),
        };

        const isMoved = saved !== undefined && (saved.name !== serverData.name || saved.url !== serverData.url);

        try {
            // A sign-in belongs to a name AND url; re-pointing the server ends it.
            if (isMoved) {
                await revokeSignIn(saved.name, false);
            }

            const updatedServers = [...servers];

            if (editingIndex === null) {
                updatedServers.push(serverData);
            } else {
                updatedServers[editingIndex] = serverData;
            }

            const result = await updateAIUserPreferences({
                mcpServers: updatedServers,
            });
            // A backend not yet deployed answers nothing: the save went through all the same.
            const endedAllows = result?.endedAllows ?? [];

            // Stays until it is closed: a later run that goes without one of these tools does not say so.
            if (saved && endedAllows.length > 0) {
                const signInFirst = signInsByName.has(saved.name) ? "sign-in" : undefined;

                toast.warning(t`MCP server updated`, {
                    description: endedAllowsText(endedAllows, serverData.enabled ? signInFirst : "switch-on"),
                    duration: Infinity,
                });
            } else {
                toast.success(editingIndex === null ? t`MCP server added` : t`MCP server updated`);
            }

            resetForm();
        } catch (error) {
            toast.error(
                t`Failed to save MCP server`,
                // The answer can be lost after the save was made, and with it the names of the tools that ask again.
                isMoved ? { description: t`If the change was saved after all, tools you always allowed may ask again. Check Tool Permissions.` } : undefined,
            );
            console.error(error);
        }
    }, [formData, servers, editingIndex, updateAIUserPreferences, resetForm, revokeSignIn, signInsByName, endedAllowsText, t]);

    const handleDelete = useCallback(
        async (index: number) => {
            try {
                const removed = servers[index];

                // A removed server must not keep its third-party access alive.
                if (removed) {
                    await revokeSignIn(removed.name, false);
                }

                const updatedServers = servers.filter((_, i) => i !== index);

                await updateAIUserPreferences({
                    // An empty list, not `undefined` (which the backend reads as "unchanged"), so the last server and its saved header secrets go too.
                    mcpServers: updatedServers,
                });

                toast.success(t`MCP server removed`);

                if (editingIndex === index) {
                    resetForm();
                }
            } catch (error) {
                toast.error(t`Failed to remove MCP server`);
                console.error(error);
            }
        },
        [servers, editingIndex, updateAIUserPreferences, resetForm, revokeSignIn, t],
    );

    const handleToggle = useCallback(
        async (index: number, enabled: boolean) => {
            try {
                const updatedServers = servers.map((s, i) => (i === index ? { ...s, enabled } : s));

                await updateAIUserPreferences({
                    mcpServers: updatedServers,
                });

                toast.success(enabled ? t`MCP server enabled` : t`MCP server disabled`);
            } catch (error) {
                toast.error(t`Failed to update MCP server`);
                console.error(error);
            }
        },
        [servers, updateAIUserPreferences, t],
    );

    const handleEdit = useCallback(
        (index: number) => {
            const server = servers[index];

            if (!server) {
                return;
            }

            setFormData({
                enabled: server.enabled,
                headers: server.headers ?? [],
                icon: server.icon ?? "",
                name: server.name,
                protocol: server.protocol,
                url: server.url,
            });
            setEditingIndex(index);
            setIsAdding(true);
        },
        [servers],
    );

    const handleInstall = useCallback((server: CatalogServer) => {
        setFormData(catalogServerToFormData(server));
        setEditingIndex(null);
        setIsAdding(true);
    }, []);

    // ── Test connection ────────────────────────────────────────────────────

    const handleTestConnection = useCallback(
        async (config?: { headers?: MCPHeader[]; name: string; protocol: MCPProtocol; url: string }) => {
            const target = config ?? formData;

            if (!target.url.trim()) {
                toast.error(t`Server URL is required to test connection`);

                return;
            }

            if (!isValidUrl(target.url) || hasUnresolvedPlaceholder(target.url)) {
                toast.error(t`Invalid URL format`);

                return;
            }

            const key = serverKey({ name: target.name || "test", url: target.url });

            setServerStatuses((previous) => {
                return {
                    ...previous,
                    [key]: { status: "connecting", tools: [] },
                };
            });

            try {
                const cleanHeaders = (target.headers ?? []).filter((h) => h.key.trim() && h.value.trim());

                const result: MCPTestResult = await testConnection({
                    headers: cleanHeaders.length > 0 ? cleanHeaders : undefined,
                    name: target.name || "test",
                    protocol: target.protocol,
                    url: target.url.trim(),
                });

                if (result.ok) {
                    setServerStatuses((previous) => {
                        return {
                            ...previous,
                            [key]: {
                                latencyMs: result.latencyMs,
                                status: "connected",
                                tools: result.tools,
                            },
                        };
                    });
                    toast.success(t`Connected — ${result.tools.length} tools found (${result.latencyMs}ms)`);
                } else {
                    setServerStatuses((previous) => {
                        return {
                            ...previous,
                            [key]: {
                                error: result.error,
                                ...(result.requiresOAuth && { requiresOAuth: true }),
                                status: "error",
                                tools: [],
                            },
                        };
                    });
                    toast.error(result.requiresOAuth ? t`This server requires sign-in. Save it, then choose Sign in.` : result.error || t`Connection failed`);
                }
            } catch (error) {
                const message = error instanceof Error ? error.message : t`Connection test failed`;

                setServerStatuses((previous) => {
                    return {
                        ...previous,
                        [key]: { error: message, status: "error", tools: [] },
                    };
                });
                toast.error(message);
            }
        },
        [formData, testConnection, t],
    );

    const handleTestExistingServer = useCallback(
        (server: MCPServerConfig) => {
            void handleTestConnection({
                headers: server.headers,
                name: server.name,
                protocol: server.protocol,
                url: server.url,
            });
        },
        [handleTestConnection],
    );

    // ── Render ─────────────────────────────────────────────────────────────

    return (
        <div className="space-y-8">
            <SettingsCard
                action={isAdding ? undefined : () => setIsAdding(true)}
                actionLabel={
                    isAdding ? undefined : (
                        <>
                            <PlusIcon aria-hidden="true" className="mr-2 size-4" />
                            {t`Add Server`}
                        </>
                    )
                }
                description={t`Connect to Model Context Protocol servers to extend AI capabilities with external tools.`}
                title={t`MCP Servers`}
            >
                <div className="border-border/50 flex flex-wrap items-center justify-between gap-2 py-3 not-first:border-t">
                    <a
                        className="text-primary-text inline-flex items-center gap-1 text-xs underline"
                        href="https://modelcontextprotocol.io/introduction"
                        rel="noopener noreferrer"
                        target="_blank"
                    >
                        {t`Learn more about MCP`}
                        <ArrowSquareOutIcon aria-hidden="true" className="size-3" />
                    </a>
                    <McpImportDialog servers={servers} />
                </div>

                {isAdding && (
                    <MCPServerForm
                        formData={formData}
                        isEditing={editingIndex !== null}
                        isTesting={testConnectionMutation.isPending}
                        onCancel={resetForm}
                        onSave={handleSave}
                        onTest={() => handleTestConnection()}
                        setFormData={setFormData}
                        testResult={serverStatuses[serverKey({ name: formData.name || "test", url: formData.url })]}
                    />
                )}

                <MCPServerList
                    editingIndex={editingIndex}
                    onDelete={handleDelete}
                    onEdit={handleEdit}
                    onEditOwnClient={handleEditOwnClient}
                    onRemoveOwnClient={handleRemoveOwnClient}
                    onSignIn={handleSignIn}
                    onSignOut={handleSignOut}
                    onTest={handleTestExistingServer}
                    onToggle={handleToggle}
                    ownClients={ownClientsByKey}
                    removingOwnClient={isRemovingOwnClient ? removeVariables?.serverName : undefined}
                    servers={servers}
                    signingIn={isStartingSignIn ? signInVariables?.serverName : undefined}
                    signIns={signInsByName}
                    statuses={serverStatuses}
                />
            </SettingsCard>

            <MCPServerCatalog configuredUrls={configuredUrls} disabled={isAdding} onInstall={handleInstall} />

            {ownClientRequest && (
                <OwnClientDialog
                    authorizationServerHost={ownClientRequest.kind === "needs_client" ? ownClientRequest.authorizationServerHost : undefined}
                    existing={ownClientsByKey.get(serverKey(ownClientRequest.server))}
                    // A request for another server starts a fresh form: what was typed for one server is never kept for another.
                    key={serverKey(ownClientRequest.server)}
                    onOpenChange={(open) => {
                        if (!open) {
                            setOwnClientRequest(null);
                        }
                    }}
                    onSaved={handleOwnClientSaved}
                    redirectUri={ownClientRequest.kind === "needs_client" ? ownClientRequest.redirectUri : undefined}
                    serverName={ownClientRequest.server.name}
                />
            )}

            <TrustServerDialog
                loading={isStartingSignIn}
                onCancel={() => setPendingTrust(null)}
                onConfirm={handleTrustConfirmed}
                request={pendingTrust && { ...pendingTrust, serverName: pendingTrust.server.name }}
            />
        </div>
    );
};

export default MCPSettings;
