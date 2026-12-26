/**
 * Every table of `schema.ts` is erased with the account, erased with its chat, or on record as kept, and says where.
 *
 * A feature that adds a table writes its rows and rarely touches the deletion code, so a deleted account or chat leaves the new rows
 * behind: goals, ciphertext, routes to a device that is gone. The table list comes from the schema and the covered side from the source
 * (which functions delete which tables), so nothing here is a second list that can fall behind. What is left over is written down below,
 * with the reason, in one of two kinds of list; a new table lands in none of them and fails here:
 * - `KEPT` / `THREAD_KEPT`: not deleted by an account erasure (or by the chat's deletion), and why.
 * - `PENDING`: a known gap nobody has decided yet. Not an exemption: it fails once the table is covered, so the entry gets removed.
 */
import { lunoraTest } from "@lunora/testing";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import { deleteShardRoutesOf } from "../lib/shard-routes";
import schema from "../schema";

/*
 * What the tests read off the source: which `schema.ts` tables each function deletes, and which functions it calls.
 *
 * A function "deletes" a table when it calls `delete…("<table>", …)` or `db.<table>.delete…(…)`. A patch does not count: most only move
 * a row's status. A table whose rows an erasure strips of the person and keeps is listed below, with where that happens.
 * A job named by reference (`internal.chat.snapshots.endThreadSnapshots`)
 * counts as a call. Calls are matched by the callee's last name, so the call graph is over-approximate: two functions of one name are
 * one node. That can hide a gap, never invent one.
 */
const TEST_OR_DECLARATION = /\.(?:test|d)\.ts$/u;
const INTERNAL_REFERENCE = /^internal\./u;
const SHARD_ROUTE_KIND = /export type ShardRouteKind =([^;]+);/u;
const QUOTED_WORD = /"([\w-]+)"/gu;
const LUNORA = join(dirname(fileURLToPath(import.meta.url)), "..");

interface FunctionInfo {
    calls: ReadonlySet<string>;
    deletes: ReadonlySet<string>;
    file: string;
    name: string;
}

/** Every table of `schema.ts` with its column names. */
const schemaColumns = (): Record<string, string[]> => {
    const tables = schema.tables as Record<string, { shape: Record<string, unknown> }>;

    return Object.fromEntries(Object.entries(tables).map(([name, table]) => [name, Object.keys(table.shape)]));
};

const sourceFiles = (directory: string): string[] =>
    readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const path = join(directory, entry.name);

        if (entry.isDirectory()) {
            return entry.name === "_generated" || entry.name === "node_modules" ? [] : sourceFiles(path);
        }

        return entry.name.endsWith(".ts") && !TEST_OR_DECLARATION.test(entry.name) ? [path] : [];
    });

/** Paths relative to `lunora/`, with `/` separators. */
const lunoraFiles = (): string[] =>
    sourceFiles(LUNORA)
        .map((path) => relative(LUNORA, path).split(sep).join("/"))
        .toSorted((a, b) => a.localeCompare(b));

const DELETING = /^delete(?:Many)?$/u;

const calleeName = (node: ts.CallExpression): string | undefined => {
    const { expression } = node;

    if (ts.isIdentifier(expression)) {
        return expression.text;
    }

    return ts.isPropertyAccessExpression(expression) ? expression.name.text : undefined;
};

/** The table a delete or patch call writes: its first argument as a literal, or the `<table>` of `db.<table>.delete(…)`. */
const tableOfWrite = (node: ts.CallExpression, tables: ReadonlySet<string>): string | undefined => {
    const [first] = node.arguments;

    if (first !== undefined && ts.isStringLiteralLike(first) && tables.has(first.text)) {
        return first.text;
    }

    const { expression } = node;

    if (ts.isPropertyAccessExpression(expression) && ts.isPropertyAccessExpression(expression.expression) && tables.has(expression.expression.name.text)) {
        return expression.expression.name.text;
    }

    return undefined;
};

const parsed = new Map<string, FunctionInfo[]>();

