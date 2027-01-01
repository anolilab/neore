"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Card } from "@neore/ui/components/card";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@neore/ui/components/responsive-dropdown-menu";
import cn from "@neore/ui/utils/cn";
import { DotsThreeIcon, UserGearIcon, UserMinusIcon } from "@phosphor-icons/react";
import type { User } from "better-auth";
import type { Member } from "better-auth/plugins/organization";
import { useState } from "react";

import type { SettingsCardClassNames } from "@/components/settings/settings-card";
import { useActiveOrganization } from "@/features/auth/hooks/organization-management";
import { useSession } from "@/features/auth/hooks/session-user-management";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";

import UserView from "../user-view";
import RemoveMemberDialog from "./remove-member-dialog";
import UpdateMemberRoleDialog from "./update-member-role-dialog";

export interface MemberCellProperties {
    className?: string;
    classNames?: SettingsCardClassNames;
    hideActions?: boolean;
    member: Member & { user: Partial<User> };
}

const MemberCell = ({ className, classNames, hideActions, member }: MemberCellProperties) => {
    const { authClient, organization } = useAuth();
    const { t } = useLingui();

    const { data: sessionData } = useSession(authClient);
    const { data: activeOrganization } = useActiveOrganization(authClient);
    const [removeDialogOpen, setRemoveDialogOpen] = useState(false);
    const [updateRoleDialogOpen, setUpdateRoleDialogOpen] = useState(false);

    const builtInRoles = [
        { label: t`Owner`, role: "owner" },
        { label: t`Admin`, role: "admin" },
        { label: t`Member`, role: "member" },
    ];

    const myRole = activeOrganization?.members.find((m) => m.user.id === sessionData?.user.id)?.role;
    const roles = [...builtInRoles, ...(organization?.customRoles || [])];
    const role = roles.find((r) => r.role === member.role);

    return (
        <>
            <Card className={cn("surface-row-card rounded-none flex-row items-center gap-3 px-0 py-3", className, classNames?.cell)}>
                <UserView className="flex-1" isOther={Boolean(sessionData) && member.user.id !== sessionData?.user.id} user={member.user} />
                <span className="text-muted-foreground text-xs">{role?.label}</span>

                {(member.role !== "owner" || myRole === "owner") && !hideActions && (
                    <DropdownMenu>
                        <DropdownMenuTrigger
                            render={
                                <Button
                                    aria-label={t`More actions`}
                                    className={cn("relative ms-auto", classNames?.button, classNames?.outlineButton)}
                                    size="icon"
                                    type="button"
                                    variant="outline"
                                >
                                    <DotsThreeIcon className={classNames?.icon} />
                                </Button>
                            }
                        />

                        <DropdownMenuContent>
                            <DropdownMenuItem
                                onClick={() => {
                                    setUpdateRoleDialogOpen(true);
                                }}
                            >
                                <UserGearIcon className={classNames?.icon} />
                                {t`Update role`}
                            </DropdownMenuItem>

                            <DropdownMenuItem
                                onClick={() => {
                                    setRemoveDialogOpen(true);
                                }}
                                variant="destructive"
                            >
                                <UserMinusIcon className={classNames?.icon} />
                                {t`Remove member`}
                            </DropdownMenuItem>
                        </DropdownMenuContent>
                    </DropdownMenu>
                )}
            </Card>

            <RemoveMemberDialog classNames={classNames} member={member} onOpenChange={setRemoveDialogOpen} open={removeDialogOpen} />

            <UpdateMemberRoleDialog classNames={classNames} member={member} onOpenChange={setUpdateRoleDialogOpen} open={updateRoleDialogOpen} />
        </>
    );
};

export default MemberCell;
