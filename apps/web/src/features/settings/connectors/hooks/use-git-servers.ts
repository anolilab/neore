import { api } from "@neore/backend/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { DEVELOP_QUERY_ROOT, useDevelopUser } from "@/features/develop/lib/use-develop";
import { useAction, useCRPC } from "@/lib/lunora/crpc";

import useRemoveHostConnection from "./use-remove-host-connection";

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
    const { remove } = useRemoveHostConnection();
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
        /** Rejects when the server could not be removed. */
        remove: async (id: string): Promise<void> => {
            await remove(id);
            await refresh();
        },
    };
};
