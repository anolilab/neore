import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { UsageProgram } from "@neore/client-runtime/device-usage";
import { groupPrograms } from "@neore/client-runtime/device-usage";
import { Button } from "@neore/ui/components/button";
import cn from "@neore/ui/utils/cn";
import { CaretRightIcon } from "@phosphor-icons/react";
import type { FC, ReactNode } from "react";
import { useId, useState } from "react";

import { formatLasting, formatMemory, formatShare } from "../lib/format";
import { programLabel } from "../lib/programs";
import { Swatch } from "./memory-bar";

/** One width in every table, so that the figures of all stand under each other. */
const FIGURE = "w-20 min-w-20 py-2 ps-3 text-end align-top text-sm whitespace-nowrap tabular-nums";
/** Left out on a phone, where the name needs the room. */
const RUNNING = "text-muted-foreground hidden sm:table-cell";

/** `isPlain` leaves the column heads to screen readers, under a table that shows the same ones. */
export const UsageTable: FC<{ children: ReactNode; isPlain?: boolean; label: string }> = ({ children, isPlain = false, label }) => {
    const { t } = useLingui();

    return (
        <table aria-label={label} className="w-full border-collapse">
            <thead className={cn(isPlain && "sr-only")}>
                <tr className="text-muted-foreground text-xs">
                    <th className="py-1.5 text-start font-normal" scope="col">
                        {t`Name`}
                    </th>
                    <th className="w-20 py-1.5 ps-3 text-end font-normal" scope="col">
                        {t`Processor`}
                    </th>
                    <th className="w-20 py-1.5 ps-3 text-end font-normal" scope="col">
                        {t({ context: "computer", message: "Memory" })}
                    </th>
                    <th className="hidden w-20 py-1.5 ps-3 text-end font-normal sm:table-cell" scope="col">
                        {t`Running`}
                    </th>
                    <th className="hidden w-20 sm:table-cell" scope="col">
                        <span className="sr-only">{t`Stop`}</span>
                    </th>
                </tr>
            </thead>
            {children}
        </table>
    );
};

interface UsageRowProps {
    /** The button that stops it: beside the figures, or under the name on a phone. */
    action?: ReactNode;
    at: number;
    color: string;
    cpu: number;
    detail?: string;
    memoryKb: number;
    /** What the programs belong to, for the name of the button that shows them. */
    name: string;
    programs: ReadonlyArray<UsageProgram>;
    sortBy: "cpu" | "memoryKb";
    title: ReactNode;
}

/** One chat, leftover or the app: its figures, and under it on demand what they are made of. */
export const UsageRow: FC<UsageRowProps> = ({ action, at, color, cpu, detail, memoryKb, name, programs, sortBy, title }) => {
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";
    const [isOpen, setIsOpen] = useState(false);
    const groupsId = useId();
    const groups = groupPrograms(programs, sortBy);
    // What ended since the last look is in the figure of the chat, and has no program to its name any more.
    const ended = cpu - programs.reduce((sum, program) => sum + program.cpu, 0);
    const startedAt = Math.min(...programs.map((program) => program.startedAt));

    return (
        <>
            <tbody>
                <tr className="border-border/50 border-t">
                    <th className="py-2 text-start align-top font-normal" scope="row">
                        <span className="flex min-w-0 items-start gap-1.5">
                            <Button
                                aria-controls={groupsId}
                                aria-expanded={isOpen}
                                aria-label={t`Programs of ${name}`}
                                className="-ms-1.5 size-6 shrink-0 pointer-coarse:size-11"
                                disabled={programs.length === 0}
                                onClick={() => setIsOpen(!isOpen)}
                                size="icon-sm"
                                variant="ghost"
                            >
                                <CaretRightIcon
                                    aria-hidden="true"
                                    className={cn("size-3 transition-transform rtl:-scale-x-100", isOpen && "rotate-90 rtl:rotate-90")}
                                />
                            </Button>
                            <span className="mt-2 flex">
                                <Swatch color={color} />
                            </span>
                            <span className="min-w-0 space-y-0.5 ps-0.5">
                                <span className="block text-sm font-medium wrap-anywhere">{title}</span>
                                {detail !== undefined && <span className="text-muted-foreground block text-xs">{detail}</span>}
                                {action !== undefined && <span className="block pt-1 sm:hidden">{action}</span>}
                            </span>
                        </span>
                    </th>
                    <td className={FIGURE}>{formatShare(cpu, locale)}</td>
                    <td className={FIGURE}>{formatMemory(memoryKb, locale)}</td>
                    <td className={cn(FIGURE, RUNNING)}>{programs.length > 0 && formatLasting(at - startedAt, locale)}</td>
                    <td className="hidden w-20 py-1.5 ps-3 text-end align-top sm:table-cell">{action}</td>
                </tr>
            </tbody>
            <tbody hidden={!isOpen} id={groupsId}>
                {groups.map((group) => {
                    const label = programLabel(group.name);
                    const program = label === undefined ? group.name : `${i18n._(label)} (${group.name})`;
                    const { count } = group;

                    return (
                        <tr key={group.name}>
                            <th className="py-1 ps-10 text-start text-xs font-normal wrap-anywhere" scope="row">
                                {count === 1 ? program : t`${program}, ${plural(count, { one: "# time", other: "# times" })}`}
                            </th>
                            <td className={cn(FIGURE, "py-1 text-xs")}>{formatShare(group.cpu, locale)}</td>
                            <td className={cn(FIGURE, "py-1 text-xs")}>{formatMemory(group.memoryKb, locale)}</td>
                            <td className={cn(FIGURE, RUNNING, "py-1 text-xs")}>{formatLasting(at - group.startedAt, locale)}</td>
                        </tr>
                    );
                })}
                {ended >= 0.001 && (
                    <tr>
                        <th className="py-1 ps-10 text-start text-xs font-normal" scope="row">
                            {t`Programs that have ended`}
                        </th>
                        <td className={cn(FIGURE, "py-1 text-xs")}>{formatShare(ended, locale)}</td>
                        <td className={cn(FIGURE, "py-1 text-xs")}>{formatMemory(0, locale)}</td>
                        <td className={cn(FIGURE, RUNNING, "py-1 text-xs")}>–</td>
                    </tr>
                )}
            </tbody>
        </>
    );
};
