/**
 * Every table of `schema.ts` is erased with the account, erased with its chat and exported, or on record as kept or missing, with the reason.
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
const DB_RECEIVER = /(?:^|\.)db$/u;
const ERASURE_NAME = /erase|delete|remove|purge|drain|sweep|wipe|clear/iu;
const TEST_OR_DECLARATION = /\.(?:test|d)\.ts$/u;
const INTERNAL_REFERENCE = /^internal\./u;
const SHARD_ROUTE_KIND = /export type ShardRouteKind =([^;]+);/u;
const QUOTED_WORD = /"([\w-]+)"/gu;
const LUNORA = join(dirname(fileURLToPath(import.meta.url)), "..");

interface FunctionInfo {
    calls: ReadonlySet<string>;
    deletes: ReadonlySet<string>;
    file: string;
    /** Every table the function names: `"<table>"`, or `<table>` after `db.`. A read, a write or a delete. */
    mentions: ReadonlySet<string>;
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
        const mentions = new Set<string>();

        const walk = (node: ts.Node): void => {
            if (ts.isStringLiteralLike(node) && tables.has(node.text)) {
                mentions.add(node.text);
            }

            if (ts.isPropertyAccessExpression(node) && tables.has(node.name.text) && DB_RECEIVER.test(node.expression.getText())) {
                mentions.add(node.name.text);
            }

            if (ts.isCallExpression(node)) {
                const callee = calleeName(node);

                if (callee !== undefined) {
                    // Only a plain call is an edge: a method of that name (`x.id()`) is some other function.
                    if (ts.isIdentifier(node.expression)) {
                        calls.add(callee);
                    }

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
        found.push({ calls, deletes, file, mentions, name });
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
const tablesReachedFrom = (
    index: ReadonlyMap<string, FunctionInfo[]>,
    roots: ReadonlyArray<string>,
    kind: "deletes" | "mentions" = "deletes",
    skip: RegExp | undefined = undefined,
): Map<string, string> => {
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
            const tables = [...info[kind]];

            for (const table of tables) {
                deleted.set(table, deleted.get(table) ?? `${info.file}#${info.name}`);
            }

            queue.push(...[...info.calls].filter((call) => index.has(call) && !seen.has(call) && !skip?.test(call)));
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
    auditLog:
        "the record that an administrator acted: the entries stay, and the person's address and id are replaced as the target and as the administrator (`admin/gdpr.ts#anonymiseAuditLogOf`)",
    billingErasures: "the marker that a billing reference was erased; it keeps the reference id and no person's data (`schema.ts`)",
    changelogCache: "a cache of the public changelog",
    cleanupConfigs: "admin settings",
    cleanupLogs: "admin run counts",
    connectorDefinitions: "the catalogue of connector kinds",
    contractDeclarations:
        "a cancellation or withdrawal a person sent, kept as a received business letter for six calendar years (`billing/declarations.ts#sweepExpiredDeclarations`); it names no account",
    cronRuns: "the cron's own slot record",
    embeddings_128: "vector rows, deleted with the message, memory or thread that owns them (`deleteVectorRow`)",
    embeddings_256: "vector rows, deleted with the message, memory or thread that owns them (`deleteVectorRow`)",
    embeddings_512: "vector rows, deleted with the message, memory or thread that owns them (`deleteVectorRow`)",
    embeddings_768: "vector rows, deleted with the message, memory or thread that owns them (`deleteVectorRow`)",
    embeddings_1024: "vector rows, deleted with the message, memory or thread that owns them (`deleteVectorRow`)",
    embeddings_1408: "vector rows, deleted with the message, memory or thread that owns them (`deleteVectorRow`)",
    embeddings_1536: "vector rows, deleted with the message, memory or thread that owns them (`deleteVectorRow`)",
    gdprAuditLog: "the record that the erasure happened: its details are cut to the listed keys (`gdpr/steps/residual-deletion-steps.ts#minimiseUserRecords`)",
    gdprRequests:
        "the record that the erasure happened: address, language of the confirmation mail, error text and file are removed (`gdpr/steps/residual-deletion-steps.ts#minimiseUserRecords`)",
    jwks: "the server's signing keys",
    organizationAuditEvents: "the organization's own log: the person's id is replaced by a marker (`organization-security/audit-gdpr.ts#anonymiseAuditEvents`)",
    payment_events: "the payment provider's event ids, kept to refuse a replay",
    playgroundApiKeys: "a name list of the shared playground's keys",
    rateLimit: "the auth rate limiter's counters, swept on expiry (`auth/rate-limit-sweep.ts`)",
    signUpBootstrap: "the invite-only plugin's claim for a first sign-up: a fixed key and an expiry, no person in it, and unused here",
    team: "an organization's, not a person's: removed with its organization (`auth/organization-teams-erase.ts`) or on its own (`auth/team.ts#deleteTeam`)",
    teamSettings:
        "a team's model list, no person in it: removed with its team (`auth/team.ts#deleteTeam`) or its organization (`auth/organization-teams-erase.ts`)",
    verification: "better-auth's one-time tokens: no column names a person, so they leave on expiry (`auth/verification-sweep.ts`), hourly",
};

/** Known gaps: not decided yet. Remove the entry when the table is covered. */
const ACCOUNT_PENDING: Record<string, string> = {};

/** The removal of an organization's own rows. */
const ORGANIZATION_REMOVAL = /^queueOrganizationErasure$/;

/** Every table deleted by a function of the erasure files, or by anything such a function calls. */
const deletedByAccountErasure = (): Set<string> => {
    const roots = ERASURE_FILES.flatMap((file) => functionsOf(file).map((info) => info.name));

    // The removal of an organization's own rows is queued from the account's erasure only when the organization goes: it does not make the
    // tables it removes covered for an account whose organization stays (`organization-of-erased-member.ts`).
    return new Set(tablesReachedFrom(functionIndex(files), roots, "deletes", ORGANIZATION_REMOVAL).keys());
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
    acpGatewayTokens:
        "the ledger of what a coding agent's token was allowed to spend: hashes and counts, no chat content, and a revoke the gateway may still owe; pruned after expiry (`acp/lib/gateway-token.ts#pruneLedger`) and erased with the account",
    deviceCalls: "a call to a paired computer, swept a fixed time after it was made (`devices/internal.ts`)",
    embeddings_128: "a vector row is deleted with the message, thread or memory that owns it (`deleteVectorRow`), not by its thread key",
    embeddings_256: "a vector row is deleted with the message, thread or memory that owns it (`deleteVectorRow`), not by its thread key",
    embeddings_512: "a vector row is deleted with the message, thread or memory that owns it (`deleteVectorRow`), not by its thread key",
    embeddings_768: "a vector row is deleted with the message, thread or memory that owns it (`deleteVectorRow`), not by its thread key",
    embeddings_1024: "a vector row is deleted with the message, thread or memory that owns it (`deleteVectorRow`), not by its thread key",
    embeddings_1408: "a vector row is deleted with the message, thread or memory that owns it (`deleteVectorRow`), not by its thread key",
    embeddings_1536: "a vector row is deleted with the message, thread or memory that owns it (`deleteVectorRow`), not by its thread key",
    evalResults: "a result of an evaluation run, deleted with the run (`evals/functions.ts`)",
    nodeExecutions: "a step of a workflow's run: it belongs to the run and goes with the account that started it (`workflow/gdpr.ts`)",
    persistentStreams: "a reply's live stream, swept after it ended (`chat/streaming/persistent/purge.ts`)",
    pullRequestGuides: "the guide belongs to the pull request; the chat is only where it was written",
    usageBackfill:
        "one row per person: `threadId` is only the cursor of the walk over the person's chats, with no chat content, and a walk that stands on a deleted chat reads nothing and moves on (`usage/backfill.ts`)",
};

/** Keyed by a chat and kept after it is deleted until the account is erased: not decided whether the chat's deletion should take them. */
const THREAD_PENDING: Record<string, string> = {};

/** The end of a Diagnostics page's call (`devices/lib/usage-end.ts`), which names no chat: withdrawing a chat's calls never gets there. */
const CALL_OF_NO_CHAT = /^onUsageCallEnded$/;

describe("a deleted chat leaves no row of a table keyed by it", { timeout: SCAN_TIMEOUT_MS }, () => {
    const columns = schemaColumns();
    const index = functionIndex(files);
    const known = { ...THREAD_KEPT, ...THREAD_PENDING };

    it("reads a call graph worth checking", () => {
        expect(tablesReachedFrom(index, THREAD_DELETE_ROOTS).size).toBeGreaterThan(20);
    });

    it("deletes, or records why not, each table with a threadId column", () => {
        const deleted = tablesReachedFrom(index, THREAD_DELETE_ROOTS, "deletes", CALL_OF_NO_CHAT);
        const keyed = Object.keys(columns).filter((table) => columns[table]?.includes("threadId"));

        expect(keyed.length).toBeGreaterThan(40);
        expect(
            keyed.filter((table) => !deleted.has(table) && !(table in known)).toSorted(byName),
            "table(s) keyed by threadId that the chat deletion (`agent/threads.ts#deleteAllForThreadIdAsync`) does not delete: delete them there, or list them in THREAD_KEPT with the reason",
        ).toStrictEqual([]);
    });

    it("lists no table that the cascade now deletes, or the schema no longer has", () => {
        const deleted = tablesReachedFrom(index, THREAD_DELETE_ROOTS, "deletes", CALL_OF_NO_CHAT);

        expect(
            Object.keys(known).filter((table) => deleted.has(table) || !columns[table]?.includes("threadId")),
            "remove the entry: the chat deletion now deletes it, or it has no threadId column",
        ).toStrictEqual([]);
    });
});

/** Roots of a task's deletion: the procedure, and the job that takes the pages it leaves (`tasks/functions.ts`, `tasks/gdpr.ts`). */
const TASK_DELETE_ROOTS = ["deleteTask", "eraseDeletedTaskRows"];

/** Tables keyed by a task that the task's own deletion leaves in place, and why. */
const TASK_KEPT: Record<string, string> = {
    taskSuggestions:
        "an idea the person accepted or dismissed: its `taskId` only records which task an accept created, and the idea is the person's own (`tasks/gdpr.ts#deleteUserTasks` takes it with the account)",
};

describe("a deleted task leaves no row of a table keyed by it", { timeout: SCAN_TIMEOUT_MS }, () => {
    const columns = schemaColumns();
    const index = functionIndex(files);

    it("reads a call graph worth checking", () => {
        expect(tablesReachedFrom(index, TASK_DELETE_ROOTS).size).toBeGreaterThan(2);
    });

    it("deletes, or records why not, each table with a taskId column", () => {
        const deleted = tablesReachedFrom(index, TASK_DELETE_ROOTS);
        const keyed = Object.keys(columns).filter((table) => columns[table]?.includes("taskId"));

        expect(keyed.length).toBeGreaterThan(2);
        expect(
            keyed.filter((table) => !deleted.has(table) && !(table in TASK_KEPT)).toSorted(byName),
            "table(s) keyed by taskId that the task's deletion (`tasks/functions.ts#deleteTask`) does not delete: delete them in `tasks/gdpr.ts#deleteRowsOfTask`, or list them in TASK_KEPT with the reason",
        ).toStrictEqual([]);
    });

    it("lists no table that the deletion now takes, or the schema no longer has", () => {
        const deleted = tablesReachedFrom(index, TASK_DELETE_ROOTS);

        expect(
            Object.keys(TASK_KEPT).filter((table) => deleted.has(table) || !columns[table]?.includes("taskId")),
            "remove the entry: the task's deletion now deletes it, or it has no taskId column",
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

/** Not in the data export on purpose: no person's data, a credential or secret, or live state that expires in minutes. */
const NOT_EXPORTED: Record<string, string> = {
    contractDeclarations: "a cancellation or withdrawal from the public form: it names no account, and its confirmation mail gave the sender the whole of it",
    billingErasures: "the marker that a billing reference was erased",
    changelogCache: "a cache of the public changelog",
    cleanupConfigs: "admin settings",
    cleanupLogs: "admin run counts",
    cronRuns: "the cron's own slot record",
    deviceCode: "a one-time sign-in code, a credential",
    devicePairingRevocations: "a record that a pairing was revoked; the paired devices themselves are exported",
    embeddings_128: "vectors derived from text that is exported itself",
    embeddings_256: "vectors derived from text that is exported itself",
    embeddings_512: "vectors derived from text that is exported itself",
    embeddings_768: "vectors derived from text that is exported itself",
    embeddings_1408: "vectors derived from text that is exported itself",
    embeddings_1536: "vectors derived from text that is exported itself",
    jwks: "the server's signing keys",
    knowledgeUploadReservations: "the declared size of an upload under way; gone once the upload is finalized or discarded, within about a day",
    organizationSecurity: "an organization's rule about its members' sign-ins; no person's data in it",
    pagePresence: "who has a page open right now; expires in minutes",
    passkey: "a credential",
    payment_customers: "kept by the payment provider's module, not a table of this app's own user data",
    payment_events: "the payment provider's event ids, kept to refuse a replay",
    payment_referenceRevisions: "kept by the payment provider's module, not a table of this app's own user data",
    payment_sessions: "kept by the payment provider's module, not a table of this app's own user data",
    payment_subscriptions: "kept by the payment provider's module, not a table of this app's own user data",
    payment_usageEvents: "kept by the payment provider's module, not a table of this app's own user data",
    pinWriteLeases: "a lease that lives only while a pin write or move runs",
    playgroundApiKeys: "a name list of the shared playground's keys",
    rateLimit: "the auth rate limiter's counters",
    sentSecrets: "ciphertext of values the person sent into a chat; a secret is never put in a file",
    shardPinFences: "a fence that lives only while a pin move runs",
    signUpBootstrap: "a fixed key and an expiry; no person in it",
    twoFactor: "a credential",
    verification: "better-auth's one-time tokens, a credential",
    workflowPresence: "who has a workflow open right now; expires in minutes",
};

/** Holds a person's data, and the export does not carry it. Known gaps: remove the entry when the export covers the table. */
const EXPORT_PENDING: Record<string, string> = {};

describe("the data export covers every table", { timeout: SCAN_TIMEOUT_MS }, () => {
    const columns = schemaColumns();
    let cached: Set<string> | undefined;
    const exported = (): Set<string> => {
        if (cached) {
            return cached;
        }

        const roots = [
            ...functionsOf("gdpr/workflows/export-workflow.ts"),
            ...functionsOf("gdpr/steps.ts").filter((info) => info.name === "generateExportFile"),
        ].map((info) => info.name);

        // Erasure functions are left out: they name the same tables, and an export never reaches them.
        cached = new Set(tablesReachedFrom(functionIndex(files), roots, "mentions", ERASURE_NAME).keys());

        return cached;
    };

    it("reads an export worth checking", () => {
        expect(exported().size).toBeGreaterThan(120);
    });

    it("exports, or records why not, each table", () => {
        const known = new Set([...Object.keys(NOT_EXPORTED), ...Object.keys(EXPORT_PENDING)]);

        expect(
            Object.keys(columns)
                .filter((table) => !exported().has(table) && !known.has(table))
                .toSorted(byName),
            "table(s) that no export step reads: collect them in the module's gdpr.ts and add the step to the export workflow, or list them in NOT_EXPORTED with the reason",
        ).toStrictEqual([]);
    });

    it("lists no table that the schema no longer has", () => {
        // Not "no table the export now reads": the call graph is by name, so it can reach a table through a function of the same name in
        // another file, and would ask to drop an entry that is still true. It can hide a gap, never invent one.
        expect(
            [...Object.keys(NOT_EXPORTED), ...Object.keys(EXPORT_PENDING)].filter((table) => !(table in columns)),
            "remove the entry: the schema no longer has the table",
        ).toStrictEqual([]);
    });
});
