import { describe, expect, it } from "vitest";

import type { RuleFile } from "../../projects/rule-files";
import { sha256Hex } from "../../lib/crypto";
import { HOST_CONTEXT_BUDGET_BYTES, HOST_CONTEXT_MAX_BYTES } from "./constants";
import {
    composeHostContext,
    HOST_CONTEXT_REPLACEMENT,
    HOST_CONTEXT_WITHDRAWAL,
    hostContextAllowed,
    type HostContextInput,
    type HostContextSkill,
} from "./host-context";

const ME = "user-me";
const MATCHING_LIST = /matching: (\[.*\])/u;
// Built from parts: the literal marker would trip the secret scan on this file.
const BEGIN_KEY = ["-----BEGIN", "PRIVATE", "KEY-----"].join(" ");
const END_KEY = ["-----END", "PRIVATE", "KEY-----"].join(" ");
// eslint-disable-next-line no-control-regex -- the assertion is about them
const CONTROL_CHARACTERS = /[\u{0}-\u{8}\v\f\u{E}-\u{1F}\u{7F}]/u;

const skill = (overrides: Partial<HostContextSkill> = {}): HostContextSkill => {
    return {
        description: "Reviews a diff",
        enabled: true,
        instructions: "Read the diff and list the risks.",
        name: "Review",
        slug: "review",
        source: { type: "editor" },
        userId: ME,
        ...overrides,
    };
};

const rule = (overrides: Partial<RuleFile> = {}): RuleFile => {
    return { content: "Use pnpm.", id: "r1", mode: "always", title: "Tooling", ...overrides };
};

const compose = (overrides: Partial<HostContextInput> = {}) =>
    composeHostContext({ callerOwnsProject: true, ruleFiles: [], skills: [], userId: ME, ...overrides });

const taintOf = async (source: HostContextSkill["source"]["type"], overrides: Partial<HostContextSkill> = {}): Promise<boolean> => {
    const result = await compose({ skills: [skill({ source: { type: source }, ...overrides })] });

    return result.tainted;
};

const encoded = (text: string): number => new TextEncoder().encode(text).length;
const UNPAIRED_SURROGATE = /[\u{D800}-\u{DBFF}](?![\u{DC00}-\u{DFFF}])|(?<![\u{D800}-\u{DBFF}])[\u{DC00}-\u{DFFF}]/u;

