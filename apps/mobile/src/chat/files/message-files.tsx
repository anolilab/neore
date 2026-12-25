import { useEffect, useState } from "react";
import { AccessibilityInfo, Image, Pressable, Text, View } from "react-native";

import { COLORS } from "@/lib/colors";
import { settleQuietly } from "@/offline/quietly";

import type { ChatFile } from "./chat-files";
import { chatPictures } from "./file-tools";
import type { OpenOutcome } from "./open-file";
import { fileOpening, useIsOpeningFile } from "./opening";
import type { FileText } from "./text";
import { fileText } from "./text";
import { VoiceNote } from "./voice-note";

type Problem = Exclude<OpenOutcome, "left" | "opened">;

const OUTCOME_WORDS: Record<Problem, keyof FileText> = { expired: "expired", failed: "failed", unsupported: "unsupported" };

interface FileCardProps {
    file: ChatFile;
    onOpen: (file: ChatFile) => Promise<OpenOutcome>;
    text: FileText;
    threadId: string;
}

const PICTURE = { height: 220, width: 260 } as const;

/** A picture from a file of our own (`pictures.ts`): the image loader's own cache would outlive a sign-out. */
const Picture = ({ file, onBroken, text, threadId }: { file: ChatFile; onBroken: () => void; text: FileText; threadId: string }) => {
    const [uri, setUri] = useState<string>();
    const { mediaType, url } = file;

    useEffect(() => {
        let isActive = true;
        const load = async () => {
            const kept = await chatPictures.get({ mediaType, threadId, url });

            if (!isActive) {
                return;
            }

            if (kept === undefined) {
                onBroken();
            } else {
                setUri(kept);
            }
        };

        settleQuietly(load());

        return () => {
            isActive = false;
        };
    }, [mediaType, onBroken, threadId, url]);

    if (uri === undefined) {
        return (
            <View style={{ ...PICTURE, justifyContent: "center" }}>
                <Text style={{ fontSize: 12 }}>{text.loading}</Text>
            </View>
        );
    }

    return <Image onError={onBroken} resizeMode="contain" source={{ uri }} style={PICTURE} />;
};

/** One file: a picture from our storage is drawn, any other is its name. A press gives it to the phone's own sheet. */
const FileCard = ({ file, onOpen, text, threadId }: FileCardProps) => {
    const [state, setState] = useState<Problem | "loading" | undefined>();
    // An address that ended, or a picture the phone cannot read: the card stands in for it.
    const [isBroken, setIsBroken] = useState(false);
    const isPicture = file.isImage && !isBroken;
    const isLoading = state === "loading";
    const isDisabled = useIsOpeningFile();
    const problem = state === undefined || state === "loading" ? undefined : text[OUTCOME_WORDS[state]];

    const open = async () => {
        const outcome = await fileOpening.run(async () => {
            setState("loading");
            AccessibilityInfo.announceForAccessibility(text.loading);

            return await onOpen(file);
        });

        // Another card's file is being opened: this press did nothing.
        if (outcome === undefined) {
            return;
        }

        if (outcome === "opened" || outcome === "left") {
            setState(undefined);

            return;
        }

        setState(outcome);
        AccessibilityInfo.announceForAccessibility(text[OUTCOME_WORDS[outcome]]);
    };

    return (
        <View style={{ gap: 4 }}>
            <Pressable
                accessibilityHint={text.open}
                accessibilityLabel={`${file.isImage ? text.image : text.file}: ${file.name}`}
                accessibilityRole="button"
                accessibilityState={{ busy: isLoading, disabled: isDisabled }}
                disabled={isDisabled}
                onPress={() => settleQuietly(open())}
                style={{ borderColor: COLORS.edge, borderRadius: 8, borderWidth: isPicture ? 0 : 1, justifyContent: "center", minHeight: 44, opacity: isDisabled ? 0.5 : 1, padding: isPicture ? 0 : 12 }}
            >
                {isPicture
                    ? <Picture file={file} onBroken={() => setIsBroken(true)} text={text} threadId={threadId} />
                    : (
                    <>
                        <Text numberOfLines={2} style={{ fontWeight: "600" }}>
                            {file.name}
                        </Text>
                        <Text style={{ fontSize: 12 }}>{isLoading ? text.loading : text.open}</Text>
                    </>
                    )}
            </Pressable>
            {problem === undefined
                ? null
                : (
                <Text accessibilityRole="alert" style={{ color: COLORS.error, fontSize: 12 }}>
                    {problem}
                </Text>
                )}
        </View>
    );
};

/** Stands where a picture the server is checking, or has flagged, would be. */
const HeldCard = ({ held, text }: { held: "blocked" | "checking"; text: FileText }) => (
    <View style={{ borderColor: COLORS.line, borderRadius: 8, borderWidth: 1, justifyContent: "center", minHeight: 44, padding: 12 }}>
        <Text>{text[held]}</Text>
    </View>
);

/** The files of one message, below its text. */
export const MessageFiles = ({ files, onOpen, threadId }: { files: ReadonlyArray<ChatFile>; onOpen: (file: ChatFile) => Promise<OpenOutcome>; threadId: string }) => (
    <View style={{ gap: 8, paddingTop: 8 }}>
        {files.map((file) => {
            if (file.held !== undefined) {
                return <HeldCard held={file.held} key={file.url} text={fileText()} />;
            }

            const card = <FileCard file={file} key={file.url} onOpen={onOpen} text={fileText()} threadId={threadId} />;

            if (!file.isVoiceNote) {
                return card;
            }

            // A press on the card says whether its address has ended, which trying to play it again cannot.
            const failed = (
                <>
                    <Text style={{ color: COLORS.error, fontSize: 12 }}>{fileText().voiceNoteFailed}</Text>
                    {card}
                </>
            );

            // Keyed without the signature, which is a new one on every read of the chat: the button keeps a screen reader's place.
            return <VoiceNote failed={failed} file={file} key={file.url.split("?", 1)[0]} threadId={threadId} />;
        })}
    </View>
);
