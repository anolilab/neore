/**
 * One stored section of the export's records (`gdpr/records-section.ts`), against the real collectors: the person's own rows and no
 * one else's, every page of them, only the fields each collector names, a section cut at its bytes share, and an object that
 * is deleted again when the run stopped.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { browserExportPrefix } from "../browser/export-pages";
import { collectThreadVariablesForExport, collectUserVariableDefaultsForExport } from "../prompts/gdpr";
import schema from "../schema";
import { collectSystemPromptPresetsForExport } from "../system-prompts/gdpr";
import { RECORD_PAGE_ROWS, type RecordSection, recordsExportKey } from "./records-export";
import { storeRecordsExportSection } from "./records-section";

type Handler = { handler: (ctx: unknown, args: unknown) => Promise<unknown> };
type Stored = { cut: boolean; rows: Record<string, any>[] };

const byText = (a: string, b: string): number => a.localeCompare(b);

const USER = "user-reader";
const OTHER = "user-other";
const RUN = "request-1:instance-1";

const COLLECTORS: Record<string, unknown> = {
    collectSystemPromptPresetsForExport,
    collectThreadVariablesForExport,
    collectUserVariableDefaultsForExport,
};

let harness: ReturnType<typeof lunoraTest>;
let objects: Map<string, string>;
/** The answers of the run-stopped checks, in turn; `false` once they are used up. */
let stops: boolean[];

beforeEach(() => {
    harness = lunoraTest(schema as never);
    objects = new Map();
    stops = [];
});

afterEach(() => {
    harness.close();
});

const contextOf = () => {
    return {
        runQuery: async (reference: { __lunoraRef?: string }, args: Record<string, unknown>) => {
            if ("runKey" in args) {
                return stops.shift() ?? false;
            }

            const name = Object.keys(COLLECTORS).find((candidate) => String(reference.__lunoraRef).includes(candidate));

            return await harness.run(async (ctx: any) => await ctx.runQuery(COLLECTORS[name ?? ""] as never, args as never));
        },
        storage: {
            delete: async (key: string) => objects.delete(key),
            store: async (key: string, blob: Blob) => {
                objects.set(key, await blob.text());
            },
        },
    };
};

const keyOf = (section: RecordSection, user = USER): string => recordsExportKey(browserExportPrefix(user, RUN), section);

const store = async (section: string, key = keyOf(section as RecordSection)) =>
    await (storeRecordsExportSection as unknown as Handler).handler(contextOf(), { key, runKey: RUN, section, userId: USER });

const stored = (section: RecordSection): Stored => JSON.parse(objects.get(keyOf(section)) ?? '{"cut":false,"rows":[]}') as Stored;

const insertPreset = async (userId: string, name: string, prompt = "Be brief.", extra: Record<string, unknown> = {}): Promise<void> => {
    await harness.run(async (ctx: any) => {
        await ctx.db.insert("systemPromptPresets", { createdAt: 1, name, prompt, updatedAt: 2, userId, ...extra });
    });
};

describe("the system prompt presets section", () => {
    it("stores the person's own presets, every one of more than a page and more than 25, and no one else's", async () => {
        for (let index = 0; index < 30; index += 1) {
            await insertPreset(USER, `preset-${String(index)}`);
        }

        await insertPreset(OTHER, "other-persons-preset", "OTHER-PERSON-SENTINEL");

        await expect(store("systemPromptPresets")).resolves.toStrictEqual({ stored: true });

        const { cut, rows } = stored("systemPromptPresets");

        expect(30).toBeGreaterThan(RECORD_PAGE_ROWS * 4);
        expect(cut).toBe(false);
        expect(rows.map((row) => String(row["name"])).toSorted(byText)).toStrictEqual(
            Array.from({ length: 30 }, (_unused, index) => `preset-${String(index)}`).toSorted(byText),
        );
        expect(objects.get(keyOf("systemPromptPresets"))).not.toContain("OTHER-PERSON-SENTINEL");
    });

    it("exports the fields it names and no others, and a long prompt cut to its share with the row saying so", async () => {
        await insertPreset(USER, "Legal", "L".repeat(500_000), { description: "for contracts", modelId: "some-model", organizationId: "org-1" });

        await store("systemPromptPresets");

        const [row] = stored("systemPromptPresets").rows;

        expect(Object.keys(row!).toSorted(byText)).toStrictEqual([
            "createdAt",
            "description",
            "id",
            "modelId",
            "name",
            "organizationId",
            "prompt",
            "truncated",
            "updatedAt",
        ]);
        expect(row).toMatchObject({ description: "for contracts", modelId: "some-model", name: "Legal", organizationId: "org-1", truncated: ["prompt"] });
        expect(String(row!["prompt"]).length).toBeLessThan(120_000);
        expect(objects.get(keyOf("systemPromptPresets"))).not.toContain(USER);
    });

    it("cuts the section at its share of the file and says so", async () => {
        for (let index = 0; index < 25; index += 1) {
            await insertPreset(USER, `big-${String(index)}`, "p".repeat(90_000));
        }

        await store("systemPromptPresets");

        const { cut, rows } = stored("systemPromptPresets");

        expect(cut).toBe(true);
        expect(rows.length).toBeGreaterThan(15);
        expect(rows.length).toBeLessThan(25);
    });

    it("stores nothing for a person with none", async () => {
        await insertPreset(OTHER, "other-persons-preset");

        await expect(store("systemPromptPresets")).resolves.toStrictEqual({ stored: false });
        expect([...objects.keys()]).toStrictEqual([]);
    });
});

