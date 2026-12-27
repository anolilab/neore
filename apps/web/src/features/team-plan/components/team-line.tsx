import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import cn from "@neore/ui/utils/cn";
import { useId } from "react";

import useCheckout from "@/features/billing/hooks/use-checkout";

import { useTeamPlan } from "../hooks/use-team-plan";

export interface TeamLineProperties {
    /** The button's name: the outcome, "Get Team" or "Get Team again". */
    actionLabel: string;
    className?: string;
    description: string;
    title: string;
}

/**
 * The one grey line that says what Team adds or what has stopped, with one button that starts the Team checkout for the organization shown (`startCheckout("team")`
 * buys for the active organization, and only its owner may). Anyone else who sees the line is told to ask an owner and gets no button. It is a notice, not an alert:
 * nothing here is urgent, and nothing is read out when it appears.
 */
const TeamLine = ({ actionLabel, className, description, title }: TeamLineProperties) => {
    const { t } = useLingui();
    const titleId = useId();
    const { isKnown, isOwner, organizationName } = useTeamPlan();
    const { isPending, startCheckout } = useCheckout();

    return (
        <div
            aria-labelledby={titleId}
            className={cn("bg-muted border-border flex flex-wrap items-center gap-x-4 gap-y-3 rounded-xl border p-3.5", className)}
            data-slot="team-line"
            role="group"
        >
            <div className="min-w-56 flex-1 space-y-0.5">
                <p className="text-sm font-semibold" id={titleId}>
                    {title}
                </p>
                <p className="text-muted-foreground text-xs leading-normal text-pretty">{description}</p>
                {/* Somebody can own several organizations, and the checkout buys for the active one. */}
                {isOwner && organizationName !== undefined && (
                    <p className="text-muted-foreground text-xs leading-normal text-pretty">{t`This is for ${organizationName}.`}</p>
                )}
                {isKnown && !isOwner && (
                    <p className="text-muted-foreground text-xs leading-normal text-pretty">{t`Ask an owner of the organization to get Team.`}</p>
                )}
            </div>
            {isOwner && (
                <Button
                    disabled={isPending}
                    onClick={() => {
                        void startCheckout("team");
                    }}
                    size="sm"
                >
                    {actionLabel}
                </Button>
            )}
        </div>
    );
};

export default TeamLine;
