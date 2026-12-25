import { describe, expect, it } from "vitest";

import { isOnServer, isServerRepo, pathOnServer, serverAddressOf, serverHostOf } from "./repo-address";

describe("a repository's address", () => {
    it("names a server by its host, port and folder", () => {
        expect(serverAddressOf({ basePath: "", origin: "https://gitlab.com" })).toBe("gitlab.com");
        expect(serverAddressOf({ basePath: "/gitlab", origin: "https://example.com:8443" })).toBe("example.com:8443/gitlab");
    });

    it.each([
        ["octo/hello.js", null],
        ["octo", null],
        ["", null],
        ["GitLab.com/group/project", "gitlab.com"],
        ["example.com:8443/gitlab/group/project", "example.com:8443"],
    ])("reads the host of %s", (address, host) => {
        expect(serverHostOf(address)).toBe(host);
    });

    it.each([
        ["gitlab.com/group/project", "gitlab.com", "group/project"],
        ["GitLab.com/Group/project", "gitlab.com", "Group/project"],
        ["example.com/gitlab/group/project", "example.com/gitlab", "group/project"],
        ["gitlab.com.evil.test/group/project", "gitlab.com", null],
        ["example.com/gitlabs/group/project", "example.com/gitlab", null],
        ["group/project", "gitlab.com", null],
    ])("finds the path of %s on %s", (address, server, path) => {
        expect(pathOnServer(address, server)).toBe(path);
    });

    it("holds a server's own address, with no path", () => {
        expect(isOnServer("gitlab.com", "gitlab.com")).toBe(true);
        expect(pathOnServer("gitlab.com", "gitlab.com")).toBe("");
    });

    it.each([
        ["gitlab.com/group/sub/project", true],
        ["git.example.com:8443/acme/My%20Shop/web", true],
        ["gitlab.com/project", false],
        ["octo/hello", false],
        // The same server under a second name: its rows would be other rows.
        ["gitlab.com:443/group/project", false],
        ["gitlab.com./group/project", false],
        ["gitlab.com/group/../project", false],
        ["gitlab.com/group/%2e%2E/project", false],
        ["gitlab.com/group/a b", false],
    ])("takes %s as a repository on a server: %s", (address, expected) => {
        expect(isServerRepo(address)).toBe(expected);
    });
});
