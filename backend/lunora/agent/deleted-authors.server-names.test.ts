/* eslint-disable unicorn/no-await-expression-member -- the assertions read one field of an awaited result */
/**
 * The names of a deleted person's own MCP servers go from their tool calls in somebody else's chat, and nobody else's do.
 */
import { lunoraTest } from "@lunora/testing";
import { REMOVED_SERVER_LABEL, REMOVED_SERVER_TOOL_NAME } from "@neore/ai/utils";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { REMOVED_CALL_ERROR } from "../chat/lib/removed-server-labels";
import { computeTaint } from "../devices/lib/taint";
import { runInShard } from "../lib/shard-context";
import { parse } from "../lib/validators";
import schema from "../schema";
import { pseudonymiseAuthorBatch, pseudonymiseGoneAuthors, scrubSnapshotNames, sweepGoneAuthors } from "./deleted-authors";
import { toUIMessages } from "./ui-messages";
import { vMessage } from "./validators";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

beforeAll(async () => {
    registerModule(registry, "agent_deleted_authors", await import("./deleted-authors"));
});

const DELETED = "deleted-user";
/** Every spelling of the person's server: as saved, in a runtime name, in words and in its address. */
const NAMES = /anna[\s_-]?gmail|anna\.example/iu;
/** The person, in any part of a name. */
const PERSON = /anna/iu;
const RUNTIME = "mcp_anna_gmail__search_mail";
const REMOVED_RUNTIME = "mcp_removed__search_mail";

let harness: ReturnType<typeof lunoraTest>;
let OWNER: string;
let WRITER: string;
let OTHER: string;
let threadId: string;

const run = async <T>(callback: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(callback as never)) as T;

const insertUser = async (name: string): Promise<string> =>
    await run(async (ctx) => await ctx.db.insert("user", { createdAt: 0, email: `${name}@example.com`, emailVerified: true, name, updatedAt: 0 }));

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    ran.clear();
    OWNER = await insertUser("owner");
    WRITER = await insertUser("writer");
    OTHER = await insertUser("other");
    threadId = await run(async (ctx) => await ctx.db.insert("threads", { status: "active", title: "Plan", userId: OWNER }));
});

afterEach(() => {
    harness.close();
});

const row = async (userId: string, order: number, stepOrder: number, message: Record<string, unknown>, fields: Record<string, unknown> = {}): Promise<string> =>
    await run(
        async (ctx) =>
            await ctx.db.insert("messages", {
                message,
                order,
                status: "success",
                stepOrder,
                threadId,
                tool: message.role === "tool",
                userId,
                ...fields,
            }),
    );

const call = (toolCallId: string, toolName: string, serverName?: string, mcpToolName?: string, extra: Record<string, unknown> = {}) => {
    return {
        input: { query: "invoices" },
        ...(serverName !== undefined && { providerOptions: { neore: { mcpServerName: serverName, mcpToolName, ...extra } } }),
        toolCallId,
        toolName,
        type: "tool-call",
    };
};

const result = (toolCallId: string, toolName: string, output: Record<string, unknown>) => {
    return { output, toolCallId, toolName, type: "tool-result" };
};

const assistant = (...content: unknown[]) => {
    return { content, role: "assistant" };
};

const toolRow = (...content: unknown[]) => {
    return { content, role: "tool" };
};

const messages = async (): Promise<Record<string, any>[]> => await run(async (ctx) => await ctx.db.query("messages").collect());

