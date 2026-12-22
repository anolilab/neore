export { findHiddenText, hasHiddenText, showHidden, stripHiddenText } from "./hidden-text";

/**
 * Utility exports
 */
export { getRegionFromHeaders, isEURegion, isEURequest } from "./region";

/**
 * The one secret detector, shared by the backend and the clients
 */
export {
    containsSecret,
    CONTINUING_LABEL,
    continuingValue,
    looksLikeRandomSecret,
    readingWithout,
    REDACTED,
    redactMultilineSecrets,
    redactSecrets,
} from "./secret-redaction";