describe("which skills are sent", () => {
    it("sends the caller's own enabled skill with its slug, name, description and instructions", async () => {
        const result = await compose({ skills: [skill()] });

        expect(result.text).toContain("/review");
        expect(result.text).toContain("Review");
        expect(result.text).toContain("Reviews a diff");
        expect(result.text).toContain("Read the diff and list the risks.");
        expect(result.sent).toEqual([{ bytes: expect.any(Number), kind: "skill", name: "/review", redacted: false }]);
    });

    it("leaves out another user's skill, whether a marketplace install or one an organization shared", async () => {
        const result = await compose({
            skills: [
                skill({ instructions: "from the marketplace", slug: "market", userId: "someone-else" }),
                skill({ instructions: "shared by a colleague", slug: "shared", userId: "colleague" }),
            ],
        });

        expect(result.sent).toEqual([]);
        expect(result.text).toBe("");
    });

    it("leaves out the caller's own skill that is shared with an organization, whose admins can edit it", async () => {
        const result = await compose({
            skills: [skill({ slug: "shared", visibility: "organization" }), skill({ slug: "private", visibility: "private" }), skill({ slug: "legacy" })],
        });

        expect(result.sent.map((entry) => entry.name)).toEqual(["/legacy", "/private"]);
    });

    it("leaves out the caller's own skill someone else wrote into, private again or not", async () => {
        const result = await compose({ skills: [skill({ othersWroteAt: 1, slug: "edited" }), skill({ slug: "own" })] });

        expect(result.sent.map((entry) => entry.name)).toEqual(["/own"]);
    });

    it("leaves out a switched-off skill", async () => {
        const result = await compose({ skills: [skill({ enabled: false })] });

        expect(result.sent).toEqual([]);
    });

    it("sends no personal skill for a thread filed under an organization", async () => {
        const result = await compose({ organizationId: "org-1", skills: [skill()] });

        expect(result.sent).toEqual([]);
    });

    it("keeps the placeholders of a skill as written", async () => {
        const result = await compose({ skills: [skill({ instructions: "Review {{BRANCH}} against {{BASE}}." })] });

        expect(result.text).toContain("Review {{BRANCH}} against {{BASE}}.");
    });

    it("keeps a placeholder as written even where the secret scan would read it as a value", async () => {
        const instructions = "token={{API_TOKEN}}\nAuthorization: Bearer {{TOKEN}}\npassword: {{DB_PASSWORD}}";
        const result = await compose({ skills: [skill({ instructions })] });

        expect(result.text).toContain(instructions);
        expect(result.sent[0]?.redacted).toBe(false);
    });

    it("redacts the whole value when a quoted credential mixes a placeholder with literal secret text", async () => {
        const literal = "abc123XYZ789secretvalue";
        const result = await compose({
            ruleFiles: [rule({ content: `api_key="${literal}{{X}}"` })],
            skills: [skill({ instructions: `secret = "{{PREFIX}}${literal}"` })],
        });

        expect(result.text).not.toContain(literal);
        expect(result.text).toContain("«redacted»");
        expect(result.sent.every((entry) => entry.redacted)).toBe(true);
    });

    it("finds a secret that only shows with the placeholder read as a space, and one that only shows with it taken out", async () => {
        const literal = "abc123XYZ789secretvalue";

        for (const instructions of [`Bearer{{X}}${literal}`, `ghp_{{X}}${literal}`]) {
            const result = await compose({ skills: [skill({ instructions })] });

            expect(result.text, instructions).not.toContain(literal);
            expect(result.sent[0]?.redacted, instructions).toBe(true);
        }
    });

    it("redacts a key block that spans lines, beside a placeholder that stays", async () => {
        const body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC";
        const instructions = `token={{API_TOKEN}}\n${BEGIN_KEY}\n${body}\n${END_KEY}`;
        const result = await compose({ skills: [skill({ instructions })] });

        expect(result.text).not.toContain(body);
        expect(result.sent[0]?.redacted).toBe(true);
    });

    it("redacts a key block that opens in a rule file's title and continues into its text", async () => {
        const body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC";
        const result = await compose({ ruleFiles: [rule({ content: `${body}\n${END_KEY}`, title: BEGIN_KEY })] });

        expect(result.text).not.toContain(body);
    });

    it("finds a label that invisible characters split, and sends none of them", async () => {
        const literal = "abc123XYZ789secretvalue";
        const result = await compose({ skills: [skill({ instructions: `pass\u{200B}word: ${literal}` })] });

        expect(result.text).not.toContain(literal);
        expect(result.text).not.toContain("\u{200B}");
    });

    it("keeps a quoted placeholder-only assignment as written", async () => {
        const instructions = "API_KEY=\"{{API_KEY}}\"\nexport TOKEN='{{TOKEN}}'";
        const result = await compose({ skills: [skill({ instructions })] });

        expect(result.text).toContain(instructions);
        expect(result.sent[0]?.redacted).toBe(false);
    });

    it("does not hold back a whole entry when both readings replace the same secret and a placeholder stands elsewhere", async () => {
        const literal = "abc123XYZ789secretvalue";
        const result = await compose({ skills: [skill({ instructions: `Use {{BRANCH}} for the work.\nauthorization: Bearer ${literal}` })] });

        expect(result.text).not.toContain(literal);
        expect(result.text).not.toBe("«redacted»");
        expect(result.text).toContain("work");
    });

    it("leaves out a rule whose file pattern holds secret-shaped text, rather than presenting a rewritten pattern as its scope", async () => {
        const token = `ghp_${"a1B2c3D4e5".repeat(3)}`;
        const result = await compose({
            ruleFiles: [rule({ globs: [`src/${token}/*.ts`, "docs/*.md"], id: "g", mode: "glob", title: "Scoped" }), rule({ id: "a", title: "Plain" })],
        });

        expect(result.text).not.toContain(token);
        expect(result.text).not.toContain("Applies when working on files matching");
        expect(result.sent.map((entry) => entry.name)).toEqual(["Plain"]);
        expect(result.omitted).toEqual([expect.objectContaining({ name: "Scoped", reason: "pattern" })]);
        expect(result.text).toContain("1 rule file is in the app, not sent: its file pattern held secret-shaped text.");
        expect(JSON.stringify(result.omitted)).not.toContain(token);
    });

    it("leaves out a rule whose file pattern holds a credential that an invisible character splits", async () => {
        // Built from parts, and split by a zero-width space: only a reading with it taken out finds the key.
        const token = ["ghp", "_", "a1B2c3D4e5", "\u{200B}", "a1B2c3D4e5".repeat(2)].join("");
        const result = await compose({
            ruleFiles: [rule({ globs: [`src/${token}/*.ts`, "docs/*.md"], id: "g", mode: "glob", title: "Scoped" }), rule({ id: "a", title: "Plain" })],
        });

        expect(result.text).not.toContain("a1B2c3D4e5");
        expect(result.text).not.toContain("Applies when working on files matching");
        expect(result.sent.map((entry) => entry.name)).toEqual(["Plain"]);
        expect(result.omitted).toEqual([expect.objectContaining({ name: "Scoped", reason: "pattern" })]);
        expect(JSON.stringify(result.omitted)).not.toContain("a1B2c3D4e5");
    });

    it("leaves out a rule whose file pattern holds a literal that only the raw scan finds, never sending the pattern as saved", async () => {
        // A quoted value of a placeholder alone is exempt in the readings of an entry's text (it is no secret there); in a pattern the raw scan holds it back.
        const assignment = `${["pass", "word"].join("")}="{{a}}"`;
        const result = await compose({
            ruleFiles: [rule({ globs: [assignment], id: "g", mode: "glob", title: "Scoped" }), rule({ id: "a", title: "Plain" })],
        });

        expect(result.text).not.toContain(assignment);
        expect(result.text).not.toContain("Applies when working on files matching");
        expect(result.sent.map((entry) => entry.name)).toEqual(["Plain"]);
        expect(result.omitted).toEqual([expect.objectContaining({ name: "Scoped", reason: "pattern" })]);
        expect(result.text).toContain("1 rule file is in the app, not sent: its file pattern held secret-shaped text.");
    });

    it("keeps a well-formed quoted list for patterns that hold no secret", async () => {
        const result = await compose({ ruleFiles: [rule({ globs: ["src/**/*.ts", "docs/*.md"], id: "g", mode: "glob" })] });

        expect(JSON.parse(MATCHING_LIST.exec(result.text)?.[1] ?? "null")).toHaveLength(2);
    });

    it("writes a format character inside a glob pattern as an escape, so the pattern reads as saved", async () => {
        const result = await compose({ ruleFiles: [rule({ globs: ["a\u{200D}b/*.ts"], id: "g", mode: "glob" })] });

        expect(result.text).toContain(String.raw`["a\u200db/*.ts"]`);
    });

    it("writes DEL and C1 control characters in a glob pattern as escapes, so the finished text holds none the computer refuses", async () => {
        const result = await compose({ ruleFiles: [rule({ globs: ["a\u{7F}b/*.ts", "c\u{85}d"], id: "g", mode: "glob" })] });

        expect(result.text).not.toMatch(CONTROL_CHARACTERS);
        expect(result.text).toContain(String.raw`["a\u007fb/*.ts","c\u0085d"]`);
    });

    it("names a skill by its redacted slug in the entries it reports", async () => {
        const token = `ghp_${"a1B2c3D4e5".repeat(3)}`;
        const result = await compose({ skills: [skill({ slug: token })] });

        expect(JSON.stringify(result.sent)).not.toContain(token);
    });

    it("does not read a look-alike letter as a placeholder name, so a quoted value stays a value", async () => {
        // U+212A (Kelvin sign) folds to `k` under a Unicode-aware case-insensitive match; the skill matcher does not.
        const instructions = 'API_KEY="{{\u{212A}EY}}"';
        const result = await compose({ skills: [skill({ instructions })] });

        expect(result.text).not.toContain("{{\u{212A}EY}}");
        expect(result.sent[0]?.redacted).toBe(true);
    });

    it("finds a Basic credential whose preceding word an invisible character joined to it when the character is taken out", async () => {
        // Built from parts: the literal would trip the secret scan on this file.
        const credential = ["dXNlcjpw", "YXNzd29y", "ZHZhbHVl"].join("");
        const result = await compose({ skills: [skill({ instructions: `see Authorization\u{200B}Basic ${credential}` })] });

        expect(result.text).not.toContain(credential);
        expect(result.sent[0]?.redacted).toBe(true);
    });

    it("keeps an auto rule's ordinary description, without reading title and description as an assignment", async () => {
        const result = await compose({ ruleFiles: [rule({ content: "x", description: "OAuth2 refresh setup", id: "a", mode: "auto", title: "API token" })] });

        expect(result.text).toContain("OAuth2 refresh setup");
        expect(result.sent[0]?.redacted).toBe(false);
    });

    it("says what the current guidance holds, taint included, when the text is empty because the session already has it", async () => {
        const first = await compose({ skills: [skill({ source: { type: "github" } })] });
        const again = await compose({ previousDigest: first.digest, skills: [skill({ source: { type: "github" } })] });

        expect(again.text).toBe("");
        expect(again.sent).toHaveLength(1);
        expect(again.tainted).toBe(true);
    });

    it("replaces a provider key written in the shape of a placeholder name, and keeps an ordinary placeholder", async () => {
        const token = `ghp_${"a1B2c3D4e5".repeat(3)}`;
        const result = await compose({ skills: [skill({ instructions: `Use {{${token}}} and {{BRANCH}}.` })] });

        expect(result.text).not.toContain(token);
        expect(result.text).toContain("Use «redacted» and {{BRANCH}}.");
        expect(result.sent[0]?.redacted).toBe(true);
    });

    it("replaces a provider key that follows an underscore inside a placeholder name", async () => {
        // A 20-character body: the whole name stays under the generic length threshold, so only the tail after the underscore is a provider key.
        const token = `ghp_${"a1B2c3D4e5".repeat(2)}`;
        const result = await compose({ skills: [skill({ instructions: `Use {{deploy_${token}}}.` })] });

        expect(result.text).not.toContain(token);
        expect(result.text).toContain("Use «redacted».");
        expect(result.sent[0]?.redacted).toBe(true);
    });

    it("keeps an ordinary variable whose name reads like a sentence once its underscores are spaces", async () => {
        const result = await compose({ skills: [skill({ instructions: "Check {{PASSWORD_IS_CORRECT}} and {{PASSWORD_IS_MANDATORY}}." })] });

        expect(result.text).toContain("Check {{PASSWORD_IS_CORRECT}} and {{PASSWORD_IS_MANDATORY}}.");
        expect(result.sent[0]?.redacted).toBe(false);
    });

    it("answers a very long underscore-heavy placeholder name quickly, replacing it instead of scanning every tail", async () => {
        const name = "a_".repeat(50_000);
        const started = Date.now();
        const result = await compose({ skills: [skill({ instructions: `Use {{${name}}} and {{BRANCH}}.` })] });

        expect(Date.now() - started).toBeLessThan(2000);
        expect(result.text).toContain("Use «redacted» and {{BRANCH}}.");
        expect(result.sent[0]?.redacted).toBe(true);
    });

    it("keeps a placeholder name just under the length bound that is not a secret", async () => {
        const name = `${"a_".repeat(99)}b`;
        const result = await compose({ skills: [skill({ instructions: `Use {{${name}}}.` })] });

        expect(result.text).toContain(`Use {{${name}}}.`);
        expect(result.sent[0]?.redacted).toBe(false);
    });

    it("holds the entry back when a secret-shaped placeholder name sits beside another secret a reading found", async () => {
        const token = `ghp_${"a1B2c3D4e5".repeat(3)}`;
        const credential = ["dXNlcjpw", "YXNzd29y", "ZHZhbHVl"].join("");
        const result = await compose({
            skills: [skill({ instructions: `Use {{${token.slice(0, 10)}\u{200B}${token.slice(10)}}} then Authorization: Bearer ${credential}` })],
        });

        expect(result.text).toBe("«redacted»\n\nSecret-shaped text was replaced in 1 sent entry.");
        expect(result.sent[0]?.redacted).toBe(true);
    });

    it("replaces a provider key a control character splits inside a placeholder name", async () => {
        const token = `ghp_${"a1B2c3D4e5".repeat(3)}`;
        const split = `${token.slice(0, 12)}\u{200B}${token.slice(12)}`;
        const result = await compose({ skills: [skill({ instructions: `Use {{${split}}}.` })] });

        expect(result.text).not.toContain(token);
        expect(result.text).not.toContain(token.slice(0, 12));
        expect(result.sent[0]?.redacted).toBe(true);
    });

    it("redacts a credential after Bearer even with a secret-shaped placeholder between them", async () => {
        const token = `ghp_${"a1B2c3D4e5".repeat(3)}`;
        // Built from parts: the literal would trip the secret scan on this file.
        const credential = ["dXNlcjpw", "YXNzd29y", "ZHZhbHVl"].join("");
        const result = await compose({ skills: [skill({ instructions: `Authorization: Bearer {{${token}}} ${credential}` })] });

        expect(result.text).not.toContain(credential);
        expect(result.text).not.toContain(token);
        expect(result.sent[0]?.redacted).toBe(true);
    });

    it("never carries config, variables or their defaults", async () => {
        const row = {
            ...skill({ instructions: "Plain text." }),
            config: { allowedTools: ["secret_tool"], preferredModel: "model-x" },
            source: {
                commitSha: "sha-marker",
                filename: "file-marker.zip",
                path: "path-marker",
                repoUrl: "https://example.test/repo-marker",
                type: "editor" as const,
            },
            tags: ["tag-marker"],
            variables: [{ defaultValue: "default-marker-value", description: "var-description-marker", name: "TOKEN_NAME" }],
            version: "9.9.9",
        };
        const result = await compose({ skills: [row] });

        for (const marker of [
            "sha-marker",
            "file-marker",
            "path-marker",
            "repo-marker",
            "secret_tool",
            "model-x",
            "tag-marker",
            "default-marker-value",
            "var-description-marker",
            "TOKEN_NAME",
            "9.9.9",
        ]) {
            expect(result.text).not.toContain(marker);
        }
    });

    it("lists skills in slug order whatever order they came in", async () => {
        const result = await compose({ skills: [skill({ slug: "zeta" }), skill({ slug: "alpha" })] });

        expect(result.sent.map((entry) => entry.name)).toEqual(["/alpha", "/zeta"]);
    });
});