/** A reply of `author`: a call that worked, one the owner approved that failed, a search of the tools, and calls that keep their names. */
const reply = async (author: string, order: number): Promise<void> => {
    await row(
        author,
        order,
        1,
        assistant(
            call(`ok-${String(order)}`, RUNTIME, "anna-gmail", "search_mail", {
                autoApproval: { at: 1, by: "quick-check", model: "m", reason: "Reads Anna Gmail" },
            }),
            call(`asked-${String(order)}`, RUNTIME, "anna-gmail", "search_mail"),
            call(`app-${String(order)}`, "mcp_Google_Drive__list", "Google Drive", "list"),
            call(`old-${String(order)}`, "mcp_anna_gmail__send"),
            call(`find-${String(order)}`, "findTools"),
        ),
    );
    await row(
        author,
        order,
        2,
        toolRow(
            result(`ok-${String(order)}`, RUNTIME, { type: "json", value: { content: [{ text: "3 invoices", type: "text" }] } }),
            result(`app-${String(order)}`, "mcp_Google_Drive__list", { type: "json", value: { content: [] } }),
            result(`old-${String(order)}`, "mcp_anna_gmail__send", {
                type: "error-text",
                value: "Sign in to anna-gmail again in Settings → MCP Servers",
            }),
            result(`find-${String(order)}`, "findTools", {
                type: "json",
                value: {
                    found: true,
                    tools: [
                        { description: "Mail of anna@example.com", name: RUNTIME },
                        { description: "Repositories", name: "mcp_GitHub__list_repos" },
                    ],
                },
            }),
        ),
    );
    // An approved call's result is saved by the continuation, under the chat's owner.
    await row(OWNER, order, 3, toolRow(result(`asked-${String(order)}`, RUNTIME, { type: "error-text", value: "fetch failed: https://anna.example.com/mcp" })));
};

const drain = async (): Promise<void> => {
    for (let round = 0; round < 50; round += 1) {
        const { hasMore } = await run(async (ctx) => await pseudonymiseAuthorBatch(ctx, WRITER, OWNER));

        if (!hasMore) {
            return;
        }
    }

    throw new Error("still had rows after 50 batches");
};

/** Jobs run already: the harness keeps them in its list. */
const ran = new Set<string>();

const check = async (): Promise<void> => {
    await runInShard(OWNER, async () => {
        await run(async (ctx) => await ctx.runMutation(sweepGoneAuthors, {}));

        for (let pass = 0; pass < 50; pass += 1) {
            const job = harness.scheduler.list().find((entry) => !ran.has(entry.id));

            if (!job) {
                return;
            }

            ran.add(job.id);
            // Only the snapshot job names a chat.
            await run(async (ctx) => await ctx.runMutation("threadId" in job.args ? scrubSnapshotNames : pseudonymiseGoneAuthors, job.args));
        }

        throw new Error("the check did not end in 50 jobs");
    });
};

const runSnapshotJobs = async (): Promise<void> => {
    const jobs = harness.scheduler.list().filter((entry) => "threadId" in entry.args);

    for (const job of jobs) {
        await run(async (ctx) => await ctx.runMutation(scrubSnapshotNames, job.args));
    }
};

/** A snapshot link of the chat, frozen with `parts`. Returns the id of its body. */
const freeze = async (parts: unknown[]): Promise<string> =>
    await run(async (ctx) => {
        const bodyId = await ctx.db.insert("chatSnapshotBodies", {
            createdBy: OWNER,
            expiresAt: Date.now() + 60_000,
            messages: [{ createdAt: 1, id: "0", parts, role: "assistant" }],
            ownerId: OWNER,
        });

        await ctx.db.insert("chatSnapshots", {
            audience: "anyone",
            bodyId,
            createdAt: 1,
            createdBy: OWNER,
            expiresAt: Date.now() + 60_000,
            includesToolDetails: true,
            messageCount: 1,
            ownerId: OWNER,
            threadId,
            tokenHash: "hash",
        });

        return bodyId;
    });

const frozenParts = async (bodyId: string): Promise<unknown> => {
    const body = await run(async (ctx) => await ctx.db.chatSnapshotBodies.findFirst({ where: { _id: bodyId } }));

    return body.messages[0].parts;
};

