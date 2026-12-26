import { useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { K } from "react-native-external-keyboard";

import { COLORS } from "../lib/colors";
import { useDictation } from "../voice/use-dictation";
import { VoiceBar, VoiceButton } from "../voice/voice-button";
import type { AttachControl } from "./attachments/attach-menu";
import { useAttachMenu } from "./attachments/use-attach-menu";
import type { DraftStore } from "./draft-store";
import { useDraft } from "./draft-store";
import { createHardwareEnter } from "./hardware-enter";
import { AddSecretButton, ComposerSecretsBar } from "./secrets/composer-secrets-bar";
import type { SecretClient } from "./secrets/save-secret";
import { SecretReview } from "./secrets/secret-review";
import { secretText } from "./secrets/text";
import { useComposerSecrets } from "./secrets/use-composer-secrets";
import { stopText } from "./stop-text";
import { SuggestedPrompt } from "./suggested-prompt/suggested-prompt";
import { suggestionText } from "./suggested-prompt/text";
import type { Suggestion } from "./suggested-prompt/use-suggested-prompt";
import type { SavedDraftSource } from "./use-saved-draft";
import { useSavedDraft } from "./use-saved-draft";

interface ChatComposerProps {
    /** Adds a photo or a file to the message. Unset in a chat that takes text only. */
    attach?: AttachControl;
    /** Where a secret taken out of the message is saved. */
    client: () => SecretClient;
    /** The composer's write control: off while offline or while a connection is checked. */
    control: { disabled: boolean; reason: string | undefined };
    draft: DraftStore;
    /** Whether files are attached: they can be sent without a word. */
    hasFiles?: boolean;
    isSendBlocked: boolean;
    /** Whether the chat is the screen in front. */
    isShown: boolean;
    onSend: () => void;
    /** The home indicator's inset, which the open keyboard already covers. */
    safeBottom: number;
    /** Keeps the box's words across leaving the chat and a restart; none for a box that is not saved (a share's). */
    savedDraft?: SavedDraftSource;
    /** Why sending waits, if it does; shown under the composer and given as the send control's hint. */
    sendReason: string | undefined;
    /** Set while a reply runs in the chat: the Stop, its write control, and whether a press is still out. */
    stop?: { control: { disabled: boolean; reason: string | undefined }; isStopping: boolean; onStop: () => void };
    /** The next prompt suggested for the chat: offered while the box has been empty since it came. */
    suggestion?: Suggestion;
}

/** The suggestion, while the empty box can take it and has not held text beside it. */
const openSuggestion = ({
    isDisabled,
    spentReplyId,
    suggestion,
    text,
}: {
    isDisabled: boolean;
    spentReplyId: string | undefined;
    suggestion: Suggestion | undefined;
    text: string;
}): Suggestion | undefined => {
    if (isDisabled || text !== "" || spentReplyId === suggestion?.replyId) {
        return undefined;
    }

    return suggestion;
};

const hasContent = (text: string, hasFiles: boolean): boolean => hasFiles || text.trim() !== "";

/**
 * The message box, voice input and send. It owns the draft's subscription, so typing and dictation re-render this and
 * nothing above it: the chat screen and its message list stay as they are on every keystroke.
 */
export const ChatComposer = ({ attach, client, control, draft, hasFiles = false, isSendBlocked, isShown, onSend, safeBottom, savedDraft, sendReason, stop, suggestion }: ChatComposerProps) => {
    const text = useDraft(draft);
    // Stop takes Send's place while a reply runs; Send stays beside it only while there is something it could send.
    const isSendShown = stop === undefined || (!isSendBlocked && hasContent(text, hasFiles));
    // A secret stays out of the draft, and a send with one undecided opens its review first.
    const secrets = useComposerSecrets({ draft, isShown, onSend });

    // What is written has its secrets as tokens, and a token's value is gone after a restart: Send then asks (`secrets.read` says missing).
    useSavedDraft(draft, savedDraft, secrets.storable);

    const words = secretText();
    const attachMenu = useAttachMenu(attach, control.reason);
    // The words land in the draft, after anything typed meanwhile; they are never sent on their own.
    const voice = useDictation({ chatKey: savedDraft?.key, onText: secrets.hear });
    // A hardware keyboard's Enter sends and its Shift+Enter keeps the newline; the on-screen Return key is still a newline.
    // Android reports the submit before the field inserts the newline; the order on iOS is not known.
    const [hardwareEnter] = useState(() => createHardwareEnter({ canNewlineComeFirst: Platform.OS !== "android" }));
    // While the person dictates, it ends the recording instead: the words come first, and are read before they are sent.
    const isDictating = voice.phase === "recording";
    const enter = isDictating ? { canSend: true, draft, send: voice.finish } : { canSend: !isSendBlocked, draft, send: secrets.send };
    // The suggestion the box has held text beside: taken or typed over, it does not come back when the box is emptied.
    // Known by its reply: the same suggestion is a new object after a send that did not go through.
    const [spentReplyId, setSpentReplyId] = useState<string>();

    if (text !== "" && suggestion !== undefined && spentReplyId !== suggestion.replyId) {
        setSpentReplyId(suggestion.replyId);
    }

    const offered = openSuggestion({ isDisabled: control.disabled, spentReplyId, suggestion, text });
    const accept = () => {
        if (offered !== undefined) {
            draft.fill(offered.prompt, "suggestion");
        }
    };
    const change = (next: string) => {
        // A space alone in the empty box takes the suggestion, as Tab does on the web; no prompt starts with one. A Japanese or Chinese
        // keyboard can type the full-width one.
        if (offered !== undefined && (next === " " || next === "\u{3000}")) {
            accept();
        } else {
            hardwareEnter.change(secrets.change(next), enter);
        }
    };

    return (
        <>
            {offered === undefined ? null : <SuggestedPrompt onAccept={accept} prompt={offered.prompt} text={suggestionText()} />}
            <ComposerSecretsBar onReview={secrets.open} read={secrets.read} text={text} words={words} />
            {secrets.review === undefined
                ? null
                : (
                <SecretReview
                    client={client}
                    control={control}
                    isSending={secrets.review.isSending}
                    // A second review, of what was found once the first was decided, starts with its own rows.
                    key={[...secrets.review.missing, ...secrets.review.secrets.map(({ id }) => id)].join(" ")}
                    missing={secrets.review.missing}
                    onCancel={secrets.close}
                    onDone={secrets.done}
                    onSettled={secrets.settle}
                    savedPlaces={secrets.review.savedPlaces}
                    secrets={secrets.review.secrets}
                    text={words}
                />
                )}
            {attachMenu.menu}
            <View style={{ flexDirection: "row", gap: 8, padding: 12, paddingBottom: sendReason ? 12 : 12 + safeBottom }}>
                {attachMenu.button}
                <K.Input
                    accessibilityHint={control.reason}
                    accessibilityLabel="Message"
                    accessibilityState={{ disabled: control.disabled }}
                    containerStyle={{ flex: 1 }}
                    editable={!control.disabled}
                    haloEffect={false}
                    multiline
                    onChangeText={change}
                    onSubmitEditing={(event) => hardwareEnter.submit(event.nativeEvent.text, enter)}
                    placeholder="Message"
                    style={{ borderColor: COLORS.edge, borderRadius: 10, borderWidth: 1, flex: 1, padding: 10 }}
                    // "newline" keeps the on-screen Return key a newline and the field focused after a send; the wrapper reports the hardware Enter.
                    submitBehavior="newline"
                    value={text}
                />
                <AddSecretButton control={control} label={words.add} onPress={secrets.add} />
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
                        onPress={secrets.send}
                        style={{ justifyContent: "center", opacity: isSendBlocked ? 0.5 : 1, padding: 12 }}
                    >
                        <Text style={{ fontWeight: "600" }}>Send</Text>
                    </Pressable>
                    )
                    : null}
            </View>
            <VoiceBar voice={voice} />
            {sendReason ? <Text style={{ fontSize: 12, paddingBottom: 8 + safeBottom, paddingHorizontal: 12 }}>{sendReason}</Text> : null}
        </>
    );
};
