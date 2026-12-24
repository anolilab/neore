import { createFileRoute } from "@tanstack/react-router";

import env from "@/lib/env";
import { buildSitemap } from "@/lib/sitemap";

const TRAILING_SLASH_RE = /\/$/;

export const Route = createFileRoute("/sitemap.xml")({
    server: {
        handlers: {
            GET: async () => {
                const baseUrl = env.VITE_SITE_URL.replace(TRAILING_SLASH_RE, "");
                // Loaded on request: neither list belongs in a page's first load.
                const [{ default: docsSource }, { ALL_MODELS }] = await Promise.all([import("@/lib/source"), import("@/features/marketing/data/models-data")]);

                const sitemap = buildSitemap(baseUrl, {
                    docs: docsSource.getPages().map(({ url }) => url),
                    models: [...new Set(ALL_MODELS.map(({ slug }) => slug))],
                });

                return new Response(sitemap, {
                    headers: {
                        "Cache-Control": "public, max-age=3600",
                        "Content-Type": "application/xml; charset=utf-8",
                    },
                });
            },
        },
    },
});
