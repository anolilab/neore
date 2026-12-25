/**
 * One GraphQL call through a bound requester. GraphQL reports most failures with
 * status 200 and an `errors` array, so a response that carries one is turned into
 * a `HostApiError` here, with the status its first error type stands for. The query
 * text is always a constant in the caller; host and user data travel as variables.
 */
import type z from "zod/v4";

import { cutText } from "../lib/cut-text";
import type { HostRequest } from "./origin-fetch";
import { HostApiError, retryAtOf } from "./origin-fetch";
import { parse, readJson } from "./response";

const ERROR_STATUS: Record<string, number> = {
    FORBIDDEN: 403,
    INSUFFICIENT_SCOPES: 403,
    NOT_FOUND: 404,
    RATE_LIMITED: 429,
};

const DETAIL_MAX_CHARS = 300;

/**
 * The codes GitHub gives a request that failed validation, before anything ran. Any other code is an execution error that may
 * have taken effect, so it is not on this list: an unlisted validation code reads as unconfirmed, which is the safe side.
 */
const VALIDATION_CODES = new Set(["argumentLiteralsIncompatible", "missingRequiredArguments", "undefinedField"]);

const isValidationError = (error: { extensions?: unknown }): boolean => {
    const code = typeof error.extensions === "object" && error.extensions !== null && "code" in error.extensions ? error.extensions.code : undefined;

    return typeof code === "string" && VALIDATION_CODES.has(code);
};

const isForbiddenEntry = (error: { path?: unknown; type?: unknown }): boolean =>
    error.type === "FORBIDDEN" && Array.isArray(error.path) && error.path.some((step) => typeof step === "number");

/** The status a GraphQL error type stands for; an error type this does not know is a refused request. */
export const statusOfGraphqlError = (type: string | undefined): number => ERROR_STATUS[type ?? ""] ?? 422;

export const graphqlRequest = async <T>(
    request: HostRequest,
    query: string,
    variables: Record<string, unknown>,
    dataSchema: z.ZodType<T>,
    path = "/graphql",
    // `skipForbiddenEntries`: a list may hold entries the account cannot see, which the host leaves `null` and names in an error
    // each. The rest of the answer is whole, so it is used; any other error, or one about more than a list entry, still refuses it.
    // A write that may already have run: an error with no type (a timeout comes that way) is then a failure the host may have
    // acted on, status 0, so the caller reads it as unconfirmed. Every other caller keeps the refusal it was given.
    options: { skipForbiddenEntries?: boolean; untypedMayHaveRun?: boolean } = {},
): Promise<T> => {
    const response = await request(path, { json: { query, variables }, method: "POST" });
    const body = (await readJson(response)) as {
        data?: unknown;
        errors?: { extensions?: unknown; message?: unknown; path?: unknown; type?: unknown }[];
    } | null;

    const errors = body?.errors ?? [];
    const [first] = options.skipForbiddenEntries === true ? errors.filter((error) => !isForbiddenEntry(error)) : errors;

    if (first !== undefined) {
        const type = typeof first.type === "string" ? first.type : undefined;
        const status = type === undefined && options.untypedMayHaveRun === true && !isValidationError(first) ? 0 : statusOfGraphqlError(type);
        const detail = typeof first.message === "string" ? cutText(first.message, DETAIL_MAX_CHARS) : undefined;

        throw new HostApiError("The host refused the GraphQL request", status, status === 429, {
            detail,
            ...(status === 429 && { retryAt: retryAtOf(response.headers) }),
        });
    }

    return parse(dataSchema, body?.data);
};
