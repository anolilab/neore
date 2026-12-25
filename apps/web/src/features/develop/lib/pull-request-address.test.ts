import { describe, expect, it } from "vitest";

import { parsePullRequestAddresses } from "./pull-request-address";

describe("parsePullRequestAddresses", () => {
    it("reads owner/name#number entries in any separator", () => {
        expect(parsePullRequestAddresses("octo/hello#7, octo/world#12\nacme/x#1")).toEqual([
            { number: 7, repository: "octo/hello" },
            { number: 12, repository: "octo/world" },
            { number: 1, repository: "acme/x" },
        ]);
    });

    it("reads a repository on another server, and links, each under the host it names", () => {
        expect(
            parsePullRequestAddresses(
                "git.example.com/group/sub/hello!7 git.example.com:8443/group/hello#8 https://github.com/octo/hello/pull/9 https://git.example.com/group/hello/-/merge_requests/10/diffs",
            ),
        ).toEqual([
            { number: 7, repository: "git.example.com/group/sub/hello" },
            { number: 8, repository: "git.example.com:8443/group/hello" },
            { number: 9, repository: "octo/hello" },
            { number: 10, repository: "git.example.com/group/hello" },
        ]);
    });

    it("returns nothing for an empty input and null for any token it does not understand", () => {
        expect(parsePullRequestAddresses(" ".repeat(3))).toEqual([]);
        expect(parsePullRequestAddresses("octo/hello#7 nope")).toBeNull();
        expect(parsePullRequestAddresses("https://example.com/octo/hello/pull/7")).toBeNull();
        expect(parsePullRequestAddresses("../etc#1")).toBeNull();
        expect(parsePullRequestAddresses("git.example.com/hello#1")).toBeNull();
        expect(parsePullRequestAddresses("group/sub/hello#1")).toBeNull();
    });
});
