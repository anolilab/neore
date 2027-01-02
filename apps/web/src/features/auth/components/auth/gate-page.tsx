import { useLingui } from "@lingui/react/macro";
import cn from "@neore/ui/utils/cn";
import { Link } from "@tanstack/react-router";
import type { FC, ReactNode } from "react";

import { HomeLink } from "@/features/marketing/landing-chat/header-parts";

import type { GateState } from "./gate";
import { Gate, GateStrip } from "./gate";

const FOOT_LINK = "focus-visible:ring-ring inline-flex h-11 items-center rounded-md underline-offset-4 outline-none hover:underline focus-visible:ring-2";

/** A page outside the app shell: the gate, and in its gap the page's own content. */
const GatePage: FC<{ children: ReactNode; gate: GateState }> = ({ children, gate }) => {
    const { t } = useLingui();
    const isShut = gate === "shut";

    return (
        <div className="bg-background text-foreground relative isolate flex min-h-dvh flex-col overflow-x-clip text-base">
            <Gate state={gate} />
            {/* On its own ground, so the name can be read whatever colour is behind it. */}
            <header className="md:bg-background flex h-16 shrink-0 items-center px-5 md:absolute md:start-0 md:top-0 md:px-6">
                <HomeLink />
            </header>
            <GateStrip />
            {/* Shut, the text stands in the corner across from the consent banner, which would cover it. */}
            <main
                className={cn(
                    "flex flex-1 flex-col px-5 py-8 outline-none",
                    isShut ? "md:items-end md:justify-end md:p-0" : "md:items-center md:justify-center md:py-20",
                )}
                id="main-content"
                tabIndex={-1}
            >
                <div
                    className={cn(
                        "w-full",
                        isShut ? "md:bg-background md:max-w-[40rem] md:px-14 md:pt-12 md:pb-6" : "md:max-w-[23.5rem]",
                        gate === "wide" && "md:max-w-[26rem]",
                    )}
                >
                    {children}
                    <nav aria-label={t`Legal`} className="text-muted-foreground mt-6 flex gap-x-6 text-sm">
                        <Link className={FOOT_LINK} to="/agb">
                            {t`Terms`}
                        </Link>
                        <Link className={FOOT_LINK} to="/datenschutz">
                            {t`Privacy`}
                        </Link>
                        <Link className={FOOT_LINK} to="/impressum">
                            {t`Imprint`}
                        </Link>
                    </nav>
                </div>
            </main>
        </div>
    );
};

export default GatePage;
