import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { SlowTime, UsageNow as Now } from "@neore/client-runtime/device-usage";
import { causeOfNow, chatsOf } from "@neore/client-runtime/device-usage";
import { Button } from "@neore/ui/components/button";
import { Heading } from "@neore/ui/components/heading";
import { Skeleton } from "@neore/ui/components/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@neore/ui/components/toggle-group";
import { CheckCircleIcon, WarningIcon } from "@phosphor-icons/react";
import type { FC, ReactNode } from "react";
import { useState } from "react";

import type { ChatOf } from "../hooks/use-device-usage";
import { useUsageChats, useUsageNow, useUsagePast } from "../hooks/use-device-usage";
import { formatMemory } from "../lib/format";
import { APP_COLOR, chatColor, LEFT_COLOR, memorySegments } from "../lib/segments";
import { ChatName, useChatName } from "./chat-name";
import { MemoryBar } from "./memory-bar";
import ProcessDetails from "./process-details";
import ReadError, { NamesError } from "./read-error";
import { useSlowText } from "./slow-text";
import StopButton from "./stop-button";
import { slowKey } from "./usage-past";
import { UsageRow, UsageTable } from "./usage-table";

const Section: FC<{ action?: ReactNode; children: ReactNode; title: string }> = ({ action, children, title }) => (
    <section aria-label={title} className="space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
            <Heading className="text-sm font-medium" fallbackLevel={3}>
                {title}
            </Heading>
            {action}
        </div>
        {children}
    </section>
);

/** Only the state is announced as it changes: the figures beside it change every two seconds. */
const SummaryText: FC<{ children: ReactNode; icon: ReactNode; title: string }> = ({ children, icon, title }) => (
    <div className="flex items-start gap-3">
        {icon}
        <div className="min-w-0 space-y-0.5">
            <p className="font-medium" role="status">
                {title}
            </p>
            <p className="text-muted-foreground text-sm wrap-anywhere">{children}</p>
        </div>
    </div>
);

type Session = Now["sessions"][number];

/** Stops a chat: its reply and its agent. The chat stays, and its next message starts the agent again. */
const StopChat: FC<{ name: string; session: Session }> = ({ name, session }) => {
    const { i18n, t } = useLingui();
    const memory = formatMemory(session.memoryKb, i18n.locale || "en");
    const count = session.programs.length;

    return (
        <StopButton
            description={
                session.isBusy
                    ? t`This stops the reply and ends ${plural(count, { one: "# program", other: "# programs" })}, which frees about ${memory}. The chat and its files stay, and your next message starts the agent again.`
                    : t`This ends the idle agent and ${plural(count, { one: "its # program", other: "its # programs" })}, which frees about ${memory}. The chat and its files stay, and your next message starts the agent again.`
            }
            label={t`Stop ${name}`}
            sessionId={session.id}
            text={t`Stop`}
            title={t`Stop “${name}”?`}
        />
    );
};

/** Stops what one ended chat left running, or with several what all of them did. */
const StopLeft: FC<{ left: ReadonlyArray<Session>; name?: string }> = ({ left, name }) => {
    const { i18n, t } = useLingui();
    const memory = formatMemory(
        left.reduce((sum, session) => sum + session.memoryKb, 0),
        i18n.locale || "en",
    );
    const count = left.reduce((sum, session) => sum + session.programs.length, 0);

    return (
        <StopButton
            description={t`This ends ${plural(count, { one: "# program", other: "# programs" })}, which frees about ${memory}. A page or server that runs in it closes.`}
            label={name === undefined ? t`Stop all leftovers` : t`Stop what “${name}” left running`}
            {...(name !== undefined && { sessionId: left[0]?.id })}
            text={name === undefined ? t`Stop all` : t`Stop`}
            title={name === undefined ? t`Stop all leftovers?` : t`Stop what “${name}” left running?`}
        />
    );
};

