import { describe, expect, it } from "vitest";

import { parsePullRequestUrl } from "./pull-request-url";

describe(parsePullRequestUrl, () => {
    it.each([
        ["https://github.com/octo/hello.js/pull/7", "octo/hello.js", 7],
        ["https://www.github.com/octo/hello/pull/7/files", "octo/hello", 7],
        ["https://gitlab.com/group/sub/project/-/merge_requests/12", "gitlab.com/group/sub/project", 12],
        ["https://gitlab.com/group/project/-/merge_requests/12/diffs?tab=x#note_1", "gitlab.com/group/project", 12],
        ["https://example.com:8443/gitlab/group/project/-/merge_requests/3", "example.com:8443/gitlab/group/project", 3],
        ["https://dev.azure.com/acme/My%20Shop/_git/web/pullrequest/5", "dev.azure.com/acme/My%20Shop/web", 5],
        // The project is left out where the repository bears its name.
        ["https://dev.azure.com/acme/_git/web/pullrequest/5?_a=files", "dev.azure.com/acme/web/web", 5],
    ])("reads %s", (link, repo, number) => {
        expect(parsePullRequestUrl(link)).toEqual({ number, repository: repo });
    });

    it.each([
        // eslint-disable-next-line unicorn/prefer-https -- the plain-HTTP link is the case under test
        "http://github.com/octo/hello/pull/7",
        "https://user:secret@gitlab.com/group/project/-/merge_requests/12",
        "https://github.com/octo/hello/pull/0",
        "https://github.com/octo/hello/issues/7",
        "https://github.com/octo/hello/-/merge_requests/7",
        "https://gitlab.com/project/-/merge_requests/12",
        "https://gitlab.com/group/../project/-/merge_requests/12/-/x",
        "https://localhost/group/project/-/merge_requests/12",
        "https://dev.azure.com/acme/shop/_git/web/commit/5",
        "not a link",
    ])("refuses %s", (link) => {
        expect(parsePullRequestUrl(link)).toBeNull();
    });
});
