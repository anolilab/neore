import type { ReturnOf } from "@lunora/react";
import type { api } from "@neore/backend/api";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { useActiveOrganization } from "@/features/auth/hooks/organization-management";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import { useCRPC } from "@/lib/lunora/crpc";

import { useSecurityFeatures } from "./use-security-features";

export interface OwnedOrganizationSecurity {
    features: ReturnOf<typeof api.organization_security.functions.getSecurityFeatures> | undefined;
    organizationId: string;
    /** Reads the rules again: after a save, and after one that was refused because someone else saved first. */
    refresh: () => void;
    rules: ReturnOf<typeof api.organization_security.functions.getOrganizationSecurity>;
}

/** The active organization's security rules, for its owner. `undefined` for anyone else, and until they are read. */
export const useOwnedOrganizationSecurity = (): OwnedOrganizationSecurity | undefined => {
    const { authClient } = useAuth();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const { data: organization } = useActiveOrganization(authClient);
    const options = crpc.organization_security.functions.getOrganizationSecurity.queryOptions({}, { live: false });
    const { data: rules } = useQuery(options);
    // The answer names the organization it was read in: one for another says nothing about this one.
    const isOwner = organization?.id !== undefined && rules?.organizationId === organization.id && rules.canEdit;
    const features = useSecurityFeatures(isOwner ? organization.id : undefined);

    if (!isOwner) {
        return undefined;
    }

    return {
        features,
        organizationId: organization.id,
        refresh: () => {
            void queryClient.invalidateQueries({ queryKey: options.queryKey });
        },
        rules,
    };
};
