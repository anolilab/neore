import { describe, expect, it } from "vitest";

import { parsePullRequestReference } from "./pr-reference";

describe("parsePullRequestReference", () => {
    it.each([
        ["4127", { number: 4127 }],
        ["#4127", { number: 4127 }],
        ["pr 4127", { number: 4127 }],
        ["PR #4127", { number: 4127 }],
        ["  12  ", { number: 12 }],
        ["99999999999", { number: 99_999_999_999 }],
        ["Octo/Hello#12", { number: 12, repository: "octo/hello" }],
        ["https://github.com/octo/hello/pull/12", { number: 12, repository: "octo/hello" }],
        ["https://github.com/octo/hello/pull/12/files", { number: 12, repository: "octo/hello" }],
        ["https://github.com/octo/hello.js/pull/12/commits/", { number: 12, repository: "octo/hello.js" }],
        ["https://github.com/octo/hello/pull/12?w=1#discussion", { number: 12, repository: "octo/hello" }],
        ["HTTPS://GitHub.com/octo/hello/pull/12", { number: 12, repository: "octo/hello" }],
        ["https://www.github.com/octo/hello/pull/12", { number: 12, repository: "octo/hello" }],
        ["!4127", { number: 4127 }],
        ["mr 4127", { number: 4127 }],
        ["GitLab.com/Group/sub/project!12", { number: 12, repository: "gitlab.com/group/sub/project" }],
        ["gitlab.com/group/project#12", { number: 12, repository: "gitlab.com/group/project" }],
        ["https://gitlab.com/Group/project/-/merge_requests/12/diffs", { number: 12, repository: "gitlab.com/group/project" }],
        ["https://dev.azure.com/acme/My%20Shop/_git/web/pullrequest/12", { number: 12, repository: "dev.azure.com/acme/my%20shop/web" }],
        ["https://github.com/octo/hello/pull/12/commits/0123abc", { number: 12, repository: "octo/hello" }],
    ])("reads %j", (query, expected) => {
        expect(parsePullRequestReference(query)).toStrictEqual(expected);
    });

    it.each([
        "fix 4127 tests",
        "",
        "#",
        "0",
        "pr",
        "4127 4128",
        "octo#12",
        "-octo/hello#12",
        "octo/..#12",
        "gitlab.com/project!12",
        "group/sub/project!12",
        "https://example.com/octo/hello/pull/12",
        "https://github.com/octo/hello/issues/12",
        "https://github.com/octo/hello/pull/12/files/extra",
        "https://gist.github.com/octo/hello/pull/12",
        // eslint-disable-next-line unicorn/prefer-https -- the plain-HTTP link is the case under test
        "http://github.com/octo/hello/pull/12",
        "99999999999999999",
        "https://github.com/octo/hello/pull/12#discussion please check",
        "https://github.com/octo/hello/pull/12?w=1 and more",
    ])("ignores %j", (query) => {
        expect(parsePullRequestReference(query)).toBeNull();
    });
});
