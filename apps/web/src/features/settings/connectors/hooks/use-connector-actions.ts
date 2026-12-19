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
import { toast } from "sonner";

import { DEVELOP_QUERY_ROOT, endDevelopGrant, useDevelopUser } from "@/features/develop/lib/use-develop";
import { useCRPC, useLunoraActionOptions } from "@/lib/lunora/crpc";

const useConnectorActions = () => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const userId = useDevelopUser();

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

    const disconnect = async (connectorId: string) => {
        // The account that asked: what is purged is that account's, whoever is signed in when the disconnect ends.
        const askedBy = userId;

        try {
            const { backsDevelop, ownerId, revoked } = await disconnectMutation.mutateAsync({ connectorId: connectorId as Id<"userConnectors"> });
            // Lunora authenticated the disconnect as the connector's owner, which the session read may not name (it can be pending, or
            // have moved to another account): both are purged.
            // A response that names no owner (an older backend) leaves the account Lunora authenticated unknown: every account's reads go.
            const accounts = ownerId === undefined ? undefined : [...new Set([askedBy, ownerId].filter((account): account is string => account !== undefined))];

            // Develop caches the host's pulls per account for minutes; they must not outlive the grant. Only the connector Develop reads
            // from owns them, which the backend says (the page does not tell hosts apart): another provider's disconnect leaves them, and
            // what a mounted view keeps on screen, alone.
            // An absent field (an older backend) may back Develop, the backend's own rule for an unknown slug: only an explicit false skips.
            if (backsDevelop !== false) {
                // Mounted lists keep their own copy of what they showed: ending the grant drops those too, at once, and tells the other
                // tabs. The grant moves per account, only for the ones named, so another account on screen by now keeps its own unsaved
                // text, and no read of which account that is (a ref a passive effect updates, so possibly behind) decides it.
                endDevelopGrant(accounts);

                // With no account known at all, everything Develop cached goes.
                const toPurge = accounts === undefined || accounts.length === 0 ? [undefined] : accounts;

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
