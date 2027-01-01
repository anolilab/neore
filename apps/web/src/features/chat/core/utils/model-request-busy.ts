import { MODEL_REQUEST_BUSY_CODE } from "@neore/backend/chat/model-request-codes";

import { errorCode } from "@/features/chat/guest-links/error-code";

/**
 * Whether a trash or a delete was refused only because a model request (a title, a suggestion, a remember request) is being sent for the
 * chat (`backend/lunora/agent/model-requests.ts`). The request is answered within seconds: `retryWhileBusy` asks again by itself.
 */
export const isModelRequestBusy = (error: unknown): boolean => errorCode(error) === MODEL_REQUEST_BUSY_CODE;
