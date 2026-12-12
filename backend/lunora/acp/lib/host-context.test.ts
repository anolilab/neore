import { describe, expect, it } from "vitest";

import type { RuleFile } from "../../projects/rule-files";
import { HOST_CONTEXT_MAX_BYTES } from "./constants";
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

    it("scans each glob pattern raw: a credential in a pattern is replaced, and the quoted list stays well formed", async () => {
        const token = `ghp_${"a1B2c3D4e5".repeat(3)}`;
        const result = await compose({ ruleFiles: [rule({ globs: [`src/${token}/*.ts`, "docs/*.md"], id: "g", mode: "glob" })] });

        expect(result.text).not.toContain(token);
        expect(result.sent[0]?.redacted).toBe(true);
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
        expect(result.text).toContain("- SQL style: When writing SQL");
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

    it("gives the header of the auto list to the first line that fits", async () => {
        const result = await compose({
            ruleFiles: [
                rule({ content: "a", description: "d".repeat(HOST_CONTEXT_MAX_BYTES), id: "a1", mode: "auto", title: "Too long" }),
                rule({ content: "b", description: "short", id: "a2", mode: "auto", title: "Fits" }),
            ],
        });

        expect(result.text).toContain("Instruction files kept in the app");
        expect(result.text).toContain("- Fits: short");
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

        expect(second.digest).not.toBe(first.digest);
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
