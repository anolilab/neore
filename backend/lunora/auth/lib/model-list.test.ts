/**
 * The organization's model list as a run reads it (`modelListOf`, `getOrganizationModelListQuery`): the list of a policy that parses,
 * the one a document that no longer parses still states, and every way it fails closed, never open.
 */
import { lunoraTest } from "@lunora/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../../schema";
import { getOrganizationModelListQuery } from "../organization-policy";
import { modelListOf, NO_RUN_POLICY, readRunPolicy } from "./run-settings";

vi.mock("../../lib/logger", async (importOriginal) => {
    const original = await importOriginal<typeof import("../../lib/logger")>();

    return {
        ...original,
        logger: {
            ...original.logger,
            scope: () => {
                return { debug: () => undefined, error: () => undefined, info: () => undefined, warn: () => undefined };
            },
        },
    };
});

const USER = "run-user";
const ORG = "org-1";

let harness: ReturnType<typeof lunoraTest>;

const run = async <T>(body: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(body as never)) as T;

const setPolicy = async (document: string, member = true): Promise<void> => {
    await run(async (ctx) => {
        await ctx.db.insert("organizationPolicies", { document, organizationId: ORG, revision: 1, schemaVersion: 1, updatedAt: 1 });

        if (member) {
            await ctx.db.insert("member", { createdAt: 0, organizationId: ORG, role: "member", userId: USER });
        }
    });
};

const read = async (organizationId = ORG) =>
    await run(async (ctx) => await ctx.runQuery(getOrganizationModelListQuery, { organizationId, policyUserId: USER }));

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

describe("modelListOf", () => {
    it("is no list for a run in no policy, and for a policy that sets none", () => {
        expect(modelListOf(NO_RUN_POLICY)).toEqual({ kind: "none" });
        expect(modelListOf({ kind: "policy", policy: { schemaVersion: 1 } })).toEqual({ kind: "none" });
    });

    it("is the list of a policy that parses", () => {
        expect(modelListOf({ kind: "policy", policy: { models: { allowed: ["a/b"] }, schemaVersion: 1 } })).toEqual({ allowed: ["a/b"], kind: "list" });
    });

    it("refuses when the read itself failed, and when a document that no longer parses states no list", () => {
        expect(modelListOf({ failed: true, kind: "unreadable", locked: new Set() })).toEqual({ kind: "refused" });
        expect(modelListOf({ kind: "unreadable", locked: new Set() })).toEqual({ kind: "refused" });
    });

    it("keeps the list a document that no longer parses still states", () => {
        expect(modelListOf({ kind: "unreadable", locked: new Set(), models: ["a/b"] })).toEqual({ allowed: ["a/b"], kind: "list" });
    });

    it("carries the providers of a policy that parses, alone or beside models", () => {
        expect(modelListOf({ kind: "policy", policy: { providers: { allowed: ["google"] }, schemaVersion: 1 } })).toEqual({
            kind: "list",
            providers: ["google"],
        });
        expect(modelListOf({ kind: "policy", policy: { models: { allowed: ["a/b"] }, providers: { allowed: ["google"] }, schemaVersion: 1 } })).toEqual({
            allowed: ["a/b"],
            kind: "list",
            providers: ["google"],
        });
    });

    it("keeps the providers a document that no longer parses still states, and refuses a failed read", () => {
        expect(modelListOf({ kind: "unreadable", locked: new Set(), providers: ["google"] })).toEqual({ kind: "list", providers: ["google"] });
        expect(modelListOf({ failed: true, kind: "unreadable", locked: new Set(), providers: ["google"] })).toEqual({ kind: "refused" });
    });
});

