/**
 * Brings `@lunora/testing`'s harness to production parity where `callOnShard`
 * needs it. (Two earlier patches went: ORM facades on every `ctx.db` since
 * `@lunora/testing@alpha.246`, and `.global()` tables declared `.shardBy("userId")`
 * since the harness runs them on a D1 writer over a database of its own, shared
 * by every shard.)
 *
 * Applied under `vi.mock`, which a setup file applies to every suite.
 */
import { expect, vi } from "vitest";

/**
 * **`callOnShard` runs in the harness.** Production reaches another user's
 * shard through the `SHARD` binding (`lunora/lib/cross-shard.ts`); here a
 * cross-shard call is a plain system dispatch on the most recently created
 * harness, so it runs on the current shard, not the target one.
 */
const harnesses = vi.hoisted(() => {
    return { latest: undefined as undefined | { run: (callback: (ctx: never) => Promise<unknown>) => Promise<unknown> } };
});

const order = vi.hoisted(() => {
    return { MAX_WAITS: 500, waitsLeft: 0 };
});

vi.mock(import("@lunora/testing"), async (importOriginal) => {
    const original = await importOriginal();

    return {
        ...original,
        lunoraTest: ((...arguments_: Parameters<typeof original.lunoraTest>) => {
            const harness = original.lunoraTest(...arguments_);

            harnesses.latest = harness as never;
            order.waitsLeft = order.MAX_WAITS;

            return harness;
        }) as typeof original.lunoraTest,
    };
});

/**
 * **Rows keep the order they were written in.** Rows written in the same millisecond are ordered by their id, which is random, so a test
 * that reads two of them back failed now and then. Here each id waits for a millisecond of its own, and a row is stamped right after its
 * id is made. While a test holds the clock, and past the first `MAX_WAITS` rows of a harness (a large fixture), only the ids go up: the
 * first eight digits count, the rest stays random. Production gives no such order: code that needs one between rows of a single
 * transaction must write it, and no test here would notice it missing.
 */
const randomId = crypto.randomUUID.bind(crypto);
const elapsed = performance.now.bind(performance);
const LONGEST_WAIT_MS = 1.5;
let idsGiven = 0;
let lastIdAt = 0;

Object.defineProperty(crypto, "randomUUID", {
    configurable: true,
    value: () => {
        const giveUpAt = elapsed() + LONGEST_WAIT_MS;

        while (order.waitsLeft > 0 && Date.now() === lastIdAt && elapsed() < giveUpAt);

        order.waitsLeft -= 1;
        lastIdAt = Date.now();
        idsGiven += 1;

        return `${idsGiven.toString(16).padStart(8, "0")}${randomId().slice(8)}`;
    },
    writable: true,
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

/**
 * The suites that call as a person with no session row: they pair a computer to test what comes after, or predate the check. Every other
 * suite meets the real one (`auth/lib/live-sign-in.test.ts` covers it), so a new one gives its caller a session.
 */
const SUITES_WITHOUT_SESSIONS =
    /lunora\/(?:acp\/.+|devices\/(?:auth|computer-skills|functions|global-instructions|service-http)|messenger\/(?:delivery-setting|pairing)|notifications\/phone-host-permission|skills\/bundle|source-control\/(?:guide-host|issue-work-host)|sub-agents\/host-workers|triggers\/(?:functions|rotate-secret))\.test\.ts$/u;

vi.mock(import("../lunora/auth/lib/live-sign-in"), async (importOriginal) =>
    SUITES_WITHOUT_SESSIONS.test(expect.getState().testPath ?? "") ? { requireLiveSignIn: async () => {} } : await importOriginal(),
);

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
