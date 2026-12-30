import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { Period, SlowTime, UsagePast as Past } from "@neore/client-runtime/device-usage";
import { Button } from "@neore/ui/components/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "@neore/ui/components/empty";
import { Heading } from "@neore/ui/components/heading";
import { Skeleton } from "@neore/ui/components/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@neore/ui/components/toggle-group";
import cn from "@neore/ui/utils/cn";
import type { FC } from "react";
import { use, useEffect, useRef } from "react";

import { openLocalWindow } from "@/lib/native/open-local-window";

import type { ChatOf } from "../hooks/use-device-usage";
import { useUsageChats, useUsagePast } from "../hooks/use-device-usage";
import { UsageComputerContext } from "../hooks/use-usage-computers";
import { formatMemory, formatShare } from "../lib/format";
import { programLabel } from "../lib/programs";
import { APP_COLOR, chatColor, LEFT_COLOR, memorySegments } from "../lib/segments";
import { ChatName, useChatName } from "./chat-name";
import { MemoryBar, Swatch } from "./memory-bar";
import PastChart from "./past-chart";
import ReadError, { NamesError } from "./read-error";
import { useSlowText } from "./slow-text";

export interface PastView {
    /** Set by a way in from elsewhere: what is open then takes the focus, as the button that led here is gone. */
    isFocused?: boolean;
    period: Period;
    /** The slow time that is open ({@link slowKey}). */
    slow?: string;
}

/** Memory and the processor can run short in the same moment. */
export const slowKey = ({ from, kind }: SlowTime): string => `${kind}${String(from)}`;

const PERIODS: ReadonlyArray<unknown> = ["hour", "day", "week"] satisfies Period[];

const isPeriod = (value: unknown): value is Period => PERIODS.includes(value);

/** Opens the local window of the app this page runs in: no other device can. */
const SettingsButton: FC = () => {
    const { t } = useLingui();

    return (
        <Button
            onClick={() => {
                openLocalWindow().catch(() => undefined);
            }}
            size="sm"
            variant="outline"
        >
            {t`Open device settings`}
        </Button>
    );
};

const FIGURE = "py-1.5 ps-3 text-end text-sm whitespace-nowrap tabular-nums";

/** What was used at the worst moment of a slow time, and by whom. */
const WhatHappened: FC<{ chatOf: ChatOf; isFocused: boolean; slow: SlowTime; totalMemoryKb: number }> = ({ chatOf, isFocused, slow, totalMemoryKb }) => {
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";
    const nameOf = useChatName();
    const { titleOf, whenOf } = useSlowText();
    const { app, programs, sessions } = slow.worst;
    const { free, neore, others, segments } = memorySegments(slow.worst, totalMemoryKb);
    const byMemory = sessions.toSorted((left, right) => right.memoryKb - left.memoryKb);
    const colors = new Map(byMemory.filter(({ isLeft }) => !isLeft).map(({ id }, index) => [id, chatColor(index)]));
    const listed = slow.kind === "memory" ? byMemory : sessions.toSorted((left, right) => right.cpu - left.cpu);
    const cause = slow.sessionId === undefined ? "" : nameOf(chatOf(slow.sessionId));
    const [ours, theirs, unused] = [neore, others, free].map((kb) => formatMemory(kb, locale)) as [string, string, string];
    const names = programs.map(({ name }) => {
        const label = programLabel(name);

        return label === undefined ? name : `${i18n._(label)} (${name})`;
    });
    const list = new Intl.ListFormat(locale).format(new Set(names));
    const region = useRef<HTMLElement>(null);

    useEffect(() => {
        if (isFocused) {
            region.current?.focus();
        }
    }, [isFocused]);

    return (
        <section
            aria-label={titleOf(slow)}
            className="bg-muted/40 focus-visible:ring-ring/30 space-y-3 rounded-lg p-4 outline-none focus-visible:ring-[2px]"
            ref={region}
            tabIndex={-1}
        >
            <div className="space-y-0.5">
                <Heading className="text-sm font-medium" fallbackLevel={3}>
                    {titleOf(slow)}
                </Heading>
                <p className="text-muted-foreground text-xs">{whenOf(slow)}</p>
            </div>
            <p className="text-sm">
                {slow.sessionId === undefined ? t`No chat used enough to be the cause.` : t`“${cause}” used the most.`}
                {slow.areOthersMore && ` ${t`Other apps used more than Neore.`}`}
                {list !== "" && ` ${t`The heaviest programs were ${list}.`}`}
            </p>
            <MemoryBar label={t`Memory: Neore and its agents ${ours}, other apps ${theirs}, free ${unused}`} segments={segments} />
            <table aria-label={t`What was running`} className="w-full">
                <thead>
                    <tr className="text-muted-foreground text-xs">
                        <th className="text-start font-normal" scope="col">{t`What was running`}</th>
                        <th className="ps-3 text-end font-normal" scope="col">{t`Processor`}</th>
                        <th className="ps-3 text-end font-normal" scope="col">
                            {t({ context: "computer", message: "Memory" })}
                        </th>
                    </tr>
                </thead>
                <tbody>
                    {listed.map((session) => (
                        <tr className="border-border/50 border-t" key={`${session.id}${String(session.isLeft)}`}>
                            <th className="w-full py-1.5 text-start text-sm font-normal" scope="row">
                                <span className="flex items-baseline gap-2 wrap-anywhere">
                                    <Swatch color={session.isLeft ? LEFT_COLOR : (colors.get(session.id) ?? LEFT_COLOR)} />
                                    <span>
                                        <ChatName chat={chatOf(session.id)} />
                                        {session.isLeft && <span className="text-muted-foreground"> {t`(left over)`}</span>}
                                    </span>
                                </span>
                            </th>
                            <td className={FIGURE}>{formatShare(session.cpu, locale)}</td>
                            <td className={FIGURE}>{formatMemory(session.memoryKb, locale)}</td>
                        </tr>
                    ))}
                    <tr className="border-border/50 border-t">
                        <th className="py-1.5 text-start text-sm font-normal" scope="row">
                            <span className="flex items-baseline gap-2">
                                <Swatch color={APP_COLOR} />
                                {t`Neore itself`}
                            </span>
                        </th>
                        <td className={FIGURE}>{formatShare(app.cpu, locale)}</td>
                        <td className={FIGURE}>{formatMemory(app.memoryKb, locale)}</td>
                    </tr>
                </tbody>
            </table>
        </section>
    );
};

