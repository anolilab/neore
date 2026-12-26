import { describe, expect, it } from "vitest";

import { parseUserFilter } from "./filter";
import type { ScimUserRow } from "./resource";
import { patchUser, readUser, toResource } from "./resource";

const BASE = "https://api.neore.test/scim/v2";

const ROW: ScimUserRow = {
    active: true,
    address: "ada@acme.com",
    createdAt: 0,
    displayName: "Ada L",
    externalId: "x-1",
    id: "u1",
    updatedAt: 0,
    userName: "ada@acme.com",
};

const patch = (...operations: object[]) => patchUser(ROW, { Operations: operations, schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"] }, BASE);

const refused = (work: () => unknown): unknown => {
    try {
        work();

        return undefined;
    } catch (error) {
        return error;
    }
};

describe(readUser, () => {
    it("reads what Okta sends", () => {
        expect(
            readUser({
                active: true,
                displayName: "Ada Lovelace",
                emails: [{ primary: true, type: "work", value: "ada@acme.com" }],
                externalId: "00u1",
                groups: [],
                locale: "en-US",
                name: { familyName: "Lovelace", givenName: "Ada" },
                password: "never kept",
                schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
                userName: "ada@acme.com",
            }),
        ).toStrictEqual({ active: true, address: "ada@acme.com", displayName: "Ada Lovelace", externalId: "00u1", userName: "ada@acme.com" });
    });

    it("takes the primary address when the user name is none, and a name from its parts", () => {
        expect(
            readUser({
                emails: [{ value: "old@acme.com" }, { primary: true, value: "ada@acme.com" }],
                name: { familyName: "Lovelace", givenName: "Ada" },
                userName: "alovelace",
            }),
        ).toStrictEqual({ active: true, address: "ada@acme.com", displayName: "Ada Lovelace", userName: "alovelace" });
    });

    it("keeps a name of long parts within what is stored", () => {
        const { displayName } = readUser({ name: { familyName: "l".repeat(100), givenName: "a".repeat(100) }, userName: "ada@acme.com" });

        expect(displayName).toHaveLength(200);
    });

    it.each([
        {},
        { userName: "alovelace" },
        { emails: "ada@acme.com", userName: "x" },
        { active: 3, userName: "ada@acme.com" },
        { active: "no", userName: "ada@acme.com" },
        null,
    ])("refuses %j", (body) => {
        expect(refused(() => readUser(body))).toMatchObject({ scimType: "invalidValue", status: 400 });
    });
});

describe(patchUser, () => {
    it.each([
        ["Okta", { op: "replace", value: { active: false } }],
        ["Microsoft Entra", { op: "Replace", path: "active", value: "False" }],
        ["a boolean at a path", { op: "replace", path: "active", value: false }],
    ])("reads a deactivation as %s sends it, and changes nothing else", (_name, operation) => {
        expect(patch(operation)).toStrictEqual({ active: false, address: "ada@acme.com", displayName: "Ada L", externalId: "x-1", userName: "ada@acme.com" });
    });

    it("changes names and addresses", () => {
        expect(patch({ op: "replace", path: "name.formatted", value: "Ada King" })).toMatchObject({ displayName: "Ada King" });
        expect(patch({ op: "replace", path: "displayName", value: "Countess" })).toMatchObject({ displayName: "Countess" });
        expect(patch({ op: "replace", path: 'emails[type eq "work"].value', value: "king@acme.com" })).toMatchObject({ address: "ada@acme.com" });
        expect(patch({ op: "replace", path: "userName", value: "king@acme.com" })).toMatchObject({ address: "king@acme.com", userName: "king@acme.com" });
        expect(patch({ op: "remove", path: "externalId" })).not.toHaveProperty("externalId");
    });

    it("removes a name that is removed, and only that", () => {
        expect(patch({ op: "remove", path: "displayName" })).not.toHaveProperty("displayName");
        expect(patch({ op: "remove", path: "name" })).toMatchObject({ displayName: "Ada L" });
        expect(patch({ op: "remove", path: "displayName" }, { op: "replace", path: "name.formatted", value: "Ada King" })).toMatchObject({
            displayName: "Ada King",
        });
    });

    it("reads the last word of several", () => {
        expect(patch({ op: "replace", path: "active", value: false }, { op: "replace", path: "active", value: true })).toMatchObject({ active: true });
    });

    it("keeps a closed person closed when the change does not say", () => {
        const closed = { ...ROW, active: false };
        const body = { Operations: [{ op: "remove", path: "active" }], schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"] };

        expect(patchUser(closed, body, BASE)).toMatchObject({ active: false });
    });

    it.each([
        [{ Operations: [{ op: "explode", path: "active" }] }],
        [{ Operations: [{ op: "replace", path: "a[[", value: 1 }] }],
        [{ Operations: "replace" }],
        [
            {
                Operations: Array.from({ length: 101 }, () => {
                    return { op: "replace", path: "active", value: false };
                }),
            },
        ],
        [{ Operations: [{ op: "remove", path: "userName" }] }],
        [undefined],
    ])("refuses %j", (body) => {
        expect(refused(() => patchUser(ROW, body && { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], ...body }, BASE))).toMatchObject({
            status: 400,
        });
    });

    it("writes nothing onto objects the server shares", () => {
        refused(() => patch({ op: "add", path: "__proto__.polluted", value: "yes" }));
        refused(() => patch({ op: "add", value: JSON.parse('{"__proto__":{"polluted":"yes"},"constructor":{"prototype":{"polluted":"yes"}}}') }));
        expect(({} as { polluted?: string }).polluted).toBeUndefined();
    });
});

describe(parseUserFilter, () => {
    const resource = toResource(ROW, BASE);

    it("tells directory ids apart by case, with a lookup or without one", () => {
        expect(parseUserFilter('externalId eq "X-1"').matches(resource)).toBe(false);
        expect(parseUserFilter('externalId eq "X-1" and active eq true').matches(resource)).toBe(false);
        expect(parseUserFilter('userName eq "ADA@acme.com" and active eq true').matches(resource)).toBe(true);
    });

    it.each(["constructor", "toString"])("looks nothing up by %s", (name) => {
        expect(parseUserFilter(`${name} eq "x"`)).not.toHaveProperty("lookup");
    });

    it("looks an exact name or directory id up, in any case of the attribute", () => {
        expect(parseUserFilter('userName eq "Ada@acme.com"')).toMatchObject({ lookup: { attribute: "userName", value: "Ada@acme.com" } });
        expect(parseUserFilter('EXTERNALID eq "x-1"')).toMatchObject({ lookup: { attribute: "externalId", value: "x-1" } });
        expect(parseUserFilter('userName eq "Ada@acme.com"').matches(resource)).toBe(true);
    });

    it.each([
        ['userName sw "ada"', true],
        ["active eq false", false],
        ['emails.value eq "ada@acme.com" and active eq true', true],
        ['userName eq "ada@acme.com" or active eq false', true],
        ['emails[type eq "work"] and not (active eq true)', false],
    ])("asks each user for %s", (query, expected) => {
        const filter = parseUserFilter(query);

        expect(filter.lookup).toBeUndefined();
        expect(filter.matches(resource)).toBe(expected);
    });

    it.each(["userName eq", "((", 'userName like "a"', "a".repeat(501)])("refuses %s", (query) => {
        expect(refused(() => parseUserFilter(query))).toMatchObject({ scimType: "invalidFilter", status: 400 });
    });
});
