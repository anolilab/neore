"use client";

import cn from "@neore/ui/utils/cn";
import { useEffect } from "react";

import { useOpenSettings } from "@/components/settings/settings-link";
import { useActiveOrganization } from "@/features/auth/hooks/organization-management";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import AccessLimitsCard from "@/features/organization-security/components/access-limits-card";
import AuditLogCard from "@/features/organization-security/components/audit-log-card";
import DomainsCard from "@/features/organization-security/components/domains-card";
import ScimCard from "@/features/organization-security/components/scim-card";
import SecurityCard from "@/features/organization-security/components/security-card";
import SignInRuleCard from "@/features/organization-security/components/sign-in-rule-card";
import SsoCard from "@/features/organization-security/components/sso-card";
import SharingHistoryCard from "@/features/sharing-history/components/sharing-history-card";
import TeamEndedNotice from "@/features/team-plan/components/team-ended-notice";

import type { AuthCardProps } from "../../types/ui-config-types";
import DeleteOrganizationCard from "../organization/delete-organization-card";
import OrganizationLogoCard from "../organization/organization-logo-card";
import OrganizationNameCard from "../organization/organization-name-card";
import OrganizationPolicyCard from "../organization/organization-policy-card";
import OrganizationRetentionCard from "../organization/organization-retention-card";
import OrganizationSlugCard from "../organization/organization-slug-card";

const OrganizationSettingsCards = ({ className, classNames }: AuthCardProps) => {
    const { authClient, organization } = useAuth();
    const openSettings = useOpenSettings();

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

    return (
        <div className={cn("flex w-full flex-col gap-4 md:gap-6", className, classNames?.card)}>
            <TeamEndedNotice />

            {organization?.logo && <OrganizationLogoCard classNames={classNames} />}

            <OrganizationNameCard classNames={classNames} />

            <OrganizationSlugCard classNames={classNames} />

            <OrganizationPolicyCard classNames={classNames} />

            <OrganizationRetentionCard classNames={classNames} />

            <SecurityCard classNames={classNames} />

            <SignInRuleCard classNames={classNames} />

            <AccessLimitsCard classNames={classNames} />

            <DomainsCard classNames={classNames} />

            <SsoCard classNames={classNames} />

            <ScimCard classNames={classNames} />

            <AuditLogCard classNames={classNames} />

            <SharingHistoryCard classNames={classNames} />

            <DeleteOrganizationCard classNames={classNames} />
        </div>
    );
};

export default OrganizationSettingsCards;
