import { useLingui } from "@lingui/react/macro";
import type { ModelCatalogEntry } from "@neore/ai/models";
import { IMAGE_CATALOG, TEXT_CATALOG, VIDEO_CATALOG } from "@neore/ai/models";
import { Link } from "@tanstack/react-router";
import type { FC } from "react";

import { LinkButton } from "@/components/link-button";

import { groupByMaker } from "../data/makers";
import PublicPage, { HEADING, SECTION, SMALL_HEADING } from "./public-page";

/** How many models of a maker stand open. The rest are one click away, and a browser's own search finds them. */
const SHOWN = 5;

const MODEL_LINK =
    "focus-visible:ring-ring text-muted-foreground hover:text-foreground block rounded-md py-1 outline-none hover:underline focus-visible:ring-2";

const ModelLinks: FC<{ models: ModelCatalogEntry[] }> = ({ models }) => (
    <ul>
        {models.map(({ name, slug }) => (
            <li key={slug}>
                <Link className={MODEL_LINK} params={{ modelSlug: slug }} to="/models/$modelSlug" translate="no">
                    {name}
                </Link>
            </li>
        ))}
    </ul>
);

const Kind: FC<{ catalog: ModelCatalogEntry[]; id: string; name: string }> = ({ catalog, id, name }) => {
    const { t } = useLingui();
    const makers = groupByMaker(catalog).toSorted((a, b) => b.models.length - a.models.length);

    return (
        <section aria-labelledby={`${id}-heading`} className={SECTION} id={id}>
            <div className="mb-7 flex flex-wrap items-baseline justify-between gap-x-8 gap-y-1">
                <h2 className={HEADING} id={`${id}-heading`}>
                    {name}
                </h2>
                <p className="text-muted-foreground text-xl">{t`${catalog.length} models`}</p>
            </div>
            <ul className="border-border grid grid-cols-2 gap-x-5 border-t md:grid-cols-3 md:gap-x-8 lg:grid-cols-4">
                {makers.map((maker) => {
                    // The catalogue lists a maker's newer models last.
                    const models = maker.models.toReversed();
                    const more = models.slice(SHOWN);

                    return (
                        <li className="border-border border-b pt-5 pb-8" key={maker.name}>
                            <h3 className={`${SMALL_HEADING} mb-2`} translate="no">
                                {maker.name}
                            </h3>
                            <ModelLinks models={models.slice(0, SHOWN)} />
                            {more.length > 0 && (
                                <details className="group">
                                    <summary className="focus-visible:ring-ring w-fit cursor-pointer rounded-md py-1 underline underline-offset-4 outline-none focus-visible:ring-2">
                                        <span className="group-open:hidden">{t`${more.length} more`}</span>
                                        <span className="hidden group-open:inline">{t`Show fewer`}</span>
                                        <span className="sr-only"> {maker.name}</span>
                                    </summary>
                                    <ModelLinks models={more} />
                                </details>
                            )}
                        </li>
                    );
                })}
            </ul>
        </section>
    );
};

const ModelsPage: FC = () => {
    const { t } = useLingui();

    return (
        <PublicPage
            action={
                <LinkButton size="xl" to="/chat">
                    {t`Try it free`}
                </LinkButton>
            }
            ground="models"
            lead={<p>{t`Write, draw and film in one chat. Switch whenever you want a second opinion.`}</p>}
            title={t`Every model`}
        >
            <Kind catalog={TEXT_CATALOG} id="text-models" name={t`Text`} />
            <Kind catalog={IMAGE_CATALOG} id="image-models" name={t`Images`} />
            <Kind catalog={VIDEO_CATALOG} id="video-models" name={t`Video`} />
        </PublicPage>
    );
};

export default ModelsPage;
