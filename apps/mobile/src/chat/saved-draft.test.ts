import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createOfflineCache } from "@/offline/cache";
import { createTestDatabase } from "@/offline/test-database";

import { createDraftStore } from "./draft-store";
import type { DraftStorage, SavedDraftOptions } from "./saved-draft";
import { DRAFT_SAVE_DELAY_MS, keepDraft } from "./saved-draft";
import { createDraftSecrets } from "./secrets/held-secrets";

/** Built here, so no key stands in the source. */
const KEY = `sk-ant-api03-${"aB3dE5fG7h".repeat(4)}`;

const databases: { close: () => void }[] = [];

/** The account's offline cache as the screen reaches it, over a database that outlives the "app". */
const phone = async (database = createTestDatabase()) => {
    if (!databases.includes(database)) {
        databases.push(database);
    }

    const cache = createOfflineCache(database);

    await cache.bindOwner("u1");

    const scoped = cache.forOwner("u1");
    const saves = vi.fn();
    const storage: DraftStorage = {
        load: async (key) => await scoped.loadDraft(key),
        save: async (key, draft) => {
            saves(key, draft);
            await scoped.saveDraft(key, draft);
        },
    };

    return { cache, database, saves, scoped, storage };
};

const keep = (storage: DraftStorage, draft = createDraftStore(), overrides: Partial<SavedDraftOptions> = {}) => {
    return { draft, kept: keepDraft({ canSave: () => true, draft, isDuplicate: () => false, key: "t1", storable: (text) => text, storage, ...overrides }) };
};

/** Lets the writes that were asked for run: they wait on the cache's own queue. */
const settled = async () => {
    await vi.advanceTimersByTimeAsync(0);
};

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();

    for (const database of databases) {
        database.close();
    }

    databases.length = 0;
});

const SECRET_TOKEN = /\[secret-\w+\]/u;

