import type { Id } from "@neore/backend/dataModel";
import { useMutation, useQueryClient } from "@tanstack/react-query";

import { endDevelopAccess } from "@/features/develop/lib/end-develop-access";
import { useDevelopUser } from "@/features/develop/lib/use-develop";
import { useCRPC } from "@/lib/lunora/crpc";

/**
 * Removes a Git server the person connected, and with it what Develop read through that connection, in this tab and every other one.
 * `remove` rejects when the server could not be removed, for the caller to tell.
 */
const useRemoveHostConnection = () => {
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const userId = useDevelopUser();
    const { isPending, mutateAsync } = useMutation(crpc.source_control.host_connections.removeHostConnection.mutationOptions());

    const remove = async (id: string): Promise<void> => {
        // The account that asked, whoever is signed in when the answer comes.
        const askedBy = userId;
        const { ownerId } = await mutateAsync({ id: id as Id<"sourceControlConnections"> });

        // Also when there was nothing left to remove: another device may have done it, and this browser still holds the reads.
        endDevelopAccess(queryClient, [askedBy, ownerId]);
    };

    return { isRemoving: isPending, remove };
};

export default useRemoveHostConnection;
