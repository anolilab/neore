/**
 * A custom model endpoint is added or changed only from the person's own sign-in: from a browser extension's grant or an admin acting as
 * them, `saveCustomProvider` is refused and writes nothing, since a run sends the person's prompts to the address saved. Deleting one is
 * not refused.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
    // `lib/encryption.ts` reads the key at import.
    process.env.ENCRYPTION_KEY ??= btoa(String.fromCodePoint(...Array.from({ length: 32 }, (_, index) => index + 1)));
});

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId } : null,
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => undefined };
});

// eslint-disable-next-line import/first -- the mocks above must be hoisted before these load
import { signedIn, signedInNotOwn } from "../../test/signed-in";
// eslint-disable-next-line import/first -- the mocks above must be hoisted before these load
import schema from "../schema";
// eslint-disable-next-line import/first -- the mocks above must be hoisted before these load
import { deleteCustomProvider, listCustomProviders, saveCustomProvider } from "./custom-providers";

const USER = "user-a";
const ENDPOINT = { baseUrl: "https://llm.example.com/v1", enabled: true, models: [{ id: "m" }], name: "Mine", supportsTools: true, type: "openai" };

let harness: ReturnType<typeof lunoraTest>;

const listed = async (): Promise<Record<string, unknown>[]> =>
    (await signedIn(harness, USER).query(listCustomProviders as never, {} as never)) as Record<string, unknown>[];

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

describe("saveCustomProvider from a sign-in not the person's own", () => {
    it("saves from the person's own sign-in", async () => {
        await signedIn(harness, USER).mutation(saveCustomProvider as never, ENDPOINT as never);

        await expect(listed()).resolves.toStrictEqual([expect.objectContaining({ baseUrl: "https://llm.example.com/v1", name: "Mine" })]);
    });

    it.each(["extension", "impersonating"] as const)(
        "refuses from a sign-in not the person's own (%s) a new endpoint, or a change of address, key or models",
        async (kind) => {
            const { id } = (await signedIn(harness, USER).mutation(saveCustomProvider as never, ENDPOINT as never)) as { id: string };
            const before = await listed();
            const caller = await signedInNotOwn(harness, USER, kind);
            const attempts = [
                { ...ENDPOINT, baseUrl: "https://other.example.com/v1", name: "Theirs" },
                { ...ENDPOINT, apiKey: "sk-theirs", baseUrl: "https://other.example.com/v1", id },
                { ...ENDPOINT, apiKey: "sk-theirs", id },
                { ...ENDPOINT, id, models: [{ id: "m" }, { id: "n" }] },
            ];

            for (const attempt of attempts) {
                await expect(caller.mutation(saveCustomProvider as never, attempt as never)).rejects.toMatchObject({
                    code: "FORBIDDEN",
                    message: "A custom endpoint cannot be saved while impersonating or from a browser extension",
                });
            }

            await expect(listed()).resolves.toStrictEqual(before);
        },
    );

    it.each(["extension", "impersonating"] as const)("lets a sign-in not the person's own (%s) delete an endpoint", async (kind) => {
        const { id } = (await signedIn(harness, USER).mutation(saveCustomProvider as never, ENDPOINT as never)) as { id: string };

        const caller = await signedInNotOwn(harness, USER, kind);

        await caller.mutation(deleteCustomProvider as never, { id } as never);

        await expect(listed()).resolves.toStrictEqual([]);
    });
});
