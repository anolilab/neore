"use client";

/**
 * Text Counter - Shows character/line count for long text
 */

import { useLingui } from "@lingui/react/macro";
import { clsx } from "clsx";
import { AnimatePresence, motion } from "motion/react";
import type { FC } from "react";
import { useMemo } from "react";

const WHITESPACE_RE = /\s+/;

interface ComposerTextCounterProps {
    text: string;
    /** Show counter when text exceeds this character count */
    threshold?: number;
}

const ComposerTextCounter: FC<ComposerTextCounterProps> = ({ text, threshold = 300 }) => {
    const { t } = useLingui();

    const stats = useMemo(() => {
        const chars = text.length;
        const lines = text.split("\n").length;
        const words = text.trim().split(WHITESPACE_RE).filter(Boolean).length;

        return { chars, lines, words };
    }, [text]);

    const isShowCounter = stats.chars > threshold;

    return (
        <AnimatePresence>
            {isShowCounter && (
                <motion.div
                    animate={{ opacity: 1, y: 0 }}
                    className="absolute top-2 right-2 z-10"
                    exit={{ opacity: 0, y: -5 }}
                    initial={{ opacity: 0, y: -5 }}
                    transition={{ duration: 0.15 }}
                >
                    <div
                        className={clsx(
                            "flex items-center gap-2 rounded-md px-2 py-1 text-xs font-medium",
                            "bg-card/90 backdrop-blur-sm",
                            "border-border border",
                            "shadow-sm",
                        )}
                    >
                        <span className="text-muted-foreground">{t`${stats.chars} chars`}</span>
                        <span className="text-muted-foreground">•</span>
                        <span className="text-muted-foreground">{t`${stats.lines} lines`}</span>
                    </div>
                </motion.div>
            )}
        </AnimatePresence>
    );
};

export default ComposerTextCounter;
