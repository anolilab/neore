import type { ArgsOf } from "@lunora/react";
import { api } from "@neore/backend/api";
import { useState } from "react";
import { toast } from "sonner";

import { useAction } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

import type { OwnedOrganizationSecurity } from "./use-organization-security";

const { setIpRanges, setSessionLength } = api.organization_security.functions;

type Change =
    | Omit<ArgsOf<typeof setIpRanges>, "expectedRevision" | "organizationId">
    | Omit<ArgsOf<typeof setSessionLength>, "expectedRevision" | "organizationId">;

/** Why a limit was not saved, where the owner can do something about it: they would be outside it, have no way back in, or an entry is no address. */
export type LimitRefusal = { entry: string; kind: "entry" } | { kind: "ip_address" | "second_factor" | "session_expired" };

const refusalOf = (error: unknown): LimitRefusal | undefined => {
    const { code, entry, reason } = ((error as { data?: object } | null)?.data ?? {}) as { code?: unknown; entry?: unknown; reason?: unknown };

    if (code === "IP_RANGE_INVALID" && typeof entry === "string") {
        return { entry, kind: "entry" };
    }

    if (code === "SECOND_FACTOR_NEEDED") {
        return { kind: "second_factor" };
    }

    return code === "WOULD_LOCK_OUT" && (reason === "ip_address" || reason === "session_expired") ? { kind: reason } : undefined;
};

/** Saving the limits on where and how long an organization's members are signed in. */
export const useAccessLimits = (security: OwnedOrganizationSecurity) => {
    const saveRanges = useAction(setIpRanges);
    const saveLength = useAction(setSessionLength);
    const [isSaving, setIsSaving] = useState(false);
    const [refusal, setRefusal] = useState<LimitRefusal>();

    /** Whether it was saved. */
    const save = async (change: Change, done: string): Promise<boolean> => {
        const seen = { expectedRevision: security.rules.revision, organizationId: security.organizationId };

        setIsSaving(true);
        setRefusal(undefined);

        try {
            await ("ipRanges" in change ? saveRanges({ ...change, ...seen }) : saveLength({ ...change, ...seen }));
            toast.success(done);

            return true;
        } catch (error) {
            const known = refusalOf(error);

            if (known) {
                setRefusal(known);
            } else {
                showError(error as Error);
            }

            return false;
        } finally {
            setIsSaving(false);
            security.refresh();
        }
    };

    return { isSaving, refusal, save, setRefusal };
};
