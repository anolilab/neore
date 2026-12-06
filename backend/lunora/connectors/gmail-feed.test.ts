/**
 * The Gmail inbox read fails closed: only a valid, empty envelope means "no mail"; a tool error, a result in another shape,
 * a missing result and a search too big for one check are failed checks. The client is asked for the one read tool.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Id } from "../_generated/dataModel";
import { EventCheckError } from "../triggers/event-sources/check-failure";
import { GMAIL_INBOX_TOOL, parseSearchThreads, payloadOf, readGmailInbox, readInboxPages } from "./gmail-feed";
import type { ConnectorGrant } from "./lib/grant-runtime";
import { encryptConnectorTokens } from "./lib/token-crypto";

const mcp = vi.hoisted(() => {
    return { createMCPClient: vi.fn() };
});

vi.mock("@ai-sdk/mcp", () => {
    return { createMCPClient: mcp.createMCPClient };
});

beforeAll(() => {
    vi.stubEnv("CONNECTOR_ENCRYPTION_KEY", btoa("k".repeat(32)));
});

const message = (id: string, extra: Record<string, unknown> = {}) => {
    return {
        date: "2026-12-06T08:00:00Z",
        id,
        labelIds: ["INBOX"],
        sender: "ada@example.com",
        snippet: "Hello",
        subject: "Hi",
        viewUrl: "https://mail",
        ...extra,
    };
};
const thread = (id: string, messages: unknown[]) => {
    return { id, messageCount: messages.length, messages, viewUrl: "https://mail" };
};

describe("payloadOf", () => {
    it("takes the structured content, or the JSON in the first text part", () => {
        expect(payloadOf({ structuredContent: { threads: [] } })).toEqual({ threads: [] });
        expect(payloadOf({ content: [{ text: '{"threads":[]}', type: "text" }] })).toEqual({ threads: [] });
    });

    it("throws for a tool error, a missing or unreadable result", () => {
        expect(() => payloadOf({ content: [{ text: "boom", type: "text" }], isError: true })).toThrow(EventCheckError);
        expect(() => payloadOf(null)).toThrow(EventCheckError);
        expect(() => payloadOf({ content: [] })).toThrow(EventCheckError);
        expect(() => payloadOf({ content: [{ text: "not json", type: "text" }] })).toThrow(EventCheckError);
    });
});

describe("parseSearchThreads", () => {
    it("reads an empty envelope as no mail, which Google documents for zero matches", () => {
        expect(parseSearchThreads({})).toEqual({ items: [] });
    });

    it("reads the newest message of each thread, and marks the person's own", () => {
        const { items } = parseSearchThreads({
            nextPageToken: "p2",
            threads: [thread("t1", [message("m1"), message("m2")]), thread("t2", [message("m3", { labelIds: ["SENT"] })])],
        });

        expect(items.map((item) => [item.id, item.own])).toEqual([
            ["m2", false],
            ["m3", true],
        ]);
    });

    it.each([
        ["an answer in another shape", { error: "quota" }],
        ["a thread with no message", { threads: [thread("t1", [])] }],
        ["a message with no id", { threads: [thread("t1", [{ sender: "a" }])] }],
        ["a thread that is not an object", { threads: ["t1"] }],
        ["a result that is not an object", "ok"],
    ])("fails for %s, never reading it as no mail", (_name, raw) => {
        expect(() => parseSearchThreads(raw)).toThrow(EventCheckError);
    });
});

describe("readInboxPages", () => {
    it("reads past an empty page that still has a next token, and joins the owner's search terms", async () => {
        const call = vi
            .fn()
            .mockResolvedValueOnce({ structuredContent: { nextPageToken: "p2", threads: [] } })
            .mockResolvedValueOnce({ structuredContent: { threads: [thread("t1", [message("m1")])] } });

        const items = await readInboxPages(call, " from:client@example.com ");

        expect(items.map((item) => item.id)).toEqual(["m1"]);
        expect(call).toHaveBeenNthCalledWith(1, { query: `${GMAIL_INBOX_TOOL.query} from:client@example.com` });
        expect(call).toHaveBeenNthCalledWith(2, { pageToken: "p2", query: `${GMAIL_INBOX_TOOL.query} from:client@example.com` });
    });

    it("fails, rather than return a partial list, when the page budget runs out", async () => {
        const call = vi.fn(async () => {
            return { structuredContent: { nextPageToken: "more", threads: [thread("t", [message("m")])] } };
        });

        await expect(readInboxPages(call)).rejects.toThrow("More mail matched");
        expect(call).toHaveBeenCalledTimes(GMAIL_INBOX_TOOL.maxPages);
    });

    it("lets a tool error through as a failure", async () => {
        await expect(
            readInboxPages(async () => {
                return { isError: true };
            }),
        ).rejects.toThrow(EventCheckError);
    });
});

describe("readGmailInbox", () => {
    const grantFor = async (overrides: Partial<ConnectorGrant> = {}): Promise<ConnectorGrant> => {
        return {
            encryptedTokens: await encryptConnectorTokens({ accessToken: "access" }),
            hasRefreshToken: false,
            mcpProtocol: "http",
            mcpUrl: "https://gmailmcp.googleapis.com/mcp/v1",
            name: "Gmail",
            oauthClient: {
                clientId: "cid",
                clientSource: "dcr",
                issuer: "https://accounts.google.com",
                resource: "https://gmailmcp.googleapis.com/mcp/v1",
                tokenEndpoint: "https://oauth2.googleapis.com/token",
                tokenEndpointAuthMethod: "none",
            },
            ref: { id: "conn-1" as Id<"userConnectors">, table: "userConnectors" },
            slug: "gmail",
            ...overrides,
        };
    };
    /** The first read lists the grants; a failed refresh then reads the stored token (none) and lists the grants again (`later`). */
    const ctxWith = (grants: ConnectorGrant[], later: unknown[] = []) =>
        ({
            runMutation: vi.fn(async () => null),
            runQuery: vi.fn().mockResolvedValueOnce(grants).mockResolvedValueOnce(null).mockResolvedValue(later),
        }) as never;
    const clientAnswering = (execute: ReturnType<typeof vi.fn>) => {
        const close = vi.fn(async () => {});
        const tools = vi.fn(async () => {
            return { [GMAIL_INBOX_TOOL.name]: { execute } };
        });

        mcp.createMCPClient.mockResolvedValue({ close, tools });

        return { close, tools };
    };

    beforeEach(() => {
        mcp.createMCPClient.mockReset();
    });

    it("asks the client for the one read tool and nothing else, and closes it", async () => {
        const execute = vi.fn(async () => {
            return { structuredContent: { threads: [thread("t1", [message("m1")])] } };
        });
        const { close, tools } = clientAnswering(execute);

        const items = await readGmailInbox(ctxWith([await grantFor()]), "user-a", { connectionId: "conn-1" });

        expect(items.map((item) => item.id)).toEqual(["m1"]);
        const [{ schemas }] = tools.mock.calls[0] as unknown as [{ schemas: Record<string, unknown> }];

        expect(Object.keys(schemas)).toEqual(["search_threads"]);
        expect(execute).toHaveBeenCalledWith(
            { pageSize: GMAIL_INBOX_TOOL.pageSize, query: GMAIL_INBOX_TOOL.query, view: GMAIL_INBOX_TOOL.view },
            expect.objectContaining({ abortSignal: expect.anything() }),
        );
        expect(close).toHaveBeenCalledTimes(1);
    });

    it("sends the person's own token as the bearer", async () => {
        clientAnswering(
            vi.fn(async () => {
                return { structuredContent: {} };
            }),
        );

        await readGmailInbox(ctxWith([await grantFor()]), "user-a", { connectionId: "conn-1" });

        expect(mcp.createMCPClient).toHaveBeenCalledWith({
            transport: { headers: { Authorization: "Bearer access" }, type: "http", url: "https://gmailmcp.googleapis.com/mcp/v1" },
        });
    });

    it.each([
        ["a connection that is gone", []],
        ["another connection of the same person", [{ ref: { id: "conn-2", table: "userConnectors" } }]],
        ["a connection to another provider", [{ slug: "notion" }]],
    ])("is a permanent failure for %s, and reads nothing", async (_name, overrides) => {
        const grants = await Promise.all(overrides.map(async (override) => await grantFor(override as Partial<ConnectorGrant>)));

        await expect(readGmailInbox(ctxWith(grants), "user-a", { connectionId: "conn-1" })).rejects.toMatchObject({ name: "EventCheckError", permanent: true });
        expect(mcp.createMCPClient).not.toHaveBeenCalled();
    });

    it("is a failed check, not a quiet one, when the tool reports an error", async () => {
        clientAnswering(
            vi.fn(async () => {
                return { content: [{ text: "denied", type: "text" }], isError: true };
            }),
        );

        await expect(readGmailInbox(ctxWith([await grantFor()]), "user-a", { connectionId: "conn-1" })).rejects.toMatchObject({
            name: "EventCheckError",
            permanent: false,
        });
    });

    it("is permanent when the token is refused and cannot be renewed", async () => {
        clientAnswering(
            vi.fn(async () => {
                throw Object.assign(new Error("Unauthorized"), { statusCode: 401 });
            }),
        );

        await expect(readGmailInbox(ctxWith([await grantFor()]), "user-a", { connectionId: "conn-1" })).rejects.toMatchObject({
            name: "EventCheckError",
            permanent: true,
        });
    });

    it("is not permanent when the token cannot be renewed only because the token endpoint is down", async () => {
        clientAnswering(
            vi.fn(async () => {
                throw Object.assign(new Error("Unauthorized"), { statusCode: 401 });
            }),
        );
        const grant = await grantFor();
        const error = await readGmailInbox(ctxWith([grant], [{ ...grant, status: "error" }]), "user-a", { connectionId: "conn-1" }).catch(
            (error_: unknown) => error_,
        );

        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(EventCheckError);
    });

    it("leaves an outage an ordinary error, which only backs the watcher off", async () => {
        clientAnswering(
            vi.fn(async () => {
                throw new Error("fetch failed");
            }),
        );

        const error = await readGmailInbox(ctxWith([await grantFor()]), "user-a", { connectionId: "conn-1" }).catch((error_: unknown) => error_);

        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(EventCheckError);
    });
});
