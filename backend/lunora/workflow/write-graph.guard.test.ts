/**
 * A workflow's graph is saved by one function (`write-graph.ts`), so a tab can tell from the revision that something changed it. The files that
 * name the column are listed with what each does with it: a new file is a decision, and one that writes the graph goes through `writeGraph`.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { vProjectPatchFields } from "../agent/validators";

const LUNORA = join(dirname(fileURLToPath(import.meta.url)), "..");

const NAMES_COLUMN: Readonly<Record<string, string>> = {
    "agent/gdpr.ts": "an erasure empties the graph, and moves the revision",
    "agent/projects.ts": "a new project starts with a graph and no revs; the image count of every write",
    "agent/table-writes.ts": "the guarded write, called by `writeGraph` only",
    "agent/validators.ts": "the shape of the column's input",
    "lib/stored-url-fields.ts": "a comment",
    "projects/machine-location.ts": "hides the graph from an organization's members",
    "schema.ts": "the column",
    "workflow/fork.ts": "a copy is a new project: `createProject`",
    "workflow/functions.ts": "reads, and creates a workflow; the saves call `writeGraph`",
    "workflow/gallery.ts": "reads",
    "workflow/launch.ts": "reads",
    "workflow/write-graph.ts": "the save",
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
    it("is only the files that are listed", () => {
        const found = sourceFiles(LUNORA)
            .filter((file) => readFileSync(file, "utf8").includes("workflowContent"))
            .map((file) => relative(LUNORA, file).split(sep).join("/"))
            .toSorted((a, b) => a.localeCompare(b));

        expect(found).toEqual(Object.keys(NAMES_COLUMN).toSorted((a, b) => a.localeCompare(b)));
    });

    it("is not among what `updateProject` may patch", () => {
        expect(Object.keys(vProjectPatchFields)).not.toContain("workflowContent");
    });
});
