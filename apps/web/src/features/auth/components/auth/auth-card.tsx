"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Separator } from "@neore/ui/components/separator";
import useIsHydrated from "@neore/ui/hooks/use-hydrated";
import cn from "@neore/ui/utils/cn";
import { ArrowLeftIcon } from "@phosphor-icons/react";
import { Link } from "@tanstack/react-router";
import type { FC, ReactNode } from "react";
import { useEffect, useState } from "react";

import useInviteOnly from "@/features/auth/hooks/use-invite-only";
import useLastSignInMethod from "@/features/auth/hooks/use-last-signin-method";
import useSignInMethods from "@/features/auth/hooks/use-sign-in-methods";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import type { AuthView } from "@/features/auth/lib/auth-view-paths";
import type { Provider } from "@/features/auth/lib/social-providers";
import type { GenericOAuthOptions } from "@/features/auth/types/ui-config-types";

import AcceptInvitationCard from "../organization/accept-invitation-card";
import AuthCallback from "./auth-callback";
import type { AuthFormClassNames } from "./auth-form";
import AuthForm from "./auth-form";
import { AUTH_FORM, AUTH_TITLE } from "./auth-styles";
import EmailOTPButton from "./email-otp-button";
import LastSignInMessage from "./last-signin-message";
import MagicLinkButton from "./magic-link-button";
import OneTap from "./one-tap";
import PasskeyButton from "./passkey-button";
import ProviderButton from "./provider-button";
import SignOut from "./sign-out";
import SsoButton from "./sso-button";

interface AuthFormSectionProperties {
    callbackURL?: string;
    classNames?: AuthCardClassNames;
    credentials?: boolean;
    emailOTP?: boolean;
    isSubmitting: boolean;
    magicLink?: boolean;
    otpSeparators: number;
    redirectTo?: string;
    setIsSubmitting: (isSubmitting: boolean) => void;
    view: AuthView;
}

const AuthFormSection: FC<AuthFormSectionProperties> = ({
    callbackURL,
    classNames,
    credentials,
    emailOTP,
    isSubmitting,
    magicLink,
    otpSeparators,
    redirectTo,
    setIsSubmitting,
    view,
}) => {
    if (!(credentials || magicLink || emailOTP)) {
        return null;
    }

    return (
        <div className="grid gap-3">
            <AuthForm
                callbackURL={callbackURL}
                classNames={classNames?.form}
                isSubmitting={isSubmitting}
                otpSeparators={otpSeparators as 0 | 1 | 2}
                redirectTo={redirectTo}
                setIsSubmitting={setIsSubmitting}
                view={view}
            />

            {magicLink &&
                ((credentials && ["EMAIL_OTP", "FORGOT_PASSWORD", "MAGIC_LINK", "SIGN_IN", "SIGN_UP"].includes(view)) ||
                    (emailOTP && view === "EMAIL_OTP")) && (
                    <MagicLinkButton classNames={classNames} isSubmitting={isSubmitting} redirectTo={redirectTo} view={view} />
                )}

            {emailOTP &&
                ((credentials && ["EMAIL_OTP", "FORGOT_PASSWORD", "MAGIC_LINK", "SIGN_IN", "SIGN_UP"].includes(view)) ||
                    (magicLink && ["MAGIC_LINK", "SIGN_IN"].includes(view))) && (
                    <EmailOTPButton classNames={classNames} isSubmitting={isSubmitting} redirectTo={redirectTo} view={view} />
                )}
        </div>
    );
};

interface SocialSectionProperties {
    callbackURL?: string;
    classNames?: AuthCardClassNames;
    findProvider: (id: string) => Provider | undefined;
    genericOAuth?: GenericOAuthOptions;
    isSubmitting: boolean;
    lastUsedProvider?: string;
    organizationSso?: boolean;
    passkey?: boolean;
    redirectTo?: string;
    setIsSubmitting: (isSubmitting: boolean) => void;
    social?: { providers?: string[] };
    socialLayout: "horizontal" | "grid" | "vertical";
    view: AuthView;
}

