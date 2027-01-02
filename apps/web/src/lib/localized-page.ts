import env from "@/lib/env";
import { languageAlternates, localizedUrl } from "@/lib/intl/shared";

/**
 * The address and the head links of a page that is translated. Each language is a page of its own there: named as the English one,
 * search engines would drop the other eight. Not for the documentation (English only) and the legal pages (German and English: `features/marketing/legal/legal-head.ts`).
 */
export const localizedPage = (path: string, locale: string) => {
    const url = localizedUrl(env.VITE_SITE_URL, path, locale);

    return {
        links: [
            { href: url, rel: "canonical" },
            ...languageAlternates(env.VITE_SITE_URL, path).map((alternate) => {
                return { ...alternate, rel: "alternate" };
            }),
        ],
        url,
    };
};
