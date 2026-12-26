import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { CardContent } from "@neore/ui/components/card";
import ConfirmDialog from "@neore/ui/components/confirm-dialog";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";

import type { SettingsCardProperties } from "@/components/settings/settings-card";
import SettingsCard from "@/components/settings/settings-card";
import SettingsRow from "@/components/settings/settings-row";
import { useActiveOrganization, useListOrganizations } from "@/features/auth/hooks/organization-management";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import { isTeamPlanRequired } from "@/features/team-plan/lib/team-plan-error";
import { useCRPC } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

/** The organization a person can join because of their address. Shows nothing for anyone else. */
const JoinOfferCard = ({ className, classNames }: SettingsCardProperties) => {
    const { authClient } = useAuth();
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const { refetch: refetchActiveOrganization } = useActiveOrganization(authClient);
    const { refetch: refetchOrganizations } = useListOrganizations(authClient);
    const options = crpc.auth.domain_membership.getJoinOffer.queryOptions({}, { live: false });
    const { data: offer } = useQuery(options);
    const { isPending, mutateAsync: join } = useMutation(crpc.auth.domain_membership.joinByDomain.mutationOptions());
    const [isAsking, setIsAsking] = useState(false);

    if (!offer) {
        return null;
    }

    const { asksMoreOfSignIn, name, organizationId } = offer;

    const accept = async () => {
        try {
            await join({ organizationId });
            await authClient.organization.setActive({ organizationId });
            toast.success(t`You are a member of ${name} now`);
            await Promise.all([refetchActiveOrganization?.(), refetchOrganizations?.()]);
        } catch (error) {
            // Why it cannot take people is the organization's business, not a stranger's.
            if (isTeamPlanRequired(error)) {
                toast.error(t`This organization cannot add people at the moment. Try again later, or ask an owner of it.`);
            } else {
                showError(error as Error);
            }
        } finally {
            setIsAsking(false);
            void queryClient.invalidateQueries({ queryKey: options.queryKey });
        }
    };

    return (
        <SettingsCard className={className} classNames={classNames} title={t`Your company is on Neore`}>
            <CardContent>
                <SettingsRow
                    control={<Button disabled={isPending} onClick={() => setIsAsking(true)} size="sm">{t`Join`}</Button>}
                    description={t`Your address belongs to this organization, so you can join it without an invitation.`}
                    title={name}
                />
            </CardContent>
            <ConfirmDialog
                confirmLabel={t`Join`}
                description={
                    asksMoreOfSignIn
                        ? t`Its owners see that you are a member. The organization has rules for how its members sign in, and they apply to your whole account right away. You can leave at any time.`
                        : t`Its owners see that you are a member. If they set rules for how members sign in, those apply to your whole account. You can leave at any time.`
                }
                loading={isPending}
                onConfirm={accept}
                onOpenChange={setIsAsking}
                open={isAsking}
                title={t`Join ${name}?`}
            />
        </SettingsCard>
    );
};

export default JoinOfferCard;
