"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { useCanGoBack, useRouter } from "@tanstack/react-router";
import { ArrowLeft, ArrowRight } from "lucide-react";
import type { FC } from "react";

/**
 * Back and Forward for the desktop shell's window bar: a window with no browser chrome has no other way back. A shell-only chunk
 * (`lazyShellChunk` in `ShellTopBar`), so the web app never loads it.
 */
const NativeNav: FC = () => {
    const { t } = useLingui();
    const router = useRouter();
    const canGoBack = useCanGoBack();

    return (
        <div className="flex items-center gap-0.5">
            <Button
                aria-label={t({ context: "history navigation", message: "Back" })}
                className="text-muted-foreground size-7 p-0"
                disabled={!canGoBack}
                onClick={() => router.history.back()}
                size="icon-sm"
                variant="ghost"
            >
                <ArrowLeft aria-hidden="true" className="size-4" />
            </Button>
            {/* The history cannot say whether there is a page ahead, so Forward stays enabled and does nothing at the end. */}
            <Button
                aria-label={t({ context: "history navigation", message: "Forward" })}
                className="text-muted-foreground size-7 p-0"
                onClick={() => router.history.forward()}
                size="icon-sm"
                variant="ghost"
            >
                <ArrowRight aria-hidden="true" className="size-4" />
            </Button>
        </div>
    );
};

export default NativeNav;