/** The state of the computer in one sentence, and who has the most of what runs short. */
const Summary: FC<{ chatOf: ChatOf; now: Now }> = ({ chatOf, now }) => {
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";
    const nameOf = useChatName();
    const { neore } = memorySegments({ ...now, ...now.computer }, now.computer.totalMemoryKb);
    const kind = now.short.includes("memory") ? "memory" : now.short[0];
    const total = formatMemory(now.computer.totalMemoryKb, locale);
    const used = formatMemory(neore, locale);

    if (kind === undefined) {
        return (
            <SummaryText
                icon={<CheckCircleIcon aria-hidden="true" className="text-muted-foreground mt-0.5 size-5 shrink-0" />}
                title={t`This computer has room to spare`}
            >
                {t`Neore and its agents use ${used} of ${total}.`}
            </SummaryText>
        );
    }

    const { areOthersMore, chat } = causeOfNow(now, kind);
    const leftKb = now.sessions.reduce((sum, { isLeft, memoryKb }) => sum + (isLeft ? memoryKb : 0), 0);
    const left = formatMemory(leftKb, locale);
    const name = chat === undefined ? "" : nameOf(chatOf(chat.id));
    const amount = formatMemory(chat?.memoryKb ?? 0, locale);
    const blame = kind === "memory" ? t`“${name}” uses the most: ${amount} of ${total}.` : t`“${name}” uses the most.`;

    return (
        <SummaryText
            icon={<WarningIcon aria-hidden="true" className="text-warning-foreground mt-0.5 size-5 shrink-0" />}
            title={kind === "memory" ? t`Memory is almost full` : t`The processor is busy`}
        >
            {chat === undefined ? t`No chat uses enough to be the cause.` : blame}
            {areOthersMore && ` ${t`Other apps use more than Neore.`}`}
            {kind === "memory" && leftKb > 0 && ` ${t`Stopping leftovers would free ${left}.`}`}
        </SummaryText>
    );
};

const RecentProblems: FC<{ onOpen: (slow: SlowTime) => void }> = ({ onOpen }) => {
    const { t } = useLingui();
    const { data: past } = useUsagePast("week");
    const { titleOf, whenOf } = useSlowText();
    const recent = (past?.slow ?? []).toSorted((left, right) => right.from - left.from).slice(0, 3);

    if (recent.length === 0) {
        return null;
    }

    return (
        <Section title={t`Recent problems`}>
            <ul>
                {recent.map((slow) => {
                    const title = titleOf(slow);
                    const when = whenOf(slow);

                    return (
                        <li className="border-border/50 flex flex-wrap items-center justify-between gap-x-4 border-t py-1.5 text-sm" key={slowKey(slow)}>
                            <span>
                                <span className="block">{title}</span>
                                <span className="text-muted-foreground block text-xs">{when}</span>
                            </span>
                            <Button aria-label={t`See what happened: ${title}, ${when}`} className="px-0" onClick={() => onOpen(slow)} size="sm" variant="link">
                                {t`See what happened`}
                            </Button>
                        </li>
                    );
                })}
            </ul>
        </Section>
    );
};

