/**
 * A check that gates access or a write reads who may do it from the primary.
 *
 * Membership, grants and organization policies are `.global()` D1 tables. A replica read can still show a member an admin just removed or
 * a lock just set, so the check passes for a person it should refuse. Inside a function that names itself a check (`assert…`, `authorize…`,
 * `hold…`, `can…`, `require…`, `…Scope`, `…Access`, `…Permission`), a read of one of these tables carries `consistency`.
 *
 * The table list is narrow on purpose, so it ships with no exceptions; add a table when its reads are all in checks.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

const LUNORA = join(import.meta.dirname, "..");
const TABLES = new Set(["botOwners", "member", "organizationMembers", "organizationPolicies", "organizationSecurity", "team", "teamMember", "threadAccess"]);
const CHECK_NAME = /^(?:assert|authorize|can|hold|require)|(?:Scope|Access|Permission)$/u;
const READS = /^find(?:First|Many)$/u;
const DATABASE = /(?:^|\.)db$/u;
const SOURCE = /\.ts$/u;
const NOT_SOURCE = /\.(?:test|d)\.ts$/u;

const sourceFiles = (directory: string): string[] =>
    readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const path = join(directory, entry.name);

        if (entry.isDirectory()) {
            return entry.name === "_generated" || entry.name === "node_modules" ? [] : sourceFiles(path);
        }

        return SOURCE.test(entry.name) && !NOT_SOURCE.test(entry.name) ? [path] : [];
    });

/**
 * The name a function-like node is bound to: `function f() {}`, `const f = () => {}`, a method `{ f() {} }` or `class { f() {} }`, and a
 * function-valued property `{ f: () => {} }` or `class { f = () => {} }`.
 */
const callableName = (node: ts.Node): string | undefined => {
    const bound =
        ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node)
            ? node.initializer !== undefined && ts.isFunctionLike(node.initializer)
            : ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node);

    if (!bound || !("name" in node)) {
        return undefined;
    }

    const name = node.name as ts.Node | undefined;

    return name !== undefined && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? name.text : undefined;
};

/** Reads of {@link TABLES} in a check that name no `consistency`, as `file:line table in function`. */
const readsWithoutConsistency = (file: string, code: string): string[] => {
    const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
    const offenders: string[] = [];
    const enclosing: string[] = [];

    const visit = (node: ts.Node): void => {
        const name = callableName(node);

        if (name !== undefined) {
            enclosing.push(name);
        }

        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && READS.test(node.expression.name.text)) {
            const table = node.expression.expression;
            const check = enclosing.at(-1);

            if (
                check !== undefined &&
                CHECK_NAME.test(check) &&
                ts.isPropertyAccessExpression(table) &&
                TABLES.has(table.name.text) &&
                DATABASE.test(table.expression.getText())
            ) {
                const [argument] = node.arguments;

                if (
                    argument === undefined ||
                    !ts.isObjectLiteralExpression(argument) ||
                    argument.properties.every((property) => property.name?.getText() !== "consistency")
                ) {
                    offenders.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${table.name.text} in ${check}`);
                }
            }
        }

        ts.forEachChild(node, visit);

        if (name !== undefined) {
            enclosing.pop();
        }
    };

    visit(source);

    return offenders;
};

/** The first test parses every file under `lunora/`, which takes seconds on a loaded machine. */
const SCAN_TIMEOUT_MS = 60_000;

describe("an access check's reads of membership, grants and policies", { timeout: SCAN_TIMEOUT_MS }, () => {
    it("name their consistency", () => {
        const offenders = sourceFiles(LUNORA).flatMap((path) =>
            readsWithoutConsistency(relative(LUNORA, path).split(sep).join("/"), readFileSync(path, "utf8")),
        );

        expect(offenders, 'read from the primary: `consistency: "primary"`').toStrictEqual([]);
    });

    it("sees a read in a check, a primary read and a read outside a check", () => {
        const bad = "const assertCanEdit = async (ctx) => { await ctx.db.member.findFirst({ where: { userId } }); };";
        const primary = 'const assertCanEdit = async (ctx) => { await ctx.db.member.findFirst({ consistency: "primary", where: { userId } }); };';
        const outside = "const listMembers = async (ctx) => { await ctx.db.member.findMany({ where: { userId } }); };";

        expect(readsWithoutConsistency("x.ts", bad)).toStrictEqual(["x.ts:1 member in assertCanEdit"]);
        expect(readsWithoutConsistency("x.ts", primary)).toStrictEqual([]);
        expect(readsWithoutConsistency("x.ts", outside)).toStrictEqual([]);
    });

    it.each([
        ["a function declaration", "async function assertCanEdit(ctx) { await ctx.db.member.findFirst({}); }"],
        ["a named method", "const checks = { async assertCanEdit(ctx) { await ctx.db.member.findFirst({}); } };"],
        ["a function-valued property", "const checks = { assertCanEdit: async (ctx) => { await ctx.db.member.findFirst({}); } };"],
        ["a function expression property", "const checks = { assertCanEdit: async function (ctx) { await ctx.db.member.findFirst({}); } };"],
        ["a class method", "class Checks { async assertCanEdit(ctx) { await ctx.db.member.findFirst({}); } }"],
        ["a class field arrow", "class Checks { assertCanEdit = async (ctx) => { await ctx.db.member.findFirst({}); }; }"],
    ])("sees an unqualified read in %s", (_name, code) => {
        expect(readsWithoutConsistency("x.ts", code)).toHaveLength(1);
    });

    it("lets a primary read through in a named method and a function-valued property", () => {
        const method = 'const checks = { async assertCanEdit(ctx) { await ctx.db.member.findFirst({ consistency: "primary" }); } };';
        const property = 'const checks = { assertCanEdit: async (ctx) => { await ctx.db.member.findFirst({ consistency: "primary" }); } };';

        expect(readsWithoutConsistency("x.ts", method)).toStrictEqual([]);
        expect(readsWithoutConsistency("x.ts", property)).toStrictEqual([]);
    });
});
