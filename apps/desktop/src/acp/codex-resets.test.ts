import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CodexResets, createAgentResetsHandler, createUseAgentResetHandler, RESETS_FILE, resetsOf } from "./codex-resets";
import type { AgentQuota } from "./quota";
import { RpcError } from "./rpc-error";

const registered = (key: string, label: string, args: string[]) => {
    return { args, command: "node", envNames: [], firstParty: false, install: null, key, label };
};

const CODEX = registered("codex", "Codex", ["/agents/node_modules/@agentclientprotocol/codex-acp/dist/index.js"]);
const WORK = registered("codex-work", "Codex at work", ["/work/codex-acp/dist/index.js"]);
const CLAUDE = registered("claude", "Claude Code", ["/agents/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js"]);
const ID = '[null,"codex"]';
const WORK_ID = '[null,"codex-work"]';
const CLAUDE_ID = '[null,"claude"]';

const READ = "account/rateLimits/read";
const CONSUME = "account/rateLimitResetCredit/consume";

const credit = (id: string, expiresAt: number | null, status = "available") => {
    return { description: null, expiresAt, grantedAt: 1, id, resetType: "codexRateLimits", status, title: null };
};

const limits = (availableCount: number, credits: unknown[] | null, accountId: string | null = "account-a") => {
    return { accountId, rateLimitResetCredits: { availableCount, credits } };
};

const LATER = credit("later", 2000);
const TWO = limits(2, [LATER, credit("sooner", 1000)]);
const NONE = limits(0, []);

type Answer = (params: unknown) => unknown;

const yes = async (): Promise<boolean> => true;

const says = (answer: unknown) => (): unknown => answer;

const fails =
    (error: Error = new Error("timed out")) =>
    (): never => {
        throw error;
    };

let folder: string;

beforeEach(() => {
    folder = mkdtempSync(path.join(tmpdir(), "neore-resets-"));
});

afterEach(() => {
    rmSync(folder, { force: true, recursive: true });
});

/** A `CodexResets` over a Codex that answers what `answers` says now, and all that was asked of it. A second one on the same folder is the app after a restart. */
const setup = (answers: Record<string, Answer>, agentsHere = [CODEX]) => {
    const asked: [string, unknown][] = [];
    const started: string[][] = [];
    const kept = new Set(agentsHere.map(({ key }) => JSON.stringify([null, key])));
    const store = { forget: vi.fn(), list: () => Array.from(kept, (id) => ({ id }) as AgentQuota), note: vi.fn() };
    let keys = 0;

    const connection = {
        notify: () => {},
        request: async (method: string, params: unknown) => {
            asked.push([method, params]);

            return method === "initialize" ? {} : answers[method]?.(params);
        },
    };
    const agents = {
        withAgent: async (_key: string, _folder: null, _handlers: object, use: (agent: object) => Promise<unknown>) =>
            await use({ connection, scrub: (text: string) => text }),
        withCommand: async (key: string, args: string[], use: (codex: object) => Promise<unknown>) => {
            started.push([key, ...args]);

            return await use(connection);
        },
    };
    const open = () =>
        new CodexResets({
            agents: () => agents as never,
            appVersion: "9.9.9",
            file: path.join(folder, RESETS_FILE),
            newKey: () => {
                keys += 1;

                return `key-${String(keys)}`;
            },
            quotas: store,
            registered: () => agentsHere,
        });

    return { answers, consumed: () => asked.filter(([method]) => method === CONSUME).map(([, params]) => params), kept, open, resets: open(), started, store };
};

describe("resetsOf", () => {
    it("says whose they are, counts them and names the one that expires first", () => {
        expect(resetsOf(TWO)).toStrictEqual({ account: "account-a", creditId: "sooner", expiresAt: 1_000_000, left: 2 });

        const mixed = limits(2, [credit("never", null), credit("some-day", 5000)]);

        expect(resetsOf(mixed)).toMatchObject({ creditId: "some-day" });
    });

    it("leaves out one that is being used, and knows only the number without the details", () => {
        const busy = limits(1, [credit("busy", 1, "redeeming"), credit("free", 9)]);

        expect(resetsOf(busy)).toMatchObject({ creditId: "free" });
        expect(resetsOf(limits(3, null, null))).toStrictEqual({ left: 3 });
    });

    it.each([[undefined], [{}], [{ rateLimitResetCredits: null }], [{ rateLimitResetCredits: { availableCount: "2" } }]])("knows no number from %j", (answer) => {
        expect(resetsOf(answer).left).toBeUndefined();
    });
});

