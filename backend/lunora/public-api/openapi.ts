/**
 * The OpenAPI 3.1 document for `/api/v1`, built from the route table in
 * `routes.ts` — the same table the router mounts — so a route cannot be served
 * undocumented or documented unserved. Served at `/api/v1/openapi.json`.
 */
import z from "zod/v4";

import { API_ERROR_CODES, type ApiErrorCode } from "./errors";
import { IDEMPOTENCY_HEADER } from "./idempotency";
import { MCP_PATH, PUBLIC_API_PREFIX } from "./identity";
import type { RouteDefinition } from "./routes";
import { ROUTES } from "./routes";
import { zErrorBodySchema } from "./schemas";
import { API_ACTIONS, API_RESOURCES, formatScope } from "./scopes";

export const PUBLIC_API_VERSION = "1.0.0";

const TRAILING_SLASH = /\/$/u;

type JsonSchema = Record<string, unknown>;

const toSchema = (schema: z.ZodType, io: "input" | "output"): JsonSchema => {
    const document = z.toJSONSchema(schema, { io, unrepresentable: "any" }) as JsonSchema;

    // Embedded in an OpenAPI document, which declares its own dialect.
    delete document["$schema"];

    return document;
};

const errorResponse = (description: string) => {
    return { content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } }, description };
};

export const pathParameters = (path: string) =>
    [...path.matchAll(/\{(\w+)\}/gu)].map((match) => {
        return { in: "path", name: match[1], required: true, schema: { type: "string" } };
    });

export const queryParameters = (route: RouteDefinition) => {
    if (!route.query) {
        return [];
    }

    const schema = toSchema(route.query, "input") as { properties?: Record<string, JsonSchema>; required?: string[] };

    return Object.entries(schema.properties ?? {}).map(([name, property]) => {
        return {
            ...(typeof property["description"] === "string" && { description: property["description"] }),
            in: "query",
            name,
            required: schema.required?.includes(name) ?? false,
            schema: { type: "string" },
        };
    });
};

/** The JSON Schema of a route's request body, for the tools that take its fields as arguments. */
export const bodyJsonSchema = (route: RouteDefinition): { properties?: Record<string, JsonSchema>; required?: string[] } =>
    route.body ? (toSchema(route.body, "input") as { properties?: Record<string, JsonSchema>; required?: string[] }) : {};

/** The refusals a route lists itself, for one status. */
const ownRefusals = ({ refuses = {} }: RouteDefinition, status: number): string[] =>
    Object.entries(refuses)
        .filter(([code]) => API_ERROR_CODES[code as ApiErrorCode] === status)
        .map(([code, why]) => `\`${code}\` (${why})`);

