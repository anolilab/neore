/**
 * What the web and the phone share of writing to a pull request: which merge method to offer, and which thrown errors prove that nothing
 * reached the Git host.
 */

/** The method to offer: the person's choice while the repository still allows it, else the first it allows. */
export const methodToUse = <Method extends string>(allowed: ReadonlyArray<Method>, chosen: Method | null): Method | null => {
    if (chosen !== null && allowed.includes(chosen)) {
        return chosen;
    }

    return allowed[0] ?? null;
};

/** Codes a server action throws before any host call: nothing reached the host, so nothing changed. */
const PRE_HOST_CODES = new Set(["BAD_REQUEST", "FORBIDDEN", "TOO_MANY_REQUESTS", "UNAUTHORIZED", "VALIDATION_ERROR"]);

/** The codes a server input check throws: the arguments were refused, so the action never started. */
const VALIDATION_CODES = new Set(["BAD_REQUEST", "VALIDATION_ERROR"]);

const hasCode = (error: unknown, codes: Set<string>): boolean => {
    // The client puts a server error's code at the top level or under `data`, depending on the path it came by.
    const { code, data } = (typeof error === "object" && error !== null ? error : {}) as { code?: unknown; data?: { code?: unknown } };

    return [code, data?.code].some((value) => typeof value === "string" && codes.has(value));
};

/** A thrown error the server raised before it called the host. Any other error may come after the host acted. */
export const isPreHostRefusal = (error: unknown): boolean => hasCode(error, PRE_HOST_CODES);

/** A thrown error from the server's check of the arguments: nothing ran. */
export const isValidationRefusal = (error: unknown): boolean => hasCode(error, VALIDATION_CODES);
