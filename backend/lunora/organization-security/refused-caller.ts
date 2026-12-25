/**
 * What the Worker does with a caller an organization refuses (`access-reader.ts`): a 403 everywhere, except for the few procedures
 * that say why. Kept apart from `src/server.ts` so the list has one place and a test.
 */
import type { AccessVerdict } from "./access-reader";
import { accessRefusalMessage, ORGANIZATION_ACCESS_REFUSED } from "./rules";

/** The procedures a refused sign-in may still call. A list of what is open, so a new procedure is closed to it. */
export const REFUSED_CALLER_FUNCTIONS: ReadonlySet<string> = new Set(["organization_security_functions:getMySignInStanding"]);

export interface CallerRefusal {
    code: string;
    message: string;
}

/** The refusal to answer with, or `null` for a caller who may go on. A session that is gone is no refusal: that caller is nobody. */
export const refusalOf = (verdict: AccessVerdict): CallerRefusal | null => {
    if (verdict.status === "banned") {
        return { code: "FORBIDDEN", message: verdict.reason ?? "Your account has been suspended" };
    }

    if (verdict.status === "refused") {
        const [first] = verdict.refusals;

        return { code: ORGANIZATION_ACCESS_REFUSED, message: first ? accessRefusalMessage(first) : "Your organization refuses this sign-in" };
    }

    return null;
};

/** Every call the body could be read as making: a batch's `calls`, and the one it names itself. */
const callsOf = (envelope: unknown): unknown[] => {
    const { calls, functionPath } = (envelope ?? {}) as { calls?: unknown; functionPath?: unknown };

    return Array.isArray(calls) ? [...calls, ...(functionPath === undefined ? [] : [envelope])] : [envelope];
};

/** Whether every call in an RPC body (one, or a batch) is one a refused caller may make. */
export const mayRefusedCallerRun = (envelope: unknown): boolean => {
    const calls = callsOf(envelope);

    return (
        calls.length > 0 &&
        calls.every((call) => {
            const { fanOut, functionPath } = (call ?? {}) as { fanOut?: unknown; functionPath?: unknown };

            return fanOut === undefined && typeof functionPath === "string" && REFUSED_CALLER_FUNCTIONS.has(functionPath);
        })
    );
};