describe("taint", () => {
    it("is set when an imported skill is sent", async () => {
        expect(await taintOf("github")).toBe(true);
        expect(await taintOf("upload")).toBe(true);
    });

    it("is not set for an editor-made skill, and is set for a marketplace copy (official)", async () => {
        expect(await taintOf("editor")).toBe(false);
        expect(await taintOf("official")).toBe(true);
    });

    it("is not set by an imported skill that was not sent", async () => {
        expect(await taintOf("github", { enabled: false })).toBe(false);
    });
});

describe("rule files", () => {
    it("sends an always file whole, a glob file headed by its patterns, and an auto file as name and description only", async () => {
        const result = await compose({
            ruleFiles: [
                rule({ content: "AUTO BODY THAT STAYS IN THE APP", description: "When writing SQL", id: "r3", mode: "auto", title: "SQL style" }),
                rule({ content: "Strict null checks.", globs: ["src/**/*.ts", "*.tsx"], id: "r2", mode: "glob", title: "TypeScript" }),
                rule({ content: "Use pnpm.\nNever npm.", id: "r1", title: "Tooling" }),
            ],
        });

        expect(result.text).toContain("Use pnpm.\nNever npm.");
        expect(result.text).toContain('Applies when working on files matching: ["src/**/*.ts","*.tsx"]');
        expect(result.text).toContain("Strict null checks.");
        expect(result.text).toContain("- SQL style — When writing SQL");
        expect(result.text).not.toContain("AUTO BODY");
        expect(result.text.indexOf("Tooling")).toBeLessThan(result.text.indexOf("TypeScript"));
        expect(result.text.indexOf("TypeScript")).toBeLessThan(result.text.indexOf("SQL style"));
    });

    it("keeps the spaces inside a glob pattern as saved", async () => {
        const result = await compose({ ruleFiles: [rule({ globs: ["docs/My  Notes/*.md"], id: "g", mode: "glob" })] });

        expect(result.text).toContain('matching: ["docs/My  Notes/*.md"]');
    });

    it("names a rule file by its redacted title in the entries it reports", async () => {
        const token = `ghp_${"a1B2c3D4e5".repeat(3)}`;
        const result = await compose({ ruleFiles: [rule({ title: `Deploy ${token}` })] });

        expect(JSON.stringify(result.sent)).not.toContain(token);
    });

    it("keeps the indentation of a rule's first line, and quotes the patterns so a comma stays part of its pattern", async () => {
        const result = await compose({
            ruleFiles: [rule({ content: "\n\n    indented()\nnext\n\n", globs: ["a, b/*.md", "c"], id: "g", mode: "glob" })],
        });

        expect(result.text).toContain("\n    indented()\nnext");
        expect(result.text).toContain('["a, b/*.md","c"]');
    });

    it("puts rule files before skills", async () => {
        const result = await compose({ ruleFiles: [rule()], skills: [skill()] });

        expect(result.text.indexOf("Tooling")).toBeLessThan(result.text.indexOf("/review"));
    });

    it("sends none when the caller does not own the project, but still sends their own skills", async () => {
        const result = await compose({ callerOwnsProject: false, ruleFiles: [rule()], skills: [skill()] });

        expect(result.sent.map((entry) => entry.kind)).toEqual(["skill"]);
    });

    it("sends an organization project's files for its owner, without personal skills", async () => {
        const result = await compose({ organizationId: "org-1", ruleFiles: [rule()], skills: [skill()] });

        expect(result.sent.map((entry) => entry.kind)).toEqual(["rule_file"]);
    });

    it("skips blank files and a glob file without a pattern", async () => {
        const result = await compose({ ruleFiles: [rule({ content: "  \n" }), rule({ globs: [], id: "g", mode: "glob" })] });

        expect(result.sent).toEqual([]);
    });
});