describe("the list of resets", () => {
    it("asks only Codex, started as its adapter runs it", async () => {
        const { resets, started } = setup({ [READ]: says(TWO) }, [CLAUDE, CODEX]);

        await expect(resets.list()).resolves.toStrictEqual([{ expiresAt: 1_000_000, id: ID, isOpen: false, label: "Codex", left: 2 }]);
        expect(started).toStrictEqual([["codex", "cli", "app-server"]]);
    });

    it.each([
        ["has none", says(NONE)],
        ["does not say", fails()],
        ["does not say whose they are", says(limits(1, [LATER], null))],
        ["does not say which they are", says(limits(1, null))],
    ])("leaves out an agent that %s", async (_what, answer) => {
        await expect(setup({ [READ]: answer }).resets.list()).resolves.toStrictEqual([]);
    });
});

describe("using a reset", () => {
    it("uses the one it asked about, and asks the agent for its limits again", async () => {
        const { consumed, resets, store } = setup({
            [CONSUME]: says({ outcome: "reset" }),
            "quota/status": says({ pools: [{ meters: [{ label: "Weekly limit", usedPercent: 0 }] }] }),
            [READ]: says(TWO),
        });
        const confirm = vi.fn(yes);

        await expect(resets.use(ID, confirm)).resolves.toBe("used");
        expect(confirm.mock.calls).toMatchObject([[{ detail: expect.stringContaining("2 resets left"), message: "Use a reset for Codex?" }]]);
        expect(consumed()).toStrictEqual([{ creditId: "sooner", idempotencyKey: "key-1" }]);
        expect(store.note.mock.calls).toMatchObject([[{ agentKey: "codex" }, [{ meters: [{ usedPercent: 0 }] }]]]);
    });

    it("uses nothing without the person's yes, or when none is left", async () => {
        const declined = setup({ [READ]: says(TWO) });

        await expect(declined.resets.use(ID, async () => false)).resolves.toBe("cancelled");
        expect(declined.consumed()).toStrictEqual([]);

        const empty = setup({ [READ]: says(NONE) });
        const confirm = vi.fn(yes);

        await expect(empty.resets.use(ID, confirm)).resolves.toBe("no_reset");
        expect(confirm).not.toHaveBeenCalled();
    });

    it("uses nothing when another account signed in while the question was open", async () => {
        const { answers, consumed, resets } = setup({ [CONSUME]: says({ outcome: "reset" }), [READ]: says(TWO) });

        const signIn = async (): Promise<boolean> => {
            answers[READ] = says(limits(1, [LATER], "account-b"));

            return true;
        };

        await expect(resets.use(ID, signIn)).rejects.toThrow("another account");
        expect(consumed()).toStrictEqual([]);
    });

    it("uses one at a time, and none of an agent it does not list", async () => {
        const { resets } = setup({ [CONSUME]: says({ outcome: "nothingToReset" }), [READ]: says(TWO) }, [CLAUDE, CODEX]);
        const first = resets.use(ID, yes);

        await expect(resets.use(ID, yes)).resolves.toBe("busy");
        await expect(first).resolves.toBe("nothing_to_reset");
        await expect(resets.use(CLAUDE_ID, yes)).rejects.toThrow("no resets");
    });

    it("is over when Codex refuses the first request: nothing was used and nothing is open", async () => {
        const { answers, consumed, resets } = setup({ [CONSUME]: fails(new RpcError(-32_600, "chatgpt authentication required")), [READ]: says(TWO) });

        await expect(resets.use(ID, yes)).rejects.toThrow("authentication required");
        answers[CONSUME] = says({ outcome: "reset" });
        await resets.use(ID, yes);
        expect(consumed()).toMatchObject([{ idempotencyKey: "key-1" }, { idempotencyKey: "key-2" }]);
    });

    it("asks every Codex here for its limits again, since they can share a login, but none that was signed out meanwhile", async () => {
        const { answers, kept, resets, store } = setup({ [CONSUME]: says({ outcome: "reset" }), [READ]: says(TWO) }, [CODEX, WORK, CLAUDE]);

        answers["quota/status"] = () => {
            kept.delete(WORK_ID);

            return { pools: [] };
        };
        await resets.use(ID, yes);
        expect(store.note.mock.calls).toStrictEqual([[{ agentKey: "codex", agentLabel: "Codex" }, []]]);
        expect(store.forget).not.toHaveBeenCalled();
    });

    it("says while it is sent that a quit would cut it off, and not while the question is open", async () => {
        const seen: boolean[] = [];
        const { answers, resets } = setup({ [READ]: says(TWO) });

        answers[CONSUME] = () => {
            seen.push(resets.isSending);

            return { outcome: "nothingToReset" };
        };
        await resets.use(ID, async () => {
            seen.push(resets.isSending);

            return true;
        });
        expect([...seen, resets.isSending]).toStrictEqual([false, true, false]);
    });

    it("forgets the old limits when the agent does not say the new ones", async () => {
        const { resets, store } = setup({ [CONSUME]: says({ outcome: "reset" }), [READ]: says(TWO) });

        await expect(resets.use(ID, yes)).resolves.toBe("used");
        expect(store.forget).toHaveBeenCalledWith("codex");
        expect(store.note).not.toHaveBeenCalled();
    });

    it("sends nothing when the try cannot be kept", async () => {
        // A folder in the file's place: it can be neither read nor written.
        mkdirSync(path.join(folder, RESETS_FILE));
        vi.spyOn(console, "error").mockImplementation(() => {});

        const { consumed, resets } = setup({ [CONSUME]: says({ outcome: "reset" }), [READ]: says(TWO) });

        await expect(resets.use(ID, yes)).rejects.toThrow("cannot be read");
        expect(consumed()).toStrictEqual([]);
    });
});

