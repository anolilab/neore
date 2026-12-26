/**
 * `/scim/v2`: where a company's directory (Okta, Microsoft Entra, …) tells Neore who works there. SCIM 2.0, users only: a directory that asks for
 * groups is told there are none. Authenticated by the organization's own token, which speaks for that organization and nothing else.
 */
import type { Context } from "hono";
import { Hono } from "hono";
import type { HttpActionCtx } from "lunorash/server";

import { internal } from "../_generated/internal";
import { PUBLIC_ORIGIN } from "../env";
import { sha256Hex } from "../lib/crypto";
import { httpLogger } from "../lib/logger";
import { clientBucket } from "../lib/rate-limiter";
import { readTextWithin } from "../lib/sign-request";
import { parseUserFilter } from "./filter";
import {
    errorBody,
    listBody,
    MAX_PAGE,
    patchUser,
    readUser,
    ScimError,
    serviceProviderConfig,
    toResource,
    USER_SCHEMA,
    userResourceType,
    userSchemaDocument,
} from "./resource";
import type { ScimUserInput, ScimUserRow } from "./resource";

export const SCIM_PREFIX = "/scim/v2";

export const SCIM_TOKEN_PREFIX = "scim_";

const CONTENT_TYPE = "application/scim+json";

/** A user is a few hundred bytes; a PATCH of a hundred operations stays well below. */
const MAX_BODY_BYTES = 256 * 1024;

const BEARER = /^Bearer\s+(\S+)$/iu;

/** As `scim/functions.ts` makes them: anything else is refused without asking the database. */
const TOKEN = /^scim_[\w-]{43}$/u;

interface ScimEnv {
    Variables: { lunora: HttpActionCtx };
}

const answer = (body: object | null, status = 200, headers: Record<string, string> = {}): Response =>
    new Response(body === null ? null : JSON.stringify(body), { headers: { "cache-control": "no-store", "content-type": CONTENT_TYPE, ...headers }, status });

const baseUrlOf = (request: Request): string => `${PUBLIC_ORIGIN || new URL(request.url).origin}${SCIM_PREFIX}`;

const tooMany = (): ScimError => new ScimError(429, "Too many requests. Try again shortly.");

/** The connection a token speaks for: every change is held to it (`scim/store.ts`). */
interface Connection {
    connectedAt: number;
    organizationId: string;
}

const authenticate = async (ctx: HttpActionCtx, request: Request): Promise<Connection> => {
    const token = BEARER.exec(request.headers.get("authorization") ?? "")?.[1];

    if (!token || !TOKEN.test(token)) {
        throw new ScimError(401, "Send the organization's provisioning token as a bearer token.");
    }

    const answered = await ctx.runMutation(internal.scim.store.authenticate, {
        caller: clientBucket(request.headers.get("cf-connecting-ip") ?? "unknown"),
        tokenHash: await sha256Hex(token),
    });

    if ("refusal" in answered) {
        throw answered.refusal === "limited" ? tooMany() : REFUSALS.disconnected();
    }

    const { ok } = await ctx.runMutation(internal.lib.rate_limiter_mutations.applyRateLimit, {
        identifier: answered.connection.organizationId,
        key: "scim/request:free",
    });

    if (!ok) {
        throw tooMany();
    }

    return answered.connection;
};

const readBody = async (request: Request): Promise<unknown> => {
    const text = await readTextWithin(request, MAX_BODY_BYTES);

    if (text === null) {
        throw new ScimError(413, "The request body is too large.");
    }

    try {
        return JSON.parse(text);
    } catch {
        throw new ScimError(400, "The request body is not valid JSON.", "invalidSyntax");
    }
};

const REFUSALS: Readonly<Record<"changed" | "conflict" | "disconnected" | "domain" | "full" | "gone" | "members_full" | "only_owner", () => ScimError>> = {
    changed: () => new ScimError(409, "The user was changed at the same time. Send the change again."),
    conflict: () => new ScimError(409, "Another user of this directory has this user name or address.", "uniqueness"),
    disconnected: () => new ScimError(401, "This provisioning token is not valid any more."),
    domain: () => new ScimError(400, "The address is not of a domain the organization has verified in Neore.", "invalidValue"),
    full: () => new ScimError(400, "The organization's directory holds the most users Neore takes.", "tooMany"),
    gone: () => new ScimError(404, "There is no such user."),
    members_full: () => new ScimError(400, "The organization has the most members Neore allows. Make room for this person first.", "tooMany"),
    only_owner: () => new ScimError(400, "This person is the organization's only owner in Neore. Make somebody else an owner first.", "mutability"),
};

const userOf = (outcome: { refusal: keyof typeof REFUSALS } | { user: ScimUserRow }): ScimUserRow => {
    if ("refusal" in outcome) {
        throw REFUSALS[outcome.refusal]();
    }

    return outcome.user;
};

type Handler = (call: { baseUrl: string; connection: Connection; ctx: HttpActionCtx; id: string; request: Request }) => Promise<Response>;

