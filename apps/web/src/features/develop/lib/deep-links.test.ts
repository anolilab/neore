import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { commitUrl, diffFileLink, diffLineUrl, pathAnchor } from "./deep-links";

const PULL = "https://github.com/octo/hello/pull/7";
const SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

describe("commitUrl", () => {
    it("points at the commit page of the same repository", () => {
        expect(commitUrl(PULL, SHA)).toBe(`https://github.com/octo/hello/commit/${SHA}`);
    });

    it("keeps the host's own origin", () => {
        expect(commitUrl("https://git.example.test/team/app/pull/12/", SHA)).toBe(`https://git.example.test/team/app/commit/${SHA}`);
    });

    it.each([
        ["no address", undefined],
        ["a plain-http address", ["http", "://github.com/octo/hello/pull/7"].join("")],
        ["a page that is not a pull request", "https://github.com/octo/hello/issues/7"],
        ["text", "not a url"],
    ])("gives nothing for %s", (_name, pullUrl) => {
        expect(commitUrl(pullUrl, SHA)).toBeUndefined();
    });

    it.each([
        ["https://git.example.test/group/sub/app/-/merge_requests/12", `https://git.example.test/group/sub/app/-/commit/${SHA}`],
        ["https://git.example.test/acme/shop/_git/web/pullrequest/12", `https://git.example.test/acme/shop/_git/web/commit/${SHA}`],
    ])("follows the form of %s", (pullUrl, url) => {
        expect(commitUrl(pullUrl, SHA)).toBe(url);
    });

    it("gives nothing for a commit id that is not hex", () => {
        expect(commitUrl(PULL, "../../x")).toBeUndefined();
    });
});

describe("pathAnchor", () => {
    it("is the hash each kind of page names a file by, and nothing where a page has no address for a line", async () => {
        const sha = (algorithm: string) => createHash(algorithm).update("src/a.ts").digest("hex");

        await expect(pathAnchor("src/a.ts", "pull")).resolves.toBe(`diff-${sha("sha256")}`);
        await expect(pathAnchor("src/a.ts", "merge_request")).resolves.toBe(sha("sha1"));
        await expect(pathAnchor("src/a.ts", "pullrequest")).resolves.toBeUndefined();
        await expect(pathAnchor("src/a.ts", undefined)).resolves.toBeUndefined();
    });
});

describe("diffFileLink", () => {
    it("points at the files page of the pull request, which lists the same files and line numbers as the displayed patch", () => {
        expect(diffFileLink(PULL, "diff-abc123")).toBe(`${PULL}/files#diff-abc123`);
    });

    it("keeps the host's own origin and drops a trailing slash", () => {
        expect(diffFileLink("https://git.example.test/team/app/pull/12/", "diff-abc123")).toBe("https://git.example.test/team/app/pull/12/files#diff-abc123");
    });

    it("gives nothing when the pull request address has no known shape", () => {
        expect(diffFileLink("https://github.com/octo/hello", "diff-abc123")).toBeUndefined();
    });
});

describe("diffLineUrl", () => {
    const fileLink = `${PULL}/files#diff-abc123`;

    it("links a new-side line with R", () => {
        expect(diffLineUrl(fileLink, { line: 12, place: { new: 12, old: 9 }, side: "new" })).toBe(`${fileLink}R12`);
    });

    it("names a line by its place in both files where the page counts both", () => {
        const file = diffFileLink("https://git.example.test/group/app/-/merge_requests/12", "abc123") ?? "";

        expect(diffLineUrl(file, { line: 12, place: { new: 12, old: 9 }, side: "new" })).toBe(
            "https://git.example.test/group/app/-/merge_requests/12/diffs#abc123_9_12",
        );
    });

    it("uses L for the old side", () => {
        expect(diffLineUrl(fileLink, { line: 3, place: { new: 5, old: 3 }, side: "old" })).toBe(`${fileLink}L3`);
    });

    it("builds no link from an address whose /pull/N is in the query or the fragment, not the path", () => {
        expect(commitUrl("https://github.com/team/repo?next=/pull/7", SHA)).toBeUndefined();
        expect(commitUrl("https://github.com/team/repo#/pull/7", SHA)).toBeUndefined();
        expect(diffFileLink("https://github.com/team/repo?next=/pull/7", "diff-abc")).toBeUndefined();
    });
});
