/**
 * The ids a media request names its reference images by, one per image. The web sends them, the gateway checks their shape
 * (`services/llm-gateway/src/middleware/input-validation.ts`) and the backend resolves them (`backend/lunora/chat/reference-gate.ts`
 * for a vault row, `reference-message.ts` for an image of the chat's own messages), so the shape is written once, here.
 */

/** A vault row the caller owns: `file:<id>` or `doc:<id>`. */
export const ROW_REFERENCE_PATTERN = /^(?:file|doc):[\w-]+$/u;

/** An image of the chat's own messages: `msg:<messageId>:<partIndex>`, the index a plain number of one to three digits. */
export const MESSAGE_REFERENCE_PATTERN = /^msg:([\w-]+):(\d{1,3})$/u;

/** The longest id the backend accepts for any reference. */
export const MAX_REFERENCE_ID_LENGTH = 128;

/** Whether `value` has the shape of a reference id of either kind. Shape only: the backend decides whether it is the caller's. */
export const isReferenceId = (value: unknown): value is string =>
    typeof value === "string" && value.length <= MAX_REFERENCE_ID_LENGTH && (ROW_REFERENCE_PATTERN.test(value) || MESSAGE_REFERENCE_PATTERN.test(value));
