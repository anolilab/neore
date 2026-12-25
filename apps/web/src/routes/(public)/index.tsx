import { msg } from "@lingui/core/macro";
import { createFileRoute } from "@tanstack/react-router";

import LandingChatPage from "@/features/marketing/landing-chat/landing-chat-page";
import env from "@/lib/env";
import { localizedPage } from "@/lib/localized-page";
import { jsonLd, seo } from "@/lib/seo";

const TRAILING_SLASH_RE = /\/$/;

export const Route = createFileRoute("/(public)/")({
    // Deliberately ungated. This is the main page — a composer, "Try it
    // free", a Login link, a canonical tag, an OG image and a JSON-LD
    // WebApplication block — and `sitemap.xml` lists it at priority 1.0.
    //
    // 29c67458 gated it on `context.isAuthenticated`, which meant no anonymous
    // visitor and no crawler ever reached it: every one of them was answered
    // with a 307 to /auth/sign-in, and all of the SEO above became unreachable
    // markup. Its siblings in this route group (/models, /tutorials) were never
    // gated, so this was the odd one out rather than a group-wide policy.
    component: LandingChatPage,
    head: ({ match }) => {
        const { i18n } = match.context;
        const page = localizedPage("/", i18n.locale);

        return {
            links: page.links,
            meta: seo({
                description: i18n._(
                    msg`Many models in one chat. Ask a question, make images and video, or change code, and pick the model that does it. Free to start.`,
                ),
                image: `${env.VITE_SITE_URL.replace(TRAILING_SLASH_RE, "")}/og.png`,
                keywords: "AI chat, Claude, ChatGPT, Gemini, AI assistant, AI models, productivity, chat app",
                title: i18n._(msg`Go to bed. It’s done.`),
                url: page.url,
            }),
            scripts: [
                jsonLd({
                    "@context": "https://schema.org",
                    "@type": "WebApplication",
                    name: "Neore Chat",
                    url: page.url,
                    description: i18n._(
                        msg`Many models in one chat. Ask a question, make images and video, or change code, and pick the model that does it. Free to start.`,
                    ),
                    applicationCategory: "ProductivityApplication",
                    operatingSystem: "Web",
                    offers: {
                        "@type": "Offer",
                        price: "0",
                        priceCurrency: "USD",
                    },
                }),
            ],
        };
    },
});
