import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { BaseFetch } from "./base/note";
import type { AcpView, AcpWorktree } from "./types";
import type { CreateRequest, CreateResult } from "./worktree";
import { createWorktree, WORKTREE_PHRASES, WorktreeRefused } from "./worktree";
import type { StartFolderRequest, WorktreeStartCore, WorktreeStartRequest } from "./worktree-start";
import { CORE_PHRASES, fetchNewBase, resolveStartFolder, startFolderOf, WorktreeStartFailed } from "./worktree-start";

const ID = "0a1b2c3d";
const OTHER_ID = "ffeeddcc";
const GIB = 1024 ** 3;
const roots: string[] = [];
const roomy = { freeBytes: async () => 100 * GIB };
const REPO = path.join(import.meta.dirname, "../../../..");

let home = "";

beforeAll(async () => {
    home = await mkdtemp(path.join(tmpdir(), "worktree-start-home-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("XDG_CONFIG_HOME", path.join(home, ".config"));
});

afterAll(async () => {
    vi.unstubAllEnvs();
    await rm(home, { force: true, recursive: true });
});

afterEach(async () => {
    const made = [...roots];

    roots.length = 0;
    await Promise.all(made.map(async (root) => await rm(root, { force: true, recursive: true })));
});

const git = (cwd: string, ...args: string[]): string =>
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- the person's own git, run in a temp folder of the test
    execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });

/** A repository named `repo` with one commit, in a temp folder of its own. */
const makeRepo = async (options: { commit?: boolean } = {}): Promise<string> => {
    const made = await mkdtemp(path.join(tmpdir(), "worktree-start-"));
    const parent = await realpath(made);
    const folder = path.join(parent, "repo");

    roots.push(parent);
    await mkdir(folder);
    git(folder, "init", "-q", "-b", "main");
    git(folder, "config", "user.name", "Test");
    git(folder, "config", "user.email", "test@example.com");
    git(folder, "config", "commit.gpgsign", "false");

    if (options.commit !== false) {
        await writeFile(path.join(folder, "a.txt"), "one\n");
        git(folder, "add", "-A");
        git(folder, "commit", "-q", "-m", "first");
    }

    return folder;
};

/** The registry part of a core, kept in memory the way the core keeps it: the entry's path is made from the folder and the id, and only the core says so. */
const fakeCore = (folderPath: string, entries: AcpWorktree[] = [], failRegister?: string) => {
    const worktrees = [...entries];
    const core: WorktreeStartCore & { registered: unknown[]; unregistered: string[] } = {
        acpSessionRoot: vi.fn((_agent: string, _folder: string, id?: string) => (id === undefined ? folderPath : path.join(`${folderPath}.neore-worktrees`, id))),
        acpView: vi.fn(() => {
            const view: AcpView = {
                agents: [],
                consents: [{ agentKey: "claude", folderId: "f1", folderLabel: "repo", folderPath }],
                envNames: [],
                folderFeatures: { f1: { worktrees: true } },
                worktrees,
            };

            return JSON.stringify(view);
        }),
        acpWorktreeRegister: vi.fn((request: string) => {
            if (failRegister !== undefined) {
                throw new Error(failRegister);
            }

            core.registered.push(JSON.parse(request));

            return request;
        }),
        acpWorktreeRemoving: vi.fn((_folder: string, _id: string, _isRemoving: boolean) => true),
        acpWorktreeUnregister: vi.fn((_folder: string, id: string) => {
            core.unregistered.push(id);

            return true;
        }),
        registered: [],
        unregistered: [],
    };

    return core;
};

const requestOf = (folderPath: string, worktree?: WorktreeStartRequest["worktree"], threadId = "t1"): WorktreeStartRequest => {
    return { agentKey: "claude", folderId: "f1", folderPath, threadId, worktree: worktree ?? { id: ID } };
};

const withRoom = async (request: CreateRequest): Promise<CreateResult> => await createWorktree(request, roomy);