describe("the size budget", () => {
    it("leaves out a file past the budget whole, counts it in the closing line, and still sends one that fits", async () => {
        const huge = "x".repeat(HOST_CONTEXT_MAX_BYTES);
        const result = await compose({
            ruleFiles: [rule({ content: huge, id: "big", title: "Huge" }), rule({ content: "Small one.", id: "small", title: "Small" })],
        });

        expect(result.omitted).toEqual([{ bytes: expect.any(Number), kind: "rule_file", name: "Huge", reason: "size", redacted: false }]);
        expect(result.sent.map((entry) => entry.name)).toEqual(["Small"]);
        expect(result.text).not.toContain("xxxx");
        expect(result.text).toContain("1 more is in the app, not sent: size.");
        expect(result.bytes).toBeLessThanOrEqual(HOST_CONTEXT_MAX_BYTES);
    });

    it("counts in UTF-8 bytes, not characters", async () => {
        // 30,000 three-byte characters are 90,000 bytes: past the cap although far fewer than 64 K characters.
        const result = await compose({ ruleFiles: [rule({ content: "€".repeat(30_000), title: "Wide" })] });

        expect(result.sent).toEqual([]);
        expect(result.omitted).toHaveLength(1);
    });

    it("stays within the cap, closing and replacement line included, however many entries are left out", async () => {
        const files = Array.from({ length: 40 }, (_, index) => rule({ content: "y".repeat(5000), id: `r${index}`, title: `File ${index}` }));
        const result = await compose({ previousDigest: "older", ruleFiles: files });

        expect(result.omitted.length).toBeGreaterThan(0);
        expect(result.bytes).toBeLessThanOrEqual(HOST_CONTEXT_MAX_BYTES);
        expect(encoded(result.text)).toBe(result.bytes);
    });

    it("reserves room for the replacement and size lines: three entries that fit the raw cap but not with those lines send two", async () => {
        // About 65,470 bytes together: under the 65,536 cap, but over it once the replacement and size lines are added.
        const files = [0, 1, 2].map((index) => rule({ content: "y".repeat(21_800), id: `r${index}`, title: `File ${index}` }));
        const result = await compose({ previousDigest: "older", ruleFiles: files });

        expect(result.sent).toHaveLength(2);
        expect(result.omitted.map((entry) => entry.name)).toEqual(["File 2"]);
        expect(result.text.startsWith(HOST_CONTEXT_REPLACEMENT)).toBe(true);
        expect(result.text).toContain("1 more is in the app, not sent: size.");
        expect(result.bytes).toBeLessThanOrEqual(HOST_CONTEXT_MAX_BYTES);
    });

    it("counts the block as the call's JSON carries it: a newline or a quote costs two bytes, and the whole stays under the budget", async () => {
        // Lines of quotes and newlines: 5,000 bytes raw, near 10,000 escaped. Raw counting would send them all; the call's cap would refuse.
        const dense = '"a"\n'.repeat(1000).slice(0, 3000);
        const files = Array.from({ length: 30 }, (_, index) => rule({ content: dense, id: `d${index}`, title: `Dense ${index}` }));
        const result = await compose({ previousDigest: "older", ruleFiles: files });
        const escaped = encoded(JSON.stringify(result.text)) - 2;

        expect(result.omitted.length).toBeGreaterThan(0);
        expect(result.bytes).toBeLessThan(escaped);
        expect(escaped).toBeLessThanOrEqual(HOST_CONTEXT_BUDGET_BYTES);
    });

    it("takes an unpaired surrogate out of the text, since the computer's JSON cannot carry one", async () => {
        const result = await compose({ skills: [skill({ instructions: "cut emoji \u{D83D} here, and \u{DE00} here" })] });

        expect(result.text).not.toMatch(UNPAIRED_SURROGATE);
        expect(result.text).toContain("cut emoji");
    });

    it("gives the header of the auto list to the first line that fits", async () => {
        const result = await compose({
            ruleFiles: [
                rule({ content: "a", description: "d".repeat(HOST_CONTEXT_MAX_BYTES), id: "a1", mode: "auto", title: "Too long" }),
                rule({ content: "b", description: "short", id: "a2", mode: "auto", title: "Fits" }),
            ],
        });

        expect(result.text).toContain("Instruction files kept in the app");
        expect(result.text).toContain("- Fits — short");
        expect(result.omitted.map((entry) => entry.name)).toEqual(["Too long"]);
    });
});

