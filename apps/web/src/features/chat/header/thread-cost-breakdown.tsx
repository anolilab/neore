"use client";

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { withUnlockProof } from "@neore/client-runtime";
import { Heading } from "@neore/ui/components/heading";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@neore/ui/components/table";
import { formatNumber } from "@neore/ui/utils/locale-format";
import { getErrorCode } from "@lunora/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { FC } from "react";

import { useCRPC } from "@/lib/lunora/crpc";

import { formatCostUsd } from "../thread/format-cost";
import type { CostTotals } from "./thread-cost";
import { readThreadCost } from "./thread-cost";

/** A sum, marked as a floor where some of it has no price. */
const costText = ({ costMicrodollars, unpricedSteps }: CostTotals): string => `${unpricedSteps > 0 ? "≥ " : ""}${formatCostUsd(costMicrodollars)}`;

/** What the thread cost by model, with the work its sub-agents did for it. Reads while the statistics dialog is open. */
const ThreadCostBreakdown: FC<{ threadId: string }> = ({ threadId }) => {
    const { i18n, t } = useLingui();
    const { locale } = i18n;
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    // eslint-disable-next-line @tanstack/query/exhaustive-deps -- `crpc` is the app's one client: it never changes what a key stands for
    const { data, isError, isPending } = useQuery({
        queryFn: async () => {
            const { getThreadModelUsage, listDelegatedThreads } = crpc.chat.thread_cost;
            // Read anew each time the dialog opens: a sub-agent may still be at work.
            const once = { live: false } as const;

            return await readThreadCost(threadId, {
                isGone: (error) => ["FORBIDDEN", "NOT_FOUND"].includes(getErrorCode(error) ?? ""),
                delegated: async () =>
                    await queryClient.fetchQuery(listDelegatedThreads.queryOptions(withUnlockProof({ threadId: threadId as Id<"threads"> }), once)),
                page: async (id, cursor) =>
                    await queryClient.fetchQuery(
                        getThreadModelUsage.queryOptions(withUnlockProof({ threadId: id as Id<"threads">, ...(cursor !== undefined && { cursor }) }), once),
                    ),
            });
        },
        queryKey: ["thread-cost", threadId],
        staleTime: 0,
    });

    if (isError) {
        return (
            <p className="text-destructive text-sm" role="alert">
                {t`Could not load the cost by model.`}
            </p>
        );
    }

    if (isPending) {
        return (
            <p aria-live="polite" className="text-muted-foreground text-sm" role="status">
                {t`Loading the cost by model…`}
            </p>
        );
    }

    const { models, subAgents, total, truncated, unread } = data;

    // A chat that spent nothing: the totals above say so already.
    if (models.length === 0 && unread === 0) {
        return null;
    }

    const hasDelegated = subAgents > 0;

    return (
        <section aria-label={t`Cost by model`} className="space-y-2">
            <Heading className="text-sm font-medium" fallbackLevel={3}>
                {t`Cost by model`}
            </Heading>
            {hasDelegated && (
                <p className="text-muted-foreground text-xs">
                    {/* eslint-disable-next-line no-restricted-syntax -- the macro compiles this to a message, not a string conversion */}
                    {t`${plural(subAgents, { one: "Includes the work of # sub-agent.", other: "Includes the work of # sub-agents." })}`}
                </p>
            )}
            {models.length > 0 && (
                <Table className="tabular-nums">
                    <TableHeader>
                        <TableRow>
                            <TableHead className="text-start">{t`Model`}</TableHead>
                            <TableHead className="text-end">{t`Tokens`}</TableHead>
                            {hasDelegated && <TableHead className="text-end">{t`Sub-agents`}</TableHead>}
                            <TableHead className="text-end">{t`Cost`}</TableHead>
                        </TableRow>
                    </TableHeader>
                    <TableBody>
                        {models.map((entry) => (
                            <TableRow key={entry.model ?? ""}>
                                <TableCell className="font-medium wrap-anywhere whitespace-normal">{entry.model ?? t`Unknown model`}</TableCell>
                                <TableCell className="text-end">{formatNumber(entry.tokens, locale)}</TableCell>
                                {hasDelegated && <TableCell className="text-end">{formatCostUsd(entry.delegatedMicrodollars)}</TableCell>}
                                <TableCell className="text-end">{costText(entry)}</TableCell>
                            </TableRow>
                        ))}
                    </TableBody>
                    <TableFooter>
                        <TableRow>
                            <TableHead className="text-start" scope="row">
                                {t`Total`}
                            </TableHead>
                            <TableCell className="text-end">{formatNumber(total.tokens, locale)}</TableCell>
                            {hasDelegated && <TableCell className="text-end">{formatCostUsd(total.delegatedMicrodollars)}</TableCell>}
                            <TableCell className="text-end">{costText(total)}</TableCell>
                        </TableRow>
                    </TableFooter>
                </Table>
            )}
            {total.unpricedSteps > 0 && <p className="text-muted-foreground text-xs">{t`≥ marks a total with steps that have no price.`}</p>}
            {total.byok && <p className="text-muted-foreground text-xs">{t`Includes replies billed to your own API key.`}</p>}
            {truncated && <p className="text-muted-foreground text-xs">{t`This chat did more work than is counted here.`}</p>}
            {unread > 0 && (
                <p className="text-muted-foreground text-xs">
                    {/* eslint-disable-next-line no-restricted-syntax -- the macro compiles this to a message, not a string conversion */}
                    {t`${plural(unread, {
                        one: "# sub-agent is not counted: its chat is locked, deleted or ran on a paired computer.",
                        other: "# sub-agents are not counted: their chats are locked, deleted or ran on a paired computer.",
                    })}`}
                </p>
            )}
        </section>
    );
};

export default ThreadCostBreakdown;
