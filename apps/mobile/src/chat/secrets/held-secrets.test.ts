import { describe, expect, it } from "vitest";

import { createDraftSecrets, createSecretStore } from "./held-secrets";

/** Built here, so no key stands in the source. */
const KEY = `sk-ant-api03-${"aB3dE5fG7h".repeat(4)}`;
const TOKEN = /^Use \[secret-(\w+)\] please$/u;

const LABELLED = /^password: \[secret-\w+\]$/u;

const setup = () => {
    let step = 0;
    const held = createDraftSecrets(() => {
        step = (step + 7) % 31;

        return step / 31;
    });
    const paste = (text: string) => held.holdChange(text, "");
    const idIn = (text: string) => TOKEN.exec(text)?.[1] ?? "";

    return { held, idIn, paste };
};

describe(createDraftSecrets, () => {
    it("keeps a pasted key out of the draft, and knows it by its token", () => {
        const { held, idIn, paste } = setup();
        const draft = paste(`Use ${KEY} please`);

        expect(draft).not.toContain(KEY);
        expect(held.read(draft)).toStrictEqual({ missing: [], secrets: [{ id: idIn(draft), value: KEY }] });
    });

    it("reads a pasted value with the label typed before it", () => {
        const { held } = setup();
        const draft = held.holdChange("password: hunter22secret", "password: ");

        expect(draft).toMatch(LABELLED);
    });

    it("leaves ordinary text and single keys alone", () => {
        const { held } = setup();

        expect(held.holdChange("Please fix the failing build", "")).toBe("Please fix the failing build");
        expect(held.holdChange("abc", "ab")).toBe("abc");
    });

    it("puts the note of a saved secret in its place, and does not ask about the note or a value put back as typed again", () => {
        const { held, idIn, paste } = setup();
        const draft = paste(`Use ${KEY} please`);
        const saved = held.settle(draft, idIn(draft), { line: "I saved my Anthropic API key." });

        expect(saved).toBe("Use I saved my Anthropic API key. please");
        expect(held.hold(saved)).toBe(saved);

        const again = paste(`Use ${KEY} please`);
        const typed = held.settle(again, idIn(again), "typed");

        expect(typed).toBe(`Use ${KEY} please`);
        expect(held.hold(typed)).toBe(typed);
    });

    it("keeps a decision while the box holds text, also when more is pasted before it, and asks again about the next message", () => {
        const { held, idIn, paste } = setup();
        const draft = paste(`Use ${KEY} please`);
        const typed = held.settle(draft, idIn(draft), "typed");
        const longer = held.holdChange(`Here is some background first. ${typed}`, typed);

        expect(held.hold(longer)).toBe(longer);

        held.clear();

        expect(held.hold(typed)).not.toContain(KEY);
    });

    it("reads a short insertion where a word begins, and never half of a word", () => {
        const { held } = setup();

        expect(held.holdChange("password: hunter2", "password: ")).toMatch(LABELLED);
        expect(held.holdChange("password: hunter2", "password: hunt")).toBe("password: hunter2");
    });

    it("reads a key pasted over a similar one whole, though they begin and end alike", () => {
        const { held } = setup();
        const old = `sk-ant-api03-${"Qw1Er2Ty3U".repeat(4)}`;
        const draft = held.holdChange(`Use ${KEY} please`, `Use ${old} please`);

        expect(draft).toMatch(TOKEN);
        expect(held.read(draft).secrets.map(({ value }) => value)).toStrictEqual([KEY]);
    });

    it("leaves a word a keyboard suggests alone while the person writes", () => {
        const { held } = setup();

        expect(held.holdChange("my password is broken ", "my password is ")).toBe("my password is broken ");
    });

    it("keeps the values of the words that stay when a message is sent, and forgets what was decided for it", () => {
        const { held, idIn, paste } = setup();
        const draft = paste(`Use ${KEY} please`);
        const sent = held.settle(draft, idIn(draft), { line: "I saved my Anthropic API key.", place: "anthropic" });

        held.follow(sent);

        expect(held.savedPlaces()).toStrictEqual(["anthropic"]);

        const rest = held.hold("password: hunter22secret");

        held.follow(rest);

        expect(held.read(rest)).toMatchObject({ missing: [], secrets: [{ value: "hunter22secret" }] });

        held.follow("Next one");

        expect(held.savedPlaces()).toStrictEqual([]);
    });

    it("keeps the token when its value is gone: nothing can be put back as it was typed", () => {
        const { held, idIn, paste } = setup();
        const draft = paste(`Use ${KEY} please`);

        held.clear();

        expect(held.settle(draft, idIn(draft), "typed")).toBe(draft);
    });

    it("holds nothing after a sign-out: a token left in a draft names no value", () => {
        const store = createSecretStore(Math.random);
        const held = store.create();
        const close = store.open(held);
        const draft = held.hold(`Use ${KEY} please`);

        store.clear();

        expect(held.read(draft)).toMatchObject({ secrets: [] });
        expect(held.read(draft).missing).toHaveLength(1);

        const later = held.hold(`Use ${KEY} please`);

        close();

        expect(held.read(later)).toMatchObject({ secrets: [] });
    });
});

describe("forStorage", () => {
    it("never holds a secret's value: a typed one, and one sent as typed by choice, become tokens", () => {
        const { held, idIn, paste } = setup();
        const typed = `Use ${KEY} please`;
        const stored = held.forStorage(typed);

        expect(stored).toMatch(TOKEN);
        expect(stored).not.toContain(KEY);
        // Storing holds nothing in memory: the draft stays as typed until Send.
        expect(held.read(typed)).toStrictEqual({ missing: [], secrets: [] });

        const draft = paste(typed);
        const asTyped = held.settle(draft, idIn(draft), "typed");

        expect(asTyped).toBe(typed);
        expect(held.forStorage(asTyped)).not.toContain(KEY);
    });

    it("keeps the token of a held secret, whose value is gone after a restart: Send reads it as missing", () => {
        const { held, idIn, paste } = setup();
        const draft = paste(`Use ${KEY} please`);
        const stored = held.forStorage(draft) ?? "";

        expect(stored).toBe(draft);

        const { held: restarted } = setup();

        expect(restarted.read(stored)).toStrictEqual({ missing: [idIn(stored)], secrets: [] });
    });

    it("leaves ordinary words alone, and a text too long to be read is not written", () => {
        const { held } = setup();

        expect(held.forStorage("Please fix the failing build")).toBe("Please fix the failing build");
        expect(held.forStorage("a".repeat(1_000_001))).toBeUndefined();
    });
});
