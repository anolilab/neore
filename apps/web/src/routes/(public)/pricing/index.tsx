import { msg } from "@lingui/core/macro";
import { createFileRoute } from "@tanstack/react-router";

import PricingPage from "@/features/marketing/search-pages/pricing-page";
import { PRICING_QUESTIONS } from "@/features/marketing/search-pages/pricing-questions";
import env from "@/lib/env";
import { localizedPage } from "@/lib/localized-page";
import { jsonLd, questionsLd, seo } from "@/lib/seo";

const TRAILING_SLASH_RE = /\/$/;

export const Route = createFileRoute("/(public)/pricing/")({
    component: PricingPage,
    head: ({ match }) => {
        const { i18n } = match.context;
        const page = localizedPage("/pricing", i18n.locale);

        return {
            links: page.links,
            meta: seo({
                description: i18n._(
                    msg`What Neore costs: free with 20 messages a day, Pro for $20 a month with 1,000 messages and every model, Team for $30 a seat.`,
                ),
                image: `${env.VITE_SITE_URL.replace(TRAILING_SLASH_RE, "")}/og.png`,
                keywords: "Neore pricing, AI chat pricing, AI subscription, one subscription for all AI models",
                title: i18n._(msg`Pricing: free, Pro and Team`),
                url: page.url,
            }),
            scripts: [
                jsonLd({
                    "@context": "https://schema.org",
                    "@type": "SoftwareApplication",
                    applicationCategory: "ProductivityApplication",
                    name: "Neore Chat",
                    offers: [
                        { "@type": "Offer", name: "Free", price: "0", priceCurrency: "USD" },
                        { "@type": "Offer", name: "Pro (per month)", price: "20", priceCurrency: "USD" },
                        { "@type": "Offer", name: "Team (per seat, per month)", price: "30", priceCurrency: "USD" },
                    ],
                    operatingSystem: "Web",
                    url: page.url,
                }),
                questionsLd(PRICING_QUESTIONS, i18n),
            ],
        };
    },
});
