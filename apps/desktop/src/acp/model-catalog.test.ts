/**
 * The catalog snapshot (`model-catalog.ts`) against saved answers: no network, no live endpoint. And the file as checked in: its
 * shape, and that a seed says so and sets no price. That the agent's own models are in it is pinned on the Rust side (`agent/catalog.rs`),
 * which is what reads the file.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { CATALOG_PATH, catalogFrom, problemsOf, readCatalog, snapshot, snapshotCommand } from "./model-catalog";

const fixture = JSON.parse(readFileSync(new URL("fixtures/models-response.json", import.meta.url), "utf8")) as unknown;
const now = new Date("2026-12-22T10:00:00Z");

const folders: string[] = [];
const outFile = (): string => {
    const folder = mkdtempSync(path.join(tmpdir(), "neore-catalog-test-"));

    folders.push(folder);

    return path.join(folder, "model-catalog.json");
};

afterEach(() => {
    for (const folder of folders) {
        rmSync(folder, { force: true, recursive: true });
    }

    folders.length = 0;
});

const answering = (body: unknown, status = 200): typeof fetch => async () => Response.json(body, { status });

describe("catalogFrom", () => {
    it("keeps the enabled text models that state a window, sorted by id, with a price only when it is whole", () => {
        const catalog = catalogFrom(fixture, {}, now);

        expect(catalog.schema).toBe(1);
        expect(catalog.generatedAt).toBe("2026-12-22");
        expect(catalog.models.map((model) => model.id)).toEqual(["anthropic/claude-sonnet-4", "openai/gpt-4.1", "vendor/free-looking", "vendor/half-price", "vendor/no-price"]);
        expect(catalog.models[0]).toEqual({
            context_window: 200_000,
            id: "anthropic/claude-sonnet-4",
            modelApiId: "anthropic/claude-sonnet-4",
            name: "Claude Sonnet 4",
            pricing: { cache_write_per_million: 3.75, cached_input_per_million: 0.3, input_per_million: 3, output_per_million: 15 },
            provider: "openrouter",
        });
        expect(catalog.models[1].pricing).toEqual({ cached_input_per_million: 0.5, input_per_million: 2, output_per_million: 8 });

        // A zero price, half a price and no price are all "unset": never a zero the agent would print as a cost.
        for (const id of ["vendor/free-looking", "vendor/half-price", "vendor/no-price"]) {
            expect(catalog.models.find((model) => model.id === id)).not.toHaveProperty("pricing");
        }

        // The first listing of an id wins: the repeated one (a window of 5) is not taken.
        expect(catalog.models.find((model) => model.id === "openai/gpt-4.1")?.context_window).toBe(1_047_576);
        expect(problemsOf(catalog)).toEqual([]);
    });

    it("keeps a cache price of zero, which is a price", () => {
        const pricing = { cache_write_per_million: 0, cached_input_per_million: 0, input_per_million: 1, output_per_million: 2 };
        const catalog = catalogFrom({ data: [{ context_window: 4000, id: "a", modelApiId: "a", pricing, provider: "p" }] }, {}, now);

        expect(catalog.models[0].pricing).toEqual(pricing);
        expect(problemsOf(catalog)).toEqual([]);
    });

    it("keeps a retired model its own maker still lists, a deprecated one too, and none that only a reseller has", () => {
        const makerLists = {
            google: {
                models: {
                    "gemini-2.5-flash": { cost: { cache_read: 0.03, input: 0.3, output: 2.5 }, limit: { context: 1_048_576 }, status: "deprecated" },
                    "gemini-3-flash-preview": { limit: { context: 1_048_576 } },
                },
            },
            openai: { models: {} },
            reseller: { models: { o3: { limit: { context: 200_000 } }, "openai/o3": { limit: { context: 200_000 } } } },
        };
        const catalog = catalogFrom(fixture, makerLists, now);
        const added = catalog.models.filter(({ id }) => !id.startsWith("vendor/") && !["anthropic/claude-sonnet-4", "openai/gpt-4.1"].includes(id));

        expect(added).toEqual([
            {
                context_window: 1_048_576,
                id: "google/gemini-2.5-flash",
                modelApiId: "google/gemini-2.5-flash",
                name: "Gemini 2.5 Flash",
                pricing: { cached_input_per_million: 0.03, input_per_million: 0.3, output_per_million: 2.5 },
                provider: "google",
            },
        ]);
        expect(problemsOf(catalog)).toEqual([]);
    });

    it("refuses an answer that is not a model list or lists nothing usable", () => {
        expect(() => catalogFrom({ error: "nope" }, {}, now)).toThrow("not a GET /v1/models response");
        expect(() => catalogFrom({ data: [{ context_window: 4000, id: "a", mode: "image" }] }, {}, now)).toThrow("no enabled text model");
    });
});

describe("snapshot", () => {
    it("writes the catalog from the gateway's answer, asking for text models only", async () => {
        const out = outFile();
        const asked: string[] = [];
        const fetchImpl: typeof fetch = async (input) => {
            asked.push(String(input));

            return Response.json(asked.length === 1 ? fixture : {});
        };
        const catalog = await snapshot({ fetchImpl, now, out, url: "https://gateway.example/" });

        expect(asked).toEqual(["https://gateway.example/v1/models?mode=text&enabled=true", "https://models.dev/api.json"]);
        expect(JSON.parse(readFileSync(out, "utf8"))).toEqual(catalog);
        expect(readFileSync(out, "utf8").endsWith("}\n")).toBe(true);
    });

    it("writes nothing when the gateway fails or answers with something else", async () => {
        const out = outFile();

        await expect(snapshot({ fetchImpl: answering({}, 502), now, out, url: "https://g.example" })).rejects.toThrow("answered 502");
        await expect(snapshot({ fetchImpl: answering({ data: [] }), now, out, url: "https://g.example" })).rejects.toThrow("no enabled text model");
        expect(() => readFileSync(out, "utf8")).toThrow();
    });

    it("needs the gateway named: there is no address built in", async () => {
        await expect(snapshotCommand([], {}, () => {})).rejects.toThrow("name the gateway");
    });
});

describe("the catalog as checked in", () => {
    it("has the shape the agent reads, and a seed says so and sets no price", () => {
        const catalog = readCatalog() as { models: { pricing?: unknown }[]; note?: string; seed?: true };

        expect(CATALOG_PATH.endsWith(path.join("packages", "device-core", "model-catalog.json"))).toBe(true);
        expect(problemsOf(catalog)).toEqual([]);

        if (catalog.seed === true) {
            expect(catalog.note).toContain("SEED");
            expect(catalog.models.every((model) => model.pricing === undefined)).toBe(true);
        }
    });

    it("is refused by the check when it is not a catalog", () => {
        expect(problemsOf({ models: [], schema: 2 })).toEqual(expect.arrayContaining(["schema is not 1", "there are no models"]));
        expect(problemsOf({ generatedAt: "2026-12-22", models: [{ context_window: 5, id: "a" }, { context_window: 2000, id: "a" }], schema: 1 })).toEqual(
            expect.arrayContaining(["a: context_window is not a window", "a: listed twice"]),
        );
        expect(problemsOf({ generatedAt: "2026-12-22", models: [{ context_window: 2000, id: "a", pricing: { input_per_million: 1 } }], schema: 1 })).toEqual([
            expect.stringContaining("pricing needs both"),
        ]);

        const withCacheWrite = (price: number): unknown => {
            const pricing = { cache_write_per_million: price, input_per_million: 1, output_per_million: 2 };

            return { generatedAt: "2026-12-22", models: [{ context_window: 2000, id: "a", pricing }], schema: 1 };
        };

        expect(problemsOf(withCacheWrite(-1))).toEqual([expect.stringContaining("cache_write_per_million")]);
        expect(problemsOf(withCacheWrite(0))).toEqual([]);
    });
});
