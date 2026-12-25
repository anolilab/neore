import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import cn from "@neore/ui/utils/cn";
import type { FC } from "react";

import AccountButton from "../components/account-button";
import PublicPage, { TEXT_LINK } from "../components/public-page";
import type { Question } from "../components/questions";
import Questions from "../components/questions";
import { COLUMN } from "../landing-chat/column";
import { PaidPlanButton } from "../landing-chat/pricing-answer";
import { SALES_HREF } from "../landing-chat/site-links";
import { DAILY_LIMITS } from "./daily-limits";

export const PRICING_QUESTIONS: ReadonlyArray<Question> = [
    {
        answer: msg`The chat says so. The count starts again at midnight UTC, or you can upgrade.`,
        question: msg`What happens when a day is used up?`,
    },
    {
        answer: msg`Fast, low-cost ones, among them small models from OpenAI and Google. Several image models and a few for video are free too.`,
        question: msg`Which models are in the free plan?`,
    },
    {
        answer: msg`Yes. Add a key for OpenRouter, Google, Groq or xAI in the settings, and you pay that company for the models it runs. Each message still counts toward your day.`,
        question: msg`Can I use my own API key?`,
    },
    {
        answer: msg`In the settings, under Billing, “Manage subscription” opens the page where you change or end it. For Team, the owner who subscribed does this.`,
        question: msg`How do I cancel?`,
    },
];

const NUMBER = "text-[clamp(1.25rem,3vw,2.25rem)] leading-tight font-semibold tracking-[-0.04em] tabular-nums";

/** Every plan, counted in what fits in a day. A table, so it can be read across, and quoted. */
const PricingPage: FC = () => {
    const { i18n, t } = useLingui();
    const count = (value: number) => new Intl.NumberFormat(i18n.locale).format(value);
    const { images, messages, music, taskRuns, video } = DAILY_LIMITS;
    const perDay = [
        { limit: messages, name: t`Messages` },
        { limit: images, name: t`Images` },
        { limit: video, name: t`Video clips` },
        { limit: music, name: t`Music clips` },
        { limit: taskRuns, name: t`Task runs` },
    ];
    const rest = [
        { free: t`Fast, low-cost ones`, name: t`Models`, pro: t`Every one`, team: t`Every one` },
        { free: t`One person`, name: t`Who the plan covers`, pro: t`One person`, team: t`Every member of an organization` },
    ];
    const actions = [
        {
            button: (
                <AccountButton to="/chat" variant="outline">
                    {t`Start free`}
                </AccountButton>
            ),
            plan: "free",
        },
        { button: <PaidPlanButton plan="pro" signUpLabel={t`Sign up for Pro`} />, plan: "pro" },
        { button: <PaidPlanButton plan="team" signUpLabel={t`Sign up for Team`} />, plan: "team" },
    ];

    return (
        <PublicPage
            ground="pricing"
            lead={<p>{t`Every plan, counted in what you can make in a day. Free to start, and no credit card.`}</p>}
            title={t`What fits in a day`}
            titleSize="long"
        >
            <section aria-label={t`Plans`} className={cn(COLUMN, "pt-4 md:pt-8")}>
                <table className="[&_tr]:border-border w-full border-collapse text-start align-baseline md:table-fixed [&_td]:py-4 [&_td]:pe-2 [&_td]:align-baseline md:[&_td]:pe-3 [&_td:last-child]:pe-0 [&_th]:py-4 [&_th]:pe-2 [&_th]:text-start [&_th]:align-baseline md:[&_th]:pe-3 [&_tr]:border-t">
                    <caption className="sr-only">{t`What each plan costs and has in a day`}</caption>
                    <thead>
                        <tr className="border-t-0! text-sm md:text-xl">
                            <th className="md:w-[27%]" scope="col">
                                <span className="sr-only">{t`What you get`}</span>
                            </th>
                            <th className="font-semibold" scope="col">{t`Free`}</th>
                            <th className="font-semibold" scope="col">{t`Pro`}</th>
                            <th className="font-semibold" scope="col">{t`Team`}</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr>
                            <th className="text-muted-foreground font-normal max-md:text-sm" scope="row">{t`Price`}</th>
                            <td className={NUMBER}>$0</td>
                            <td>
                                <span className={cn(NUMBER, "block")}>$20</span>
                                <span className="text-muted-foreground max-md:text-sm">{t`a month`}</span>
                            </td>
                            <td>
                                <span className={cn(NUMBER, "block")}>$30</span>
                                <span className="text-muted-foreground max-md:text-sm">{t`a seat, a month`}</span>
                            </td>
                        </tr>
                        {perDay.map(({ limit, name }) => (
                            <tr key={name}>
                                <th className="text-muted-foreground font-normal hyphens-auto max-md:text-sm" scope="row">
                                    {name}
                                </th>
                                <td className={NUMBER}>{count(limit.free)}</td>
                                <td className={NUMBER}>{count(limit.paid)}</td>
                                <td>
                                    <span className={cn(NUMBER, "md:inline-block")}>{count(limit.paid)}</span>{" "}
                                    <span className="text-muted-foreground max-md:text-sm">
                                        {t({ context: "a limit per member of a team", message: "each" })}
                                    </span>
                                </td>
                            </tr>
                        ))}
                        {rest.map(({ free, name, pro, team }) => (
                            <tr className="max-md:text-sm max-md:[&_td]:wrap-anywhere" key={name}>
                                <th className="text-muted-foreground font-normal hyphens-auto" scope="row">
                                    {name}
                                </th>
                                <td>{free}</td>
                                <td>{pro}</td>
                                <td>{team}</td>
                            </tr>
                        ))}
                    </tbody>
                </table>
                {/* The columns of the table on a wide window, one under the other on a phone. */}
                <ul aria-label={t`Choose a plan`} className="border-border grid gap-3 border-t pt-5 md:grid-cols-3 md:ps-[27%]">
                    {actions.map(({ button, plan }) => (
                        <li className="grid md:justify-start" key={plan}>
                            {button}
                        </li>
                    ))}
                </ul>
                <p className="text-muted-foreground mt-6 text-pretty">
                    {t`Each task run also counts as a message. A run that is checked and tried again counts again.`}
                </p>
                <p className="mt-6 text-lg text-pretty">
                    <Trans>
                        A larger company, your own servers or an SLA?{" "}
                        <a className={TEXT_LINK} href={SALES_HREF}>
                            Talk to sales
                        </a>
                    </Trans>
                </p>
            </section>
            <Questions questions={PRICING_QUESTIONS} />
        </PublicPage>
    );
};

export default PricingPage;
