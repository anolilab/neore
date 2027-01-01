"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Card } from "@neore/ui/components/card";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@neore/ui/components/responsive-dropdown-menu";
import cn from "@neore/ui/utils/cn";
import { CircleNotchIcon, DotsThreeIcon, GearSixIcon, SignOutIcon } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import type { Organization } from "better-auth/plugins/organization";
import { useCallback, useState } from "react";

import type { SettingsCardClassNames } from "@/components/settings/settings-card";
import { useActiveOrganization } from "@/features/auth/hooks/organization-management";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import { useCRPC } from "@/lib/lunora/crpc";

import { getLocalizedError } from "../../lib/utilities";
import LeaveOrganizationDialog from "./leave-organization-dialog";
import OrganizationView from "./organization-view";

export interface OrganizationCellProperties {
    className?: string;
    classNames?: SettingsCardClassNames;
    organization: Organization;
}

const OrganizationCell = ({ className, classNames, organization }: OrganizationCellProperties) => {
    const { authClient, basePath, navigate, settings, toast, viewPaths } = useAuth();
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();

    const { data: activeOrganization, refetch: refetchActiveOrganization } = useActiveOrganization(authClient);
    const [isLeaveDialogOpen, setIsLeaveDialogOpen] = useState(false);
    const [isManagingOrganization, setIsManagingOrganization] = useState(false);

    const handleManageOrganization = useCallback(async () => {
        if (activeOrganization?.id === organization.id) {
            navigate(`${settings?.basePath || basePath}/${viewPaths.ORGANIZATION}`);

            return;
        }

        setIsManagingOrganization(true);

        try {
            await authClient.organization.setActive({
                fetchOptions: {
                    throw: true,
                },
                organizationId: organization.id,
            });

            // The billing read follows the session's active organization, so drop the previous one's cached plan.
            void queryClient.resetQueries({ queryKey: crpc.auth.billing.getBillingInfo.queryKey({}) });
            await refetchActiveOrganization?.();

            navigate(`${settings?.basePath || basePath}/${viewPaths.ORGANIZATION}`);
        } catch (error) {
            toast({
                message: getLocalizedError({ error, t }),
                variant: "error",
            });
        }

        setIsManagingOrganization(false);
    }, [activeOrganization, authClient, crpc, organization.id, basePath, settings, viewPaths, navigate, queryClient, toast, refetchActiveOrganization, t]);

    return (
        <>
            <Card className={cn("surface-row-card rounded-none flex-row items-center gap-3 px-0 py-3", className, classNames?.cell)}>
                <OrganizationView organization={organization} />

                <DropdownMenu>
                    <DropdownMenuTrigger
                        render={
                            <Button
                                aria-label={t`More actions`}
                                className={cn("relative ms-auto", classNames?.button, classNames?.outlineButton)}
                                disabled={isManagingOrganization}
                                size="icon"
                                type="button"
                                variant="outline"
                            >
                                {isManagingOrganization ? <CircleNotchIcon className="animate-spin" /> : <DotsThreeIcon className={classNames?.icon} />}
                            </Button>
                        }
                    />

                    <DropdownMenuContent>
                        <DropdownMenuItem disabled={isManagingOrganization} onClick={handleManageOrganization}>
                            <GearSixIcon className={classNames?.icon} />

                            {t`Manage organization`}
                        </DropdownMenuItem>

                        <DropdownMenuItem
                            onClick={() => {
                                setIsLeaveDialogOpen(true);
                            }}
                            variant="destructive"
                        >
                            <SignOutIcon className={classNames?.icon} />

                            {t`Leave organization`}
                        </DropdownMenuItem>
                    </DropdownMenuContent>
                </DropdownMenu>
            </Card>

            <LeaveOrganizationDialog onOpenChange={setIsLeaveDialogOpen} open={isLeaveDialogOpen} organization={organization} />
        </>
    );
};

export default OrganizationCell;
