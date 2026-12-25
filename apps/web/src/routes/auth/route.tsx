import { createFileRoute, Outlet, useMatches } from "@tanstack/react-router";

import type { GateState } from "@/features/auth/components/auth/gate";
import GatePage from "@/features/auth/components/auth/gate-page";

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

const RouteComponent = () => {
    // The page on screen, not the address: that one is ahead while the next page loads, and the gate would move under the old text.
    const gate = useMatches({ select: (matches): GateState => GATES[matches.at(-1)?.pathname.split("/").findLast(Boolean) ?? ""] ?? "wide" });

    return (
        <GatePage gate={gate}>
            <Outlet />
        </GatePage>
    );
};

export const Route = createFileRoute("/auth")({
    component: RouteComponent,
});