const Shown: FC<{ onView: (view: PastView) => void; past: Past; view: PastView }> = ({ onView, past, view }) => {
    const { t } = useLingui();
    const { titleOf, whenOf } = useSlowText();
    const nameOf = useChatName();
    const slow = past.slow.toSorted((left, right) => right.from - left.from);
    const open = slow.find((one) => slowKey(one) === view.slow) ?? slow[0];
    const chats = useUsageChats([...(open?.worst.sessions.map(({ id }) => id) ?? []), ...slow.flatMap(({ sessionId }) => sessionId ?? [])]);
    const { chatOf } = chats;
    const count = slow.length;
    /* eslint-disable no-restricted-syntax -- not a conversion to a string: a bare `plural()` compiles to the global i18n, which this app never activates */
    const summary = count === 0 ? t`No slow time` : t`${plural(count, { one: "# slow time", other: "# slow times" })}`;
    /* eslint-enable no-restricted-syntax */

    return (
        <>
            <p className="text-sm font-medium" role="status">
                {summary}
            </p>
            <NamesError chats={chats} />
            <PastChart bars={past.bars} period={past.period} />
            {count > 0 && (
                <ul className="space-y-1">
                    {slow.map((one) => (
                        <li key={slowKey(one)}>
                            <button
                                aria-pressed={one === open}
                                className={cn(
                                    "hover:bg-muted focus-visible:ring-ring flex w-full flex-wrap items-baseline justify-between gap-x-4 rounded-md px-2 py-1.5 text-start text-sm focus-visible:ring-2 focus-visible:outline-none",
                                    one === open && "bg-muted",
                                )}
                                onClick={() => onView({ period: past.period, slow: slowKey(one) })}
                                type="button"
                            >
                                <span>{titleOf(one)}</span>
                                <span className="text-muted-foreground text-xs">
                                    {[one.sessionId === undefined ? undefined : nameOf(chatOf(one.sessionId)), whenOf(one)].filter(Boolean).join(" · ")}
                                </span>
                            </button>
                        </li>
                    ))}
                </ul>
            )}
            {open !== undefined && <WhatHappened chatOf={chatOf} isFocused={view.isFocused === true} slow={open} totalMemoryKb={past.totalMemoryKb} />}
        </>
    );
};

/** When this computer was slow in the past week, and what ran then. */
const UsagePast: FC<{ onView: (view: PastView) => void; view: PastView }> = ({ onView, view }) => {
    const { t } = useLingui();
    const { isHere } = use(UsageComputerContext);
    const { data: past, error, isError, isFetching, refetch } = useUsagePast(view.period);
    const isEmpty = past !== undefined && past.slow.length === 0 && past.bars.every(({ used }) => used === undefined);

    const failed = isError && (
        <ReadError error={error} isFetching={isFetching} message={t`Neore could not read the history of this computer.`} onRetry={refetch} />
    );

    if (past?.isKept === false) {
        return (
            <div className="space-y-5">
                {failed}
                <Empty>
                    <EmptyHeader>
                        <EmptyTitle>{t`Nothing is kept on this computer`}</EmptyTitle>
                        <EmptyDescription>
                            {t`Turn on “Keep 7 days of what the coding agents use” in the device settings to see later when this computer was slow, and why.`}
                        </EmptyDescription>
                    </EmptyHeader>
                    {isHere && (
                        <EmptyContent>
                            <SettingsButton />
                        </EmptyContent>
                    )}
                </Empty>
            </div>
        );
    }

    return (
        <div className="space-y-5">
            <ToggleGroup
                aria-label={t`Period`}
                onValueChange={(value) => {
                    const period = (value as string[])[0];

                    if (isPeriod(period)) {
                        onView({ period });
                    }
                }}
                size="sm"
                value={[view.period]}
                variant="outline"
            >
                <ToggleGroupItem value="hour">{t`1 hour`}</ToggleGroupItem>
                <ToggleGroupItem value="day">{t`Today`}</ToggleGroupItem>
                <ToggleGroupItem value="week">{t`7 days`}</ToggleGroupItem>
            </ToggleGroup>
            {/* Mounted all along, so that it is heard. */}
            <p className="sr-only" role="status">
                {past === undefined && !isError && t`Loading…`}
            </p>
            {failed}
            {past === undefined && !isError && <Skeleton aria-hidden="true" className="h-48 w-full" />}
            {isEmpty && (
                <Empty>
                    <EmptyHeader>
                        <EmptyTitle>{t`Nothing measured in this time`}</EmptyTitle>
                        <EmptyDescription>{t`This computer measures once a minute while a coding agent runs.`}</EmptyDescription>
                    </EmptyHeader>
                </Empty>
            )}
            {past !== undefined && !isEmpty && <Shown onView={onView} past={past} view={view} />}
            <div className="text-muted-foreground flex flex-wrap items-center justify-between gap-3 text-xs">
                <span>{t`Measured once a minute while an agent runs. Kept on this computer for 7 days.`}</span>
                {isHere && <SettingsButton />}
            </div>
        </div>
    );
};

export default UsagePast;
