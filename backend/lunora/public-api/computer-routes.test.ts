/** The routes for chats on a computer: what each asks of a key, who it acts for, and what a caller is told of a refusal. The rules are `acp/key-chats.test.ts`'s. */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { RUN_FAILURE_TEXT } from "../acp/lib/run-failure";
import { ORIGIN_REFUSALS } from "../acp/lib/origin";
import { REFUSALS } from "./computer-routes";
import { API_ERROR_CODES } from "./errors";
import { CLI_DEVICE_SCOPES, DEFAULT_API_SCOPES, hasScope } from "./scopes";
import { buildOpenApiDocument } from "./openapi";
import { ROUTES } from "./routes";

const IDS = { messageId: "m1", streamId: "s1", threadId: "t1" };

const route = (operationId: string) => ROUTES.find((candidate) => candidate.operationId === operationId)!;

const ask = async (operationId: string, answer: () => unknown, { body, params = {} }: { body?: unknown; params?: Record<string, string> } = {}) => {
    const run = vi.fn(async (_reference: unknown, _args: Record<string, unknown>) => answer());
    const input = { body, ctx: { runMutation: run, runQuery: run }, identity: { apiKeyId: "k1", userId: "owner" }, params, query: {} };
    const result = await route(operationId).handler(input as never);

    return { args: run.mock.calls[0]?.[1], result };
};

const START = { agentKey: "claude", computerId: "c1", folderId: "f1", prompt: "Fix it" };

describe("the codes a run ends with", () => {
    const docs = readFileSync(join(import.meta.dirname, "../../../docs/api.mdx"), "utf8");
    /** The rows of the table of codes: what stands in the first column, and what is said of it. */
    const rows = docs
        .slice(docs.indexOf("| `error.code` | Meaning |"))
        .split("\n\n", 1)[0]!
        .split("\n")
        .slice(2)
        .map((row) => row.split(" | ", 2) as [string, string]);
    const rowOf = (code: string): string | undefined => rows.find(([codes]) => codes.includes(`\`${code}\``))?.[1];

    /**
     * The refusals a key's run can end with. Those of a run nobody is there for (`docs/agents/unattended-runs.md`) are told to no caller, and `web_search_on` is said
     * only of Codex, which a key is refused before that.
     */
    const refusals = Object.entries(ORIGIN_REFUSALS).filter(([code]) => !code.startsWith("unattended_") && code !== "web_search_on");

    // The only code that is no error: the agent ended without a word.
    it.each([...refusals.map(([code]) => code), ...Object.keys(RUN_FAILURE_TEXT)].filter((code) => code !== "empty"))(
        "are each in the documentation: %s",
        (code) => {
            expect(rowOf(code)).toBeDefined();
        },
    );

    it("are said to be safe to send again where the agent never had the message, and nowhere else", () => {
        const unreached = refusals.filter(([, { reachedAgent }]) => !reachedAgent).map(([code]) => code);

        for (const code of [...unreached, "not_sent"]) {
            expect(rowOf(code), code).toContain("The agent never got");
        }

        // The agent had it, though the call was refused.
        expect(rowOf("already_sent")).toContain("Do not send it again");

        expect(rows.filter(([, meaning]) => meaning.includes("The agent never got")).flatMap(([codes]) => codes.match(/[a-z_]+/gu))).toStrictEqual(
            expect.arrayContaining([...unreached, "not_sent"]),
        );
        expect(rows.filter(([, meaning]) => meaning.includes("The agent never got")).flatMap(([codes]) => codes.match(/[a-z_]+/gu))).toHaveLength(
            unreached.length + 1,
        );
        expect(JSON.stringify(buildOpenApiDocument())).toContain("`names_command`");
    });
});

it("the documentation has every code of a refusal, with its status", () => {
    const docs = readFileSync(join(import.meta.dirname, "../../../docs/api.mdx"), "utf8");
    const table = docs.slice(docs.indexOf("| `code` | Meaning |")).split("\n\n", 1)[0]!;

    for (const [code] of Object.values(REFUSALS)) {
        expect(table).toContain(`| \`${code}\` (${String(API_ERROR_CODES[code])}) |`);
    }

    // What a caller can only tell apart by its reason. `unsupported` is said of several agents with one message, which a key cannot start.
    for (const [reason, [code]] of Object.entries(REFUSALS)) {
        if (code === "conflict" && reason !== "unsupported") {
            expect(table).toContain(`\`${reason}\``);
        }
    }
});

