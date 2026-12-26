import { useKeepAwake } from "expo-keep-awake";
import { useEffect, useState } from "react";
import { AccessibilityInfo, Platform, Pressable, Text, View } from "react-native";

import { fill } from "../chat/collections/text";
import { COLORS } from "../lib/colors";
import { settleQuietly } from "../offline/quietly";
import { clockOf } from "./clock";
import type { Dictation } from "./use-dictation";
import type { VoiceProgress } from "./voice-input";
import type { VoiceText } from "./voice-text";
import { voiceText } from "./voice-text";

/**
 * Hold to record and release to transcribe, or tap to start and to end. Recording stays possible while a reply streams; a
 * recording being transcribed, or waiting to be sent again, holds it.
 */
export const VoiceButton = ({
    disabledReason,
    isDisabled,
    voice,
}: {
    disabledReason: string | undefined;
    isDisabled: boolean;
    voice: Pick<Dictation, "phase" | "release" | "start">;
}) => {
    const text = voiceText();
    const isRecording = voice.phase === "recording";
    // A running recording can always be ended, also when the connection goes while the person speaks.
    const isBlocked = (isDisabled && !isRecording) || voice.phase === "transcribing" || voice.phase === "failed";

    return (
        <Pressable
            accessibilityHint={disabledReason ?? text.hint}
            accessibilityLabel={isRecording ? text.recordingLabel : text.label}
            accessibilityRole="button"
            accessibilityState={{ busy: voice.phase === "transcribing", disabled: isBlocked }}
            disabled={isBlocked}
            onPressIn={() => settleQuietly(voice.start())}
            onPressOut={() => settleQuietly(voice.release())}
            style={{ alignItems: "center", justifyContent: "center", minHeight: 44, minWidth: 44, opacity: isBlocked ? 0.5 : 1 }}
        >
            <Text maxFontSizeMultiplier={1.3} style={{ color: isRecording ? COLORS.error : undefined, fontWeight: "600" }}>{isRecording ? "● Rec" : "Mic"}</Text>
        </Pressable>
    );
};

/** When the time left is pointed out. */
const LAST_SECONDS = 10;

/** How often the time on screen is read. */
const TICK_MS = 500;

/** The time of a running recording. A part of its own, so a tick re-renders neither the composer nor its box; it also keeps the screen on, so what was said so far stays in view. */
const Clock = ({ onEnding, progress, text }: { onEnding: () => void; progress: () => VoiceProgress; text: VoiceText }) => {
    useKeepAwake("neore-voice-input");

    const [{ isPaused, limitSeconds, seconds }, setShown] = useState(progress);
    const isEnding = limitSeconds - seconds <= LAST_SECONDS;

    useEffect(() => {
        const timer = setInterval(() => {
            setShown(progress());
        }, TICK_MS);

        return () => {
            clearInterval(timer);
        };
    }, [progress]);

    useEffect(() => {
        if (isEnding) {
            onEnding();
        }
    }, [isEnding, onEnding]);

    return (
        <>
            <Text style={{ color: isEnding ? COLORS.error : COLORS.ink, fontVariant: ["tabular-nums"], fontWeight: isEnding ? "600" : undefined }}>
                {`${clockOf(seconds)} / ${clockOf(limitSeconds)}`}
            </Text>
            {isPaused ? <Text style={{ flexShrink: 1, fontSize: 12 }}>{text.paused}</Text> : null}
        </>
    );
};

const announceEnding = (): void => {
    AccessibilityInfo.announceForAccessibility(fill(voiceText().lastSeconds, { count: LAST_SECONDS }));
};

const BarButton = ({ isMain = false, label, onPress }: { isMain?: boolean; label: string; onPress: () => void }) => (
    <Pressable accessibilityRole="button" onPress={onPress} style={{ justifyContent: "center", minHeight: 44, minWidth: 44, paddingHorizontal: 12 }}>
        <Text style={{ fontWeight: isMain ? "600" : undefined }}>{label}</Text>
    </Pressable>
);

const statusOf = ({ isHandsFree, phase, willGoOnAway }: Pick<Dictation, "willGoOnAway" | "isHandsFree" | "phase">, text: VoiceText): string | undefined => {
    if (phase === "recording" && isHandsFree) {
        // Only then: a finger on the button cannot leave the app.
        return `${text.recording} ${willGoOnAway ? text.goesOn : text.endsAway}`;
    }

    if (phase === "recording") {
        return text.recordingHeld;
    }

    return phase === "transcribing" ? text.transcribing : undefined;
};

/**
 * Under the composer while a recording runs, is transcribed or waits to be sent again: how it stands, its time, and what can be done
 * with it; or voice input's failure. On iOS each change is announced, since VoiceOver reads neither the live region nor a new
 * alert; Android's TalkBack reads the live region.
 */
export const VoiceBar = ({ voice }: { voice: Pick<Dictation, "discard" | "error" | "finish" | "willGoOnAway" | "isHandsFree" | "phase" | "progress" | "retry"> }) => {
    const text = voiceText();
    const { error, isHandsFree, phase } = voice;
    const status = statusOf(voice, text);
    const spoken = error ?? status;

    useEffect(() => {
        if (spoken !== undefined && Platform.OS === "ios") {
            AccessibilityInfo.announceForAccessibility(spoken);
        }
    }, [spoken]);

    if (spoken === undefined) {
        return undefined;
    }

    const discard = () => {
        AccessibilityInfo.announceForAccessibility(text.discarded);
        settleQuietly(voice.discard());
    };

    return (
        <View style={{ paddingHorizontal: 12 }}>
            <Text
                accessibilityLiveRegion="polite"
                accessibilityRole={error === undefined ? undefined : "alert"}
                style={{ color: error === undefined ? undefined : COLORS.error, fontSize: 12 }}
            >
                {spoken}
            </Text>
            {phase === "idle"
                ? null
                : (
                <View style={{ alignItems: "center", flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
                    <BarButton label={text.discard} onPress={discard} />
                    {phase === "recording" ? <Clock onEnding={announceEnding} progress={voice.progress} text={text} /> : null}
                    {phase === "recording" && isHandsFree ? <BarButton isMain label={text.done} onPress={() => settleQuietly(voice.finish())} /> : null}
                    {phase === "failed" ? <BarButton isMain label={text.retry} onPress={() => settleQuietly(voice.retry())} /> : null}
                </View>
                )}
        </View>
    );
};
