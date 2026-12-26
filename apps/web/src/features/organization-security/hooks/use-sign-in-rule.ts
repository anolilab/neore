import { api } from "@neore/backend/api";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";

import { useAction, useCRPC } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

import type { OwnedOrganizationSecurity } from "./use-organization-security";

export type SignInRule = OwnedOrganizationSecurity["rules"]["signInRule"];

/** What the owner is asked before a rule is saved: whether they mean it, a code of their own, or to set two-factor up first. */
export type SignInRuleQuestion = "code" | "confirm" | "setup";

const isLockOut = (error: unknown): boolean => (error as { data?: { code?: unknown } } | null)?.data?.code === "WOULD_LOCK_OUT";

/** Saving an organization's sign-in rule. An owner whose own sign-in would not pass it is asked to make that good first, so nobody shuts themselves out. */
export const useSignInRule = (security: OwnedOrganizationSecurity | undefined) => {
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const setRule = useAction(api.organization_security.functions.setSignInRule);
    const [isSaving, setIsSaving] = useState(false);
    const [asks, setAsks] = useState<SignInRuleQuestion>();

    const save = async (signInRule: SignInRule, done: string) => {
        if (!security) {
            return;
        }

        setIsSaving(true);

        try {
            await setRule({ expectedRevision: security.rules.revision, organizationId: security.organizationId, signInRule });
            setAsks(undefined);
            toast.success(done);
        } catch (error) {
            if (isLockOut(error)) {
                const standing = await queryClient
                    .fetchQuery(crpc.organization_security.functions.getMySignInStanding.queryOptions({}, { live: false }))
                    .catch(() => undefined);

                setAsks(standing?.twoFactorEnabled === false ? "setup" : "code");
            } else {
                setAsks(undefined);
                showError(error as Error);
            }
        } finally {
            setIsSaving(false);
            security.refresh();
        }
    };

    return { asks, isSaving, save, setAsks };
};
