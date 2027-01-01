/**
 * The `data.code` of the refusal a lock, a trash or a delete gets while a model request is being sent for the chat (`agent/model-requests.ts`).
 * The request is answered within seconds, so a client tries again by itself; the error stays a `CONFLICT` for the public API and the CLI.
 *
 * No imports: the web app and the phone bundle this file (`@neore/backend/chat/model-request-codes`).
 */
export const MODEL_REQUEST_BUSY_CODE = "MODEL_REQUEST_IN_FLIGHT";
