import env from "@/lib/env";
import { seo } from "@/lib/seo";

const TRAILING_SLASH_RE = /\/$/;

/** The head of a documentation page, from what its file says about itself. `path` is the page's address, such as `/docs/memory`. */
export const docsHead = (page: { description?: string; title: string } | undefined, path: string) => {
    if (!page) {
        return {};
    }

    const siteUrl = env.VITE_SITE_URL.replace(TRAILING_SLASH_RE, "");
    const address = path.replace(TRAILING_SLASH_RE, "");

    return {
        links: [{ href: `${siteUrl}${address}`, rel: "canonical" }],
        meta: seo({ description: page.description, image: `${siteUrl}/og.png`, title: page.title, url: address }),
    };
};
