import { MAX_ATTACHED_FILES } from "@neore/backend/document-limits";
import { Alert } from "react-native";

import { attachmentText, refusalText } from "./attachment-text";
import type { RefusedFile } from "./file-rules";

/** Names every file that is not attached, with its reason. */
export const showRefused = (refused: ReadonlyArray<RefusedFile>): void => {
    Alert.alert(attachmentText().notAdded, refused.map((file) => refusalText(file, MAX_ATTACHED_FILES)).join("\n"));
};
