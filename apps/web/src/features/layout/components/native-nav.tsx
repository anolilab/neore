"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { ArrowLeftIcon, ArrowRightIcon } from "@phosphor-icons/react";
import { useCanGoBack, useRouter } from "@tanstack/react-router";
import type { FC } from "react";

/**
 * Back and Forward for the desktop shell's window bar: a window with no browser chrome has no other way back. A shell-only chunk
 * (`lazyShellChunk` in `ShellTopBar`), so the web app never loads it.
 */
const NativeNav: FC = () => {
    const { t } = useLingui();
    const router = useRouter();
    const canGoBack = useCanGoBack();

    // The bar is 44px tall: a touch screen gets 44px buttons inside it, and the icons keep their size.
    return (
        <div className="flex items-center gap-0.5">
            <Button
                aria-label={t({ context: "history navigation", message: "Back" })}
                className="text-muted-foreground size-7 p-0 any-pointer-coarse:size-11"
                disabled={!canGoBack}
                onClick={() => router.history.back()}
                size="icon-sm"
                variant="ghost"
            >
                <ArrowLeftIcon aria-hidden="true" className="size-4" />
            </Button>
            {/* The history cannot say whether there is a page ahead, so Forward stays enabled and does nothing at the end. */}
            <Button
                aria-label={t({ context: "history navigation", message: "Forward" })}
                className="text-muted-foreground size-7 p-0 any-pointer-coarse:size-11"
                onClick={() => router.history.forward()}
                size="icon-sm"
                variant="ghost"
            >
                <ArrowRightIcon aria-hidden="true" className="size-4" />
            </Button>
        </div>
    );
};

export default NativeNav;
