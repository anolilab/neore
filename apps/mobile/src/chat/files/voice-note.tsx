import type { ReactNode } from "react";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { AccessibilityInfo, Pressable, Text, View } from "react-native";

import { COLORS } from "@/lib/colors";
import { settleQuietly } from "@/offline/quietly";

import type { ChatFile } from "./chat-files";
import { chatRecordings } from "./file-tools";
import { voicePlayer } from "./phone-voice-player";
import { fileText } from "./text";

/** `1:05` */
const clockOf = (seconds: number): string => `${String(Math.floor(seconds / 60))}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

/** A voice note in a chat, with `failed` below it when the recording could not be fetched or played; Play tries again. */
export const VoiceNote = ({ failed, file: { mediaType, url }, threadId }: { failed: ReactNode; file: ChatFile; threadId: string }) => {
    // Without the signature, which is a new one on every read of the chat.
    const key = `${threadId} ${url.split("?", 1)[0] ?? url}`;
    const read = () => voicePlayer.stateOf(key);
    const state = useSyncExternalStore(voicePlayer.subscribe, read, read);
    const isHeld = useSyncExternalStore(voicePlayer.subscribe, voicePlayer.isHeld, voicePlayer.isHeld);
    const phase = state?.phase;
    const duration = state?.duration ?? 0;
    const text = fileText();
    const isLoading = phase === "loading";
    const isOff = isLoading || isHeld;
    const action = phase === "playing" ? text.pause : text.play;
    const time = duration > 0 ? `${clockOf(state?.currentTime ?? 0)} / ${clockOf(duration)}` : undefined;

    const phaseBefore = useRef(phase);

    // Spoken on both platforms: VoiceOver reads neither a live region nor a new alert. Not again when a failed note is scrolled back.
    useEffect(() => {
        if (phase === "failed" && phaseBefore.current !== "failed") {
            AccessibilityInfo.announceForAccessibility(fileText().voiceNoteFailed);
        }

        phaseBefore.current = phase;
    }, [phase]);

    const toggle = () =>
        voicePlayer.toggle({
            discard: () => chatRecordings.discard({ threadId, url }),
            key,
            load: async () => await chatRecordings.get({ mediaType, threadId, url }),
            threadId,
        });

    return (
        <View style={{ gap: 4 }}>
            <View style={{ borderColor: COLORS.edge, borderRadius: 8, borderWidth: 1, gap: 4, minWidth: 220, padding: 12 }}>
                <View style={{ alignItems: "center", columnGap: 12, flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between" }}>
                    <Text style={{ fontWeight: "600" }}>{text.voiceNote}</Text>
                    <Pressable
                        accessibilityLabel={`${action}: ${text.voiceNote}`}
                        accessibilityRole="button"
                        accessibilityState={{ busy: isLoading, disabled: isOff }}
                        disabled={isOff}
                        onPress={() => settleQuietly(toggle())}
                        style={{ alignItems: "center", justifyContent: "center", minHeight: 44, minWidth: 44, opacity: isOff ? 0.5 : 1 }}
                    >
                        <Text style={{ fontWeight: "600" }}>{action}</Text>
                    </Pressable>
                </View>
                <View style={{ backgroundColor: COLORS.line, borderRadius: 2, height: 4, overflow: "hidden" }}>
                    <View style={{ backgroundColor: COLORS.ink, height: 4, width: `${duration > 0 ? Math.min((state?.currentTime ?? 0) / duration, 1) * 100 : 0}%` }} />
                </View>
                {isLoading || time !== undefined ? <Text style={{ color: COLORS.quiet, fontSize: 12 }}>{isLoading ? text.loading : time}</Text> : null}
            </View>
            {phase === "failed" ? failed : null}
        </View>
    );
};

/** What a voice note says, below its recording: for whoever cannot listen, and what a model that cannot hear was sent. */
export const VoiceTranscript = ({ text }: { text: string }) => (
    <View style={{ gap: 2, paddingTop: 8 }}>
        <Text style={{ color: COLORS.quiet, fontSize: 12, fontWeight: "600" }}>{fileText().transcript}</Text>
        <Text selectable>{text}</Text>
    </View>
);
