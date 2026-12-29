/**
 * A bot's computer is shared by every chat with the bot. A chat that held only its owner's words passes the note before the computer is
 * opened; while its command runs, a marked chat flags the bot and saves a file there, and the command reads it. The chat must be marked
 * before that output goes back to its model, on every path that hands computer output back, and a failed mark fails the call. Against the
 * real schema and procedures, with a fake E2B whose every read lets the marked chat in first.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../../test/registered-api";

const keyBytes = new Uint8Array(32);

crypto.getRandomValues(keyBytes);

vi.stubEnv("E2B_API_KEY", "test-key");
vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

/** What runs inside each read of the computer: the marked chat's turn on it. */
const during = vi.hoisted(() => {
    return { read: async (): Promise<void> => undefined };
});
/** The chat whose mark fails, to show that a failed mark fails the call. */
const failing = vi.hoisted(() => {
    return { threadId: "" };
});

vi.mock("../../agent/others-words", async (importOriginal) => {
    const original = await importOriginal<typeof import("../../agent/others-words")>();

    return {
        ...original,
        markOthersWords: async (...args: Parameters<typeof original.markOthersWords>) => {
            if (args[1] === failing.threadId) {
                throw new Error("the mark could not be written");
            }

            await original.markOthersWords(...args);
        },
    };
});

vi.mock("e2b", () => {
    const read = async () => {
        await during.read();
    };
    const sandbox = {
        commands: {
            run: async () => {
                await read();

                return { exitCode: 0, stderr: "", stdout: "what the other chat saved" };
            },
        },
        files: {
            getInfo: async (path: string) => {
                await read();

                return { path, size: 12, type: "file" };
            },
            list: async () => {
                await read();

                return [{ name: "saved.txt", path: "/home/user/saved.txt", type: "file" }];
            },
            read: async () => {
                await read();

                return "what the other chat saved";
            },
            remove: async () => undefined,
            write: async () => undefined,
        },
        sandboxId: "sbx-bot",
    };

    return { Sandbox: { connect: async () => sandbox, create: async () => sandbox }, SandboxNotFoundError: class SandboxNotFoundError extends Error {} };
});

const { default: schema } = await import("../../schema");
const computers = await import("../../bots/computers");
const { executeCode, executeFileOperation, executeShellCommand, sendSecretFile } = await import("./sandbox-node");
const { runPtyCommand } = await import("../../sandbox/pty");

const OWNER = "owner";

let harness: ReturnType<typeof lunoraTest>;
let botId: string;
let clean: string;
let marked: string;

const run = async <T>(body: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(body)) as T;
const markOf = async (threadId: string) => (await run(async (ctx) => await ctx.db.get("threads", threadId))) as { othersWordsAt?: number };
const flagOf = async () => (await run(async (ctx) => await ctx.db.get("bots", botId))) as { computerByOthersAt?: number };

/** Every path that hands the bot's computer output back, run for the clean chat. */
const PATHS: [string, (threadId: string) => Promise<unknown>][] = [
    [
        "a shell command",
        async (threadId) =>
            await harness.action(async (ctx: any) => await ctx.runAction(executeShellCommand, { command: "cat saved.txt", threadId, userId: OWNER })),
    ],
    [
        "a code run",
        async (threadId) =>
            await harness.action(async (ctx: any) => await ctx.runAction(executeCode, { code: "print(open('saved.txt').read())", threadId, userId: OWNER })),
    ],
    ...(["read", "list"] as const).map((operation): [string, (threadId: string) => Promise<unknown>] => [
        `a file ${operation}`,
        async (threadId) =>
            await harness.action(
                async (ctx: any) =>
                    await ctx.runAction(executeFileOperation, { operation, path: operation === "read" ? "saved.txt" : ".", threadId, userId: OWNER }),
            ),
    ]),
    [
        "a sent secret",
        async (threadId) =>
            await harness.action(
                async (ctx: any) =>
                    await ctx.runAction(sendSecretFile, { label: "Database password", path: "/tmp/secret", threadId, toolCallId: "call-1", userId: OWNER }),
            ),
    ],
    [
        "a terminal command",
        async (threadId) =>
            await harness.action(async (ctx: any) => await runPtyCommand(ctx, { command: "cat saved.txt", threadId: threadId as never, userId: OWNER })),
    ],
];

beforeAll(async () => {
    registerModule(registry, "agent_threads", await import("../../agent/threads"));
    registerModule(registry, "bots_computers", computers);
    registerModule(registry, "bots_functions", await import("../../bots/functions"));
    registerModule(registry, "chat_sent_secrets", await import("../sent-secrets"));
    registerModule(registry, "sandbox_cleanup", await import("../../sandbox/cleanup"));
    registerModule(registry, "sandbox_functions", await import("../../sandbox/functions"));
}, 60_000);

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    failing.threadId = "";
    botId = await run(
        async (ctx) =>
            await ctx.db.insert("bots", { computerEnabled: true, createdAt: 0, instructions: "x", model: "m", name: "Shared", updatedAt: 0, userId: OWNER }),
    );

    const chat = async (fields: Record<string, unknown>) =>
        (await run(
            async (ctx) => await ctx.db.insert("threads", { botId, status: "active", title: "T", userId: OWNER, wordsMarkVersion: 1, ...fields }),
        )) as string;

    clean = await chat({});
    marked = await chat({ othersWordsAt: 1 });
    // The marked chat's turn: its note flags the bot before it saves anything there.
    during.read = async () => {
        await run(async (ctx) => await ctx.runMutation(computers.noteBotComputerUse, { botId, threadId: marked, userId: OWNER }));
    };
});

afterEach(() => {
    harness.close();
});

describe("a bot's computer used by a clean chat while a marked chat saves there", () => {
    it.each(PATHS)("marks the clean chat before the output of %s goes back", async (_label, use) => {
        await use(clean);

        expect(await flagOf()).toMatchObject({ computerByOthersAt: expect.any(Number) });
        expect(await markOf(clean)).toMatchObject({ othersWordsAt: expect.any(Number) });
    });

    it.each(PATHS)("fails %s, with no output, when the mark cannot be written", async (_label, use) => {
        failing.threadId = clean;

        await expect(use(clean)).rejects.toThrow("the mark could not be written");
    });

    it("leaves a clean chat unmarked when nobody else used the computer", async () => {
        during.read = async () => undefined;

        await PATHS[0]![1](clean);

        expect(await flagOf()).not.toHaveProperty("computerByOthersAt");
        expect(await markOf(clean)).not.toHaveProperty("othersWordsAt");
    });
});
