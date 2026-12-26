/**
 * The wire side of SCIM 2.0 (RFC 7643, 7644): what a user looks like to a directory, and how one it sends is read. Pure.
 *
 * Kept of a person: the name they sign in to the directory with, one address, the directory's own id, a display name and whether they are
 * active. Anything else a directory sends (phone, manager, department) is read and dropped.
 */
import type { ScimPatchOperation, ScimResource } from "scim-patch";
import { patchBodyValidation, scimPatch } from "scim-patch";
import { array, boolean, enum as zodEnum, object, string, union } from "zod";

import { cutText } from "../lib/cut-text";
import { isAddress } from "./address";

export const USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
const LIST_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:ListResponse";
const ERROR_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:Error";
const CONFIG_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig";
const RESOURCE_TYPE_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:ResourceType";
const SCHEMA_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:Schema";

export type ScimType = "invalidFilter" | "invalidPath" | "invalidSyntax" | "invalidValue" | "mutability" | "tooMany" | "uniqueness";

/** A refusal in SCIM's own words. */
export class ScimError extends Error {
    public readonly scimType: ScimType | undefined;

    public readonly status: number;

    public constructor(status: number, detail: string, scimType?: ScimType) {
        super(detail);
        this.name = "ScimError";
        this.scimType = scimType;
        this.status = status;
    }
}

export const errorBody = ({ message, scimType, status }: Pick<ScimError, "message" | "scimType" | "status">): object => {
    return { detail: message, schemas: [ERROR_SCHEMA], status: String(status), ...(scimType && { scimType }) };
};

/** What is stored of a directory's user. */
export interface ScimUserInput {
    active: boolean;
    /** The address they sign in to Neore with. */
    address: string;
    displayName?: string;
    externalId?: string;
    userName: string;
}

export interface ScimUserRow extends ScimUserInput {
    createdAt: number;
    id: string;
    updatedAt: number;
}

/** Directories also send `"True"` and `"False"` (Microsoft Entra does, in a PATCH). Anything else is refused: it decides whether an account is closed. */
const activeSchema = union([
    boolean(),
    string()
        .toLowerCase()
        .pipe(zodEnum(["false", "true"]))
        .transform((value) => value === "true"),
]);

const MAX_NAME = 200;

const text = (max: number) => string().trim().max(max);

const userSchema = object({
    active: activeSchema.nullish(),
    displayName: text(MAX_NAME).nullish(),
    emails: array(object({ primary: union([boolean(), string()]).nullish(), value: text(320).nullish() }))
        .max(20)
        .nullish(),
    externalId: text(200).nullish(),
    name: object({ familyName: text(100).nullish(), formatted: text(200).nullish(), givenName: text(100).nullish() }).nullish(),
    userName: text(320).min(1),
});

const isPrimary = (value: boolean | string | null | undefined): boolean => value === true || (typeof value === "string" && value.toLowerCase() === "true");

/**
 * The user a directory sent. The address is the user name when that is one, else the primary email. `isActive` is what holds when it does not
 * say: a change that leaves it out must not open a closed account.
 */
export const readUser = (body: unknown, isActive = true): ScimUserInput => {
    const result = userSchema.safeParse(body);

    if (!result.success) {
        const [issue] = result.error.issues;

        throw new ScimError(400, `${issue?.path.join(".") || "The request body"}: ${issue?.message ?? "is not valid"}`, "invalidValue");
    }

    const { active, displayName, emails, externalId, name, userName } = result.data;
    const mails = (emails ?? []).filter((email) => email.value);
    const address = isAddress(userName) ? userName : (mails.find((email) => isPrimary(email.primary)) ?? mails[0])?.value;

    if (!address || !isAddress(address)) {
        throw new ScimError(400, "Send an email address as userName or in emails.", "invalidValue");
    }

    const shownName = displayName || name?.formatted || cutText([name?.givenName, name?.familyName].filter(Boolean).join(" "), MAX_NAME);

    return {
        active: active ?? isActive,
        address,
        userName,
        ...(shownName && { displayName: shownName }),
        ...(externalId && { externalId }),
    };
};

const isoTime = (at: number): string => new Date(at).toISOString();

export const toResource = (row: ScimUserRow, baseUrl: string): object => {
    return {
        active: row.active,
        emails: [{ primary: true, type: "work", value: row.address }],
        id: row.id,
        meta: { created: isoTime(row.createdAt), lastModified: isoTime(row.updatedAt), location: `${baseUrl}/Users/${row.id}`, resourceType: "User" },
        schemas: [USER_SCHEMA],
        userName: row.userName,
        ...(row.displayName && { displayName: row.displayName, name: { formatted: row.displayName } }),
        ...(row.externalId && { externalId: row.externalId }),
    };
};

