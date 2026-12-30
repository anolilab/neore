import type { I18n } from "@lingui/core";
import { notFound, redirect } from "@tanstack/react-router";

import type { MarketingModel } from "../data/models-data";
import { getModelBySlug } from "../data/models-data";
import { movedPageOf } from "../data/moved-models";

export interface ModelPageData {
    model: MarketingModel;
    seo: { bestFor: string; strengths: string[]; tags: string[] };
}

/** What the page of a model shows. The address of a model that left the catalog moves for good to its successor's page, or to the list. */
const loadModelPage = (slug: string, i18n: I18n): ModelPageData => {
    const model = getModelBySlug(slug);

    if (!model) {
        const moved = movedPageOf(slug);

        if (moved === undefined) {
            throw notFound();
        }

        if (moved === "list") {
            throw redirect({ replace: true, statusCode: 308, to: "/models" });
        }

        throw redirect({ params: { modelSlug: moved.slug }, replace: true, statusCode: 308, to: "/models/$modelSlug" });
    }

    // The SEO copy is a set of Lingui descriptors; <head> has no i18n of its own, so it is resolved here, like `/thread/$token` does.
    return {
        model,
        seo: {
            bestFor: i18n._(model.bestFor),
            strengths: model.strengths.map((strength) => i18n._(strength)),
            tags: model.tags.map((tag) => i18n._(tag)),
        },
    };
};

export default loadModelPage;