describe("the thread variables section", () => {
    it("stores the values typed into the person's chats, never an admin's marks, and cuts a very long list", async () => {
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("threadVariables", {
                threadId: "chat-1",
                updatedAt: 5,
                userId: USER,
                variables: [{ name: "client", value: "Ada Lovelace" }],
                variablesByImpersonator: ["ADMIN-MARK-SENTINEL"],
            });
            await ctx.db.insert("threadVariables", {
                threadId: "chat-2",
                updatedAt: 6,
                userId: USER,
                variables: Array.from({ length: 150 }, (_unused, index) => {
                    return { name: `v_${String(index)}`, value: "x".repeat(20_000) };
                }),
            });
            await ctx.db.insert("threadVariables", {
                threadId: "chat-3",
                updatedAt: 7,
                userId: OTHER,
                variables: [{ name: "client", value: "OTHER-PERSON-SENTINEL" }],
            });
        });

        await expect(store("threadVariables")).resolves.toStrictEqual({ stored: true });

        const { rows } = stored("threadVariables");
        const text = objects.get(keyOf("threadVariables")) ?? "";

        expect(rows.map((row) => row["threadId"]).toSorted(byText)).toStrictEqual(["chat-1", "chat-2"]);
        expect(rows.find((row) => row["threadId"] === "chat-1")).toStrictEqual({
            threadId: "chat-1",
            updatedAt: 5,
            variables: [{ name: "client", value: "Ada Lovelace" }],
        });
        expect(rows.find((row) => row["threadId"] === "chat-2")).toMatchObject({ truncated: ["variables"] });
        // Every entry is still there, each value cut to the same share: the row's own bytes were the only limit.
        expect(rows.find((row) => row["threadId"] === "chat-2")?.["variables"]).toHaveLength(150);
        expect(text).not.toContain("ADMIN-MARK-SENTINEL");
        expect(text).not.toContain("OTHER-PERSON-SENTINEL");
        expect(text).not.toContain(USER);
    });
});

describe("the thread variables section and values that fit", () => {
    it("keeps whole a hundred values of 300 characters, and one of 5,000 beside 29 short ones, with nothing marked as cut", async () => {
        const hundred = Array.from({ length: 100 }, (_unused, index) => {
            return { name: `v_${String(index)}`, value: "v".repeat(300) };
        });
        const mixed = [
            ...Array.from({ length: 29 }, (_unused, index) => {
                return { name: `s_${String(index)}`, value: "short" };
            }),
            { name: "long", value: "L".repeat(5000) },
        ];

        await harness.run(async (ctx: any) => {
            await ctx.db.insert("threadVariables", { threadId: "chat-hundred", updatedAt: 1, userId: USER, variables: hundred });
            await ctx.db.insert("threadVariables", { threadId: "chat-mixed", updatedAt: 2, userId: USER, variables: mixed });
        });
        await store("threadVariables");

        const { rows } = stored("threadVariables");

        expect(rows.find((row) => row["threadId"] === "chat-hundred")).toStrictEqual({ threadId: "chat-hundred", updatedAt: 1, variables: hundred });
        expect(rows.find((row) => row["threadId"] === "chat-mixed")).toStrictEqual({ threadId: "chat-mixed", updatedAt: 2, variables: mixed });
    });
});

describe("the default variables section", () => {
    it("stores the person's defaults for every space, never the write id or an admin's marks, and no one else's", async () => {
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("userVariableDefaults", {
                updatedAt: 1,
                userId: USER,
                variables: [{ name: "brand", value: "Acme" }],
                variablesByImpersonator: ["ADMIN-MARK-SENTINEL"],
                writeId: "WRITE-ID-SENTINEL",
            });
            await ctx.db.insert("userVariableDefaults", {
                organizationId: "org-1",
                updatedAt: 2,
                userId: USER,
                variables: [{ name: "brand", value: "Acme Org" }],
            });
            await ctx.db.insert("userVariableDefaults", { updatedAt: 3, userId: OTHER, variables: [{ name: "brand", value: "OTHER-PERSON-SENTINEL" }] });
        });

        await expect(store("userVariableDefaults")).resolves.toStrictEqual({ stored: true });

        const { rows } = stored("userVariableDefaults");
        const text = objects.get(keyOf("userVariableDefaults")) ?? "";

        expect(rows).toHaveLength(2);
        expect(rows).toContainEqual({ updatedAt: 1, variables: [{ name: "brand", value: "Acme" }] });
        expect(rows).toContainEqual({ organizationId: "org-1", updatedAt: 2, variables: [{ name: "brand", value: "Acme Org" }] });

        for (const sentinel of ["ADMIN-MARK-SENTINEL", "WRITE-ID-SENTINEL", "OTHER-PERSON-SENTINEL", USER]) {
            expect(text).not.toContain(sentinel);
        }
    });
});

describe("storing a section", () => {
    it("refuses a key outside the person's own export prefix, before it reads or stores anything", async () => {
        await insertPreset(USER, "mine");

        await expect(store("systemPromptPresets", keyOf("systemPromptPresets", OTHER))).rejects.toThrow("own export prefix");
        expect([...objects.keys()]).toStrictEqual([]);
    });

    it("refuses a section it does not know", async () => {
        await expect(store("apikey")).rejects.toThrow("Unknown export section");
    });

    it("stores nothing once the run has stopped, and deletes its object again when the run stopped during the write", async () => {
        await insertPreset(USER, "mine");

        stops = [true];
        await expect(store("systemPromptPresets")).rejects.toThrow("The export has stopped");
        expect([...objects.keys()]).toStrictEqual([]);

        stops = [false, true];
        await expect(store("systemPromptPresets")).rejects.toThrow("The export has stopped");
        expect([...objects.keys()]).toStrictEqual([]);
    });
});
