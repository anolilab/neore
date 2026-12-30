import { useLingui } from "@lingui/react/macro";
import { api } from "@neore/backend/api";
import { Button } from "@neore/ui/components/button";
import { CardContent } from "@neore/ui/components/card";
import ConfirmDialog from "@neore/ui/components/confirm-dialog";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";

import type { SettingsCardProperties } from "@/components/settings/settings-card";
import SettingsCard from "@/components/settings/settings-card";
import SettingsRow from "@/components/settings/settings-row";
import { useAction, useCRPC } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

import { useFreshSignIn } from "../hooks/use-fresh-sign-in";
import type { OwnedOrganizationSecurity } from "../hooks/use-organization-security";
import { useOwnedOrganizationSecurity } from "../hooks/use-organization-security";
import CardReadError from "./card-read-error";
import ConfirmSecondFactorDialog from "./confirm-second-factor-dialog";
import CopyField from "./copy-field";

const OwnedScimCard = ({
    className,
    classNames,
    security,
}: Pick<SettingsCardProperties, "className" | "classNames"> & { security: OwnedOrganizationSecurity }) => {
    const { i18n, t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const { organizationId } = security;
    const options = crpc.scim.functions.getScim.queryOptions({}, { live: false });
    const queryKey = [...options.queryKey, organizationId];
    const { data, isError, refetch } = useQuery({ ...options, queryKey });
    const createToken = useAction(api.scim.functions.createScimToken);
    const disconnect = useAction(api.scim.functions.disconnectScim);
    const fresh = useFreshSignIn();
    const [asks, setAsks] = useState<"disconnect" | "renew">();
    const [isBusy, setIsBusy] = useState(false);
    // Shown until the page is left: the server keeps only its hash.
    const [token, setToken] = useState<string>();

    if (isError && !data) {
        return <CardReadError className={className} classNames={classNames} onRetry={async () => await refetch()} title={t`User provisioning (SCIM)`} />;
    }

    // A directory that is connected stays in reach when the feature is taken away, so the owner can end it.
    // Without Team a directory that is not connected is offered in the Security card instead (`security-card.tsx`).
    if (
        !data ||
        (data.connection === null && !data.isEnding && token === undefined && (security.features?.scim !== true || security.rules.isTeamPlan === false))
    ) {
        return null;
    }

    const { baseUrl, connection, isEnding } = data;

    const run = async (work: () => Promise<void>) => {
        setAsks(undefined);
        setIsBusy(true);

        try {
            await fresh.run(async () => {
                await work();
                void queryClient.invalidateQueries({ queryKey });
            });
        } catch (error) {
            showError(error as Error);
        } finally {
            setIsBusy(false);
        }
    };

    const issue = async () =>
        await run(async () => {
            const result = await createToken({ organizationId });

            setToken(result.token);
        });

    const lastUsed = connection?.lastUsedAt
        ? t`Last heard from on ${i18n.date(new Date(connection.lastUsedAt), { dateStyle: "medium" })}.`
        : t`Your directory has not called yet.`;

    const state = (): string => {
        if (connection !== null) {
            return t`${connection.people} people listed, ${connection.closed} accounts closed. ${lastUsed}`;
        }

        return isEnding
            ? t`Accounts your directory closed are being opened again. If this does not end within a few minutes, disconnect again.`
            : t`Verify a domain above first. Only people with an address of a verified domain can be provisioned.`;
    };

    return (
        <SettingsCard
            className={className}
            classNames={classNames}
            description={t`Your company directory, such as Okta or Microsoft Entra, tells Neore who works for you. People it lists can join; people it removes lose access to Neore within seconds.`}
            title={t`User provisioning (SCIM)`}
        >
            <CardContent>
                <SettingsRow
                    control={
                        connection === null ? (
                            <>
                                {security.features?.scim === true && security.rules.isTeamPlan !== false && (
                                    <Button disabled={isBusy} onClick={issue} size="sm" variant="outline">{t`Connect a directory`}</Button>
                                )}
                                {isEnding && (
                                    <Button disabled={isBusy} onClick={() => setAsks("disconnect")} size="sm" variant="ghost">{t`Disconnect again`}</Button>
                                )}
                            </>
                        ) : (
                            <>
                                <Button disabled={isBusy} onClick={() => setAsks("renew")} size="sm" variant="outline">{t`New token`}</Button>
                                <Button disabled={isBusy} onClick={() => setAsks("disconnect")} size="sm" variant="ghost">{t`Disconnect`}</Button>
                            </>
                        )
                    }
                    description={state()}
                    title={connection === null ? t`No directory connected` : t`Directory connected`}
                >
                    {/* The token on its own as well: it is made, and shown only here, whether or not the connection could be read after it. */}
                    {(connection !== null || token !== undefined) && (
                        <dl className="flex flex-col gap-3">
                            <CopyField label={t`SCIM address (base URL)`} value={baseUrl} />
                            {token !== undefined && <CopyField isPrivate label={t`Token. Copy it now: it is shown only once.`} value={token} />}
                        </dl>
                    )}
                </SettingsRow>
            </CardContent>
            <ConfirmSecondFactorDialog description={t`Enter a code to change how your directory is connected.`} {...fresh.confirm} />
            <ConfirmDialog
                confirmLabel={t`Make a new token`}
                description={t`The token your directory uses now stops working at once. Until you enter the new one there, no change of your directory reaches Neore.`}
                onConfirm={issue}
                onOpenChange={(open) => setAsks(open ? "renew" : undefined)}
                open={asks === "renew"}
                title={t`Make a new token?`}
            />
            <ConfirmDialog
                confirmLabel={t`Disconnect`}
                description={t`Members stay. Accounts your directory closed can be used again, but are not in your organization. People you remove in your directory from now on keep their access here.`}
                destructive
                onConfirm={async () =>
                    await run(async () => {
                        await disconnect({ organizationId });
                        setToken(undefined);
                        toast.success(t`The directory is disconnected`);
                    })
                }
                onOpenChange={(open) => setAsks(open ? "disconnect" : undefined)}
                open={asks === "disconnect"}
                title={t`Disconnect your directory?`}
            />
        </SettingsCard>
    );
};

/** The company directory that provisions the organization's people, for its owner. */
const ScimCard = ({ className, classNames }: SettingsCardProperties) => {
    const security = useOwnedOrganizationSecurity();

    return security ? <OwnedScimCard className={className} classNames={classNames} security={security} /> : null;
};

export default ScimCard;
