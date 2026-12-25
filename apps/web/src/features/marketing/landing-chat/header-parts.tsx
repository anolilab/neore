import { useLingui } from "@lingui/react/macro";
import cn from "@neore/ui/utils/cn";
import { Link } from "@tanstack/react-router";
import type { FC } from "react";

import Neore from "@/assets/logo/neore.svg?react";
import { LinkButton } from "@/components/link-button";

import focusSection from "./focus-section";
import useLandingSession from "./use-landing-session";

export const NAV_LINK = "rounded-md px-3 py-2.5 text-base hover:bg-muted focus-visible:ring-ring outline-none focus-visible:ring-2";

/** The mark and the name, to the top of the main page. */
export const HomeLink: FC<{ className?: string }> = ({ className }) => {
    const { t } = useLingui();

    return (
        <Link
            aria-label={t`Neore, to the main page`}
            className={cn("focus-visible:ring-ring flex h-11 w-fit items-center gap-2.5 rounded-md outline-none focus-visible:ring-2", className)}
            hash="hero"
            onClick={() => focusSection("hero")}
            to="/"
        >
            <Neore aria-hidden="true" className="h-5 w-auto shrink-0 fill-current [&_path]:fill-current" />
            <span className="text-xl font-semibold tracking-[-0.03em]" translate="no">
                Neore
            </span>
        </Link>
    );
};

export const LoginButton: FC<{ className?: string }> = ({ className }) => {
    const { t } = useLingui();
    const { showLogin } = useLandingSession();

    return (
        showLogin && (
            <LinkButton className={className} size="xl" to="/auth/sign-in" variant="ghost">
                {t`Login`}
            </LinkButton>
        )
    );
};

export const StartButton: FC<{ className?: string }> = ({ className }) => {
    const { t } = useLingui();
    const { isSignedIn } = useLandingSession();

    return (
        <LinkButton className={className} size="xl" to="/chat" variant="outline">
            {isSignedIn ? t`Go to chat` : t`Try it free`}
        </LinkButton>
    );
};
