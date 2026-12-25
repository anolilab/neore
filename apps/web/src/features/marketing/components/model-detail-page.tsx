import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { Link } from "@tanstack/react-router";
import type { FC } from "react";

import { LinkButton } from "@/components/link-button";
import { localizeModelDescription } from "@/lib/model-descriptions";

import type { MarketingModel } from "../data/models-data";
import { IMAGE_MODELS, TEXT_MODELS, VIDEO_MODELS } from "../data/models-data";
import PublicPage, { HEADING, SECTION, SMALL_HEADING, TEXT_LINK } from "./public-page";

const TIER_LABELS = {
    budget: msg`Budget`,
    fast: msg`Fast`,
    frontier: msg`Frontier`,
    "high-quality": msg`High quality`,
    medium: msg`Standard`,
} satisfies Record<MarketingModel["tier"], MessageDescriptor>;

const POOLS = { image: IMAGE_MODELS, text: TEXT_MODELS, video: VIDEO_MODELS };

const poolOf = (model: MarketingModel): MarketingModel[] => {
    if (model.mode === "image" || model.mode === "video") {
        return POOLS[model.mode];
    }

    return POOLS.text;
};

const RELATED = 12;

const ModelDetailPage: FC<{ model: MarketingModel }> = ({ model }) => {
    const { i18n, t } = useLingui();
    const related = poolOf(model)
        .filter((other) => other.slug !== model.slug)
        .slice(0, RELATED);
    const totalModels = IMAGE_MODELS.length + VIDEO_MODELS.length + TEXT_MODELS.length;

    // The copy lives in an object rather than in loose `const`s because `comparisonNoun` is interpolated into a Lingui message: a
    // bare identifier would be extracted as a NAMED placeholder and orphan the nine existing `{1}` catalog entries, while a member
    // expression keeps the positional one.
    let modeCopy = { comparisonNoun: "text", relatedHeading: t`Other text models`, subtitle: t`Text generation model` };

    if (model.mode === "image") {
        modeCopy = { comparisonNoun: "image generation", relatedHeading: t`Other image models`, subtitle: t`Image generation model` };
    } else if (model.mode === "video") {
        modeCopy = { comparisonNoun: "video generation", relatedHeading: t`Other video models`, subtitle: t`Video generation model` };
    }

    const facts = [
        { name: t`Made by`, value: model.provider },
        { name: t({ context: "fact about a model", message: "Kind" }), value: modeCopy.subtitle },
        { name: t({ context: "fact about a model", message: "Class" }), value: i18n._(TIER_LABELS[model.tier]) },
        { name: t`Good for`, value: model.tags.map((tag) => i18n._(tag)).join(", ") },
    ];

    const questions = [
        {
            answer: t`Neore's free tier gives you 20 messages a day on a set of fast, low-cost models, no credit card required. Pro ($20/mo) unlocks ${model.name} and all ${totalModels}+ models, or bring your own API key for its provider.`,
            question: t`Is ${model.name} free to use?`,
        },
        { answer: i18n._(model.bestFor), question: t`What is ${model.name} best for?` },
        {
            answer: t`${model.name} by ${model.provider} stands out for: ${model.strengths.map((s) => i18n._(s)).join("; ")}. On Neore you can compare it side-by-side with ${totalModels - 1} other models in the same conversation thread.`,
            question: t`How does ${model.name} compare to other ${modeCopy.comparisonNoun} models?`,
        },
        {
            answer: t`No. Neore provides direct API access to ${model.name} and every other model through a single account. One login, one subscription — no need to manage accounts with ${model.provider} or any other provider separately.`,
            question: t`Do I need a separate ${model.provider} account to use ${model.name}?`,
        },
    ];

    return (
        <PublicPage
            action={
                <LinkButton size="xl" to="/chat">
                    {t`Try it free`}
                </LinkButton>
            }
            ground="models"
            lead={<p>{localizeModelDescription(model.desc, (descriptor) => i18n._(descriptor))}</p>}
            parent={
                <Link className={TEXT_LINK} to="/models">
                    {t`All models`}
                </Link>
            }
            title={<span translate="no">{model.name}</span>}
            titleSize="long"
        >
            <section aria-label={t`Why ${model.name}`} className={`${SECTION} pt-10! md:pt-14!`}>
                <dl className="border-border grid gap-x-8 border-b pb-8 sm:grid-cols-2 lg:grid-cols-4">
                    {facts.map(({ name, value }) => (
                        <div className="py-3" key={name}>
                            <dt className="text-muted-foreground">{name}</dt>
                            <dd className="mt-0.5 font-medium text-pretty">{value}</dd>
                        </div>
                    ))}
                </dl>
                <ul className="grid gap-x-8 gap-y-8 pt-14 md:grid-cols-3 md:pt-20">
                    {model.strengths.map((strength) => (
                        <li className="text-2xl leading-tight font-semibold tracking-[-0.03em] text-balance" key={strength.id}>
                            {i18n._(strength)}
                        </li>
                    ))}
                </ul>
            </section>
            <section aria-labelledby="model-questions" className={SECTION}>
                <h2 className={HEADING} id="model-questions">
                    {t`Questions`}
                </h2>
                <dl className="border-border mt-9 grid gap-x-16 border-t md:grid-cols-2">
                    {questions.map(({ answer, question }) => (
                        <div className="border-border border-b py-7" key={question}>
                            <dt className={`${SMALL_HEADING} text-pretty`}>{question}</dt>
                            <dd className="text-muted-foreground mt-2 max-w-[60ch] text-pretty">{answer}</dd>
                        </div>
                    ))}
                </dl>
            </section>
            <section aria-labelledby="related-models" className={SECTION}>
                <h2 className={HEADING} id="related-models">
                    {modeCopy.relatedHeading}
                </h2>
                <ul className="mt-7 flex flex-wrap gap-x-7 gap-y-2 text-2xl font-semibold tracking-[-0.03em]" translate="no">
                    {related.map(({ name, slug }) => (
                        <li key={slug}>
                            <Link
                                className="focus-visible:ring-ring block rounded-md py-1 outline-none hover:underline focus-visible:ring-2"
                                params={{ modelSlug: slug }}
                                to="/models/$modelSlug"
                            >
                                {name}
                            </Link>
                        </li>
                    ))}
                </ul>
            </section>
        </PublicPage>
    );
};

export default ModelDetailPage;
