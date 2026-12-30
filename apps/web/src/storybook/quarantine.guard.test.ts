// @vitest-environment node
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import storybookConfig from "../../.storybook/main";

/**
 * A `!test` tag drops a story from every Vitest project, and the runner has no per-id list, so any story could carry it.
 * This reads the story files Storybook indexes (`.storybook/main.ts#stories`) and allows it on one named story only,
 * tracked in #1189. Remove an entry here with the fix; a new one needs the owner's say-so (see `AGENTS.md`).
 * Each exported story is judged as the object it is, spreads of same-file objects included; a story spread in from another
 * file is not followed, so the file it comes from must be allowed or clean.
 */
const ALLOWED = new Set(["apps/web/src/storybook/pages/documents.stories.tsx#PhoneTreePickClosesAndRestoresFocus"]);

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");

/** A story's key is its repo-relative path and export name, so a same-named story in another folder is a different key. */
const keyOf = (file: string, name: string): string => `${relative(REPO_ROOT, resolve(REPO_ROOT, file)).split(sep).join("/")}#${name}`;

// A negated tag takes that tag off the story; these two do not change what the test run covers.
const HARMLESS = new Set(["!autodocs", "!dev"]);

const CONFIG_DIR = resolve(import.meta.dirname, "../../.storybook");

/**
 * The folders Storybook scans, from the `stories` globs of `.storybook/main.ts`, so a folder added there is scanned too.
 * Only `<folder>/**\/*.stories.@(ts|tsx)` globs are read; any other shape fails here instead of being skipped.
 */
