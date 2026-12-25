"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@neore/ui/components/dialog";
import { formatNumber } from "@neore/ui/utils/locale-format";
import { skipToken, useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { useMemo } from "react";

import { toUIMessages } from "@/lib/agent";
import { useCRPC, useLunora } from "@/lib/lunora/crpc";

import { loadThreadExport } from "../core/utils/thread-export";
import { formatCostUsd } from "../thread/format-cost";
import ThreadCostBreakdown from "./thread-cost-breakdown";
import { countReplies, distinctModels, summarizeThreadStats } from "./thread-stats";

interface ThreadStatsDialogProps {
    onOpenChange: (open: boolean) => void;
    open: boolean;
    /** Where focus goes when it closes: opened from a menu item, the item is gone by then. */
    returnFocus?: () => HTMLElement | null;
    threadId: string;
}

/**
 * Thread-wide totals ("stats for nerds"). Reads the whole thread through the same
 * export query the download menu uses, so it covers every reply on every branch
 * rather than the messages currently paged in. Loads only while open.
 */
const ThreadStatsDialog: FC<ThreadStatsDialogProps> = ({ onOpenChange, open, returnFocus, threadId }) => {
    const { i18n, t } = useLingui();
    const crpc = useCRPC();
    const client = useLunora();

    const { data, isError, isPending } = useQuery({
        // The key is the read's own, so a relock drops the rows with the chat's other reads.
        ...crpc.chat.functions.getThreadExportPage.queryOptions(open ? { threadId: threadId as Id<"threads"> } : skipToken, { live: false }),
        queryFn: open ? async () => await loadThreadExport(client, threadId) : skipToken,
    });

    const stats = useMemo(() => {
        if (!data) {
            return undefined;
        }

        const rows = data.messages as unknown as Parameters<typeof toUIMessages>[0];

        return { ...summarizeThreadStats(toUIMessages(rows)), models: distinctModels(rows), replies: countReplies(rows) };
    }, [data]);

    const { locale } = i18n;
    const none = "—";

    return (
        <Dialog onOpenChange={onOpenChange} open={open}>
            <DialogContent className="max-w-lg" finalFocus={returnFocus ? () => returnFocus() ?? true : undefined}>
                <DialogHeader>
                    <DialogTitle>{t`Thread statistics`}</DialogTitle>
                    <DialogDescription>{t`Totals across every reply in this thread, including regenerated alternatives.`}</DialogDescription>
                </DialogHeader>
                {isPending && !isError && (
                    <p aria-live="polite" className="text-muted-foreground text-sm" role="status">
                        {t`Loading statistics…`}
                    </p>
                )}
                {isError && (
                    <p className="text-destructive text-sm" role="alert">
                        {t`Could not load statistics for this thread.`}
                    </p>
                )}
                {stats && (
                    <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm tabular-nums">
                        <dt className="text-muted-foreground">{t`Replies`}</dt>
                        <dd>{formatNumber(stats.replies, locale)}</dd>
                        <dt className="text-muted-foreground">{t`Input tokens`}</dt>
                        <dd>{formatNumber(stats.inputTokens, locale)}</dd>
                        <dt className="text-muted-foreground">{t`Output tokens`}</dt>
                        <dd>{formatNumber(stats.outputTokens, locale)}</dd>
                        <dt className="text-muted-foreground">{t`Average speed`}</dt>
                        <dd>
                            {stats.averageTokensPerSecond === undefined
                                ? none
                                : t`${formatNumber(Math.round(stats.averageTokensPerSecond * 10) / 10, locale)} tok/s`}
                        </dd>
                        <dt className="text-muted-foreground">{t`Estimated cost`}</dt>
                        <dd>
                            {stats.cost === undefined ? (
                                none
                            ) : (
                                <>
                                    {stats.costIsPartial ? "≥ " : ""}
                                    {formatCostUsd(stats.cost.microdollars)}
                                    {stats.unpricedReplies > 0 && (
                                        <span className="text-muted-foreground block text-xs">{t`+ unpriced replies, not counted in this total`}</span>
                                    )}
                                    {stats.cost.byok && (
                                        <span className="text-muted-foreground block text-xs">{t`Includes replies billed to your own API key.`}</span>
                                    )}
                                </>
                            )}
                        </dd>
                        <dt className="text-muted-foreground">{t`Models`}</dt>
                        <dd>{stats.models.length > 0 ? stats.models.join(", ") : none}</dd>
                    </dl>
                )}
                {open && <ThreadCostBreakdown threadId={threadId} />}
            </DialogContent>
        </Dialog>
    );
};

export default ThreadStatsDialog;
