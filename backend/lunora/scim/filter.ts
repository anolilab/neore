/** The filters directories send (RFC 7644 3.4.2.2). One that names a person by an exact value is looked up; any other is asked of each user. */
import type { Compare, Filter } from "scim2-parse-filter";
import { filter as toPredicate, parse } from "scim2-parse-filter";

import { ScimError } from "./resource";

export interface UserLookup {
    attribute: "externalId" | "userName";
    value: string;
}

const LOOKUPS: ReadonlyMap<string, UserLookup["attribute"]> = new Map([
    ["externalid", "externalId"],
    ["username", "userName"],
]);

/** As the schema document says it: the directory's own id is told apart by case, a name is not. */
const isCaseExact = (attributePath: string): boolean => attributePath.toLowerCase() === "externalid";

const MAX_FILTER = 500;

const readFilter = (query: string): Filter => {
    if (query.length > MAX_FILTER) {
        throw new ScimError(400, "The filter is too long.", "invalidFilter");
    }

    try {
        return parse(query);
    } catch {
        throw new ScimError(400, "The filter cannot be read.", "invalidFilter");
    }
};

export const parseUserFilter = (query: string): { lookup?: UserLookup; matches: (resource: object) => boolean } => {
    const parsed = readFilter(query);
    const { attrPath, compValue, op } = parsed as Partial<Compare>;
    const attribute = attrPath === undefined ? undefined : LOOKUPS.get(attrPath.toLowerCase());

    return {
        matches: toPredicate(parsed, { caseExact: isCaseExact }),
        ...(op === "eq" && attribute && typeof compValue === "string" && { lookup: { attribute, value: compValue } }),
    };
};
