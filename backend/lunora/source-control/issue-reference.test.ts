import { describe, expect, it } from "vitest";

import type { IssueLink } from "./issue-reference";
import { isIssueOf, issueLinksInText, issuePartsOf, issueReferenceOf, parseIssueLink, parseIssueQuery, readAgentIssueLink } from "./issue-reference";

describe("an issue link", () => {
    it.each([
        ["https://github.com/Octo/Hello/issues/12", "octo/hello#12", "https://github.com/octo/hello/issues/12"],
        ["https://www.github.com/octo/hello/issues/12/?x=1#issuecomment-2", "octo/hello#12", "https://github.com/octo/hello/issues/12"],
        ["https://dev.azure.com/acme/My%20Shop/_workitems/edit/7", "acme/my%20shop#7", "https://dev.azure.com/acme/my%20shop/_workitems/edit/7"],
        ["https://gitlab.com/group/sub/Project/-/issues/7", "group/sub/project#7", "https://gitlab.com/group/sub/project/-/issues/7"],
        ["https://git.acme.dev:8443/group/project/-/work_items/7", "group/project#7", "https://git.acme.dev:8443/group/project/-/issues/7"],
        ["https://linear.app/Acme/issue/eng-12/fix-the-login", "ENG-12", "https://linear.app/acme/issue/ENG-12"],
        ["https://acme.atlassian.net/browse/ENG-12", "ENG-12", "https://acme.atlassian.net/browse/ENG-12"],
        ["https://acme.atlassian.net/jira/software/projects/ENG/boards/1?selectedIssue=ENG-12", "ENG-12", "https://acme.atlassian.net/browse/ENG-12"],
        ["https://acme.atlassian.net/jira/software/c/projects/ENG/issues/ENG-12", "ENG-12", "https://acme.atlassian.net/browse/ENG-12"],
    ])("reads %s", (link, reference, url) => {
        const issue = parseIssueLink(link);

        expect(issue && { reference: issueReferenceOf(issue), url: issue.url }).toStrictEqual({ reference, url });
    });

    it.each([
        "https://github.com/octo/hello/pull/12",
        // eslint-disable-next-line unicorn/prefer-https -- the refusal of plain http is what this row checks
        "http://github.com/octo/hello/issues/12",
        "https://user:secret@gitlab.com/group/project/-/issues/7",
        "https://gitlab.com/project/-/issues/7",
        "https://gitlab.com/groups/group/-/work_items/7",
        "https://gitlab.com/group/project/-/merge_requests/7",
        "https://github.com.evil.test/octo/hello/issues/12",
        "https://acme.atlassian.net/wiki/spaces/ENG",
        "https://linear.app/acme/project/eng-12",
        "not a link",
    ])("refuses %s", (link) => {
        expect(parseIssueLink(link)).toBeNull();
    });

    it("is found inside prose and Markdown, each once, up to the limit", () => {
        const text = [
            "see https://github.com/octo/hello/issues/1, and [again](https://github.com/octo/hello/issues/1).",
            "<https://github.com/octo/hello/issues/2> https://github.com/octo/hello/issues/3",
        ].join("\n");

        expect(issueLinksInText(text, 2).map((issue) => issue.key)).toStrictEqual(["octo/hello#1", "octo/hello#2"]);
    });

    it.each(["„%“", "%。", "%を見て", "%…", "siehe %, danke", "**%**"])("is found in %s", (sentence) => {
        const link = "https://github.com/octo/hello/issues/12";

        expect(
            issueLinksInText(
                sentence.replace("%", () => link),
                5,
            ).map((issue) => issue.url),
        ).toStrictEqual([link]);
    });

    it("is found with its scheme in capitals", () => {
        expect(issueLinksInText("HTTPS://github.com/octo/hello/issues/12", 5)).toHaveLength(1);
    });

    it("is not read from a masked address", () => {
        const masked = "\u{27E6}N0123abcd\u{27E7}";

        expect(issueLinksInText(`https://${masked}.atlassian.net/browse/ENG-1 https://github.com/octo/hello/issues/1${masked}`, 5)).toStrictEqual([]);
    });
});

