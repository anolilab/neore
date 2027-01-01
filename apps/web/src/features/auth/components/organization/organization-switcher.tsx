"use client";

import { useLingui } from "@lingui/react/macro";
import OrgSwitcher from "@neore/chat-ui/org-switcher/org-switcher";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { FC } from "react";
import { useCallback, useEffect, useState } from "react";

import { useAuthActiveOrganization, useAuthOrganizationList, useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import authViewPaths from "@/features/auth/lib/auth-view-paths";
import { getLocalizedError } from "@/features/auth/lib/utilities";
import type { User } from "@/features/auth/types/auth-core-types";
import { useHidesPersonalInfo } from "@/features/hiding/lib/use-hides-personal-info";
import { useCRPC } from "@/lib/lunora/crpc";
import settle from "@/lib/settle";

import CreateOrganizationDialog from "./create-organization-dialog";

export interface OrganizationSwitcherProps {
    className?: string;
    hidePersonal?: boolean;
    onSetActive?: (organizationId: string | null) => void;
    size?: "default" | "icon" | "sm";
}

const noop = (): void => {};

const OrganizationSwitcher: FC<OrganizationSwitcherProps> = ({ className, hidePersonal, onSetActive, size }) => {
    const authContext = useAuth();
    const { t } = useLingui();
    const navigate = useNavigate();
    const crpc = useCRPC();
    const queryClient = useQueryClient();

    const [isPending, setIsPending] = useState(false);
    const [isCreateOrgDialogOpen, setIsCreateOrgDialogOpen] = useState(false);

    const { data: sessionData } = useAuthSession();
    const user = sessionData?.user;
    const hidesPersonalInfo = useHidesPersonalInfo();

    const { data: organizations } = useAuthOrganizationList();
    const { data: activeOrganization, refetch: refetchActiveOrganization } = useAuthActiveOrganization();

    const switchOrganization = useCallback(
        async (organizationId: string | null) => {
            if (hidePersonal && organizationId === null) {
                return;
            }

            setIsPending(true);

            // Resolved before the `try`: the React Compiler cannot lower optional calls inside one.
            const notifySetActive = onSetActive ?? noop;
            const refetchActive = refetchActiveOrganization ?? noop;

            await settle(
                async () => {
                    try {
                        notifySetActive(organizationId);
                        await authContext.authClient.organization.setActive({
                            fetchOptions: { throw: true },
                            organizationId,
                        });
                        // The billing read follows the session's active organization, so drop the previous one's cached plan.
                        void queryClient.resetQueries({ queryKey: crpc.auth.billing.getBillingInfo.queryKey({}) });
                        await refetchActive();
                    } catch (error) {
                        authContext.toast({
                            message: getLocalizedError({ error, t }),
                            variant: "error",
                        });
                    }
                },
                () => setIsPending(false),
            );
        },
        [authContext, crpc, hidePersonal, onSetActive, queryClient, refetchActiveOrganization, t],
    );

    // Auto-select first organization when hidePersonal is true and none is active
    useEffect(() => {
        if (hidePersonal && !activeOrganization && !isPending && organizations && organizations.length > 0) {
            void switchOrganization(organizations[0]?.id ?? null);
        }
    }, [hidePersonal, activeOrganization, isPending, organizations, switchOrganization]);

    const handleOpenSettings = useCallback(() => {
        const base = authContext.settings?.basePath || authContext.basePath;
        const path = activeOrganization ? `${base}/${authViewPaths.ORGANIZATION}` : `${base}/${authViewPaths.SETTINGS}`;

        void navigate({ to: path as never });
    }, [authContext, activeOrganization, navigate]);

    return (
        <>
            <OrgSwitcher
                activeOrgId={activeOrganization?.id ?? null}
                className={className}
                currentUser={
                    user && !(user as User).isAnonymous
                        ? {
                              email: hidesPersonalInfo ? "" : user.email,
                              image: hidesPersonalInfo ? undefined : (user.image ?? undefined),
                              name: hidesPersonalInfo ? t`User` : (user.name ?? undefined),
                          }
                        : undefined
                }
                hidePersonal={hidePersonal}
                isPending={isPending}
                onCreateOrg={() => setIsCreateOrgDialogOpen(true)}
                onOpenSettings={handleOpenSettings}
                onSwitch={switchOrganization}
                organizations={(organizations ?? []).map((org) => {
                    return {
                        id: org.id,
                        logo: org.logo ?? undefined,
                        name: org.name,
                        slug: org.slug,
                    };
                })}
                size={size}
            />
            <CreateOrganizationDialog onOpenChange={setIsCreateOrgDialogOpen} open={isCreateOrgDialogOpen} />
        </>
    );
};

export default OrganizationSwitcher;
