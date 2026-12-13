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

    // A `const` declared anywhere in the file, by name, so a tag list or tag can be written as a constant.
    const declarations = new Map<string, ts.Expression>();

    const collect = (node: ts.Node): void => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
            declarations.set(node.name.text, node.initializer);
        }

        ts.forEachChild(node, collect);
    };

    collect(tree);

    /** The tag strings an expression holds, looking through `as`, `satisfies`, `!`, parentheses, spreads and same-file constants. */
    const tagsOf = (expression: ts.Expression, seen: ReadonlySet<string> = new Set()): string[] => {
        if (
            ts.isAsExpression(expression) ||
            ts.isSatisfiesExpression(expression) ||
            ts.isParenthesizedExpression(expression) ||
            ts.isNonNullExpression(expression)
        ) {
            return tagsOf(expression.expression, seen);
        }

        if (ts.isStringLiteralLike(expression)) {
            return [expression.text];
        }

        if (ts.isIdentifier(expression)) {
            const target = declarations.get(expression.text);

            return target && !seen.has(expression.text) ? tagsOf(target, new Set([...seen, expression.text])) : [];
        }

        if (ts.isArrayLiteralExpression(expression)) {
            return expression.elements.flatMap((element) => tagsOf(ts.isSpreadElement(element) ? element.expression : element, seen));
        }

        return [];
    };

    const visit = (node: ts.Node): void => {
        const isTags = (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && node.name.getText(tree).replaceAll(/["']/g, "") === "tags";

        if (isTags) {
            const value = ts.isPropertyAssignment(node) ? node.initializer : node.name;

            if (tagsOf(value).some((tag) => tag.startsWith("!") && !HARMLESS.has(tag))) {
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

    it("finds a tag list written as a constant", () => {
        const source = 'const QUARANTINE = ["!test"];\nconst ALL = [...QUARANTINE];\nexport const A = { tags: QUARANTINE };\nexport const B = { tags: ALL };';

        expect(droppedStories("x.stories.tsx", source)).toEqual(["x.stories.tsx#A", "x.stories.tsx#B"]);
    });

    it("finds a tag written through a cast or a constant tag", () => {
        const source = [
            'const OFF = "!test";',
            'export const A = { tags: ["!test"] as const };',
            'export const B = { tags: ["!test"] satisfies string[] };',
            "export const C = { tags: [OFF] };",
            'const tags = ["!test"] as string[];',
            "export const D = { tags };",
        ].join("\n");

        expect(droppedStories("x.stories.tsx", source)).toEqual(["x.stories.tsx#A", "x.stories.tsx#B", "x.stories.tsx#C", "x.stories.tsx#D"]);
    });
});
