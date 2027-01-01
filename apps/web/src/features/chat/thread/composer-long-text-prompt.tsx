"use client";

/**
 * Long Text Conversion Prompt
 *
 * Suggests converting long text input into an attachment for cleaner UX
 */

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { FileTextIcon, XIcon } from "@phosphor-icons/react";
import { AnimatePresence, motion } from "motion/react";
import type { FC } from "react";
import { useCallback, useState } from "react";

interface ComposerLongTextPromptProps {
    /** Minimum lines threshold */
    minLines?: number;
    onConvert: () => void;
    text: string;
    /** Character threshold for showing prompt */
    threshold?: number;
}

const ComposerLongTextPrompt: FC<ComposerLongTextPromptProps> = ({ minLines = 10, onConvert, text, threshold = 500 }) => {
    const { t } = useLingui();
    const [dismissed, setDismissed] = useState(false);

    // Clearing the composer re-arms the prompt. Adjusting during render (rather than in an
    // effect) keeps `showPrompt` derived, so the banner never flashes a stale value.
    if (dismissed && text.length === 0) {
        setDismissed(false);
    }

    const isShowPrompt = !dismissed && (text.length > threshold || text.split("\n").length > minLines);

    const handleDismiss = useCallback(() => {
        setDismissed(true);
    }, []);

    const handleConvert = useCallback(() => {
        onConvert();
        setDismissed(true);
    }, [onConvert]);

    return (
        <AnimatePresence>
            {isShowPrompt && (
                <motion.div
                    animate={{ height: "auto", opacity: 1, y: 0 }}
                    className="overflow-hidden"
                    exit={{ height: 0, opacity: 0, y: -10 }}
                    initial={{ height: 0, opacity: 0, y: -10 }}
                    transition={{ duration: 0.2, ease: "easeOut" }}
                >
                    <div className="border-info/30 bg-info/10 mx-2 mb-2 flex items-center gap-2 rounded-md border p-2.5">
                        <FileTextIcon className="text-info-foreground size-4 shrink-0" />
                        <div className="flex-1 text-sm">
                            <span className="text-foreground font-medium">{t`Long text detected`}</span>
                            <span className="text-muted-foreground ml-1">{t`Convert to attachment for better readability?`}</span>
                        </div>
                        <Button
                            className="text-info-foreground hover:bg-info/10 hover:text-info-foreground h-7 shrink-0 text-xs"
                            onClick={handleConvert}
                            size="sm"
                            variant="ghost"
                        >
                            {t`Convert`}
                        </Button>
                        <button
                            aria-label={t`Dismiss`}
                            className="text-info-foreground hover:bg-info/10 shrink-0 rounded-sm p-1"
                            onClick={handleDismiss}
                            type="button"
                        >
                            <XIcon aria-hidden="true" className="size-3.5" />
                        </button>
                    </div>
                </motion.div>
            )}
        </AnimatePresence>
    );
};

export default ComposerLongTextPrompt;