const rootsOf = (globs: ReadonlyArray<unknown>, base: string): string[] =>
    globs.map((glob) => {
        const folder = typeof glob === "string" ? /^(.+?)\/\*\*\/\*\.stories\.@\(ts\|tsx\)$/.exec(glob)?.[1] : undefined;

        if (folder === undefined) {
            throw new Error(`Unreadable stories glob in .storybook/main.ts: ${JSON.stringify(glob)}. Teach rootsOf this shape.`);
        }

        return resolve(base, folder);
    });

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

    /** The initializer of the nearest declaration of `name` that is visible from `from`: a variable statement in an enclosing block or the file. */
    const declarationOf = (name: ts.Identifier): ts.VariableDeclaration | undefined => {
        for (let scope: ts.Node | undefined = name.parent; scope; scope = scope.parent) {
            if (ts.isBlock(scope) || ts.isSourceFile(scope) || ts.isModuleBlock(scope) || ts.isCaseClause(scope) || ts.isDefaultClause(scope)) {
                for (const statement of scope.statements) {
                    const match = ts.isVariableStatement(statement)
                        ? statement.declarationList.declarations.find((declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === name.text)
                        : undefined;

                    if (match) {
                        return match;
                    }
                }
            }
        }

        return undefined;
    };

    /** The tag strings an expression holds, looking through `as`, `satisfies`, `!`, parentheses, spreads and the constants it can see. */
    const tagsOf = (expression: ts.Expression, seen: ReadonlySet<ts.Node> = new Set()): string[] => {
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
            const target = declarationOf(expression);

            return target?.initializer && !seen.has(target) ? tagsOf(target.initializer, new Set([...seen, target])) : [];
        }

        if (ts.isArrayLiteralExpression(expression)) {
            return expression.elements.flatMap((element) => tagsOf(ts.isSpreadElement(element) ? element.expression : element, seen));
        }

        return [];
    };

    /** The name a property is known by: the parsed text of an identifier or string, never its source spelling (`t\u0061gs` is `tags`, `"ta'gs"` is not). */
    const nameOf = (name: ts.PropertyName): string | undefined =>
        ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name) ? name.text : undefined;

    /** The `tags` of what a same-file function returns, over every `return` outside nested functions. */
    const effectiveTagsOfCall = (callee: ts.Identifier, seen: ReadonlySet<ts.Node>): string[] | undefined => {
        const declared = declarationOf(callee)?.initializer;
        const factory =
            declared && (ts.isArrowFunction(declared) || ts.isFunctionExpression(declared))
                ? declared
                : tree.statements.find(
                      (statement): statement is ts.FunctionDeclaration => ts.isFunctionDeclaration(statement) && statement.name?.text === callee.text,
                  );

        if (!factory || seen.has(factory)) {
            return undefined;
        }

        const results: string[] = [];
        let seenReturn = false;
        const returned = (expression: ts.Expression): void => {
            // Mutual recursion with `effectiveTags`, which is declared after this.
            // eslint-disable-next-line @typescript-eslint/no-use-before-define
            const tags = effectiveTags(expression, new Set([...seen, factory]));

            if (tags) {
                seenReturn = true;
                results.push(...tags);
            }
        };
        const walk = (node: ts.Node): void => {
            if (ts.isReturnStatement(node) && node.expression) {
                returned(node.expression);
            }

            if (!ts.isFunctionLike(node)) {
                ts.forEachChild(node, walk);
            }
        };

        if (ts.isArrowFunction(factory) && !ts.isBlock(factory.body)) {
            returned(factory.body);
        } else if (factory.body) {
            ts.forEachChild(factory.body, walk);
        }

        return seenReturn ? results : undefined;
    };

    /**
     * The `tags` an object expression carries: its own `tags` property and those of anything it spreads, later ones replacing
     * earlier ones, as at runtime. `undefined` when the expression is not an object this file can see.
     */
    const effectiveTags = (expression: ts.Expression, seen: ReadonlySet<ts.Node> = new Set()): string[] | undefined => {
        if (
            ts.isAsExpression(expression) ||
            ts.isSatisfiesExpression(expression) ||
            ts.isParenthesizedExpression(expression) ||
            ts.isNonNullExpression(expression)
        ) {
            return effectiveTags(expression.expression, seen);
        }

        if (ts.isIdentifier(expression)) {
            const target = declarationOf(expression);

            return target?.initializer && !seen.has(target) ? effectiveTags(target.initializer, new Set([...seen, target])) : undefined;
        }

        // A story made by a same-file factory, `sideStory("left")`: judged by the objects the factory returns. A call to a
        // function from another file, or a method call, is out of scope: the guard cannot see what it returns.
        if (ts.isCallExpression(expression) && ts.isIdentifier(expression.expression)) {
            return effectiveTagsOfCall(expression.expression, seen);
        }

        if (!ts.isObjectLiteralExpression(expression)) {
            return undefined;
        }

        let tags: string[] | undefined;

        for (const property of expression.properties) {
            if (ts.isSpreadAssignment(property)) {
                tags = effectiveTags(property.expression, seen) ?? tags;
            } else if ((ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) && nameOf(property.name) === "tags") {
                tags = tagsOf(ts.isPropertyAssignment(property) ? property.initializer : property.name);
            }
        }

        return tags;
    };

    const drops = (expression: ts.Expression): boolean => (effectiveTags(expression) ?? []).some((tag) => tag.startsWith("!") && !HARMLESS.has(tag));

    // Each export is checked as the object it is, so a spread copy of a story carries (and is judged by) the tags it copies.
    for (const statement of tree.statements) {
        if (ts.isExportAssignment(statement) && drops(statement.expression)) {
            found.push(keyOf(file, "meta"));
        }

        if (ts.isVariableStatement(statement) && statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
            for (const declaration of statement.declarationList.declarations) {
                if (ts.isIdentifier(declaration.name) && declaration.initializer && drops(declaration.initializer)) {
                    found.push(keyOf(file, declaration.name.text));
                }
            }
        }

        // `export { Story }`, `export { Story as Other }` and `export { Story as default }` of a story declared above.
        if (ts.isExportDeclaration(statement) && !statement.moduleSpecifier && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
            for (const specifier of statement.exportClause.elements) {
                const exported = specifier.name.text === "default" ? "meta" : specifier.name.text;

                if (drops(specifier.propertyName ?? specifier.name)) {
                    found.push(keyOf(file, exported));
                }
            }
        }
    }

    return found;
};

