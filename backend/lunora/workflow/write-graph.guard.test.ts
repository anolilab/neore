/**
 * A workflow's graph is saved by one function (`write-graph.ts`), so a tab can tell from the revision that something changed it. The files that
 * name the column are listed with what each does with it: a new file is a decision, and one that writes the graph goes through `writeGraph`.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { vProjectCreateFields, vProjectPatchFields } from "../agent/validators";

const LUNORA = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Each file that names the column: how many times, and what it does with it. A new mention, in a listed file too, is a decision. */
const NAMES_COLUMN: Readonly<Record<string, readonly [number, string]>> = {
    "agent/projects.ts": [
        7,
        "a new project starts with a graph and no revs, its files counted first and listed; a delete or an erasure empties the graph and the list, then releases what the list held",
    ],
    "agent/table-writes.ts": [2, "the guarded write, called by `writeGraph` and `emptyCountedGraph`"],
    "agent/validators.ts": [1, "the shape of the column's input"],
    "lib/stored-url-fields.ts": [1, "a comment"],
    "projects/machine-location.ts": [4, "hides the graph from an organization's members"],
    "schema.ts": [1, "the column"],
    "workflow/fork.ts": [8, "a copy is a new project: `createProject`"],
    "workflow/functions.ts": [11, "reads, and creates a workflow; the saves call `writeGraph`"],
    "workflow/gallery.ts": [7, "reads"],
    "workflow/launch.ts": [1, "reads"],
    "workflow/write-graph.ts": [2, "the save"],
};

const sourceFiles = (directory: string): string[] =>
    readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const path = join(directory, entry.name);

        if (entry.isDirectory()) {
            return entry.name === "_generated" || entry.name === "node_modules" ? [] : sourceFiles(path);
        }

        return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".d.ts") ? [path] : [];
    });

describe("who names the graph column", () => {
    it("is only the files that are listed, as often as listed", () => {
        const found = Object.fromEntries(
            sourceFiles(LUNORA)
                .map((file) => [relative(LUNORA, file).split(sep).join("/"), readFileSync(file, "utf8").split("workflowContent").length - 1] as const)
                .filter(([, count]) => count > 0)
                .toSorted(([a], [b]) => a.localeCompare(b)),
        );
        const listed = Object.fromEntries(Object.entries(NAMES_COLUMN).map(([file, [count]]) => [file, count]));

        expect(found, "A write of the graph goes through `writeGraph`; list the new mention with what it does").toEqual(listed);
    });

    it("is not among what `updateProject` may patch", () => {
        expect(Object.keys(vProjectPatchFields)).not.toContain("workflowContent");
    });

    it("keeps the list of counted files out of what a caller may send: it releases counts with no grant read", () => {
        for (const fields of [vProjectCreateFields, vProjectPatchFields]) {
            expect(Object.keys(fields)).not.toContain("workflowCountedFiles");
        }
    });
});