/** Any route: who is asking first, and every failure in SCIM's own words. */
const route =
    (handler: Handler) =>
    async (c: Context<ScimEnv>): Promise<Response> => {
        try {
            const ctx = c.var.lunora;
            const request = c.req.raw;
            const connection = await authenticate(ctx, request);

            return await handler({ baseUrl: baseUrlOf(request), connection, ctx, id: c.req.param("id") ?? "", request });
        } catch (error) {
            if (error instanceof ScimError) {
                return answer(errorBody(error), error.status, {
                    ...(error.status === 401 && { "www-authenticate": "Bearer" }),
                    ...(error.status === 429 && { "retry-after": "10" }),
                });
            }

            httpLogger.error("A provisioning request failed", { error });

            return answer(errorBody({ message: "Neore could not handle this request. Try again.", scimType: undefined, status: 500 }), 500);
        }
    };

const numberOf = (value: string | null, fallback: number): number => {
    const parsed = Number.parseInt(value ?? "", 10);

    return Number.isNaN(parsed) ? fallback : parsed;
};

const listUsers: Handler = async ({ baseUrl, connection: { organizationId }, ctx, request }) => {
    const { searchParams } = new URL(request.url);
    const query = searchParams.get("filter");
    const filter = query ? parseUserFilter(query) : undefined;
    const rows = await ctx.runQuery(internal.scim.store.listUsers, { organizationId, ...(filter?.lookup && { lookup: filter.lookup }) });
    const resources = rows.map((row) => toResource(row, baseUrl)).filter((resource) => filter === undefined || filter.matches(resource));
    // RFC 7644 3.4.2.4: counted from 1, a start below it is 1, and a negative count is 0.
    const startIndex = Math.max(1, numberOf(searchParams.get("startIndex"), 1));
    const count = Math.min(MAX_PAGE, Math.max(0, numberOf(searchParams.get("count"), MAX_PAGE)));

    return answer(listBody(resources.slice(startIndex - 1, startIndex - 1 + count), resources.length, startIndex));
};

const readRow = async (ctx: HttpActionCtx, organizationId: string, id: string): Promise<ScimUserRow> => {
    const row = await ctx.runQuery(internal.scim.store.getUser, { id, organizationId });

    if (row === null) {
        throw REFUSALS.gone();
    }

    return row;
};

const createUser: Handler = async ({ baseUrl, connection, ctx, request }) => {
    const user = userOf(await ctx.runMutation(internal.scim.store.createUser, { connection, user: readUser(await readBody(request)) }));

    return answer(toResource(user, baseUrl), 201, { location: `${baseUrl}/Users/${user.id}` });
};

/** Tries for a user that two requests change at once: directories send several about one person in a row. */
const CHANGE_TRIES = 3;

/** PUT replaces the user, PATCH changes it: both end in the whole user as it is to be, made again when it was changed meanwhile. */
const changeUser =
    (change: (row: ScimUserRow, body: unknown, baseUrl: string) => ScimUserInput): Handler =>
    async ({ baseUrl, connection, ctx, id, request }) => {
        const body = await readBody(request);
        const attempt = async (triesLeft: number): Promise<ScimUserRow> => {
            const row = await readRow(ctx, connection.organizationId, id);
            const outcome = await ctx.runMutation(internal.scim.store.saveUser, { connection, id, readAt: row.updatedAt, user: change(row, body, baseUrl) });

            return "refusal" in outcome && outcome.refusal === "changed" && triesLeft > 1 ? await attempt(triesLeft - 1) : userOf(outcome);
        };

        return answer(toResource(await attempt(CHANGE_TRIES), baseUrl));
    };

const deleteUser: Handler = async ({ connection, ctx, id }) => {
    const refusal = await ctx.runMutation(internal.scim.store.deleteUser, { connection, id });

    if (refusal) {
        throw REFUSALS[refusal]();
    }

    return answer(null, 204);
};

const only = (id: string, document: (baseUrl: string) => object, baseUrl: string, wanted: string): Response => {
    if (id !== wanted) {
        throw new ScimError(404, "There is no such resource.");
    }

    return answer(document(baseUrl));
};

const notFound: Handler = async () => {
    throw new ScimError(404, "There is no such resource.");
};

export const createScimRouter = (): Hono<ScimEnv> => {
    const app = new Hono<ScimEnv>();

    app.get(
        "/ServiceProviderConfig",
        route(async ({ baseUrl }) => answer(serviceProviderConfig(baseUrl))),
    );
    app.get(
        "/ResourceTypes",
        route(async ({ baseUrl }) => answer(listBody([userResourceType(baseUrl)], 1, 1))),
    );
    app.get(
        "/ResourceTypes/:id",
        route(async ({ baseUrl, id }) => only(id, userResourceType, baseUrl, "User")),
    );
    app.get(
        "/Schemas",
        route(async ({ baseUrl }) => answer(listBody([userSchemaDocument(baseUrl)], 1, 1))),
    );
    app.get(
        "/Schemas/:id",
        route(async ({ baseUrl, id }) => only(id, userSchemaDocument, baseUrl, USER_SCHEMA)),
    );
    app.get("/Users", route(listUsers));
    app.post("/Users", route(createUser));
    app.get(
        "/Users/:id",
        route(async ({ baseUrl, connection, ctx, id }) => answer(toResource(await readRow(ctx, connection.organizationId, id), baseUrl))),
    );
    app.put("/Users/:id", route(changeUser((row, body) => readUser(body, row.active))));
    app.patch("/Users/:id", route(changeUser(patchUser)));
    app.delete("/Users/:id", route(deleteUser));
    // Directories look for groups even when told of none.
    app.get(
        "/Groups",
        route(async () => answer(listBody([], 0, 1))),
    );
    app.all("/*", route(notFound));

    return app;
};