describe("computer routes", () => {
    it.each([
        ["listComputers", "read", "list_computers"],
        ["getComputerRun", "read", "get_computer_run"],
        ["startComputerChat", "write", "start_computer_chat"],
        ["sendComputerMessage", "write", "send_computer_message"],
        ["stopComputerRun", "write", "stop_computer_run"],
    ])("%s needs computer_chats:%s and is the tool %s", (operationId, action, tool) => {
        expect(route(operationId).scopes).toStrictEqual([["computer_chats", action]]);
        expect(route(operationId).mcp?.map((entry) => entry.tool)).toStrictEqual([tool]);
    });

    it("gives the scope to no key by default", () => {
        for (const scopes of [DEFAULT_API_SCOPES, CLI_DEVICE_SCOPES]) {
            expect(hasScope(scopes, "computer_chats", "read")).toBe(false);
            expect(hasScope(scopes, "computer_chats", "write")).toBe(false);
        }
    });

    it("starts as the key's owner, with the key that asked and never one the body names", async () => {
        const { args, result } = await ask("startComputerChat", () => IDS, { body: { ...START, clientMessageId: "mine", model: "opus" } });

        expect(args).toStrictEqual({
            agentKey: "claude",
            apiKeyId: "k1",
            deviceId: "c1",
            folderId: "f1",
            model: "opus",
            requestId: "mine",
            text: "Fix it",
            userId: "owner",
        });
        expect(result).toStrictEqual({ data: IDS, status: 202 });
        expect(route("startComputerChat").body?.parse({ ...START, apiKeyId: "k2", userId: "other" })).toStrictEqual(START);
    });

    it("answers 200 to a repeat of a request", async () => {
        const { result } = await ask(
            "sendComputerMessage",
            () => {
                return { ...IDS, duplicate: true };
            },
            { body: { prompt: "And?" }, params: { threadId: "t1" } },
        );

        expect(result).toStrictEqual({ data: { ...IDS, duplicate: true }, status: 200 });
    });

    it.each([
        ["offline", "computer_offline", 409],
        ["key_starts_off", "computer_starts_off", 403],
        ["key_turns_full", "computer_turns_full", 409],
        ["not_approved", "not_found", 404],
        ["id_reused", "client_message_id_reused", 422],
        ["out_of_scope", "forbidden", 403],
        ["model_unknown", "invalid_request", 400],
        ["names_command", "invalid_request", 400],
    ])("words the refusal %s of a start as %s", async (reason, code, status) => {
        const refused = ask(
            "startComputerChat",
            () => {
                throw Object.assign(new Error("x"), { code: "BAD_REQUEST", data: { code: `HOST_START_${reason.toUpperCase()}` } });
            },
            { body: START },
        );

        await expect(refused).rejects.toMatchObject({ code, details: { reason }, status });
    });

    it("does not word an error that is no refusal of a start", async () => {
        const failure = Object.assign(new Error("x"), { data: { code: "HOST_START_SOMETHING_NEW" } });

        await expect(
            ask(
                "startComputerChat",
                () => {
                    throw failure;
                },
                { body: START },
            ),
        ).rejects.toBe(failure);
    });

    it("lists its own refusals in the document, each under its status, and none of another send's", () => {
        const { paths } = buildOpenApiDocument() as unknown as { paths: Record<string, { post: { responses: Record<string, { description: string }> } }> };
        const start = paths["/computer-chats"]!.post.responses;
        const send = paths["/computer-chats/{threadId}/messages"]!.post.responses;

        for (const responses of [start, send]) {
            expect(responses["403"]!.description).toContain("computer_starts_off");
            expect(responses["409"]!.description).toContain("computer_offline");
            expect(responses["409"]!.description).not.toContain("chat_start_in_progress");
        }

        expect(send["409"]!.description).toContain("turn_running");
        expect(start["409"]!.description).not.toContain("turn_running");
        expect(paths["/chat"]!.post.responses["409"]!.description).toContain("chat_start_in_progress");
    });

    it.each([
        ["turn_running", "turn_running"],
        ["session_starting", "computer_busy"],
        ["shared", "forbidden"],
        ["not_found", "not_found"],
        ["key_revoked", "forbidden"],
        ["project_untrusted", "conflict"],
        ["model_unavailable", "conflict"],
        ["session_ended", "conflict"],
    ])("words the refusal %s of a message as %s", async (refused, code) => {
        await expect(
            ask(
                "sendComputerMessage",
                () => {
                    return { refused };
                },
                { body: { prompt: "And?" }, params: { threadId: "t1" } },
            ),
        ).rejects.toMatchObject({ code });
    });

    it.each(["getComputerRun", "stopComputerRun"])("%s answers not found for a run that is not a key's", async (operationId) => {
        await expect(ask(operationId, () => null, { params: { streamId: "s1", threadId: "t1" } })).rejects.toMatchObject({ code: "not_found" });
    });
});
