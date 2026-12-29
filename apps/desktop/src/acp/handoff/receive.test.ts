/** The other computer's side and the branch's end, against real git: two clones of one bare repository. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { gitReceive } from "../testing/git-receive";
import type { HandoffWorld } from "../testing/handoff-world";
import { HANDOFF_BRANCH, HANDOFF_ID, interrupted, KEY, makeHandoffWorld } from "../testing/handoff-world";
import { MoveStandIn } from "../testing/move-core";
import { git, useMoveHome } from "../testing/move-world";
import { fetchWork, startFolderOf } from "../worktree-start";
import { runHandoff } from "./answer";
import { RECEIVE_PHRASES, receiveHandoff } from "./receive";
import type { HandoffCaptured, HandoffPlan } from "./types";

useMoveHome();

const PACKED = /^in-pack: (\d+)$/mu;
const expiresAt = (): number => Date.now() + 10 * 60_000;

/** Pushes the first computer's work and gives the seal its answer carried. */
const saved = async (world: HandoffWorld): Promise<string> => {
    const plan = await runHandoff(world.requestOf("plan"), world.handoff, expiresAt());
    const { token } = JSON.parse(plan.list) as HandoffPlan;
    const { list } = await runHandoff(world.requestOf("capture", { handoffId: HANDOFF_ID, token }), world.handoff, expiresAt());

    return (JSON.parse(list) as HandoffCaptured).seal;
};

const start = async (world: HandoffWorld, folder: string, handoff: { repoKey?: string; seal: string }, core = new MoveStandIn("folder-2", folder)) => {
    const worktree = { handoff: { id: HANDOFF_ID, repoKey: handoff.repoKey ?? world.repoKey, seal: handoff.seal }, id: "99aabbcc" };

    const request = { agentKey: "agent", folderId: "folder-2", folderPath: folder, threadId: "thread-1", worktree };
    const work = await fetchWork(
        request,
        core,
        async (folderPath, named) =>
            await receiveHandoff({ folderPath, handoff: named }, { git: world.handoff.git, key: async () => KEY, scratch: world.scratch, store: gitReceive }),
    );

    // Fetched and not placed: whoever holds the folder's lock sees no branch of it yet.
    expect(git(folder, "for-each-ref", `refs/heads/${HANDOFF_BRANCH}`)).toBe("");

    return await startFolderOf(request, coreOf(core, folder), { ...(work !== undefined && { work }) });
};

const coreOf = (core: MoveStandIn, folder: string) => {
    return {
        acpSessionRoot: (_agentKey: string, _folderId: string, worktreeId?: string) =>
            worktreeId === undefined ? folder : path.join(path.dirname(folder), `${path.basename(folder)}.neore-worktrees`, worktreeId),
        acpView: () => core.acpView(),
        acpWorktreeRegister: (request: string) => core.acpWorktreeRegister(request),
        acpWorktreeRemoving: () => true,
        acpWorktreeUnregister: (folderId: string, id: string) => core.acpWorktreeUnregister(folderId, id),
    };
};

describe("a start with the work of another computer", () => {
    it("opens a worktree that holds the uncommitted files and the local commits, and leaves the checkout beside it alone", async () => {
        const world = makeHandoffWorld();
        const other = world.otherClone("laptop");

        world.write("local.txt", "committed here\n");
        world.git("add", "local.txt");
        world.git("commit", "-q", "-m", "local work");
        world.write("a.txt", "in progress\n");
        world.write("fresh.txt", "untracked\n");

        const seal = await saved(world);
        const before = git(other, "status", "--porcelain=v2", "--branch");
        const core = new MoveStandIn("folder-2", other);
        const folder = await start(world, other, { seal }, core);

        expect(folder).toBe(path.join(world.parent, "laptop.neore-worktrees", "99aabbcc"));
        expect(["a.txt", "fresh.txt", "local.txt"].map((name) => readFileSync(path.join(folder, name), "utf8"))).toStrictEqual([
            "in progress\n",
            "untracked\n",
            "committed here\n",
        ]);
        expect(git(folder, "symbolic-ref", "--short", "HEAD").trim()).toBe("neore/99aabbcc");
        expect(git(other, "status", "--porcelain=v2", "--branch")).toBe(before);
        expect(core.registered).toHaveLength(1);
        // The worktree's own branch holds the work: the fetched one is not left behind, here or as a tracking ref.
        expect(git(other, "for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes/origin/neore").trim().split("\n")).toStrictEqual([
            "refs/heads/main",
            "refs/heads/neore/99aabbcc",
        ]);

        // The same start again (its first answer was lost) finds the worktree and fetches nothing.
        const steps = world.remoteSteps.length;

        await expect(start(world, other, { seal }, core)).resolves.toBe(folder);
        expect(world.remoteSteps).toHaveLength(steps);
    });

    it("refuses with its phrase and makes no worktree", async () => {
        const world = makeHandoffWorld();
        const other = world.otherClone("laptop");

        world.write("a.txt", "in progress\n");

        await expect(start(world, other, { seal: "0".repeat(32) })).rejects.toThrow(RECEIVE_PHRASES.branch_missing);

        const seal = await saved(world);

        await expect(start(world, other, { repoKey: "0".repeat(32), seal })).rejects.toThrow(RECEIVE_PHRASES.different_repository);

        // Somebody else pushed to the branch since: what it holds now is not the work that was confirmed.
        const intruder = world.otherClone("intruder");

        git(intruder, "config", "user.name", "x");
        git(intruder, "config", "user.email", "x@example.com");
        git(intruder, "checkout", "-q", HANDOFF_BRANCH);
        git(intruder, "commit", "-q", "--allow-empty", "-m", "not yours");
        git(intruder, "push", "-q", world.bare, HANDOFF_BRANCH);
        await expect(start(world, other, { seal })).rejects.toThrow(RECEIVE_PHRASES.branch_changed);
        // Nor is it deleted: it holds somebody's commit.
        await expect(
            runHandoff({ ...world.requestOf("delete", { handoffId: HANDOFF_ID, seal }), sessionId: undefined }, world.handoff, expiresAt()),
        ).rejects.toThrow("branch_changed");
        expect(git(world.bare, "branch", "--list", HANDOFF_BRANCH)).not.toBe("");

        git(other, "remote", "remove", "origin");
        await expect(start(world, other, { seal })).rejects.toThrow(RECEIVE_PHRASES.no_remote);

        expect(existsSync(path.join(world.parent, "laptop.neore-worktrees"))).toBe(false);
        expect(git(other, "for-each-ref", "--format=%(refname)", "refs/heads").trim()).toBe("refs/heads/main");
    });
});

