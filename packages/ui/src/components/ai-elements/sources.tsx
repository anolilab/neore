"use client";

import { plural } from "@lingui/core/macro";
import { Plural, useLingui } from "@lingui/react/macro";
import { CaretDownIcon, GlobeIcon } from "@phosphor-icons/react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@ui/components/collapsible";
import cn from "@ui/utils/cn";
import type { ComponentProps } from "react";
import { memo, useState } from "react";

export type SourcesProps = ComponentProps<typeof Collapsible>;

export const Sources = ({ className, ...props }: SourcesProps) => (
    <Collapsible className={cn("not-prose text-primary-text mb-4 text-xs", className)} {...props} />
);

export type SourcesTriggerProps = ComponentProps<typeof CollapsibleTrigger> & {
    count: number;
    /** Source URLs for favicon preview in the trigger */
    sourceUrls?: string[];
};

export const SourcesTrigger = ({ children, className, count, sourceUrls, ...props }: SourcesTriggerProps) => {
    const { t } = useLingui();
    // eslint-disable-next-line no-restricted-syntax -- a Lingui plural must be the whole message of `t`
    const triggerLabel = t`${plural(count, { one: "Used # source, toggle to show", other: "Used # sources, toggle to show" })}`;

    return (
        <CollapsibleTrigger aria-label={triggerLabel} className={cn("flex items-center gap-2", className)} {...props}>
            {children ?? (
                <>
                    {sourceUrls && sourceUrls.length > 0 && (
                        <span className="flex -space-x-1.5">
                            {sourceUrls.slice(0, 3).map((url, index) => (
                                <Favicon className="border-background size-4 rounded-full border" key={`${index}-${url}`} url={url} />
                            ))}
                        </span>
                    )}
                    <p className="font-medium">
                        <Plural one="Used # source" other="Used # sources" value={count} />
                    </p>
                    <CaretDownIcon aria-hidden="true" className="h-4 w-4" />
                </>
            )}
        </CollapsibleTrigger>
    );
};

export type SourcesContentProps = ComponentProps<typeof CollapsibleContent>;

export const SourcesContent = ({ className, ...props }: SourcesContentProps) => (
    <CollapsibleContent
        className={cn(
            "mt-3 flex w-fit flex-col gap-2",
            "data-[state=closed]:fade-out-0 data-[state=closed]:slide-out-to-top-2 data-[state=open]:slide-in-from-top-2 data-[state=closed]:animate-out data-[state=open]:animate-in outline-none",
            className,
        )}
        {...props}
    />
);

/**
 * Favicon component - loads favicon from DuckDuckGo's icon service
 */
const Favicon = memo(({ className, url }: { className?: string; url: string }) => {
    const [hasError, setHasError] = useState(false);

    let hostname: string | undefined;

    try {
        hostname = new URL(url).hostname;
    } catch {
        // Invalid URL
    }

    if (!hostname || hasError) {
        return <GlobeIcon aria-hidden="true" className={cn("text-muted-foreground size-4 shrink-0", className)} />;
    }

    return (
        <img
            alt=""
            aria-hidden="true"
            className={cn("size-4 shrink-0 rounded-sm", className)}
            loading="lazy"
            onError={() => setHasError(true)}
            src={`https://icons.duckduckgo.com/ip3/${hostname}.ico`}
        />
    );
});

Favicon.displayName = "Favicon";

const isHttpUrl = (url: string | undefined): boolean => {
    try {
        return url !== undefined && ["http:", "https:"].includes(new URL(url).protocol);
    } catch {
        return false;
    }
};

export type SourceProps = ComponentProps<"a"> & {
    /** Whether this source is highlighted (e.g. from hovering an inline citation marker) */
    highlighted?: boolean;
    /** Optional 1-based index number displayed as a badge */
    index?: number;
};

export const Source = ({ children, className, highlighted, href: rawHref, index, title, ...props }: SourceProps) => {
    const href = isHttpUrl(rawHref) ? rawHref : undefined;

    return (
        <a
            className={cn(
                "flex items-center gap-2 rounded-md px-1.5 py-1 transition-colors hover:bg-muted",
                highlighted && "bg-muted ring-border ring-1",
                className,
            )}
            data-source-index={index}
            href={href}
            rel="noreferrer"
            target="_blank"
            {...props}
        >
            {children ?? (
                <>
                    {index != null && (
                        <span
                            className={cn(
                                "flex size-5 shrink-0 items-center justify-center rounded-full text-xs font-semibold transition-colors",
                                highlighted ? "bg-primary text-primary-label" : "bg-muted text-muted-foreground",
                            )}
                        >
                            {index}
                        </span>
                    )}
                    {href ? <Favicon url={href} /> : <GlobeIcon aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />}
                    <span className="block truncate font-medium">{title}</span>
                    {href && <span className="text-muted-foreground hidden truncate sm:block">{extractDomain(href)}</span>}
                </>
            )}
        </a>
    );
};

/**
 * Inline citation marker for use within text content.
 * Renders as a small superscript number that can be hovered.
 */
export type CitationMarkerProps = ComponentProps<"a"> & {
    index: number;
};

export const CitationMarker = ({ className, href, index, ...props }: CitationMarkerProps) => (
    <a
        className={cn(
            "bg-muted text-muted-foreground hover:bg-accent hover:text-foreground ml-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full px-0.5 align-super text-xs leading-none font-bold no-underline transition-colors",
            className,
        )}
        href={isHttpUrl(href) ? href : undefined}
        rel="noreferrer"
        target="_blank"
        {...props}
    >
        {index}
    </a>
);

const LEADING_WWW_REGEX = /^www\./;

/**
 * Extract domain name from a URL for display.
 */
const extractDomain = (url: string): string => {
    try {
        const { hostname } = new URL(url);

        return hostname.replace(LEADING_WWW_REGEX, "");
    } catch {
        return "";
    }
};
