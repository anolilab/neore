import { useLingui } from "@lingui/react/macro";
import { api } from "@neore/backend/api";
import { Button } from "@neore/ui/components/button";
import { CardContent } from "@neore/ui/components/card";
import ConfirmDialog from "@neore/ui/components/confirm-dialog";
import { Switch } from "@neore/ui/components/switch";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { toast } from "sonner";

import type { SettingsCardProperties } from "@/components/settings/settings-card";
import SettingsCard from "@/components/settings/settings-card";
import { useOpenSettings } from "@/components/settings/settings-link";
import SettingsRow from "@/components/settings/settings-row";
import { useAction, useCRPC } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

import { useOwnedOrganizationSecurity } from "../hooks/use-organization-security";
import ConfirmSecondFactorDialog from "./confirm-second-factor-dialog";

/** How many members without a second factor are named before the rest become a number. */
const NAMED_MEMBERS = 5;

const isLockOut = (error: unknown): boolean => (error as { data?: { code?: unknown } } | null)?.data?.code === "WOULD_LOCK_OUT";

/**
 * Whether every member must sign in with a second factor or single sign-on. The owner sees who could not sign in before turning
 * it on; an owner whose own sign-in would not pass is asked for a code first, so nobody shuts themselves out.
 */
const SignInRuleCard = ({ className, classNames }: SettingsCardProperties) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const openSettings = useOpenSettings();
    const queryClient = useQueryClient();
    const switchId = useId();
    const security = useOwnedOrganizationSecurity();
    const isRequired = security !== undefined && security.rules.signInRule !== null;
    // A rule that is on keeps its switch when the feature is taken away, so the owner can end it.
    const isShown = isRequired || security?.features?.signInRule === true;
    const memberOptions = crpc.organization_security.functions.listMembersWithoutSecondFactor.queryOptions({}, { live: false });
    const { data: readiness } = useQuery({ ...memberOptions, enabled: isShown });
    const setRule = useAction(api.organization_security.functions.setSignInRule);
    const [isSaving, setIsSaving] = useState(false);
    const [asks, setAsks] = useState<"code" | "confirm" | "setup">();

    if (!security || !isShown) {
        return null;
    }

    const save = async (signInRule: "strong" | null) => {
        setIsSaving(true);

        try {
            await setRule({ expectedRevision: security.rules.revision, organizationId: security.organizationId, signInRule });
            setAsks(undefined);
            toast.success(signInRule === null ? t`Two-factor sign-in is no longer required` : t`Every member now needs two-factor sign-in`);
        } catch (error) {
            if (isLockOut(error)) {
                const standing = await queryClient
                    .fetchQuery(crpc.organization_security.functions.getMySignInStanding.queryOptions({}, { live: false }))
                    .catch(() => undefined);

                setAsks(standing?.twoFactorEnabled === false ? "setup" : "code");
            } else {
                setAsks(undefined);
                showError(error as Error);
            }
        } finally {
            setIsSaving(false);
            security.refresh();
        }
    };

    const missing = readiness?.members ?? [];
    const named = missing
        .slice(0, NAMED_MEMBERS)
        .map((member) => member.name || member.email)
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
                            disabled={isSaving}
                            id={switchId}
                            onCheckedChange={(checked) => {
                                if (checked) {
                                    setAsks("confirm");
                                } else {
                                    void save(null);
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
                onConfirm={async () => {
                    await save("strong");
                }}
                onOpenChange={(open) => setAsks(open ? "confirm" : undefined)}
                open={asks === "confirm"}
                title={t`Require two-factor sign-in?`}
            />
            <ConfirmSecondFactorDialog
                description={t`Enter a code first, so this rule does not lock you out yourself.`}
                onConfirmed={async () => await save("strong")}
                onOpenChange={(open) => setAsks(open ? "code" : undefined)}
                open={asks === "code"}
            />
            {asks === "setup" && (
                <div className="flex flex-wrap items-center gap-3 px-4 pb-4" role="alert">
                    <p className="text-destructive text-sm">{t`Your own account has no second factor, so this would lock you out. Set it up first.`}</p>
                    <Button onClick={() => openSettings("auth-security")} size="sm" variant="outline">{t`Open security settings`}</Button>
                </div>
            )}
        </SettingsCard>
    );
};

export default SignInRuleCard;