const operation = (route: RouteDefinition) => {
    const status = String(route.successStatus ?? 200);
    const scopes = route.scopes.map(([resource, action]) => formatScope(resource, action));
    const scopeList = scopes.map((scope) => `\`${scope}\``).join(", ");
    const scopeNote = scopes.length > 0 ? `Requires: ${scopeList}.` : "Any valid key.";
    const parameters = [...pathParameters(route.path), ...queryParameters(route)];

    if (route.method === "post" && route.noIdempotency !== true) {
        parameters.push({
            description: `Makes the POST safe to retry: the same key with the same body replays the first response for 24 hours.${
                typeof route.noIdempotency === "function" ? " A request whose reply carries a one-time secret (a webhook trigger) refuses the header." : ""
            }`,
            in: "header",
            name: IDEMPOTENCY_HEADER,
            required: false,
            schema: { type: "string" },
        } as never);
    }

    const successContent =
        route.response === "ndjson"
            ? { "application/x-ndjson": { schema: { type: "string" } } }
            : { "application/json": { schema: toSchema(route.response, "output") } };

    const mcpNote = route.mcp ? `Also an MCP tool (\`POST ${MCP_PATH}\`): ${route.mcp.map((entry) => `\`${entry.tool}\``).join(", ")}.` : undefined;

    return {
        description: [route.description, scopeNote, mcpNote].filter(Boolean).join("\n\n"),
        operationId: route.operationId,
        ...(parameters.length > 0 && { parameters }),
        ...(route.body && { requestBody: { content: { "application/json": { schema: toSchema(route.body, "input") } }, required: true } }),
        responses: {
            400: errorResponse("`invalid_request`"),
            401: errorResponse("`unauthenticated` or `invalid_api_key`"),
            403: errorResponse([...ownRefusals(route, 403), "`insufficient_scope` or `forbidden`"].join(", ")),
            404: errorResponse("`not_found`"),
            [status]: { content: successContent, description: "Success" },
            // A retry with the same `clientMessageId` answers the first send's ids with 200 and `duplicate: true`.
            ...(route.takesClientMessageId &&
                status !== "200" && {
                    200: { content: successContent, description: "A retry of a send with the same `clientMessageId`: its first ids, with `duplicate: true`." },
                }),
            ...(route.method === "post" &&
                route.noIdempotency !== true && {
                    409: errorResponse(
                        [
                            ...ownRefusals(route, 409),
                            ...(route.mayRefuseHostThread ? ["`host_thread_read_only` (the thread runs on a paired computer)"] : []),
                            ...(route.stopsRun
                                ? [
                                      "`run_superseded` (the run has ended and a newer run or app edit of the thread replaced it; `error.details.status` is its final status: `done`, `error` or `timeout`)",
                                  ]
                                : []),
                            "`conflict`, `idempotency_in_progress` or `idempotency_outcome_unknown`",
                        ].join(", "),
                    ),
                    422: errorResponse(
                        route.takesClientMessageId
                            ? "`idempotency_conflict` or `client_message_id_reused` (the `clientMessageId` was used for a different request)"
                            : "`idempotency_conflict`",
                    ),
                }),
            ...(route.mayConflict && route.method !== "post" && { 409: errorResponse("`conflict`") }),
            429: errorResponse("`rate_limited` (per key) or `daily_limit_reached`; honour `Retry-After`"),
            500: errorResponse("`internal_error`"),
        },
        security: [{ bearerAuth: [] }],
        summary: route.summary,
        tags: [route.tag],
        ...(route.mcp && { "x-mcp-tools": route.mcp.map((entry) => entry.tool) }),
        "x-required-scopes": scopes,
    };
};

const MCP_TAG = "MCP";

/** The MCP endpoint is not a route-table entry (it dispatches over them), so the document describes it by hand. */
const mcpOperation = () => {
    const tools = ROUTES.flatMap((route) => route.mcp?.map((entry) => entry.tool) ?? []);

    return {
        description: [
            "A Streamable HTTP MCP endpoint over this API: one JSON-RPC message per POST, answered as JSON. It serves `initialize`, `server/discover`, `ping`, `tools/list` and `tools/call`, with no sessions, streams, resources or prompts.",
            `Tools: ${tools.map((tool) => `\`${tool}\``).join(", ")}. \`tools/list\` shows only the tools the key's scopes allow, and \`tools/call\` checks them again.`,
            "A tool call runs the route behind it with the same scopes and per-key limits. A refusal (`insufficient_scope`, `not_found`, `rate_limited`) is a tool result with `isError: true` carrying this API's error body.",
        ].join("\n\n"),
        operationId: "mcp",
        requestBody: { content: { "application/json": { schema: { type: "object" } } }, required: true },
        responses: {
            200: { content: { "application/json": { schema: { type: "object" } } }, description: "A JSON-RPC response." },
            202: { description: "A notification was accepted." },
            400: { description: "A malformed or unsupported JSON-RPC message." },
            401: errorResponse("`unauthenticated` or `invalid_api_key`"),
            405: errorResponse("`method_not_allowed`: only POST is supported."),
        },
        security: [{ bearerAuth: [] }],
        summary: "Talk to the API as an MCP server",
        tags: [MCP_TAG],
    };
};

