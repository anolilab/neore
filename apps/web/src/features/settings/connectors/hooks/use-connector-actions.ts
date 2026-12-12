/**
 * useConnectorActions Hook
 *
 * Connect (start the OAuth flow) and disconnect. Both are backend ACTIONS:
 * starting a flow discovers the provider's OAuth metadata and may register a
 * client, and disconnecting revokes the grant at the provider.
 */
import { useLingui } from "@lingui/react/macro";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { toast } from "sonner";

import { announceDevelopGrantEnd, DEVELOP_QUERY_ROOT, endDevelopGrant, useDevelopUser } from "@/features/develop/lib/use-develop";
import { useCRPC, useLunoraActionOptions } from "@/lib/lunora/crpc";

const useConnectorActions = () => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const userId = useDevelopUser();
    // The account that is signed in when a disconnect ends, which can be another one than when it started.
    const activeUser = useRef(userId);

    useEffect(() => {
        activeUser.current = userId;
    });

    const startMutation = useMutation(useLunoraActionOptions(api.connectors.oauth.startConnectorOAuth));
    const disconnectMutation = useMutation(useLunoraActionOptions(api.connectors.user_connectors.disconnectConnector));

    const initiateOAuth = async (connectorSlug: string) => {
        try {
            const { url } = await startMutation.mutateAsync({ connectorSlug });

            // Full navigation: the provider's consent screen, which returns to
            // /dashboard/settings/connectors/callback.
            globalThis.location.assign(url);
        } catch (error) {
            toast.error(error instanceof Error && error.message ? error.message : t`Failed to start the connection`);
        }
    };

    /**
     * Whether the connector backs the host Develop reads from, going by the host a Develop view has read. With no host known, or no
     * slug, it is taken to: what Develop cached is then dropped rather than kept past a grant that may be its own.
     */
    const backsDevelop = (connectorSlug: string | undefined, account: string | undefined): boolean => {
        const hosts = queryClient
            .getQueriesData<{ host?: { connectorSlug?: string } }>({ queryKey: [DEVELOP_QUERY_ROOT, account] })
            .filter(([key]) => key[2] === "host")
            .map(([, data]) => data?.host?.connectorSlug);

        // A host read that is still pending, or failed with nothing to show, says nothing about its connector: it is taken to be this one.
        return connectorSlug === undefined || hosts.length === 0 || hosts.includes(undefined) || hosts.includes(connectorSlug);
    };

    const disconnect = async (connectorId: string, connectorSlug?: string) => {
        // The account that asked: what is purged is that account's, whoever is signed in when the disconnect ends.
        const askedBy = userId;

        try {
            const { ownerId, revoked } = await disconnectMutation.mutateAsync({ connectorId: connectorId as Id<"userConnectors"> });
            // Lunora authenticated the disconnect as the connector's owner, which the session read may not name (it can be pending, or
            // have moved to another account): both are purged.
            const accounts = [...new Set([askedBy, ownerId].filter((account): account is string => account !== undefined))];

            // Develop caches the host's pulls per account for minutes; they must not outlive the grant. Only the connector Develop reads
            // from owns them: another provider's disconnect leaves them, and what a mounted view keeps on screen, alone.
            if (backsDevelop(connectorSlug, askedBy)) {
                // Mounted lists keep their own copy of what they showed: ending the grant drops those too, at once, unless another account is
                // on screen by now, whose connector this disconnect did not touch.
                if (activeUser.current === undefined || accounts.includes(activeUser.current)) {
                    endDevelopGrant(accounts);
                } else {
                    // The other tabs held reads under the grant that just ended whoever is on screen here: they are told all the same.
                    announceDevelopGrantEnd(accounts);
                }

                // With no account known at all, everything Develop cached goes.
                const toPurge = accounts.length === 0 ? [undefined] : accounts;

                for (const account of toPurge) {
                    queryClient.removeQueries({ queryKey: account === undefined ? [DEVELOP_QUERY_ROOT] : [DEVELOP_QUERY_ROOT, account] });
                }
            }

            await queryClient.invalidateQueries({ queryKey: crpc.connectors.user_connectors.listConnectorCatalog.queryKey({}) });

            if (revoked) {
                toast.success(t`Connector disconnected and access revoked`);
            } else {
                toast.success(t`Connector disconnected. Revoke access in the provider's settings if it is still listed there.`);
            }
        } catch (error) {
            toast.error(error instanceof Error && error.message ? error.message : t`Failed to disconnect connector`);
        }
    };

    return {
        disconnect,
        initiateOAuth,
        isDisconnecting: disconnectMutation.isPending,
        isStarting: startMutation.isPending,
        startingSlug: startMutation.isPending ? startMutation.variables?.connectorSlug : undefined,
    };
};

export default useConnectorActions;