const entry = (folderPath: string, overrides: Partial<AcpWorktree> = {}): AcpWorktree => {
    return {
        branch: `neore/${ID}`,
        containerDev: "1",
        containerIno: "2",
        createdAt: 1,
        folderId: "f1",
        id: ID,
        path: path.join(`${folderPath}.neore-worktrees`, ID),
        threadId: "t1",
        ...overrides,
    };
};

describe("a start in a worktree whose removal was begun", () => {
    const begun = async () => {
        const folder = await makeRepo();
        const made = await withRoom({ folderPath: folder, id: ID, live: 0 });

        if (made.status !== "created") {
            throw new Error("not created");
        }

        const known = entry(folder, { containerDev: made.container.dev, containerIno: made.container.ino, removing: true });

        return { core: fakeCore(folder, [known]), folder, root: made.path };
    };

    it("takes a whole one back, and starts nothing in what a stopped removal left", async () => {
        const { core, folder, root } = await begun();

        await expect(resolveStartFolder(requestOf(folder), core)).resolves.toMatchObject({ folder: root, kind: "worktree" });
        expect(core.acpWorktreeRemoving).toHaveBeenCalledWith("f1", ID, false);

        await rm(path.join(root, "a.txt"));
        await expect(resolveStartFolder(requestOf(folder), core)).rejects.toMatchObject({ phrase: WORKTREE_PHRASES.not_a_worktree });
        await rm(path.join(root, ".git"));
        await expect(resolveStartFolder(requestOf(folder), core)).rejects.toMatchObject({ phrase: WORKTREE_PHRASES.not_a_worktree });
        expect(core.acpWorktreeRemoving).toHaveBeenCalledOnce();
    });

    it("starts nothing in a whole one while a git that outlived the app still deletes it", async () => {
        const { core, folder, root } = await begun();
        const survivor = spawn(process.execPath, ["-e", "process.stdin.resume(); console.log('up')", "git", "worktree", "remove", "--", root]);

        try {
            await once(survivor.stdout, "data");
            await expect(resolveStartFolder(requestOf(folder), core)).rejects.toMatchObject({ phrase: WORKTREE_PHRASES.git_failed });
            expect(core.acpWorktreeRemoving).not.toHaveBeenCalled();
        } finally {
            survivor.stdin.end();
            await once(survivor, "exit");
        }

        await expect(resolveStartFolder(requestOf(folder), core)).resolves.toMatchObject({ folder: root, kind: "worktree" });
    });

    it("makes one that is gone again, and does not count the others among the folder's ten", async () => {
        const { core, folder, root } = await begun();
        const others = Array.from({ length: 10 }, (_unused, index) => entry(folder, { id: `0000000${index}`, removing: true }));
        const view = JSON.parse(core.acpView()) as AcpView;

        git(folder, "worktree", "remove", root);
        core.acpView = () => JSON.stringify({ ...view, worktrees: [...(view.worktrees ?? []), ...others] });

        await expect(resolveStartFolder(requestOf(folder), core, { create: withRoom })).resolves.toMatchObject({ folder: root, kind: "worktree" });
    });
});

