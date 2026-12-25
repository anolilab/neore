import type { ComponentProps, FC, ReactNode } from "react";

import { LinkButton } from "@/components/link-button";
import useInviteOnly from "@/features/auth/hooks/use-invite-only";

import useLandingSession from "../landing-chat/use-landing-session";

interface AccountButtonProps {
    children: ReactNode;
    className?: string;
    /** The page of the app it opens. It needs an account, so a visitor signs up on the way and arrives there afterwards. */
    to: string;
    variant?: ComponentProps<typeof LinkButton>["variant"];
}

const AccountButton: FC<AccountButtonProps> = ({ children, className, to, variant }) => {
    const { isSignedIn } = useLandingSession();
    const { signUpHref } = useInviteOnly();
    // An invitation in the address is already part of the sign-up link.
    const signIn = `${signUpHref}${signUpHref.includes("?") ? "&" : "?"}redirectTo=${encodeURIComponent(to)}`;

    return (
        <LinkButton className={className} size="xl" to={isSignedIn ? to : signIn} variant={variant}>
            {children}
        </LinkButton>
    );
};

export default AccountButton;
