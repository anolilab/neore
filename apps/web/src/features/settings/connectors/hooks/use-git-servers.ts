import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { DEVELOP_QUERY_ROOT, endDevelopGrant, useDevelopUser } from "@/features/develop/lib/use-develop";
import { useAction, useCRPC } from "@/lib/lunora/crpc";

export interface GitServerInput {
    address: string;
    kind: "azure" | "gitlab";
    token: string;
}

/** The Git servers the person connected with an access token, and the ways to connect and remove one. */
export const useGitServers = () => {
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const userId = useDevelopUser();
    const connectHost = useAction(api.source_control.host_connections.connectHost);
    const listOptions = crpc.source_control.host_connections.listHostConnections.queryOptions({});
    const refresh = async () =>
        await Promise.all([
            queryClient.invalidateQueries({ queryKey: listOptions.queryKey }),
            queryClient.invalidateQueries({ queryKey: [DEVELOP_QUERY_ROOT, userId, "host"] }),
        ]);

    return {
        connect: useMutation({
            // Its input holds the token: nothing keeps it once the dialog is gone.
            gcTime: 0,
            mutationFn: async (input: GitServerInput) => await connectHost(input),
            // The host that failed for want of a good token is read again now that it has one.
            onSuccess: async (outcome) => {
                if (outcome.status === "ok") {
                    await Promise.all([refresh(), queryClient.invalidateQueries({ queryKey: [DEVELOP_QUERY_ROOT, userId] })]);
                }
            },
        }),
        list: useQuery({ ...listOptions, enabled: userId !== undefined }),
        remove: useMutation({
            ...crpc.source_control.host_connections.removeHostConnection.mutationOptions(),
            onSuccess: async () => {
                // What Develop read with the token must not outlive it, on this page or in another tab.
                endDevelopGrant(userId === undefined ? undefined : [userId]);
                queryClient.removeQueries({ queryKey: userId === undefined ? [DEVELOP_QUERY_ROOT] : [DEVELOP_QUERY_ROOT, userId] });
                await refresh();
            },
        }),
    };
};

export type GitServerId = Id<"sourceControlConnections">;