describe("secrets and control characters", () => {
    it("replaces a secret-shaped string and marks it in the closing line", async () => {
        const token = `ghp_${"a1B2c3D4e5".repeat(3)}`;
        const result = await compose({ skills: [skill({ instructions: `Deploy with ${token} now.` })] });

        expect(result.text).not.toContain(token);
        expect(result.text).toContain("«redacted»");
        expect(result.text).toContain("Secret-shaped text was replaced in 1 sent entry.");
        expect(result.sent[0]?.redacted).toBe(true);
    });

    it("strips control characters the computer would refuse, and keeps tabs and line breaks", async () => {
        const result = await compose({ skills: [skill({ instructions: "a\u{0}b\u{7}c\td\r\ne" })] });

        expect(result.text).toContain("abc\td\r\ne");
        expect(result.text).not.toMatch(CONTROL_CHARACTERS);
    });
});

describe("digest, replacement and withdrawal", () => {
    it("gives the same digest and text for the same input", async () => {
        const input = { ruleFiles: [rule()], skills: [skill()] };
        const first = await compose(input);
        const second = await compose(input);

        expect(second.digest).toBe(first.digest);
        expect(second.text).toBe(first.text);
    });

    it("gives a different digest when a skill's text changes", async () => {
        const first = await compose({ skills: [skill()] });
        const second = await compose({ skills: [skill({ instructions: "Something else." })] });

        expect(second.text).not.toBe(first.text);
        // The digest is the SHA-256 of the guidance itself, so each says exactly what its own text is.
        expect(first.digest).toBe(await sha256Hex(first.text));
        expect(second.digest).toBe(await sha256Hex(second.text));
    });

    it("sends nothing when the digest is the one already delivered", async () => {
        const first = await compose({ skills: [skill()] });
        const again = await compose({ previousDigest: first.digest, skills: [skill()] });

        expect(again.text).toBe("");
        expect(again.bytes).toBe(0);
        expect(again.digest).toBe(first.digest);
    });

    it("leads a changed set with the replacement line, and keeps its digest the same as without it", async () => {
        const plain = await compose({ skills: [skill({ instructions: "New." })] });
        const changed = await compose({ previousDigest: "an-older-digest", skills: [skill({ instructions: "New." })] });

        expect(changed.text).toBe(`${HOST_CONTEXT_REPLACEMENT}\n\n${plain.text}`);
        expect(changed.digest).toBe(plain.digest);
    });

    it("composes nothing for an empty set when nothing was sent before", async () => {
        const result = await compose({ skills: [skill({ enabled: false })] });

        expect(result.text).toBe("");
        expect(result.bytes).toBe(0);
    });

    it("says what did not fit, and does not call the set empty, when every entry is over the budget", async () => {
        const files = [rule({ content: "x".repeat(HOST_CONTEXT_MAX_BYTES), id: "big", title: "Huge" })];
        const first = await compose({ ruleFiles: files });

        expect(first.sent).toEqual([]);
        expect(first.text).toBe("1 more is in the app, not sent: size.");
        expect(first.tainted).toBe(false);

        const replaced = await compose({ previousDigest: "an-older-digest", ruleFiles: files });

        expect(replaced.text).toBe(`${HOST_CONTEXT_REPLACEMENT}\n\n${first.text}`);
        expect(replaced.text).not.toContain("No guidance is configured");

        const again = await compose({ previousDigest: first.digest, ruleFiles: files });

        expect(again.text).toBe("");
    });

    it("composes the withdrawal for an empty set when something was sent before, once", async () => {
        const sent = await compose({ skills: [skill()] });
        const withdrawn = await compose({ previousDigest: sent.digest, skills: [skill({ enabled: false })] });

        expect(withdrawn.text).toBe(HOST_CONTEXT_WITHDRAWAL);
        expect(withdrawn.tainted).toBe(false);

        const again = await compose({ previousDigest: withdrawn.digest, skills: [] });

        expect(again.text).toBe("");
    });

    it("sends the set again with a replacement line after a withdrawal", async () => {
        const withdrawn = await compose({ previousDigest: "older", skills: [] });
        const back = await compose({ previousDigest: withdrawn.digest, skills: [skill()] });

        expect(back.text.startsWith(HOST_CONTEXT_REPLACEMENT)).toBe(true);
    });
});

