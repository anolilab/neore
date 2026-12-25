import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import cn from "@neore/ui/utils/cn";
import { Link } from "@tanstack/react-router";
import type { FC } from "react";

import AccountButton from "../components/account-button";
import PublicPage, { GROUNDS, HEADING, SECTION, SMALL_HEADING, TEXT_LINK } from "../components/public-page";
import type { Question } from "../components/questions";
import Questions from "../components/questions";
import { COLUMN, PAGE_MARGIN } from "../landing-chat/column";

export const COMPARE_QUESTIONS: ReadonlyArray<Question> = [
    {
        answer: msg`Small models from OpenAI and Google, and open ones such as DeepSeek, Qwen and Llama, are in the free plan. Claude, Grok and the strongest models from OpenAI and Google need Pro, which is $20 a month.`,
        question: msg`Which models can I compare for free?`,
    },
    {
        answer: msg`Yes. Each answer counts as one message, so a question to three models uses three of the day’s messages.`,
        question: msg`Does every answer count?`,
    },
    {
        answer: msg`Yes. Every answer is a chat of its own. Open the one you like in full and go on from there.`,
        question: msg`Can I go on with one of them?`,
    },
    {
        answer: msg`No. One Neore account is enough for all of them. You can add your own API keys if you have some.`,
        question: msg`Do I need an account with every model maker?`,
    },
];

const ON_DARK = "text-white";
const ON_LIGHT = "text-(--brand-ink)";

/** One question, six answers in the spectrum's order. The one that differs is the one to look at. */
const ComparePage: FC = () => {
    const { t } = useLingui();
    const no = t({ context: "a model's short answer", message: "No" });
    const answers = [
        { ground: cn("bg-(--spectrum-violet)", ON_DARK), maker: "Claude", says: no },
        { ground: cn("bg-(--spectrum-blue)", ON_DARK), maker: "ChatGPT", says: no },
        { ground: cn("bg-(--spectrum-cyan)", ON_LIGHT), maker: "Gemini", says: no },
        {
            detail: t`“Clause 14b: after the first year, with four weeks’ notice.” Now you know which page to read again.`,
            ground: cn("bg-(--spectrum-green)", ON_LIGHT),
            maker: "Mistral",
            says: t`Yes, and it says where`,
        },
        { ground: cn("bg-(--spectrum-yellow)", ON_LIGHT), maker: "DeepSeek", says: no },
        { ground: cn("bg-(--spectrum-orange)", ON_LIGHT), maker: "Qwen", says: no },
    ];
    const steps = [
        { detail: t`Open the model list in a new chat, switch it from “Single” to “Parallel”, tick two to six, and confirm.`, name: t`Pick the models` },
        { detail: t`Everyone gets the same words, and the same files. Not every model can read pictures.`, name: t`Ask once` },
        { detail: t`The answers stand side by side. Ask the next question to all of them, or open one in full.`, name: t`Read them together` },
    ];

    return (
        <PublicPage
            action={<AccountButton to="/chat">{t`Compare them`}</AccountButton>}
            ground="compare"
            lead={<p>{t`One answer always sounds sure. Six side by side show you where to look twice.`}</p>}
            title={t`Ask six AI models. See who disagrees.`}
            titleSize="long"
        >
            <section aria-label={t`An example`}>
                <div className={cn(PAGE_MARGIN, GROUNDS.compare)}>
                    <div className={cn(COLUMN, "pb-7")}>
                        <p className="border-border bg-card inline-block rounded-xl border px-4 py-3 text-lg font-medium text-pretty">
                            {t`Is there a clause in this lease that lets the landlord raise the rent early?`}
                        </p>
                    </div>
                </div>
                <ul>
                    {answers.map(({ detail, ground, maker, says }) => (
                        <li
                            className={cn(
                                COLUMN,
                                ground,
                                "grid items-center gap-x-8 py-3 md:grid-cols-[minmax(9rem,15rem)_minmax(0,1fr)]",
                                detail ? "md:py-12" : "md:min-h-15",
                            )}
                            key={maker}
                        >
                            <span className="text-lg font-medium" translate="no">
                                {maker}
                            </span>
                            <div>
                                <p
                                    className={cn(
                                        "font-semibold",
                                        detail ? "text-[clamp(2.25rem,5vw,4.5rem)] leading-none tracking-[-0.05em] text-balance" : "text-xl tracking-[-0.02em]",
                                    )}
                                >
                                    {says}
                                </p>
                                {detail && <p className="mt-3 max-w-[46ch] text-lg text-pretty">{detail}</p>}
                            </div>
                        </li>
                    ))}
                </ul>
                <p className={cn(COLUMN, "text-muted-foreground pt-5")}>{t`An example, written by us. Real answers change with the models you pick.`}</p>
            </section>
            <section aria-labelledby="compare-steps" className={SECTION}>
                <h2 className={HEADING} id="compare-steps">
                    {t`How it works`}
                </h2>
                <ol className="mt-9 grid gap-x-12 gap-y-9 md:grid-cols-3">
                    {steps.map(({ detail, name }) => (
                        <li className="border-border border-t pt-5" key={name}>
                            <h3 className={SMALL_HEADING}>{name}</h3>
                            <p className="mt-2 max-w-[40ch] text-lg text-pretty">{detail}</p>
                        </li>
                    ))}
                </ol>
                <p className="mt-9 text-lg">
                    <Link className={TEXT_LINK} to="/models">
                        {t`See every model`}
                    </Link>
                </p>
            </section>
            <Questions questions={COMPARE_QUESTIONS} />
        </PublicPage>
    );
};

export default ComparePage;
