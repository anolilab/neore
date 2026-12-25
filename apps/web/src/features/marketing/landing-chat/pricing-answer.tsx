import { useLingui } from "@lingui/react/macro";
import { Button, buttonVariants } from "@neore/ui/components/button";
import useIsHydrated from "@neore/ui/hooks/use-hydrated";
import cn from "@neore/ui/utils/cn";
import { Link } from "@tanstack/react-router";
import type { FC } from "react";

import { LinkButton } from "@/components/link-button";
import useInviteOnly from "@/features/auth/hooks/use-invite-only";
import useIsAnonymous from "@/features/auth/hooks/use-is-anonymous";
import useCheckout from "@/features/billing/hooks/use-checkout";

import { TEXT_LINK } from "../components/public-page";
import Answer from "./answer";
import { SALES_HREF } from "./site-links";

/** The button of a paid plan: sign up, sign in once registration is known to be by invitation, or upgrade when signed in. */
export const PaidPlanButton: FC<{ plan: "pro" | "team"; signUpLabel: string }> = ({ plan, signUpLabel }) => {
    const { t } = useLingui();
    const { canSignUp, inviteOnly, signUpHref } = useInviteOnly();
    // Registration is open unless the backend says otherwise, so the page arrives with the button most people need.
    const offersSignUp = canSignUp || inviteOnly === undefined;
    const { isAnonymous, isSessionUnknown, user } = useIsAnonymous();
    // The signed-in state is not known until after hydration, so the server renders the signed-out button.
    const isHydrated = useIsHydrated();
    const { isPending, startCheckout } = useCheckout();
    const variant = plan === "pro" ? "default" : "outline";

    // A failed session read keeps the button unclickable rather than send a signed-in person to sign-up.
    if (isHydrated && ((user && !isAnonymous) || isSessionUnknown)) {
        return (
            <Button
                disabled={isPending || isSessionUnknown}
                onClick={() => {
                    void startCheckout(plan);
                }}
                size="xl"
                variant={variant}
            >
                {plan === "pro" ? t`Upgrade to Pro` : t`Upgrade to Team`}
            </Button>
        );
    }

    return (
        <LinkButton size="xl" to={canSignUp || !offersSignUp ? signUpHref : "/auth/sign-up"} variant={variant}>
            {offersSignUp ? signUpLabel : t`Sign in`}
        </LinkButton>
    );
};

const PricingAnswer: FC = () => {
    const { t } = useLingui();
    const plans = [
        {
            action: (
                <LinkButton size="xl" to="/chat" variant="outline">
                    {t`Get started`}
                </LinkButton>
            ),
            features: [t`20 messages a day`, t`Fast, low-cost models`, t`Images and video, with small daily limits`],
            name: t`Free`,
            price: "$0",
            unit: "",
        },
        {
            action: <PaidPlanButton plan="pro" signUpLabel={t`Sign up for Pro`} />,
            features: [t`1,000 messages a day`, t`Every model and tool`, t`Deep research and higher limits`],
            name: t`Pro`,
            price: "$20",
            unit: t`a month`,
        },
        {
            action: <PaidPlanButton plan="team" signUpLabel={t`Sign up for Team`} />,
            features: [t`Everything in Pro`, t`Shared chats and team management`, t`Usage analytics and SSO`],
            name: t`Team`,
            price: "$30",
            unit: t`a seat, a month`,
        },
        {
            action: (
                <a className={cn(buttonVariants({ size: "xl", variant: "outline" }))} href={SALES_HREF}>
                    {t`Contact sales`}
                </a>
            ),
            features: [t`Everything in Team`, t`Dedicated support and an SLA`, t`On-premise option`],
            name: t`Enterprise`,
            price: t`Let’s talk`,
            unit: "",
        },
    ];

    return (
        <Answer id="pricing" question={t`What does it cost?`} reply={<p>{t`Nothing to start, and no credit card. Pro is $20 a month for every model.`}</p>}>
            <ul className="divide-border border-border divide-y border-y">
                {plans.map(({ action, features, name, price, unit }) => (
                    <li
                        className="grid items-center gap-x-8 gap-y-4 py-6 sm:grid-cols-[minmax(0,1fr)_auto] lg:grid-cols-[8rem_12rem_minmax(0,1fr)_11rem]"
                        key={name}
                    >
                        <h3 className="text-xl font-semibold tracking-[-0.02em]">{name}</h3>
                        <p className="flex flex-wrap items-baseline gap-x-2 max-sm:row-start-2">
                            <span className="text-4xl font-semibold tracking-[-0.04em] whitespace-nowrap tabular-nums">{price}</span>
                            {unit && <span className="text-muted-foreground">{unit}</span>}
                        </p>
                        <ul className="text-muted-foreground leading-relaxed">
                            {features.map((feature) => (
                                <li key={feature}>{feature}</li>
                            ))}
                        </ul>
                        <div className="grid">{action}</div>
                    </li>
                ))}
            </ul>
            <p className="mt-6 text-lg">
                <Link className={TEXT_LINK} to="/pricing">
                    {t`See what fits in a day`}
                </Link>
            </p>
        </Answer>
    );
};

export default PricingAnswer;
