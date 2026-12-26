/** Messages that did not go out, over a kill of the app: one store per run of the app, on one real cache file. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ScopedCache } from "@/offline/cache";
import { createOfflineCache, MAX_UNSENT_PROMPTS, UNSENT_PROMPT_TTL_MS } from "@/offline/cache";
import { createTestDatabase } from "@/offline/test-database";

import { createReturnedPrompts, MAX_KEPT_PROMPT_CHARS } from "./returned-prompts";
import { keepUnsentPrompts } from "./unsent-keeper";
import { APP_CLOSED_MESSAGE } from "./unsent-send";

const CHAT = "thread-1";
const REFUSED = "Your computer is offline.";

/** The phone: its clock, and the cache's file, which outlives a run of the app. */
const phone: { clock: number; database: ReturnType<typeof createTestDatabase> } = { clock: 1000, database: createTestDatabase() };

beforeEach(() => {
    phone.clock = 1000;
    phone.database = createTestDatabase();
});

afterEach(() => {
    phone.database.close();
});

/** Starts the app for an account. Nothing ends a run: the next one begins as after a kill. */
const startApp = async (userId = "u1") => {
    phone.clock += 1000;

    const now = () => phone.clock;
    const cache = createOfflineCache(phone.database, { now });
    const store = createReturnedPrompts({ now });

    await cache.bindOwner(userId);

    const keeper = keepUnsentPrompts({ now, storage: cache.forOwner(userId), store });

    await keeper.start();

    return { cache, keeper, store };
};

const message = (prompt: string, clientMessageId = `id-${prompt}`) => {
    return { clientMessageId, prompt, threadId: CHAT };
};

const rowsOnPhone = async () => await phone.database.getAllAsync<{ value: string }>("SELECT value FROM unsent_prompts");

describe("a message that did not go out", () => {
    it("is shown again, unsent, under its own id when the app is killed while it is sent", async () => {
        const first = await startApp();

        first.store.beginSending(CHAT, { ...message("Fix the parser"), draftFrom: "impersonated", files: [{ id: "f1", name: "plan.pdf" }], model: "a-model" });
        await first.keeper.whenWritten();

        const { store } = await startApp();

        expect(store.list(CHAT)).toEqual([
            {
                clientMessageId: "id-Fix the parser",
                draftFrom: "impersonated",
                files: [{ id: "f1", name: "plan.pdf" }],
                id: expect.any(String),
                mayHaveBeenSent: true,
                // The server binds the id to the model as well, and the next version of the app may use another.
                model: "a-model",
                prompt: "Fix the parser",
                reason: APP_CLOSED_MESSAGE,
                threadId: CHAT,
            },
        ]);
        expect(store.resending().size).toBe(0);
    });

    it("is not shown again once its send settled", async () => {
        const first = await startApp();
        const id = first.store.beginSending(CHAT, message("Fix the parser"));

        first.store.endSending(id);
        await first.keeper.whenWritten();

        const second = await startApp();

        expect(second.store.entries()).toEqual([]);
        await expect(rowsOnPhone()).resolves.toEqual([]);
    });

    it("keeps the reason of a refusal, and its place, over a kill", async () => {
        const first = await startApp();

        first.store.add(CHAT, { ...message("One"), reason: REFUSED });
        first.store.add(CHAT, { ...message("Two"), mayHaveBeenSent: true, reason: "No answer." });
        await first.keeper.whenWritten();

        const { store } = await startApp();

        expect(store.list(CHAT).map(({ mayHaveBeenSent, prompt, reason }) => [prompt, reason, mayHaveBeenSent])).toEqual([
            ["One", REFUSED, undefined],
            ["Two", "No answer.", true],
        ]);
    });

    it("may have been sent when the app is killed during its resend", async () => {
        const first = await startApp();
        const id = first.store.add(CHAT, { ...message("One"), reason: REFUSED });

        first.store.setResending(id, true);
        await first.keeper.whenWritten();

        const { store } = await startApp();

        expect(store.list(CHAT)).toMatchObject([{ clientMessageId: "id-One", id, mayHaveBeenSent: true, reason: APP_CLOSED_MESSAGE }]);
    });

    it("stays away once its person discarded or changed it", async () => {
        const first = await startApp();

        first.store.add(CHAT, { ...message("One"), reason: REFUSED });
        await first.keeper.whenWritten();

        const second = await startApp();
        const [item] = second.store.list(CHAT);

        second.store.remove(item?.id ?? "");
        await second.keeper.whenWritten();

        const third = await startApp();

        expect(third.store.list(CHAT)).toEqual([]);
    });

    it("moves with a new chat that got its thread, and never shares an id with one of a later run", async () => {
        const first = await startApp();

        first.store.add("new:a-1", { clientMessageId: "id-One", prompt: "One", reason: REFUSED });
        first.store.move("new:a-1", CHAT);
        await first.keeper.whenWritten();

        const { store } = await startApp();
        const added = store.add(CHAT, { ...message("Two"), reason: REFUSED });

        expect(store.list("new:a-1")).toEqual([]);
        expect(store.list(CHAT).map(({ prompt, threadId }) => [prompt, threadId])).toEqual([
            ["One", CHAT],
            ["Two", CHAT],
        ]);
        expect(new Set([added, ...store.list(CHAT).map(({ id }) => id)]).size).toBe(2);
    });

    it("is not doubled when it was put in the store before the phone was read", async () => {
        const first = await startApp();

        first.store.add(CHAT, { ...message("One"), reason: REFUSED });
        await first.keeper.whenWritten();

        const store = createReturnedPrompts({ now: () => 9000 });
        const cache = createOfflineCache(phone.database, { now: () => 9000 });

        await cache.bindOwner("u1");
        store.add(CHAT, { ...message("One"), reason: "Again." });
        await keepUnsentPrompts({ storage: cache.forOwner("u1"), store }).start();

        expect(store.list(CHAT)).toHaveLength(1);
    });
});