describe("a start that asks for a worktree", () => {
    it("makes it, registers it by ids alone, and runs the agent in the folder the core names for it", async () => {
        const folder = await makeRepo();
        const core = fakeCore(folder);
        const onNewCheckout = vi.fn();
        const result = await resolveStartFolder(requestOf(folder), core, { create: withRoom, onNewCheckout });

        expect(onNewCheckout).toHaveBeenCalledOnce();
        expect(result).toEqual({ branch: `neore/${ID}`, folder: path.join(`${folder}.neore-worktrees`, ID), kind: "worktree" });
        expect(existsSync(path.join(`${folder}.neore-worktrees`, ID, "a.txt"))).toBe(true);
        expect(core.registered).toHaveLength(1);
        // The registration names ids and the branch; the path is the core's to make.
        expect(Object.keys(core.registered[0] as object).toSorted((a, b) => a.localeCompare(b))).toEqual(["branch", "containerDev", "containerIno", "folderId", "id", "threadId"]);
        expect(core.acpSessionRoot).toHaveBeenCalledWith("claude", "f1", ID);
    });

    it("has the core told when it brings text others wrote, and passes on that the folder's last places are not for it", async () => {
        const folder = await makeRepo();
        const full = "too many worktrees; remove one first";
        const core = fakeCore(folder);

        await resolveStartFolder(requestOf(folder), core, { bringsOthersText: true, create: withRoom, isUnattended: true });
        expect(core.registered).toMatchObject([{ bringsOthersText: true, unattended: true }]);

        const filled = await makeRepo();

        await expect(resolveStartFolder(requestOf(filled), fakeCore(filled, [], full), { bringsOthersText: true, create: withRoom })).rejects.toMatchObject({ phrase: full });
        expect(existsSync(path.join(`${filled}.neore-worktrees`, ID))).toBe(false);
    });

    it("reuses the worktree the thread already has while its folder is there, and makes nothing", async () => {
        const folder = await makeRepo();
        const first = fakeCore(folder);

        await resolveStartFolder(requestOf(folder), first, { create: withRoom });

        const registered = entry(folder, { containerDev: String((first.registered[0] as { containerDev: string }).containerDev), containerIno: String((first.registered[0] as { containerIno: string }).containerIno) });
        const create = vi.fn(withRoom);
        const onNewCheckout = vi.fn();
        const again = await resolveStartFolder(requestOf(folder), fakeCore(folder, [registered]), { create, onNewCheckout });

        expect(again).toMatchObject({ branch: `neore/${ID}`, kind: "worktree" });
        expect(create).not.toHaveBeenCalled();
        // A worktree that was there is not set up again.
        expect(onNewCheckout).not.toHaveBeenCalled();
    });

    it("makes the folder again from the thread's own branch when it is gone, forgetting the stale entry first, and keeps what was committed", async () => {
        const folder = await makeRepo();
        const first = fakeCore(folder);
        const made = await resolveStartFolder(requestOf(folder), first, { create: withRoom });

        if (made.kind !== "worktree") {
            throw new Error("expected a worktree");
        }

        await writeFile(path.join(made.folder, "work.txt"), "saved\n");
        git(made.folder, "add", "work.txt");
        git(made.folder, "commit", "-q", "-m", "work");
        await rm(made.folder, { force: true, recursive: true });

        const { containerDev, containerIno } = first.registered[0] as { containerDev: string; containerIno: string };
        const core = fakeCore(folder, [entry(folder, { containerDev, containerIno })]);
        const onNewCheckout = vi.fn();
        const again = await resolveStartFolder(requestOf(folder), core, { create: withRoom, onNewCheckout });

        expect(again).toMatchObject({ branch: `neore/${ID}`, kind: "worktree" });
        expect(onNewCheckout).toHaveBeenCalledOnce();
        expect(core.unregistered).toEqual([ID]);
        expect(readFileSync(path.join(made.folder, "work.txt"), "utf8")).toBe("saved\n");
    });

    it("starts a new branch from another worktree's branch when the start names it", async () => {
        const folder = await makeRepo();
        const first = fakeCore(folder);
        const source = await resolveStartFolder(requestOf(folder), first, { create: withRoom });

        if (source.kind !== "worktree") {
            throw new Error("expected a worktree");
        }

        await writeFile(path.join(source.folder, "work.txt"), "saved\n");
        git(source.folder, "add", "work.txt");
        git(source.folder, "commit", "-q", "-m", "work");

        const { containerDev, containerIno } = first.registered[0] as { containerDev: string; containerIno: string };
        const forked = await resolveStartFolder(
            requestOf(folder, { baseBranch: source.branch, id: OTHER_ID }, "t2"),
            fakeCore(folder, [entry(folder, { containerDev, containerIno })]),
            { create: withRoom },
        );

        expect(forked).toMatchObject({ branch: `neore/${OTHER_ID}`, kind: "worktree" });
        expect(readFileSync(path.join(`${folder}.neore-worktrees`, OTHER_ID, "work.txt"), "utf8")).toBe("saved\n");
    });
});

