import { useLingui } from "@lingui/react/macro";
import cn from "@neore/ui/utils/cn";
import { Link } from "@tanstack/react-router";
import type { FC } from "react";

import { COLUMN, PAGE_MARGIN } from "@/features/marketing/landing-chat/column";
import { HomeLink } from "@/features/marketing/landing-chat/header-parts";

import NotFoundNumber from "./not-found-number";

const WAY_OUT = "focus-visible:ring-ring inline-flex h-11 items-center rounded-md underline underline-offset-4 outline-none focus-visible:ring-2";

const NotFound: FC = () => {
    const { t } = useLingui();

    return (
        <div className={cn(PAGE_MARGIN, "bg-background text-foreground flex min-h-svh w-full flex-col overflow-x-clip text-base")}>
            <header className={cn(COLUMN, "flex h-16 shrink-0 items-center")}>
                <HomeLink />
            </header>
            <main className={cn(COLUMN, "flex flex-1 flex-col justify-between gap-10 pb-8 md:pb-10")}>
                <div className="flex flex-1 items-center justify-center py-6">
                    {/* As wide as the column, and never so tall that the way out leaves the window. */}
                    <NotFoundNumber className="h-auto max-h-[62svh] w-full" />
                </div>
                {/* In the right half of a wide window: the consent banner stands at the bottom left on a first visit. */}
                <div className="grid gap-3 lg:ms-auto lg:w-1/2">
                    <div>
                        <h1 className="text-[clamp(2.25rem,5vw,3.25rem)] leading-none font-semibold tracking-[-0.05em] text-balance">{t`There is no page here`}</h1>
                        <p className="text-muted-foreground mt-3 text-lg text-pretty">{t`The address may be old, or have a typo in it.`}</p>
                    </div>
                    <nav aria-label={t`Quick navigation`} className="flex flex-wrap gap-x-7 text-lg font-medium">
                        <Link className={WAY_OUT} to="/">
                            {t`Main page`}
                        </Link>
                        <Link className={WAY_OUT} to="/models">
                            {t`Models`}
                        </Link>
                        <Link className={WAY_OUT} to="/docs">
                            {t`Documentation`}
                        </Link>
                        <Link className={WAY_OUT} to="/chat">
                            {t`New chat`}
                        </Link>
                    </nav>
                </div>
            </main>
        </div>
    );
};

export default NotFound;