describe("what is never on the phone", () => {
    // Built here: a key in the source would be one to a scanner.
    const secret = ["ghp", "aB3dE6gH9".repeat(4)].join("_");

    it.each([
        ["a message that holds a secret", `Use ${secret} for the push`, "secret"],
        ["a message past the size kept", "a".repeat(MAX_KEPT_PROMPT_CHARS + 1), "too_long"],
    ] as const)("is %s, which the list says", async (_case, prompt, memoryOnly) => {
        const { keeper, store } = await startApp();

        store.beginSending(CHAT, message(prompt, "id-sending"));
        store.add(CHAT, { ...message(prompt, "id-refused"), reason: REFUSED });
        await keeper.whenWritten();

        await expect(rowsOnPhone()).resolves.toEqual([]);
        expect(store.list(CHAT)).toMatchObject([{ memoryOnly }]);
    });

    it("is a message of a chat that was deleted or locked", async () => {
        const { keeper, store } = await startApp();

        store.add(CHAT, { ...message("One"), reason: REFUSED });
        store.beginSending(CHAT, message("Two"));
        store.add("new:a-1", { clientMessageId: "id-Three", prompt: "Three", reason: REFUSED, savedThreadId: CHAT });
        await keeper.whenWritten();
        await expect(rowsOnPhone()).resolves.toHaveLength(3);

        store.forget(CHAT);
        await keeper.whenWritten();

        await expect(rowsOnPhone()).resolves.toEqual([]);
    });
});

describe("the account the messages belong to", () => {
    it("takes them with it at sign-out", async () => {
        const { cache, keeper, store } = await startApp();

        store.add(CHAT, { ...message("One"), reason: REFUSED });
        await keeper.whenWritten();
        // As `auth-context.tsx` signs out.
        store.clear();
        await cache.clear();
        await keeper.whenWritten();

        await expect(rowsOnPhone()).resolves.toEqual([]);

        const again = await startApp();

        expect(again.store.entries()).toEqual([]);
    });

    it("never shows them to another account, nor lets its own late write reach that one", async () => {
        const first = await startApp("u1");

        first.store.add(CHAT, { ...message("One"), reason: REFUSED });
        await first.keeper.whenWritten();

        const second = await startApp("u2");

        expect(second.store.entries()).toEqual([]);
        await expect(rowsOnPhone()).resolves.toEqual([]);
    });
});