describe("a start that asked for a worktree and cannot have one", () => {
    it("never answers with the approved folder: a refusal of the engine is a failure with its fixed phrase", async () => {
        const folder = await makeRepo();
        const core = fakeCore(folder);

        for (const reason of Object.keys(WORKTREE_PHRASES) as (keyof typeof WORKTREE_PHRASES)[]) {
            const create = vi.fn(async () => {
                throw new WorktreeRefused(reason);
            });

            // eslint-disable-next-line no-await-in-loop -- one reason at a time
            await expect(resolveStartFolder(requestOf(folder), core, { create })).rejects.toMatchObject({ phrase: WORKTREE_PHRASES[reason] });
        }

        expect(core.registered).toHaveLength(0);
    });

    it("is a failure with the generic phrase for an error that is not the engine's, and its text is not kept", async () => {
        const folder = await makeRepo();
        const create = vi.fn(async () => {
            throw new Error(`EACCES: permission denied, mkdir '${folder}.neore-worktrees'`);
        });
        let failure: unknown;

        try {
            await resolveStartFolder(requestOf(folder), fakeCore(folder), { create });
        } catch (error) {
            failure = error;
        }

        expect(failure).toBeInstanceOf(WorktreeStartFailed);
        expect((failure as WorktreeStartFailed).phrase).toBe(WORKTREE_PHRASES.git_failed);
        expect(JSON.stringify(failure)).not.toContain(folder);
    });

    it("refuses an entry that belongs to another thread, and makes nothing", async () => {
        const folder = await makeRepo();
        const create = vi.fn(withRoom);

        const core = fakeCore(folder, [entry(folder, { threadId: "someone-else" })]);

        await expect(resolveStartFolder(requestOf(folder), core, { create })).rejects.toMatchObject({
            phrase: "that worktree belongs to another thread",
        });
        expect(create).not.toHaveBeenCalled();
    });

    it.each([
        ["worktrees are off for that folder", "worktrees are off for that folder"],
        ["could not read /home/me/secret", WORKTREE_PHRASES.git_failed],
        ["container_foreign", WORKTREE_PHRASES.container_foreign],
    ])("takes the folder away again when the core refuses to register it (%j), and says why only with a phrase it knows", async (refusal, phrase) => {
        const folder = await makeRepo();

        await expect(resolveStartFolder(requestOf(folder), fakeCore(folder, [], refusal), { create: withRoom })).rejects.toMatchObject({ phrase });
        expect(existsSync(path.join(`${folder}.neore-worktrees`, ID))).toBe(false);
    });

    it("starts in the approved folder only for a folder that is no repository with a commit, and says so", async () => {
        const empty = await makeRepo({ commit: false });

        expect(await resolveStartFolder(requestOf(empty), fakeCore(empty), { create: withRoom })).toEqual({ folder: empty, kind: "folder", reason: "no_commits" });
    });

    it("starts nowhere for such a folder when the start takes nothing but a worktree, and leaves nothing behind", async () => {
        const empty = await makeRepo({ commit: false });
        const core = fakeCore(empty);

        await expect(resolveStartFolder(requestOf(empty, { id: ID, only: true }), core, { create: withRoom })).rejects.toMatchObject({
            phrase: WORKTREE_PHRASES.no_repository,
        });
        expect(core.registered).toHaveLength(0);
        expect(existsSync(`${empty}.neore-worktrees`)).toBe(false);
    });

    it("names the commit such a start begins from, unless there is more to say of it or the thread goes on from its own branch", async () => {
        const folder = await makeRepo();
        const commit = git(folder, "rev-parse", "HEAD").trim().slice(0, 10);
        const noteOf = async (worktree: WorktreeStartRequest["worktree"], baseFetch?: BaseFetch): Promise<unknown[]> => {
            const onStartNote = vi.fn();
            const create = async (request: CreateRequest): Promise<CreateResult> => {
                const made = await withRoom(request);

                await rm(`${folder}.neore-worktrees`, { force: true, recursive: true });

                return made;
            };

            await resolveStartFolder(requestOf(folder, worktree), fakeCore(folder), { create, onStartNote, ...(baseFetch !== undefined && { baseFetch }) });

            return onStartNote.mock.calls.flat();
        };

        await expect(noteOf({ id: ID, only: true })).resolves.toStrictEqual([`Neore: this worktree starts from commit ${commit}.`]);
        await expect(noteOf({ id: OTHER_ID, only: true }, { reason: "offline" })).resolves.toStrictEqual([
            expect.stringMatching(new RegExp(`from commit ${commit} .*could not be reached`, "u")),
        ]);
        await expect(noteOf({ branch: `neore/${ID}`, id: ID, only: true })).resolves.toStrictEqual([]);
        await expect(noteOf({ id: "aaaaaaaa" })).resolves.toStrictEqual([]);
    });
});

