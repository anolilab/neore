/**
 * The memory scope check the staging deploy runs (`run-memory-scope-check.ts`, `deploy.yml`): it calls
 * `POST /admin/memory-vector-scope-check` (`backend/lunora/memory/vector-scope-check-http.ts`) for one account and reads the
 * answer. The account's key walk resumes on each call, so a `done: false` answer is asked again, a bounded number of times.
 *
 * The run log is public: only the answer's flags and counts are printed, never the account's address, id or shard key, and a
 * refusal prints its status and code only.
 */

/** One call of the route: its HTTP status and the JSON body, or `undefined` when the body is not JSON. */
export interface ScopeCheckResponse {
    body: unknown;
    status: number;
}

/** Calls of the route at most: the walk resumes on each, so a large account finishes over several. */
export const MAX_SCOPE_CHECK_CALLS = 5;

/** The pause between two calls while the walk is not done. */
export const SCOPE_CHECK_RETRY_MS = 2000;

/** The answer's fields the log prints: flags and counts only. */
const PRINTED = ["passed", "done", "counted", "probeFound", "otherScopeExcluded", "backfilledFound", "probeRemoved", "keyless", "memoryVectors"] as const;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** `name=value` for each printed field, read only when it is a boolean, a number or `null`; anything else reads as `?`. */
export const summaryOf = (body: Record<string, unknown>): string =>
    PRINTED.map((name) => {
        const value = body[name];

        return `${name}=${typeof value === "boolean" || typeof value === "number" || value === null ? String(value) : "?"}`;
    }).join(" ");

/** The refusal's code, when its body names one in the route's own form; never its message. */
const codeOf = (body: unknown): string => (isRecord(body) && typeof body.code === "string" && /^[A-Z_]{1,40}$/u.test(body.code) ? body.code : "unknown");

/**
 * The address the check uses: `MEMORY_SCOPE_CHECK_EMAIL` when set, else the first address of `ADMIN` (comma-separated, the
 * accounts the staging seed invites), trimmed and lowercased; `undefined` when neither holds one.
 */
export const scopeCheckEmail = (explicit: string | undefined, admins: string | undefined): string | undefined => {
    const chosen =
        explicit?.trim() ||
        admins
            ?.split(",")
            .map((address) => address.trim())
            .find((address) => address !== "");

    return chosen ? chosen.toLowerCase() : undefined;
};

/**
 * A check that failed only because the account has no memory vectors yet: the walk, the counts and both probes passed, so
 * the filter works, and there is no walked vector to look up. A notice, not a failure: the account has to chat with memory on.
 */
const onlyNoVectors = (body: Record<string, unknown>): boolean =>
    body.memoryVectors === 0 &&
    body.done === true &&
    body.counted === true &&
    body.keyless === 0 &&
    body.probeFound === true &&
    body.otherScopeExcluded === true &&
    body.backfilledFound === null &&
    body.probeRemoved === true;

export interface ScopeCheckOutcome {
    /** The process's exit code: 0 for a pass, 1 for anything else. */
    exitCode: number;
    /** The lines to print, each safe for a public log. */
    lines: string[];
}

/**
 * Calls the route until its walk is done (at most {@link MAX_SCOPE_CHECK_CALLS} calls) and reads the last answer. A pass is a
 * 200 with `passed: true`; a 422 is a check that ran and did not pass; any other status is a refusal (an unknown account 404,
 * an account being erased 409, the route missing 404 in production).
 */
export const runMemoryScopeCheck = async (options: {
    call: () => Promise<ScopeCheckResponse>;
    maxCalls?: number;
    sleep: (milliseconds: number) => Promise<void>;
}): Promise<ScopeCheckOutcome> => {
    const maxCalls = options.maxCalls ?? MAX_SCOPE_CHECK_CALLS;
    const lines: string[] = [];

    for (let attempt = 1; attempt <= maxCalls; attempt += 1) {
        const response = await options.call();

        // The staging seed invites the admin address; until someone signs up with it there is no account to check.
        if (response.status === 404 && codeOf(response.body) === "USER_NOT_FOUND") {
            return {
                exitCode: 0,
                lines: [
                    ...lines,
                    "::notice::The checked address has no account yet, so the check is not a pass: sign up with it on staging, chat with memory on, then deploy again",
                ],
            };
        }

        if (response.status !== 200 && response.status !== 422) {
            return { exitCode: 1, lines: [...lines, `::error::The memory scope check was refused: HTTP ${String(response.status)} ${codeOf(response.body)}`] };
        }

        if (!isRecord(response.body)) {
            return { exitCode: 1, lines: [...lines, "::error::The memory scope check answered something that is not its JSON"] };
        }

        const summary = summaryOf(response.body);

        lines.push(`Memory scope check, call ${String(attempt)}: ${summary}`);

        // The walk stopped at its step cap: the next call resumes it.
        if (response.body.done === false && attempt < maxCalls) {
            await options.sleep(SCOPE_CHECK_RETRY_MS);
            continue;
        }

        if (response.status === 200 && response.body.passed === true) {
            return { exitCode: 0, lines: [...lines, "The memory scope check passed."] };
        }

        if (onlyNoVectors(response.body)) {
            return {
                exitCode: 0,
                lines: [
                    ...lines,
                    "::notice::The checked account has no memory vectors yet, so the check is not a pass: chat on staging with memory on, then deploy again",
                ],
            };
        }

        return { exitCode: 1, lines: [...lines, `::error::The memory scope check did not pass: ${summary}`] };
    }

    return { exitCode: 1, lines: [...lines, "::error::The memory scope check did not finish"] };
};
