import z from "zod/v4";
import { describe, expect, it } from "vitest";

import { graphqlRequest, statusOfGraphqlError } from "./graphql";
import type { HostRequest } from "./origin-fetch";

/** A requester that answers every call with `body` and records what it was sent. */
const answering = (body: unknown) => {
    const sent: { json: unknown; method: string | undefined; path: string }[] = [];
    const request: HostRequest = async (path, options) => {
        sent.push({ json: options?.json, method: options?.method, path });

        return Response.json(body);
    };

    return { request, sent };
};

const SCHEMA = z.object({ viewer: z.object({ login: z.string() }) });

describe("graphqlRequest", () => {
    it("posts the query with its variables and returns the parsed data", async () => {
        const { request, sent } = answering({ data: { viewer: { login: "octocat" } } });

        expect(await graphqlRequest(request, "query { viewer { login } }", { a: 1 }, SCHEMA)).toEqual({ viewer: { login: "octocat" } });
        expect(sent).toEqual([{ json: { query: "query { viewer { login } }", variables: { a: 1 } }, method: "POST", path: "/graphql" }]);
    });

    it("treats a 200 that carries errors as a failure, with the status the error type stands for", async () => {
        const { request } = answering({ data: null, errors: [{ message: "Could not resolve", type: "NOT_FOUND" }] });

        await expect(graphqlRequest(request, "q", {}, SCHEMA)).rejects.toMatchObject({ name: "HostApiError", status: 404 });
    });

    it("uses the rest of a list whose forbidden entries the caller skips, and refuses anything else that is forbidden", async () => {
        const listSchema = z.object({ items: z.array(z.string().nullable()) });
        const hidden = { message: "Resource protected by organization SAML enforcement", path: ["items", 1], type: "FORBIDDEN" };
        const read = async (errors: unknown[], skipForbiddenEntries: boolean) =>
            await graphqlRequest(answering({ data: { items: ["a", null] }, errors }).request, "q", {}, listSchema, "/graphql", { skipForbiddenEntries });

        await expect(read([hidden], true)).resolves.toEqual({ items: ["a", null] });
        await expect(read([hidden], false)).rejects.toMatchObject({ status: 403 });
        await expect(read([hidden, { path: ["items"], type: "FORBIDDEN" }], true)).rejects.toMatchObject({ status: 403 });
        await expect(read([hidden, { path: ["items", 1], type: "NOT_FOUND" }], true)).rejects.toMatchObject({ status: 404 });
    });

    it("keeps the reason of a refused mutation, bounded, and flags a rate limit", async () => {
        const refused = answering({ errors: [{ message: "x".repeat(1000), type: "UNPROCESSABLE" }] });
        const limited = answering({ errors: [{ message: "slow down", type: "RATE_LIMITED" }] });

        await expect(graphqlRequest(refused.request, "q", {}, SCHEMA)).rejects.toMatchObject({ detail: "x".repeat(300), status: 422 });
        await expect(graphqlRequest(limited.request, "q", {}, SCHEMA)).rejects.toMatchObject({ rateLimited: true, status: 429 });
    });

    it("keeps an error with no type a refusal for every caller but a write that may have run", async () => {
        const untyped = { errors: [{ message: "Something went wrong while executing your query. This may be the result of a timeout." }] };

        await expect(graphqlRequest(answering(untyped).request, "q", {}, SCHEMA)).rejects.toMatchObject({ status: 422 });
        await expect(graphqlRequest(answering(untyped).request, "q", {}, SCHEMA, "/graphql", { untypedMayHaveRun: true })).rejects.toMatchObject({
            status: 0,
        });
    });

    it("keeps a validation error a refusal even for a write that may have run: nothing executed", async () => {
        const validation = { errors: [{ extensions: { code: "undefinedField" }, message: "Field 'x' doesn't exist on type 'Mutation'" }] };

        await expect(graphqlRequest(answering(validation).request, "q", {}, SCHEMA, "/graphql", { untypedMayHaveRun: true })).rejects.toMatchObject({
            status: 422,
        });
    });

    it("reads an execution error that carries a code as unconfirmed: it may have taken effect", async () => {
        const execution = { errors: [{ extensions: { code: "INTERNAL_SERVER_ERROR" }, message: "Something went wrong" }] };

        await expect(graphqlRequest(answering(execution).request, "q", {}, SCHEMA, "/graphql", { untypedMayHaveRun: true })).rejects.toMatchObject({
            status: 0,
        });
    });

    it("refuses data of the wrong shape", async () => {
        const { request } = answering({ data: { viewer: { login: 7 } } });

        await expect(graphqlRequest(request, "q", {}, SCHEMA)).rejects.toMatchObject({ name: "HostApiError" });
    });

    it.each([
        ["FORBIDDEN", 403],
        ["INSUFFICIENT_SCOPES", 403],
        ["NOT_FOUND", 404],
        ["SOMETHING_NEW", 422],
        [undefined, 422],
    ])("maps %s to %i", (type, status) => {
        expect(statusOfGraphqlError(type)).toBe(status);
    });
});