/** The named functions of one file (declarations and `const x = …` initialisers), each with the tables it deletes and the names it calls. */
const functionsOf = (file: string): FunctionInfo[] => {
    const cached = parsed.get(file);

    if (cached) {
        return cached;
    }

    const tables = new Set(Object.keys(schemaColumns()));
    const source = ts.createSourceFile(file, readFileSync(join(LUNORA, file), "utf8"), ts.ScriptTarget.Latest, true);
    const found: FunctionInfo[] = [];

    const describeFunction = (name: string, body: ts.Node): void => {
        const calls = new Set<string>();
        const deletes = new Set<string>();

        const walk = (node: ts.Node): void => {
            if (ts.isCallExpression(node)) {
                const callee = calleeName(node);

                if (callee !== undefined) {
                    calls.add(callee);

                    if (DELETING.test(callee) || callee.startsWith("delete")) {
                        const table = tableOfWrite(node, tables);

                        if (table !== undefined) {
                            deletes.add(table);
                        }
                    }
                }
            }

            // A job named by reference, `runAfter(0, internal.chat.snapshots.endThreadSnapshots, …)`, is a call the scheduler makes.
            if (ts.isPropertyAccessExpression(node) && INTERNAL_REFERENCE.test(node.getText())) {
                calls.add(node.name.text);
            }

            ts.forEachChild(node, walk);
        };

        walk(body);
        found.push({ calls, deletes, file, name });
    };

    const visit = (node: ts.Node): void => {
        if (ts.isFunctionDeclaration(node) && node.name !== undefined) {
            describeFunction(node.name.text, node);
        } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
            describeFunction(node.name.text, node.initializer);
        }

        ts.forEachChild(node, visit);
    };

    visit(source);
    parsed.set(file, found);

    return found;
};

/** Every function of `files`, by name. */
const functionIndex = (files: ReadonlyArray<string>): Map<string, FunctionInfo[]> => {
    const index = new Map<string, FunctionInfo[]>();

    for (const file of files) {
        for (const info of functionsOf(file)) {
            index.set(info.name, [...(index.get(info.name) ?? []), info]);
        }
    }

    return index;
};

/** The tables deleted by `roots` and everything they call, by function name: table → the function that deletes it. */
const tablesDeletedFrom = (index: ReadonlyMap<string, FunctionInfo[]>, roots: ReadonlyArray<string>): Map<string, string> => {
    const seen = new Set<string>();
    const queue = [...roots];
    const deleted = new Map<string, string>();

    while (queue.length > 0) {
        const name = queue.shift() as string;

        if (seen.has(name)) {
            continue;
        }

        seen.add(name);

        const functions = index.get(name) ?? [];

        for (const info of functions) {
            const tables = [...info.deletes];

            for (const table of tables) {
                deleted.set(table, deleted.get(table) ?? `${info.file}#${info.name}`);
            }

            queue.push(...[...info.calls].filter((call) => index.has(call) && !seen.has(call)));
        }
    }

    return deleted;
};

/** Each describe below parses every file under `lunora/`, which takes seconds on a loaded machine. */
const SCAN_TIMEOUT_MS = 60_000;

const byName = (a: string, b: string): number => a.localeCompare(b);

const files = lunoraFiles();

/** Where account erasure lives: each module's `gdpr.ts`, the `gdpr/` folder, and the files its steps call into. */
const ERASURE_FILES = files.filter(
    (file) =>
        file.endsWith("/gdpr.ts") ||
        file.startsWith("gdpr/") ||
        file === "agent/users.ts" ||
        file === "auth/organization-policy-erase.ts" ||
        file === "organization-security/erase.ts",
);

/** Roots of a chat's deletion: every path that removes one ends in these (`agent/threads.ts`). */
const THREAD_DELETE_ROOTS = ["deleteAllForThreadIdAsync", "deletePageForThreadIdHandler"];

