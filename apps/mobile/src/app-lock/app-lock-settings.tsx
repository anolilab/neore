import { useState } from "react";
import { AccessibilityInfo, Platform, Pressable, Switch, Text, View } from "react-native";

import { fill } from "@/chat/collections/text";
import { COLORS } from "@/lib/colors";
import { settleQuietly } from "@/offline/quietly";

import type { ChangeOutcome } from "./app-lock";
import type { LockDelay, LockSetting } from "./lock-setting";
import { LOCK_DELAYS, LOCK_OFF } from "./lock-setting";
import { appLock, useAppLock } from "./phone-lock";
import type { AppLockText } from "./text";
import { appLockText } from "./text";

/** What a first turn-on starts with: long enough to look something up elsewhere, short enough for a phone left on a table. */
const FIRST_DELAY: LockDelay = 1;

const delayLabel = (delay: LockDelay, text: AppLockText): string => {
    if (delay === 0) {
        return text.immediately;
    }

    return delay === 60 ? text.oneHour : fill(text.minutes, { count: delay });
};

const FAILURES: Record<Exclude<ChangeOutcome, "changed">, "notChanged" | "notSaved" | "noScreenLock"> = {
    failed: "notChanged",
    noScreenLock: "noScreenLock",
    notSaved: "notSaved",
};

/** The lock's switch and how soon it asks again. Each change asks for the phone's owner first. */
export const AppLockSettings = () => {
    const { isAsking, setting = LOCK_OFF, status } = useAppLock();
    const text = appLockText();
    const [failure, setFailure] = useState<string>();
    const isHeld = isAsking || status === "loading";
    const change = async (next: LockSetting) => {
        setFailure(undefined);

        const outcome = await appLock.set(next);

        if (outcome !== "changed") {
            const message = text[FAILURES[outcome]];

            setFailure(message);

            // VoiceOver reads neither the live region nor a new alert.
            if (Platform.OS === "ios") {
                AccessibilityInfo.announceForAccessibility(message);
            }
        }
    };

    return (
        <View style={{ gap: 8 }}>
            <View style={{ alignItems: "center", flexDirection: "row", gap: 12, justifyContent: "space-between" }}>
                <Text accessibilityRole="header" style={{ flex: 1, fontWeight: "600" }}>
                    {text.title}
                </Text>
                <Switch
                    accessibilityLabel={text.title}
                    disabled={isHeld}
                    onValueChange={(isOn) => settleQuietly(change({ delay: isOn ? FIRST_DELAY : 0, isOn }))}
                    value={setting.isOn}
                />
            </View>
            <Text style={{ fontSize: 13 }}>{Platform.OS === "android" ? `${text.body} ${text.screenshots}` : text.body}</Text>
            {setting.isOn
                ? (
                <View accessibilityLabel={text.askAgain} accessibilityRole="radiogroup">
                    <Text>{text.askAgain}</Text>
                    <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
                        {LOCK_DELAYS.map((delay) => {
                            const isChosen = setting.delay === delay;
                            const label = delayLabel(delay, text);

                            return (
                                <Pressable
                                    accessibilityLabel={`${text.askAgain}: ${label}`}
                                    accessibilityRole="radio"
                                    accessibilityState={{ checked: isChosen, disabled: isHeld }}
                                    disabled={isHeld || isChosen}
                                    key={delay}
                                    onPress={() => settleQuietly(change({ delay, isOn: true }))}
                                    style={{ justifyContent: "center", minHeight: 44, minWidth: 44, paddingHorizontal: 12 }}
                                >
                                    <Text style={{ fontWeight: isChosen ? "600" : "400" }}>{`${isChosen ? "◉" : "○"} ${label}`}</Text>
                                </Pressable>
                            );
                        })}
                    </View>
                </View>
                )
                : null}
            {failure === undefined
                ? null
                : (
                <Text accessibilityLiveRegion="polite" accessibilityRole="alert" style={{ color: COLORS.error, fontSize: 13 }}>
                    {failure}
                </Text>
                )}
        </View>
    );
};
