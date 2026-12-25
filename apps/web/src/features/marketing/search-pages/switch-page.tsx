import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import cn from "@neore/ui/utils/cn";
import { Link } from "@tanstack/react-router";
import type { FC } from "react";

import AccountButton from "../components/account-button";
import PublicPage, { HEADING, SECTION, SMALL_HEADING, TEXT_LINK } from "../components/public-page";
import type { Question } from "../components/questions";
import Questions from "../components/questions";
import { COLUMN } from "../landing-chat/column";

export const SWITCH_QUESTIONS: ReadonlyArray<Question> = [
    {
        answer: msg`The title of every chat, and its messages in order, as you last saw them, with their dates where the export has them.`,
        question: msg`What comes along?`,
    },
    {
        answer: msg`Files and pictures from the old chats, earlier versions of answers you edited or asked for again, shared links, and which model wrote an answer. Keep your export if you need them.`,
        question: msg`What stays behind?`,
    },
    {
        answer: msg`Yes. ChatGPT’s own models are here too, beside Claude, Gemini and many more. You pick one for each chat.`,
        question: msg`Can I still use ChatGPT’s models?`,
    },
    {
        answer: msg`Yes. Ask your old assistant what it remembers, paste its answer, and choose the facts to keep. Memory is off until you turn it on.`,
        question: msg`Can it know what ChatGPT knows about me?`,
    },
    {
        answer: msg`No. The import changes nothing at ChatGPT, so you can use both for as long as you like.`,
        question: msg`Do I have to close my old account first?`,
    },
    {
        answer: msg`Nothing. The import is in the free plan, which has 20 messages a day. Pro has 1,000 and every model, for $20 a month.`,
        question: msg`What does it cost?`,
    },
];

/** For someone who looks for another assistant and does not want to begin at zero. */
const SwitchPage: FC = () => {
    const { t } = useLingui();
    const steps = [
        { detail: t`In ChatGPT: Settings, Data controls, Export data. The email brings a link to the file.`, name: t`Ask ChatGPT for your export` },
        { detail: t`The .zip as it is. It is read in your browser first, and nothing is sent until you say so.`, name: t`Give Neore the file` },
        {
            detail: t`You see how many chats were found, and the first ten. You can close the window while the import runs.`,
            name: t`Look it over, then import`,
        },
    ];
    const chats = [
        { messages: 24, title: t`Opening hours for spring` },
        { messages: 51, title: t`Sourdough with less salt` },
        { messages: 9, title: t`Letter to the landlord` },
        { messages: 38, title: t`Names for the new shop` },
    ];
    const gains = [
        { detail: t`Ask Claude one day and Gemini the next, in the same list of chats.`, name: t`Every maker’s models`, to: "/models" },
        { detail: t`Put one question to up to six models, and see who disagrees.`, name: t`Answers side by side`, to: "/compare" },
        { detail: t`Give a task a time, and find the result in the morning.`, name: t`Work while you sleep`, to: "/use-cases/routines" },
    ];

    return (
        <PublicPage
            ground="switch"
            lead={<p>{t`Your old conversations open in Neore, and you go on with any model, not one maker’s.`}</p>}
            title={t`Leave ChatGPT. Take your chats with you.`}
            titleSize="long"
        >
            <section aria-label={t`How to switch`} className={cn(COLUMN, "grid items-start gap-x-24 gap-y-10 pt-10 md:pt-14 lg:grid-cols-2")}>
                <ol className="border-border border-t max-lg:order-1">
                    {steps.map(({ detail, name }) => (
                        <li className="border-border border-b py-5" key={name}>
                            <h2 className={SMALL_HEADING}>{name}</h2>
                            <p className="text-muted-foreground mt-1 max-w-[52ch] text-pretty">{detail}</p>
                        </li>
                    ))}
                </ol>
                <div className="border-border bg-card relative rounded-xl border p-5 sm:p-6 lg:-mt-40">
                    <p className={SMALL_HEADING}>{t`312 conversations from ChatGPT`}</p>
                    <ul className="divide-border border-border mt-4 divide-y border-y">
                        {chats.map(({ messages, title }) => (
                            <li className="flex flex-wrap justify-between gap-x-4 py-3" key={title}>
                                {title}
                                <span className="text-muted-foreground tabular-nums">{t`${messages} messages`}</span>
                            </li>
                        ))}
                    </ul>
                    <AccountButton className="mt-5 w-full" to="/dashboard/settings/privacy">
                        {t`Bring my chats`}
                    </AccountButton>
                    <p className="text-muted-foreground mt-4 text-pretty">{t`An example. Exports from Claude and Gemini work the same way.`}</p>
                </div>
            </section>
            <section aria-labelledby="switch-gains" className={SECTION}>
                <h2 className={HEADING} id="switch-gains">
                    {t`What you get for it`}
                </h2>
                <ul className="mt-9 grid gap-x-12 gap-y-9 md:grid-cols-3">
                    {gains.map(({ detail, name, to }) => (
                        <li className="border-border border-t pt-5" key={to}>
                            <h3 className={SMALL_HEADING}>
                                <Link className={TEXT_LINK} to={to}>
                                    {name}
                                </Link>
                            </h3>
                            <p className="mt-2 max-w-[40ch] text-lg text-pretty">{detail}</p>
                        </li>
                    ))}
                </ul>
                <p className="mt-9 text-lg">
                    <Link className={TEXT_LINK} params={{ _splat: "chat-import" }} to="/docs/$">
                        {t`Read how the import works`}
                    </Link>
                </p>
            </section>
            <Questions questions={SWITCH_QUESTIONS} />
        </PublicPage>
    );
};

export default SwitchPage;
