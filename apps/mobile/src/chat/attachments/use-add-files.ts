import { MAX_ATTACHED_FILES } from "@neore/backend/document-limits";
import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Alert, Linking } from "react-native";

import { appLock } from "@/app-lock/phone-lock";
import { fill } from "@/chat/collections/text";
import { withCatch, withFinally } from "@/lib/guarded";
import { settleQuietly } from "@/offline/quietly";
import { keepFiles } from "@/share-in/keep-files";
import { discardFile } from "@/share-in/kept-files";

import type { AttachmentList } from "./attachment-list";
import { attachmentText } from "./attachment-text";
import { admitFiles } from "./file-rules";
import type { FileSource } from "./pick-files";
import { pickFiles } from "./pick-files";
import { showRefused } from "./show-refused";

/** The camera is off for the app. Only the system settings can allow it once the system no longer asks. */
const showCameraDenied = (canAskAgain: boolean): void => {
    const text = attachmentText();

    if (canAskAgain) {
        Alert.alert(text.cameraDenied);

        return;
    }

    Alert.alert(text.cameraDenied, undefined, [
        { style: "cancel", text: text.close },
        { onPress: () => settleQuietly(Linking.openSettings()), text: text.openSettings },
    ]);
};

const addFrom = async (source: FileSource, attachments: AttachmentList, isOpen: () => boolean): Promise<void> => {
    const taken = attachments.list().length;
    const text = attachmentText();

    if (taken >= MAX_ATTACHED_FILES) {
        Alert.alert(fill(text.full, { count: MAX_ATTACHED_FILES }));

        return;
    }

    const picked = await appLock.handOff(async () => await pickFiles(source, MAX_ATTACHED_FILES - taken));

    if (picked.kind === "denied") {
        showCameraDenied(picked.canAskAgain);

        return;
    }

    const kept = await keepFiles(picked.files);

    // The chat was left while the picker was open: its message box is gone, and so is what was chosen for it.
    if (!isOpen()) {
        for (const { uri } of kept.files) {
            discardFile(uri);
        }

        return;
    }

    // Counted now, not before the picker: a file may have been taken out meanwhile.
    const { admitted, refused } = admitFiles(kept.files, attachments.list().length);

    for (const { uri } of refused) {
        discardFile(uri);
    }

    if (admitted.length > 0) {
        attachments.add(admitted);
        AccessibilityInfo.announceForAccessibility(fill(text.added, { count: admitted.length }));
    }

    if (refused.length > 0 || kept.unreadable.length > 0) {
        showRefused([...refused, ...kept.unreadable.map((name) => {
            return { name, reason: "unreadable" as const };
        })]);
    }
};

/**
 * Adds files to a message box from the camera, the photo library or the phone's files. One at a time; until what was
 * chosen is in the list, `adding` says why Send waits, so no message goes out without a file its person has just picked.
 */
export const useAddFiles = (attachments: AttachmentList): { add: (source: FileSource) => void; adding: string | undefined } => {
    const [isAdding, setIsAdding] = useState(false);
    const isRunning = useRef(false);
    const isOpen = useRef(true);

    useEffect(() => {
        isOpen.current = true;

        return () => {
            isOpen.current = false;
        };
    }, []);

    const add = (source: FileSource): void => {
        // Asked of the ref, not of the render the press came from: two quick presses must not open two pickers.
        if (isRunning.current) {
            return;
        }

        isRunning.current = true;
        setIsAdding(true);

        settleQuietly(
            withFinally(
                async () => {
                    await withCatch(
                        async () => {
                            await addFrom(source, attachments, () => isOpen.current);
                        },
                        (error) => {
                            console.warn("Could not add a file to the message.", error);
                            Alert.alert(source === "camera" ? attachmentText().cameraFailed : attachmentText().pickerFailed);
                        },
                    );
                },
                () => {
                    isRunning.current = false;
                    setIsAdding(false);
                },
            ),
        );
    };

    return { add, adding: isAdding ? attachmentText().adding : undefined };
};
