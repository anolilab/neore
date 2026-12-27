import { withoutAddedWords } from "@neore/client-runtime";
import { useState } from "react";
import { LayoutAnimation, Platform, Pressable, Text, useWindowDimensions, View } from "react-native";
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
import type { StopText } from "./stop-text";
import { stopText } from "./stop-text";
import { SuggestedPrompt } from "./suggested-prompt/suggested-prompt";
import { suggestionText } from "./suggested-prompt/text";
import type { Suggestion } from "./suggested-prompt/use-suggested-prompt";
import { useIsMotionReduced } from "./use-is-motion-reduced";
import type { SavedDraftSource } from "./use-saved-draft";
import { useSavedDraft } from "./use-saved-draft";

interface ChatComposerProps {
    /**
     * Words added to the turn that runs ("Add to this turn"), a second action beside Send while a coding agent's reply runs and its computer takes words: shown only
     * with something typed, and judged for secrets exactly as Send is. `isAdding` while its request is out.
     */
    addToTurn?: { control: { disabled: boolean; reason: string | undefined }; isAdding: boolean; label: string; onAdd: () => void };
    /** Adds a photo or a file to the message. Unset in a chat that takes text only. */
    attach?: AttachControl;
    /** Where a secret taken out of the message is saved. */
    client: () => SecretClient;
    /** The composer's write control: off while offline or while a connection is checked. */
    control: { disabled: boolean; reason: string | undefined };
    draft: DraftStore;
    /** Whether files are attached: they can be sent without a word. */
    hasFiles?: boolean;
    /** Words an add has out that the box still holds: they are left out of what is saved for the chat, so leaving it mid-add saves no sent words as a draft. */
    inFlightWords?: () => string | undefined;
    isSendBlocked: boolean;
    /** Whether the chat is the screen in front. */
    isShown: boolean;
    /** Adds the draft to the turn once the secrets review is done: always set while the chat can add, so a review that outlasts the turn is answered, not dropped. */
    onAddAfterReview?: () => void;
    onSend: () => void;
    /** The home indicator's inset, which the open keyboard already covers. */
    safeBottom: number;
    /** Keeps the box's words across leaving the chat and a restart; none for a box that is not saved (a share's). */
    savedDraft?: SavedDraftSource;
    /** Why sending waits, if it does; shown under the composer and given as the send control's hint. */
    sendReason: string | undefined;
    /** Set while a reply runs in the chat: the Stop, its write control, and whether a press is still out. `words`: something else that can be ended has the row. */
    stop?: {
        control: { disabled: boolean; reason: string | undefined };
        isStopping: boolean;
        onStop: () => void;
        words?: Pick<StopText, "label" | "replying" | "stop">;
    };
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

/** The box is open while there is something to write, say or decide, and one line otherwise. */
const isBoxOpen = ({ hasFiles, hasSecret, isFocused, isReviewing, text, voiceIsBusy }: { hasFiles: boolean; hasSecret: boolean; isFocused: boolean; isReviewing: boolean; text: string; voiceIsBusy: boolean }): boolean =>
    isFocused || hasFiles || hasSecret || isReviewing || voiceIsBusy || text !== "";

/** Dictation is busy from the press until its words are in the draft or its failure is dealt with. */
const isVoiceBusy = ({ error, phase }: { error: string | undefined; phase: string }): boolean => phase !== "idle" || error !== undefined;

const secretCountOf = ({ missing, secrets }: { missing: ReadonlyArray<unknown>; secrets: ReadonlyArray<unknown> }): number => missing.length + secrets.length;

/** Beside Stop, Send shows only while it could send something. */
const canSendBeside = (text: string, hasFiles: boolean, isSendBlocked: boolean): boolean => !isSendBlocked && hasContent(text, hasFiles);

/** A touch target's side. */
const TARGET = 44;
/** The card's text grows to this many lines, then scrolls. */
const MAX_LINES = 6;
const LINE_HEIGHT = 22;
const OPEN_PADDING_TOP = 12;
const OPEN_PADDING_BOTTOM = 8;
const OPEN_ANIMATION = { create: { property: "opacity", type: "easeInEaseOut" }, delete: { property: "opacity", type: "easeInEaseOut" }, duration: 200, update: { type: "easeInEaseOut" } } as const;

/**
 * The field's room: one line between the buttons at rest (`hasAttach`: the "+" takes the left), the card's whole width when open. The row of
 * buttons below the open text is the card's own bottom padding, so long text scrolls inside the field and never under the buttons. The
 * text grows to `MAX_LINES` lines at the system's text size (`fontScale`), then scrolls.
 */
const fieldStyle = ({ fontScale, hasAttach, isOpen }: { fontScale: number; hasAttach: boolean; isOpen: boolean }) => {
    // What a line takes on the screen. The style gets the plain value: the text engine scales a `lineHeight` with the text by itself.
    const scaledLine = LINE_HEIGHT * fontScale;
    const restPadding = Math.max(0, (TARGET - scaledLine) / 2);

    return {
        color: COLORS.ink,
        fontSize: 16,
        lineHeight: LINE_HEIGHT,
        maxHeight: MAX_LINES * scaledLine + OPEN_PADDING_TOP + OPEN_PADDING_BOTTOM,
        minHeight: isOpen ? 0 : TARGET,
        paddingBottom: isOpen ? OPEN_PADDING_BOTTOM : restPadding,
        paddingLeft: isOpen || !hasAttach ? 14 : TARGET + 4,
        paddingRight: isOpen ? 14 : TARGET + 4,
        paddingTop: isOpen ? OPEN_PADDING_TOP : restPadding,
    } as const;
};

/**
 * Asks for a short animation of the next change of height when the box opens or closes; none with reduced motion. A change that comes with
 * the field's focus is left to the keyboard's own animation. On Android `LayoutAnimation` does nothing unless the app enables
 * it on the UI manager, which this one does not, so there the box changes height at once.
 */
const useOpenAnimation = (isOpen: boolean): void => {
    const isReduced = useIsMotionReduced();
    const [wasOpen, setWasOpen] = useState(isOpen);

    if (wasOpen !== isOpen) {
        setWasOpen(isOpen);

        // Asked for before this render commits, so the change of height is the one that is animated.
        if (!isReduced) {
            LayoutAnimation.configureNext(OPEN_ANIMATION);
        }
    }
};

/** The words button beside Send while a turn runs: adds what is typed to that turn. Nothing where the chat offers no such thing. */
const AddToTurnButton = ({
    action,
    hasFiles,
    isShown,
    onPress,
    text,
}: {
    action: ChatComposerProps["addToTurn"];
    hasFiles: boolean;
    isShown: boolean;
    onPress: () => void;
    text: string;
}) => {
    if (action === undefined || !isShown || !hasContent(text, hasFiles)) {
        return null;
    }

    const isDisabled = action.control.disabled || action.isAdding || hasFiles;

    return (
        <Pressable
            accessibilityHint={action.control.reason}
            accessibilityLabel={action.label}
            accessibilityRole="button"
            accessibilityState={{ disabled: isDisabled }}
            disabled={isDisabled}
            onPress={onPress}
            style={{ alignItems: "center", justifyContent: "center", minHeight: TARGET, opacity: isDisabled ? 0.5 : 1, paddingHorizontal: 8 }}
        >
            <View style={{ backgroundColor: COLORS.paper, borderColor: COLORS.edge, borderRadius: 16, borderWidth: 1, paddingHorizontal: 12, paddingVertical: 6 }}>
                <Text maxFontSizeMultiplier={1.3} style={{ color: COLORS.ink, fontWeight: "600" }}>
                    {action.label}
                </Text>
            </View>
        </Pressable>
    );
};

/** The round send button: ink when it can send, grey with its reason as the hint when it cannot. */
const SendButton = ({ isDisabled, onPress, reason }: { isDisabled: boolean; onPress: () => void; reason: string | undefined }) => (
    <Pressable
        accessibilityHint={reason}
        accessibilityLabel="Send"
        accessibilityRole="button"
        accessibilityState={{ disabled: isDisabled }}
        disabled={isDisabled}
        onPress={onPress}
        style={{ alignItems: "center", justifyContent: "center", minHeight: TARGET, minWidth: TARGET }}
    >
        <View style={{ alignItems: "center", backgroundColor: isDisabled ? COLORS.edge : COLORS.ink, borderRadius: 18, height: 36, justifyContent: "center", width: 36 }}>
            <Text maxFontSizeMultiplier={1.3} style={{ color: COLORS.paper, fontSize: 20, fontWeight: "600" }}>
                ↑
            </Text>
        </View>
    </Pressable>
);

/** Whether the box is open, and the animation of a change of it that focus did not bring. */
const useIsBoxOpen = ({ hasFiles, isFocused, isReviewing, secretCount, text, voice }: { hasFiles: boolean; isFocused: boolean; isReviewing: boolean; secretCount: number; text: string; voice: { error: string | undefined; phase: string } }): boolean => {
    const reasons = { hasFiles, hasSecret: secretCount > 0, isReviewing, text, voiceIsBusy: isVoiceBusy(voice) };

    useOpenAnimation(isBoxOpen({ ...reasons, isFocused: false }));

    return isBoxOpen({ ...reasons, isFocused });
};

/** What runs, on top of the tray, with its Stop. */
const ReplyRow = ({ stop }: { stop: NonNullable<ChatComposerProps["stop"]> }) => {
    const words = stop.words ?? stopText();
    const isOff = stop.control.disabled || stop.isStopping;

    return (
        <View style={{ alignItems: "center", flexDirection: "row", gap: 8, minHeight: TARGET, paddingLeft: 12 }}>
            <View style={{ backgroundColor: COLORS.ink, borderRadius: 4, height: 8, width: 8 }} />
            <Text style={{ color: COLORS.ink, flex: 1, fontWeight: "600" }}>{words.replying}</Text>
            <Pressable
                accessibilityHint={stop.control.reason}
                accessibilityLabel={words.label}
                accessibilityRole="button"
                accessibilityState={{ busy: stop.isStopping, disabled: isOff }}
                disabled={isOff}
                onPress={stop.onStop}
                style={{ alignItems: "center", justifyContent: "center", minHeight: TARGET, minWidth: TARGET, opacity: isOff ? 0.5 : 1 }}
            >
                <View style={{ backgroundColor: COLORS.paper, borderRadius: 16, paddingHorizontal: 14, paddingVertical: 6 }}>
                    <Text style={{ color: COLORS.ink, fontWeight: "600" }}>{words.stop}</Text>
                </View>
            </Pressable>
        </View>
    );
};

/** The words an add has out, taken from `written`: they are in the turn, or about to come back, not a draft. */
const withoutInFlight = (written: string, words: string | undefined): string => {
    if (words === undefined) {
        return written;
    }

    return withoutAddedWords(written, words);
};

/**
 * The message box, voice input and send. It owns the draft's subscription, so typing and dictation re-render this and
 * nothing above it: the chat screen and its message list stay as they are on every keystroke.
 */
export const ChatComposer = ({ addToTurn, attach, client, control, draft, hasFiles = false, inFlightWords, isSendBlocked, isShown, onAddAfterReview, onSend, safeBottom, savedDraft, sendReason, stop, suggestion }: ChatComposerProps) => {
    const text = useDraft(draft);
    // While a reply runs, Send is shown only while there is something it could send.
    const isSendShown = stop === undefined || canSendBeside(text, hasFiles, isSendBlocked);
    // A secret stays out of the draft, and a send with one undecided opens its review first.
    const secrets = useComposerSecrets({ draft, isShown, onAdd: onAddAfterReview, onSend });

    // What is written has its secrets as tokens, and a token's value is gone after a restart: Send then asks (`secrets.read` says missing).
    useSavedDraft(draft, savedDraft, (written) => secrets.storable(withoutInFlight(written, inFlightWords?.())));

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

    // One line at rest, open while there is something to write, say or decide. The field is the same element in both: only its room changes.
    const [isFocused, setIsFocused] = useState(false);
    const isOpen = useIsBoxOpen({ hasFiles, isFocused, isReviewing: secrets.review !== undefined, secretCount: secretCountOf(secrets.read(text)), text, voice });
    const { fontScale } = useWindowDimensions();

    const isSendDisabled = isSendBlocked || !hasContent(text, hasFiles);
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
            <View
                style={{
                    backgroundColor: COLORS.tray,
                    borderColor: COLORS.line,
                    borderRadius: 28,
                    borderWidth: 1,
                    marginBottom: sendReason ? 8 : 8 + safeBottom,
                    marginHorizontal: 8,
                    marginTop: 8,
                    padding: 6,
                }}
            >
                {stop ? <ReplyRow stop={stop} /> : null}
                <View style={{ backgroundColor: COLORS.paper, borderColor: isOpen ? COLORS.edge : COLORS.line, borderRadius: 22, borderWidth: 1, overflow: "hidden", paddingBottom: isOpen ? TARGET : 0 }}>
                    {/* The field never moves in the tree: at rest the buttons sit over its padding on one line, open its text has the card's width and they take a row below it. */}
                    <K.Input
                        accessibilityHint={control.reason}
                        accessibilityLabel="Message"
                        accessibilityState={{ disabled: control.disabled }}
                        editable={!control.disabled}
                        haloEffect={false}
                        maxFontSizeMultiplier={2}
                        multiline
                        onBlur={() => setIsFocused(false)}
                        onChangeText={change}
                        onFocus={() => setIsFocused(true)}
                        onSubmitEditing={(event) => hardwareEnter.submit(event.nativeEvent.text, enter)}
                        placeholder="Message"
                        placeholderTextColor={COLORS.quiet}
                        style={fieldStyle({ fontScale: Math.min(fontScale, 2), hasAttach: attach !== undefined, isOpen })}
                        // "newline" keeps the on-screen Return key a newline and the field focused after a send; the wrapper reports the hardware Enter.
                        submitBehavior="newline"
                        value={text}
                    />
                    <View
                        pointerEvents="box-none"
                        style={{ alignItems: "center", bottom: 0, flexDirection: "row", height: isOpen ? TARGET : undefined, left: 0, paddingHorizontal: 4, position: "absolute", right: 0, top: isOpen ? undefined : 0, zIndex: 1 }}
                    >
                        {attachMenu.button}
                        {isOpen ? <AddSecretButton control={control} label={words.add} onPress={secrets.add} /> : null}
                        <View style={{ flex: 1 }} />
                        <VoiceButton disabledReason={control.reason} isDisabled={control.disabled} voice={voice} />
                        <AddToTurnButton action={addToTurn} hasFiles={hasFiles} isShown={isOpen && stop !== undefined} onPress={secrets.addToTurn} text={text} />
                        {isOpen && isSendShown ? <SendButton isDisabled={isSendDisabled} onPress={secrets.send} reason={sendReason} /> : null}
                    </View>
                </View>
                <VoiceBar voice={voice} />
            </View>
            {sendReason ? <Text style={{ fontSize: 12, paddingBottom: 8 + safeBottom, paddingHorizontal: 20 }}>{sendReason}</Text> : null}
        </>
    );
};
