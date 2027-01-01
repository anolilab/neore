"use client";

/**
 * Canvas AI Diff Banner — Notification banner that appears when AI modifies the open document.
 * Provides quick actions: View Changes, Undo, and Dismiss.
 */

import { useLingui } from "@lingui/react/macro";
import { SparkleIcon, XIcon } from "@phosphor-icons/react";
import { AnimatePresence, motion } from "motion/react";
import type { FC } from "react";

interface CanvasAiDiffBannerProps {
    onDismiss: () => void;
    onUndo: () => void;
    onViewChanges: () => void;
    visible: boolean;
}

const CanvasAiDiffBanner: FC<CanvasAiDiffBannerProps> = ({ onDismiss, onUndo, onViewChanges, visible }) => {
    const { t } = useLingui();

    return (
        <AnimatePresence>
            {visible && (
                <motion.div
                    animate={{ height: "auto", opacity: 1 }}
                    className="overflow-hidden border-b"
                    exit={{ height: 0, opacity: 0 }}
                    initial={{ height: 0, opacity: 0 }}
                    transition={{ duration: 0.2 }}
                >
                    <div className="bg-info/10 flex items-center justify-between gap-2 px-4 py-2">
                        <div className="flex items-center gap-2">
                            <SparkleIcon className="text-info-foreground size-4" />
                            <span className="text-info-foreground text-sm font-medium">{t`AI updated this document`}</span>
                        </div>
                        <div className="flex items-center gap-1">
                            <button
                                className="text-info-foreground hover:bg-info/10 rounded-md px-2.5 py-1 text-xs font-medium"
                                onClick={onViewChanges}
                                type="button"
                            >
                                {t`View Changes`}
                            </button>
                            <button className="text-info-foreground hover:bg-info/10 rounded-md px-2.5 py-1 text-xs font-medium" onClick={onUndo} type="button">
                                {t`Undo`}
                            </button>
                            <button
                                aria-label={t`Dismiss`}
                                className="text-muted-foreground hover:text-foreground rounded-md p-1"
                                onClick={onDismiss}
                                type="button"
                            >
                                <XIcon aria-hidden="true" className="size-3.5" />
                            </button>
                        </div>
                    </div>
                </motion.div>
            )}
        </AnimatePresence>
    );
};

export default CanvasAiDiffBanner;
