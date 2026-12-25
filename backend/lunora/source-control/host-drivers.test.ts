import { describe, expect, it } from "vitest";

import type { HostServer } from "./host-drivers";
import { driverForAddress, filedRepoOf, hostOriginOf, serverOf } from "./host-drivers";

const ROOT: HostServer = { basePath: "", kind: "gitlab", origin: "https://example.com" };
const MOUNTED: HostServer = { basePath: "/gitlab", kind: "gitlab", origin: "https://example.com" };
const ACME: HostServer = { basePath: "/acme", kind: "azure", origin: "https://dev.azure.com" };
const SERVERS = [ROOT, MOUNTED, ACME];

describe("the server a repository is on", () => {
    it.each([
        ["example.com/group/project", ROOT],
        // One server can be mounted under another's origin: the longer address is the closer one.
        ["example.com/gitlab/group/project", MOUNTED],
        ["Dev.Azure.com/ACME/shop/web", ACME],
        ["dev.azure.com/other/shop/web", undefined],
        ["example.com.evil.test/group/project", undefined],
        ["octo/hello", undefined],
    ])("finds the one of %s", (address, server) => {
        expect(serverOf(SERVERS, address)).toBe(server);
    });

    it.each([
        ["octo/hello", "github", "https://github.com/octo/hello/pull/3"],
        ["example.com/gitlab/group/project", "gitlab", "https://example.com/gitlab/group/project/-/merge_requests/3"],
        ["dev.azure.com/acme/shop/web", "azure", "https://dev.azure.com/acme/shop/_git/web/pullrequest/3"],
    ])("links a pull request of %s with or without a connection", (repo, kind, url) => {
        for (const servers of [SERVERS, []]) {
            const driver = driverForAddress(servers, repo);

            expect(driver.kind).toBe(kind);
            expect(driver.pullRequestUrl({ number: 3, repository: repo })).toBe(url);
        }
    });

    it("files a draft under one spelling of a server's repository, and GitHub's as it always was", () => {
        expect(filedRepoOf("example.com/Group/Project")).toBe("example.com/group/project");
        expect(filedRepoOf("Octo/Hello")).toBe("Octo/Hello");
    });

    it("files rows under the host, never one host's under another's", () => {
        expect(hostOriginOf("octo/hello")).toBe("https://github.com");
        expect(hostOriginOf("example.com:8443/gitlab/group/project")).toBe("https://example.com:8443");
    });
});
