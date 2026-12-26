import { useQuery } from "@tanstack/react-query";

import { useAuth } from "@/features/auth/lib/auth-ui-provider";

import { readOrganizationSso } from "../lib/organization-sso";

export const organizationSsoKey = (organizationId: string) => ["organization-sso", organizationId] as const;

/** The organization's identity provider, and what an owner enters there. For its owner: the backend refuses anyone else. */
export const useOrganizationSso = (organizationId: string) => {
    const { authClient } = useAuth();

    // eslint-disable-next-line @tanstack/query/exhaustive-deps -- the client is the app's one auth client, not a part of what is asked
    return useQuery({
        queryFn: async () => await readOrganizationSso(authClient, organizationId),
        queryKey: organizationSsoKey(organizationId),
        staleTime: 0,
    }).data;
};
