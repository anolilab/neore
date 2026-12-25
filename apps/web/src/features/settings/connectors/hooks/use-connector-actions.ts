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

import { endDevelopAccess } from "@/features/develop/lib/end-develop-access";
import { useDevelopUser } from "@/features/develop/lib/use-develop";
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

            // Only the connector Develop reads from owns what Develop cached, which the backend says (the page does not tell hosts apart):
            // another provider's disconnect leaves it, and what a mounted view keeps on screen, alone.
            // An absent field (an older backend) may back Develop, the backend's own rule for an unknown slug: only an explicit false skips.
            if (backsDevelop !== false) {
                // Lunora authenticated the disconnect as the connector's owner, which the session read may not name (it can be pending, or
                // have moved to another account): both are purged.
                // A response that names no owner (an older backend) leaves the account Lunora authenticated unknown: every account's reads go.
                endDevelopAccess(queryClient, ownerId === undefined ? [] : [askedBy, ownerId]);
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
