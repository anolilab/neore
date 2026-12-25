import { describe, expect, it } from "vitest";

import type { HostServer } from "./host-drivers";
import { repoUrlsOf } from "./repo-urls";

const SERVERS: HostServer[] = [
    { basePath: "", kind: "gitlab", origin: "https://git.example.com" },
    { basePath: "/gitlab", kind: "gitlab", origin: "https://git.example.com" },
    { basePath: "/acme", kind: "azure", origin: "https://dev.azure.com" },
];

describe(repoUrlsOf, () => {
    it.each([
        ["octo/hello", "https://github.com/octo/hello.git"],
        ["https://github.com/octo/hello", "https://github.com/octo/hello.git"],
        ["git@github.com:octo/hello.git", "https://github.com/octo/hello.git"],
        ["gitlab.com/group/sub/project", "https://gitlab.com/group/sub/project.git"],
        ["https://gitlab.com/group/sub/project", "https://gitlab.com/group/sub/project"],
        ["https://gitlab.com/group/project/-/merge_requests/4", "https://gitlab.com/group/project.git"],
        ["git@gitlab.com:group/sub/project.git", "https://gitlab.com/group/sub/project"],
        ["git.example.com/gitlab/group/project", "https://git.example.com/gitlab/group/project.git"],
        ["https://git.example.com/gitlab/group/project", "https://git.example.com/gitlab/group/project.git"],
        ["https://git.example.com/group/project", "https://git.example.com/group/project.git"],
        ["https://dev.azure.com/acme/shop/_git/web", "https://dev.azure.com/acme/shop/_git/web"],
        ["git@ssh.dev.azure.com:v3/acme/My%20Shop/web", "https://dev.azure.com/acme/My%20Shop/_git/web"],
        ["dev.azure.com/acme/shop/web", "https://acme.visualstudio.com/shop/_git/web"],
    ])("finds a project that lists %s as %s", (given, listed) => {
        expect(repoUrlsOf(SERVERS, given)).toContain(listed);
    });

    it("never takes one server's repository for another's", () => {
        expect(repoUrlsOf(SERVERS, "https://git.example.com/group/project").join(" ")).not.toContain("/gitlab/");
        expect(repoUrlsOf(SERVERS, "https://gitlab.com/octo/hello").join(" ")).not.toContain("github.com");
    });

    it.each(["", "not a repo", "mailto:a@b.c", "https://bitbucket.org/a/b", "https://gitlab.com/../x", "https://gitlab.com/a/b?c=d"])(
        "names nothing for %j",
        (given) => {
            expect(repoUrlsOf(SERVERS, given)).toEqual([]);
        },
    );
});
