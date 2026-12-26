/**
 * A bundle file can hold private skill instructions and trigger prompts, so every procedure that takes one marks it
 * sensitive: the runtime keeps a marked argument out of its request log and out of its failure events.
 */
import { sensitiveArgumentNames } from "lunorash/values";
import { describe, expect, it } from "vitest";

// The registry is lazy: an entry carries only its metadata until its module is evaluated.
const { loadAllFunctions, LUNORA_FUNCTIONS } = await import("../_generated/functions");

const { failures } = await loadAllFunctions();

const PROCEDURES = [
    "plugins_install_action:previewPlugin",
    "plugins_install_action:installPlugin",
    "plugins_update:previewUpdate",
    "plugins_update:updatePlugin",
    "plugins_repair_resume:repairPlugin",
    "skills_bundle:previewBundle",
    "skills_bundle:importBundle",
];

describe("bundle file arguments", () => {
    it("marks `markdown` sensitive on every procedure that takes a file", async () => {
        expect(failures).toEqual([]);

        const unmarked = PROCEDURES.filter((path) => !sensitiveArgumentNames(LUNORA_FUNCTIONS[path]?.args ?? {}).has("markdown"));

        expect(unmarked).toEqual([]);
    });
});