describe("the folder a start runs in", () => {
    const start = (folder: string, worktree?: StartFolderRequest["worktree"]): StartFolderRequest => {
        return { agentKey: "claude", folderId: "f1", folderPath: folder, threadId: "t1", ...(worktree !== undefined && { worktree }) };
    };

    it("is the approved folder for a start that asked for no worktree, and reads nothing", async () => {
        const core = fakeCore("/code/repo");

        expect(await startFolderOf(start("/code/repo"), core)).toBe("/code/repo");
        expect(core.acpView).not.toHaveBeenCalled();
        expect(core.registered).toHaveLength(0);
    });

    it("is the worktree's folder for one that did", async () => {
        const folder = await makeRepo();

        expect(await startFolderOf(start(folder, { id: ID }), fakeCore(folder), { create: withRoom })).toBe(path.join(`${folder}.neore-worktrees`, ID));
    });

    it("is never the approved folder when the worktree could not be made, or for a server", async () => {
        const folder = await makeRepo();
        const create = vi.fn(async () => {
            throw new WorktreeRefused("low_disk_space");
        });

        await expect(startFolderOf(start(folder, { id: ID }), fakeCore(folder), { create })).rejects.toBeInstanceOf(WorktreeStartFailed);
        await expect(startFolderOf(start(folder, { id: ID }), fakeCore(folder), { create: withRoom, onServer: true })).rejects.toMatchObject({
            phrase: "worktrees are not available on a server",
        });
        expect(existsSync(`${folder}.neore-worktrees`)).toBe(false);
    });
});

describe("a worktree whose folder an undo the app stopped in left under its other name", () => {
    const setAside = async () => {
        const folder = await makeRepo();
        const made = await createWorktree({ folderPath: folder, id: ID, live: 0 }, roomy);

        if (made.status !== "created") {
            throw new Error("not created");
        }

        await writeFile(path.join(made.path, "mine.txt"), "my work\n");
        await rename(made.path, `${made.path}.undo`);

        const known: AcpWorktree = {
            branch: made.branch,
            containerDev: made.container.dev,
            containerIno: made.container.ino,
            createdAt: 1,
            folderId: requestOf(folder).folderId,
            id: ID,
            path: made.path,
            threadId: requestOf(folder).threadId,
        };

        return { core: fakeCore(folder, [known]), folder, path: made.path };
    };

    it("starts in that folder, with the work in it, and makes no new one", async () => {
        const { core, folder, path: root } = await setAside();
        const create = vi.fn();

        await expect(resolveStartFolder(requestOf(folder), core, { create })).resolves.toMatchObject({ folder: root, kind: "worktree" });
        expect(readFileSync(path.join(root, "mine.txt"), "utf8")).toBe("my work\n");
        expect(create).not.toHaveBeenCalled();
    });

    it("refuses in a fixed phrase, and forgets nothing, when something is at the path too", async () => {
        const { core, folder, path: root } = await setAside();

        await mkdir(root);

        await expect(resolveStartFolder(requestOf(folder), core)).rejects.toMatchObject({ phrase: WORKTREE_PHRASES.set_aside });
        expect(core.unregistered).toEqual([]);
        expect(existsSync(`${root}.undo`)).toBe(true);
    });
});

