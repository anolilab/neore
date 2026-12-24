import { describe, expect, it } from "vitest";

import { validateIssuesSearch } from "./issues-search";

const REPO = { repository: "octo/hello" };

describe("validateIssuesSearch", () => {
    it("keeps a well-formed address", () => {
        const search = { assignee: "@none", author: "@me", labels: ["bug", "help wanted"], number: 12, q: "crash", state: "closed" as const, ...REPO };

        expect(validateIssuesSearch(search)).toEqual(search);
    });

    it.each([
        ["filters without a repository", { author: "ada", state: "closed" }, {}],
        ["a person that is not a login", { ...REPO, assignee: "ada is:pr", author: "@none" }, REPO],
        ["a state it does not know, and the default one", { ...REPO, state: "open" }, REPO],
        ["blank text", { ...REPO, q: "  " }, REPO],
        ["text the router read as a number", { ...REPO, q: 404 }, { ...REPO, q: "404" }],
        ["one label given on its own", { ...REPO, labels: "bug" }, { ...REPO, labels: ["bug"] }],
        ["labels that are empty, repeated or no text", { ...REPO, labels: ["bug", "", "bug", 3] }, { ...REPO, labels: ["bug"] }],
        ["a number that is no issue", { ...REPO, number: -1 }, REPO],
    ])("reads %s", (_name, search, expected) => {
        expect(validateIssuesSearch(search)).toEqual(expected);
    });
});