const SocialSection: FC<SocialSectionProperties> = ({
    callbackURL,
    classNames,
    findProvider,
    genericOAuth,
    isSubmitting,
    lastUsedProvider,
    organizationSso,
    passkey,
    redirectTo,
    setIsSubmitting,
    social,
    socialLayout,
    view,
}) => {
    if (view === "RESET_PASSWORD" || !(social?.providers?.length || genericOAuth?.providers?.length || (view === "SIGN_IN" && (passkey || organizationSso)))) {
        return null;
    }

    // Order social providers based on last used provider
    const orderedSocialProviders = social?.providers ? [...social.providers] : [];

    if (lastUsedProvider && orderedSocialProviders.includes(lastUsedProvider)) {
        // Move the last used provider to the front
        const lastUsedIndex = orderedSocialProviders.indexOf(lastUsedProvider);

        orderedSocialProviders.splice(lastUsedIndex, 1);
        orderedSocialProviders.unshift(lastUsedProvider);
    }

    // Order generic OAuth providers based on last used provider
    const orderedGenericProviders = genericOAuth?.providers ? [...genericOAuth.providers] : [];

    if (lastUsedProvider && orderedGenericProviders.some((p) => p.provider === lastUsedProvider)) {
        // Move the last used provider to the front
        const lastUsedIndex = orderedGenericProviders.findIndex((p) => p.provider === lastUsedProvider);
        const lastUsedGenericProvider = orderedGenericProviders[lastUsedIndex];

        if (lastUsedGenericProvider !== undefined) {
            orderedGenericProviders.splice(lastUsedIndex, 1);
            orderedGenericProviders.unshift(lastUsedGenericProvider);
        }
    }

    return (
        <div className="grid gap-3">
            {orderedSocialProviders.length + orderedGenericProviders.length > 0 && (
                <div
                    className={cn(
                        "flex w-full items-center justify-between gap-3",
                        socialLayout === "horizontal" && "flex-wrap",
                        socialLayout === "vertical" && "flex-col",
                        socialLayout === "grid" && "grid grid-cols-2",
                    )}
                >
                    {orderedSocialProviders.map((provider) => {
                        const providerConfig = findProvider(provider);

                        if (!providerConfig) {
                            return undefined;
                        }

                        return (
                            <ProviderButton
                                callbackURL={callbackURL}
                                classNames={classNames}
                                isSubmitting={isSubmitting}
                                key={provider}
                                provider={providerConfig}
                                redirectTo={redirectTo}
                                setIsSubmitting={setIsSubmitting}
                                socialLayout={socialLayout}
                            />
                        );
                    })}

                    {orderedGenericProviders.map((provider) => (
                        <ProviderButton
                            callbackURL={callbackURL}
                            classNames={classNames}
                            isSubmitting={isSubmitting}
                            key={provider.provider}
                            other
                            provider={provider}
                            redirectTo={redirectTo}
                            setIsSubmitting={setIsSubmitting}
                            socialLayout={socialLayout}
                        />
                    ))}
                </div>
            )}

            {passkey && ["EMAIL_OTP", "FORGOT_PASSWORD", "MAGIC_LINK", "RECOVER_ACCOUNT", "SIGN_IN", "TWO_FACTOR"].includes(view) && (
                <PasskeyButton classNames={classNames} isSubmitting={isSubmitting} redirectTo={redirectTo} setIsSubmitting={setIsSubmitting} />
            )}

            {organizationSso && view === "SIGN_IN" && <SsoButton classNames={classNames} isSubmitting={isSubmitting} redirectTo={redirectTo} />}
        </div>
    );
};

// Internal component for the separator
interface SeparatorSectionProperties {
    classNames?: AuthCardClassNames;
    label: string;
}

const SeparatorSection: FC<SeparatorSectionProperties> = ({ classNames, label }) => (
    <div className={cn("flex items-center gap-3", classNames?.continueWith)}>
        <Separator className={cn("w-auto! grow", classNames?.separator)} />
        <span className="text-muted-foreground shrink-0 text-base">{label}</span>
        <Separator className={cn("w-auto! grow", classNames?.separator)} />
    </div>
);

export interface AuthCardClassNames {
    base?: string;
    card?: string;
    cardContent?: string;
    cardDescription?: string;
    cardFooter?: string;
    cardHeader?: string;
    cardTitle?: string;
    content?: string;
    continueWith?: string;
    description?: string;
    footer?: string;
    footerLink?: string;
    form?: AuthFormClassNames;
    header?: string;
    separator?: string;
    title?: string;
}

export interface AuthCardProperties {
    callbackURL?: string;
    cardHeader?: ReactNode;
    className?: string;
    classNames?: AuthCardClassNames;

    /**
     * @default 0
     */
    otpSeparators?: 0 | 1 | 2;
    redirectTo?: string;

    /**
     * @default "auto"
     */
    socialLayout?: "auto" | "horizontal" | "grid" | "vertical";
    view?: AuthView;
}

const NOTICE_LINK = "focus-visible:ring-ring rounded-xs underline underline-offset-4 outline-none focus-visible:ring-2";

