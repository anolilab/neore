/**
 * Brings `@lunora/testing`'s harness to production parity where `callOnShard`
 * needs it. (Two earlier patches went: ORM facades on every `ctx.db` since
 * `@lunora/testing@alpha.246`, and `.global()` tables declared `.shardBy("userId")`
 * since the harness runs them on a D1 writer over a database of its own, shared
 * by every shard.)
 *
 * Applied under `vi.mock`, which a setup file applies to every suite.
 */
import { vi } from "vitest";

/**
 * **`callOnShard` runs in the harness.** Production reaches another user's
 * shard through the `SHARD` binding (`lunora/lib/cross-shard.ts`); here a
 * cross-shard call is a plain system dispatch on the most recently created
 * harness, so it runs on the current shard, not the target one.
 */
const harnesses = vi.hoisted(() => {
    return { latest: undefined as undefined | { run: (callback: (ctx: never) => Promise<unknown>) => Promise<unknown> } };
});

vi.mock(import("@lunora/testing"), async (importOriginal) => {
    const original = await importOriginal();

    return {
        ...original,
        lunoraTest: ((...arguments_: Parameters<typeof original.lunoraTest>) => {
            const harness = original.lunoraTest(...arguments_);

            harnesses.latest = harness as never;

            return harness;
        }) as typeof original.lunoraTest,
    };
});

/**
 * The Worker's access reader asks D1 for a caller's session and organization rules; an HTTP action under test has no D1 binding, so
 * every caller passes here. `organization-security/access-reader.test.ts` covers the reader itself, over a real SQLite.
 */
vi.mock(import("../lunora/organization-security/access-worker"), () => {
    return {
        auditAccountEvent: async () => {},
        credentialAccess: async () => {
            return { status: "ok" as const };
        },
        sessionAccess: async () => {
            return { status: "ok" as const };
        },
    };
});

vi.mock(import("../lunora/lib/cross-shard"), () => {
    return {
        callOnShard: (async (reference: { __lunoraRef?: string; kind?: string }, args: Record<string, unknown>) => {
            const harness = harnesses.latest;

            if (!harness) {
                throw new Error("callOnShard: no lunoraTest harness has been created in this test file");
            }

            // A suite that resolves references to registered procedures (see
            // `lib/rls/rls.test.ts`) hands over the procedure, which knows its kind.
            const registered = reference.kind === undefined ? await import("../lunora/_generated/functions") : undefined;
            const kind = reference.kind ?? registered?.LUNORA_FUNCTIONS[reference.__lunoraRef ?? ""]?.kind;
            const methods: Record<string, string> = { action: "runAction", mutation: "runMutation" };
            const method = methods[kind ?? ""] ?? "runQuery";

            return await harness.run(
                async (ctx: never) => await (ctx as Record<string, (r: unknown, a: unknown) => Promise<unknown>>)[method]!(reference, args),
            );
        }) as never,
    };
});
