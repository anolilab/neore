import { useLingui } from "@lingui/react/macro";
import type { UsageProgram } from "@neore/client-runtime/device-usage";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@neore/ui/components/collapsible";
import { CaretRightIcon } from "@phosphor-icons/react";
import type { FC } from "react";

import { formatMemory, formatRate, formatShare } from "../lib/format";
import { programTree } from "../lib/programs";

const CELL = "py-1 ps-4 text-end whitespace-nowrap tabular-nums";

/** Every program Neore and its agents run, each under the one that started it, with what it reads from and writes to the disk. */
const ProcessDetails: FC<{ programs: ReadonlyArray<UsageProgram> }> = ({ programs }) => {
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";

    return (
        <Collapsible>
            <CollapsibleTrigger className="group text-muted-foreground hover:text-foreground flex items-center gap-1.5 text-sm">
                <CaretRightIcon aria-hidden="true" className="size-3 transition-transform group-data-panel-open:rotate-90 rtl:-scale-x-100" />
                {t`Technical details`}
            </CollapsibleTrigger>
            <CollapsibleContent>
                {/* Scrolls by itself: names and numbers in one line need more room than a phone has. */}
                <div
                    aria-label={t`Programs and what started them`}
                    className="focus-visible:ring-ring/30 mt-3 max-h-96 overflow-auto rounded-md border px-3 py-2 outline-none focus-visible:ring-[2px]"
                    role="region"
                    // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrollable region takes focus to be scrolled by keyboard
                    tabIndex={0}
                >
                    <table className="w-full text-xs">
                        <thead>
                            <tr className="text-muted-foreground">
                                <th className="py-1 text-start font-normal" scope="col">{t`Program`}</th>
                                <th className="py-1 ps-4 text-end font-normal" scope="col">{t`Process ID`}</th>
                                <th className="py-1 ps-4 text-end font-normal" scope="col">{t`Processor`}</th>
                                <th className="py-1 ps-4 text-end font-normal" scope="col">
                                    {t({ context: "computer", message: "Memory" })}
                                </th>
                                <th className="py-1 ps-4 text-end font-normal" scope="col">{t`Disk read`}</th>
                                <th className="py-1 ps-4 text-end font-normal" scope="col">{t`Disk written`}</th>
                            </tr>
                        </thead>
                        <tbody>
                            {programTree(programs).map(({ depth, program }) => (
                                <tr key={program.pid}>
                                    <th
                                        className="py-1 text-start font-normal whitespace-nowrap"
                                        scope="row"
                                        style={{ paddingInlineStart: `${String(Math.min(depth, 8) * 0.75)}rem` }}
                                    >
                                        {program.name}
                                    </th>
                                    <td className={CELL}>{program.pid}</td>
                                    <td className={CELL}>{formatShare(program.cpu, locale)}</td>
                                    <td className={CELL}>{formatMemory(program.memoryKb, locale)}</td>
                                    <td className={CELL}>{program.readRate === undefined ? "–" : formatRate(program.readRate, locale)}</td>
                                    <td className={CELL}>{program.writeRate === undefined ? "–" : formatRate(program.writeRate, locale)}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            </CollapsibleContent>
        </Collapsible>
    );
};

export default ProcessDetails;