export const buildOpenApiDocument = (serverUrl?: string): Record<string, unknown> => {
    const paths: Record<string, Record<string, unknown>> = {};

    for (const route of ROUTES) {
        paths[route.path] = { ...paths[route.path], [route.method]: operation(route) };
    }

    paths[MCP_PATH] = { post: mcpOperation() };

    return {
        components: {
            schemas: { Error: toSchema(zErrorBodySchema, "output") },
            securitySchemes: {
                bearerAuth: {
                    description: `An API key from Settings → API keys, sent as \`Authorization: Bearer <key>\` (or \`X-API-Key\`). Scopes: ${API_RESOURCES.flatMap((resource) => API_ACTIONS.map((action) => formatScope(resource, action))).join(", ")}.`,
                    scheme: "bearer",
                    type: "http",
                },
            },
        },
        info: {
            description: [
                "Programmatic access to chats, threads, skills, tasks, triggers, the knowledge base and memories.",
                "",
                `**Errors** share one shape — \`{ "error": { "code", "message", "requestId" } }\`. Codes: ${Object.keys(API_ERROR_CODES)
                    .map((code) => `\`${code}\``)
                    .join(", ")}.`,
                "",
                "**Pagination**: list endpoints take `limit` (1-100) and `cursor`, and answer `{ data, nextCursor }`; `nextCursor` is `null` on the last page.",
                "",
                "**Rate limits** apply per API key (reads and writes separately) on top of your account's own limits, including the daily message limit.",
            ].join("\n"),
            title: "Neore API",
            version: PUBLIC_API_VERSION,
        },
        openapi: "3.1.0",
        paths,
        servers: [{ url: serverUrl ? `${serverUrl.replace(TRAILING_SLASH, "")}${PUBLIC_API_PREFIX}` : PUBLIC_API_PREFIX }],
        tags: [...new Set([...ROUTES.map((route) => route.tag), MCP_TAG])].map((name) => {
            return { name };
        }),
    };
};

/** A dependency-free reference page over the spec: no CDN script, nothing to allowlist. */
export const renderDocsHtml = (document: Record<string, unknown>): string => {
    const escape = (value: string): string => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
    const paths = document["paths"] as Record<string, Record<string, { description?: string; summary: string; tags: string[] }>>;
    const rows = Object.entries(paths).flatMap(([path, methods]) =>
        Object.entries(methods).map(
            ([method, op]) =>
                `<section><h3><code class="m m-${method}">${method.toUpperCase()}</code> <code>${escape(PUBLIC_API_PREFIX + path)}</code></h3><p><strong>${escape(op.summary)}</strong></p>${(
                    op.description ?? ""
                )
                    .split("\n\n")
                    .map((paragraph) => `<p>${escape(paragraph)}</p>`)
                    .join("")}</section>`,
        ),
    );
    const info = document["info"] as { description: string; title: string; version: string };

    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(info.title)} reference</title>
<style>body{font:15px/1.55 system-ui,sans-serif;max-width:52rem;margin:2rem auto;padding:0 1rem;color:#1b1b1f;background:#fff}@media(prefers-color-scheme:dark){body{color:#e6e6ea;background:#141417}section{border-color:#333}}h1{margin-bottom:.2rem}section{border-top:1px solid #ddd;padding:.4rem 0}code{font:13px ui-monospace,monospace}.m{padding:.1rem .4rem;border-radius:4px;color:#fff}.m-get{background:#2b6cb0}.m-post{background:#2f855a}.m-delete{background:#c53030}pre{white-space:pre-wrap}</style></head>
<body><main><h1>${escape(info.title)}</h1><p>Version ${escape(info.version)} · <a href="${PUBLIC_API_PREFIX}/openapi.json">openapi.json</a></p><pre>${escape(info.description)}</pre>${rows.join("")}</main></body></html>`;
};
