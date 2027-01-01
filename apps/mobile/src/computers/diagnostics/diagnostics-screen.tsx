import { isDeviceOnline } from "@neore/client-runtime";
import { Stack, useIsFocused } from "expo-router";
import { useMemo, useState } from "react";
import { ScrollView, Text, View } from "react-native";

import { useAuth } from "@/auth/auth-state";
import { fill } from "@/chat/collections/text";
import { useIsAppActive } from "@/chat/use-app-active";
import { getClient } from "@/lib/lunora";

import { computersText } from "../text";
import { useComputersRead } from "../use-computers-read";
import { measuredComputers, usageOf } from "./api";
import { Choice } from "./parts";
import type { DiagnosticsText } from "./text";
import { diagnosticsText } from "./text";
import { UsageNowView } from "./usage-now";
import { UsagePastView } from "./usage-past";

/** The two views of one computer. */
const ComputerUsage = ({ canRead, deviceId, text }: { canRead: boolean; deviceId: string; text: DiagnosticsText }) => {
    const [tab, setTab] = useState<"history" | "now">("now");
    const reader = useMemo(() => usageOf(getClient, deviceId), [deviceId]);
    const Shown = tab === "now" ? UsageNowView : UsagePastView;

    return (
        <View style={{ gap: 16 }}>
            <Choice onPick={setTab} options={[{ label: text.now, value: "now" }, { label: text.history, value: "history" }]} picked={tab} />
            <Shown canRead={canRead} deviceId={deviceId} reader={reader} text={text} />
        </View>
    );
};

/**
 * Which chat slows one of the person's computers down, and when it was slow. The computer is asked only while this screen is in the front, and nothing it
 * says is kept on the phone.
 */
export const DiagnosticsScreen = () => {
    const { hasToken, status } = useAuth();
    const isAppActive = useIsAppActive();
    // Another screen opened over this one leaves it mounted, and the computer must not be measured for it.
    const isFocused = useIsFocused();
    const canRead = status === "signed-in" && hasToken && isAppActive && isFocused;
    const { hasFailed, read } = useComputersRead(canRead);
    const [picked, setPicked] = useState<string>();
    const text = diagnosticsText();
    const computers = measuredComputers(read?.computers ?? []);

    const options = computers.map(({ _id, lastSeenAt, name }) => {
        return { label: isDeviceOnline(lastSeenAt, read?.at ?? 0) ? name : fill(text.away, { name }), value: _id as string };
    });
    const shown = options.find(({ value }) => value === picked)?.value ?? options[0]?.value;

    // The one that is shown stays: the order of the list follows the heartbeats.
    if (shown !== picked) {
        setPicked(shown);
    }

    let notice: string | undefined;

    if (read === undefined) {
        notice = hasFailed ? computersText().failed : computersText().loading;
    } else if (computers.length === 0) {
        notice = text.noComputer;
    }

    return (
        <ScrollView contentContainerStyle={{ gap: 16, padding: 16 }}>
            <Stack.Screen options={{ title: text.title }} />
            {notice === undefined ? null : <Text accessibilityLiveRegion="polite">{notice}</Text>}
            {shown === undefined
                ? null
                : (
                <>
                    {options.length > 1 ? <Choice onPick={setPicked} options={options} picked={shown} /> : <Text style={{ fontWeight: "600" }}>{options[0]?.label}</Text>}
                    <ComputerUsage canRead={canRead} deviceId={shown} key={shown} text={text} />
                </>
                )}
        </ScrollView>
    );
};
