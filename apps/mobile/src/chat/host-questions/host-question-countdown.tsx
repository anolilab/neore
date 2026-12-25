import { waitOf } from "@neore/backend/acp/question-limits";
import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Text } from "react-native";

import { fill } from "../collections/text";
import type { HostQuestionText } from "./text";

/**
 * How long a question still waits; `until` is on this phone's clock. The seconds are for the eye: a screen reader reads the step the time is in, and
 * is told on its own when the next one begins.
 */
export const HostQuestionCountdown = ({ colors, text, until }: { colors: { error: string; muted: string }; text: HostQuestionText; until: number }) => {
    const [now, setNow] = useState(() => Date.now());

    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 1000);

        return () => clearInterval(timer);
    }, []);

    const { step, time } = waitOf(until - now);
    const spoken = { last_minute: text.waitLastMinute, over: text.waitOver, plenty: text.waitPlenty, soon: text.waitSoon }[step];
    const said = useRef(step);

    useEffect(() => {
        if (said.current === step) {
            return;
        }

        said.current = step;
        AccessibilityInfo.announceForAccessibility(spoken);
    }, [spoken, step]);

    const shown = { last_minute: text.expiresSoon, over: text.waitOver, plenty: text.expiresIn, soon: text.expiresSoon }[step];

    return (
        <Text accessibilityLabel={spoken} style={{ color: step === "plenty" ? colors.muted : colors.error, fontSize: 12, fontVariant: ["tabular-nums"] }}>
            {fill(shown, { time })}
        </Text>
    );
};