describe(keepDraft, () => {
    it("writes once after a pause, not on each keystroke", async () => {
        const { saves, storage } = await phone();
        const { draft } = keep(storage);

        for (const text of ["h", "he", "hel", "hell", "hello"]) {
            draft.set(text);
            // eslint-disable-next-line no-await-in-loop -- a keystroke every 100 ms
            await vi.advanceTimersByTimeAsync(100);
        }

        expect(saves).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(DRAFT_SAVE_DELAY_MS);

        expect(saves).toHaveBeenCalledTimes(1);
        expect(saves).toHaveBeenCalledWith("t1", { text: "hello" });
    });

    it("keeps the words when the chat is left and when the app goes to the background, before the pause is over", async () => {
        const { saves, scoped, storage } = await phone();
        const { draft, kept } = keep(storage);

        draft.set("half a thought");
        kept.flush();
        await settled();

        expect(await scoped.loadDraft("t1")).toEqual({ text: "half a thought" });

        draft.set("half a thought, and more");
        kept.stop();
        await settled();

        expect(await scoped.loadDraft("t1")).toEqual({ text: "half a thought, and more" });
        expect(saves).toHaveBeenCalledTimes(2);
        // Nothing waits any more: the timer is gone, and a change after stopping writes nothing.
        draft.set("too late");
        await vi.advanceTimersByTimeAsync(DRAFT_SAVE_DELAY_MS * 2);

        expect(saves).toHaveBeenCalledTimes(2);
    });

    it("brings the words back in a new box, after an app restart too, with where they came from", async () => {
        const first = await phone();
        const { kept } = keep(first.storage, createDraftStore("see this", "shellLink"));

        kept.stop();
        await settled();

        // A restart: a new cache object over the same file, a new box.
        const second = await phone(first.database);
        const { draft: reopened, kept: again } = keep(second.storage);

        await again.restore();

        expect(reopened.get()).toBe("see this");
        expect(reopened.draftFrom()).toBe("shellLink");
    });

    it("restores typed words as the person's own, and leaves words typed since the chat opened alone", async () => {
        const { scoped, storage } = await phone();

        await scoped.saveDraft("t1", { text: "saved" });

        const { draft: empty, kept } = keep(storage);

        await kept.restore();

        expect(empty.get()).toBe("saved");
        expect(empty.draftFrom()).toBeUndefined();
        // What was saved does not say how it got into the box.
        expect(empty.isTyped()).toBe(false);

        const { draft: typed, kept: late } = keep(storage, createDraftStore("typed first"));

        await late.restore();

        expect(typed.get()).toBe("typed first");
    });

    it("removes the draft when the box is emptied, at once: a send that started, or the person's own delete", async () => {
        const { scoped, storage } = await phone();
        const { draft } = keep(storage);

        draft.set("to send");
        await vi.advanceTimersByTimeAsync(DRAFT_SAVE_DELAY_MS);

        expect(await scoped.loadDraft("t1")).toEqual({ text: "to send" });

        draft.restart("");
        await settled();

        expect(await scoped.loadDraft("t1")).toBeUndefined();

        // Typed and emptied inside the pause: nothing was written, and nothing is left to write.
        draft.set("changed my mind");
        draft.set("");
        await vi.advanceTimersByTimeAsync(DRAFT_SAVE_DELAY_MS);

        expect(await scoped.loadDraft("t1")).toBeUndefined();
    });

    it("keeps one box per chat, and a new chat's own", async () => {
        const { scoped, storage } = await phone();
        const one = keep(storage, createDraftStore(), { key: "t1" });
        const fresh = keep(storage, createDraftStore(), { key: "new" });

        one.draft.set("for one");
        fresh.draft.set("for a new chat");
        await vi.advanceTimersByTimeAsync(DRAFT_SAVE_DELAY_MS);

        expect(await scoped.loadDraft("t1")).toEqual({ text: "for one" });
        expect(await scoped.loadDraft("new")).toEqual({ text: "for a new chat" });
    });

    it("does not show a returned prompt twice: its words are not restored as a draft, and the saved copy goes", async () => {
        const { scoped, storage } = await phone();

        await scoped.saveDraft("t1", { text: "the failed message" });

        const { draft, kept } = keep(storage, createDraftStore(), { isDuplicate: (text) => text === "the failed message" });

        await kept.restore();
        await settled();

        expect(draft.get()).toBe("");
        expect(await scoped.loadDraft("t1")).toBeUndefined();
    });

    it("writes nothing for a chat the server refused, and the refusal's own forget is not undone", async () => {
        const { scoped, storage } = await phone();
        let isRefused = false;
        const { draft } = keep(storage, createDraftStore(), { canSave: () => !isRefused });

        draft.set("before");
        await vi.advanceTimersByTimeAsync(DRAFT_SAVE_DELAY_MS);

        isRefused = true;
        await scoped.forgetThreads(["t1"]);
        draft.set("after the refusal");
        await vi.advanceTimersByTimeAsync(DRAFT_SAVE_DELAY_MS);

        expect(await scoped.loadDraft("t1")).toBeUndefined();
    });

    it("moves to another chat's key by discarding the old one", async () => {
        const { scoped, storage } = await phone();

        await scoped.saveDraft("new", { text: "typed in a new chat" });

        const { kept } = keep(storage, createDraftStore("typed in a new chat"), { key: "new" });

        kept.stop({ discard: true });
        await settled();

        expect(await scoped.loadDraft("new")).toBeUndefined();
    });

    it("never writes a secret's value, and a restored token is a missing secret that Send does not send", async () => {
        const { scoped, storage } = await phone();
        const held = createDraftSecrets(() => 0.37);
        const { draft, kept } = keep(storage, createDraftStore(), { storable: (text) => held.forStorage(text) });

        // Typed, not pasted: the box holds it until Send, the disk never does.
        draft.set(`deploy with ${KEY} now`);
        kept.flush();
        await settled();

        const saved = await scoped.loadDraft("t1");

        expect(saved?.text).not.toContain(KEY);
        expect(saved?.text).toMatch(SECRET_TOKEN);

        // After a restart no value is held, so the token reads as missing and the send review leaves it out.
        const restarted = createDraftSecrets(() => 0.61);

        expect(restarted.read(saved?.text ?? "")).toMatchObject({ missing: [expect.any(String)], secrets: [] });
    });

    it("is gone with the account: nothing is written after sign-out, and the cache starts empty", async () => {
        const { cache, scoped, storage } = await phone();
        const { draft } = keep(storage);

        draft.set("mine");
        await vi.advanceTimersByTimeAsync(DRAFT_SAVE_DELAY_MS);
        await cache.clear();
        draft.set("typed after sign-out");
        await vi.advanceTimersByTimeAsync(DRAFT_SAVE_DELAY_MS);
        await cache.bindOwner("u1");

        expect(await scoped.loadDraft("t1")).toBeUndefined();
    });
});
