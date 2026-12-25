import { useLingui } from "@lingui/react/macro";
import { Navigate } from "@tanstack/react-router";
import type { FC } from "react";

import { LinkButton } from "@/components/link-button";
import useIsAnonymous from "@/features/auth/hooks/use-is-anonymous";

import { AUTH_TITLE } from "./auth-styles";

/** Where someone who chose to sign out ends up. Not after an account was deleted: that one has no chats left to come back to. */
const SignedOut: FC = () => {
    const { t } = useLingui();
    const { isAnonymous, isSessionUnknown, user } = useIsAnonymous();

    // The address opened again, by a bookmark or the back button, after signing in.
    if (user && !isAnonymous) {
        return <Navigate replace to="/chat" />;
    }

    return (
        <div className="grid gap-4">
            {/* A session that could not be read is unknown, not over: then the page claims nothing. */}
            <h1 className={AUTH_TITLE}>{isSessionUnknown ? t`Sign in` : t`Signed out`}</h1>
            {!isSessionUnknown && (
                <p className="text-muted-foreground max-w-[46ch] text-lg text-pretty">
                    {t`Your unsent drafts are gone from this browser. Your chats are safe in your account.`}
                </p>
            )}
            <div className="mt-3 flex flex-wrap gap-3">
                <LinkButton size="xl" to="/auth/sign-in">
                    {t`Sign in again`}
                </LinkButton>
                <LinkButton size="xl" to="/" variant="outline">
                    {t`Main page`}
                </LinkButton>
            </div>
        </div>
    );
};

export default SignedOut;