describe("hostContextAllowed", () => {
    it("allows a thread that passed the organization cap", async () => {
        const ctx = {} as Parameters<typeof hostContextAllowed>[0];

        await expect(hostContextAllowed(ctx, undefined)).resolves.toBe(true);
        await expect(hostContextAllowed(ctx, "org-1")).resolves.toBe(true);
    });
});

describe("team notes", () => {
    const note = (title: string) => {
        return { line: `- note, 2026-10-12 (you): ${title}: text`, title };
    };

    it("come last, one line each under their preamble, and taint the send", async () => {
        const result = await compose({ ruleFiles: [rule()], skills: [skill()], teamNotes: [note("First"), note("Second")] });

        expect(result.sent.map((entry) => entry.kind)).toEqual(["rule_file", "skill", "team_note", "team_note"]);
        expect(result.text).toContain("\n\nTEAM NOTES: written by members of this project.");
        expect(result.text).toContain("First: text\n- note, 2026-10-12 (you): Second: text");
        expect(result.text.match(/TEAM NOTES/gu)).toHaveLength(1);
        expect(result.tainted).toBe(true);
        await expect(compose({ ruleFiles: [rule()], skills: [skill()] })).resolves.toMatchObject({ tainted: false });
    });

    it("stay within the shared budget, whole lines only, and never push out the entries above", async () => {
        const many = Array.from({ length: 120 }, (_, index) => note(`${String(index)} ${"x".repeat(1500)}`));
        const result = await compose({ skills: [skill()], teamNotes: many });

        expect(encoded(result.text)).toBeLessThanOrEqual(HOST_CONTEXT_MAX_BYTES);
        expect(result.sent[0]?.kind).toBe("skill");
        expect(result.omitted.length).toBeGreaterThan(0);
        expect(result.omitted.every((entry) => entry.kind === "team_note")).toBe(true);
    });
});
