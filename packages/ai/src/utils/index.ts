export { isContinuePrompt } from "./continue-prompt";
export { codePointBoundary, cutText } from "./cut-text";

/**
 * The rules a composer keeps a pasted secret out of its draft with (web and phone).
 */
export type { HeldSecret, SecretProviderHint } from "./held-secrets";
export {
    guessSecretProvider,
    holdSecrets,
    offeredSecret,
    secretToken,
    secretTokenIds,
    secretTokenParts,
    settleSecretToken,
    withSecretLine,
} from "./held-secrets";
export { findHiddenText, hasHiddenText, showHidden, stripHiddenText } from "./hidden-text";
export { beginsWithCommand, namesCodexSkill, withoutCodexNames } from "./named-command";

/**
 * Utility exports
 */
export { getRegionFromHeaders, isEURegion, isEURequest } from "./region";
export { REMOVED_SERVER_LABEL, REMOVED_SERVER_PREFIX, REMOVED_SERVER_TOOL_NAME } from "./removed-server";

/**
 * The one secret detector, shared by the backend and the clients. The import-only helpers stay on `./secret-redaction`.
 */
export { containsSecret, mayBecomeSecret, REDACTED, redactMultilineSecrets, redactSecrets } from "./secret-redaction";
export type { SecretSpan } from "./secret-spans";
export { removeSecretSpans, secretSpans } from "./secret-spans";
export type { InputText, UnseenKind, UnseenPatterns, UnseenPiece, UnseenText } from "./unseen-text";
export {
    buildUnseenPatterns,
    codePointLabel,
    concealsText,
    inputHidesText,
    inputTexts,
    isFileWrite,
    markUnseen,
    MAX_INPUT_DEPTH,
    MAX_UNSEEN_PIECES,
    requestHidesText,
    UNSEEN_WARNING,
    unseenName,
} from "./unseen-text";
