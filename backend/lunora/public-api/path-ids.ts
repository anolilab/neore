/** Ids in a path or a query of the public API, checked before anything is read by one. */
import { PublicApiError } from "./errors";

export const ID_PATTERN = /^[\w-]{1,64}$/u;

export const idParameter = (input: { params: Record<string, string | undefined> }, name: string): string => {
    const value = input.params[name] ?? "";

    if (!ID_PATTERN.test(value)) {
        throw new PublicApiError("invalid_request", `\`${name}\` is not a valid id.`);
    }

    return value;
};
