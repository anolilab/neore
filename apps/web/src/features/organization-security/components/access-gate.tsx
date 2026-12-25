import { useLocation } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { Suspense } from "react";

import DefaultLoading from "@/components/default-loading";
import { lazyShellChunk } from "@/lib/native/shell-chunk";

import { useAccessRefused } from "../lib/access-refused";

// Off the first load, and fetched only for a sign-in an organization refuses.
const AccessRefusedScreen = lazyShellChunk(async () => await import("./access-refused-screen"));

/** The pages that work without an accepted sign-in: signing in as someone else, and signing out. */
const AUTH_PATH = "/auth/";

/** Puts one screen in place of every page while an organization refuses the sign-in: behind it, every read would fail on its own. */
const AccessGate = ({ children }: { children: ReactNode }) => {
    const isRefused = useAccessRefused();
    const { pathname } = useLocation();

    if (!isRefused || pathname.startsWith(AUTH_PATH)) {
        return children;
    }

    return (
        <Suspense fallback={<DefaultLoading />}>
            <AccessRefusedScreen />
        </Suspense>
    );
};

export default AccessGate;
