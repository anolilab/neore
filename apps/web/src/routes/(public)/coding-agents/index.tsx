import { msg } from "@lingui/core/macro";
import { createFileRoute } from "@tanstack/react-router";

import CodingAgentsPage from "@/features/marketing/coding-agents/coding-agents-page";
import env from "@/lib/env";
import { seo } from "@/lib/seo";

const TRAILING_SLASH_RE = /\/$/;

export const Route = createFileRoute("/(public)/coding-agents/")({
    component: CodingAgentsPage,
    head: ({ match }) => {
        const { i18n } = match.context;
        const siteUrl = env.VITE_SITE_URL.replace(TRAILING_SLASH_RE, "");

        return {
            links: [{ href: `${siteUrl}/coding-agents`, rel: "canonical" }],
            meta: seo({
                description: i18n._(
                    msg`Run Claude Code and OpenAI Codex in the cloud beside your other chats. Approve the start, read the changed lines, and merge the pull request.`,
                ),
                image: `${siteUrl}/og.png`,
                keywords: "Claude Code, OpenAI Codex, coding agents, agentic development environment, ADE, cloud coding agent",
                title: i18n._(msg`Coding agents — Claude Code and Codex in one window | Neore`),
                url: "/coding-agents",
            }),
        };
    },
});
