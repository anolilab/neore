import { useLingui } from "@lingui/react/macro";
import { Alert, AlertDescription } from "@neore/ui/components/alert";
import { Button } from "@neore/ui/components/button";
import ConfirmDialog from "@neore/ui/components/confirm-dialog";
import { CircleNotchIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import DefaultLoading from "@/components/default-loading";
import { PlainMessage, PlainPage } from "@/components/plain-page";
import usePageRestored from "@/features/auth/hooks/use-page-restored";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import { outboundDestination } from "@/features/auth/lib/sign-in-redirect";
import { ssoRefusal, startSso } from "@/features/auth/lib/sso-sign-in";
import { getLocalizedError } from "@/features/auth/lib/utilities";
import { useStandIn } from "@/features/hiding/lib/hiding";
import { useCRPC } from "@/lib/lunora/crpc";

import ConfirmSecondFactorDialog from "./confirm-second-factor-dialog";
import SecondFactorCodeForm from "./second-factor-code-form";
import SecondFactorSetup from "./second-factor-setup";

/** The whole app was refused, not one part of it: start it again rather than guess what has to be read anew. */
const startAgain = () => {
    globalThis.location.reload();
};

/** Goes to the organization's identity provider and comes back to the page that was refused. */
const ContinueWithSso = ({ providerId }: { providerId: string }) => {
    const { authClient } = useAuth();
    const { i18n, t } = useLingui();
    const [isPending, setIsPending] = useState(false);
    const [refusal, setRefusal] = useState<string>();

    usePageRestored(() => setIsPending(false));

    const start = async () => {
        setIsPending(true);
        setRefusal(undefined);

        try {
            const { hash, pathname, search } = globalThis.location;
            const page = `${pathname}${search}${hash}`;

            await startSso(authClient, { providerId }, { callbackURL: outboundDestination(page), redirectTo: page });
        } catch (error) {
            const code = (error as { error?: { code?: unknown } } | null)?.error?.code;

            setRefusal(typeof code === "string" ? code : "");
            setIsPending(false);
        }
    };

    return (
        <div className="flex flex-col items-start gap-3">
            {refusal !== undefined && (
                <Alert variant="destructive">
                    <AlertDescription>{i18n._(ssoRefusal(refusal))}</AlertDescription>
                </Alert>
            )}
            <Button disabled={isPending} onClick={start}>
                {isPending && <CircleNotchIcon className="animate-spin" />}
                {t`Continue to sign-in`}
            </Button>
        </div>
    );
};

/** What a member sees when their organization refuses this sign-in: how to make it good, how to leave, how to sign out. */
const AccessRefusedScreen = () => {
    const { authClient, basePath, navigate, viewPaths } = useAuth();
    const { t } = useLingui();
    const standIn = useStandIn();
    const hiddenEmail = t`Hidden email address`;
    const crpc = useCRPC();
    const { data, isError, refetch } = useQuery(crpc.organization_security.functions.getMySignInStanding.queryOptions({}, { live: false }));
    const [isLeaving, setIsLeaving] = useState(false);
    const [isProving, setIsProving] = useState(false);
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
                                    void refetch();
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

    const { acceptsSecondFactor, organizationId, organizationName, providerId, reason } = refusal;

    // Closed by the company's directory: nothing here opens it, and there is no membership to leave.
    if (reason === "closed") {
        return (
            <PlainPage>
                <PlainMessage action={<Button onClick={signOut}>{t`Sign out`}</Button>} title={t`${organizationName} has closed this account`}>
                    {t`${standIn(data.email, hiddenEmail)} is no longer in the company directory of ${organizationName}, so it cannot be used here. Ask the company's administrator if this is a mistake, or our support for a copy of your personal data or to delete it.`}
                </PlainMessage>
            </PlainPage>
        );
    }

    if (reason === "session_expired") {
        const signInAgain = () => {
            const { hash, pathname, search } = globalThis.location;

            navigate(`${basePath}/${viewPaths.SIGN_OUT}?${new URLSearchParams({ redirectTo: outboundDestination(`${pathname}${search}${hash}`) }).toString()}`);
        };

        return (
            <PlainPage>
                <PlainMessage action={<Button onClick={signInAgain}>{t`Sign in again`}</Button>} title={t`Sign in again`}>
                    {t`${organizationName} asks its members to sign in again regularly, and your last sign-in is too long ago.`}
                </PlainMessage>
            </PlainPage>
        );
    }

    const leave = async () => {
        setError(undefined);

        try {
            await authClient.organization.leave({ fetchOptions: { throw: true }, organizationId });
            startAgain();
        } catch (error_) {
            // From outside the organization's network a stolen sign-in could leave too: a code shows that it is the person.
            if ((error_ as { error?: { code?: unknown } } | null)?.error?.code === "SECOND_FACTOR_REQUIRED") {
                setIsProving(true);

                return;
            }

            setError(getLocalizedError({ error: error_, t }));
        }
    };

    const leaving = (
        <>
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
            <ConfirmSecondFactorDialog
                description={t`Enter a code to leave ${organizationName} from here.`}
                onConfirmed={async () => {
                    setIsProving(false);
                    await leave();
                }}
                onOpenChange={setIsProving}
                open={isProving}
            />
        </>
    );

    if (reason === "ip_address") {
        return (
            <PlainPage action={<Button onClick={signOut} variant="ghost">{t`Sign out`}</Button>}>
                <PlainMessage
                    action={
                        // An owner's way in is the code below.
                        <Button onClick={startAgain} variant={acceptsSecondFactor && data.twoFactorEnabled ? "outline" : "default"}>{t`Try again`}</Button>
                    }
                    title={t`Not from this network`}
                >
                    {data.address === null
                        ? t`${organizationName} allows access only from its own network. Connect to it, for example with the company's VPN, and try again.`
                        : t`${organizationName} allows access only from its own network, and you are at ${standIn(data.address, t`Hidden IP address`)}. Connect to it, for example with the company's VPN, and try again.`}
                </PlainMessage>
                <div className="mt-8 flex flex-col gap-10">
                    {acceptsSecondFactor && (
                        <div className="flex flex-col gap-4">
                            <p className="text-muted-foreground max-w-[52ch] text-sm">
                                {data.twoFactorEnabled
                                    ? t`As an owner you can get in from anywhere for an hour with a two-factor code, for example to correct the list of addresses.`
                                    : t`As an owner you can get in from anywhere for an hour, for example to correct the list of addresses: sign out, and sign in with a passkey that checks your face, finger or PIN.`}
                            </p>
                            {data.twoFactorEnabled && <SecondFactorCodeForm onConfirmed={startAgain} />}
                        </div>
                    )}
                    {!acceptsSecondFactor && data.twoFactorEnabled && leaving}
                    {!acceptsSecondFactor && !data.twoFactorEnabled && (
                        <p className="text-muted-foreground max-w-[52ch] text-sm">
                            {t`You do not want this? Leave ${organizationName} from inside its network, or ask one of its owners to remove you.`}
                        </p>
                    )}
                </div>
            </PlainPage>
        );
    }

    // What to do about a second factor: a code, or setting one up first. Nothing, where only the provider will do.
    const forOwner = data.twoFactorEnabled ? "two_factor" : "two_factor_setup";
    const forSso = acceptsSecondFactor ? forOwner : undefined;
    const secondFactor = reason === "sso" ? forSso : reason;

    return (
        <PlainPage action={<Button onClick={signOut} variant="ghost">{t`Sign out`}</Button>}>
            {reason === "sso" && providerId !== undefined ? (
                <PlainMessage title={t`Sign in with ${organizationName}`}>
                    {t`${organizationName} requires its own single sign-on. Sign in with it to continue as ${standIn(data.email, hiddenEmail)}.`}
                </PlainMessage>
            ) : (
                <PlainMessage title={reason === "two_factor" ? t`Confirm it's you` : t`Set up two-factor sign-in`}>
                    {reason === "two_factor"
                        ? t`${organizationName} requires two-factor sign-in. Enter a code to continue as ${standIn(data.email, hiddenEmail)}.`
                        : t`${organizationName} requires two-factor sign-in of every member. Add an authenticator app to ${standIn(data.email, hiddenEmail)} to continue.`}
                </PlainMessage>
            )}
            <div className="mt-8 flex flex-col gap-10">
                {reason === "sso" && providerId !== undefined && <ContinueWithSso providerId={providerId} />}
                {acceptsSecondFactor && (
                    <p className="text-muted-foreground max-w-[52ch] text-sm">
                        {t`Is your identity provider not working? As an owner you can use two-factor instead.`}
                    </p>
                )}
                {secondFactor === "two_factor" && <SecondFactorCodeForm onConfirmed={startAgain} />}
                {secondFactor === "two_factor_setup" && <SecondFactorSetup hasPassword={data.hasPassword} onDone={startAgain} />}
                {leaving}
            </div>
        </PlainPage>
    );
};

export default AccessRefusedScreen;
