/**
 * The route table is the single source for both the router and the spec; these
 * tests pin the properties that make that worth anything.
 */
import { describe, expect, it, vi } from "vitest";

import { buildOpenApiDocument, renderDocsHtml } from "./openapi";
import { missingScopes } from "./router";
import { ROUTES, toHonoPath } from "./routes";

// The chat handler drags the whole agent graph in, which does not load outside
// workerd; the route table only needs the reference.
vi.mock("../chat/http", () => {
    return { runChatStart: vi.fn() };
});

interface JsonSchema {
    $ref?: string;
    allOf?: JsonSchema[];
    anyOf?: JsonSchema[];
    oneOf?: JsonSchema[];
    properties?: Record<string, unknown>;
    required?: string[];
}

/** The object schemas `schema` stands for, its `$ref`s resolved against the document's components and its unions flattened. */
const objectSchemas = (schema: unknown): JsonSchema[] => {
    const node = schema as JsonSchema;

    if (node.$ref) {
        const name = node.$ref.replace("#/components/schemas/", "");

        return objectSchemas((buildOpenApiDocument() as { components: { schemas: Record<string, unknown> } }).components.schemas[name]);
    }

    const members = node.anyOf ?? node.oneOf ?? node.allOf;

    return members ? members.flatMap((member) => objectSchemas(member)) : [node];
};

describe("public API route table", () => {
    it("has unique operation ids and method+path pairs", () => {
        expect(new Set(ROUTES.map((route) => route.operationId)).size).toBe(ROUTES.length);
        expect(new Set(ROUTES.map((route) => `${route.method} ${route.path}`)).size).toBe(ROUTES.length);
    });

    it("requires a scope on every route except /me", () => {
        for (const route of ROUTES) {
            expect(route.scopes.length > 0 || route.path === "/me", route.operationId).toBe(true);
        }
    });

    it("requires a write scope on every mutating route", () => {
        const mutating = ROUTES.filter((candidate) => candidate.method !== "get" && candidate.operationId !== "streamChat");

        for (const route of mutating) {
            expect(
                route.scopes.some(([, action]) => action === "write"),
                route.operationId,
            ).toBe(true);
        }
    });

    it("converts path templates for hono", () => {
        expect(toHonoPath("/threads/{threadId}/messages")).toBe("/threads/:threadId/messages");
    });

    it("reports missing scopes by name", () => {
        const identity = { apiKeyId: "k", apiKeyScopes: { skills: ["read" as const] }, authMethod: "api_key" as const, userId: "u" };
        const runSkill = ROUTES.find((route) => route.operationId === "runSkill")!;

        expect(missingScopes(identity, runSkill)).toEqual(["chat:write"]);
    });
});

