"use client";

import { useLingui } from "@lingui/react/macro";
import type { DelegationLeft, LimitRow, LimitsOutput } from "@neore/backend/chat/limits-output";
import { formatDateTime, formatNumber } from "@neore/ui/utils/locale-format";
import { GaugeIcon } from "@phosphor-icons/react";
import type { FC } from "react";

interface LimitsWidgetProps {
    output: LimitsOutput;
}

type State = DelegationLeft["state"] | LimitRow["state"] | LimitsOutput["credits"]["state"];

/** What `checkLimits` read: how much of each limit is left and when it resets, or only whether there is room in a chat others can read. */
const LimitsWidget: FC<LimitsWidgetProps> = ({ output }) => {
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";

    const names: Record<LimitRow["limit"], string> = {
        backgroundMessages: t`Messages in the background`,
        browserActions: t`Browser actions`,
        deepResearch: t`Deep research`,
        images: t`Images`,
        messages: t`Text messages`,
        music: t`Music clips`,
        sandboxRuns: t`Code runs`,
        taskRuns: t`Task rounds`,
        videos: t`Videos`,
        workerMessages: t`Messages to workers`,
    };
    const states: Record<State, string> = {
        available: t`Available`,
        not_allowed: t`Not available`,
        not_charged: t`Not charged`,
        refused: t`Not available now`,
        unknown: t`Unknown`,
        unlimited: t`Unlimited`,
        used_up: t`Used up`,
    };

    const amount = ({ cap, left, state }: { cap?: number; left?: number; state: State }): string => {
        if (cap === undefined || left === undefined) {
            return states[state];
        }

        const total = formatNumber(cap, locale);
        const rest = formatNumber(left, locale);

        return t`${rest} of ${total} left`;
    };
    const startable = ({ canStartNow, state }: DelegationLeft): string => {
        if (canStartNow === undefined || state !== "available") {
            return states[state];
        }

        const count = formatNumber(canStartNow, locale);

        return t`${count} can start now`;
    };

    const rows: { label: string; note?: string; resetsAt?: number; value: string }[] = [
        ...output.limits.map((row) => {
            return { label: names[row.limit], resetsAt: row.resetsAt, value: amount(row) };
        }),
        { label: t`Sub-agents`, note: output.subAgents.reason, value: startable(output.subAgents) },
        { label: t`Coding agents`, note: output.codingAgents.reason, value: startable(output.codingAgents) },
        ...(output.space === "organization" ? [{ label: t`Credits`, resetsAt: output.credits.resetsAt, value: amount(output.credits) }] : []),
    ];

    return (
        <section aria-label={t`Limits`} className="surface-flat my-2 w-full max-w-sm rounded-xl p-4">
            <div className="mb-3 flex items-center gap-2">
                <GaugeIcon aria-hidden="true" className="text-muted-foreground size-4" />
                <h3 className="text-sm font-semibold">{t`Limits`}</h3>
            </div>
            <dl className="space-y-2">
                {rows.map(({ label, note, resetsAt, value }) => {
                    const at = resetsAt === undefined ? "" : formatDateTime(resetsAt, locale, { dateStyle: "medium", timeStyle: "short" });

                    return (
                        <div className="flex flex-wrap items-baseline justify-between gap-x-4 text-sm" key={label}>
                            <dt>{label}</dt>
                            <dd className="text-muted-foreground tabular-nums">{value}</dd>
                            {at !== "" && <dd className="text-muted-foreground w-full text-xs">{t`Resets ${at}`}</dd>}
                            {note !== undefined && <dd className="text-muted-foreground w-full text-xs">{note}</dd>}
                        </div>
                    );
                })}
            </dl>
            {output.numbersWithheld && (
                <p className="text-muted-foreground mt-3 text-xs">{t`The numbers are left out because other people can read this chat.`}</p>
            )}
        </section>
    );
};

export default LimitsWidget;
