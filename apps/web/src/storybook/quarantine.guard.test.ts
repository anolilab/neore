import { readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * A `!test` tag drops a story from every Vitest project, and the runner has no per-id list, so any story could carry it.
 * This reads the story files Storybook indexes (`.storybook/main.ts#stories`) and allows it on two named stories only,
 * both tracked in #1189. Remove an entry here with the fix; a new one needs the owner's say-so (see `AGENTS.md`).
 */
const ALLOWED = new Set(["chat-sidebar.stories.tsx#Search", "documents.stories.tsx#PhoneTreePickClosesAndRestoresFocus"]);

// A negated tag takes that tag off the story; these two do not change what the test run covers.
const HARMLESS = new Set(["!autodocs", "!dev"]);

const ROOTS = [
    resolve(import.meta.dirname, ".."),
    resolve(import.meta.dirname, "../../../../packages/ui/src"),
    resolve(import.meta.dirname, "../../../../packages/chat-ui/src"),
];

const storyFiles = (directory: string): string[] =>
    readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const path = join(directory, entry.name);

        if (entry.isDirectory()) {
            return entry.name === "node_modules" ? [] : storyFiles(path);
        }

        return /\.stories\.tsx?$/.test(entry.name) ? [path] : [];
    });

/** `file#Story` for each story (or `file#meta`) whose `tags` array holds a tag that drops it from the test run. */
const droppedStories = (file: string, source: string): string[] => {
    const found: string[] = [];
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);

    const owner = (node: ts.Node): string => {
        for (let current: ts.Node | undefined = node; current; current = current.parent) {
            if (ts.isVariableDeclaration(current) && ts.isIdentifier(current.name) && ts.isVariableStatement(current.parent.parent)) {
                return current.parent.parent.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ? current.name.text : "meta";
            }
        }

        return "meta";
    };

    const visit = (node: ts.Node): void => {
        if (ts.isPropertyAssignment(node) && node.name.getText(tree).replaceAll(/["']/g, "") === "tags" && ts.isArrayLiteralExpression(node.initializer)) {
            const dropped = node.initializer.elements.some(
                (element) => ts.isStringLiteralLike(element) && element.text.startsWith("!") && !HARMLESS.has(element.text),
            );

            if (dropped) {
                found.push(`${basename(file)}#${owner(node)}`);
            }
        }

        ts.forEachChild(node, visit);
    };

    visit(tree);

    return found;
};

describe("Storybook quarantine", () => {
    it("drops only the allowed stories from the test run", () => {
        const dropped = ROOTS.flatMap((root) => storyFiles(root)).flatMap((file) => droppedStories(file, readFileSync(file, "utf8")));

        expect(dropped.filter((id) => !ALLOWED.has(id))).toEqual([]);
    });

    it("finds a dropped story in a file (the guard can fail)", () => {
        const source = 'export const Other = { tags: ["!test"] };\nexport const Fine = { tags: ["!dev"] };';

        expect(droppedStories("x.stories.tsx", source)).toEqual(["x.stories.tsx#Other"]);
    });
});
