/**
 * The rule-file import on the hosts that are not GitHub (`repo-rule-files.test.ts` holds GitHub's, with every limit): one repository, as
 * each host's API answers for it, is listed and read the same way.
 */
import { describe, expect, it } from "vitest";

import { createAzureDriver } from "./drivers/azure";
import { createGitlabDriver } from "./drivers/gitlab";
import type { HostRequest } from "./origin-fetch";
import { HostApiError } from "./origin-fetch";
import type { RuleFileSource } from "./repo-rule-files";
import { listRepoRuleFiles, readRepoRuleFiles } from "./repo-rule-files";

const COMMIT = "c".repeat(40);

/** The repository's files. `GEMINI.md` links to a file no listing offers. */
const FILES: Record<string, { content: string; link?: true }> = {
    ".env": { content: "SECRET=1" },
    "AGENTS.md": { content: "Be kind to the build ✓" },
    "CLAUDE.md": { content: "AGENTS.md", link: true },
    "GEMINI.md": { content: ".env", link: true },
    "README.md": { content: "Read me" },
    "rules/style.md": { content: "Use tabs" },
};

const bytesOf = (path: string): Uint8Array => new TextEncoder().encode(FILES[path]?.content);
const modeOf = (path: string): string => (FILES[path]?.link ? "120000" : "100644");
const idOf = (path: string): string => `blob-${path.replaceAll("/", "-")}`;
const pathOf = (id: string): string | undefined => Object.keys(FILES).find((path) => idOf(path) === id);
const filesIn = (folder: string): string[] => Object.keys(FILES).filter((path) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "") === folder);

type Answer = (path: string, query: Record<string, number | string>, json: unknown) => Response | undefined;

const hostOf = (answer: Answer): { calls: string[]; request: HostRequest } => {
    const calls: string[] = [];

    return {
        calls,
        request: async (path, { json, query = {} } = {}) => {
            calls.push(path);

            const response = answer(path, query, json);

            if (response === undefined) {
                throw new HostApiError("Not found", 404);
            }

            return response;
        },
    };
};

const GITLAB = "/gitlab/api/v4/projects/group%2Fapp";

const gitlabAnswer: Answer = (path, query, json) => {
    if (path === GITLAB) {
        return Response.json({ default_branch: "trunk", path_with_namespace: "group/app-renamed" });
    }

    if (path === `${GITLAB}/repository/branches/trunk`) {
        return Response.json({ commit: { id: COMMIT } });
    }

    if (path === `${GITLAB}/repository/commits/${COMMIT}`) {
        return Response.json({ id: COMMIT });
    }

    if (path === `${GITLAB}/repository/tree` && query["ref"] === COMMIT) {
        const folder = String(query["path"]);
        const folders = folder === "" ? [{ id: "tree-rules", mode: "040000", name: "rules", path: "rules", type: "tree" }] : [];

        return Response.json([
            ...folders,
            ...filesIn(folder).map((file) => {
                return { id: idOf(file), mode: modeOf(file), name: file.slice(file.lastIndexOf("/") + 1), path: file, type: "blob" };
            }),
        ]);
    }

    if (path === "/gitlab/api/graphql") {
        const { commit, paths, project } = (json as { variables: { commit: string; paths: string[]; project: string } }).variables;
        const nodes = paths.map((file) => {
            return { oid: idOf(file), path: file, size: String(bytesOf(file).byteLength) };
        });

        // The path GraphQL knows the project by is the one it has now, not the one it was renamed from.
        return Response.json({ data: { project: project === "group/app-renamed" && commit === COMMIT ? { repository: { blobs: { nodes } } } : null } });
    }

    const file = path.startsWith(`${GITLAB}/repository/blobs/`) ? pathOf(path.slice(path.lastIndexOf("/") + 1)) : undefined;

    return file === undefined ? undefined : Response.json({ content: btoa(String.fromCodePoint(...bytesOf(file))), encoding: "base64" });
};

const AZURE = "/acme/shop/_apis/git/repositories/app";

const azureAnswer: Answer = (path, query) => {
    if (path === AZURE) {
        return Response.json({ defaultBranch: "refs/heads/trunk" });
    }

    if (path === `${AZURE}/refs`) {
        return Response.json({ value: query["filter"] === "heads/trunk" ? [{ name: "refs/heads/trunk", objectId: COMMIT }] : [] });
    }

    if (path === `${AZURE}/commits/${COMMIT}`) {
        return Response.json({ treeId: "tree-root" });
    }

    if (path.startsWith(`${AZURE}/trees/`)) {
        const folder = path.endsWith("/tree-root") ? "" : "rules";
        const folders = folder === "" ? [{ gitObjectType: "tree", mode: "40000", objectId: "tree-rules", relativePath: "rules", size: 1 }] : [];

        return Response.json({
            treeEntries: [
                ...folders,
                ...filesIn(folder).map((file) => {
                    return {
                        gitObjectType: "blob",
                        mode: modeOf(file),
                        objectId: idOf(file),
                        relativePath: file.slice(file.lastIndexOf("/") + 1),
                        size: bytesOf(file).byteLength,
                    };
                }),
            ],
        });
    }

    const file = path.startsWith(`${AZURE}/blobs/`) && query["$format"] === "octetstream" ? pathOf(path.slice(path.lastIndexOf("/") + 1)) : undefined;

    return file === undefined ? undefined : new Response(bytesOf(file) as BodyInit, { headers: { "content-type": "application/octet-stream" } });
};

