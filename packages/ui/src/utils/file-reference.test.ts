import { describe, expect, it } from "vitest";

import { fileOfCode, fileOfHref, filesMeant, isInFolder } from "./file-reference";

describe(fileOfCode, () => {
    it.each([
        ["src/features/a.tsx", { path: "src/features/a.tsx" }],
        ["src/a.ts:42", { line: 42, path: "src/a.ts" }],
        ["src/a.ts:42:7", { line: 42, path: "src/a.ts" }],
        ["a.ts:42-50", { endLine: 50, line: 42, path: "a.ts" }],
        ["./docs/chat.mdx#L4-L9", { endLine: 9, line: 4, path: "./docs/chat.mdx" }],
        ["/Users/me/repo/src/a.rs:3", { line: 3, path: "/Users/me/repo/src/a.rs" }],
        [String.raw`C:\repo\src\a.cs:3`, { line: 3, path: "C:/repo/src/a.cs" }],
        ["src/routes/(chat)/chat/$threadId.tsx", { path: "src/routes/(chat)/chat/$threadId.tsx" }],
        ["services/api/Dockerfile", { path: "services/api/Dockerfile" }],
        ["package.json", { path: "package.json" }],
        ["config/.env", { path: "config/.env" }],
    ])("reads %s as a file", (code, reference) => {
        expect(fileOfCode(code)).toEqual(reference);
    });

    it.each([
        "pnpm test src/a.ts --watch",
        "console.log",
        "example.com",
        "user.name",
        "v1.2.3",
        "https://example.com/a.ts",
        "**/*.ts",
        "and/or",
        "application/json",
        "foo.bar()",
        "--config=a.json",
        "src/",
        "12:30",
        "",
        " a.ts",
        `${"a".repeat(500)}.ts`,
    ])("leaves %j alone", (code) => {
        expect(fileOfCode(code)).toBeUndefined();
    });
});

describe(fileOfHref, () => {
    it("reads a path the agent linked, encoded or not, and no web address", () => {
        expect(fileOfHref("src/my%20file.xyz#L4")).toEqual({ line: 4, path: "src/my file.xyz" });
        expect(fileOfHref("file:///Users/me/a.ts:9")).toEqual({ line: 9, path: "/Users/me/a.ts" });
        expect(fileOfHref("%E0%A4%A.ts")).toEqual({ path: "%E0%A4%A.ts" });

        for (const href of ["https://example.com/a.ts", "mailto:a@b.ts", "//example.com/a.ts", "#section", "/chat/123", "a.ts?x=1", "src/"]) {
            expect(fileOfHref(href)).toBeUndefined();
        }
    });
});

describe(filesMeant, () => {
    const known = ["a.ts", "web/src/a.ts", "web/src/data.ts", "api/src/a.ts"];

    it("finds the exact file, the ones a short name is the end of, and the one a whole path ends in", () => {
        expect(filesMeant("./web/src/a.ts", known)).toEqual(["web/src/a.ts"]);
        expect(filesMeant("a.ts", known)).toEqual(["a.ts"]);
        expect(filesMeant("src/a.ts", known)).toEqual(["web/src/a.ts", "api/src/a.ts"]);
        // Not by letters alone: `data.ts` does not end in the file `a.ts`.
        expect(filesMeant("ta.ts", known)).toEqual([]);
        expect(filesMeant("/Users/me/repo/web/src/a.ts", known)).toEqual(["web/src/a.ts"]);
    });
});

describe(isInFolder, () => {
    it("tells a file of the folder from one of the same name in another repository", () => {
        expect(isInFolder("/Users/me/repo/package.json", "package.json", "repo")).toBe(true);
        expect(isInFolder("/Users/me/other/package.json", "package.json", "repo")).toBe(false);
        expect(isInFolder("/Users/me/repo.neore-worktrees/0a1b2c3d/src/a.ts", "src/a.ts", undefined)).toBe(true);
        expect(isInFolder("/Users/me/repo/package.json", "package.json", undefined)).toBe(false);
    });
});
