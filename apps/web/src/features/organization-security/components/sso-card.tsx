import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { CardContent } from "@neore/ui/components/card";
import ConfirmDialog from "@neore/ui/components/confirm-dialog";
import { Switch } from "@neore/ui/components/switch";
import { useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { toast } from "sonner";

import type { SettingsCardProperties } from "@/components/settings/settings-card";
import SettingsCard from "@/components/settings/settings-card";
import SettingsRow from "@/components/settings/settings-row";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import { getLocalizedError } from "@/features/auth/lib/utilities";

import { useFreshSignIn } from "../hooks/use-fresh-sign-in";
import type { OwnedOrganizationSecurity } from "../hooks/use-organization-security";
import { useOwnedOrganizationSecurity } from "../hooks/use-organization-security";
import { organizationSsoKey, useOrganizationSso } from "../hooks/use-organization-sso";
import { useSignInRule } from "../hooks/use-sign-in-rule";
import { removeOrganizationSso } from "../lib/organization-sso";
import CardReadError from "./card-read-error";
import ConfirmSecondFactorDialog from "./confirm-second-factor-dialog";
import OwnSignInFirst from "./own-sign-in-first";
import SsoConnectionForm from "./sso-connection-form";

const OwnedSsoCard = ({
    className,
    classNames,
    security,
}: Pick<SettingsCardProperties, "className" | "classNames"> & { security: OwnedOrganizationSecurity }) => {
    const { authClient } = useAuth();
    const { t } = useLingui();
    const queryClient = useQueryClient();
    const switchId = useId();
    const { organizationId } = security;
    const { data: sso, isError, refetch } = useOrganizationSso(organizationId);
    const rule = useSignInRule(security);
    const fresh = useFreshSignIn();
    const [isEditing, setIsEditing] = useState(false);
    const [isRemoving, setIsRemoving] = useState(false);
    const [isLoosening, setIsLoosening] = useState(false);

    if (isError && !sso) {
        return <CardReadError className={className} classNames={classNames} onRetry={async () => await refetch()} title={t`Single sign-on`} />;
    }

    // A connection that is there stays in reach when the feature is taken away, so the owner can end it.
    // Without Team a connection that is not there is offered in the Security card instead (`security-card.tsx`).
    const isTeamPlan = security.rules.isTeamPlan !== false;

    if (!sso || (sso.connection === null && (security.features?.sso !== true || !isTeamPlan))) {
        return null;
    }

    const { connection, setup } = sso;
    const isRequired = security.rules.signInRule === "sso";
    const refresh = () => {
        void queryClient.invalidateQueries({ queryKey: organizationSsoKey(organizationId) });
        security.refresh();
    };

    const remove = async () => {
        setIsRemoving(false);

        try {
            await fresh.run(async () => {
                await removeOrganizationSso(authClient, organizationId);
                toast.success(t`Single sign-on is removed`);
                refresh();
            });
        } catch (error) {
            toast.error(getLocalizedError({ error, t }));
            refresh();
        }
    };

    const requireSso = async () => await rule.save("sso", t`Members with an address of your domains now need your single sign-on`);
    const domains = connection?.domains.join(", ") ?? "";

    return (
        <SettingsCard
            className={className}
            classNames={classNames}
            description={t`Members sign in to Neore through your company's identity provider, such as Okta, Microsoft Entra or Google Workspace.`}
            title={t`Single sign-on`}
        >
            <CardContent>
                {isEditing || connection === null ? (
                    <SettingsRow
                        control={!isEditing && <Button onClick={() => setIsEditing(true)} size="sm" variant="outline">{t`Set up`}</Button>}
                        description={t`Verify a domain above first. Only people in your organization, or invited to it, can sign in this way.`}
                        title={connection === null ? t`No identity provider connected` : t`Change the connection`}
                    >
                        {isEditing && (
                            <SsoConnectionForm
                                connection={connection}
                                onCancel={() => setIsEditing(false)}
                                onDone={() => {
                                    setIsEditing(false);
                                    toast.success(connection === null ? t`Single sign-on is connected` : t`Single sign-on is changed`);
                                    refresh();
                                }}
                                organizationId={organizationId}
                                setup={setup}
                            />
                        )}
                    </SettingsRow>
                ) : (
                    <SettingsRow
                        control={
                            <>
                                <Button onClick={() => setIsEditing(true)} size="sm" variant="outline">{t`Change`}</Button>
                                <Button onClick={() => setIsRemoving(true)} size="sm" variant="ghost">{t`Remove`}</Button>
                            </>
                        }
                        description={domains === "" ? t`Off: none of your domains is verified.` : t`Signs in addresses of ${domains}.`}
                        title={connection.protocol === "oidc" ? t`Connected with OpenID Connect` : t`Connected with SAML`}
                    />
                )}
                {(connection !== null || isRequired) && (
                    <SettingsRow
                        control={
                            <Switch
                                checked={isRequired}
                                disabled={rule.isSaving || (!isRequired && (domains === "" || !isTeamPlan))}
                                id={switchId}
                                onCheckedChange={(checked) => {
                                    if (checked) {
                                        rule.setAsks("confirm");
                                    } else if (isTeamPlan) {
                                        void rule.save(null, t`Single sign-on is no longer required`);
                                    } else {
                                        setIsLoosening(true);
                                    }
                                }}
                            />
                        }
                        description={t`Members with an address of a verified domain can sign in no other way. Everyone else needs two-factor sign-in. An owner can still use two-factor, in case your identity provider is down.`}
                        htmlFor={switchId}
                        title={t`Require single sign-on`}
                    />
                )}
            </CardContent>
            <ConfirmSecondFactorDialog description={t`Enter a code to change how your members sign in.`} {...fresh.confirm} />
            <OwnSignInFirst asks={rule.asks} onAsk={rule.setAsks} onConfirmed={requireSso} />
            <ConfirmDialog
                confirmLabel={t`Require it`}
                description={t`Members who are signed in another way have to sign in again right away. Their API keys and paired computers stop until they have signed in this way once.`}
                loading={rule.isSaving}
                onConfirm={requireSso}
                onOpenChange={(open) => rule.setAsks(open ? "confirm" : undefined)}
                open={rule.asks === "confirm"}
                title={t`Require single sign-on?`}
            />
            {/* Without Team it cannot be required again, so it steps down to two-factor sign-in instead of to no rule at all; that one can be taken back on its own. */}
            <ConfirmDialog
                confirmLabel={t`Require two-factor instead`}
                description={t`Every member then needs two-factor sign-in. You cannot require single sign-on again without Team.`}
                loading={rule.isSaving}
                onConfirm={async () => {
                    await rule.save("strong", t`Every member now needs two-factor sign-in`);
                    setIsLoosening(false);
                }}
                onOpenChange={setIsLoosening}
                open={isLoosening}
                title={t`Stop requiring single sign-on?`}
            />
            <ConfirmDialog
                confirmLabel={t`Remove`}
                description={
                    isRequired
                        ? t`Nobody can sign in through it any more, and every member needs two-factor sign-in instead.`
                        : t`Nobody can sign in through it any more. Members use their other ways to sign in, or a link sent to their address.`
                }
                destructive
                onConfirm={remove}
                onOpenChange={setIsRemoving}
                open={isRemoving}
                title={t`Remove single sign-on?`}
            />
        </SettingsCard>
    );
};

/** The organization's own identity provider, for its owner: connect it, change it, require it. */
const SsoCard = ({ className, classNames }: SettingsCardProperties) => {
    const security = useOwnedOrganizationSecurity();

    return security ? <OwnedSsoCard className={className} classNames={classNames} security={security} /> : null;
};

export default SsoCard;
