import { describe, expect, it } from "vitest";

import { gitAddress, normalisedRemote } from "./remote";
import { repoKeyOf } from "./repo-key";

const HASH = /^[0-9a-f]{32}$/u;

describe(normalisedRemote, () => {
    it.each([
        ["https://github.com/acme/app.git", "github.com/acme/app"],
        ["https://github.com/acme/app", "github.com/acme/app"],
        ["https://GitHub.com/acme/app/", "github.com/acme/app"],
        ["https://user:token@github.com/acme/app.git", "github.com/acme/app"],
        ["https://github.com:443/acme/app.git/", "github.com/acme/app"],
        ["git@github.com:acme/app.git", "github.com/acme/app"],
        ["github.com:acme/app", "github.com/acme/app"],
        ["ssh://git@github.com/acme/app.git", "github.com/acme/app"],
        ["ssh://git@github.com:22/acme/app.git", "github.com/acme/app"],
        ["ssh://git@host.example:2222/acme/app.git", "host.example:2222/acme/app"],
        ["https://gitlab.com/group/sub/app.git\n", "gitlab.com/group/sub/app"],
        ["https://github.com/Acme/App.git", "github.com/Acme/App"],
    ])("reads %s as %s", (address, expected) => {
        expect(normalisedRemote(address)).toBe(expected);
    });

    it.each(["", "/srv/git/app.git", "../app.git", "file:///srv/git/app.git", "https://github.com/", "ext::sh -c id"])("names no repository for %s", (address) => {
        expect(normalisedRemote(address)).toBeUndefined();
    });
});

describe(gitAddress, () => {
    it("takes https and ssh addresses of the known hosts, rebuilt without anything else in them", () => {
        expect(gitAddress("https://github.com/acme/app")).toStrictEqual({ ssh: false, url: "https://github.com/acme/app.git" });
        expect(gitAddress("git@github.com:acme/app.git")).toStrictEqual({ ssh: true, url: "ssh://git@github.com/acme/app.git" });
        expect(gitAddress("ssh://someone@gitlab.com/acme/app.git")).toStrictEqual({ ssh: true, url: "ssh://git@gitlab.com/acme/app.git" });
        expect(gitAddress("https://acme@dev.azure.com/acme/shop/_git/app")).toStrictEqual({ ssh: false, url: "https://dev.azure.com/acme/shop/_git/app" });
    });

    it.each(["https://user:token@github.com/acme/app.git", "https://example.com/acme/app.git", "git@-oProxyCommand=id:acme/app", "ssh://git@github.com:2222/acme/app.git", "/srv/app.git", "ext::sh -c id", "git@dev.azure.com:acme/shop/_git/app"])("refuses %s", (address) => {
        expect(gitAddress(address)).toBeUndefined();
    });
});

describe(repoKeyOf, () => {
    it("is one value for every spelling of a repository, another for each account, and holds nothing of the address", () => {
        const [mine, theirs] = ["0a".repeat(32), "0b".repeat(32)] as const;
        const key = repoKeyOf(mine, "https://github.com/acme/app.git");

        expect(key).toMatch(HASH);
        expect(repoKeyOf(mine, "git@github.com:acme/app")).toBe(key);
        expect(repoKeyOf(theirs, "https://github.com/acme/app.git")).not.toBe(key);
        expect(repoKeyOf(mine, "/srv/app.git")).toBeUndefined();
    });
});
