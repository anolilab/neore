import { MAX_ATTACHED_FILES } from "@neore/backend/document-limits";
import type { SharePayload } from "expo-sharing";
import { clearSharedPayloads, getSharedPayloads } from "expo-sharing";
import { Alert } from "react-native";

import { attachmentText, refusalText } from "@/chat/attachments/attachment-text";
import type { RefusedFile } from "@/chat/attachments/file-rules";
import { admitFiles } from "@/chat/attachments/file-rules";
import { canClaimLaunchReopen } from "@/chat/launch-reopen";

import { deleteLeftoverFiles, discardFile } from "./kept-files";
import { sharedTextOf } from "./received-text";
import { incomingShares } from "./share-store";
import { isFilePayload, keepSharedFiles } from "./shared-files";

const isSameShare = (one: ReadonlyArray<SharePayload>, other: ReadonlyArray<SharePayload>): boolean =>
    one.length === other.length && one.every((payload, index) => payload.value === other[index]?.value);

/** Names every file that is not attached, with its reason. A share of nothing the app can take says only that. */
const showRefused = (refused: ReadonlyArray<RefusedFile>): void => {
    Alert.alert(attachmentText().notAdded, refused.map((file) => refusalText(file, MAX_ATTACHED_FILES)).join("\n"));
};

/**
 * Takes one share out of expo-sharing, which keeps it until it is told to forget it: iOS across launches. So it is read
 * once, and coming back to the app finds nothing.
 */
const takeShare = async (payloads: SharePayload[], accountOf: () => string | undefined): Promise<void> => {
    // For the account it arrived for, whoever is signed in once its files are copied.
    const hold = incomingShares.receive(accountOf());
    const text = sharedTextOf(payloads) ?? "";
    const kept = payloads.some((payload) => isFilePayload(payload)) ? await keepSharedFiles(payloads) : { files: [], unreadable: [] };
    const { admitted, refused } = admitFiles(kept.files);

    // A share that came meanwhile took this one's place, and is read next: clearing now would lose it.
    if (isSameShare(getSharedPayloads(), payloads)) {
        clearSharedPayloads();
    }

    for (const { uri } of refused) {
        discardFile(uri);
    }

    if (refused.length > 0 || kept.unreadable.length > 0) {
        showRefused([...refused, ...kept.unreadable.map((name) => {
            return { name, reason: "unreadable" as const };
        })]);
    }

    if (text !== "" || admitted.length > 0) {
        hold({ files: admitted, text });
    }
};

/** One that cannot be read now cannot be read later either, and would be tried on every return to the app. */
const forgetShare = (): void => {
    try {
        clearSharedPayloads();
    } catch {
        // The reading failed for the same reason and said so.
    }
};

/**
 * While it is not known yet who is signed in, a share stays with the system: taken now, it would belong to nobody. Only the
 * launch's reopen is claimed for it, since the chat list asks for that as soon as somebody is.
 */
export const claimLaunchForShare = (): void => {
    try {
        if (getSharedPayloads().length > 0) {
            canClaimLaunchReopen();
        }
    } catch {
        // Taking the share fails the same way, and says so.
    }
};

const collecting = { hasStarted: false, isRunning: false };

/**
 * Takes every share the system holds for the app. One run at a time: files take a moment to copy, and a second reading of the
 * same share would open it twice.
 */
export const collectShares = async (accountOf: () => string | undefined): Promise<void> => {
    if (collecting.isRunning) {
        return;
    }

    collecting.isRunning = true;

    if (!collecting.hasStarted) {
        collecting.hasStarted = true;
        deleteLeftoverFiles();
    }

    try {
        let taken: SharePayload[] = [];

        // Ends on the same share too: one the system would not let go of must not open chat after chat.
        for (let payloads = getSharedPayloads(); payloads.length > 0 && !isSameShare(payloads, taken); payloads = getSharedPayloads()) {
            // A launch by a share opens the share's chat, not the last chat over it. Before the first await: the chat list asks soon.
            canClaimLaunchReopen();
            // eslint-disable-next-line no-await-in-loop -- one share at a time, in the order they came
            await takeShare(payloads, accountOf);
            taken = payloads;
        }
    } catch (error) {
        console.warn("Could not read what was shared.", error);
        forgetShare();
        Alert.alert(attachmentText().notAdded);
    } finally {
        collecting.isRunning = false;
    }
};