type NamedResource = ScimResource & { displayName?: string; name?: { familyName?: string; formatted?: string; givenName?: string } };

/**
 * One name is kept of a person, and shown as `displayName` and as `name`. Of a changed resource the one that was changed says what it is: the
 * other is still made from the old name, and would bring it back.
 */
const withOneName = (after: NamedResource, before: NamedResource): NamedResource => {
    const { displayName, name, ...rest } = after;
    const isNameNew = JSON.stringify(name) !== JSON.stringify(before.name) && Boolean(name?.formatted || name?.givenName || name?.familyName);

    if (displayName !== before.displayName) {
        return { ...rest, ...(displayName !== undefined && { displayName }), ...(isNameNew && displayName === undefined && { name }) };
    }

    return isNameNew ? { ...rest, name } : { ...rest, displayName };
};

/** Operations one PATCH may hold. */
const MAX_OPERATIONS = 100;

/** The user after a PATCH. `scim-patch` works on the resource as the directory sees it, so any path it can name works. */
export const patchUser = (row: ScimUserRow, body: unknown, baseUrl: string): ScimUserInput => {
    const { Operations: operations } = (body ?? {}) as { Operations?: unknown };

    if (!Array.isArray(operations) || operations.length > MAX_OPERATIONS) {
        throw new ScimError(400, `Send between 1 and ${String(MAX_OPERATIONS)} operations.`, "invalidSyntax");
    }

    const before = toResource(row, baseUrl) as NamedResource & { userName: string };

    try {
        patchBodyValidation(body as never);

        const after = scimPatch(before, operations as ScimPatchOperation[], { mutateDocument: false, treatMissingAsAdd: true });

        return readUser(withOneName(after, before), row.active);
    } catch (error) {
        if (error instanceof ScimError) {
            throw error;
        }

        throw new ScimError(400, "This change cannot be applied to the user.", "invalidPath");
    }
};

export const listBody = (resources: object[], totalResults: number, startIndex: number): object => {
    return { itemsPerPage: resources.length, Resources: resources, schemas: [LIST_SCHEMA], startIndex, totalResults };
};

/** The most users one page answers. */
export const MAX_PAGE = 200;

export const serviceProviderConfig = (baseUrl: string): object => {
    const no = { supported: false };

    return {
        authenticationSchemes: [
            { description: "The token from the organization's settings, as a bearer token", name: "Bearer token", primary: true, type: "oauthbearertoken" },
        ],
        bulk: { ...no, maxOperations: 0, maxPayloadSize: 0 },
        changePassword: no,
        etag: no,
        filter: { maxResults: MAX_PAGE, supported: true },
        meta: { location: `${baseUrl}/ServiceProviderConfig`, resourceType: "ServiceProviderConfig" },
        patch: { supported: true },
        schemas: [CONFIG_SCHEMA],
        sort: no,
    };
};

export const userResourceType = (baseUrl: string): object => {
    return {
        endpoint: "/Users",
        id: "User",
        meta: { location: `${baseUrl}/ResourceTypes/User`, resourceType: "ResourceType" },
        name: "User",
        schema: USER_SCHEMA,
        schemas: [RESOURCE_TYPE_SCHEMA],
    };
};

const attribute = (name: string, type: string, more: object = {}): object => {
    return { caseExact: false, multiValued: false, mutability: "readWrite", name, required: false, returned: "default", type, uniqueness: "none", ...more };
};

export const userSchemaDocument = (baseUrl: string): object => {
    return {
        attributes: [
            attribute("userName", "string", { required: true, uniqueness: "server" }),
            attribute("displayName", "string"),
            attribute("externalId", "string", { caseExact: true }),
            attribute("active", "boolean"),
            attribute("emails", "complex", { multiValued: true, subAttributes: [attribute("value", "string"), attribute("primary", "boolean")] }),
            attribute("name", "complex", {
                subAttributes: [attribute("formatted", "string"), attribute("givenName", "string"), attribute("familyName", "string")],
            }),
        ],
        id: USER_SCHEMA,
        meta: { location: `${baseUrl}/Schemas/${USER_SCHEMA}`, resourceType: "Schema" },
        name: "User",
        schemas: [SCHEMA_SCHEMA],
    };
};