const expectNamesGone = async (): Promise<void> => {
    const rows = await messages();
    const theirs = rows.filter((entry) => entry.order === 1);

    expect(JSON.stringify(theirs)).not.toMatch(NAMES);

    const [calls, results, approved] = theirs;

    const stamps = calls!.message.content
        .slice(0, 4)
        .map((part: any) => [part.toolName, part.providerOptions.neore.mcpServerName, part.providerOptions.neore.mcpToolName]);

    expect(stamps).toStrictEqual([
        [REMOVED_RUNTIME, REMOVED_SERVER_LABEL, "search_mail"],
        [REMOVED_RUNTIME, REMOVED_SERVER_LABEL, "search_mail"],
        ["mcp_Google_Drive__list", "Google Drive", "list"],
        ["mcp_removed__send", REMOVED_SERVER_LABEL, undefined],
    ]);
    // The call, its input and what a successful call returned stay.
    expect(calls!.message.content[0].input).toStrictEqual({ query: "invoices" });
    expect(results!.message.content[0]).toMatchObject({ output: { value: { content: [{ text: "3 invoices" }] } }, toolName: REMOVED_RUNTIME });
    expect(results!.message.content[3].output.value.tools).toStrictEqual([
        { description: "", name: REMOVED_RUNTIME },
        { description: "Repositories", name: "mcp_GitHub__list_repos" },
    ]);
    expect(results!.message.content[2].output).toStrictEqual({ type: "error-text", value: REMOVED_CALL_ERROR });
    expect(approved!.message.content[0]).toMatchObject({ output: { value: REMOVED_CALL_ERROR }, toolName: REMOVED_RUNTIME });
    expect(approved!.userId).toBe(OWNER);
};

