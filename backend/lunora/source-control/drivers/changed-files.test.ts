/** How each host is asked for one changed file: where the path is looked up, and what names the content that is read. */
import { describe, expect, it } from "vitest";

import type { BoundRequesterConfig } from "../origin-fetch";
import { createBoundRequester } from "../origin-fetch";
import { BASE, driver as azureDriver, HEAD as AZURE_HEAD, organization, REF as AZURE_REF, REPO } from "./azure.fixtures";
import { githubDriver } from "./github";
import { createGitlabDriver } from "./gitlab";
import { fakeHost, HEAD, mergeRequest, MR, ORIGIN, page, REF, START } from "./gitlab-test-support";

const MAX = 20;
const AT = { baseBranch: "main", baseSha: START, headSha: HEAD };
const text = (value: unknown): string | undefined => (value instanceof Uint8Array ? new TextDecoder().decode(value) : undefined);

describe("github", () => {
    const REPO_REF = { number: 7, repository: "octo/hello" };
    const FILES = "/repos/octo/hello/pulls/7/files";
    const reader = githubDriver.changedFiles;
    const asked = (routes: Record<string, () => Response>) => {
        const sent: { accept: string | null; url: string }[] = [];
        const via: BoundRequesterConfig["via"] = async (input, init) => {
            const url = new URL(String(input));

            sent.push({ accept: new Headers(init?.headers).get("accept"), url: String(input) });

            return routes[url.pathname]?.() ?? Response.json({ message: "Not Found" }, { status: 404 });
        };

        return { request: createBoundRequester({ headers: githubDriver.headers, origin: "https://api.github.com", token: "t", via }), sent };
    };
    const listed = () =>
        Response.json([
            { filename: "src/a b#?.ts", sha: "a1", status: "modified" },
            { filename: "src/new.ts", previous_filename: "src/old.ts", sha: "b2", status: "renamed" },
            { filename: "gone.ts", sha: "c3", status: "removed" },
        ]);

    it.each([
        ["a path with characters an address would read", "src/a b#?.ts", "a1"],
        ["a renamed file by its new path", "src/new.ts", "b2"],
        ["not a renamed file by its old one", "src/old.ts", undefined],
        ["no content for a deleted file", "gone.ts", null],
        ["nothing for a path that climbs", "../../user", undefined],
    ])("finds %s on the page it was listed on", async (_name, path, id) => {
        const { request, sent } = asked({ [FILES]: listed });

        await expect(reader?.find(request, REPO_REF, AT, { page: 3, path })).resolves.toBe(id);
        expect(sent.map(({ url }) => url)).toEqual([`https://api.github.com${FILES}?page=3&per_page=100`]);
    });

    it("reads the bytes as they are, by their id, from the pull request's repository", async () => {
        const { request, sent } = asked({ "/repos/octo/hello/git/blobs/a1": () => new Response("one\ntwo\n") });

        expect(text(await reader?.readBlob(request, "octo/hello", "a1", MAX))).toBe("one\ntwo\n");
        expect(sent[0]?.accept).toBe("application/vnd.github.raw+json");
    });

    it("stops at the cap, whether the host names the size or not", async () => {
        const long = "x".repeat(MAX + 1);
        const { request } = asked({
            "/repos/octo/hello/git/blobs/named": () => new Response(long, { headers: { "content-length": String(long.length) } }),
            "/repos/octo/hello/git/blobs/unnamed": () => new Response(new Blob([long]).stream()),
        });

        await expect(reader?.readBlob(request, "octo/hello", "named", MAX)).resolves.toBe("too_large");
        await expect(reader?.readBlob(request, "octo/hello", "unnamed", MAX)).resolves.toBe("too_large");
    });

    it("reads a submodule's commit as no file, and leaves a refusal a refusal", async () => {
        const { request } = asked({ "/repos/octo/hello/git/blobs/locked": () => Response.json({ message: "Forbidden" }, { status: 403 }) });

        await expect(reader?.readBlob(request, "octo/hello", "commit", MAX)).resolves.toBeUndefined();
        await expect(reader?.readBlob(request, "octo/hello", "locked", MAX)).rejects.toMatchObject({ status: 403 });
    });

    it("does not follow the content to another host", async () => {
        const { request, sent } = asked({
            "/repos/octo/hello/git/blobs/a1": () => new Response(null, { headers: { location: "https://elsewhere.test/a1" }, status: 302 }),
        });

        await expect(reader?.readBlob(request, "octo/hello", "a1", MAX)).rejects.toMatchObject({ status: 0 });
        expect(sent).toHaveLength(1);
    });
});