describe("the repository an issue page belongs to", () => {
    const isOf = (link: string, repo: string): boolean => isIssueOf(parseIssueLink(link) as IssueLink, { number: 7, repository: repo });

    it.each([
        ["https://github.com/octo/hello/issues/7", "Octo/Hello"],
        ["https://gitlab.com/group/sub/project/-/issues/7", "gitlab.com/group/sub/project"],
        ["https://git.example.com:8443/gitlab/group/project/-/work_items/7", "git.example.com:8443/gitlab/group/project"],
        // Work items belong to the project, whichever of its repositories is open.
        ["https://dev.azure.com/acme/My%20Project/_workitems/edit/7", "dev.azure.com/acme/My%20Project/web"],
    ])("is told for %s", (link, repo) => {
        expect(isOf(link, repo)).toBe(true);
    });

    it.each([
        ["https://github.com/octo/hello/issues/8", "octo/hello"],
        ["https://github.com/octo/other/issues/7", "octo/hello"],
        ["https://gitlab.com/octo/hello/-/issues/7", "octo/hello"],
        ["https://gitlab.com/group/sub/-/issues/7", "gitlab.com/group/sub/project"],
        ["https://git.example.com/group/project/-/issues/7", "gitlab.com/group/project"],
        ["https://dev.azure.com/acme/Other/_workitems/edit/7", "dev.azure.com/acme/My%20Project/web"],
    ])("is not %s for another issue's repository", (link, repo) => {
        expect(isOf(link, repo)).toBe(false);
    });
});

describe("a link an agent gives", () => {
    it.each([
        "https://github.com/octo/hello/issues/12",
        "https://www.github.com/octo/hello/issues/12",
        "https://gitlab.com/group/project/-/issues/7",
        "https://linear.app/acme/issue/ENG-12",
        "https://acme.atlassian.net/browse/ENG-12",
    ])("may link %s", (link) => {
        expect(readAgentIssueLink(link)).toStrictEqual({ issue: parseIssueLink(link) });
    });

    it.each([
        ["https://git.acme.dev/group/project/-/issues/7", "unsupported_host"],
        ["https://gitlab.com.evil.test/group/project/-/issues/7", "unsupported_host"],
        ["https://gitlab.com:8443/group/project/-/issues/7", "unsupported_host"],
        ["https://github.com.evil.test/group/project/-/issues/7", "unsupported_host"],
        ["https://atlassian.net.evil.test/group/project/-/issues/7", "unsupported_host"],
        ["https://evil-atlassian.net/group/project/-/issues/7", "unsupported_host"],
        ["https://acme.atlassian.net:8443/group/project/-/issues/7", "unsupported_host"],
        // A Cyrillic letter that looks like a Latin one.
        ["https://g\u{456}tlab.com/group/project/-/issues/7", "unsupported_host"],
        ["https://linear.app.evil.test/acme/issue/ENG-12", "not_an_issue"],
        ["https://acme.atlassian.net.evil.test/browse/ENG-12", "not_an_issue"],
        ["https://\u{27E6}N0123abcd\u{27E7}.atlassian.net/browse/ENG-12", "not_an_issue"],
        ["https://github.com/octo/hello/pull/12", "not_an_issue"],
    ])("refuses %s", (link, refusal) => {
        expect(readAgentIssueLink(link)).toStrictEqual({ refusal });
    });
});

it.each([
    ["octo/hello#12", { number: 12, repository: "octo/hello" }],
    ["my-group/my-project#12", { number: 12, repository: "my-group/my-project" }],
    ["ENG-12", { number: 12, repository: "ENG" }],
])("%s is made of its project and number", (reference, parts) => {
    expect(issuePartsOf(reference)).toStrictEqual(parts);
});

describe("an issue search query", () => {
    it.each([
        ["12", { number: 12 }],
        [" #12 ", { number: 12 }],
        ["Issue #12", { number: 12 }],
        ["pr 12", null],
        ["Octo/Hello#12", { key: "octo/hello#12" }],
        ["group/sub/project#12", { key: "group/sub/project#12" }],
        ["GitLab.com/group/sub/project#12", { hostOrigin: "https://gitlab.com", key: "group/sub/project#12" }],
        ["ENG-12", { key: "eng-12" }],
        ["https://linear.app/acme/issue/ENG-12", { key: "eng-12", url: "https://linear.app/acme/issue/ENG-12" }],
        ["fix 12", null],
        ["ENG-12 login", null],
        ["#0", null],
        ["https://github.com/octo/hello/pull/12", null],
    ])("reads %s", (query, expected) => {
        expect(parseIssueQuery(query)).toStrictEqual(expected);
    });
});