/** A second place that holds a branch of the handoff's name with something else on it. */
const decoy = (world: HandoffWorld): string => {
    const folder = path.join(world.parent, "decoy.git");

    git(world.parent, "clone", "-q", "--bare", world.bare, folder);
    git(folder, "update-ref", `refs/heads/${HANDOFF_BRANCH}`, "refs/heads/main");

    return folder;
};

describe("a repository's config written after it was judged", () => {
    it("does not send a fetch to another address, and only the missing commits are asked for", async () => {
        const world = makeHandoffWorld();
        const other = world.otherClone("laptop");

        world.write("a.txt", "in progress\n");

        const seal = await saved(world);
        const elsewhere = decoy(world);
        const env = interrupted(world, "fetch", () => git(other, "config", `url.${elsewhere}.insteadOf`, world.served));
        // Everything comes in packs, the clone's own and this one.
        const packed = (): number => Number(PACKED.exec(git(other, "count-objects", "-v"))?.[1]);

        git(other, "repack", "-adq");

        const before = packed();
        const handoff = { id: HANDOFF_ID, repoKey: world.repoKey, seal };
        const work = await receiveHandoff({ folderPath: other, handoff }, { git: env.git, key: async () => KEY, scratch: world.scratch, store: gitReceive });
        const { branch } = await work.place();

        expect(git(other, "show", `${branch}:a.txt`)).toBe("in progress\n");
        // The new file, its folder and the commit, and what one of them came as a change of: not the history the clone has already.
        expect(packed() - before).toBeLessThanOrEqual(4);
    });

    it.each(["ls-remote", "push"])("does not send the %s of a delete to another address", async (step) => {
        const world = makeHandoffWorld();

        world.write("a.txt", "in progress\n");

        const seal = await saved(world);
        const elsewhere = decoy(world);
        const env = interrupted(world, step, () => world.git("config", `url.${elsewhere}.insteadOf`, world.served));

        await runHandoff({ ...world.requestOf("delete", { handoffId: HANDOFF_ID, seal }), sessionId: undefined }, env, expiresAt());
        expect(git(world.bare, "branch", "--list", HANDOFF_BRANCH)).toBe("");
        expect(git(elsewhere, "branch", "--list", HANDOFF_BRANCH)).not.toBe("");
    });
});

describe("a delete", () => {
    it("takes the branch off the remote, from either computer, and once more without a word", async () => {
        const world = makeHandoffWorld();

        world.write("a.txt", "in progress\n");

        const seal = await saved(world);
        const request = { ...world.requestOf("delete", { handoffId: HANDOFF_ID, seal }), sessionId: undefined };

        await expect(runHandoff(request, world.handoff, expiresAt())).resolves.toStrictEqual({ keep: true, list: '{"phrase":"deleted"}' });
        expect(git(world.bare, "for-each-ref", "--format=%(refname)").trim()).toBe("refs/heads/main");
        expect(readdirSync(world.handoff.pushes)).toStrictEqual([]);
        await expect(runHandoff(request, world.handoff, expiresAt())).resolves.toMatchObject({ list: '{"phrase":"deleted"}' });

        // The folder keeps what was in progress.
        expect(readFileSync(path.join(world.folder, "a.txt"), "utf8")).toBe("in progress\n");
    });
});
