"use client";

import { useLingui } from "@lingui/react/macro";
import type { Doc } from "@neore/backend/dataModel";
import { Button } from "@neore/ui/components/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@neore/ui/components/responsive-dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@neore/ui/components/tooltip";
import { ArrowsInIcon, BracketsCurlyIcon, ClipboardIcon, DownloadSimpleIcon, FileTextIcon, GaugeIcon, LinkIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { useCallback, useRef, useState } from "react";
import { toast } from "sonner";

import useCompactThread from "@/features/chat/compaction/use-compact-thread";
import useCopyChatLink from "@/features/chat/copy-chat/use-copy-chat-link";
import useCopyChatMarkdown from "@/features/chat/copy-chat/use-copy-chat-markdown";
import { loadThreadExport } from "@/features/chat/core/utils/thread-export";
import { useOverflowReturnTarget } from "@/features/layout/components/mobile-header-actions";
import type { DownloadFormat } from "@/lib/download";
import { handleDownload } from "@/lib/download";
import { useLunora } from "@/lib/lunora/crpc";

import { OVERFLOW_ROW_CLASS } from "./header-row";
import ThreadStatsDialog from "./thread-stats-dialog";

interface Props {
    /** Shows the button as a labelled row (the overflow menu). */
    label?: string;
    threadId?: string;
}

const ThreadDownloadButton: FC<Props> = ({ label, threadId }) => {
    const { t } = useLingui();
    const [loading, setLoading] = useState(false);
    const [isStatsOpen, setIsStatsOpen] = useState(false);
    // The statistics open from a menu item, gone when they close: focus goes back to the button (or the overflow menu's trigger).
    const triggerRef = useRef<HTMLButtonElement>(null);
    const returnTargetFor = useOverflowReturnTarget();
    const lunora = useLunora();
    const { compact, isCompacting } = useCompactThread(threadId);

    const copyChatLink = useCopyChatLink();
    const { copyMarkdown, isCopying } = useCopyChatMarkdown();

    const fetchThread = useCallback(async () => {
        if (!threadId) {
            return null;
        }

        return await loadThreadExport(lunora, threadId);
    }, [lunora, threadId]);

    const handleDownloadFormat = useCallback(
        async (format: DownloadFormat) => {
            setLoading(true);

            try {
                const data = await fetchThread();

                if (!data) {
                    return;
                }

                await handleDownload(data.thread as unknown as Doc<"threads">, data.messages as unknown as Doc<"messages">[], format);
            } catch {
                toast.error(t`Failed to export`);
            } finally {
                setLoading(false);
            }
        },
        [fetchThread, t],
    );

    const isDisabled = !threadId || loading || isCopying;

    return (
        <Tooltip>
            <DropdownMenu>
                <TooltipTrigger
                    render={
                        <DropdownMenuTrigger
                            render={
                                <Button
                                    className={label ? OVERFLOW_ROW_CLASS : undefined}
                                    disabled={isDisabled}
                                    ref={triggerRef}
                                    size={label ? "default" : "icon"}
                                    variant="ghost"
                                >
                                    <DownloadSimpleIcon className="h-4 w-4" />
                                    {label ?? <span className="sr-only">{t`Chat actions`}</span>}
                                </Button>
                            }
                        />
                    }
                />
                <DropdownMenuContent align="end" side="bottom">
                    <DropdownMenuItem onClick={() => (threadId ? copyChatLink(threadId) : undefined)}>
                        <LinkIcon aria-hidden="true" className="size-4" />
                        {t`Copy chat link`}
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => (threadId ? copyMarkdown(threadId) : undefined)}>
                        <ClipboardIcon className="size-4" />
                        {t`Copy as Markdown`}
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => handleDownloadFormat("md")}>
                        <FileTextIcon className="size-4" />
                        {t`Download Markdown`}
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => handleDownloadFormat("pdf")}>
                        <FileTextIcon className="size-4" />
                        {t`Download PDF`}
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => handleDownloadFormat("docx")}>
                        <FileTextIcon aria-hidden="true" className="size-4" />
                        {t`Download Word document`}
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => handleDownloadFormat("txt")}>
                        <FileTextIcon className="size-4" />
                        {t`Download Text`}
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => handleDownloadFormat("json")}>
                        <BracketsCurlyIcon className="size-4" />
                        {t`Download JSON`}
                    </DropdownMenuItem>
                    <DropdownMenuItem disabled={isCompacting} onClick={compact}>
                        <ArrowsInIcon aria-hidden="true" className="size-4" />
                        {t`Compact context`}
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => setIsStatsOpen(true)}>
                        <GaugeIcon className="size-4" />
                        {t`Chat statistics`}
                    </DropdownMenuItem>
                </DropdownMenuContent>
            </DropdownMenu>
            <TooltipContent side="bottom">{t`Chat actions`}</TooltipContent>
            {threadId && (
                <ThreadStatsDialog
                    onOpenChange={setIsStatsOpen}
                    open={isStatsOpen}
                    returnFocus={() => (triggerRef.current ? returnTargetFor(triggerRef.current) : null)}
                    threadId={threadId}
                />
            )}
        </Tooltip>
    );
};

export default ThreadDownloadButton;