/** Not deleted by an account erasure on purpose: no person in it, or deleted on its own clock or with the row that owns it. */
const ACCOUNT_KEPT: Record<string, string> = {
    billingErasures: "the marker that a billing reference was erased; it keeps the reference id and no person's data (`schema.ts`)",
    changelogCache: "a cache of the public changelog",
    cleanupConfigs: "admin settings",
    cleanupLogs: "admin run counts",
    connectorDefinitions: "the catalogue of connector kinds",
    cronRuns: "the cron's own slot record",
    embeddings_128: "vector rows, deleted with the message, memory or thread that owns them (`deleteVectorRow`)",
    embeddings_256: "vector rows, deleted with the message, memory or thread that owns them (`deleteVectorRow`)",
    embeddings_512: "vector rows, deleted with the message, memory or thread that owns them (`deleteVectorRow`)",
    embeddings_768: "vector rows, deleted with the message, memory or thread that owns them (`deleteVectorRow`)",
    embeddings_1408: "vector rows, deleted with the message, memory or thread that owns them (`deleteVectorRow`)",
    embeddings_1536: "vector rows, deleted with the message, memory or thread that owns them (`deleteVectorRow`)",
    embeddings_1024: "vector rows, deleted with the message, memory or thread that owns them (`deleteVectorRow`)",
    gdprAuditLog: "the record that the erasure happened: its details are cut to the listed keys (`gdpr/steps/residual-deletion-steps.ts#minimiseUserRecords`)",
    gdprRequests:
        "the record that the erasure happened: address, error text and file are removed (`gdpr/steps/residual-deletion-steps.ts#minimiseUserRecords`)",
    jwks: "the server's signing keys",
    organizationAuditEvents: "the organization's own log: the person's id is replaced by a marker (`organization-security/audit-gdpr.ts#anonymiseAuditEvents`)",
    payment_events: "the payment provider's event ids, kept to refuse a replay",
    playgroundApiKeys: "a name list of the shared playground's keys",
    rateLimit: "the auth rate limiter's counters, swept on expiry (`auth/rate-limit-sweep.ts`)",
};

/** Known gaps: not decided yet. Remove the entry when the table is covered. */
const ACCOUNT_PENDING: Record<string, string> = {
    auditLog: "the admin audit log keeps the target's e-mail and the admin's address after an erasure, and has no retention",
    organization: "the account's member row is removed, but an organization it was the only member of stays, with its name and settings",
    team: "an organization's team: removed with the team (`auth/team.ts`), not with an account",
    teamSettings: "a team's model list: no delete anywhere, not even when the team is deleted (`auth/team.ts`)",
    verification: "better-auth's one-time tokens: no index by person, expire on their own, never swept",
};

/** Every table deleted by a function of the erasure files, or by anything such a function calls. */
const deletedByAccountErasure = (): Set<string> => {
    const roots = ERASURE_FILES.flatMap((file) => functionsOf(file).map((info) => info.name));

    return new Set(tablesDeletedFrom(functionIndex(files), roots).keys());
};

describe("account erasure covers every table", { timeout: SCAN_TIMEOUT_MS }, () => {
    const columns = schemaColumns();
    const tables = Object.keys(columns).toSorted(byName);

    it("reads a schema and an erasure scope worth checking", () => {
        expect(tables.length).toBeGreaterThan(150);
        expect(ERASURE_FILES.length).toBeGreaterThan(30);
        expect(deletedByAccountErasure().size).toBeGreaterThan(120);
    });

    it("lists no table that is gone from the schema or already erased", () => {
        const covered = deletedByAccountErasure();
        const stale = [
            ...Object.keys(ACCOUNT_KEPT).filter((table) => covered.has(table) || !(table in columns)),
            ...Object.keys(ACCOUNT_PENDING).filter((table) => covered.has(table) || !(table in columns)),
        ];

        expect(stale, "tables in a list below that the schema no longer has, or that the erasure files now delete: remove the entry").toStrictEqual([]);
    });

    it("erases, or records why not, each table", () => {
        const covered = deletedByAccountErasure();
        const known = new Set([...Object.keys(ACCOUNT_KEPT), ...Object.keys(ACCOUNT_PENDING)]);

        expect(
            tables.filter((table) => !covered.has(table) && !known.has(table)),
            "table(s) that no account erasure function deletes: erase them in the module's gdpr.ts (and call it from the deletion workflow), or list them above",
        ).toStrictEqual([]);
    });
});

/** Tables keyed by a chat that the chat's own deletion leaves in place, and why. */
const THREAD_KEPT: Record<string, string> = {
    embeddings_128: "a vector row is deleted with the message, thread or memory that owns it (`deleteVectorRow`), not by its thread key",
    embeddings_256: "a vector row is deleted with the message, thread or memory that owns it (`deleteVectorRow`), not by its thread key",
    embeddings_512: "a vector row is deleted with the message, thread or memory that owns it (`deleteVectorRow`), not by its thread key",
    embeddings_768: "a vector row is deleted with the message, thread or memory that owns it (`deleteVectorRow`), not by its thread key",
    embeddings_1408: "a vector row is deleted with the message, thread or memory that owns it (`deleteVectorRow`), not by its thread key",
    embeddings_1536: "a vector row is deleted with the message, thread or memory that owns it (`deleteVectorRow`), not by its thread key",
    deviceCalls: "a call to a paired computer, swept a fixed time after it was made (`devices/internal.ts`)",
    embeddings_1024: "a vector row is deleted with the message, thread or memory that owns it (`deleteVectorRow`), not by its thread key",
    evalResults: "a result of an evaluation run, deleted with the run (`evals/functions.ts`)",
    nodeExecutions: "a step of a workflow's run: it belongs to the run and goes with the account that started it (`workflow/gdpr.ts`)",
    persistentStreams: "a reply's live stream, swept after it ended (`chat/streaming/persistent/purge.ts`)",
    pullRequestGuides: "the guide belongs to the pull request; the chat is only where it was written",
    taskRuns: "a run belongs to its task and is deleted with it (`tasks/functions.ts`)",
};

