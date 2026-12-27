"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Skeleton } from "@neore/ui/components/skeleton";
import cn from "@neore/ui/utils/cn";
import { CheckIcon, CircleNotchIcon, XIcon } from "@phosphor-icons/react";
import { useParams } from "@tanstack/react-router";
import { useEffect, useState } from "react";

import type { SettingsCardClassNames } from "@/components/settings/settings-card";
import { useInvitation } from "@/features/auth/hooks/organization-management";
import { useSession } from "@/features/auth/hooks/session-user-management";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import { isTeamPlanRequired } from "@/features/team-plan/lib/team-plan-error";

import useAuthenticate from "../../hooks/use-authenticate";
import { getLocalizedError } from "../../lib/utilities";
import { AUTH_TITLE } from "../auth/auth-styles";
import OrganizationView from "./organization-view";

const AcceptInvitationSkeleton = ({ className, classNames }: AcceptInvitationCardProperties) => (
    <div className={cn("flex w-full max-w-[26rem] flex-col gap-6", className, classNames?.base)}>
        <div className={cn("grid gap-4", classNames?.header)}>
            <Skeleton className={cn("my-1 h-5 w-full max-w-32 md:h-5.5 md:w-40", classNames?.skeleton)} />

            <Skeleton className={cn("my-0.5 h-3 w-full max-w-56 md:h-3.5 md:w-64", classNames?.skeleton)} />
        </div>

        <div className={cn("flex flex-col gap-6 truncate", classNames?.content)}>
            <div className="border-border/50 flex items-center rounded-xl border p-3">
                <OrganizationView isPending />

                <Skeleton className="mt-0.5 ml-auto h-4 w-full max-w-14 shrink-2" />
            </div>

            <div className="grid grid-cols-2 gap-3">
                <Skeleton className="h-9 w-full" />

                <Skeleton className="h-9 w-full" />
            </div>
        </div>
    </div>
);

