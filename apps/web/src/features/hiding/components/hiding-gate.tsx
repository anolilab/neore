"use client";

import useIsHydrated from "@neore/ui/hooks/use-hydrated";
import type { FC } from "react";
import { Suspense } from "react";

import { lazyShellChunk } from "@/lib/native/shell-chunk";

import { useHidingOffered } from "../lib/use-hiding-offered";

const HidingHost = lazyShellChunk(async () => await import("./hiding-host"));

/**
 * Loads the sign, the shortcut and the copy rule where the switch is offered (`useHidingOffered`). Nobody else fetches them.
 * After hydration only, as the server renders none of it.
 */
const HidingGate: FC = () => {
    const isHydrated = useIsHydrated();
    const isOffered = useHidingOffered();

    return isHydrated && isOffered ? (
        <Suspense fallback={null}>
            <HidingHost />
        </Suspense>
    ) : null;
};

export default HidingGate;