describe("OpenAPI document", () => {
    const document = buildOpenApiDocument("https://backend.example/");
    const paths = document["paths"] as Record<string, Record<string, Record<string, unknown>>>;

    it("is 3.1 and points at the v1 server", () => {
        expect(document["openapi"]).toBe("3.1.0");
        expect(document["servers"]).toEqual([{ url: "https://backend.example/api/v1" }]);
    });

    it("documents every served route with its scopes, parameters and error responses", () => {
        for (const route of ROUTES) {
            const operation = paths[route.path]?.[route.method];

            expect(operation, `${route.method} ${route.path}`).toBeDefined();
            expect(operation!["x-required-scopes"]).toEqual(route.scopes.map(([resource, action]) => `${resource}:${action}`));
            expect(Object.keys(operation!["responses"] as object)).toEqual(expect.arrayContaining([String(route.successStatus ?? 200), "401", "429"]));

            for (const [, name] of route.path.matchAll(/\{(\w+)\}/gu)) {
                expect((operation!["parameters"] as { name: string }[]).some((parameter) => parameter.name === name)).toBe(true);
            }
        }
    });

    it("advertises Idempotency-Key on POSTs only", () => {
        const hasHeader = (operation: Record<string, unknown>) =>
            ((operation["parameters"] as { name: string }[] | undefined) ?? []).some((parameter) => parameter.name === "Idempotency-Key");

        expect(hasHeader(paths["/tasks"]!["post"]!)).toBe(true);
        expect(hasHeader(paths["/tasks"]!["get"]!)).toBe(false);
    });

    it("documents the trigger routes with their scopes", () => {
        const operations = {
            createTrigger: paths["/triggers"]!["post"]!,
            deleteTrigger: paths["/triggers/{triggerId}"]!["delete"]!,
            getTrigger: paths["/triggers/{triggerId}"]!["get"]!,
            listTriggers: paths["/triggers"]!["get"]!,
            updateTrigger: paths["/triggers/{triggerId}"]!["patch"]!,
        };

        expect(Object.entries(operations).map(([id, operation]) => [id, operation["operationId"]])).toEqual(Object.keys(operations).map((id) => [id, id]));
        expect(operations.listTriggers["x-required-scopes"]).toEqual(["triggers:read"]);
        expect(operations.getTrigger["x-required-scopes"]).toEqual(["triggers:read"]);
        expect(operations.createTrigger["x-required-scopes"]).toEqual(["triggers:write"]);
        expect(operations.updateTrigger["x-required-scopes"]).toEqual(["triggers:write"]);
        expect(operations.deleteTrigger["x-required-scopes"]).toEqual(["triggers:write"]);
        expect(JSON.stringify(document["components"])).toContain("triggers:read");
    });

    it("advertises Idempotency-Key on trigger create, noting that a webhook create refuses it", () => {
        const parameters = (paths["/triggers"]!["post"]!["parameters"] as { description: string; name: string }[] | undefined) ?? [];
        const key = parameters.find((parameter) => parameter.name === "Idempotency-Key");

        expect(key?.description).toContain("webhook");
    });

    it("documents the clientMessageId retry answers on POST /chat", () => {
        const responses = paths["/chat"]!["post"]!["responses"] as Record<string, { description: string }>;

        expect(responses["409"]!.description).toContain("chat_start_in_progress");
        expect(responses["422"]!.description).toContain("client_message_id_reused");
        // A first send is 202; its retry is 200 with `duplicate: true`.
        expect(Object.keys(responses)).toEqual(expect.arrayContaining(["200", "202"]));
        expect(responses["200"]!.description).toContain("clientMessageId");
    });

    it("carries an optional reasoningEffort, 0 to 100, in the POST /chat body", () => {
        const operation = paths["/chat"]!["post"]! as { requestBody: { content: Record<string, { schema: unknown }> } };
        const body = objectSchemas(operation.requestBody.content["application/json"]!.schema);
        const effort = body.find((schema) => schema.properties?.["reasoningEffort"])?.properties?.["reasoningEffort"] as
            | { maximum?: number; minimum?: number; type?: string }
            | undefined;

        expect(effort).toMatchObject({ maximum: 100, minimum: 0, type: "integer" });
        expect(body.every((schema) => !(schema.required ?? []).includes("reasoningEffort"))).toBe(true);
    });

    it("carries an optional boolean fresh in the POST /chat body", () => {
        const operation = paths["/chat"]!["post"]! as { requestBody: { content: Record<string, { schema: unknown }> } };
        const body = objectSchemas(operation.requestBody.content["application/json"]!.schema);
        const fresh = body.find((schema) => schema.properties?.["fresh"])?.properties?.["fresh"] as { type?: string } | undefined;

        expect(fresh).toMatchObject({ type: "boolean" });
        expect(body.every((schema) => !(schema.required ?? []).includes("fresh"))).toBe(true);
    });

    it("carries clientMessageId in the POST /chat body, and duplicate with the first send's ids in its 200", () => {
        const operation = paths["/chat"]!["post"]! as {
            requestBody: { content: Record<string, { schema: unknown }> };
            responses: Record<string, { content: Record<string, { schema: unknown }> }>;
        };
        const body = objectSchemas(operation.requestBody.content["application/json"]!.schema);
        const clientMessageId = body.find((schema) => schema.properties?.["clientMessageId"])?.properties?.["clientMessageId"] as
            | { maxLength?: number; minLength?: number; pattern?: string; type?: string }
            | undefined;

        expect(clientMessageId).toMatchObject({ maxLength: 128, minLength: 1, type: "string" });
        expect(clientMessageId?.pattern).toBeDefined();
        expect(body.every((schema) => !(schema.required ?? []).includes("clientMessageId"))).toBe(true);

        // Both success shapes (streamed and blocking) carry `duplicate` and the first send's ids.
        const answers = objectSchemas(operation.responses["200"]!.content["application/json"]!.schema);

        expect(answers.length).toBeGreaterThanOrEqual(2);

        for (const answer of answers) {
            expect(Object.keys(answer.properties ?? {})).toEqual(expect.arrayContaining(["duplicate", "messageId", "threadId"]));
        }

        expect(answers.some((answer) => answer.properties?.["streamId"] && answer.properties["streamToken"])).toBe(true);
    });

    it("documents 409 on the trigger update only among PATCH routes", () => {
        expect(Object.keys(paths["/triggers/{triggerId}"]!["patch"]!["responses"] as object)).toContain("409");
    });

    it("documents the MCP endpoint and tags the routes behind its tools", () => {
        const operation = paths["/mcp"]!["post"]!;

        expect(operation["operationId"]).toBe("mcp");
        expect(operation["description"]).toContain("`get_thread`");
        expect(Object.keys(operation["responses"] as object)).toEqual(expect.arrayContaining(["200", "202", "401", "405"]));
        expect(paths["/threads/{threadId}"]!["get"]!["x-mcp-tools"]).toEqual(["get_thread"]);
        expect(paths["/threads/{threadId}"]!["delete"]!["x-mcp-tools"]).toBeUndefined();
        expect((document["tags"] as { name: string }[]).map((tag) => tag.name)).toContain("MCP");
    });

    it("renders escaped docs HTML", () => {
        const html = renderDocsHtml(document);

        expect(html).toContain("/api/v1/threads/{threadId}");
        expect(html).not.toContain("<script");
    });
});
