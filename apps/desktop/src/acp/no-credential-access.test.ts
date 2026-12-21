import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * Neore never reads, stores or relays a coding agent's login: the agent keeps it in its own store, and a
 * cloud run uses the person's own API key. Anthropic's terms bar a third party from collecting, storing or
 * intermediating Claude account credentials; Google's bar using Antigravity OAuth tokens outside its runtime
 * (provider-sign-in.md, decisions 1 and 5). This pins the names of those credential stores and endpoints out of
 * every non-test source file, so a change that reaches for one fails here and not in a review.
 */

const REPO_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const SCANNED_ROOTS = [
    "apps/desktop/src",
    "apps/mobile/src",
    "apps/web/src",
    "backend/lunora",
    "packages/ai/src",
    "packages/client-runtime/src",
    "packages/device-core/src",
    "packages/device-core-node/src",
    "services",
];
const SKIPPED_DIRECTORIES = new Set([".git", "_generated", "dist", "locales", "node_modules", "target"]);
const SCANNED_FILE = /\.(?:mjs|rs|tsx?)$/u;
const TEST_FILE = /\.test\.|\.spec\.|\/tests?\/|\/testing\/|\/fixtures\//u;

const FORBIDDEN: ReadonlyArray<[RegExp, string]> = [
    [/\.credentials\.json/u, "Claude Code's credential file"],
    [/Claude Code-credentials/u, "Claude Code's keychain item"],
    [/CLAUDE_CODE_OAUTH_TOKEN/u, "a Claude subscription token variable"],
    [/\.codex[/\\]auth\.json/u, "Codex's cached login file"],
    [/chatgpt\.com\/backend-api/u, "the ChatGPT plan's private API"],
    [/cloudcode-pa\./u, "Google's Antigravity / Gemini CLI backend"],
    [/\/cai\/oauth\//u, "Claude's own sign-in endpoint"],
];

const sourceFiles = (directory: string): string[] =>
    readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const path = join(directory, entry.name);

        if (entry.isDirectory()) {
            return SKIPPED_DIRECTORIES.has(entry.name) ? [] : sourceFiles(path);
        }

        return SCANNED_FILE.test(entry.name) && !TEST_FILE.test(path) ? [path] : [];
    });

describe("agent logins", () => {
    it("are never read, stored or relayed by a non-test source file", () => {
        const found: string[] = [];

        for (const root of SCANNED_ROOTS) {
            let files: string[];

            try {
                files = sourceFiles(join(REPO_ROOT, root));
            } catch {
                // A root a checkout does not have (a partial clone) has nothing to scan.
                continue;
            }

            for (const file of files) {
                const text = readFileSync(file, "utf8");

                for (const [pattern, what] of FORBIDDEN) {
                    if (pattern.test(text)) {
                        found.push(`${relative(REPO_ROOT, file)}: ${what}`);
                    }
                }
            }
        }

        expect(found).toEqual([]);
    });
});
