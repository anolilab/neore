import { useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { K } from "react-native-external-keyboard";

import { COLORS } from "../lib/colors";
import { useDictation } from "../voice/use-dictation";
import { VoiceButton, VoiceStatus } from "../voice/voice-button";
import { appendTranscript } from "../voice/voice-input";
import type { DraftStore } from "./draft-store";
import { useDraft } from "./draft-store";
import { createHardwareEnter } from "./hardware-enter";
import { stopText } from "./stop-text";

interface ChatComposerProps {
    /** The composer's write control: off while offline or while a connection is checked. */
    control: { disabled: boolean; reason: string | undefined };
    draft: DraftStore;
    isSendBlocked: boolean;
    onSend: () => void;
    /** The home indicator's inset, which the open keyboard already covers. */
    safeBottom: number;
    /** Why sending waits, if it does; shown under the composer and given as the send control's hint. */
    sendReason: string | undefined;
    /** Set while a reply runs in the chat: the Stop, its write control, and whether a press is still out. */
    stop?: { control: { disabled: boolean; reason: string | undefined }; isStopping: boolean; onStop: () => void };
}

/**
 * The message box, voice input and send. It owns the draft's subscription, so typing and dictation re-render this and
 * nothing above it: the chat screen and its message list stay as they are on every keystroke.
 */
export const ChatComposer = ({ control, draft, isSendBlocked, onSend, safeBottom, sendReason, stop }: ChatComposerProps) => {
    const text = useDraft(draft);
    // Stop takes Send's place while a reply runs; Send stays beside it only while there is something it could send.
    const isSendShown = stop === undefined || (!isSendBlocked && text.trim() !== "");
    // The words land in the draft, after anything typed meanwhile; they are never sent on their own.
    const voice = useDictation({ onText: (heard) => draft.set((current) => appendTranscript(current, heard)) });
    // A hardware keyboard's Enter sends and its Shift+Enter keeps the newline; the on-screen Return key is still a newline.
    // Android reports the submit before the field inserts the newline; the order on iOS is not known.
    const [hardwareEnter] = useState(() => createHardwareEnter({ canNewlineComeFirst: Platform.OS !== "android" }));
    const enter = { canSend: !isSendBlocked, draft, send: onSend };

    return (
        <>
            <View style={{ flexDirection: "row", gap: 8, padding: 12, paddingBottom: sendReason ? 12 : 12 + safeBottom }}>
                <K.Input
                    accessibilityHint={control.reason}
                    accessibilityLabel="Message"
                    accessibilityState={{ disabled: control.disabled }}
                    containerStyle={{ flex: 1 }}
                    editable={!control.disabled}
                    haloEffect={false}
                    multiline
                    onChangeText={(next) => hardwareEnter.change(next, enter)}
                    onSubmitEditing={(event) => hardwareEnter.submit(event.nativeEvent.text, enter)}
                    placeholder="Message"
                    style={{ borderColor: COLORS.edge, borderRadius: 10, borderWidth: 1, flex: 1, padding: 10 }}
                    // "newline" keeps the on-screen Return key a newline and the field focused after a send; the wrapper reports the hardware Enter.
                    submitBehavior="newline"
                    value={text}
                />
                <VoiceButton disabledReason={control.reason} isDisabled={control.disabled} voice={voice} />
                {stop
                    ? (
                    <Pressable
                        accessibilityHint={stop.control.reason}
                        accessibilityLabel={stopText().label}
                        accessibilityRole="button"
                        accessibilityState={{ busy: stop.isStopping, disabled: stop.control.disabled || stop.isStopping }}
                        disabled={stop.control.disabled || stop.isStopping}
                        onPress={stop.onStop}
                        style={{ justifyContent: "center", minHeight: 44, minWidth: 44, opacity: stop.control.disabled || stop.isStopping ? 0.5 : 1, padding: 12 }}
                    >
                        <Text style={{ fontWeight: "600" }}>{stopText().stop}</Text>
                    </Pressable>
                    )
                    : null}
                {isSendShown
                    ? (
                    <Pressable
                        accessibilityHint={sendReason}
                        accessibilityRole="button"
                        accessibilityState={{ disabled: isSendBlocked }}
                        disabled={isSendBlocked}
                        onPress={onSend}
                        style={{ justifyContent: "center", opacity: isSendBlocked ? 0.5 : 1, padding: 12 }}
                    >
                        <Text style={{ fontWeight: "600" }}>Send</Text>
                    </Pressable>
                    )
                    : null}
            </View>
            <VoiceStatus error={voice.error} phase={voice.phase} />
            {sendReason ? <Text style={{ fontSize: 12, paddingBottom: 8 + safeBottom, paddingHorizontal: 12 }}>{sendReason}</Text> : null}
        </>
    );
};
