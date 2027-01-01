/**
 * Finishing and undoing a restore the app stopped in, through the real engine over a real git and a temp folder: what the window is offered, what
 * the person is asked, what each way out does to the folder, and that nothing but a fixed sentence comes back.
 */
import { mkdirSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import type { Checkpoints } from "../acp/checkpoints";
import { CheckpointStore } from "../acp/checkpoints/store";
import type { World } from "../acp/testing/checkpoint-world";
import { trackedWorlds } from "../acp/testing/checkpoint-world";
import type { AcpView } from "../acp/types";
import type { ResumeDependencies } from "./checkpoint-resume";
import { interruptedRestores, resumeRestore } from "./checkpoint-resume";

const world = trackedWorlds();
const UNDONE = /^Restore undone: 1 file put as they were, 0 files left as they are\.$/u;
const FILE_OR_TREE = /\.txt|tree/u;

const viewOf = (made: World): AcpView =>
    ({ agents: [], consents: [{ agentKey: "a", folderId: made.root.folderId, folderLabel: "neore", folderPath: made.folder }], envNames: [], worktrees: [] }) as unknown as AcpView;

/** One agent turn: the state before, what `change` does to the folder, the state after. Returns the checkpoint's id. */
const turn = async (made: World, name: string, change: () => void): Promise<string> => {
    const event = await made.checkpoints.beforeTurn(made.root, { sessionId: "s1", turnId: name });

    change();
    await made.checkpoints.afterTurn(made.root, name);

    return event.id;
};

/** A folder whose restore of the second of three prompts stopped after its first file. Returns the restore's id and the checkpoint. */
const interrupted = async (made: World): Promise<{ checkpoint: string; restoreId: string }> => {
    made.write("unrelated.txt", "mine\n");
    await turn(made, "t1", () => made.write("a.txt", "a v1\n"));

    const checkpoint = await turn(made, "t2", () => {
        made.write("a.txt", "a v2\n");
        made.write("b.txt", "b\n");
    });

    await turn(made, "t3", () => made.write("c.txt", "c\n"));

    const planned = await made.checkpoints.plan(made.root, checkpoint);

    if (planned.status !== "planned") {
        throw new Error("no plan");
    }

    const { set } = made;

    set.failWriteAfter = 1;
    await expect(made.checkpoints.apply(made.root, checkpoint, planned.plan.token, planned.plan.rows.map((_row, index) => index))).rejects.toThrow("the app stopped here");
    set.failWriteAfter = undefined;

    const [journal] = await made.checkpoints.interrupted(made.root);

    return { checkpoint, restoreId: journal?.id ?? "" };
};

const dependenciesOf = (made: World, confirm = vi.fn(async () => true)): ResumeDependencies & { confirm: ReturnType<typeof vi.fn> } => {
    return { checkpoints: made.checkpoints as Pick<Checkpoints, "blockedNow" | "removeUnreadable" | "resume">, confirm, view: () => viewOf(made) };
};

describe("the restores the window is offered", () => {
    it("lists none while nothing is interrupted, so no button is drawn", async () => {
        const made = world();

        made.write("a.txt", "a\n");
        await turn(made, "t1", () => made.write("a.txt", "b\n"));

        expect(await interruptedRestores(made.checkpoints, viewOf(made))).toEqual({});
    });

    it("lists a restore the app stopped in under its folder, by id, and says it can be undone", async () => {
        const made = world();
        const { restoreId } = await interrupted(made);

        expect(await interruptedRestores(made.checkpoints, viewOf(made))).toEqual({ [made.root.folderId]: [{ restoreId, undoable: true }] });
    });

    it("lists the undo that was itself cut short as one to finish, never to undo", async () => {
        const made = world();
        const { restoreId } = await interrupted(made);

        made.set.failWriteAfter = 1;
        await expect(made.checkpoints.undo(made.root, restoreId)).rejects.toThrow("the app stopped here");
        made.set.failWriteAfter = undefined;

        const byFolder = await interruptedRestores(made.checkpoints, viewOf(made));
        const listed = byFolder[made.root.folderId] ?? [];

        expect(listed).toHaveLength(1);
        expect(listed[0]).toMatchObject({ undoable: false });
        expect(listed[0]?.restoreId).not.toBe(restoreId);
    });
});

describe("finishing and undoing a restore the app stopped in", () => {
    it("asks once, with what it will do and that it cannot be taken back half-way, and Finish completes the restore and unblocks the folder", async () => {
        const made = world();
        const { checkpoint, restoreId } = await interrupted(made);
        const dependencies = dependenciesOf(made);

        // Nothing new starts over a half restore.
        expect(await made.checkpoints.plan(made.root, checkpoint)).toEqual({ phrase: "interrupted", status: "refused" });

        const outcome = await resumeRestore(dependencies, { action: "finish", folderId: made.root.folderId, restoreId });

        expect(dependencies.confirm).toHaveBeenCalledTimes(1);

        const [asked] = dependencies.confirm.mock.calls[0] as unknown as [{ accept: string; detail: string; message: string }];

        expect(asked.accept).toBe("Finish restore");
        expect(asked.message).toContain("neore");
        expect(asked.detail).toContain("file changes that were still left");
        expect(asked.detail).toContain("cannot be stopped or taken back half-way");
        expect(outcome).toEqual({ message: "Restore finished: 3 files put back, 0 files left as they are.", status: "done" });
        expect(made.readAll()).toEqual({ "a.txt": "a v1\n", "unrelated.txt": "mine\n" });

        const replanned = await made.checkpoints.plan(made.root, checkpoint);

        expect(replanned.status).toBe("planned");
        expect(await interruptedRestores(made.checkpoints, viewOf(made))).toEqual({});
    });

    it("asks what Undo will do, puts back what the restore changed byte for byte, and unblocks the folder", async () => {
        const made = world();
        const { checkpoint, restoreId } = await interrupted(made);
        const stopped = made.readAll();
        const dependencies = dependenciesOf(made);
        const outcome = await resumeRestore(dependencies, { action: "undo", folderId: made.root.folderId, restoreId });
        const [asked] = dependencies.confirm.mock.calls[0] as unknown as [{ accept: string; detail: string }];

        expect(asked.accept).toBe("Undo restore");
        expect(asked.detail).toContain("puts back what the restore already changed");
        expect(asked.detail).toContain("cannot be stopped or taken back half-way");
        expect(outcome.status).toBe("done");
        expect(outcome.message).toMatch(UNDONE);
        // The folder holds what it held before the restore began, not what the half restore left.
        expect(made.readAll()).toEqual({ "a.txt": "a v2\n", "b.txt": "b\n", "c.txt": "c\n", "unrelated.txt": "mine\n" });
        expect(made.readAll()).not.toEqual(stopped);

        const replanned = await made.checkpoints.plan(made.root, checkpoint);

        expect(replanned.status).toBe("planned");
    });

    it("refuses an Undo drawn before a Finish completed the restore, and leaves the finished folder as Finish made it", async () => {
        const made = world();
        const { restoreId } = await interrupted(made);
        const dependencies = dependenciesOf(made);

        await resumeRestore(dependencies, { action: "finish", folderId: made.root.folderId, restoreId });

        const finished = made.readAll();
        const stale = await resumeRestore(dependencies, { action: "undo", folderId: made.root.folderId, restoreId });

        expect(stale).toEqual({ message: "That interrupted restore is no longer there.", status: "refused" });
        expect(made.readAll()).toEqual(finished);
        // The engine says the same on its own, not only through the window's wording.
        expect(await made.checkpoints.resume(made.root, restoreId, "undo")).toEqual({ phrase: "checkpoint_gone", status: "refused" });
    });

    it("changes nothing and asks nothing while a session of the folder runs, queues or hands a prompt over, or a commit of it runs", async () => {
        const made = world();
        const { restoreId } = await interrupted(made);
        const dependencies = dependenciesOf(made);
        const stopped = made.readAll();

        made.set.busy = true;

        for (const action of ["finish", "undo"] as const) {
            // eslint-disable-next-line no-await-in-loop -- one at a time
            const outcome = await resumeRestore(dependencies, { action, folderId: made.root.folderId, restoreId });

            expect(outcome).toEqual({ message: "A coding session or a commit is working in this folder. Try again when it has finished.", status: "refused" });
        }

        expect(dependencies.confirm).not.toHaveBeenCalled();
        expect(made.readAll()).toEqual(stopped);
        expect(await made.checkpoints.interrupted(made.root)).toHaveLength(1);

        // The folder is free again, and the same row works.
        made.set.busy = false;
        const again = await resumeRestore(dependencies, { action: "finish", folderId: made.root.folderId, restoreId });

        expect(again.status).toBe("done");
    });

    it("is refused when the folder's checkpoints are switched off, and when the restore is not there", async () => {
        const made = world();
        const { restoreId } = await interrupted(made);
        const dependencies = dependenciesOf(made);

        made.set.enabled = false;
        expect(await resumeRestore(dependencies, { action: "finish", folderId: made.root.folderId, restoreId })).toEqual({ message: "Turn on checkpoints for this folder first.", status: "refused" });

        made.set.enabled = true;
        expect(await resumeRestore(dependencies, { action: "finish", folderId: made.root.folderId, restoreId: "0123456789abcdef" })).toEqual({
            message: "That interrupted restore is no longer there.",
            status: "refused",
        });
        expect(await made.checkpoints.interrupted(made.root)).toHaveLength(1);
    });

    it("does nothing when the person declines, and leaves the row as it was", async () => {
        const made = world();
        const { restoreId } = await interrupted(made);
        const dependencies = dependenciesOf(made, vi.fn(async () => false));
        const stopped = made.readAll();

        expect(await resumeRestore(dependencies, { action: "finish", folderId: made.root.folderId, restoreId })).toEqual({ message: "Cancelled.", status: "refused" });
        expect(made.readAll()).toEqual(stopped);
        expect(await made.checkpoints.interrupted(made.root)).toHaveLength(1);
    });

    it("refuses a folder that is not approved, and a worktree the core does not know", async () => {
        const made = world();
        const { restoreId } = await interrupted(made);
        const dependencies = dependenciesOf(made);

        const other = await resumeRestore(dependencies, { action: "finish", folderId: "ffffffffffffffff", restoreId });
        const unknownWorktree = await resumeRestore(dependencies, { action: "finish", folderId: made.root.folderId, restoreId, worktreeId: "0a1b2c3d" });

        expect(other.status).toBe("refused");
        expect(unknownWorktree.message).toBe("That folder is not approved on this computer.");
        expect(dependencies.confirm).not.toHaveBeenCalled();
    });

    it("answers with a fixed sentence and counts, never a path or the text of an error, whatever goes wrong inside", async () => {
        const made = world();
        const { restoreId } = await interrupted(made);
        const failing = {
            blockedNow: () => undefined,
            removeUnreadable: async () => false,
            resume: async () => {
                throw new Error(`fatal: not a git repository: ${made.folder}/.git (tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904)`);
            },
        };
        const outcome = await resumeRestore({ checkpoints: failing, confirm: async () => true, view: () => viewOf(made) }, { action: "undo", folderId: made.root.folderId, restoreId });

        expect(outcome).toEqual({ message: "The restore could not be carried on. It is still listed here.", status: "refused" });
        expect(JSON.stringify(outcome)).not.toContain(made.folder);

        const done = await resumeRestore(dependenciesOf(made), { action: "finish", folderId: made.root.folderId, restoreId });

        expect(JSON.stringify(done)).not.toContain(made.folder);
        expect(JSON.stringify(done)).not.toMatch(FILE_OR_TREE);
    });

    it.each([
        [{ status: "stopped", why: "fault" }, { message: "The restore could not be carried on. It is still listed here.", status: "refused" }],
        [
            { status: "stopped", why: "in_the_way" },
            {
                message: "A link or another file is in the way of a file, or the folder of the file cannot be opened. Change that, and try again. The restore is still listed here.",
                status: "refused",
            },
        ],
        [
            { status: "stopped", why: "closed" },
            { message: "The folder cannot be opened now. Connect its drive, or allow this app to open it, and try again. The restore is still listed here.", status: "refused" },
        ],
        [
            { status: "stopped", why: "denied" },
            { message: "The folder of a file may not be read or changed. Allow it, and try again. The restore is still listed here.", status: "refused" },
        ],
        [
            { status: "stopped", why: "not_enabled" },
            { message: "Checkpoints were turned off for this folder. Turn them on, and try again. The restore is still listed here.", status: "refused" },
        ],
        // Over, and no longer listed.
        [
            { result: { phrase: "outside_folder", restored: 0, restoreId: "x", skipped: 2 }, status: "done" },
            { message: "Restore finished, but some files changed since and were left as they are: 0 files put back, 2 files left as they are.", status: "done" },
        ],
    ] as const)("says whether the restore is still listed (%j)", async (outcome, said) => {
        const made = world();
        const checkpoints = { blockedNow: () => undefined, removeUnreadable: async () => false, resume: async () => outcome };

        expect(await resumeRestore({ checkpoints, confirm: async () => true, view: () => viewOf(made) }, { action: "finish", folderId: made.root.folderId, restoreId: "x" })).toEqual(said);
    });
});

describe("a restore record that cannot be read", () => {
    // A folder in the file's place is there and cannot be read, for every user.
    const unreadableRecord = async (made: World): Promise<string> => {
        const store = await CheckpointStore.open({ dataDirectory: made.dataDirectory, env: process.env, rootId: made.root.folderId, shared: made.shared });
        const id = "00000000000000ff";

        mkdirSync(store.journalPath(id));

        return id;
    };

    it("is listed with its file, and holds back finishing and undoing the restore beside it", async () => {
        const made = world();
        const { restoreId } = await interrupted(made);
        const bad = await unreadableRecord(made);
        const listed = await interruptedRestores(made.checkpoints, viewOf(made));

        const record = expect.objectContaining({ file: expect.stringContaining(`restore-${bad}.json`), restoreId: bad });

        expect(listed[made.root.folderId]).toEqual(expect.arrayContaining([record, expect.objectContaining({ restoreId })]));

        // The record might be an undo of this restore: carrying on with the restore could put back rows the undo already undid.
        const dependencies = dependenciesOf(made);
        const refused = await resumeRestore(dependencies, { action: "finish", folderId: made.root.folderId, restoreId });

        expect(refused.status).toBe("refused");
        expect(refused.message).toContain("cannot be read");
        expect(await resumeRestore(dependencies, { action: "undo", folderId: made.root.folderId, restoreId })).toMatchObject({ status: "refused" });
        expect(await made.checkpoints.interrupted(made.root)).toHaveLength(1);
    });

    it("is removed on the person's say, after which the restore beside it can be finished", async () => {
        const made = world();
        const { restoreId } = await interrupted(made);
        const bad = await unreadableRecord(made);
        const confirm = vi.fn(async () => true);
        const removed = await resumeRestore(dependenciesOf(made, confirm), { action: "remove", folderId: made.root.folderId, restoreId: bad });

        expect(removed).toEqual({ message: "The restore record was removed.", status: "done" });
        expect(confirm).toHaveBeenCalledTimes(1);
        expect(await made.checkpoints.unreadable(made.root)).toEqual([]);
        expect(await resumeRestore(dependenciesOf(made), { action: "finish", folderId: made.root.folderId, restoreId })).toMatchObject({ status: "done" });
    });

    it("cannot be removed when it can be read after all", async () => {
        const made = world();
        const { restoreId } = await interrupted(made);

        expect(await resumeRestore(dependenciesOf(made), { action: "remove", folderId: made.root.folderId, restoreId })).toMatchObject({ status: "refused" });
        expect(await made.checkpoints.interrupted(made.root)).toHaveLength(1);
    });
});
