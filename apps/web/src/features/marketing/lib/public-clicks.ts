import { useEffect } from "react";

import type { PublicPageTarget } from "@/lib/analytics/events";
import { trackEvent } from "@/lib/analytics/track";
import { extractLocaleFromPath } from "@/lib/intl/shared";

const PATH_TARGETS: Partial<Record<string, PublicPageTarget>> = {
    "/auth/sign-in": "sign_in",
    "/auth/sign-up": "sign_up",
    "/chat": "chat",
    "/download": "download",
};

/** An address without its language: `/de/download` is `/download`, and `/de` is `/`. */
const withoutLocale = (pathname: string): string => {
    const locale = extractLocaleFromPath(pathname);

    return locale === null ? pathname : pathname.slice(locale.length + 1) || "/";
};

/** Where a link leads, if it is one of the ways on we count. The address itself is never kept. */
export const targetOf = (href: string, origin: string): PublicPageTarget | undefined => {
    const url = URL.canParse(href, origin) ? new URL(href, origin) : undefined;

    if (url?.protocol === "mailto:") {
        return url.pathname.startsWith("sales@") ? "sales" : undefined;
    }

    return url?.origin === origin ? PATH_TARGETS[withoutLocale(url.pathname)] : undefined;
};

/** The first part of a public page's address: a page of ours, never something a person typed. */
export const pageOf = (pathname: string): string => withoutLocale(pathname).split("/").find(Boolean) ?? "main";

export const trackPublicClick = (target: PublicPageTarget): void => {
    trackEvent("public_page_clicked", { page: pageOf(globalThis.location.pathname), target });
};

/** Counts the clicks that lead on from a public page, such as "Try it free". One listener, so a new button needs nothing. */
export const usePublicClicks = (): void => {
    useEffect(() => {
        const handleClick = (event: MouseEvent) => {
            const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
            const target = link && targetOf(link.getAttribute("href") ?? "", globalThis.location.origin);

            if (target) {
                trackPublicClick(target);
            }
        };

        // While capturing: the router moves on during the click, and the page would be the next one.
        document.addEventListener("click", handleClick, { capture: true });

        return () => document.removeEventListener("click", handleClick, { capture: true });
    }, []);
};