describe("a try whose answer is lost", () => {
    const FIRST = { creditId: "sooner", idempotencyKey: "key-1" };

    it("is repeated as it was, also after a restart and when its reset is gone, and never replaced by the next reset", async () => {
        const { answers, consumed, open, resets } = setup({ [CONSUME]: fails(), [READ]: says(TWO) });

        await expect(resets.use(ID, yes)).resolves.toBe("unanswered");

        // It had gone through: only the other one is left.
        answers[READ] = says(limits(1, [LATER]));
        answers[CONSUME] = says({ outcome: "alreadyRedeemed" });

        const restarted = open();

        await expect(restarted.use(ID, yes)).resolves.toBe("already_used");
        expect(consumed()).toStrictEqual([FIRST, FIRST]);

        // That one is settled: the next is a try of its own.
        await restarted.use(ID, yes);
        expect(consumed().at(-1)).toStrictEqual({ creditId: "later", idempotencyKey: "key-2" });
    });

    it("is only asked what became of it when none is left, without a question", async () => {
        const { answers, consumed, resets } = setup({ [CONSUME]: fails(), [READ]: says(TWO) });

        await resets.use(ID, yes);
        answers[READ] = says(NONE);
        answers[CONSUME] = says({ outcome: "alreadyRedeemed" });

        const confirm = vi.fn(yes);

        await expect(resets.use(ID, confirm)).resolves.toBe("already_used");
        expect(confirm).not.toHaveBeenCalled();
        expect(consumed()).toStrictEqual([FIRST, FIRST]);
        await expect(resets.use(ID, confirm)).resolves.toBe("no_reset");
    });

    it("stays with its account", async () => {
        const { answers, consumed, resets } = setup({ [CONSUME]: fails(), [READ]: says(TWO) });

        await resets.use(ID, yes);
        answers[READ] = says(limits(1, [credit("theirs", 3000)], "account-b"));
        answers[CONSUME] = says({ outcome: "reset" });
        await expect(resets.use(ID, yes)).resolves.toBe("used");
        expect(consumed()).toStrictEqual([FIRST, { creditId: "theirs", idempotencyKey: "key-2" }]);

        // Back on the first account its own try is still open.
        answers[READ] = says(TWO);
        await resets.use(ID, yes);
        expect(consumed().at(-1)).toStrictEqual(FIRST);
    });

    it("is what an answer this version does not know counts as", async () => {
        const { resets } = setup({ [CONSUME]: says({ outcome: "somethingNew" }), [READ]: says(TWO) });

        await expect(resets.use(ID, yes)).resolves.toBe("unanswered");
    });

    it("stays open when its repetition is refused, so the next click does not take a second reset", async () => {
        const { answers, consumed, resets } = setup({ [CONSUME]: fails(), [READ]: says(TWO) });

        await resets.use(ID, yes);
        // It had gone through, and Codex refuses to ask about it.
        answers[READ] = says(limits(1, [LATER]));
        answers[CONSUME] = fails(new RpcError(-32_600, "chatgpt authentication required"));
        await expect(resets.use(ID, yes)).resolves.toBe("unanswered");

        answers[CONSUME] = says({ outcome: "alreadyRedeemed" });
        await expect(resets.use(ID, yes)).resolves.toBe("already_used");
        expect(consumed()).toStrictEqual([FIRST, FIRST, FIRST]);
    });

    it("is not called unused when Codex cannot be asked at all", async () => {
        const { answers, resets } = setup({ [CONSUME]: fails(), [READ]: says(TWO) });

        await resets.use(ID, yes);
        answers[READ] = fails();
        await expect(resets.use(ID, yes)).resolves.toBe("unanswered");
        // The row stays, with or without a number.
        await expect(resets.list()).resolves.toStrictEqual([{ id: ID, isOpen: true, label: "Codex", left: 0 }]);
        answers[READ] = says(NONE);
        await expect(resets.list()).resolves.toStrictEqual([{ id: ID, isOpen: true, label: "Codex", left: 0 }]);
        answers[READ] = says(limits(1, [LATER], "account-b"));
        await expect(resets.list()).resolves.toMatchObject([{ isOpen: false, left: 1 }]);
    });

    it("is asked about with words of its own, and with a question while it is not known how many are left", async () => {
        const { answers, resets } = setup({ [CONSUME]: fails(), [READ]: says(TWO) });
        const confirm = vi.fn(yes);

        await resets.use(ID, yes);
        answers[READ] = says({ accountId: "account-a", rateLimitResetCredits: null });
        await resets.use(ID, confirm);
        expect(confirm.mock.calls).toMatchObject([[{ detail: expect.stringContaining("A second one is not used.") }]]);
    });

    it("may be missing from a damaged file: then no new one is sent", async () => {
        writeFileSync(path.join(folder, RESETS_FILE), '[["');
        vi.spyOn(console, "error").mockImplementation(() => {});

        const { consumed, resets } = setup({ [CONSUME]: says({ outcome: "reset" }), [READ]: says(TWO) });

        await expect(resets.use(ID, yes)).rejects.toThrow("damaged");
        expect(consumed()).toStrictEqual([]);
    });

    it("is not open when it could not be kept, since it was not sent either", async () => {
        const { consumed, resets } = setup({ [CONSUME]: says({ outcome: "reset" }), [READ]: says(TWO) });

        // Nothing can be written where a folder stands.
        mkdirSync(path.join(folder, RESETS_FILE));
        // The file system's own error, which every platform words with another code.
        await expect(resets.use(ID, yes)).rejects.toMatchObject({ code: expect.any(String), syscall: expect.any(String) });
        expect(consumed()).toStrictEqual([]);
        await expect(resets.list()).resolves.toMatchObject([{ isOpen: false, left: 2 }]);

        rmSync(path.join(folder, RESETS_FILE), { recursive: true });
        await expect(resets.use(ID, yes)).resolves.toBe("used");
        expect(consumed()).toHaveLength(1);
    });

    it("keeps the account's id out of its file", async () => {
        const { resets } = setup({ [CONSUME]: fails(), [READ]: says(TWO) });

        await resets.use(ID, yes);

        const text = readFileSync(path.join(folder, RESETS_FILE), "utf8");

        expect(text).toContain("key-1");
        expect(text).not.toContain("account-a");
    });
});

describe("the handlers", () => {
    const isTrusted = (event: { ok: boolean }): boolean => event.ok;

    it("answer only the site, and take only the name of an agent", async () => {
        const list = vi.fn(async () => []);
        const use = vi.fn(async () => "used" as const);

        await expect(createAgentResetsHandler({ isTrusted, list })({ ok: false })).rejects.toThrow("untrusted sender");
        await expect(createUseAgentResetHandler({ isTrusted, use })({ ok: false }, ID)).rejects.toThrow("untrusted sender");
        await expect(createUseAgentResetHandler({ isTrusted, use })({ ok: true }, { id: ID })).rejects.toThrow("invalid");
        expect(list).not.toHaveBeenCalled();
        expect(use).not.toHaveBeenCalled();
        await expect(createUseAgentResetHandler({ isTrusted, use })({ ok: true }, ID)).resolves.toBe("used");
    });
});
