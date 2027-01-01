"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Card, CardContent } from "@neore/ui/components/card";
import cn from "@neore/ui/utils/cn";
import { ArrowRightIcon, ShieldIcon } from "@phosphor-icons/react";
import { useNavigate } from "@tanstack/react-router";
import type { FC } from "react";

import useInviteOnly from "@/features/auth/hooks/use-invite-only";
import useIsAnonymous from "@/features/auth/hooks/use-is-anonymous";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";

interface AnonymousConvertCardProperties {
    classNames?: {
        button?: string;
        card?: string;
        content?: string;
        description?: string;
        header?: string;
        title?: string;
    };
}

const AnonymousConvertCard: FC<AnonymousConvertCardProperties> = ({ classNames }) => {
    const { isAnonymous } = useIsAnonymous();
    const { basePath, viewPaths } = useAuth();
    const navigate = useNavigate({ from: "/chat/$threadId" as "/chat/$threadId" | "/dashboard" });
    const { t } = useLingui();
    // Converting is a sign-up: without an invitation (invite-only) there is nothing to offer.
    const { canSignUp } = useInviteOnly();

    if (!isAnonymous || !canSignUp) {
        return null;
    }

    return (
        <Card className={cn("border-sidebar-accent", classNames?.card)}>
            <CardContent className={cn("p-3", classNames?.content)}>
                <div className="flex items-center gap-2">
                    <ShieldIcon className="text-sidebar-accent h-4 w-4" />
                    <div className="min-w-0 flex-1">
                        <p className={cn("text-foreground text-xs font-medium", classNames?.title)}>{t`Guest account`}</p>
                        <p className={cn("text-sidebar-muted-foreground text-xs", classNames?.description)}>{t`Convert to save your data`}</p>
                    </div>
                    <Button
                        className={cn("h-6 px-2 text-xs", classNames?.button)}
                        onClick={() => navigate({ to: `${basePath}/${viewPaths.CONVERT_ACCOUNT}` })}
                        size="sm"
                        variant="default"
                    >
                        {t`Convert`}
                        <ArrowRightIcon className="ml-1 h-3 w-3" />
                    </Button>
                </div>
            </CardContent>
        </Card>
    );
};

export default AnonymousConvertCard;
