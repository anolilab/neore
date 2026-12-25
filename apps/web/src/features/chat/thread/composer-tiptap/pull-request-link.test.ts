import { describe, expect, it } from "vitest";

import { parsePullRequestLink } from "./pull-request-link";

describe("parsePullRequestLink", () => {
    it.each([
        ["https://github.com/octo/hello/pull/12", "octo/hello#12"],
        ["https://www.github.com/octo/hello/pull/12", "octo/hello#12"],
        ["https://github.com/octo/hello/pull/12/", "octo/hello#12"],
        ["https://github.com/octo/hello/pull/12/files", "octo/hello#12"],
        ["https://github.com/octo/hello/pull/12/commits", "octo/hello#12"],
        ["https://github.com/octo/hello/pull/12/commits/0123abc", "octo/hello#12"],
        ["https://github.com/octo/hello.js/pull/7", "octo/hello.js#7"],
        ["https://github.com/Octo-Cat/Hello_World/pull/007", "Octo-Cat/Hello_World#7"],
        ["https://gitlab.com/group/sub/hello/-/merge_requests/12", "gitlab.com/group/sub/hello!12"],
        ["https://git.example.com:8443/group/hello/-/merge_requests/12/diffs", "git.example.com:8443/group/hello!12"],
        ["https://dev.azure.com/acme/My%20Shop/_git/web/pullrequest/12", "dev.azure.com/acme/My%20Shop/web#12"],
    ])("reads %s", (url, label) => {
        // The link stays as written; only the label is derived.
        expect(parsePullRequestLink(url)).toEqual({ label, url });
    });

    it.each([
        ["a link to an issue", "https://github.com/octo/hello/issues/12"],
        ["a link to a comment on it", "https://github.com/octo/hello/pull/12#issuecomment-1"],
        ["a link with a query", "https://github.com/octo/hello/pull/12?diff=split"],
        ["a plain-http link", ["http", "//github.com/octo/hello/pull/12"].join(":")],
        ["another host", "https://github.evil.example/octo/hello/pull/12"],
        ["a look-alike host", "https://github.com.evil.example/octo/hello/pull/12"],
        ["a host with a user", "https://github.com@evil.example/octo/hello/pull/12"],
        ["a host with a port", "https://github.com:8443/octo/hello/pull/12"],
        ["a merge request on a name that is no server", "https://localhost/octo/hello/-/merge_requests/12"],
        ["an unknown tab of a merge request", "https://gitlab.com/octo/hello/-/merge_requests/12/anything"],
        ["a comment on a merge request", "https://gitlab.com/octo/hello/-/merge_requests/12#note_1"],
        ["pull request zero", "https://github.com/octo/hello/pull/0"],
        ["a number past the safe range", "https://github.com/octo/hello/pull/99999999999999999"],
        ["a repository named .. ", "https://github.com/octo/../pull/12"],
        ["an unknown tab", "https://github.com/octo/hello/pull/12/anything"],
        ["a link with text around it", "see https://github.com/octo/hello/pull/12"],
        ["a link with a trailing space", "https://github.com/octo/hello/pull/12 "],
        ["a link with a line break after it", "https://github.com/octo/hello/pull/12\nmore"],
        ["markup in the repository", 'https://github.com/octo/"onmouseover=x/pull/12'],
        ["no text", ""],
    ])("refuses %s", (_label, text) => {
        expect(parsePullRequestLink(text)).toBeNull();
    });
});
