import { useLingui } from "@lingui/react/macro";
import { CardContent } from "@neore/ui/components/card";
import ConfirmDialog from "@neore/ui/components/confirm-dialog";
import { Switch } from "@neore/ui/components/switch";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";

import type { SettingsCardProperties } from "@/components/settings/settings-card";
import SettingsCard from "@/components/settings/settings-card";
import SettingsRow from "@/components/settings/settings-row";
import { useStandIn } from "@/features/hiding/lib/hiding";
import { useCRPC } from "@/lib/lunora/crpc";

import { useOwnedOrganizationSecurity } from "../hooks/use-organization-security";
import { useSignInRule } from "../hooks/use-sign-in-rule";
import OwnSignInFirst from "./own-sign-in-first";
import TurnOffForGoodDialog from "./turn-off-for-good-dialog";

/** How many members without a second factor are named before the rest become a number. */
const NAMED_MEMBERS = 5;

/**
 * Whether every member must sign in with a second factor or single sign-on. The owner sees who could not sign in before turning
 * it on; an owner whose own sign-in would not pass is asked for a code first, so nobody shuts themselves out.
 */
const SignInRuleCard = ({ className, classNames }: SettingsCardProperties) => {
    const { t } = useLingui();
    const standIn = useStandIn();
    const crpc = useCRPC();
    const switchId = useId();
    const [isTurningOff, setIsTurningOff] = useState(false);
    const security = useOwnedOrganizationSecurity();
    const isRequired = security !== undefined && security.rules.signInRule !== null;
    // A rule that is on keeps its switch when the feature is taken away, so the owner can end it.
    // Without Team a rule that is not set is offered in the Security card instead (`security-card.tsx`).
    const isShown = isRequired || (security?.features?.signInRule === true && security.rules.isTeamPlan !== false);
    const memberOptions = crpc.organization_security.functions.listMembersWithoutSecondFactor.queryOptions({}, { live: false });
    const { data: readiness } = useQuery({ ...memberOptions, enabled: isShown });
    const { asks, isSaving, save, setAsks } = useSignInRule(security);

    if (!security || !isShown) {
        return null;
    }

    const turnOff = async () => await save(null, t`Two-factor sign-in is no longer required`);
    const requireIt = async () => await save("strong", t`Every member now needs two-factor sign-in`);

    const missing = readiness?.members ?? [];
    const named = missing
        .slice(0, NAMED_MEMBERS)
        .map((member) => member.name || standIn(member.email, t`Hidden email address`))
        .join(", ");
    const more = missing.length - NAMED_MEMBERS;

    return (
        <SettingsCard
            className={className}
            classNames={classNames}
            description={t`Applies to every member's whole account, on the web, in the apps and with API keys.`}
            title={t`Sign-in security`}
        >
            <CardContent>
                <SettingsRow
                    control={
                        <Switch
                            checked={isRequired}
                            disabled={isSaving || (!isRequired && security.rules.isTeamPlan === false)}
                            id={switchId}
                            onCheckedChange={(checked) => {
                                if (checked) {
                                    setAsks("confirm");
                                } else if (security.rules.isTeamPlan === false) {
                                    setIsTurningOff(true);
                                } else {
                                    void turnOff();
                                }
                            }}
                        />
                    }
                    description={t`A member signs in with an authenticator app, a passkey that checks their face, finger or PIN, or single sign-on. Until they do, Neore asks them to set it up and shows nothing else.`}
                    htmlFor={switchId}
                    title={t`Require two-factor sign-in`}
                >
                    {readiness && (
                        <p className="text-muted-foreground text-xs text-pretty">
                            {missing.length === 0 && t`Every member has a second factor.`}
                            {missing.length > 0 && more <= 0 && t`No second factor yet: ${named}`}
                            {more > 0 && t`No second factor yet: ${named} and ${more} more`}
                        </p>
                    )}
                </SettingsRow>
            </CardContent>
            <ConfirmDialog
                confirmLabel={t`Require it`}
                description={
                    missing.length === 0
                        ? t`Members who are signed in without a second factor are asked for one right away.`
                        : t`${missing.length} of ${readiness?.total ?? 0} members have no second factor. They are asked to set one up right away, and their API keys and paired computers stop until they do.`
                }
                loading={isSaving}
                onConfirm={requireIt}
                onOpenChange={(open) => setAsks(open ? "confirm" : undefined)}
                open={asks === "confirm"}
                title={t`Require two-factor sign-in?`}
            />
            <TurnOffForGoodDialog isSaving={isSaving} onConfirm={turnOff} onOpenChange={setIsTurningOff} open={isTurningOff} />
            <OwnSignInFirst asks={asks} onAsk={setAsks} onConfirmed={requireIt} />
        </SettingsCard>
    );
};

export default SignInRuleCard;
