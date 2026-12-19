import { OWNER_RUN_CODE } from "@neore/backend/chat/owner-guard-codes";

import { errorCode } from "@/features/chat/guest-links/error-code";
import { showWarning } from "@/lib/toast";

/**
 * Whether a stop was refused because the reply running is the thread's owner's and the person stopping is a collaborator
 * (`OWNER_RUN`, `chat/lib/owner-run-guard.ts`). The caller words it in the person's language.
 */
export const isOwnerRunRefusal = (error: unknown): boolean => errorCode(error) === OWNER_RUN_CODE;

/** A module-level helper so a `catch` block stays free of operators (the React Compiler bails on them there): warns only for that refusal. */
export const warnIfOwnerRun = (error: unknown, message: string): void => {
    if (isOwnerRunRefusal(error)) {
        showWarning(message);
    }
};