describe("the organization's model list, read for a run", () => {
    it("reads nothing for a run in no organization", async () => {
        const findFirst = vi.fn();

        expect(await readRunPolicy({ db: { organizationPolicies: { findFirst } } } as never, USER, null)).toBe(NO_RUN_POLICY);
        expect(findFirst).not.toHaveBeenCalled();
    });

    it("answers no list for an organization with no policy, and for a policy that sets none", async () => {
        expect(await read()).toEqual({ kind: "none" });

        await setPolicy(JSON.stringify({ schemaVersion: 1, settings: {} }));

        expect(await read()).toEqual({ kind: "none" });
    });

    it("answers the list of a stored policy", async () => {
        await setPolicy(JSON.stringify({ models: { allowed: ["openai/gpt-4.1-mini", "anthropic/claude-haiku-4.5"] }, schemaVersion: 1 }));

        expect(await read()).toEqual({ allowed: ["openai/gpt-4.1-mini", "anthropic/claude-haiku-4.5"], kind: "list" });
    });

    it("does not apply to a person who left the organization", async () => {
        await setPolicy(JSON.stringify({ models: { allowed: ["openai/gpt-4.1-mini"] }, schemaVersion: 1 }), false);

        expect(await read()).toEqual({ kind: "none" });
    });

    it("keeps the list a document that no longer parses still states", async () => {
        // An unknown key makes the strict parser refuse the whole document, but the list in it is still plain.
        await setPolicy(JSON.stringify({ futureKey: true, models: { allowed: ["openai/gpt-4.1-mini"] }, schemaVersion: 1 }));

        expect(await read()).toEqual({ allowed: ["openai/gpt-4.1-mini"], kind: "list" });
    });

    it("answers the two vector-search model ids beside chat models, in a policy that parses and in one that no longer does", async () => {
        const models = { allowed: ["openai/gpt-4.1-mini", "bge-m3", "bge-reranker-base"] };

        await setPolicy(JSON.stringify({ models, providers: { allowed: ["openrouter", "cloudflare"] }, schemaVersion: 1 }));
        expect(await read()).toEqual({ allowed: models.allowed, kind: "list", providers: ["openrouter", "cloudflare"] });

        await setPolicy(JSON.stringify({ futureKey: true, models, providers: { allowed: ["openrouter", "cloudflare"] }, schemaVersion: 1 }));
        expect(await read()).toEqual({ allowed: models.allowed, kind: "list", providers: ["openrouter", "cloudflare"] });
    });

    it("answers the providers of a stored policy, alone and beside models", async () => {
        await setPolicy(JSON.stringify({ providers: { allowed: ["google", "openrouter"] }, schemaVersion: 1 }));

        expect(await read()).toEqual({ kind: "list", providers: ["google", "openrouter"] });
    });

    it("answers both lists of a policy that holds both", async () => {
        await setPolicy(JSON.stringify({ models: { allowed: ["a/b"] }, providers: { allowed: ["google"] }, schemaVersion: 1 }));

        expect(await read()).toEqual({ allowed: ["a/b"], kind: "list", providers: ["google"] });
    });

    it("keeps both lists of a document that no longer parses and still states both", async () => {
        await setPolicy(JSON.stringify({ futureKey: true, models: { allowed: ["a/b"] }, providers: { allowed: ["google"] }, schemaVersion: 1 }));

        expect(await read()).toEqual({ allowed: ["a/b"], kind: "list", providers: ["google"] });
    });

    it("keeps the providers of a document that no longer parses and states no models", async () => {
        await setPolicy(JSON.stringify({ futureKey: true, providers: { allowed: ["google"] }, schemaVersion: 1 }));

        expect(await read()).toEqual({ kind: "list", providers: ["google"] });
    });

    it.each([
        ["a provider list that holds a non-id", JSON.stringify({ futureKey: true, providers: { allowed: ["google", 7] }, schemaVersion: 1 })],
        ["an empty provider list", JSON.stringify({ futureKey: true, providers: { allowed: [] }, schemaVersion: 1 })],
        ["a repeated providers key", '{"futureKey":true,"providers":{"allowed":["google"]},"providers":{"allowed":["x"]},"schemaVersion":1}'],
        ["an escaped providers key", String.raw`{"futureKey":true,"provid\u0065rs":{"allowed":["google"]},"schemaVersion":1}`],
        [
            "a readable model list beside a provider list that cannot be read",
            JSON.stringify({ futureKey: true, models: { allowed: ["a/b"] }, providers: { allowed: [1] }, schemaVersion: 1 }),
        ],
        [
            "a repeated allowed key beside a readable model list",
            '{"futureKey":true,"models":{"allowed":["a/b"]},"providers":{"allowed":["google"],"allowed":["x"]},"schemaVersion":1}',
        ],
    ])("refuses every model call when %s", async (_name, document) => {
        await setPolicy(document);

        expect(await read()).toEqual({ kind: "refused" });
    });

    it.each([
        ["not JSON at all", "{ not json"],
        ["a document with no list", JSON.stringify({ futureKey: true, schemaVersion: 1 })],
        ["a list that holds a non-id", JSON.stringify({ futureKey: true, models: { allowed: ["a/b", 7] }, schemaVersion: 1 })],
        ["a repeated models key", '{"futureKey":true,"models":{"allowed":["a/b"]},"models":{"allowed":["c/d"]},"schemaVersion":1}'],
        ["an escaped key name", String.raw`{"futureKey":true,"mod\u0065ls":{"allowed":["a/b"]},"schemaVersion":1}`],
    ])("refuses every model call when %s", async (_name, document) => {
        await setPolicy(document);

        expect(await read()).toEqual({ kind: "refused" });
    });

    it("refuses when the policy read throws", async () => {
        const policy = await readRunPolicy(
            {
                db: {
                    member: {
                        findFirst: async () => {
                            return { _id: "m" };
                        },
                    },
                    organizationPolicies: {
                        findFirst: async () => {
                            throw new Error("D1 down");
                        },
                    },
                },
            } as never,
            USER,
            ORG,
        );

        expect(modelListOf(policy)).toEqual({ kind: "refused" });
    });
});