describe("gitlab", () => {
    const reader = createGitlabDriver({ origin: ORIGIN }).changedFiles;
    const diff = (over: object) => {
        return {
            a_mode: "100644",
            b_mode: "100644",
            deleted_file: false,
            diff: "",
            new_file: false,
            new_path: "a.ts",
            old_path: "a.ts",
            renamed_file: false,
            ...over,
        };
    };
    const routes = {
        "/api/graphql": {
            data: { project: { repository: { base: { nodes: [{ oid: "old-gone", path: "gone.ts" }] }, head: { nodes: [{ oid: "new-a", path: "a.ts" }] } } } },
        },
        [`${MR}/diffs`]: page([diff({}), diff({ deleted_file: true, new_path: "gone.ts" }), diff({ new_path: "module" })], 3),
        [MR]: mergeRequest(),
    };

    it.each([
        ["what the path holds at the head", "a.ts", "new-a"],
        ["no content for a deleted file", "gone.ts", null],
        ["no content for a submodule, which the host names none for", "module", null],
        ["nothing for a path the merge request does not change", "secret.env", undefined],
    ])("finds %s", async (_name, path, id) => {
        const { calls, request } = fakeHost(routes);

        await expect(reader?.find(request, REF, AT, { page: 2, path })).resolves.toBe(id);
        expect(calls[0]).toMatchObject({ path: `${MR}/diffs`, query: { page: 2 } });
    });

    it("reads the raw bytes by their id, from the target project", async () => {
        const project = MR.slice(0, MR.indexOf("/merge_requests"));
        const { calls, request } = fakeHost({ [`${project}/repository/blobs/new-a/raw`]: new Response("one\n") });

        expect(text(await reader?.readBlob(request, REF.repository, "new-a", MAX))).toBe("one\n");
        await expect(reader?.readBlob(request, REF.repository, "gone", MAX)).resolves.toBeUndefined();
        expect(calls).toHaveLength(2);
    });
});

describe("azure devops", () => {
    const reader = azureDriver.changedFiles;
    const at = { baseBranch: "main", baseSha: BASE, headSha: AZURE_HEAD };
    const change = (changeType: string, path: string, item: object = {}, over: object = {}) => {
        return { changeType, item: { gitObjectType: "blob", objectId: "1".repeat(40), originalObjectId: "2".repeat(40), path, ...item }, ...over };
    };
    const answer = {
        aheadCount: 1,
        allChangesIncluded: true,
        behindCount: 0,
        changes: [
            change("edit", "/src/a.ts"),
            change("rename", "/src/new.ts", { objectId: "3".repeat(40) }, { sourceServerItem: "/src/old.ts" }),
            change("delete", "/gone.ts"),
        ],
    };

    it.each([
        ["a changed file", "src/a.ts", "1".repeat(40)],
        ["a renamed file by its new path", "src/new.ts", "3".repeat(40)],
        ["no content for a deleted file", "gone.ts", null],
        ["nothing for a path the pull request does not change", "secret.env", undefined],
    ])("finds %s between the two commits", async (_name, path, id) => {
        const { request, sent } = organization({ [`${REPO}/diffs/commits`]: answer });

        await expect(reader?.find(request, AZURE_REF, at, { page: 1, path })).resolves.toBe(id);
        expect(sent[0]?.query).toMatchObject({ baseVersion: BASE, targetVersion: AZURE_HEAD });
    });

    it("reads the bytes by their id, up to the cap, and an object that is no blob as no file", async () => {
        const { request } = organization({
            [`${REPO}/blobs/commit`]: () => Response.json({ message: "TF401174" }, { status: 400 }),
            [`${REPO}/blobs/long`]: () => new Response("x".repeat(MAX + 1), { headers: { "content-type": "application/octet-stream" } }),
            [`${REPO}/blobs/one`]: () => new Response("one\n", { headers: { "content-type": "application/octet-stream" } }),
        });

        expect(text(await reader?.readBlob(request, AZURE_REF.repository, "one", MAX))).toBe("one\n");
        await expect(reader?.readBlob(request, AZURE_REF.repository, "long", MAX)).resolves.toBe("too_large");
        await expect(reader?.readBlob(request, AZURE_REF.repository, "commit", MAX)).resolves.toBeUndefined();
    });
});
