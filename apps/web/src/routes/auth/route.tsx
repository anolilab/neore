import { useLingui } from "@lingui/react/macro";
import cn from "@neore/ui/utils/cn";
import { createFileRoute, Link, Outlet, useMatches } from "@tanstack/react-router";

import type { GateState } from "@/features/auth/components/auth/gate";
import { Gate, GateStrip } from "@/features/auth/components/auth/gate";
import { HomeLink } from "@/features/marketing/landing-chat/header-parts";

const FOOT_LINK = "focus-visible:ring-ring inline-flex h-11 items-center rounded-md underline-offset-4 outline-none hover:underline focus-visible:ring-2";

/** By the last part of the address. Every other page has more to read, and gets the wider gap. */
const GATES: Record<string, GateState> = {
    "forgot-password": "open",
    "reset-password": "open",
    "sign-in": "open",
    // It shuts on the page after it, once.
    "sign-out": "open",
    "sign-up": "open",
    "signed-out": "shut",
};

/** The pages outside the app shell: the gate, and in its gap the page's own content. */
const RouteComponent = () => {
    const { t } = useLingui();
    // The page on screen, not the address: that one is ahead while the next page loads, and the gate would move under the old text.
    const gate = useMatches({ select: (matches): GateState => GATES[matches.at(-1)?.pathname.split("/").findLast(Boolean) ?? ""] ?? "wide" });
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
                className={cn("flex flex-1 flex-col px-5 py-8", isShut ? "md:items-end md:justify-end md:p-0" : "md:items-center md:justify-center md:py-20")}
            >
                <div
                    className={cn(
                        "w-full",
                        isShut ? "md:bg-background md:max-w-[40rem] md:px-14 md:pt-12 md:pb-6" : "md:max-w-[23.5rem]",
                        gate === "wide" && "md:max-w-[26rem]",
                    )}
                >
                    <Outlet />
                    <nav aria-label={t`Legal`} className="text-muted-foreground mt-6 flex gap-x-6 text-sm">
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

export const Route = createFileRoute("/auth")({
    component: RouteComponent,
});
