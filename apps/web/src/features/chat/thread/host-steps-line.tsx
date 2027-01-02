"use client";

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { FOLD_TRIGGER_CLASS, FoldLabel } from "@neore/chat-ui/chat/fold-row";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@neore/ui/components/collapsible";
import cn from "@neore/ui/utils/cn";
import { formatNumber } from "@neore/ui/utils/locale-format";
import type { FC } from "react";
import { useState } from "react";

import type { UIMessage } from "@/lib/agent";

type Steps = NonNullable<UIMessage["hostSteps"]>;

/** A length of time in the reader's own units: seconds, then minutes and seconds, then hours and minutes. A part of zero is left out. */
const formatDuration = (ms: number, locale: string): string => {
    const total = Math.max(1, Math.round(ms / 1000));
    const parts: [number, string][] =
        total < 3600
            ? [
                  [Math.floor(total / 60), "minute"],
                  [total % 60, "second"],
              ]
            : [
                  [Math.floor(total / 3600), "hour"],
                  [Math.floor((total % 3600) / 60), "minute"],
              ];

    return parts
        .filter(([value]) => value > 0)
        .map(([value, unit]) => formatNumber(value, locale, { style: "unit", unit, unitDisplay: "short" }))
        .join(" ");
};

/**
 * Above a coding agent's reply: how many steps its turn took, and how long the turn was where that is known, closed; under it what kinds completed and
 * how many did not. Counts only, which is all the backend keeps (`acp/lib/reply-steps.ts`), and it sends them to the chat's owner alone. The length is
 * the computer's own, waiting for the person included, so the words never say the agent worked all that time.
 */
const HostStepsLine: FC<{ steps: Steps }> = ({ steps }) => {
    const { i18n, t } = useLingui();
    const [isOpen, setOpen] = useState(false);

    // In the order they are listed. A message each, so a translator owns every plural form.
    const words: Record<keyof Steps["kinds"], (count: number) => string> = {
        read: (count) => t({ message: plural(count, { one: "# file read", other: "# files read" }) }),
        execute: (count) => t({ message: plural(count, { one: "# command run", other: "# commands run" }) }),
        edit: (count) => t({ message: plural(count, { one: "# edit", other: "# edits" }) }),
        delete: (count) => t({ message: plural(count, { one: "# file deleted", other: "# files deleted" }) }),
        move: (count) => t({ message: plural(count, { one: "# file moved", other: "# files moved" }) }),
        search: (count) => t({ message: plural(count, { one: "# search", other: "# searches" }) }),
        fetch: (count) => t({ message: plural(count, { one: "# page fetched", other: "# pages fetched" }) }),
        think: (count) => t({ message: plural(count, { one: "# thinking step", other: "# thinking steps" }) }),
        other: (count) => t({ message: plural(count, { one: "# other step", other: "# other steps" }) }),
    };
    const kinds = (Object.keys(words) as (keyof Steps["kinds"])[]).flatMap((kind) => {
        const count = steps.kinds[kind];

        return count === undefined ? [] : [{ count, text: words[kind](count) }];
    });
    const { declined, failed, unfinished } = steps;
    const total = kinds.reduce((sum, { count }) => sum + count, declined + failed + unfinished);

    if (total === 0) {
        return null;
    }

    const { durationMs } = steps;
    const summaryOf = (): string => {
        if (durationMs === undefined) {
            return t({ message: plural(total, { one: "# step", other: "# steps" }) });
        }

        const duration = formatDuration(durationMs, i18n.locale);

        return t({ message: plural(total, { one: `# step · ${duration}`, other: `# steps · ${duration}` }) });
    };
    const listed = [
        ...kinds.map(({ text }) => text),
        ...(failed > 0 ? [t({ message: plural(failed, { one: "# failed", other: "# failed" }) })] : []),
        ...(declined > 0 ? [t({ message: plural(declined, { one: "# declined", other: "# declined" }) })] : []),
        ...(unfinished > 0 ? [t({ message: plural(unfinished, { one: "# not finished", other: "# not finished" }) })] : []),
    ];

    return (
        <Collapsible className="mb-3" onOpenChange={setOpen} open={isOpen}>
            <CollapsibleTrigger className={cn(FOLD_TRIGGER_CLASS, "text-start")}>
                <FoldLabel isOpen={isOpen} label={summaryOf()} mirrorsInRtl />
            </CollapsibleTrigger>
            <CollapsibleContent>
                <p className="text-muted-foreground ps-6 pt-1 text-xs">
                    {new Intl.ListFormat(i18n.locale, { style: "narrow", type: "conjunction" }).format(listed)}
                </p>
            </CollapsibleContent>
        </Collapsible>
    );
};

export default HostStepsLine;