describe("Storybook quarantine", () => {
    it("drops only the allowed stories from the test run", () => {
        const dropped = rootsOf(storybookConfig.stories as unknown[], CONFIG_DIR)
            .flatMap((root) => storyFiles(root))
            .flatMap((file) => droppedStories(file, readFileSync(file, "utf8")));

        expect(dropped.filter((id) => !ALLOWED.has(id))).toEqual([]);
        // An entry whose story no longer carries the tag is stale: remove it with the fix, or a later `!test` there passes.
        expect([...ALLOWED].filter((id) => !dropped.includes(id))).toEqual([]);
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

    it("does not let a same-named story in another folder inherit the exemption", () => {
        const source = 'export const PhoneTreePickClosesAndRestoresFocus = { tags: ["!test"] };';
        const elsewhere = droppedStories("apps/web/src/features/documents.stories.tsx", source);
        const allowed = droppedStories("apps/web/src/storybook/pages/documents.stories.tsx", source);

        expect(allowed).toEqual(["apps/web/src/storybook/pages/documents.stories.tsx#PhoneTreePickClosesAndRestoresFocus"]);
        expect(allowed.every((key) => ALLOWED.has(key))).toBe(true);
        expect(elsewhere).toEqual(["apps/web/src/features/documents.stories.tsx#PhoneTreePickClosesAndRestoresFocus"]);
        expect(elsewhere.some((key) => ALLOWED.has(key))).toBe(false);
    });

    it("does not let a same-named constant in an unrelated function change a story's tags", () => {
        const source = [
            'const LIST = ["!test"];',
            "export const Outer = { tags: LIST };",
            "function later() {",
            '    const LIST = ["autodocs"];',
            "    return { tags: LIST };",
            "}",
        ].join("\n");

        // Outer sees the file's LIST (dropped); the same name inside a function does not replace it.
        expect(droppedStories("x.stories.tsx", source)).toEqual(["x.stories.tsx#Outer"]);

        const reversed = [
            'const LIST = ["autodocs"];',
            "export const Safe = { tags: LIST };",
            "function f() {",
            '    const LIST = ["!test"];',
            "    return { tags: LIST };",
            "}",
        ].join("\n");

        // Safe sees the file's harmless LIST; the function's own `!test` LIST is not a story.
        expect(droppedStories("x.stories.tsx", reversed)).toEqual([]);
    });

    it("reads property names by their parsed text and ignores other fields' values", () => {
        const source = [
            'export const Described = { parameters: { docs: { description: "never use !test here" } }, args: { tag: "!test" }, tags: ["autodocs"] };',
            'export const Quoted = { tags: ["!test"], "ta\'gs": ["autodocs"] };',
            String.raw`export const Escaped = { t\u0061gs: ["!test"] };`,
            'export const Real = { "tags": ["!test"] };',
        ].join("\n");

        expect(droppedStories("x.stories.tsx", source)).toEqual(["x.stories.tsx#Quoted", "x.stories.tsx#Escaped", "x.stories.tsx#Real"]);
    });

    it("judges a spread copy of a story by the tags it carries", () => {
        const source = [
            'export const PhoneTreePickClosesAndRestoresFocus = { tags: ["!test"], args: {} };',
            "export const Copy = { ...PhoneTreePickClosesAndRestoresFocus, args: { a: 1 } };",
            "const base = { ...PhoneTreePickClosesAndRestoresFocus };",
            "export const Again = { ...base };",
            'export const Reset = { ...PhoneTreePickClosesAndRestoresFocus, tags: ["autodocs"] };',
            'export const Revived = { ...{ tags: ["autodocs"] }, ...PhoneTreePickClosesAndRestoresFocus };',
        ].join("\n");

        // Copy and Again carry PhoneTreePickClosesAndRestoresFocus's `!test` without writing it; Reset replaces it; the allow list names PhoneTreePickClosesAndRestoresFocus only.
        expect(droppedStories("apps/web/src/storybook/pages/documents.stories.tsx", source)).toEqual([
            "apps/web/src/storybook/pages/documents.stories.tsx#PhoneTreePickClosesAndRestoresFocus",
            "apps/web/src/storybook/pages/documents.stories.tsx#Copy",
            "apps/web/src/storybook/pages/documents.stories.tsx#Again",
            "apps/web/src/storybook/pages/documents.stories.tsx#Revived",
        ]);
        expect(ALLOWED.has("apps/web/src/storybook/pages/documents.stories.tsx#Copy")).toBe(false);
    });

    it("judges a story exported separately from its declaration", () => {
        const source = [
            'const Local = { tags: ["!test"] };',
            'const Safe = { tags: ["autodocs"] };',
            'const Meta = { tags: ["!test"] };',
            "export { Local, Safe, Local as Renamed, Meta as default };",
        ].join("\n");

        expect(droppedStories("x.stories.tsx", source)).toEqual(["x.stories.tsx#Local", "x.stories.tsx#Renamed", "x.stories.tsx#meta"]);
    });

    it("judges a story made by a same-file factory; a call it cannot see into is out of scope", () => {
        const source = [
            'const side = (name: string) => ({ tags: ["!test"], args: { name } });',
            'export const Made = side("left");',
            "function plain() {",
            '    return { tags: ["autodocs"] };',
            "}",
            "export const Fine = plain();",
            'export const Wrapped = (() => ({ tags: ["!test"] }))();',
            'export const Imported = fromElsewhere({ tags: ["!test"] });',
        ].join("\n");

        // Made is dropped. Wrapped (an immediately-invoked function) and Imported (a function from another file) are out of
        // scope: the guard follows only `name(...)` where `name` is declared in the same file.
        expect(droppedStories("x.stories.tsx", source)).toEqual(["x.stories.tsx#Made"]);
    });

    it("judges a reused meta by its tags", () => {
        const source = 'const meta = { tags: ["!test"] } satisfies object;\nexport default meta;\nexport const Plain = {};';

        expect(droppedStories("x.stories.tsx", source)).toEqual(["x.stories.tsx#meta"]);
    });

    it("scans a stories folder added to the config", () => {
        const base = mkdtempSync(join(tmpdir(), "stories-guard-"));

        try {
            mkdirSync(join(base, "new-area/src/deep"), { recursive: true });
            writeFileSync(join(base, "new-area/src/deep/x.stories.tsx"), 'export const Hidden = { tags: ["!test"] };');

            const roots = rootsOf(["../new-area/src/**/*.stories.@(ts|tsx)"], join(base, ".storybook"));
            const dropped = roots.flatMap((root) => storyFiles(root)).flatMap((file) => droppedStories(file, readFileSync(file, "utf8")));

            expect(dropped).toHaveLength(1);
            expect(dropped[0]).toMatch(/new-area\/src\/deep\/x\.stories\.tsx#Hidden$/);
        } finally {
            rmSync(base, { force: true, recursive: true });
        }
    });

    it("derives the folders from the config: the three required ones are in it and every one exists", () => {
        const roots = rootsOf(storybookConfig.stories as unknown[], CONFIG_DIR);
        const relativeRoots = roots.map((root) => relative(REPO_ROOT, root).split(sep).join("/"));

        // A folder added to the config is fine; one of these going missing would leave real stories unscanned.
        expect(relativeRoots).toEqual(expect.arrayContaining(["apps/web/src", "packages/ui/src", "packages/chat-ui/src"]));
        expect(roots.every((root) => statSync(root).isDirectory())).toBe(true);
    });

    it("refuses a stories glob it cannot read", () => {
        expect(() => rootsOf(["../src/*.stories.tsx"], CONFIG_DIR)).toThrow(/Unreadable stories glob/);
    });
});
