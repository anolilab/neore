import { msg } from "@lingui/core/macro";
import { createFileRoute } from "@tanstack/react-router";

import DownloadPage from "@/features/download/components/download-page";
import { localizedPage } from "@/lib/localized-page";
import { seo } from "@/lib/seo";

export const Route = createFileRoute("/download")({
    component: DownloadPage,
    head: ({ match }) => {
        const { i18n } = match.context;
        const page = localizedPage("/download", i18n.locale);

        return {
            links: page.links,
            meta: seo({
                description: i18n._(msg`Download the Neore desktop app for macOS, Windows and Linux.`),
                title: i18n._(msg`Download — Neore Desktop`),
                url: page.url,
            }),
        };
    },
});
