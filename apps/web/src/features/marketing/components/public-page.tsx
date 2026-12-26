import cn from "@neore/ui/utils/cn";
import type { FC, ReactNode } from "react";

import { COLUMN, PAGE_MARGIN } from "../landing-chat/column";
import SiteHeader from "../landing-chat/site-header";
import LandingFooter from "./landing-footer";

/**
 * Ink controls on a colour of the spectrum, in both themes. The tokens are set again rather than the classes, so the header's
 * menu and buttons need nothing of their own. `--muted` is the hover of the menu: the ground, one step darker, so white text on
 * blue keeps its contrast too.
 */
const ON_COLOUR =
    "bg-background text-foreground [--muted:color-mix(in_oklab,var(--background)_86%,var(--brand-ink))] [--primary:var(--brand-ink)] [--primary-hover:color-mix(in_oklab,var(--brand-ink)_82%,var(--background))] [--primary-label:var(--brand-white)] [--ring:var(--foreground)]";
const INK_TEXT = "[--foreground:var(--brand-ink)]";

/** One colour for each kind of page, so a visitor sees where they are. White stands only on blue. */
export const GROUNDS = {
    compare: "dark bg-background text-foreground",
    developers: cn(ON_COLOUR, INK_TEXT, "[--background:var(--spectrum-cyan)]"),
    download: cn(ON_COLOUR, INK_TEXT, "[--background:var(--spectrum-green)]"),
    models: cn(ON_COLOUR, "[--background:var(--spectrum-blue)] [--foreground:var(--brand-white)]"),
    pricing: "bg-background text-foreground",
    switch: cn(ON_COLOUR, INK_TEXT, "[--background:var(--spectrum-red)]"),
    tutorials: cn(ON_COLOUR, INK_TEXT, "[--background:var(--spectrum-orange)]"),
    useCases: cn(ON_COLOUR, INK_TEXT, "[--background:var(--spectrum-yellow)]"),
} as const;

export const HEADING = "text-[clamp(2.25rem,4.4vw,3.75rem)] leading-[1.02] font-semibold tracking-[-0.045em] text-balance [word-break:auto-phrase]";
export const SMALL_HEADING = "text-xl font-semibold tracking-[-0.02em]";
export const TEXT_LINK =
    "focus-visible:ring-ring rounded-xs underline decoration-[max(1px,0.08em)] underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background";
/** A section of a public page: the page's column, far from the one above. */
export const SECTION = cn(COLUMN, "scroll-mt-16 pt-20 md:pt-28");

interface PublicPageProps {
    /** The way on, at the end of the coloured part. */
    action?: ReactNode;
    children: ReactNode;
    className?: string;
    /** The colour behind the header and the title. */
    ground: keyof typeof GROUNDS;
    lead: ReactNode;
    /** Above the title: the way back to the list this page is from. */
    parent?: ReactNode;
    title: ReactNode;
    /** `long` for a sentence or a name that would not fit in the largest type. */
    titleSize?: "long" | "short";
}

/** Every public page but the main one: a large title on one colour of the spectrum, then the content on plain ground. */
const PublicPage: FC<PublicPageProps> = ({ action, children, className, ground, lead, parent, title, titleSize = "short" }) => (
    <div className={cn(PAGE_MARGIN, "bg-background text-foreground min-h-dvh overflow-x-clip text-base", className)}>
        <SiteHeader className={GROUNDS[ground]} />
        <main>
            <div className={cn(PAGE_MARGIN, GROUNDS[ground])}>
                <div className={cn(COLUMN, "pb-9 md:pb-10", parent ? "pt-8 md:pt-14" : "pt-16 md:pt-32")}>
                    {parent && <div className="mb-8 md:mb-14">{parent}</div>}
                    <h1
                        className={cn(
                            "font-semibold tracking-[-0.06em] wrap-break-word [word-break:auto-phrase]",
                            titleSize === "long"
                                ? "text-[clamp(2.5rem,6.6vw,6rem)] leading-[0.96] text-balance"
                                : "text-[clamp(3.25rem,11.4vw,10.5rem)] leading-[0.88]",
                        )}
                    >
                        {title}
                    </h1>
                    <div className="mt-9 flex flex-wrap items-end justify-between gap-x-12 gap-y-7 md:mt-11">
                        <div className="max-w-[44ch] text-lg text-pretty md:text-xl">{lead}</div>
                        {action}
                    </div>
                </div>
            </div>
            {children}
        </main>
        <div className="h-24 md:h-36" />
        <LandingFooter />
    </div>
);

export default PublicPage;
