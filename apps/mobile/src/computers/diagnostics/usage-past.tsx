import type { Period, SlowTime, UsagePast, UsageReader } from "@neore/client-runtime/device-usage";
import { useCallback, useState } from "react";
import { Text, View } from "react-native";

import { fill } from "@/chat/collections/text";
import { COLORS } from "@/lib/colors";

import { chatName } from "./chat-name";
import { formatMemory, formatShare, formatWhen, QUIET } from "./format";
import { Choice, ReadFailed } from "./parts";
import type { DiagnosticsText } from "./text";
import type { ChatOf } from "./use-usage";
import { useUsage, useUsageChats } from "./use-usage";

/** The computer measures once a minute for its history. */
const EVERY_MS = 60_000;
const CHART_HEIGHT = 96;

/** How full the computer was, a slow time in the colour of an error. A time that was not measured is a gap. The list below says it in words. */
const Chart = ({ bars }: { bars: UsagePast["bars"] }) => (
    <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={{ alignItems: "flex-end", borderBottomWidth: 1, borderColor: COLORS.edge, flexDirection: "row", gap: 1, height: CHART_HEIGHT }}
    >
        {bars.map(({ from, slow, used }) => (
            <View
                key={from}
                style={{ backgroundColor: slow === undefined ? COLORS.edge : COLORS.error, flex: 1, height: used === undefined ? 0 : Math.max(1, used * CHART_HEIGHT) }}
            />
        ))}
    </View>
);

const SlowTimeRow = ({ chatOf, slow, text }: { chatOf: ChatOf; slow: SlowTime; text: DiagnosticsText }) => {
    const { kind, sessionId, worst } = slow;
    const cause = sessionId === undefined ? text.noChatThen : fill(text.mostThen, { name: chatName(chatOf(sessionId), text) });
    const programs = [...new Set(worst.programs.map(({ name }) => name))].join(", ");

    return (
        <View style={{ borderColor: COLORS.line, borderTopWidth: 1, gap: 4, paddingVertical: 12 }}>
            <Text style={{ fontWeight: "600" }}>{kind === "memory" ? text.memoryWasLow : text.processorWasBusy}</Text>
            <Text style={QUIET}>{`${formatWhen(slow, new Date(), text.until)} · ${formatMemory(worst.memoryKb)} · ${formatShare(worst.cpu)}`}</Text>
            <Text>{slow.areOthersMore ? `${cause} ${text.othersThen}` : cause}</Text>
            {programs === "" ? null : <Text style={QUIET}>{fill(text.heaviest, { programs })}</Text>}
        </View>
    );
};

const Shown = ({ deviceId, past, text }: { deviceId: string; past: UsagePast; text: DiagnosticsText }) => {
    const slow = past.slow.toSorted((left, right) => right.from - left.from);
    const chatOf = useUsageChats(deviceId, slow.flatMap(({ sessionId }) => sessionId ?? []));

    if (!past.isKept) {
        return <Text>{text.notKept}</Text>;
    }

    if (slow.length === 0 && past.bars.every(({ used }) => used === undefined)) {
        return <Text>{text.nothingMeasured}</Text>;
    }

    return (
        <View style={{ gap: 12 }}>
            <Chart bars={past.bars} />
            <Text accessibilityRole="header" style={{ fontWeight: "600" }}>{fill(text.slowTimes, { count: String(slow.length) })}</Text>
            <View>
                {slow.map((time) => <SlowTimeRow chatOf={chatOf} key={`${time.kind}${String(time.from)}`} slow={time} text={text} />)}
            </View>
        </View>
    );
};

const Figures = ({ canRead, deviceId, period, reader, text }: { canRead: boolean; deviceId: string; period: Period; reader: UsageReader; text: DiagnosticsText }) => {
    const read = useCallback(async () => await reader.readPast(period), [period, reader]);
    const { data: past, failure, readAgain } = useUsage(read, EVERY_MS, canRead);

    if (failure !== undefined) {
        return <ReadFailed failure={failure} onRetry={readAgain} text={text} />;
    }

    return past === undefined ? <Text accessibilityLiveRegion="polite">{text.measuring}</Text> : <Shown deviceId={deviceId} past={past} text={text} />;
};

/** When the computer was slow in the past week, and because of what. */
export const UsagePastView = ({ canRead, deviceId, reader, text }: { canRead: boolean; deviceId: string; reader: UsageReader; text: DiagnosticsText }) => {
    const [period, setPeriod] = useState<Period>("day");

    return (
        <View style={{ gap: 16 }}>
            <Choice
                onPick={setPeriod}
                options={(["hour", "day", "week"] as const).map((value) => { return { label: text.past[value], value }; })}
                picked={period}
            />
            <Figures canRead={canRead} deviceId={deviceId} key={period} period={period} reader={reader} text={text} />
        </View>
    );
};
