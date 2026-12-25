interface SitemapEntry {
    changefreq: "monthly" | "weekly" | "yearly";
    path: string;
    priority: string;
}

/** The public pages with an address of their own. The documentation and the models are added from their own lists. */
const PUBLIC_ROUTES: SitemapEntry[] = [
    { changefreq: "weekly", path: "/", priority: "1.0" },
    { changefreq: "monthly", path: "/coding-agents", priority: "0.8" },
    { changefreq: "weekly", path: "/models", priority: "0.7" },
    { changefreq: "monthly", path: "/gateway", priority: "0.7" },
    { changefreq: "monthly", path: "/use-cases", priority: "0.7" },
    { changefreq: "monthly", path: "/use-cases/routines", priority: "0.6" },
    { changefreq: "monthly", path: "/use-cases/approvals", priority: "0.6" },
    { changefreq: "monthly", path: "/use-cases/messaging", priority: "0.6" },
    { changefreq: "monthly", path: "/use-cases/group-chats", priority: "0.6" },
    { changefreq: "monthly", path: "/use-cases/memory", priority: "0.6" },
    { changefreq: "monthly", path: "/download", priority: "0.6" },
    { changefreq: "monthly", path: "/tutorials", priority: "0.6" },
    { changefreq: "yearly", path: "/impressum", priority: "0.2" },
    { changefreq: "yearly", path: "/datenschutz", priority: "0.2" },
];

/** `docs` are addresses (`/docs/memory`), `models` the last part of theirs (`gpt-5-nano`). */
export const buildSitemap = (baseUrl: string, { docs, models }: { docs: string[]; models: string[] }): string => {
    const today = new Date().toISOString().split("T", 1)[0];
    const entries: SitemapEntry[] = [
        ...PUBLIC_ROUTES,
        ...docs.map((path): SitemapEntry => {
            return { changefreq: "weekly", path, priority: "0.6" };
        }),
        ...models.map((slug): SitemapEntry => {
            return { changefreq: "monthly", path: `/models/${encodeURIComponent(slug)}`, priority: "0.4" };
        }),
    ];

    const urls = entries
        .map(
            ({ changefreq, path, priority }) =>
                `  <url>\n    <loc>${baseUrl}${path}</loc>\n    <lastmod>${today}</lastmod>\n    <changefreq>${changefreq}</changefreq>\n    <priority>${priority}</priority>\n  </url>`,
        )
        .join("\n");

    return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>`;
};
