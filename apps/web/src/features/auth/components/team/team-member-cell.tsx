"use client";

import { useLingui } from "@lingui/react/macro";
import { Avatar, AvatarFallback, AvatarImage } from "@neore/ui/components/avatar";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import { Card } from "@neore/ui/components/card";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@neore/ui/components/responsive-dropdown-menu";
import cn from "@neore/ui/utils/cn";
import { CaretDownIcon, CircleNotchIcon, ShieldIcon, UserIcon, XIcon } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";

import type { SettingsCardClassNames } from "@/components/settings/settings-card";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import { Private } from "@/features/hiding/components/private";
import { useStandIn } from "@/features/hiding/lib/hiding";
import { useCRPC } from "@/lib/lunora/crpc";

import { getLocalizedError } from "../../lib/utilities";

export interface TeamMember {
    createdAt?: number | null;
    id: string;
    role: "admin" | "member";
    user: {
        email: string;
        id: string;
        image?: string | null;
        name: string | null;
    };
    userId: string;
}

export interface TeamMemberCellProperties {
    canManageRoles?: boolean;
    className?: string;
    classNames?: SettingsCardClassNames;
    isOwner?: boolean;
    member: TeamMember;
    refetchMembers?: () => void;
    teamId: string;
}

const TeamMemberCell = ({ canManageRoles, className, classNames, isOwner, member, refetchMembers, teamId }: TeamMemberCellProperties) => {
    const { toast } = useAuth();
    const { t } = useLingui();
    const standIn = useStandIn();
    const hiddenEmail = t`Hidden email address`;
    const crpc = useCRPC();

    const [isRemoving, setIsRemoving] = useState(false);
    const [isUpdatingRole, setIsUpdatingRole] = useState(false);

    const removeTeamMemberMutation = useMutation(crpc.auth.team.removeTeamMember.mutationOptions());
    const updateTeamMemberRoleMutation = useMutation(crpc.auth.team.updateTeamMemberRole.mutationOptions());

    const handleRemoveMember = async () => {
        setIsRemoving(true);

        try {
            await removeTeamMemberMutation.mutateAsync({
                teamId,
                userId: member.userId,
            });

            if (refetchMembers) {
                refetchMembers();
            }

            toast({
                message: t`Member removed from team`,
                variant: "success",
            });
        } catch (error) {
            toast({
                message: getLocalizedError({ error, t }),
                variant: "error",
            });
        }

        setIsRemoving(false);
    };

    const handleRoleChange = async (newRole: "admin" | "member") => {
        if (newRole === member.role) {
            return;
        }

        setIsUpdatingRole(true);

        try {
            await updateTeamMemberRoleMutation.mutateAsync({
                role: newRole,
                teamId,
                userId: member.userId,
            });

            if (refetchMembers) {
                refetchMembers();
            }

            toast({
                message: t`Member role updated successfully`,
                variant: "success",
            });
        } catch (error) {
            toast({
                message: getLocalizedError({ error, t }),
                variant: "error",
            });
        }

        setIsUpdatingRole(false);
    };

    const initials = member.user.name
        ? member.user.name
              .split(" ")
              .map((n) => n[0])
              .join("")
              .toUpperCase()
              .slice(0, 2)
        : (standIn(member.user.email, "")[0]?.toUpperCase() ?? "");

    const currentRole = member.role;

    return (
        <Card className={cn("surface-row-card rounded-none flex-row items-center gap-3 px-0 py-3", className, classNames?.cell)}>
            <Avatar className="size-8">
                <AvatarImage alt={member.user.name || standIn(member.user.email, hiddenEmail)} src={member.user.image || undefined} />
                <AvatarFallback name={member.user.name || standIn(member.user.email, undefined)}>{initials}</AvatarFallback>
            </Avatar>

            <div className="flex min-w-0 flex-1 flex-col">
                <span className="text-sm font-medium">{member.user.name || t`Unknown`}</span>
                <span className="text-muted-foreground text-xs">
                    <Private label={t`Email Address`}>{member.user.email}</Private>
                </span>
            </div>

            {/* Role Badge/Dropdown */}
            {canManageRoles ? (
                <DropdownMenu>
                    <DropdownMenuTrigger render={<Button className="gap-1" disabled={isUpdatingRole} size="sm" variant="outline" />}>
                        {isUpdatingRole && <CircleNotchIcon className="size-3 animate-spin" />}
                        {!isUpdatingRole && (currentRole === "admin" ? <ShieldIcon className="size-3" /> : <UserIcon className="size-3" />)}
                        {currentRole === "admin" ? t`Admin` : t`Member`}
                        <CaretDownIcon className="size-3" />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                        <DropdownMenuItem className={cn(currentRole === "admin" && "bg-accent")} onClick={() => handleRoleChange("admin")}>
                            <ShieldIcon className="mr-2 size-4" />
                            {t`Admin`}
                            <span className="text-muted-foreground ml-2 text-xs">{t`Can manage team settings and members`}</span>
                        </DropdownMenuItem>
                        <DropdownMenuItem className={cn(currentRole === "member" && "bg-accent")} onClick={() => handleRoleChange("member")}>
                            <UserIcon className="mr-2 size-4" />
                            {t`Member`}
                            <span className="text-muted-foreground ml-2 text-xs">{t`Can use team resources`}</span>
                        </DropdownMenuItem>
                    </DropdownMenuContent>
                </DropdownMenu>
            ) : (
                <Badge variant={currentRole === "admin" ? "default" : "secondary"}>
                    {currentRole === "admin" ? (
                        <>
                            <ShieldIcon className="mr-1 size-3" />
                            {t`Admin`}
                        </>
                    ) : (
                        <>
                            <UserIcon className="mr-1 size-3" />
                            {t`Member`}
                        </>
                    )}
                </Badge>
            )}

            {isOwner && (
                <Button
                    aria-label={t`Remove member ${member.user.name || standIn(member.user.email, hiddenEmail)}`}
                    disabled={isRemoving}
                    onClick={handleRemoveMember}
                    size="icon"
                    variant="ghost"
                >
                    {isRemoving ? <CircleNotchIcon className="size-4 animate-spin" /> : <XIcon className="size-4" />}
                </Button>
            )}
        </Card>
    );
};

export default TeamMemberCell;
