/**
 * The agent's model catalog (`packages/device-core/model-catalog.json`) is a hand-written seed until `catalog:snapshot` replaces it with
 * the list this gateway serves. While it is the seed, every id in it must be one the gateway lists and enables, and every window must be the
 * one this package's own table gives (`models.ts`), so the seed cannot drift from the gateway it stands in for. A real snapshot takes its
 * windows from models.dev, and this check no longer applies to it.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { GATEWAY_MODEL_CATALOG, GATEWAY_MODELS } from "./models.js";

interface SeedModel {
    context_window: number;
    id: string;
    modelApiId: string;
    provider: string;
}

// `import.meta.url` is a string, so `fileURLToPath` takes it as it is: this project types `URL` from the Workers lib, not Node's.
const catalogPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../packages/device-core/model-catalog.json");
const file = JSON.parse(readFileSync(catalogPath, "utf8")) as {
    models: SeedModel[];
    seed?: true;
};

/** The model's name without its provider: `google/gemini-2.5-pro` and the routing table's `gemini-2.5-pro` are one model. */
const bare = (id: string): string => id.slice(id.lastIndexOf("/") + 1);

describe.skipIf(file.seed !== true)("the seed of the agent's model catalog", () => {
    it("lists only models the gateway lists and enables, on the provider the gateway names", () => {
        for (const model of file.models) {
            const listed = GATEWAY_MODEL_CATALOG.find((entry) => entry.id === model.id);

            expect(listed, `${model.id} is not in the gateway's catalog`).toBeDefined();
            expect(listed?.enabled, `${model.id} is not enabled`).toBe(true);
            expect(listed?.mode).toBe("text");
            expect(listed?.provider).toBe(model.provider);
            expect(listed?.modelApiId).toBe(model.modelApiId);
        }
    });

    it("states the window the gateway's own table gives each of them", () => {
        for (const model of file.models) {
            // The routing candidates come first in the table, and carry the windows that were looked up; the rest carry a placeholder.
            const candidate = GATEWAY_MODELS.find((entry) => bare(entry.modelApiId) === bare(model.modelApiId));

            expect(candidate, `${model.id} is not in the gateway's table`).toBeDefined();
            expect(model.context_window, model.id).toBe(candidate?.contextWindow);
        }
    });
});
