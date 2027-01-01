/**
 * No model, tool, search, memory, statistic or log reads what a person typed and did not send. The text is ciphertext in one table, and the
 * files below are all that may name that table or open its text. A new reader is a decision about privacy: do not add it here in passing.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

import { AUDIT_TABLES } from "../lib/audit-triggers";

const SOURCE = /(?<!\.test|\.d)\.ts$/u;
const TABLE = /composerDrafts/u;
const READER = /\breadDraftBody\b/u;
const LUNORA = join(dirname(fileURLToPath(import.meta.url)), "..");

const sources = readdirSync(LUNORA, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && SOURCE.test(entry.name) && !entry.parentPath.includes("_generated"))
    .map((entry) => join(entry.parentPath, entry.name));

const naming = (pattern: RegExp): string[] =>
    sources
        .filter((path) => pattern.test(readFileSync(path, "utf8")))
        .map((path) => relative(LUNORA, path))
        .toSorted((a, b) => a.localeCompare(b));

it("leaves the table to the files that keep, end and erase drafts", () => {
    expect(naming(TABLE)).toStrictEqual([
        "drafts/functions.ts",
        "drafts/gdpr.ts",
        "drafts/module.ts",
        "drafts/policy.ts",
        "drafts/store.ts",
        // Names it only to leave it out of a guest's rows that move to the new account.
        "lib/account-merge.ts",
        "lib/rls/policies.ts",
        "schema.ts",
    ]);
    expect(AUDIT_TABLES).not.toHaveProperty("composerDrafts");
});

it("opens the text for the person's own reads and their own export alone", () => {
    expect(naming(READER)).toStrictEqual(["drafts/functions.ts", "drafts/gdpr.ts", "drafts/store.ts"]);
});