describe("the fetch before a new worktree", () => {
    const FOLDER = "/code/repo";
    const startOf = (worktree: Partial<NonNullable<StartFolderRequest["worktree"]>> | undefined): StartFolderRequest => {
        return { agentKey: "claude", folderId: "f1", folderPath: FOLDER, threadId: "t1", ...(worktree !== undefined && { worktree: { id: ID, ...worktree } }) };
    };
    const known: AcpWorktree = { branch: `neore/${ID}`, containerDev: "1", containerIno: "2", createdAt: 1, folderId: "f1", id: ID, path: `${FOLDER}.neore-worktrees/${ID}`, threadId: "t1" };
    const switchedOff = { ...fakeCore(FOLDER), acpView: () => JSON.stringify({ agents: [], consents: [], envNames: [], folderFeatures: { f1: { worktrees: true } }, startFromLocal: ["f1"] }) };

    it("is of the project's branches, for a start that has nothing of its own to start from", async () => {
        const fetch = vi.fn(async () => undefined);
        const startBranches = [{ branch: "develop", repository: "https://github.com/acme/app" }];

        await fetchNewBase(startOf({ startBranches }), fakeCore(FOLDER), fetch);
        await fetchNewBase(startOf({}), fakeCore(FOLDER), fetch);
        expect(fetch.mock.calls).toStrictEqual([[{ folderPath: FOLDER, startBranches }], [{ folderPath: FOLDER, startBranches: [] }]]);
    });

    it.each([
        ["no worktree", startOf(undefined), fakeCore(FOLDER)],
        ["the thread's own branch", startOf({ branch: `neore/${ID}` }), fakeCore(FOLDER)],
        ["a fork", startOf({ baseBranch: `neore/${OTHER_ID}` }), fakeCore(FOLDER)],
        ["another computer's work", startOf({ handoff: { id: "11223344", repoKey: "k", seal: "s" } }), fakeCore(FOLDER)],
        ["a worktree that is there", startOf({}), fakeCore(FOLDER, [known])],
        ["the switch off", startOf({}), switchedOff],
    ])("is not made for a start with %s", async (_name, start, core) => {
        const fetch = vi.fn(async () => undefined);

        await expect(fetchNewBase(start, core, fetch)).resolves.toBeUndefined();
        expect(fetch).not.toHaveBeenCalled();
    });

    it.each([
        ["the folder's approval", { consents: [] }, WORKTREE_PHRASES.folder_not_approved],
        ["the worktrees switch", { folderFeatures: {} }, "worktrees are off for that folder"],
    ])("is followed by no worktree and no branch when %s went meanwhile", async (_name, gone, phrase) => {
        const folder = await makeRepo();
        const core = fakeCore(folder);
        const taken = { ...core, acpView: () => JSON.stringify({ ...(JSON.parse(core.acpView()) as object), ...gone }) };

        await expect(startFolderOf({ ...startOf({}), folderPath: folder }, taken, { baseFetch: { reason: "stopped" } })).rejects.toMatchObject({ phrase });
        expect(git(folder, "for-each-ref", "--format=%(refname)", "refs/heads").trim()).toBe("refs/heads/main");
        expect(existsSync(`${folder}.neore-worktrees`)).toBe(false);
    });

    it("has its line handed on once the worktree is made", async () => {
        const folder = await makeRepo();
        const onStartNote = vi.fn();
        const create = async (request: CreateRequest) => await createWorktree(request, roomy);

        await startFolderOf({ ...startOf({}), folderPath: folder }, fakeCore(folder), { baseFetch: { reason: "offline" }, create, onStartNote });
        expect(onStartNote.mock.calls).toStrictEqual([[expect.stringContaining("the remote could not be reached")]]);
    });
});

describe("the fixed phrases", () => {
    it("the core's refusals are the ones the Rust file defines", () => {
        const source = readFileSync(path.join(REPO, "packages/device-core/src/acp_worktree.rs"), "utf8");
        const defined = Array.from(source.matchAll(/pub\(crate\) const START_[A-Z_]+: &str = "([^"]+)";/gu), (match) => match[1] as string);
        const byText = (a: string, b: string): number => a.localeCompare(b);

        expect(defined.toSorted(byText)).toEqual(CORE_PHRASES.toSorted(byText));
    });

    it("every phrase this app may post is on the backend's list", () => {
        const backend = readFileSync(path.join(REPO, "backend/lunora/acp/lib/worktree.ts"), "utf8");

        for (const phrase of [...Object.values(WORKTREE_PHRASES), ...CORE_PHRASES]) {
            expect(backend, phrase).toContain(JSON.stringify(phrase));
        }
    });
});
