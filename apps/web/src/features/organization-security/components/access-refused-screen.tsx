import { useLingui } from "@lingui/react/macro";
import { Alert, AlertDescription } from "@neore/ui/components/alert";
import { Button } from "@neore/ui/components/button";
import ConfirmDialog from "@neore/ui/components/confirm-dialog";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import DefaultLoading from "@/components/default-loading";
import { PlainMessage, PlainPage } from "@/components/plain-page";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import { getLocalizedError } from "@/features/auth/lib/utilities";
import { useCRPC } from "@/lib/lunora/crpc";

import SecondFactorCodeForm from "./second-factor-code-form";
import SecondFactorSetup from "./second-factor-setup";

/** The whole app was refused, not one part of it: start it again rather than guess what has to be read anew. */
const startAgain = () => {
    globalThis.location.reload();
};

/** What a member sees when their organization refuses this sign-in: how to make it good, how to leave, how to sign out. */
const AccessRefusedScreen = () => {
    const { authClient, basePath, navigate, viewPaths } = useAuth();
    const { t } = useLingui();
    const crpc = useCRPC();
    const { data, isError, refetch } = useQuery(crpc.organization_security.functions.getMySignInStanding.queryOptions({}, { live: false }));
    const [isLeaving, setIsLeaving] = useState(false);
    const [error, setError] = useState<string>();

    const signOut = () => {
        navigate(`${basePath}/${viewPaths.SIGN_OUT}`);
    };

    if (isError) {
        return (
            <PlainPage>
                <PlainMessage
                    action={
                        <div className="flex flex-wrap gap-2">
                            <Button
                                onClick={() => {
                                    refetch();
                                }}
                            >{t`Try again`}</Button>
                            <Button onClick={signOut} variant="outline">{t`Sign out`}</Button>
                        </div>
                    }
                    title={t`We could not check your sign-in`}
                >
                    {t`Your organization asks for more before you can continue, but we could not read what.`}
                </PlainMessage>
            </PlainPage>
        );
    }

    if (!data) {
        return <DefaultLoading />;
    }

    const [refusal] = data.refusals;

    // Made good meanwhile, in another tab or by the owner.
    if (!refusal) {
        return (
            <PlainPage>
                <PlainMessage action={<Button onClick={startAgain}>{t`Continue`}</Button>} title={t`You can continue`}>
                    {t`Your sign-in is accepted.`}
                </PlainMessage>
            </PlainPage>
        );
    }

    const { organizationId, organizationName, reason } = refusal;

    const leave = async () => {
        setError(undefined);

        try {
            await authClient.organization.leave({ fetchOptions: { throw: true }, organizationId });
            startAgain();
        } catch (error_) {
            setError(getLocalizedError({ error: error_, t }));
        }
    };

    return (
        <PlainPage action={<Button onClick={signOut} variant="ghost">{t`Sign out`}</Button>}>
            <PlainMessage title={reason === "two_factor" ? t`Confirm it's you` : t`Set up two-factor sign-in`}>
                {reason === "two_factor"
                    ? t`${organizationName} requires two-factor sign-in. Enter a code to continue as ${data.email}.`
                    : t`${organizationName} requires two-factor sign-in of every member. Add an authenticator app to ${data.email} to continue.`}
            </PlainMessage>
            <div className="mt-8 flex flex-col gap-10">
                {reason === "two_factor" ? (
                    <SecondFactorCodeForm onConfirmed={startAgain} />
                ) : (
                    <SecondFactorSetup hasPassword={data.hasPassword} onDone={startAgain} />
                )}
                <div className="flex flex-col items-start gap-3">
                    <p className="text-muted-foreground max-w-[52ch] text-sm">
                        {t`You do not want this? Leave ${organizationName} and keep using Neore on your own.`}
                    </p>
                    {error && (
                        <Alert variant="destructive">
                            <AlertDescription>{error}</AlertDescription>
                        </Alert>
                    )}
                    <Button onClick={() => setIsLeaving(true)} variant="outline">{t`Leave organization`}</Button>
                </div>
            </div>
            <ConfirmDialog
                confirmLabel={t`Leave organization`}
                description={t`You lose access to what ${organizationName} shares with you. An owner has to invite you again to come back.`}
                destructive
                onConfirm={() => {
                    setIsLeaving(false);
                    void leave();
                }}
                onOpenChange={setIsLeaving}
                open={isLeaving}
                title={t`Leave ${organizationName}?`}
            />
        </PlainPage>
    );
};

export default AccessRefusedScreen;