// Views that offer "sign up" as the alternative action in the footer.
const SIGN_IN_LIKE_VIEWS = new Set(["EMAIL_OTP", "MAGIC_LINK", "SIGN_IN"]);

const AuthCard: FC<AuthCardProperties> = ({
    callbackURL,
    cardHeader,
    className,
    classNames: customClassNames,
    otpSeparators = 0,
    redirectTo,
    socialLayout = "auto",
    view = "SIGN_IN",
}) => {
    const { t } = useLingui();
    const classNames: AuthCardClassNames = { ...customClassNames, form: { ...AUTH_FORM, ...customClassNames?.form } };
    const isHydrated = useIsHydrated();
    const { lastSignIn } = useLastSignInMethod();

    const { basePath, credentials, emailOTP, genericOAuth, magicLink, oneTap, signUp, viewPaths } = useAuth();
    // Which providers and whether passkeys exist is the backend's configuration, not a prop.
    const { findProvider, organizationSso, passkey, socialProviders } = useSignInMethods();
    const social = socialProviders.length > 0 ? { providers: socialProviders } : undefined;
    // Sign-up is offered only when registration is open or the URL carries an invitation (`?invite=`).
    const { canSignUp, inviteOnly } = useInviteOnly();
    // Without an invitation the sign-up view explains that; until the backend has answered it shows nothing.
    let signUpState: "closed" | "open" | "pending" = "open";

    if (view === "SIGN_UP" && !canSignUp) {
        signUpState = inviteOnly === undefined ? "pending" : "closed";
    }

    // Determine social layout
    const autoSocialLayout = credentials && social?.providers && social.providers.length > 2 ? "horizontal" : "vertical";
    const finalSocialLayout = socialLayout === "auto" ? autoSocialLayout : socialLayout;

    const [isSubmitting, setIsSubmitting] = useState(false);

    // Determine if social sign-in should be prioritized based on last sign-in method
    const shouldPrioritizeSocial =
        (SIGN_IN_LIKE_VIEWS.has(view) || view === "SIGN_UP") &&
        lastSignIn?.method === "social" &&
        (social?.providers?.length || genericOAuth?.providers?.length || (view === "SIGN_IN" && passkey));

    const handleHistoryBack = () => {
        globalThis.history.back();
    };

    useEffect(() => {
        const handlePageHide = () => {
            setIsSubmitting(false);
        };

        window.addEventListener("pagehide", handlePageHide);

        return () => {
            setIsSubmitting(false);
            window.removeEventListener("pagehide", handlePageHide);
        };
    }, []);

    if (view === "CALLBACK") {
        return <AuthCallback redirectTo={redirectTo} />;
    }

    if (view === "SIGN_OUT") {
        return <SignOut />;
    }

    if (view === "ACCEPT_INVITATION") {
        return <AcceptInvitationCard className={className} classNames={classNames} />;
    }

    const getCardContent = (): { description?: string; title: string } => {
        switch (view) {
            case "EMAIL_OTP": {
                return {
                    description: t`Enter your email to receive a code`,
                    title: t`Email code`,
                };
            }
            case "FORGOT_PASSWORD": {
                return {
                    description: t`Enter your email to reset your password`,
                    title: t`Forgot password?`,
                };
            }
            case "MAGIC_LINK": {
                return {
                    description: t`Enter your email to receive a magic link`,
                    title: t`Magic link`,
                };
            }
            case "RECOVER_ACCOUNT": {
                return {
                    description: t`Please enter a backup code to access your account`,
                    title: t`Recover account`,
                };
            }
            case "RESET_PASSWORD": {
                return {
                    description: t`Enter your new password below`,
                    title: t`Reset password`,
                };
            }
            case "SIGN_IN": {
                return {
                    title: t`Sign in`,
                };
            }
            case "SIGN_UP": {
                if (signUpState === "closed") {
                    return {
                        description: t`Registration is by invitation only. Open the link from your invitation, or sign in if you already have an account.`,
                        title: t`Sign-up needs an invitation`,
                    };
                }

                return {
                    title: t`Create account`,
                };
            }
            case "TWO_FACTOR": {
                return {
                    description: t`Please enter your one-time password to continue`,
                    title: t`Two-factor authentication`,
                };
            }
            default: {
                return {
                    description: t`Please authenticate to continue`,
                    title: t`Authentication`,
                };
            }
        }
    };

    const { description, title } = getCardContent();

    const authFormProperties = {
        callbackURL,
        classNames,
        credentials: !!credentials,
        emailOTP: !!emailOTP,
        isSubmitting,
        magicLink: !!magicLink,
        otpSeparators,
        redirectTo,
        setIsSubmitting,
        view,
    };

    const socialProperties = {
        callbackURL,
        classNames,
        findProvider,
        genericOAuth,
        isSubmitting,
        lastUsedProvider: lastSignIn?.method === "social" ? lastSignIn.socialProvider : undefined,
        organizationSso,
        passkey: !!passkey,
        redirectTo,
        setIsSubmitting,
        social,
        socialLayout: finalSocialLayout,
        view,
    };

    // Determine if we should show separator
    const shouldShowSeparator =
        view !== "RESET_PASSWORD" &&
        (credentials || magicLink || emailOTP) &&
        Boolean(social?.providers?.length || genericOAuth?.providers?.length || (view === "SIGN_IN" && (passkey || organizationSso)));

    const passwordLabel = shouldPrioritizeSocial ? t`or with a password` : t`or without a password`;
    const formSection = <AuthFormSection {...authFormProperties} />;
    const socialSection = <SocialSection {...socialProperties} />;
    // The account the visitor has, or does not have yet: under the heading, so someone on the wrong page sees it first.
    const isSignInLike = SIGN_IN_LIKE_VIEWS.has(view);
    const offersOtherView = credentials && signUp && (isSignInLike ? canSignUp : view === "SIGN_UP");

    return (
        <div className={cn("w-full", className, classNames?.base)}>
            <div className={cn("grid gap-4", classNames?.header)}>
                {cardHeader || (
                    <>
                        <h1 className={cn(AUTH_TITLE, classNames?.title)}>{title}</h1>
                        {description && <p className={cn("text-muted-foreground max-w-[46ch] text-lg text-pretty", classNames?.description)}>{description}</p>}
                    </>
                )}
                {offersOtherView && (
                    <p className={cn("text-muted-foreground flex flex-wrap items-center gap-x-2 text-base", classNames?.footer)}>
                        {isSignInLike ? t`Don't have an account?` : t`Already have an account?`}
                        <Link
                            className={cn(
                                "text-foreground focus-visible:ring-ring rounded-xs font-medium underline underline-offset-4 outline-none focus-visible:ring-2",
                                classNames?.footerLink,
                            )}
                            to={`${basePath}/${viewPaths[isSignInLike ? "SIGN_UP" : "SIGN_IN"]}${isHydrated ? globalThis.location.search : ""}`}
                        >
                            {isSignInLike ? t`Sign up` : t`Sign in`}
                        </Link>
                    </p>
                )}
            </div>

            {signUpState === "open" && (
                <div className={cn("mt-7 grid gap-5", classNames?.content)}>
                    <LastSignInMessage className="empty:hidden" />

                    {oneTap && ["EMAIL_OTP", "MAGIC_LINK", "SIGN_IN", "SIGN_UP"].includes(view) && <OneTap redirectTo={redirectTo} />}

                    {shouldPrioritizeSocial ? socialSection : formSection}
                    {shouldShowSeparator ? (
                        <div className="grid gap-5">
                            <SeparatorSection
                                classNames={classNames}
                                // A code asked for after the password is not the place to say that one can do without.
                                label={view === "RECOVER_ACCOUNT" || view === "TWO_FACTOR" ? t`or sign in another way` : passwordLabel}
                            />
                            {shouldPrioritizeSocial ? formSection : socialSection}
                        </div>
                    ) : (
                        !shouldPrioritizeSocial && socialSection
                    )}

                    {/* On the sign-in views too: a provider, a link or a code can create the account there. */}
                    {(isSignInLike || view === "SIGN_UP") && (
                        <p className="text-muted-foreground text-sm text-pretty">
                            <Trans>
                                By continuing you accept the{" "}
                                <Link className={NOTICE_LINK} to="/agb">
                                    terms
                                </Link>
                                . The{" "}
                                <Link className={NOTICE_LINK} to="/datenschutz">
                                    privacy policy
                                </Link>{" "}
                                says how we use your data.
                            </Trans>
                        </p>
                    )}
                </div>
            )}

            {credentials && signUp && !isSignInLike && view !== "SIGN_UP" && (
                <Button className={cn("mt-6 h-11 gap-2 px-0 text-base", classNames?.footerLink)} onClick={handleHistoryBack} variant="link">
                    <ArrowLeftIcon aria-hidden="true" />
                    {t`Go back`}
                </Button>
            )}
        </div>
    );
};

export default AuthCard;
