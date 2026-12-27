import { useLingui } from "@lingui/react/macro";
import { CardContent } from "@neore/ui/components/card";

import type { SettingsCardProperties } from "@/components/settings/settings-card";
import SettingsCard from "@/components/settings/settings-card";
import SettingsRow from "@/components/settings/settings-row";
import TeamLine from "@/features/team-plan/components/team-line";

import type { OwnedOrganizationSecurity } from "../hooks/use-organization-security";
import { useOwnedOrganizationSecurity } from "../hooks/use-organization-security";
import type { SecurityFeatureLine } from "../hooks/use-security-setup";
import { useUnsetFeatures } from "../hooks/use-security-setup";

const FrozenSecurityCard = ({
    className,
    classNames,
    security,
}: Pick<SettingsCardProperties, "className" | "classNames"> & { security: OwnedOrganizationSecurity }) => {
    const { t } = useLingui();
    const unset = useUnsetFeatures(security);

    if (unset === undefined || unset.length === 0) {
        return null;
    }

    const lines: Record<SecurityFeatureLine, { description: string; title: string }> = {
        accessLimits: { description: t`How long a sign-in lasts, and from where`, title: t`Session and address limits` },
        auditLog: { description: t`Who changed what in the organization`, title: t`Audit log` },
        domains: { description: t`Prove a domain and let colleagues join`, title: t`Company domains` },
        scim: { description: t`Add and remove people from your directory (SCIM)`, title: t`User directory` },
        signInRule: { description: t`Ask everyone for a second factor`, title: t`Sign-in rule` },
        sso: { description: t`Sign in through your company`, title: t`Single sign-on` },
    };

    return (
        <>
            <SettingsCard className={className} classNames={classNames} description={t`For organizations that have to control who gets in`} title={t`Security`}>
                <CardContent>
                    {unset.map((feature) => (
                        <SettingsRow description={lines[feature].description} key={feature} title={lines[feature].title} />
                    ))}
                </CardContent>
            </SettingsCard>
            <TeamLine actionLabel={t`Get Team`} description={t`You set up each part when you need it.`} title={t`All of this comes with Team`} />
        </>
    );
};

/**
 * For the owner of an organization without Team: the security features that are open to it and not set up, one line each, with one button. A feature that is set up
 * keeps its own card, and with Team there is no such card, only the real ones. Nothing is shown when no feature is open.
 */
const SecurityCard = ({ className, classNames }: SettingsCardProperties) => {
    const security = useOwnedOrganizationSecurity();

    if (!security || security.rules.isTeamPlan !== false) {
        return null;
    }

    return <FrozenSecurityCard className={className} classNames={classNames} key={security.organizationId} security={security} />;
};

export default SecurityCard;