const sourceOf = (driver: ReturnType<typeof createGitlabDriver>, repo: string): RuleFileSource => {
    if (!driver.files) {
        throw new Error("The driver reads no files");
    }

    return { reader: driver.files, repository: repo };
};

const gitlab = sourceOf(createGitlabDriver({ basePath: "/gitlab", origin: "https://example.com" }), "example.com/gitlab/group/app");
const azure = sourceOf(createAzureDriver({ basePath: "/acme", origin: "https://dev.azure.com" }), "dev.azure.com/acme/shop/app");

describe.each([
    ["GitLab", gitlab, gitlabAnswer],
    ["Azure DevOps", azure, azureAnswer],
])("rule files from %s", (_host, source, answer) => {
    it("lists the instruction files at the default branch's commit, and follows a link to one of them only", async () => {
        const { calls, request } = hostOf(answer);
        const size = bytesOf("AGENTS.md").byteLength;

        await expect(listRepoRuleFiles(request, source)).resolves.toEqual({
            commit: COMMIT,
            files: [
                { path: "AGENTS.md", sha: idOf("AGENTS.md"), size, tooLarge: false },
                { linkOf: "AGENTS.md", path: "CLAUDE.md", sha: idOf("AGENTS.md"), size, tooLarge: false },
                { path: "GEMINI.md", refused: "outside", size: 4, tooLarge: false },
                { path: "rules/style.md", sha: idOf("rules/style.md"), size: 8, tooLarge: false },
            ],
            truncated: false,
        });
        expect(calls.some((path) => path.endsWith(idOf(".env")))).toBe(false);
    });

    it("reads the picked files at that commit as text, and never what a refused link leads to", async () => {
        const { calls, request } = hostOf(answer);
        const picks = [
            { path: "AGENTS.md", sha: idOf("AGENTS.md") },
            { path: "rules/style.md", sha: idOf("rules/style.md") },
            { path: "GEMINI.md", sha: idOf(".env") },
        ];

        await expect(readRepoRuleFiles(request, source, COMMIT, picks)).resolves.toEqual([
            { path: "AGENTS.md", status: "ok", text: "Be kind to the build ✓" },
            { path: "rules/style.md", status: "ok", text: "Use tabs" },
            { path: "GEMINI.md", status: "refused" },
        ]);
        expect(calls.some((path) => path.endsWith(idOf(".env")))).toBe(false);
    });

    it("reads nothing at a commit the repository does not hold, and says when the branch is not there", async () => {
        const { request } = hostOf(answer);

        await expect(readRepoRuleFiles(request, source, "d".repeat(40), [{ path: "AGENTS.md", sha: "x" }])).resolves.toEqual([
            { path: "AGENTS.md", status: "missing" },
        ]);
        await expect(listRepoRuleFiles(request, { ...source, branch: "gone" })).rejects.toMatchObject({ status: 404 });
    });
});

describe("a repository without a commit", () => {
    it.each([
        ["GitLab", gitlab, { default_branch: null, path_with_namespace: "group/app" }],
        ["Azure DevOps", azure, { name: "app" }],
    ])("lists nothing on %s", async (_host, source, repo) => {
        const { request } = hostOf(() => Response.json(repo));

        await expect(listRepoRuleFiles(request, source)).resolves.toEqual({ files: [], truncated: false });
    });
});

describe("a GitLab project without readable code", () => {
    it("has no commit when the default branch it names is not there yet", async () => {
        const { request } = hostOf((path) => (path === GITLAB ? Response.json({ default_branch: "main", path_with_namespace: "group/app" }) : undefined));

        await expect(listRepoRuleFiles(request, gitlab)).resolves.toEqual({ files: [], truncated: false });
    });

    it("is a refusal, not an empty listing, when GitLab leaves the default branch out", async () => {
        const { request } = hostOf(() => Response.json({ path_with_namespace: "group/app" }));

        await expect(listRepoRuleFiles(request, gitlab)).rejects.toMatchObject({ status: 403 });
    });
});

describe("a large folder on GitLab", () => {
    it("is read up to a number of pages, and said to be cut after that", async () => {
        let pages = 0;
        const { request } = hostOf((path, query, json) => {
            if (!path.endsWith("/tree")) {
                return gitlabAnswer(path, query, json);
            }

            pages += 1;

            return Response.json([{ id: "x", mode: "100644", name: `f${String(pages)}`, path: `f${String(pages)}`, type: "blob" }], {
                headers: { "x-next-page": "2" },
            });
        });

        await expect(listRepoRuleFiles(request, gitlab)).resolves.toEqual({ commit: COMMIT, files: [], truncated: true });
        expect(pages).toBe(5);
    });

    it("is not passed off as whole when the host leaves out the size of one file", async () => {
        const { request } = hostOf((path, query, json) => {
            const paths = (json as { variables?: { paths: string[] } } | undefined)?.variables?.paths;

            return path.endsWith("/graphql") && paths?.includes("AGENTS.md")
                ? Response.json({ data: { project: { repository: { blobs: { nodes: [{ oid: idOf("AGENTS.md"), path: "AGENTS.md", size: "3" }] } } } } })
                : gitlabAnswer(path, query, json);
        });

        await expect(listRepoRuleFiles(request, gitlab)).resolves.toMatchObject({ truncated: true });
    });

    it("fails when the host tells no file's size, instead of listing none", async () => {
        const { request } = hostOf((path, query, json) =>
            path.endsWith("/graphql") ? Response.json({ data: { project: null } }) : gitlabAnswer(path, query, json),
        );

        await expect(listRepoRuleFiles(request, gitlab)).rejects.toBeInstanceOf(HostApiError);
    });
});
