import { useLingui } from "@lingui/react/macro";
import { CONNECTOR_SIGN_IN_FLAG, connectorStateKey } from "@neore/backend/agent/connector-state-shape";
import { api } from "@neore/backend/api";
import { isSafeReturnTo } from "@neore/backend/connectors/return-to";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useState } from "react";
import { toast } from "sonner";

import { useOpenSettings } from "@/components/settings/settings-link";
import type { UntrustedSignIn } from "@/features/settings/components/chat/mcp/trust-server-dialog";
import TrustServerDialog from "@/features/settings/components/chat/mcp/trust-server-dialog";
import useAfterFirstPaint from "@/hooks/use-after-first-paint";
import { useFeatureFlagEnabled } from "@/lib/analytics/posthog-client";
import { useCRPC, useLunoraActionOptions } from "@/lib/lunora/crpc";

export interface SignedOutConnector {
    kind: "error" | "signed_out";
    name: string;
    slug: string;
    /** One of the person's own MCP servers, whose saved name `slug` is. Absent: a catalogue connector. */
    source?: "server";
}

/**
 * The person's connectors and own servers that need signing in again. A plain read after first paint (the chat draws without it), not a live
 * one: the sign-in leaves the page and comes back to it. Nothing at all unless the rollout flag is on for the person.
 *
 * `freshOnMount` is for a card under a reply, whose run may have just signed a connector out: the list another component
 * read a moment ago is out of date, so it is read again, and `isLoaded` holds only for that newer answer.
 */
export const useSignedOutConnectors = ({ freshOnMount = false }: { freshOnMount?: boolean } = {}): {
    connectors: SignedOutConnector[];
    enabled: boolean;
    isLoaded: boolean;
} => {
    const crpc = useCRPC();
    const enabled = useFeatureFlagEnabled(CONNECTOR_SIGN_IN_FLAG) === true;
    const afterFirstPaint = useAfterFirstPaint();
    const { data, isFetchedAfterMount } = useQuery({
        ...crpc.connectors.signed_out.listMySignedOutConnectors.queryOptions({}, { live: false }),
        enabled: enabled && afterFirstPaint,
        ...(freshOnMount && { refetchOnMount: "always" as const }),
    });

    return { connectors: data ?? [], enabled, isLoaded: freshOnMount ? isFetchedAfterMount : data !== undefined };
};

/** What a sign-in is started for: a catalogue connector, or with `source` one of the person's own MCP servers by the name it is saved under. */
export interface SignInSubject {
    slug: string;
    source?: "connector" | "server";
}

/**
 * Starts the sign-in of a catalogue connector or of one of the person's own servers and leaves for the provider; the callback page
 * comes back to this chat. An own server that signs in on another site asks for the person's trust first, in `dialog`, which the
 * caller renders; one that needs an OAuth client of the person's own opens the server list in Settings, where that is set up.
 */
export const useConnectorSignIn = (): { dialog: ReactNode; signIn: (subject: SignInSubject) => void; startingKey: string | undefined } => {
    const { t } = useLingui();
    const openSettings = useOpenSettings();
    const startConnector = useMutation(useLunoraActionOptions(api.connectors.oauth.startConnectorOAuth));
    const startServer = useMutation(useLunoraActionOptions(api.connectors.mcp_servers.startMcpServerOAuth));
    const [untrusted, setUntrusted] = useState<UntrustedSignIn | null>(null);

    // The chat's own path; the server keeps it only if it is `/chat/<id>`, and the callback page checks it again.
    const returnTo = () => {
        const { pathname } = globalThis.location;

        return isSafeReturnTo(pathname) ? { returnTo: pathname } : {};
    };

    const onError = (error: unknown): void => {
        toast.error(error instanceof Error && error.message ? error.message : t`Failed to start the connection`);
    };

    const signInToServer = (serverName: string, trusted?: UntrustedSignIn): void => {
        startServer.mutate(
            {
                serverName,
                ...(trusted && { trustAuthorizationServerHosts: trusted.authorizationServerHosts, trustedForServerHost: trusted.mcpServerHost }),
                ...returnTo(),
            },
            {
                onError,
                onSuccess: (started) => {
                    if (started.kind === "redirect") {
                        globalThis.location.assign(started.url);
                    } else if (started.kind === "confirm") {
                        setUntrusted({ authorizationServerHosts: started.authorizationServerHosts, mcpServerHost: started.mcpServerHost, serverName });
                    } else {
                        toast.info(t`${serverName} needs an OAuth client of your own. Sign in to it from this list to set one up.`);
                        openSettings("chat-mcp");
                    }
                },
            },
        );
    };

    const signIn = ({ slug, source }: SignInSubject): void => {
        if (source === "server") {
            signInToServer(slug);

            return;
        }

        startConnector.mutate(
            { connectorSlug: slug, ...returnTo() },
            {
                onError,
                onSuccess: ({ url }) => {
                    globalThis.location.assign(url);
                },
            },
        );
    };

    let startingKey: string | undefined;

    if (startServer.isPending) {
        startingKey = connectorStateKey({ slug: startServer.variables.serverName, source: "server" });
    } else if (startConnector.isPending) {
        startingKey = connectorStateKey({ slug: startConnector.variables.connectorSlug });
    }

    return {
        dialog: (
            <TrustServerDialog
                loading={startServer.isPending}
                onCancel={() => setUntrusted(null)}
                onConfirm={() => {
                    if (untrusted === null) {
                        return;
                    }

                    setUntrusted(null);
                    signInToServer(untrusted.serverName, untrusted);
                }}
                request={untrusted}
            />
        ),
        signIn,
        startingKey,
    };
};
