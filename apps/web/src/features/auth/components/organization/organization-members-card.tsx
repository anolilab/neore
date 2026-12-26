"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { CardContent } from "@neore/ui/components/card";
import cn from "@neore/ui/utils/cn";
import { useEffect, useState } from "react";

import type { SettingsCardProperties } from "@/components/settings/settings-card";
import SettingsCard from "@/components/settings/settings-card";
import { useOpenSettings } from "@/components/settings/settings-link";
import { useActiveOrganization, useHasPermission } from "@/features/auth/hooks/organization-management";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import TeamEndedNotice from "@/features/team-plan/components/team-ended-notice";
import TeamLine from "@/features/team-plan/components/team-line";
import { useTeamPlan } from "@/features/team-plan/hooks/use-team-plan";

import InviteMemberDialog from "./invite-member-dialog";
import MemberCell from "./member-cell";

const OrganizationMembersContent = ({ className, classNames, ...properties }: SettingsCardProperties) => {
    const { authClient } = useAuth();
    const { t } = useLingui();

    const { data: activeOrganization } = useActiveOrganization(authClient);
    const { data: hasPermissionInvite, isPending: isPendingInvite } = useHasPermission(authClient, {
        permissions: {
            invitation: ["create"],
        },
    });

    const { data: hasPermissionUpdateMember, isPending: isPendingUpdateMember } = useHasPermission(authClient, {
        permissions: {
            member: ["update"],
        },
    });

    const isPending = isPendingInvite || isPendingUpdateMember;

    const members = activeOrganization?.members;

    const [inviteDialogOpen, setInviteDialogOpen] = useState(false);

    const { hadTeam, isOwner, isTeamPlan } = useTeamPlan();
    // Without Team nobody is invited: the button makes way for the line that says what Team adds. An owner whose Team has ended is told so at the top instead.
    const canAddMembers = hasPermissionInvite?.success && isTeamPlan;
    const showsTeamLine = hasPermissionInvite?.success === true && !isTeamPlan && !(isOwner && hadTeam);

    // Members join only by accepting an invitation, so there is no direct add.
    const addMemberButton = canAddMembers ? (
        <Button className={cn(classNames?.button, classNames?.primaryButton)} disabled={isPending} onClick={() => setInviteDialogOpen(true)}>
            {t`Send Invitation`}
        </Button>
    ) : null;

    return (
        <>
            <TeamEndedNotice />

            <SettingsCard
                className={className}
                classNames={classNames}
                description={t`Manage organization members and their roles`}
                header={
                    <div className="flex items-center justify-between">
                        <span>{t`Members`}</span>
                        {addMemberButton}
                    </div>
                }
                instructions={t`Invite new members. They join once they accept the invitation.`}
                isPending={isPending}
                {...properties}
            >
                {!isPending && members && members.length > 0 && (
                    <CardContent className={cn("grid gap-1.5", classNames?.content)}>
                        {members
                            .toSorted((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())
                            .map((member) => (
                                <MemberCell classNames={classNames} hideActions={!hasPermissionUpdateMember?.success} key={member.id} member={member} />
                            ))}
                    </CardContent>
                )}
            </SettingsCard>

            {showsTeamLine && (
                <TeamLine actionLabel={t`Get Team`} description={t`Invite people, share chats and projects, and make teams.`} title={t`Work with others`} />
            )}

            <InviteMemberDialog classNames={classNames} onOpenChange={setInviteDialogOpen} open={inviteDialogOpen} />
        </>
    );
};

const OrganizationMembersCard = ({ className, classNames, ...properties }: SettingsCardProperties) => {
    const { authClient } = useAuth();
    const openSettings = useOpenSettings();
    const { t } = useLingui();

    const { data: activeOrganization, isFetching: organizationFetching, isSuccess: organizationLoaded } = useActiveOrganization(authClient);

    useEffect(() => {
        // Only a lookup that SUCCEEDED and found nothing means "no organization". A
        // failed one (a 429 from the auth rate limit, a network blip) is not an
        // answer, and redirecting on it bounced users who have one.
        if (!organizationLoaded || organizationFetching) {
            return;
        }

        // No organization to show: send the user to the list, where one is created or chosen.
        if (!activeOrganization) {
            openSettings("auth-organizations", { replace: true });
        }
    }, [activeOrganization, organizationLoaded, organizationFetching, openSettings]);

    if (!activeOrganization) {
        return (
            <SettingsCard
                actionLabel={t`Invite Member`}
                className={className}
                classNames={classNames}
                description={t`Manage organization members and their roles`}
                instructions={t`Invite new members and update existing member roles`}
                isPending
                title={t`Members`}
                {...properties}
            />
        );
    }

    return <OrganizationMembersContent className={className} classNames={classNames} {...properties} />;
};

export default OrganizationMembersCard;
