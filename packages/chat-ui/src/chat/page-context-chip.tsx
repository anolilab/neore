import { useLingui } from "@lingui/react/macro";
import type { PageContextMarker } from "@neore/ai/gateway";
import { CaretDownIcon, CaretRightIcon, GlobeIcon, QuotesIcon } from "@phosphor-icons/react";
import { useId, useState } from "react";

import cn from "../utils/cn";
import { getPageContextExcerpt } from "../utils/page-context";

interface PageContextChipProps {
    className?: string;
    info: PageContextMarker;
    /** The stored part's text; the marker's ranges point into it. */
    text: string;
}

const hostOf = (url: string): string => {
    try {
        return new URL(url).hostname;
    } catch {
        return url;
    }
};

/** Only http(s) links are rendered as links; anything else is shown as text. */
const safeHref = (url: string): string | undefined => {
    try {
        const { protocol } = new URL(url);

        return protocol === "https:" || protocol === "http:" ? url : undefined;
    } catch {
        return undefined;
    }
};

/**
 * Compact, collapsible stand-in for a page attached to a user message.
 *
 * Deliberately no favicon: fetching the page origin's `/favicon.ico` would hit the
 * attached site from every viewer's browser — shared-thread readers included —
 * leaking their IPs to it and probing intranet hosts named in the URL.
 */
const PageContextChip = ({ className, info, text }: PageContextChipProps) => {
    const { t } = useLingui();
    const [isOpen, setIsOpen] = useState(false);
    const panelId = useId();
    const href = safeHref(info.url);
    const label = info.kind === "selection" ? t`Selection context` : t`Page context`;
    const excerpt = isOpen ? getPageContextExcerpt(info, text) : "";

    return (
        <div className={cn("ph-no-capture w-full max-w-sm surface-flat rounded-xl text-left text-xs", className)}>
            <div className="flex items-center gap-2 px-2.5 py-2">
                <GlobeIcon aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />
                <div className="min-w-0 flex-1">
                    <p className="text-muted-foreground flex items-center gap-1 text-xs font-medium">
                        {info.kind === "selection" && <QuotesIcon aria-hidden="true" className="size-3" />}
                        {label}
                    </p>
                    <p className="text-foreground truncate font-medium" title={info.title}>
                        {info.title}
                    </p>
                    {href ? (
                        <a className="text-muted-foreground block truncate hover:underline" href={href} rel="noopener noreferrer" target="_blank">
                            {hostOf(info.url)}
                        </a>
                    ) : (
                        <p className="text-muted-foreground truncate">{info.url}</p>
                    )}
                </div>
                <button
                    aria-controls={panelId}
                    aria-expanded={isOpen}
                    aria-label={isOpen ? t`Hide attached content` : t`Show attached content`}
                    className="text-muted-foreground hover:bg-accent focus-visible:ring-ring flex size-6 shrink-0 items-center justify-center rounded-md focus-visible:ring-2 focus-visible:outline-none"
                    onClick={() => setIsOpen((open) => !open)}
                    type="button"
                >
                    {isOpen ? <CaretDownIcon aria-hidden="true" className="size-3.5" /> : <CaretRightIcon aria-hidden="true" className="size-3.5" />}
                </button>
            </div>
            <div aria-hidden={!isOpen} className={isOpen ? "block" : "hidden"} id={panelId}>
                {isOpen && (
                    <p className="border-border text-foreground max-h-60 overflow-y-auto border-t px-2.5 py-2 whitespace-pre-wrap">
                        {excerpt || t`No text to show.`}
                    </p>
                )}
            </div>
        </div>
    );
};

export default PageContextChip;
