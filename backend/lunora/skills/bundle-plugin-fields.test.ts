/**
 * A plain bundle import is not a plugin install: whatever plugin fields a hand-edited file carries (`pluginMarker`,
 * `pluginInstallId`, `pluginEntryKey`), the rows the import creates have none of them, so no later sweep, update or
 * uninstall can mistake them for a plugin's children.
 */
import { MODEL_LOOKUP, isSelectableTextModel } from "@neore/ai/models";
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi } from "../../test/registered-api";
import { schemaWithShardedTables } from "../lib/test-schema";
import type { Bundle, BundleItem } from "./bundle-format";
import { buildBundleMarkdown } from "./bundle-format";

const registry = vi.hoisted(() => new Map<string, unknown>());
const limits = vi.hoisted(() => {
    return { failFamilies: new Set<string>() };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const sessionFrom = vi.hoisted(() => async (context: { auth: { userId?: string | null } }) => {
    const { userId } = context.auth;

    return userId ? { activeOrganization: null, email: `${userId}@example.com`, id: userId, isAdmin: false, name: userId, plan: "premium", userId } : null;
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

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        rateLimitGuard: async (context: { rateLimitKey: string }) => {
            if (limits.failFamilies.has(context.rateLimitKey)) {
                throw new Error(`Rate limit exceeded for ${context.rateLimitKey}`);
            }
        },
    };
});

// The route table is `.global()` (D1), which the harness cannot store; routing is not under test.
vi.mock("../lib/shard-routes", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/shard-routes")>()),
        deleteShardRoute: async () => undefined,
        setShardRoute: async () => undefined,
    };
});

const MODULES = {
    agent_threads: async () => await import("../agent/threads"),
    bots_functions: async () => await import("../bots/functions"),
    chat_custom_providers: async () => await import("../chat/custom-providers"),
    chat_group_functions: async () => await import("../chat/group/functions"),
    lib_claim_once: async () => await import("../lib/claim-once"),
    plugins_export: async () => await import("../plugins/export"),
    skills_bundle: async () => await import("./bundle"),
    skills_functions: async () => await import("./functions"),
    triggers_functions: async () => await import("../triggers/functions"),
} as const;

beforeAll(async () => {
    for (const [module, load] of Object.entries(MODULES)) {
        const exports = await load();

        for (const [name, value] of Object.entries(exports)) {
            registry.set(`${module}:${name}`, value);
        }
    }
}, 60_000);

const procedureAt = (module: keyof typeof MODULES, name: string): never => {
    const procedure = registry.get(`${module}:${name}`);

    if (!procedure) {
        throw new Error(`bundle-plugin-fields.test: ${module}.${name} is not exported`);
    }

    return procedure as never;
};

const firstTextModel = (): string => {
    for (const definition of MODEL_LOOKUP.values()) {
        if (isSelectableTextModel(definition)) {
            return definition.id;
        }
    }

    throw new Error("bundle.test: the registry has no selectable text model");
};

const MODEL = firstTextModel();
const OWNER = "user-owner";

let harness: ReturnType<typeof lunoraTest>;

const as = (userId: string) => harness.withIdentity({ userId } as never);
const run = async <T>(body: (context: any) => Promise<T>): Promise<T> => await harness.run(body);

beforeEach(() => {
    limits.failFamilies.clear();
    harness = lunoraTest(schemaWithShardedTables(["skills", "skillStats", "skillFiles"]) as never);
});

afterEach(() => {
    harness.close();
});

const rows = async (table: string): Promise<any[]> => await run(async (context) => await context.db.query(table).collect());

const PLANTED = ["pluginMarker", "pluginInstallId", "pluginEntryKey"] as const;

describe("a plain bundle import drops plugin fields", () => {
    it("creates a skill, a schedule and a group chat with no plugin marker, install id or entry key", async () => {
        const items: BundleItem[] = [
            { kind: "skill", skill: { description: "alpha skill", instructions: "Be alpha.", name: "alpha", slug: "alpha" } },
            { kind: "skill", skill: { description: "beta skill", instructions: "Be beta.", name: "beta", slug: "beta" } },
            { kind: "trigger", trigger: { cronExpression: "0 9 * * 1", inputTemplate: "Go", model: MODEL, name: "Weekly", type: "schedule" } },
            { group: { mode: "round-robin", model: MODEL, participants: ["alpha", "beta"], title: "Panel" }, kind: "group" },
        ];
        const planted = '"pluginMarker": "install-x:trigger:0", "pluginInstallId": "install-x", "pluginEntryKey": "trigger:0", ';
        const markdown = buildBundleMarkdown({ description: "", items, name: "Incoming" } satisfies Bundle)
            .replaceAll('"type": "schedule"', () => `${planted}"type": "schedule"`)
            .replaceAll('"mode": "round-robin"', () => `${planted}"mode": "round-robin"`)
            .replaceAll(
                /^name: "?(alpha|beta)"?$/gmu,
                (line) => `${line}\npluginMarker: install-x:skill:0\npluginInstallId: install-x\npluginEntryKey: skill:0`,
            );

        // All four sections carry the planted fields, so the drop below is the import's, not a file that never had them.
        expect(markdown.match(/pluginEntryKey/gu)).toHaveLength(4);

        const result = await as(OWNER).action(procedureAt("skills_bundle", "importBundle"), {
            importId: crypto.randomUUID(),
            markdown,
            selected: ["skill:0", "skill:1", "trigger:2", "group:3"],
        } as never);

        expect((result as { items: unknown[] }).items).toHaveLength(4);

        for (const table of ["skills", "triggers", "threads"]) {
            const created = await rows(table);

            expect(created.length).toBeGreaterThan(0);

            for (const row of created) {
                for (const field of PLANTED) {
                    // Absent, or cleared to the empty string the schema uses for "none".
                    expect(row[field] === undefined || row[field] === "").toBe(true);
                }
            }
        }
    });
});
