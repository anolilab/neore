import { languageAlternates, locales, localizedUrl } from "@/lib/intl/shared";

interface SitemapEntry {
    changefreq: "monthly" | "weekly" | "yearly";
    /** Written in one language only, so it has one address. */
    oneLanguage?: true;
    /** The languages it is written in, when not all of the app's: the legal pages. */
    only?: ReadonlyArray<string>;
    path: string;
    priority: string;
}

/** The public pages with an address of their own. The documentation and the models are added from their own lists. */
const PUBLIC_ROUTES: SitemapEntry[] = [
    { changefreq: "weekly", path: "/", priority: "1.0" },
    { changefreq: "monthly", path: "/coding-agents", priority: "0.8" },
    { changefreq: "monthly", path: "/pricing", priority: "0.8" },
    { changefreq: "monthly", path: "/compare", priority: "0.8" },
    { changefreq: "monthly", path: "/chatgpt-alternative", priority: "0.8" },
    { changefreq: "weekly", path: "/models", priority: "0.7" },
    { changefreq: "monthly", path: "/developers", priority: "0.7" },
    { changefreq: "monthly", path: "/use-cases", priority: "0.7" },
    { changefreq: "monthly", path: "/use-cases/routines", priority: "0.6" },
    { changefreq: "monthly", path: "/use-cases/approvals", priority: "0.6" },
    { changefreq: "monthly", path: "/use-cases/messaging", priority: "0.6" },
    { changefreq: "monthly", path: "/use-cases/group-chats", priority: "0.6" },
    { changefreq: "monthly", path: "/use-cases/memory", priority: "0.6" },
    { changefreq: "monthly", path: "/download", priority: "0.6" },
    { changefreq: "monthly", path: "/tutorials", priority: "0.6" },
    { changefreq: "yearly", path: "/kuendigen", priority: "0.2" },
    { changefreq: "yearly", path: "/widerrufen", priority: "0.2" },
    ...["/agb", "/auftragsverarbeitung", "/datenschutz", "/impressum", "/nutzungsrichtlinien", "/unterauftragnehmer", "/widerruf"].map((path): SitemapEntry => {
        return { changefreq: "yearly", only: ["de", "en"], path, priority: "0.2" };
    }),
];

/** `docs` are addresses (`/docs/memory`), `models` the last part of theirs (`gpt-5-nano`). */
export const buildSitemap = (baseUrl: string, { docs, models }: { docs: string[]; models: string[] }): string => {
    const today = new Date().toISOString().split("T", 1)[0];
    const entries: SitemapEntry[] = [
        ...PUBLIC_ROUTES,
        ...docs.map((path): SitemapEntry => {
            return { changefreq: "weekly", oneLanguage: true, path, priority: "0.6" };
        }),
        ...models.map((slug): SitemapEntry => {
            return { changefreq: "monthly", path: `/models/${encodeURIComponent(slug)}`, priority: "0.4" };
        }),
    ];

    const urls = entries
        .flatMap(({ changefreq, oneLanguage, only, path, priority }) => {
            const facts = `<lastmod>${today}</lastmod>\n    <changefreq>${changefreq}</changefreq>\n    <priority>${priority}</priority>`;

            if (oneLanguage) {
                return [`  <url>\n    <loc>${baseUrl}${path}</loc>\n    ${facts}\n  </url>`];
            }

            const written = only ?? Object.keys(locales);
            const alternates = languageAlternates(baseUrl, path)
                .filter(({ hrefLang }) => hrefLang === "x-default" || written.includes(hrefLang))
                .map(({ href, hrefLang }) => `    <xhtml:link rel="alternate" hreflang="${hrefLang}" href="${href}"/>`)
                .join("\n");

            return written.map((locale) => `  <url>\n    <loc>${localizedUrl(baseUrl, path, locale)}</loc>\n${alternates}\n    ${facts}\n  </url>`);
        })
        .join("\n");

    return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n${urls}\n</urlset>`;
};
