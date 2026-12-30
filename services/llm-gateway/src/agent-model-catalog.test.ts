/**
 * The agent's model catalog (`packages/device-core/model-catalog.json`) is a snapshot of the list this gateway serves, plus the retired
 * models their makers still sell. Every other id in it must be one the gateway lists and enables: a model that leaves the registry needs a
 * new snapshot (`pnpm --filter @neore/desktop catalog:snapshot`). Its windows and prices come from models.dev and are not compared here.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isRetiredModelId } from "@neore/ai/models";
import { describe, expect, it } from "vitest";

import { GATEWAY_MODEL_CATALOG } from "./models.js";

// `import.meta.url` is a string, so `fileURLToPath` takes it as it is: this project types `URL` from the Workers lib, not Node's.
const catalogPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../packages/device-core/model-catalog.json");
const file = JSON.parse(readFileSync(catalogPath, "utf8")) as { models: { id: string; modelApiId: string; provider: string }[] };

describe("the agent's model catalog", () => {
    it("lists only models the gateway lists and enables, on the provider the gateway names, beside the retired ones", () => {
        const current = file.models.filter(({ id }) => !isRetiredModelId(id));

        for (const model of current) {
            const listed = GATEWAY_MODEL_CATALOG.find((entry) => entry.id === model.id);

            expect(listed, `${model.id} is not in the gateway's catalog`).toBeDefined();
            expect(listed?.enabled, `${model.id} is not enabled`).toBe(true);
            expect(listed?.mode).toBe("text");
            expect(listed?.provider).toBe(model.provider);
            expect(listed?.modelApiId).toBe(model.modelApiId);
        }
    });
});