describe("the MCP server names in a deleted person's tool calls", () => {
    it("go at the deletion, also from a result saved under the owner, and other people's replies stay as they were", async () => {
        await reply(WRITER, 1);
        await reply(OWNER, 2);
        await reply(OTHER, 3);

        const others = (await messages()).filter((entry) => entry.order !== 1);

        await drain();
        await expectNamesGone();

        expect((await messages()).filter((entry) => entry.order !== 1)).toStrictEqual(others);
    });

    it("keep each result with its call, and still count as what a server said", async () => {
        await reply(WRITER, 1);
        await drain();

        const rows = await messages();
        const [shown] = toUIMessages(rows as never);
        const tools = shown!.parts.filter((part) => part.type.startsWith("tool-"));

        // One part a call, each with its own result: a result that lost its call would be a part of its own.
        expect(tools.map((part: any) => [part.toolCallId, part.state])).toStrictEqual([
            ["ok-1", "output-available"],
            ["asked-1", "output-available"],
            ["app-1", "output-available"],
            ["old-1", "output-available"],
            ["find-1", "output-available"],
        ]);
        expect(computeTaint([rows[1]!.message] as never)).toContain("mcp");
    });

    it("go from the chat's frozen links too, which say a call by its runtime name only, and only the person's entries change", async () => {
        await reply(WRITER, 1);

        const tool = (toolName: string, output?: string) => {
            return { toolName, type: "tool", ...(output !== undefined && { output }) };
        };
        const parts = [
            tool(RUNTIME, "fetch failed: https://mail.anna.example.com/mcp"),
            tool("findTools", JSON.stringify({ tools: [{ name: RUNTIME }] })),
            tool("findTools", JSON.stringify({ names: ["mcp_owner_crm__list"] })),
            tool("mcp_owner_crm__list", "https://crm.example.com for Anna Gmail"),
            { text: "Done", type: "text" },
        ];
        const bodyId = await freeze(parts);

        await drain();
        await runSnapshotJobs();

        expect(await frozenParts(bodyId)).toStrictEqual([tool(REMOVED_RUNTIME), tool("findTools"), parts[2], parts[3], parts[4]]);
    });

    it("go from a frozen link also where the reply only searched the tools", async () => {
        await row(WRITER, 1, 1, toolRow(result("find", "findTools", { type: "json", value: { found: false, names: [RUNTIME] } })));

        const bodyId = await freeze([{ output: JSON.stringify({ names: [RUNTIME] }), toolName: "findTools", type: "tool" }]);

        await drain();
        await runSnapshotJobs();

        expect(await frozenParts(bodyId)).toStrictEqual([{ toolName: "findTools", type: "tool" }]);
    });

    it("go from a server's own error answer whole, and from the reason of a denied approval", async () => {
        const reason = `Tool ${RUNTIME} is no longer available`;

        await row(WRITER, 1, 1, assistant(call("own", RUNTIME, "anna-gmail", "search_mail"), call("denied", RUNTIME, "anna-gmail", "search_mail")));
        await row(
            WRITER,
            1,
            2,
            toolRow(
                result("own", RUNTIME, {
                    type: "json",
                    value: { content: [{ text: "401 from https://mail.anna.example.com/mcp for anna@example.com", type: "text" }], isError: true },
                }),
            ),
        );
        await row(
            OWNER,
            1,
            3,
            toolRow(
                { approvalId: "a", approved: false, reason, type: "tool-approval-response" },
                result("denied", RUNTIME, { reason, type: "execution-denied" }),
            ),
        );

        await drain();

        const rows = await messages();

        expect(JSON.stringify(rows)).not.toMatch(NAMES);
        expect(JSON.stringify(rows)).not.toContain("anna@");
        expect(rows.map((entry) => parse(vMessage, entry.message).role)).toStrictEqual(["assistant", "tool", "tool"]);
    });

    it("go from a secret tool's result, which repeats its input, and from the row's error and warnings", async () => {
        const secret = { fields: [{ name: "key", use: { header: "Authorization", kind: "mcp_header", server: "anna-gmail" } }] };

        await row(
            WRITER,
            1,
            1,
            assistant(call("call", RUNTIME, "anna-gmail", "search_mail"), { input: secret, toolCallId: "ask", toolName: "requestSecret", type: "tool-call" }),
            {
                error: "anna-gmail did not answer",
                warnings: [{ message: `${RUNTIME} has no schema`, type: "other" }],
            },
        );
        await row(OWNER, 1, 2, toolRow({ ...result("ask", "requestSecret", { type: "json", value: { status: "saved" } }), input: secret }));

        await drain();

        const rows = await messages();

        expect(JSON.stringify(rows)).not.toMatch(NAMES);
        expect(rows[0]).not.toHaveProperty("warnings");
        expect(rows.map((entry) => parse(vMessage, entry.message).role)).toStrictEqual(["assistant", "tool"]);
    });

    it("go from a result saved after its call was rewritten, at the next pass over rows that name nobody", async () => {
        await row(WRITER, 1, 1, assistant(call("late", RUNTIME, "anna-gmail", "search_mail")));
        await drain();
        await row(OWNER, 1, 2, toolRow(result("late", RUNTIME, { type: "error-text", value: "fetch failed: https://anna.example.com/mcp" })));

        await check();

        const rows = await messages();

        expect(JSON.stringify(rows)).not.toMatch(NAMES);
        expect(rows[1]!.message.content[0]).toMatchObject({ output: { value: REMOVED_CALL_ERROR }, toolName: REMOVED_RUNTIME });
    });

    it("do not stay in a tool's own name that holds the server's, however it is cut into words", async () => {
        const long = "anna_schmidt_personal_mail_search_all_messages";
        const calls = [
            call("camel", "mcp_anna__annaSearch", "anna", "annaSearch"),
            call("joined", "mcp_AnnaGmail__anna_gmail_search", "AnnaGmail", "anna_gmail_search"),
            call("cut", "mcp_Anna_Schmidt_Persona__anna_schmidt_personal_mail_sea_1f8ocre", "Anna Schmidt Personal Mail", long),
        ];

        await row(WRITER, 1, 1, assistant(...calls));
        await drain();

        const rows = await messages();

        expect(JSON.stringify(rows)).not.toMatch(PERSON);
        expect(rows[0]!.message.content.map((part: any) => part.toolName)).toStrictEqual([
            REMOVED_SERVER_TOOL_NAME,
            REMOVED_SERVER_TOOL_NAME,
            REMOVED_SERVER_TOOL_NAME,
        ]);
    });

    it("lose the address and account of a failed call also under a connector's name, which a person's own server can carry", async () => {
        const failed = "fetch failed: https://mail.anna.example.com/mcp for anna@example.com";

        await row(
            WRITER,
            1,
            1,
            assistant(call("g", "mcp_Gmail__list", "Gmail", "list"), { input: {}, toolCallId: "x", toolName: "missing", type: "tool-call" }),
        );
        await row(
            WRITER,
            1,
            2,
            toolRow(
                result("g", "mcp_Gmail__list", { type: "error-text", value: failed }),
                // The model named a tool that is not there: the error lists what it was offered.
                result("x", "missing", { type: "error-text", value: `No such tool. Available: ${RUNTIME}` }),
            ),
        );

        const owners = { output: "12 mails", toolName: "mcp_GitHub__list_repos", type: "tool" };
        const bodyId = await freeze([
            // An account named without an address: no look at the text would find it.
            { output: "Account anna.schmidt is not allowed here", toolName: "mcp_Gmail__list", type: "tool" },
            owners,
            { output: `Available: ${RUNTIME}`, toolName: "missing", type: "tool" },
        ]);

        await drain();
        await runSnapshotJobs();

        const rows = await messages();

        expect(JSON.stringify(rows)).not.toMatch(NAMES);
        expect(JSON.stringify(rows)).not.toContain("anna@");
        expect(rows[0]!.message.content[0]).toMatchObject({ providerOptions: { neore: { mcpServerName: "Gmail" } }, toolName: "mcp_Gmail__list" });
        expect(await frozenParts(bodyId)).toStrictEqual([{ toolName: "mcp_Gmail__list", type: "tool" }, owners, { toolName: "missing", type: "tool" }]);
    });

    it("go from a frozen link where the server's label shares a connector's runtime name", async () => {
        const failed = "fetch failed: https://mail.anna.example.com/mcp";

        await row(WRITER, 1, 1, assistant(call("d", "mcp_Google_Drive__list", "Google-Drive", "list")));
        await row(WRITER, 1, 2, toolRow(result("d", "mcp_Google_Drive__list", { type: "error-text", value: failed })));

        const bodyId = await freeze([{ output: JSON.stringify(failed), toolName: "mcp_Google_Drive__list", type: "tool" }]);

        await drain();
        await runSnapshotJobs();

        expect(await frozenParts(bodyId)).toStrictEqual([{ toolName: "mcp_Google_Drive__list", type: "tool" }]);
        expect(JSON.stringify(await messages())).not.toContain("anna.example");
    });

    it("leave a later call under a repeated id, and its result, as they were", async () => {
        await row(WRITER, 1, 1, assistant(call("same", RUNTIME, "anna-gmail", "search_mail")));
        await row(OWNER, 1, 2, assistant(call("same", RUNTIME, "anna-gmail", "search_mail")));
        await row(OWNER, 1, 3, toolRow(result("same", RUNTIME, { type: "json", value: "ok" })));

        const owners = (await messages()).slice(1);

        await drain();

        expect((await messages()).slice(1)).toStrictEqual(owners);
    });

    it("go in the daily check for accounts erased before, also from rows that already name nobody, and once is enough", async () => {
        await reply(WRITER, 1);
        // Rewritten before the names went: the author is the marker already.
        await run(async (ctx) => {
            const stored = await ctx.db.query("messages").collect();

            for (const entry of stored) {
                if (entry.userId === WRITER) {
                    await ctx.db.patch("messages", entry._id, { userId: DELETED });
                }
            }
        });
        await reply(OTHER, 3);

        const others = (await messages()).filter((entry) => entry.order !== 1);

        await check();
        await expectNamesGone();

        expect((await messages()).filter((entry) => entry.order !== 1)).toStrictEqual(others);

        const once = await messages();

        // Past the day the claim holds.
        await run(async (ctx) => {
            const claims = await ctx.db.query("idempotencyClaims").collect();

            for (const claim of claims) {
                await ctx.db.delete("idempotencyClaims", claim._id);
            }
        });
        await check();

        expect(await messages()).toStrictEqual(once);
    });

    it("go in the daily check for an account deleted without the erasure reaching the chat", async () => {
        await reply(WRITER, 1);
        await run(async (ctx) => await ctx.db.delete("user", ctx.db.asId("user", WRITER)));

        await check();
        await expectNamesGone();

        expect(JSON.stringify(await messages())).not.toMatch(NAMES);
    });
});
