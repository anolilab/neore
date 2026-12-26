import { msg } from "@lingui/core/macro";
import { createFileRoute } from "@tanstack/react-router";

import ComparePage from "@/features/marketing/search-pages/compare-page";
import { COMPARE_QUESTIONS } from "@/features/marketing/search-pages/compare-questions";
import env from "@/lib/env";
import { localizedPage } from "@/lib/localized-page";
import { questionsLd, seo } from "@/lib/seo";

const TRAILING_SLASH_RE = /\/$/;

export const Route = createFileRoute("/(public)/compare/")({
    component: ComparePage,
    head: ({ match }) => {
        const { i18n } = match.context;
        const page = localizedPage("/compare", i18n.locale);

        return {
            links: page.links,
            meta: seo({
                description: i18n._(
                    msg`Compare ChatGPT, Claude, Gemini and other AI models: ask one question and read up to six answers side by side. Free to start.`,
                ),
                image: `${env.VITE_SITE_URL.replace(TRAILING_SLASH_RE, "")}/og.png`,
                keywords: "compare AI models, ChatGPT vs Claude, ChatGPT vs Gemini, Claude vs Gemini, AI model comparison",
                title: i18n._(msg`Compare ChatGPT, Claude and Gemini side by side`),
                url: page.url,
            }),
            scripts: [questionsLd(COMPARE_QUESTIONS, i18n)],
        };
    },
});