/** Keyed by a chat and kept after it is deleted until the account is erased: not decided whether the chat's deletion should take them. */
const THREAD_PENDING: Record<string, string> = {
    acpCheckpoints: "a coding agent's file checkpoints of the chat's turns",
    acpGatewayTokens: "a coding agent's sign-in tokens for the chat",
    acpHandoffWork: "a coding agent's hand-off state",
    acpSessions: "a coding agent's session for the chat: ended with it, and the row stays",
    browserSessions: "a cloud browser session of the chat, with the last address it had open",
    codingAgentRuns: "a coding agent's runs for the chat",
    knowledgeCollectionLinks: "the links from the chat to knowledge collections",
    sandboxSessions: "a sandbox the chat used: ended, and the row stays",
    skillInvocations: "the log of skills run in the chat",
    threadInvites: "the chat's invites: a pending one is only revoked, and the row keeps the invited person's e-mail address",
    usageBackfill: "usage rows being counted back for the chat",
};

describe("a deleted chat leaves no row of a table keyed by it", { timeout: SCAN_TIMEOUT_MS }, () => {
    const columns = schemaColumns();
    const index = functionIndex(files);
    const known = { ...THREAD_KEPT, ...THREAD_PENDING };

    it("reads a call graph worth checking", () => {
        expect(tablesDeletedFrom(index, THREAD_DELETE_ROOTS).size).toBeGreaterThan(20);
    });

    it("deletes, or records why not, each table with a threadId column", () => {
        const deleted = tablesDeletedFrom(index, THREAD_DELETE_ROOTS);
        const keyed = Object.keys(columns).filter((table) => columns[table]?.includes("threadId"));

        expect(keyed.length).toBeGreaterThan(40);
        expect(
            keyed.filter((table) => !deleted.has(table) && !(table in known)).toSorted(byName),
            "table(s) keyed by threadId that the chat deletion (`agent/threads.ts#deleteAllForThreadIdAsync`) does not delete: delete them there, or list them in THREAD_KEPT with the reason",
        ).toStrictEqual([]);
    });

    it("lists no table that the cascade now deletes, or the schema no longer has", () => {
        const deleted = tablesDeletedFrom(index, THREAD_DELETE_ROOTS);

        expect(
            Object.keys(known).filter((table) => deleted.has(table) || !columns[table]?.includes("threadId")),
            "remove the entry: the chat deletion now deletes it, or it has no threadId column",
        ).toStrictEqual([]);
    });
});

describe("a route to an account's shard goes with the account", () => {
    /** The kinds of `ShardRouteKind`, read from its declaration. */
    const kinds = (): string[] => {
        const source = readFileSync(join(LUNORA, "lib", "shard-routes.ts"), "utf8");
        const declaration = SHARD_ROUTE_KIND.exec(source)?.[1] ?? "";

        return [...declaration.matchAll(QUOTED_WORD)].map((match) => match[1] as string);
    };

    it("deletes a route of every kind, and only the account's", async () => {
        const harness = lunoraTest(schema as never);

        try {
            expect(kinds().length).toBeGreaterThan(5);

            const left = await harness.run(async (ctx: any) => {
                for (const kind of kinds()) {
                    await ctx.db.insert("shardRoutes", { createdAt: 1, key: `${kind}:x`, ownerId: "erased" });
                    await ctx.db.insert("shardRoutes", { createdAt: 1, key: `${kind}:y`, ownerId: "other" });
                }

                await deleteShardRoutesOf(ctx, "erased");

                const { page } = await ctx.db.shardRoutes.findMany({ limit: 100 });

                return page.map((row: { ownerId: string }) => row.ownerId);
            });

            expect(left).toStrictEqual(kinds().map(() => "other"));
        } finally {
            harness.close();
        }
    });
});
