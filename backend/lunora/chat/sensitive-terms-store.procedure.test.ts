/**
 * `setSensitiveTerms` through the procedure, on the storage engine: the encrypted list round-trips, a term that stays keeps its
 * placeholder id across saves (also after a case-only edit), and a save sent with the list the editor started from is refused
 * with CONFLICT when another window has saved since. The rate limit is not under test, so it is passed through.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";

// `lib/encryption` reads the key when it loads.
const keyBytes = new Uint8Array(32);

crypto.getRandomValues(keyBytes);
vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            const { userId } = context.auth;

            return userId ? { activeOrganization: null, email: `${userId}@example.com`, id: userId, isAdmin: false, name: userId, userId } : null;
        },
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
        getSessionUserWithAnonymous: sessionFrom,
    };
});

vi.mock("../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        rateLimitGuard: async () => {},
    };
});

const { default: schema } = await import("../schema");
const { decryptKey } = await import("../lib/encryption");

const USER = "user-terms";
const HEX_ID = /^[0-9a-f]{8}$/u;

let setSensitiveTerms: unknown;
let viewRowsFor: typeof import("./sensitive-terms-store").viewRowsFor;

beforeAll(async () => {
    const store = await import("./sensitive-terms-store");

    registerModule(registry, "chat_sensitive_terms_store", store);
    setSensitiveTerms = store.setSensitiveTerms;
    ({ viewRowsFor } = store);
});

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const save = async (terms: string[], expected?: string[]) =>
    await harness.withIdentity({ userId: USER } as never).mutation(setSensitiveTerms as never, { expected, terms } as never);

/** The list as stored, decrypted: each term with its placeholder id. */
const storedEntries = async (): Promise<{ id: string; term: string }[]> => {
    const prefs = await harness.run(
        async (ctx: any) =>
            await ctx.db
                .query("aiUserPreferences")
                .withIndex("by_userId", (q: any) => q.eq("userId", USER))
                .first(),
    );

    return JSON.parse(await decryptKey(prefs.sensitiveTermsEncrypted, "sensitive-terms"));
};

describe("setSensitiveTerms on the storage engine", () => {
    it("stores the list encrypted, with a placeholder id for each term", async () => {
        await save(["Anna Müller", "ACME GmbH"]);

        const entries = await storedEntries();

        expect(entries.map((entry) => entry.term)).toEqual(["Anna Müller", "ACME GmbH"]);

        for (const entry of entries) {
            expect(entry.id).toMatch(HEX_ID);
        }
    });

    it("keeps a term's placeholder id across saves, also after a case-only edit", async () => {
        await save(["Anna Müller", "ACME GmbH"]);
        const [anna, acme] = await storedEntries();

        await save(["anna müller", "ACME GmbH", "Berlin"]);
        const after = await storedEntries();

        expect(after[0]?.id).toBe(anna?.id);
        expect(after[1]?.id).toBe(acme?.id);
        expect(after[2]?.id).not.toBe(anna?.id);
        expect(after[2]?.id).not.toBe(acme?.id);
    });

    it("saves when the list it was sent with is the stored one", async () => {
        await save(["Anna Müller"]);

        await expect(save(["Anna Müller", "ACME"], ["Anna Müller"])).resolves.toBeDefined();
        const stored = await storedEntries();

        expect(stored.map((entry) => entry.term)).toEqual(["Anna Müller", "ACME"]);
    });

    it("refuses with CONFLICT when another window saved since the editor started", async () => {
        await save(["Anna Müller"]);
        await save(["Anna Müller", "Berlin"]);

        await expect(save(["Anna Müller", "ACME"], ["Anna Müller"])).rejects.toMatchObject({ code: "CONFLICT" });
        const stored = await storedEntries();

        expect(stored.map((entry) => entry.term)).toEqual(["Anna Müller", "Berlin"]);
    });

    it("compares the editor's list in the form it is stored in: spacing is normalized, a changed case is a conflict", async () => {
        await save(["Anna Müller"]);

        // The same term with padding is the list it was saved as, so no conflict.
        await expect(save(["Anna Müller"], ["  Anna Müller  "])).resolves.toBeDefined();

        // The editor started from another spelling of the term: its base is stale.
        await expect(save(["Anna Müller"], ["anna müller"])).rejects.toMatchObject({ code: "CONFLICT" });
    });
});

describe("viewRowsFor on the storage engine", () => {
    /** A masked row as the writer stores it: the placeholders stand where the terms were, with `maskOwner` naming the author. */
    const maskedRow = (id: string, maskOwner: string, text: string) => {
        return { _id: id, maskOwner, message: undefined, reasoning: undefined, text };
    };

    it("restores the author's own masked rows from the author's terms on this shard", async () => {
        await save(["Anna Müller"]);
        const [anna] = await storedEntries();
        const row = maskedRow("m1", USER, `Write to ⟦N${anna?.id}⟧ today`);

        const viewed = await harness.run(async (ctx: any) => (await viewRowsFor(ctx, USER, [row])) as { text: string }[]);

        expect(viewed[0]?.text).toBe("Write to Anna Müller today");
    });

    it("shows the label, never the author's terms, to any other viewer", async () => {
        await save(["Anna Müller"]);
        const [anna] = await storedEntries();
        const row = maskedRow("m1", USER, `Write to ⟦N${anna?.id}⟧ today`);

        const viewed = await harness.run(async (ctx: any) => (await viewRowsFor(ctx, "someone-else", [row])) as { text: string }[]);
        const anonymous = await harness.run(async (ctx: any) => (await viewRowsFor(ctx, null, [row])) as { text: string }[]);

        expect(viewed[0]?.text).toBe("Write to [sensitive term] today");
        expect(anonymous[0]?.text).toBe("Write to [sensitive term] today");
    });

    it("gives the owner the label for a row a collaborator masked, since the collaborator's terms are not on this shard", async () => {
        const row = maskedRow("m2", "collaborator", "Call ⟦N0badc0de⟧");

        const viewed = await harness.run(async (ctx: any) => (await viewRowsFor(ctx, USER, [row])) as { text: string }[]);

        expect(viewed[0]?.text).toBe("Call [sensitive term]");
    });

    it("returns a collaborator's own row as stored when their terms are not on this shard, for restoreOwnText to put back", async () => {
        const row = maskedRow("m4", "collaborator", "Call ⟦N0badc0de⟧");

        const viewed = await harness.run(async (ctx: any) => (await viewRowsFor(ctx, "collaborator", [row])) as { text: string }[]);

        expect(viewed[0]?.text).toBe("Call ⟦N0badc0de⟧");
    });

    it("returns a row with no maskOwner unchanged and reads no terms for it", async () => {
        const plain = { _id: "m3", text: "plain ⟦N0badc0de⟧ text" };

        const viewed = await harness.run(async (ctx: any) => await viewRowsFor(ctx, USER, [plain]));

        expect(viewed[0]).toBe(plain);
    });
});
