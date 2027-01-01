import type { SlowKind, UsageNow, UsageReader } from "@neore/client-runtime/device-usage";
import { causeOfNow, chatsOf, groupPrograms } from "@neore/client-runtime/device-usage";
import type { ReactNode } from "react";
import { useCallback, useState } from "react";
import { Alert, Text, View } from "react-native";

import { fill } from "@/chat/collections/text";
import { COLORS } from "@/lib/colors";
import { withCatch } from "@/lib/guarded";
import { useWriteControl } from "@/offline/offline-context";
import { settleQuietly } from "@/offline/quietly";

import { chatName } from "./chat-name";
import { formatMemory, formatShare, QUIET } from "./format";
import { ActionButton, ReadFailed } from "./parts";
import type { DiagnosticsText } from "./text";
import type { ChatOf } from "./use-usage";
import { failureOf, useUsage, useUsageChats } from "./use-usage";

/** The computer measures fast until 15 seconds after the last question; each one goes over the server and back. */
const EVERY_MS = 4000;
const PROGRAMS_SHOWN = 3;

type Session = UsageNow["sessions"][number];

/** What a Stop is for: one session, or without an id all that ended ones left. */
interface Stopping {
    description: string;
    /** Whose, for the second question: another screen may be open by then. */
    name: string;
    sessionId?: string;
    title: string;
}

/** Asks first, and a second time before anything is forced. */
const useStop = (reader: UsageReader, readAgain: () => void, text: DiagnosticsText): { isStopping: boolean; stop: (what: Stopping) => void } => {
    const [isStopping, setIsStopping] = useState(false);

    const ask = (what: Stopping, isForced: boolean): void => {
        const run = async (): Promise<void> => {
            setIsStopping(true);

            const outcome = await withCatch(
                async () => await reader.stop({ force: isForced, ...what.sessionId !== undefined && { sessionId: what.sessionId } }),
                (error) => { return { failure: failureOf(error) }; },
            );

            setIsStopping(false);
            readAgain();

            if (typeof outcome === "object") {
                // It may have been stopped all the same: the list says so with the next look.
                Alert.alert(outcome.failure === "unreachable" ? text.stopUnknown : text.stopFailed);
            } else if (outcome === "running") {
                ask({ ...what, description: `${what.name}: ${text.forceDescription}`, title: text.forceTitle }, true);
            } else if (outcome !== "ended") {
                Alert.alert(outcome === "gone" ? text.gone : text.refused);
            }
        };

        Alert.alert(what.title, what.description, [
            { style: "cancel", text: text.cancel },
            { onPress: () => settleQuietly(run()), style: "destructive", text: isForced ? text.force : text.stop },
        ]);
    };

    return { isStopping, stop: (what) => ask(what, false) };
};

/** Memory as one line: Neore and its agents, other apps, and what is free. The words beside it say the same. */
const MemoryBar = ({ free, others, ours }: { free: number; others: number; ours: number }) => (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ borderColor: COLORS.edge, borderRadius: 4, borderWidth: 1, flexDirection: "row", height: 12, overflow: "hidden" }}>
        <View style={{ backgroundColor: COLORS.ink, flex: ours }} />
        <View style={{ backgroundColor: COLORS.edge, flex: others }} />
        <View style={{ flex: free }} />
    </View>
);

const Summary = ({ chatOf, now, text }: { chatOf: ChatOf; now: UsageNow; text: DiagnosticsText }) => {
    const { computer, short } = now;
    const kind: SlowKind | undefined = short.includes("memory") ? "memory" : short[0];
    const ours = [now.app, ...now.sessions].reduce((sum, { memoryKb }) => sum + memoryKb, 0);
    const others = Math.max(0, computer.memoryKb - ours);
    const free = Math.max(0, computer.totalMemoryKb - computer.memoryKb);
    const cause = kind === undefined ? undefined : causeOfNow(now, kind);
    const troubled = kind === "memory" ? text.memoryLow : text.processorBusy;
    const blamed = cause?.chat === undefined ? text.noChat : fill(text.mostNow, { name: chatName(chatOf(cause.chat.id), text) });

    return (
        <View style={{ gap: 8 }}>
            {/* Only the state is announced: the figures change with every look. */}
            <Text accessibilityLiveRegion="polite" style={{ fontWeight: "600" }}>
                {kind === undefined ? text.fine : troubled}
            </Text>
            {cause === undefined ? null : <Text>{cause.areOthersMore ? `${blamed} ${text.others}` : blamed}</Text>}
            <MemoryBar free={free} others={others} ours={ours} />
            <Text style={QUIET}>{fill(text.memory, { free: formatMemory(free), others: formatMemory(others), ours: formatMemory(ours) })}</Text>
        </View>
    );
};