const AcceptInvitationContent = ({ className, classNames, invitationId }: AcceptInvitationCardProperties & { invitationId: string }) => {
    const { authClient, organization, redirectTo, replace, toast } = useAuth();
    const { t } = useLingui();

    const [isRejecting, setIsRejecting] = useState(false);
    const [isAccepting, setIsAccepting] = useState(false);
    const isProcessing = isRejecting || isAccepting;

    const { data: invitation, isPending } = useInvitation(authClient, {
        query: {
            id: invitationId,
        },
    });

    useEffect(() => {
        if (isPending || !invitationId) {
            return;
        }

        if (!invitation) {
            toast({
                message: t`Invitation not found`,
                variant: "error",
            });

            replace(redirectTo);

            return;
        }

        if (invitation.status !== "pending" || new Date(invitation.expiresAt) < new Date()) {
            toast({
                message: new Date(invitation.expiresAt) < new Date() ? t`Invitation expired` : t`Invitation not found`,
                variant: "error",
            });

            replace(redirectTo);
        }
    }, [invitation, isPending, invitationId, toast, replace, redirectTo, t]);

    if (isPending) return <AcceptInvitationSkeleton className={className} classNames={classNames} />;

    const acceptInvitation = async () => {
        if (!invitationId) {
            return;
        }

        setIsAccepting(true);

        try {
            await authClient.organization.acceptInvitation({
                fetchOptions: { throw: true },
                invitationId,
            });

            toast({
                message: t`Invitation accepted`,
                variant: "success",
            });

            replace(redirectTo);
        } catch (error) {
            toast({
                // A refusal for a plan is the organization's business, not the person's: it cannot add people now, and the invitation stays.
                message: isTeamPlanRequired(error)
                    ? t`This organization cannot add people at the moment. Your invitation stays valid: try again later, or ask an owner of the organization.`
                    : getLocalizedError({ error, t }),
                variant: "error",
            });
            setIsAccepting(false);
        }
    };

    const rejectInvitation = async () => {
        if (!invitationId) {
            return;
        }

        setIsRejecting(true);

        try {
            await authClient.organization.rejectInvitation({
                fetchOptions: { throw: true },
                invitationId,
            });

            toast({
                message: t`Invitation rejected`,
                variant: "success",
            });

            replace(redirectTo);
        } catch (error) {
            toast({
                message: getLocalizedError({ error, t }),
                variant: "error",
            });

            setIsRejecting(false);
        }
    };

    const builtInRoles = [
        { label: t`Owner`, role: "owner" },
        { label: t`Admin`, role: "admin" },
        { label: t`Member`, role: "member" },
    ];

    const roles = [...builtInRoles, ...(organization?.customRoles || [])];

    const roleLabel = roles.find((r) => r.role === invitation?.role)?.label || invitation?.role;

    return (
        <div className={cn("flex w-full max-w-[26rem] flex-col gap-6", className, classNames?.base)}>
            <div className={cn("grid gap-4", classNames?.header)}>
                <h1 className={cn(AUTH_TITLE, classNames?.title)}>{t`Accept invitation`}</h1>

                <p className={cn("text-muted-foreground text-lg", classNames?.description)}>{t`You've been invited to join an organization`}</p>
            </div>

            <div className={cn("flex flex-col gap-6 truncate", classNames?.content)}>
                <div className="border-border/50 flex items-center rounded-xl border p-3">
                    <OrganizationView
                        organization={
                            invitation
                                ? {
                                      createdAt: new Date(),
                                      id: invitation.organizationId,
                                      name: invitation.organizationName,
                                      slug: invitation.organizationSlug,
                                  }
                                : null
                        }
                    />

                    <p className="text-muted-foreground ml-auto text-sm">{roleLabel}</p>
                </div>

                <div className="grid grid-cols-2 gap-3">
                    <Button
                        className={cn(classNames?.button, classNames?.outlineButton)}
                        disabled={isProcessing}
                        onClick={rejectInvitation}
                        size="xl"
                        variant="outline"
                    >
                        {isRejecting ? <CircleNotchIcon className="animate-spin" /> : <XIcon />}

                        {t`Reject`}
                    </Button>

                    <Button className={cn(classNames?.button, classNames?.primaryButton)} disabled={isProcessing} onClick={acceptInvitation} size="xl">
                        {isAccepting ? <CircleNotchIcon className="animate-spin" /> : <CheckIcon />}

                        {t`Accept`}
                    </Button>
                </div>
            </div>
        </div>
    );
};

export interface AcceptInvitationCardProperties {
    className?: string;
    classNames?: SettingsCardClassNames;
}

const AcceptInvitationCard = ({ className, classNames }: AcceptInvitationCardProperties) => {
    const { authClient, redirectTo, replace, toast } = useAuth();
    const { t } = useLingui();

    const { data: sessionData } = useSession(authClient);
    // `invitationId` is a PATH param on /auth/accept-invitation/$invitationId — not a search param.
    const parameters = useParams({ strict: false });
    const invitationId = parameters.invitationId ?? null;

    useEffect(() => {
        if (invitationId) {
            return;
        }

        toast({
            message: t`Invitation not found`,
            variant: "error",
        });

        replace(redirectTo);
    }, [invitationId, toast, replace, redirectTo, t]);

    // If session is not loaded yet, use authenticate hook to check
    useAuthenticate();

    if (!sessionData || !invitationId) {
        return <AcceptInvitationSkeleton className={className} classNames={classNames} />;
    }

    // A guest has no address, so the backend would call the invitation unknown.
    if (sessionData.user.isAnonymous) {
        const here = `/auth/accept-invitation/${invitationId}`;

        return (
            <div className="flex flex-col items-start gap-6">
                <p className="text-muted-foreground text-base">{t`You are browsing as a guest. Sign in with the email address this invitation was sent to.`}</p>
                <a className="text-base font-medium underline underline-offset-4" href={`/auth/sign-in?redirectTo=${encodeURIComponent(here)}`}>
                    {t`Sign in`}
                </a>
            </div>
        );
    }

    return <AcceptInvitationContent className={className} classNames={classNames} invitationId={invitationId} />;
};

export default AcceptInvitationCard;