const Figures: FC<{ now: Now }> = ({ now }) => {
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";
    const [sortBy, setSortBy] = useState<"cpu" | "memoryKb">("memoryKb");
    const chats = useUsageChats(now.sessions.map(({ id }) => id));
    const { chatOf } = chats;
    const nameOf = useChatName();
    const { free, neore, others, segments } = memorySegments({ ...now, ...now.computer }, now.computer.totalMemoryKb);
    // A chat keeps the colour it has in the bar, however the list is sorted.
    const colors = new Map(chatsOf(now, "memoryKb").map(({ id }, index) => [id, chatColor(index)]));
    const listed = chatsOf(now, sortBy);
    const left = now.sessions.filter(({ isLeft }) => isLeft).toSorted((one, other) => other[sortBy] - one[sortBy]);
    const [ours, theirs, unused] = [neore, others, free].map((kb) => formatMemory(kb, locale)) as [string, string, string];

    return (
        <>
            <Summary chatOf={chatOf} now={now} />
            <NamesError chats={chats} />
            <div className="space-y-2">
                <MemoryBar label={t`Memory: Neore and its agents ${ours}, other apps ${theirs}, free ${unused}`} segments={segments} />
                <p aria-hidden="true" className="text-muted-foreground flex flex-wrap justify-between gap-x-4 text-xs tabular-nums">
                    <span>{t`Neore and its agents ${ours}`}</span>
                    <span>{t`Other apps ${theirs}`}</span>
                    <span>{t`Free ${unused}`}</span>
                </p>
            </div>

            <Section
                action={
                    listed.length > 1 && (
                        <ToggleGroup
                            aria-label={t`Sort by`}
                            onValueChange={(value) => {
                                const next = (value as string[])[0];

                                if (next === "cpu" || next === "memoryKb") {
                                    setSortBy(next);
                                }
                            }}
                            size="sm"
                            value={[sortBy]}
                            variant="outline"
                        >
                            <ToggleGroupItem value="memoryKb">{t({ context: "computer", message: "Memory" })}</ToggleGroupItem>
                            <ToggleGroupItem value="cpu">{t`Processor`}</ToggleGroupItem>
                        </ToggleGroup>
                    )
                }
                title={t`Chats`}
            >
                {listed.length === 0 ? (
                    <p className="text-muted-foreground py-2 text-sm">{t`No coding agent runs on this computer now.`}</p>
                ) : (
                    <UsageTable label={t`Chats`}>
                        {listed.map((session) => {
                            const chat = chatOf(session.id);
                            const agent = session.agentName ?? chat?.agentLabel ?? "";

                            return (
                                <UsageRow
                                    action={<StopChat name={nameOf(chat)} session={session} />}
                                    at={now.at}
                                    color={colors.get(session.id) ?? LEFT_COLOR}
                                    cpu={session.cpu}
                                    detail={session.isBusy ? t`${agent}, working` : t`${agent}, idle`}
                                    key={session.id}
                                    memoryKb={session.memoryKb}
                                    name={nameOf(chat)}
                                    programs={session.programs}
                                    sortBy={sortBy}
                                    title={<ChatName chat={chat} />}
                                />
                            );
                        })}
                    </UsageTable>
                )}
            </Section>

            {left.length > 0 && (
                <Section action={left.length > 1 && <StopLeft left={left} />} title={t`Left over from ended chats`}>
                    <UsageTable isPlain label={t`Left over from ended chats`}>
                        {left.map((session) => {
                            const chat = chatOf(session.id);

                            return (
                                <UsageRow
                                    action={<StopLeft left={[session]} name={nameOf(chat)} />}
                                    at={now.at}
                                    color={LEFT_COLOR}
                                    cpu={session.cpu}
                                    detail={t`The chat's agent has ended, and these still run`}
                                    key={session.id}
                                    memoryKb={session.memoryKb}
                                    name={nameOf(chat)}
                                    programs={session.programs}
                                    sortBy={sortBy}
                                    title={<ChatName chat={chat} />}
                                />
                            );
                        })}
                    </UsageTable>
                </Section>
            )}

            <Section title={t`Neore itself`}>
                <UsageTable isPlain label={t`Neore itself`}>
                    <UsageRow
                        at={now.at}
                        color={APP_COLOR}
                        cpu={now.app.cpu}
                        memoryKb={now.app.memoryKb}
                        name={t`Neore itself`}
                        programs={now.app.programs}
                        sortBy={sortBy}
                        title={t`App window, helpers and terminals`}
                    />
                </UsageTable>
            </Section>
        </>
    );
};

/** What the chats on this computer use now. */
const UsageNow: FC<{ onOpen: (slow: SlowTime) => void }> = ({ onOpen }) => {
    const { t } = useLingui();
    const { data: now, error, isError, isFetching, refetch } = useUsageNow();

    return (
        <div className="space-y-6">
            {/* Mounted all along, so that it is heard. */}
            <p className="sr-only" role="status">
                {now === undefined && !isError && t`Measuring…`}
            </p>
            {isError && (
                <ReadError error={error} isFetching={isFetching} message={t`Neore could not read what the programs on this computer use.`} onRetry={refetch} />
            )}
            {now === undefined && !isError && (
                <div aria-hidden="true" className="space-y-4">
                    <Skeleton className="h-10 w-2/3" />
                    <Skeleton className="h-3 w-full" />
                    <Skeleton className="h-32 w-full" />
                </div>
            )}
            {now !== undefined && !isError && <Figures now={now} />}
            <RecentProblems onOpen={onOpen} />
            {now !== undefined && !isError && <ProcessDetails programs={[...now.app.programs, ...now.sessions.flatMap(({ programs }) => programs)]} />}
        </div>
    );
};

export default UsageNow;