describe("the space they take", () => {
    it("is bounded in number: the oldest go", async () => {
        const { keeper, store } = await startApp();

        for (let index = 0; index <= MAX_UNSENT_PROMPTS; index += 1) {
            phone.clock += 1;
            store.add(CHAT, { ...message(String(index)), reason: REFUSED });
        }

        await keeper.whenWritten();

        const second = await startApp();
        const kept = second.store.list(CHAT).map(({ prompt }) => prompt);

        expect(kept).toHaveLength(MAX_UNSENT_PROMPTS);
        expect(kept).not.toContain("0");
        expect(kept.at(-1)).toBe(String(MAX_UNSENT_PROMPTS));
    });
});

describe("the time they are kept", () => {
    it.each([
        ["shown again", -1, 1],
        ["gone, from the phone too,", 1, 0],
    ])("is a month: a message is %s around its end", async (_case, past, left) => {
        const first = await startApp();

        first.store.add(CHAT, { ...message("One"), reason: REFUSED });
        await first.keeper.whenWritten();
        // `startApp` moves the clock on by a second.
        phone.clock += UNSENT_PROMPT_TTL_MS - 1000 + past;

        const { store } = await startApp();

        expect(store.list(CHAT)).toHaveLength(left);
        await expect(rowsOnPhone()).resolves.toHaveLength(left);
    });
});

describe("a phone that cannot write or read", () => {
    const storageOf = (overrides: Partial<Pick<ScopedCache, "loadUnsentPrompts" | "saveUnsentPrompts">>) => {
        return { loadUnsentPrompts: async () => [], saveUnsentPrompts: async () => {}, ...overrides };
    };

    it("writes a message again with the next change after a failed write, and never holds a send up", async () => {
        const saves: string[][] = [];
        let isFull = true;
        const store = createReturnedPrompts();
        const keeper = keepUnsentPrompts({
            storage: storageOf({
                saveUnsentPrompts: async ({ saved }) => {
                    saves.push(saved.map(({ id }) => id));

                    if (isFull) {
                        throw new Error("the disk is full");
                    }
                },
            }),
            store,
        });

        await keeper.start();

        const one = store.add(CHAT, { ...message("One"), reason: REFUSED });

        await expect(keeper.whenWritten()).resolves.toBeUndefined();
        isFull = false;

        const two = store.add(CHAT, { ...message("Two"), reason: REFUSED });

        await keeper.whenWritten();
        expect(saves).toEqual([[one], [one, two]]);
    });

    it("removes a message that was dropped with the next change after a failed write, so it does not come back", async () => {
        const removals: string[][] = [];
        let isFull = false;
        const store = createReturnedPrompts();
        const keeper = keepUnsentPrompts({
            storage: storageOf({
                saveUnsentPrompts: async ({ removedIds }) => {
                    removals.push([...removedIds]);

                    if (isFull) {
                        throw new Error("the disk is full");
                    }
                },
            }),
            store,
        });

        await keeper.start();

        const one = store.add(CHAT, { ...message("One"), reason: REFUSED });

        await keeper.whenWritten();
        isFull = true;
        store.remove(one);
        await keeper.whenWritten();
        isFull = false;
        store.add(CHAT, { ...message("Two"), reason: REFUSED });
        await keeper.whenWritten();

        expect(removals).toEqual([[], [one], [one]]);
    });

    it("waits for a message sent before the phone was read, too", async () => {
        const read = Promise.withResolvers<[]>();
        const saves: string[] = [];
        const store = createReturnedPrompts();
        const keeper = keepUnsentPrompts({
            storage: storageOf({
                loadUnsentPrompts: async () => await read.promise,
                saveUnsentPrompts: async ({ saved }) => {
                    saves.push(...saved.map(({ id }) => id));
                },
            }),
            store,
        });
        const started = keeper.start();
        const id = store.beginSending(CHAT, message("One"));
        const written = keeper.whenWritten();

        read.resolve([]);
        await written;

        expect(saves).toEqual([id]);
        await started;
    });

    it("shows what it can read, and leaves out a row it does not understand", async () => {
        const store = createReturnedPrompts();
        const row = (id: string, value: string) => {
            return { chatKey: CHAT, createdAt: 1, id, value };
        };

        await keepUnsentPrompts({
            storage: storageOf({
                loadUnsentPrompts: async () => [row("a", "{"), row("b", "{}"), row("c", JSON.stringify({ clientMessageId: "x", prompt: "One", reason: REFUSED }))],
            }),
            store,
        }).start();

        expect(store.list(CHAT).map(({ prompt }) => prompt)).toEqual(["One"]);
    });
});
