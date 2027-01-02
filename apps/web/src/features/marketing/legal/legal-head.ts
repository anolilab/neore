import type { I18n } from "@lingui/core";

import contractEndHead from "@/features/billing/contract-end/contract-end-head";
import env from "@/lib/env";
import { languageAlternates, localizedUrl } from "@/lib/intl/shared";
import { seo } from "@/lib/seo";

import type { LegalPath } from "./legal-documents";
import { LEGAL_DOCUMENTS, legalLanguageOf } from "./legal-documents";

/** The languages a legal page has an address in, and the one for everybody else. */
const ALTERNATES: ReadonlySet<string> = new Set(["de", "en", "x-default"]);

/** The head of a legal page. A page in a language it is not written in shows the English text, and names the English address. */
const legalHead = (path: LegalPath, locale: string) => {
    const language = legalLanguageOf(locale);
    const url = localizedUrl(env.VITE_SITE_URL, path, language);

    return {
        links: [
            { href: url, rel: "canonical" },
            ...languageAlternates(env.VITE_SITE_URL, path)
                .filter(({ hrefLang }) => ALTERNATES.has(hrefLang))
                .map((alternate) => {
                    return { ...alternate, rel: "alternate" };
                }),
        ],
        meta: seo({ ...LEGAL_DOCUMENTS[path][language], url }),
    };
};

export type HeadPath = LegalPath | "/kuendigen" | "/widerrufen";

export const headOf = (path: HeadPath, i18n: I18n) =>
    path === "/kuendigen" || path === "/widerrufen" ? contractEndHead(path, i18n) : legalHead(path, i18n.locale);