const Row = ({ action, detail, name, share }: { action?: ReactNode; detail: string; name: string; share: Pick<Session, "cpu" | "memoryKb" | "programs"> }) => (
    <View style={{ borderColor: COLORS.line, borderTopWidth: 1, gap: 4, paddingVertical: 12 }}>
        <View style={{ flexDirection: "row", gap: 12, justifyContent: "space-between" }}>
            <Text style={{ flexShrink: 1, fontWeight: "600" }}>{name}</Text>
            <Text>{`${formatMemory(share.memoryKb)} · ${formatShare(share.cpu)}`}</Text>
        </View>
        {detail === "" ? null : <Text style={QUIET}>{detail}</Text>}
        <Text style={QUIET}>
            {groupPrograms(share.programs, "memoryKb")
                .slice(0, PROGRAMS_SHOWN)
                .map(({ count, memoryKb, name: program }) => `${program}${count > 1 ? ` ×${String(count)}` : ""} ${formatMemory(memoryKb)}`)
                .join(", ")}
        </Text>
        {action}
    </View>
);

const Heading = ({ children }: { children: string }) => (
    <Text accessibilityRole="header" style={{ fontWeight: "600", paddingBottom: 8 }}>
        {children}
    </Text>
);

/** What the chats on the computer use now, and a Stop for each. */
export const UsageNowView = ({ canRead, deviceId, reader, text }: { canRead: boolean; deviceId: string; reader: UsageReader; text: DiagnosticsText }) => {
    const read = useCallback(async () => await reader.readNow(), [reader]);
    const { data: now, failure, readAgain } = useUsage(read, EVERY_MS, canRead);
    const { isStopping, stop } = useStop(reader, readAgain, text);
    const control = useWriteControl("manage");
    const sessions = now?.sessions ?? [];
    const chatOf = useUsageChats(deviceId, sessions.map(({ id }) => id));

    if (failure !== undefined) {
        return <ReadFailed failure={failure} onRetry={readAgain} text={text} />;
    }

    if (now === undefined) {
        return <Text accessibilityLiveRegion="polite">{text.measuring}</Text>;
    }

    const isDisabled = isStopping || control.disabled;
    const chats = chatsOf(now, "memoryKb");
    const left = sessions.filter(({ isLeft }) => isLeft);
    const leftDescription = (rows: ReadonlyArray<Session>): string =>
        fill(text.leftDescription, {
            count: String(rows.reduce((sum, { programs }) => sum + programs.length, 0)),
            memory: formatMemory(rows.reduce((sum, { memoryKb }) => sum + memoryKb, 0)),
        });
    const stopButton = (name: string, sessionId: string, description: string) => (
        <ActionButton
            accessibilityLabel={fill(text.stopNamed, { name })}
            disabled={isDisabled}
            label={text.stop}
            onPress={() => stop({ description, name, sessionId, title: fill(text.stopTitle, { name }) })}
        />
    );

    return (
        <View style={{ gap: 24 }}>
            <Summary chatOf={chatOf} now={now} text={text} />
            {control.reason === undefined ? null : <Text style={QUIET}>{control.reason}</Text>}
            <View>
                <Heading>{text.chats}</Heading>
                {chats.length === 0 ? <Text>{text.nothing}</Text> : null}
                {chats.map((session) => {
                    const chat = chatOf(session.id);
                    const name = chatName(chat, text);
                    const agent = session.agentName ?? "";

                    return (
                        <Row
                            action={stopButton(name, session.id, fill(text.stopDescription, { count: String(session.programs.length), memory: formatMemory(session.memoryKb) }))}
                            detail={fill(session.isBusy ? text.working : text.idle, { agent })}
                            key={session.id}
                            name={name}
                            share={session}
                        />
                    );
                })}
            </View>
            {left.length === 0
                ? null
                : (
                <View>
                    <Heading>{text.left}</Heading>
                    {left.map((session) => {
                        const name = chatName(chatOf(session.id), text);

                        return <Row action={stopButton(name, session.id, leftDescription([session]))} detail={text.leftDetail} key={session.id} name={name} share={session} />;
                    })}
                    {left.length > 1
                        ? (
                        <ActionButton
                            disabled={isDisabled}
                            label={text.stopAll}
                            onPress={() => stop({ description: leftDescription(left), name: text.left, title: text.stopAll })}
                        />
                        )
                        : null}
                </View>
                )}
            <Row detail="" name={text.app} share={now.app} />
        </View>
    );
};
