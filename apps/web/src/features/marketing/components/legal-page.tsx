import cn from "@neore/ui/utils/cn";
import type { FC, ReactNode } from "react";

import { COLUMN, PAGE_MARGIN } from "../landing-chat/column";
import SiteHeader from "../landing-chat/site-header";
import LandingFooter from "./landing-footer";

/** The pages are plain headings, paragraphs and lists, so the text can be read and changed on its own. All of the type is set here. */
const LEGAL_TEXT = cn(
    "min-w-0 max-w-[68ch] leading-relaxed wrap-break-word [&_section+section]:mt-14 [&_section]:scroll-mt-24",
    "[&_h2]:mb-4 [&_h2]:text-2xl [&_h2]:leading-tight [&_h2]:font-semibold [&_h2]:tracking-[-0.03em] [&_h2]:text-balance md:[&_h2]:text-3xl",
    "[&_h3]:mt-8 [&_h3]:mb-2 [&_h3]:text-lg [&_h3]:leading-snug [&_h3]:font-semibold",
    "[&_p+p]:mt-3 [&_ul+p]:mt-4 [&_p+ul]:mt-4 [&_ul+ul]:mt-4 [&_ul]:list-disc [&_ul]:space-y-2 [&_ul]:ps-5 [&_li]:marker:text-muted-foreground",
);
const LEGAL_LINKS =
    "[&_a]:rounded-xs [&_a]:underline [&_a]:underline-offset-4 [&_a]:outline-none [&_a]:focus-visible:ring-2 [&_a]:focus-visible:ring-ring [&_a]:focus-visible:ring-offset-2 [&_a]:focus-visible:ring-offset-background";
const CONTENTS_LINK =
    "focus-visible:ring-ring text-muted-foreground hover:text-foreground block rounded-md py-1.5 leading-snug outline-none hover:underline underline-offset-4 focus-visible:ring-2 focus-visible:ring-inset";

interface LegalPageProps {
    children: ReactNode;
    /** The sections by their ids, for a page long enough to need a list of them. */
    contents?: ReadonlyArray<{ id: string; title: string }>;
    /** The link to the other legal page, at the end. */
    other: ReactNode;
    /** The date of this version. */
    stand?: string;
    title: ReactNode;
}

/** A legal page, on plain ground: these are read, not looked at. In German in every language of the app, and marked as such. */
const LegalPage: FC<LegalPageProps> = ({ children, contents, other, stand, title }) => (
    <div className={cn(PAGE_MARGIN, "bg-background text-foreground min-h-dvh overflow-x-clip text-base")}>
        <SiteHeader />
        {/* `dir`: the app can be set to right to left, and German cannot. `main-content`: where "Skip to content" goes. */}
        <main className={cn(COLUMN, "pt-14 outline-none md:pt-24")} dir="ltr" id="main-content" lang="de" tabIndex={-1}>
            <h1 className="text-[clamp(2.75rem,8.4vw,7rem)] leading-[0.95] font-semibold tracking-[-0.055em]">{title}</h1>
            {stand && <p className="text-muted-foreground mt-6 text-lg">{stand}</p>}
            <div className={cn("mt-14 md:mt-20", contents && "grid gap-14 lg:grid-cols-[17rem_minmax(0,1fr)] lg:gap-20")}>
                {contents && (
                    // Beside the text it stays in the window, and scrolls on its own when the window is lower than the list.
                    <nav aria-labelledby="legal-contents" className="lg:sticky lg:top-20 lg:max-h-[calc(100dvh-6rem)] lg:self-start lg:overflow-y-auto">
                        <h2 className="mb-2 font-semibold" id="legal-contents">
                            Inhaltsübersicht
                        </h2>
                        <ol>
                            {contents.map(({ id, title: section }, index) => (
                                <li key={id}>
                                    <a className={CONTENTS_LINK} href={`#${id}`}>
                                        {index + 1}. {section}
                                    </a>
                                </li>
                            ))}
                        </ol>
                    </nav>
                )}
                <div className={cn(LEGAL_TEXT, LEGAL_LINKS)}>
                    {children}
                    <p className="border-border mt-16 border-t pt-6">{other}</p>
                </div>
            </div>
        </main>
        <div className="h-24 md:h-36" />
        <LandingFooter />
    </div>
);

export default LegalPage;
