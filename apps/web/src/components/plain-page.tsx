import type { FC, ReactNode } from "react";

import { HomeLink } from "@/features/marketing/landing-chat/header-parts";

/** The title of what a link opens. It can be anything a person typed, so it is smaller than the titles of our own pages. */
export const PLAIN_TITLE = "text-[clamp(2rem,6vw,3.25rem)] leading-[1.04] font-semibold tracking-[-0.045em] text-balance wrap-break-word";

/** For a button whose words are longer than a phone is wide in some languages: they wrap instead of widening the page. */
export const WRAPPING_BUTTON = "h-auto min-h-11 max-w-full shrink py-2 whitespace-normal";

/** A page reached by a link someone sent: our name, then only what they shared. */
export const PlainPage: FC<{ action?: ReactNode; children: ReactNode }> = ({ action, children }) => (
    <div className="bg-background text-foreground min-h-dvh text-base">
        <header className="bg-background sticky top-0 z-10">
            <div className="mx-auto flex h-16 max-w-3xl items-center justify-between gap-3 px-5">
                <HomeLink />
                {action}
            </div>
        </header>
        {/* `main-content`: where the layout's "Skip to content" link goes. */}
        <main className="mx-auto max-w-3xl px-5 pt-8 pb-20 outline-none md:pt-16" id="main-content" tabIndex={-1}>
            {children}
        </main>
    </div>
);

/** What a page says instead of its content: what happened, why, and the way on. */
export const PlainMessage: FC<{ action?: ReactNode; children: ReactNode; title: ReactNode }> = ({ action, children, title }) => (
    <div className="flex flex-col items-start gap-7">
        <div>
            <h1 className={PLAIN_TITLE}>{title}</h1>
            <div className="text-muted-foreground mt-4 max-w-[52ch] text-lg text-pretty">{children}</div>
        </div>
        {action}
    </div>
);
