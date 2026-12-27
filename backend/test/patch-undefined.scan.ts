/**
 * The type check behind `patch-undefined.guard.test.ts`, which says what it finds and why: a program of its own, because the coverage of a
 * test run also counts every line of the TypeScript compiler in its process, which makes it four times as slow. Prints the findings as JSON.
 */
import path from "node:path";

import ts from "typescript";

const BACKEND_ROOT = path.resolve(import.meta.dirname, "..");
const BRAND = "__undefinedStripped";

/** `replace` runs the same undefined check as `patch`. */
const PATCHING_METHODS: ReadonlySet<string> = new Set(["patch", "replace"]);

/** A receiver named `db` or ending in `.db` — `ctx.db`, `context.db`. */
const DB_RECEIVER_RE = /\bdb$/u;

const includesUndefined = (type: ts.Type): boolean => {
    const undefinedLike = ts.TypeFlags.Undefined | ts.TypeFlags.Void;

    if (type.flags & undefinedLike) {
        return true;
    }

    return type.isUnion() && type.types.some((member) => (member.flags & undefinedLike) !== 0);
};

const findUnsafePatches = (): string[] => {
    const configPath = path.join(BACKEND_ROOT, "tsconfig.json");
    const config = ts.readConfigFile(configPath, (file) => ts.sys.readFile(file));
    const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, BACKEND_ROOT);
    // Only the lunora sources the scan reads are type-checked: the program over the whole backend project took most of the time, and the
    // scan's own file filter below skips every other file anyway.
    const lunoraFiles = parsed.fileNames.filter(
        (file) => file.includes("/lunora/") && !file.includes("/_generated/") && !file.endsWith(".test.ts") && !file.endsWith(".d.ts"),
    );
    const program = ts.createProgram(lunoraFiles, parsed.options);
    const checker = program.getTypeChecker();
    const findings: string[] = [];

    for (const sourceFile of program.getSourceFiles()) {
        const file = sourceFile.fileName;

        if (!file.includes("/lunora/") || file.includes("/_generated/") || file.endsWith(".test.ts") || file.endsWith(".d.ts")) {
            continue;
        }

        const visit = (node: ts.Node): void => {
            if (
                ts.isCallExpression(node) &&
                ts.isPropertyAccessExpression(node.expression) &&
                PATCHING_METHODS.has(node.expression.name.text) &&
                DB_RECEIVER_RE.test(node.expression.expression.getText(sourceFile)) &&
                node.arguments.length >= 3
            ) {
                // `(table, id, values)`.
                const argument = node.arguments[2]!;
                const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
                const where = `${path.relative(BACKEND_ROOT, file)}:${String(line + 1)}`;

                const checkObjectType = (spreadType: ts.Type, label: string): void => {
                    // A spread of `undefined`, `false` or `""` contributes nothing
                    // (`...(cond && { x })`, `...maybeDoc`): only its object members carry fields.
                    const members = spreadType.isUnion() ? spreadType.types : [spreadType];

                    for (const type of members) {
                        if (type.flags & ts.TypeFlags.Any) {
                            return;
                        }

                        if (!(type.flags & ts.TypeFlags.Object) || type.getProperty(BRAND)) {
                            continue;
                        }

                        for (const property of type.getProperties()) {
                            const optional = (property.flags & ts.SymbolFlags.Optional) !== 0;

                            if (optional || includesUndefined(checker.getTypeOfSymbolAtLocation(property, argument))) {
                                findings.push(`${where} ${label}.${property.name}`);
                            }
                        }
                    }
                };

                if (ts.isObjectLiteralExpression(argument)) {
                    for (const property of argument.properties) {
                        if (ts.isSpreadAssignment(property)) {
                            checkObjectType(checker.getTypeAtLocation(property.expression), `...${property.expression.getText(sourceFile)}`);
                        } else if (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) {
                            const value = ts.isPropertyAssignment(property) ? property.initializer : property.name;

                            const valueType = checker.getTypeAtLocation(value);

                            // `any` hides `undefined` — typically a `v.any()` argument, which can arrive without a value.
                            if (includesUndefined(valueType) || valueType.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) {
                                findings.push(`${where} ${property.name.getText(sourceFile)}`);
                            }
                        }
                    }
                } else {
                    checkObjectType(checker.getTypeAtLocation(argument), argument.getText(sourceFile));
                }
            }

            ts.forEachChild(node, visit);
        };

        visit(sourceFile);
    }

    return findings;
};

process.stdout.write(JSON.stringify(findUnsafePatches()));
