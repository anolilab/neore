import { msg } from "@lingui/core/macro";
import { createFileRoute } from "@tanstack/react-router";

import DevelopersPage from "@/features/marketing/components/developers-page";
import env from "@/lib/env";
import { localizedPage } from "@/lib/localized-page";
import { jsonLd, seo } from "@/lib/seo";

const TRAILING_SLASH_RE = /\/$/;

export const Route = createFileRoute("/(public)/developers/")({
    component: DevelopersPage,
    head: ({ match }) => {
        const { i18n } = match.context;
        const page = localizedPage("/developers", i18n.locale);
        const title = i18n._(msg`Neore API for your own code`);
        const description = i18n._(
            msg`Use your chats, skills, tasks and documents from a script, the neore command line tool or another agent over MCP, with an API key you control.`,
        );

        return {
            links: page.links,
            meta: seo({
                description,
                image: `${env.VITE_SITE_URL.replace(TRAILING_SLASH_RE, "")}/og.png`,
                title,
                url: page.url,
            }),
            scripts: [
                jsonLd({
                    "@context": "https://schema.org",
                    "@type": "WebPage",
                    description,
                    name: title,
                    url: page.url,
                }),
            ],
        };
    },
});
