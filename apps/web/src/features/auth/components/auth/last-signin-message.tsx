"use client";

import { useLingui } from "@lingui/react/macro";
import { Badge } from "@neore/ui/components/badge";
import cn from "@neore/ui/utils/cn";
import { ClockIcon, EnvelopeIcon, UserIcon, UsersIcon } from "@phosphor-icons/react";
import type { FC } from "react";

import type { SignInMethod } from "@/features/auth/hooks/use-last-signin-method";
import useLastSignInMethod from "@/features/auth/hooks/use-last-signin-method";
import { Private } from "@/features/hiding/components/private";

interface LastSignInMessageProperties {
    className?: string;
    classNames?: {
        badge?: string;
        container?: string;
        icon?: string;
        text?: string;
    };
}

const MethodIcon = ({ className, method }: { className?: string; method: SignInMethod }) => {
    switch (method) {
        case "anonymous":
        case "username": {
            return <UserIcon className={className} />;
        }
        case "email": {
            return <EnvelopeIcon className={className} />;
        }
        case "social": {
            return <UsersIcon className={className} />;
        }
        default: {
            return <ClockIcon className={className} />;
        }
    }
};

const LastSignInMessage: FC<LastSignInMessageProperties> = ({ className, classNames }) => {
    const { isHydrated, lastSignIn } = useLastSignInMethod();
    const { t } = useLingui();

    if (!isHydrated || !lastSignIn) {
        return undefined;
    }

    // Don't show message for anonymous/guest sign-ins
    if (lastSignIn.method === "anonymous") {
        return undefined;
    }

    const methodLabels: Record<Exclude<SignInMethod, "anonymous">, string> = { email: t`Email`, social: t`Social`, username: t`Username` };

    return (
        <div className={cn("flex items-center gap-2", className, classNames?.container)}>
            <div className={cn("text-muted-foreground text-xs", classNames?.text)}>
                {t`You signed in with`}
                <Badge className={cn("mx-2", classNames?.badge)} variant="secondary">
                    {lastSignIn.email ? (
                        <span className="ml-1 font-medium">
                            <Private label={t`Email Address`}>{lastSignIn.email}</Private>
                        </span>
                    ) : (
                        <>
                            <MethodIcon className={cn("mr-1 h-3 w-3", classNames?.icon)} method={lastSignIn.method} />
                            {lastSignIn.socialProvider ?? methodLabels[lastSignIn.method]}
                        </>
                    )}
                </Badge>
                {t`the last time`}
            </div>
        </div>
    );
};

export default LastSignInMessage;
