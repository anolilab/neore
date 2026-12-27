/** Messages that did not go out, over a kill of the app: one store per run of the app, on one real cache file. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createOfflineCache, UNSENT_PROMPT_TTL_MS } from "@/offline/cache";
import { createTestDatabase } from "@/offline/test-database";

import { createReturnedPrompts, MAX_KEPT_PROMPT_CHARS, returnedPrompts } from "./returned-prompts";
import { giveBack } from "./test-returned-prompt";
import type { UnsentStorage } from "./unsent-keeper";
import { keepUnsentPrompts, MAX_UNSENT_PROMPTS, unsentKeeper } from "./unsent-keeper";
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

    const keeper = keepUnsentPrompts({ storage: Promise.resolve(cache.forOwner(userId)), store });

    await keeper.started;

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

        first.store.remove(id);
        await first.keeper.whenWritten();

        const second = await startApp();

        expect(second.store.entries()).toEqual([]);
        await expect(rowsOnPhone()).resolves.toEqual([]);
    });

    it("keeps the reason of a refusal, and its place, over a kill", async () => {
        const first = await startApp();

        giveBack(first.store, CHAT, { ...message("One"), reason: REFUSED });
        giveBack(first.store, CHAT, { ...message("Two"), mayHaveBeenSent: true, reason: "No answer." });
        await first.keeper.whenWritten();

        const { store } = await startApp();

        expect(store.list(CHAT).map(({ mayHaveBeenSent, prompt, reason }) => [prompt, reason, mayHaveBeenSent])).toEqual([
            ["One", REFUSED, undefined],
            ["Two", "No answer.", true],
        ]);
    });

    it("may have been sent when the app is killed during its resend", async () => {
        const first = await startApp();
        const id = giveBack(first.store, CHAT, { ...message("One"), reason: REFUSED });

        first.store.beginResend(id, { clientMessageId: "id-One", model: "a-model" });
        await first.keeper.whenWritten();

        const { store } = await startApp();

        expect(store.list(CHAT)).toMatchObject([{ clientMessageId: "id-One", id, mayHaveBeenSent: true, model: "a-model", reason: APP_CLOSED_MESSAGE }]);
    });

    it("is one row whatever becomes of its first send, and is kept from when that began", async () => {
        const first = await startApp();
        const id = first.store.beginSending(CHAT, message("One"));
        const began = phone.clock;

        await first.keeper.whenWritten();
        phone.clock += 5000;
        // The server says the id is another request's: nothing but the record says that both are one message.
        first.store.settle(id, { clientMessageId: null, mayHaveBeenSent: false, reason: REFUSED });
        await first.keeper.whenWritten();

        await expect(phone.database.getAllAsync("SELECT id, created_at FROM unsent_prompts")).resolves.toEqual([{ created_at: began, id }]);
    });

    it("stays away once its person discarded or changed it", async () => {
        const first = await startApp();

        giveBack(first.store, CHAT, { ...message("One"), reason: REFUSED });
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

        giveBack(first.store, "new:a-1", { clientMessageId: "id-One", prompt: "One", reason: REFUSED });
        first.store.move("new:a-1", CHAT);
        await first.keeper.whenWritten();

        const { store } = await startApp();
        const added = giveBack(store, CHAT, { ...message("Two"), reason: REFUSED });

        expect(store.list("new:a-1")).toEqual([]);
        expect(store.list(CHAT).map(({ prompt, threadId }) => [prompt, threadId])).toEqual([
            ["One", CHAT],
            ["Two", CHAT],
        ]);
        expect(new Set([added, ...store.list(CHAT).map(({ id }) => id)]).size).toBe(2);
    });
});

describe("what is never on the phone", () => {
    // Built here: a key in the source would be one to a scanner.
    const secret = ["ghp", "aB3dE6gH9".repeat(4)].join("_");

    it.each([
        ["a review that quotes the person's files", "I reviewed the changes you made and have 1 comment on the diff. Please address it.", "review"],
        ["a message that holds a secret", `Use ${secret} for the push`, "secret"],
        ["a message past the size kept", "a".repeat(MAX_KEPT_PROMPT_CHARS + 1), "too_long"],
    ] as const)("is %s, which the list says", async (_case, prompt, memoryOnly) => {
        const { keeper, store } = await startApp();

        store.beginSending(CHAT, message(prompt, "id-sending"));
        giveBack(store, CHAT, { ...message(prompt, "id-refused"), reason: REFUSED });
        await keeper.whenWritten();

        await expect(rowsOnPhone()).resolves.toEqual([]);
        expect(store.list(CHAT)).toMatchObject([{ memoryOnly }]);
    });

    it("is a message of a chat that was deleted or locked", async () => {
        const { keeper, store } = await startApp();

        giveBack(store, CHAT, { ...message("One"), reason: REFUSED });
        store.beginSending(CHAT, message("Two"));
        giveBack(store, "new:a-1", { clientMessageId: "id-Three", prompt: "Three", reason: REFUSED, savedThreadId: CHAT });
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

        giveBack(store, CHAT, { ...message("One"), reason: REFUSED });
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
        const { cache, keeper, store } = await startApp("u1");

        giveBack(store, CHAT, { ...message("One"), reason: REFUSED });
        await keeper.whenWritten();

        // The app has one cache: the next account binds it while the first one's keeper still follows its store.
        await cache.bindOwner("u2");
        giveBack(store, CHAT, { ...message("Two"), reason: REFUSED });
        await keeper.whenWritten();

        await expect(rowsOnPhone()).resolves.toEqual([]);
        await expect(cache.forOwner("u2").loadUnsentPrompts()).resolves.toEqual([]);
    });

    it("gets none of them back from a read of the phone that a sign-out overtook", async () => {
        const read = Promise.withResolvers<Awaited<ReturnType<UnsentStorage["loadUnsentPrompts"]>>>();
        const reading = Promise.withResolvers<undefined>();
        const saveUnsentPrompts = vi.fn(async () => {});
        const { started } = unsentKeeper.bind(
            Promise.resolve({
                loadUnsentPrompts: async () => {
                    reading.resolve(undefined);

                    return await read.promise;
                },
                saveUnsentPrompts,
            }),
        );

        await reading.promise;
        unsentKeeper.signOut();
        read.resolve([{ chatKey: "new:a-1", createdAt: 1, id: "left-1", value: JSON.stringify({ clientMessageId: "x", prompt: "Private", reason: REFUSED }) }]);
        await started;

        expect(returnedPrompts.entries()).toEqual([]);

        // Nor does the next account's phone take what the store holds of the one that left.
        const next = unsentKeeper.bind(Promise.resolve({ loadUnsentPrompts: async () => [], saveUnsentPrompts }));

        await next.started;
        next.stop();

        expect(returnedPrompts.unsavedChats()).toEqual([]);
        expect(saveUnsentPrompts).not.toHaveBeenCalled();
    });
});

describe("the space they take", () => {
    it("is bounded in number: the oldest go", async () => {
        const { keeper, store } = await startApp();

        for (let index = 0; index <= MAX_UNSENT_PROMPTS; index += 1) {
            phone.clock += 1;
            giveBack(store, CHAT, { ...message(String(index)), reason: REFUSED });
        }

        await keeper.whenWritten();

        const second = await startApp();
        const kept = second.store.list(CHAT).map(({ prompt }) => prompt);

        expect(kept).toHaveLength(MAX_UNSENT_PROMPTS);
        expect(kept).not.toContain("0");
        expect(kept.at(-1)).toBe(String(MAX_UNSENT_PROMPTS));
    });

    it("is bounded for the phone alone: the oldest is still shown, and told apart from those the phone holds, until there is room", async () => {
        const { keeper, store } = await startApp();
        const ids = Array.from({ length: MAX_UNSENT_PROMPTS + 1 }, (_, index) => {
            phone.clock += 1;

            return giveBack(store, CHAT, { ...message(String(index)), reason: REFUSED });
        });
        const [oldest = "", next = ""] = ids;

        await keeper.whenWritten();

        expect(store.list(CHAT)).toHaveLength(MAX_UNSENT_PROMPTS + 1);
        expect(store.kept().has(oldest)).toBe(false);
        expect(store.kept().has(next)).toBe(true);

        store.remove(next);
        await keeper.whenWritten();

        expect(store.kept().has(oldest)).toBe(true);
    });
});

describe("the time they are kept", () => {
    it.each([
        ["shown again", -1, 1],
        ["gone, from the phone too,", 1, 0],
    ])("is a month: a message is %s around its end", async (_case, past, left) => {
        const first = await startApp();

        giveBack(first.store, CHAT, { ...message("One"), reason: REFUSED });
        await first.keeper.whenWritten();
        // `startApp` moves the clock on by a second.
        phone.clock += UNSENT_PROMPT_TTL_MS - 1000 + past;

        const { store } = await startApp();

        expect(store.list(CHAT)).toHaveLength(left);
        await expect(rowsOnPhone()).resolves.toHaveLength(left);
    });
});

describe("a phone that cannot write or read", () => {
    /** A phone whose disk can be full, and what each write that was tried asked of it. */
    const makePhone = (overrides: Partial<UnsentStorage> = {}) => {
        const disk = { isFull: false, tried: [] as { removed: string[]; saved: string[] }[] };
        const store = createReturnedPrompts();
        const keeper = keepUnsentPrompts({
            storage: Promise.resolve({
                loadUnsentPrompts: async () => [],
                saveUnsentPrompts: async ({ removedIds, saved }) => {
                    disk.tried.push({ removed: [...removedIds], saved: saved.map(({ id }) => id) });

                    if (disk.isFull) {
                        throw new Error("the disk is full");
                    }
                },
                ...overrides,
            }),
            store,
        });

        return { disk, keeper, store };
    };

    it("writes a message again with the next change after a failed write, never holds a send up, and says which are not kept", async () => {
        const { disk, keeper, store } = makePhone();

        disk.isFull = true;

        const one = giveBack(store, CHAT, { ...message("One"), reason: REFUSED });

        await expect(keeper.whenWritten()).resolves.toBeUndefined();
        expect(store.kept().has(one)).toBe(false);
        disk.isFull = false;

        const two = giveBack(store, CHAT, { ...message("Two"), reason: REFUSED });

        await keeper.whenWritten();
        expect(disk.tried.at(-1)).toEqual({ removed: [], saved: [one, two] });
        expect(store.kept()).toEqual(new Set([one, two]));
    });

    it("removes a message that was dropped with the next change after a failed write, so it does not come back", async () => {
        const { disk, keeper, store } = makePhone();
        const one = giveBack(store, CHAT, { ...message("One"), reason: REFUSED });

        await keeper.whenWritten();
        disk.isFull = true;
        store.remove(one);
        await keeper.whenWritten();
        disk.isFull = false;

        const two = giveBack(store, CHAT, { ...message("Two"), reason: REFUSED });

        await keeper.whenWritten();

        expect(disk.tried.slice(-2)).toEqual([
            { removed: [one], saved: [] },
            { removed: [one], saved: [two] },
        ]);
    });

    it("removes a message whose last change could not be written, once it was sent or discarded", async () => {
        const { disk, keeper, store } = makePhone();
        const one = giveBack(store, CHAT, { ...message("One"), reason: REFUSED });

        await keeper.whenWritten();
        disk.isFull = true;
        store.beginResend(one, { clientMessageId: "id-One", model: "a-model" });
        await keeper.whenWritten();
        // What was written before still lies there.
        expect(store.kept().has(one)).toBe(true);
        disk.isFull = false;
        store.remove(one);
        await keeper.whenWritten();

        expect(disk.tried.at(-1)).toEqual({ removed: [one], saved: [] });
        expect(store.kept().size).toBe(0);
    });

    it("waits for a message sent before the phone was open, too", async () => {
        const opening = Promise.withResolvers<UnsentStorage>();
        const saves: string[] = [];
        const store = createReturnedPrompts();
        const keeper = keepUnsentPrompts({ storage: opening.promise, store });
        const id = store.beginSending(CHAT, message("One"));
        const written = keeper.whenWritten();

        opening.resolve({
            loadUnsentPrompts: async () => [],
            saveUnsentPrompts: async ({ saved }) => {
                saves.push(...saved.map((row) => row.id));
            },
        });
        await written;

        expect(saves).toEqual([id]);
    });

    it("holds no send up when it does not open at all, and says that nothing is kept", async () => {
        const store = createReturnedPrompts();
        const keeper = keepUnsentPrompts({ storage: Promise.reject(new Error("the file is locked")), store });
        const id = giveBack(store, CHAT, { ...message("One"), reason: REFUSED });

        await expect(keeper.whenWritten()).resolves.toBeUndefined();
        expect(store.list(CHAT)).toHaveLength(1);
        expect(store.kept().has(id)).toBe(false);
    });

    it("reads what an earlier run left with the next change after a failed read, so a row does not outlive its chat unseen", async () => {
        const { keeper, store } = makePhone({
            loadUnsentPrompts: vi
                .fn<UnsentStorage["loadUnsentPrompts"]>()
                .mockRejectedValueOnce(new Error("busy"))
                .mockResolvedValue([{ chatKey: CHAT, createdAt: 1, id: "left-1", value: JSON.stringify({ clientMessageId: "x", prompt: "Left", reason: REFUSED }) }]),
        });

        await keeper.started;
        expect(store.list(CHAT)).toEqual([]);

        giveBack(store, CHAT, { ...message("New"), reason: REFUSED });
        await keeper.whenWritten();

        expect(store.list(CHAT).map(({ prompt }) => prompt)).toEqual(["Left", "New"]);
    });

    it("shows what it can read, and removes a row it does not understand", async () => {
        const row = (id: string, value: string) => {
            return { chatKey: CHAT, createdAt: 1, id, value };
        };
        const { disk, keeper, store } = makePhone({
            loadUnsentPrompts: async () => [row("a", "{"), row("b", "{}"), row("c", JSON.stringify({ clientMessageId: "x", prompt: "One", reason: REFUSED }))],
        });

        await keeper.whenWritten();

        expect(store.list(CHAT).map(({ prompt }) => prompt)).toEqual(["One"]);
        expect(disk.tried).toEqual([{ removed: ["a", "b"], saved: [] }]);
    });
});
