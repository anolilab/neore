import { msg } from "@lingui/core/macro";
import { createFileRoute } from "@tanstack/react-router";

import SwitchPage from "@/features/marketing/search-pages/switch-page";
import { SWITCH_QUESTIONS } from "@/features/marketing/search-pages/switch-questions";
import env from "@/lib/env";
import { localizedPage } from "@/lib/localized-page";
import { questionsLd, seo } from "@/lib/seo";

const TRAILING_SLASH_RE = /\/$/;

export const Route = createFileRoute("/(public)/chatgpt-alternative/")({
    component: SwitchPage,
    head: ({ match }) => {
        const { i18n } = match.context;
        const page = localizedPage("/chatgpt-alternative", i18n.locale);

        return {
            links: page.links,
            meta: seo({
                description: i18n._(
                    msg`A ChatGPT alternative that takes your chats along: import your export, and go on with ChatGPT’s models, Claude, Gemini and more. Free to start.`,
                ),
                image: `${env.VITE_SITE_URL.replace(TRAILING_SLASH_RE, "")}/og.png`,
                keywords: "ChatGPT alternative, import ChatGPT chats, switch from ChatGPT, ChatGPT export",
                title: i18n._(msg`A ChatGPT alternative that keeps your chats`),
                url: page.url,
            }),
            scripts: [questionsLd(SWITCH_QUESTIONS, i18n)],
        };
    },
});
