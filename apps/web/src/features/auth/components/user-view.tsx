"use client";

import { useLingui } from "@lingui/react/macro";
import { Avatar, AvatarFallback, AvatarImage } from "@neore/ui/components/avatar";
import { Skeleton } from "@neore/ui/components/skeleton";
import cn from "@neore/ui/utils/cn";

import type { Profile } from "@/features/auth/types/data-structure-types";
import { Private } from "@/features/hiding/components/private";
import { useStandIn } from "@/features/hiding/lib/hiding";
import { useHidesPersonalInfo } from "@/features/hiding/lib/use-hides-personal-info";
import { useUserPreferences } from "@/features/layout/hooks/use-ui-state";

import AnonymousUserIndicator from "./anonymous/anonymous-user-indicator";

export interface UserViewProperties {
    className?: string;
    /** Somebody else than the signed-in person: while the screen is shared only their address is covered, so one can tell whom a row is about. */
    isOther?: boolean;
    isPending?: boolean;
    size?: "sm" | "default" | "lg" | null;
    user?: Profile | null;
}

/**
 * Displays user information with avatar and details in a compact view
 *
 * Renders a user's profile information with appropriate fallbacks:
 * - Shows avatar alongside user name and email when available
 * - Shows loading skeletons when isPending is true
 * - Falls back to generic "User" text when neither name nor email is available
 * - Shows neither avatar, name nor email while personal information is hidden. Of somebody else it covers the address alone.
 */
const UserView = ({ className, isOther = false, isPending, size, user }: UserViewProperties) => {
    const { t } = useLingui();
    const { hidePersonalInfo } = useUserPreferences();
    const isHidingPerson = useHidesPersonalInfo();
    const standIn = useStandIn();
    const hidesPersonalInfo = isOther ? hidePersonalInfo : isHidingPerson;
    const address = standIn(user?.email, t`Hidden email address`);

    const getUserDisplayName = () => {
        if (hidesPersonalInfo) {
            return t`User`;
        }

        return (
            user?.displayUsername ||
            user?.username ||
            user?.displayName ||
            user?.firstName ||
            user?.name ||
            user?.fullName ||
            (user?.email && address) ||
            t`User`
        );
    };

    return (
        <div className={cn("flex items-center gap-2", className)}>
            <Avatar className="h-8 w-8">
                {!hidesPersonalInfo && user?.image && <AvatarImage alt={user?.name || t`User`} src={user.image} />}
                <AvatarFallback name={hidesPersonalInfo ? undefined : user?.name || standIn(user?.email, undefined) || undefined} />
            </Avatar>
            <div className={cn("grid flex-1 text-left leading-tight")}>
                {isPending ? (
                    <>
                        <Skeleton className={cn("max-w-full", size === "lg" ? "h-4.5 w-32" : "h-3.5 w-24")} />
                        {size !== "sm" && <Skeleton className={cn("mt-1.5 max-w-full", size === "lg" ? "h-3.5 w-40" : "h-3 w-32")} />}
                    </>
                ) : (
                    <>
                        <span className={cn("truncate font-semibold", size === "lg" ? "text-base" : "text-sm")}>{getUserDisplayName()}</span>
                        {!hidesPersonalInfo && !user?.isAnonymous && size !== "sm" && (user?.name || user?.username) && (
                            <span className={cn("text-muted-foreground truncate", size === "lg" ? "text-sm" : "text-xs")}>
                                <Private label={t`Email address`}>{user?.email}</Private>
                            </span>
                        )}
                        {user?.isAnonymous && size !== "sm" && <AnonymousUserIndicator size="sm" />}
                    </>
                )}
            </div>
        </div>
    );
};

export default UserView;
