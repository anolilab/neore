/* eslint-disable no-await-in-loop, no-param-reassign -- a restore writes one file at a time and journals each, in order; the journal is its own bookkeeping, changed in place as the rows run */
import { createHash, randomBytes } from "node:crypto";

import type { Captured } from "./capture";
import { entryOnDisk } from "./capture";
import { MAX_PATH_BYTES } from "./exclude";
import type { RunGit } from "./git";
import type { CheckpointStore } from "./store";
import type { Entry } from "./tree";
import { compareText, listTree, readBlobs } from "./tree";
import type { BlockWrite, CheckpointRecord, Journal, JournalOp, PlanRow, RestoreOp, RestorePhrase, Stamp, StateRecord, Stopped, StopReason } from "./types";
import type { RootWriter } from "./writer";
import { WriteRefused } from "./writer";

/** The most rows one plan lists: more is `too_many`, never cut. */
export const MAX_PLAN_ROWS = 200;

const sameEntry = (left: Entry | undefined, right: Entry | undefined): boolean => left?.oid === right?.oid && left?.mode === right?.mode;

/** What a row does to a path: the chosen state has no such file (delete), or has it where there is none now (recreate), or has another one (restore). */
const opFor = (wanted: unknown, present: boolean): RestoreOp => {
    if (wanted === undefined) {
        return "delete";
    }

    return present ? "restore" : "recreate";
};

const treeOf = (state: StateRecord | undefined): string | undefined => (state?.status === "recorded" ? state.tree : undefined);

/** One recorded state, in the order they happened. `turn` says which checkpoint it belongs to, `kind` which end of that turn. */
interface Step {
    index: number;
    kind: "after" | "before";
    record: CheckpointRecord;
    tree: string;
}

/** The states from the chosen checkpoint's `before` on. The positions count every state, recorded or not, so a gap is seen as one. */
const stepsFrom = (records: ReadonlyArray<CheckpointRecord>, from: number): Step[] => {
    const steps: Step[] = [];
    let index = 0;

    for (const record of records.slice(from)) {
        for (const [kind, state] of [["before", record.before], ["after", record.after]] as const) {
            const tree = treeOf(state);

            if (tree !== undefined) {
                steps.push({ index, kind, record, tree });
            }

            index += 1;
        }
    }

    return steps;
};

export interface Plan {
    /** Another session recorded a state in this root after the chosen point: the dialog asks for a tick. */
    otherSession: boolean;
    rows: PlanRow[];
    token: string;
}

export type PlanOutcome =
    | { phrase: "checkpoint_gone" | "too_many"; status: "refused" }
    /** `target` is the chosen state's files, for an apply; it never leaves this process. */
    | { plan: Plan; status: "planned"; target: Map<string, Entry> };

interface PlanInput {
    checkpoint: CheckpointRecord;
    /** The state of the folder as it is now, captured by the caller. */
    current: Captured;
    plain: RunGit;
    records: ReadonlyArray<CheckpointRecord>;
}

/** Where the chosen state's files and the later states' are compared. Held only while a plan is made. */
interface Compared {
    chosen: Map<string, Entry>;
    gapChanged: Set<string>;
    inLater: Set<string>;
}

/** The paths in one tree and not the other, or different between them. */
const differing = (left: ReadonlyMap<string, Entry>, right: ReadonlyMap<string, Entry>): string[] => {
    const found: string[] = [];

    for (const [file, entry] of right) {
        if (!sameEntry(left.get(file), entry)) {
            found.push(file);
        }
    }

    for (const file of left.keys()) {
        if (!right.has(file)) {
            found.push(file);
        }
    }

    return found;
};

/**
 * The paths that differ between two states by someone else's doing: not where the later one holds what a block undo wrote, which the
 * person asked this app for.
 */
const changedBetween = (left: ReadonlyMap<string, Entry>, right: ReadonlyMap<string, Entry>, written: ReadonlySet<string>): string[] =>
    differing(left, right).filter((file) => {
        const entry = right.get(file);

        return entry === undefined || !written.has(writeKey({ ...entry, path: file }));
    });

const writeKey = ({ mode, oid, path }: BlockWrite): string => `${mode} ${oid} ${path}`;

/** Whether two recorded states are the two ends of one turn, with nothing recorded or unrecorded between them. */
const sameTurn = (step: Step, next: Step): boolean => step.kind === "before" && next.kind === "after" && next.record.id === step.record.id && next.index === step.index + 1;

const compare = async (plain: RunGit, steps: ReadonlyArray<Step>, current: Captured, written: ReadonlySet<string>): Promise<Compared> => {
    const [first] = steps;

    if (first === undefined) {
        throw new Error("no state to restore to");
    }

    const trees = new Map<string, Map<string, Entry>>();

    for (const step of steps) {
        if (!trees.has(step.tree)) {
            trees.set(step.tree, await listTree(plain, step.tree));
        }
    }

    const treeOfStep = (step: Step): Map<string, Entry> => trees.get(step.tree) ?? new Map<string, Entry>();
    const chosen = treeOfStep(first);
    const inLater = new Set(steps.slice(1).flatMap((step) => differing(chosen, treeOfStep(step))));
    // Changes outside the turns: between one turn's end and the next one's start, across a state that was not recorded (a turn the app died in
    // has no `after`: everything that differs from its `before` is possibly someone else's), and since the last recorded state.
    const gapChanged = new Set(
        steps.flatMap((step, at) => {
            const next = steps[at + 1];

            if (next === undefined) {
                return changedBetween(treeOfStep(step), current.entries, written);
            }

            return sameTurn(step, next) ? [] : changedBetween(treeOfStep(step), treeOfStep(next), written);
        }),
    );

    return { chosen, gapChanged, inLater };
};

/** Whether `file` is, or lies under, something the capture saw and did not record (a nested repository, a secret folder, a file over the cap). */
const underSkipped = (skipped: ReadonlyMap<string, string>, file: string): boolean => {
    for (let at = file.indexOf("/"); at !== -1; at = file.indexOf("/", at + 1)) {
        if (skipped.has(file.slice(0, at))) {
            return true;
        }
    }

    return skipped.has(file);
};

const tokenOf = (checkpointId: string, tree: string, rows: ReadonlyArray<PlanRow>): string =>
    createHash("sha256").update(JSON.stringify([checkpointId, tree, rows])).digest("hex");

/**
 * What a restore to the `before` state of `checkpoint` would do: the paths that differ between that state and the folder now, as rows. A row
 * the person did not make (changed between turns, or by something that ran outside any turn) is `edited`; a file that is on disk, absent from
 * the chosen state and in no recorded later state is a `conflict`. Both are meant to be unticked: they are shown, never decided for the person.
 * Files the capture skipped (secrets, over the size cap, linked twice, inside a nested repository) are never rows.
 */
export const makePlan = async (input: PlanInput): Promise<PlanOutcome> => {
    const { checkpoint, current, plain, records } = input;
    const at = records.findIndex((record) => record.id === checkpoint.id);

    if (at === -1 || treeOf(checkpoint.before) === undefined) {
        return { phrase: "checkpoint_gone", status: "refused" };
    }

    const steps = stepsFrom(records, at);
    const written = new Set(records.flatMap((record) => record.written ?? []).map((write) => writeKey(write)));
    const { chosen, gapChanged, inLater } = await compare(plain, steps, current, written);
    const rows: PlanRow[] = [];
    const files = new Set([...chosen.keys(), ...current.entries.keys()]);

    const ordered = [...files].toSorted(compareText);

    for (const file of ordered) {
        const wanted = chosen.get(file);
        const now = current.entries.get(file);

        // A path the writer would refuse (over `MAX_PATH_BYTES`) can sit in a state recorded before captures skipped them: it is never a row, since the core
        // would not sign a list that held one and the whole plan would fail with it.
        if (sameEntry(wanted, now) || underSkipped(current.skipped, file) || Buffer.byteLength(file) > MAX_PATH_BYTES) {
            continue;
        }

        const op = opFor(wanted, now !== undefined);

        rows.push({ conflict: op === "delete" && !inLater.has(file), edited: gapChanged.has(file), op, path: file });

        if (rows.length > MAX_PLAN_ROWS) {
            return { phrase: "too_many", status: "refused" };
        }
    }

    return {
        plan: {
            otherSession: records.slice(at + 1).some((record) => record.sessionId !== checkpoint.sessionId),
            rows,
            token: tokenOf(checkpoint.id, current.tree, rows),
        },
        status: "planned",
        target: chosen,
    };
};

// ── applying ────────────────────────────────────────────────────────────────────────────────────

export interface ApplyResult {
    phrase: RestorePhrase;
    restored: number;
    restoreId: string;
    skipped: number;
}

export interface Environment {
    clock: () => number;
    plain: RunGit;
    root: string;
    store: CheckpointStore;
    writer: RootWriter;
}

const expectOf = (op: JournalOp): "absent" | { is: Stamp } => (op.expect === "absent" ? "absent" : { is: op.expect });

/**
 * The writer refused for a reason that can pass: a drive that is not mounted, too many open files, the folder's switch. Nothing is known about the
 * rows left, so none is marked: the journal stays `applying`, and Finish and Undo stay offered.
 */
class RestoreStopped extends Error {
    public readonly why: StopReason;

    public constructor(why: StopReason) {
        super(why);
        this.why = why;
    }
}

/** A name no restore has. What the writer says to it, it says to the whole folder. */
const PROBE = ".neore-restore-probe";

const isRootClosed = (writer: RootWriter): boolean => {
    try {
        writer.stat(PROBE);

        return false;
    } catch {
        return true;
    }
};

/**
 * The words that are an answer about one path: it changed, it may not be written, a link or a file is in the way, its name is refused. Any other
 * word says nothing about the path and is never read as an answer: one this version does not know, and `aside_denied`, a file that was found
 * aside and may not be put back now.
 */
const ABOUT_THE_PATH: ReadonlySet<string> = new Set(["changed", "denied", "outside_folder", "path", "secret", "too_large"]);

/** Why a run stopped, for the words a person can do something about; every other one is a `fault`. */
const STOP_REASONS: Readonly<Record<string, StopReason>> = { aside_denied: "denied", denied: "denied", not_enabled: "not_enabled", outside_folder: "in_the_way" };

/** What the writer said to one step: its answer, or that the path is left as it is, and with which word. */
type Said<Answer> = { answer: Answer } | { left: string };

/**
 * The one place that decides what a refusal means: the row is LEFT and the others go on, or the run STOPS and can be finished or undone later
 * ({@link RestoreStopped}). With `mayBeAside` the path's file may still be beside its name under a temp name: then only `changed`, which the
 * writer says when it has found the file, leaves the row, because the end of the run takes away the way to put the file back.
 */
const ask = <Answer>(writer: RootWriter, work: () => Answer, mayBeAside = false): Said<Answer> => {
    try {
        return { answer: work() };
    } catch (error) {
        // Only the writer's own refusals are told; anything else is a fault, and the journal says how far it got.
        if (!(error instanceof WriteRefused)) {
            throw error;
        }

        const { phrase } = error;
        const isAnswer = mayBeAside ? phrase === "changed" : ABOUT_THE_PATH.has(phrase);
        // `outside_folder` is also said when the folder itself cannot be opened (a drive that is not mounted) or is not approved any more.
        const isClosed = phrase === "outside_folder" && isRootClosed(writer);

        if (!isAnswer || isClosed) {
            throw new RestoreStopped(isClosed ? "closed" : (STOP_REASONS[phrase] ?? "fault"));
        }

        return { left: phrase };
    }
};

/** What a path is now; `null` when nothing is there. `unknown` when the writer cannot say (a link or a file where a folder was, a folder that is closed). */
type Seen = Stamp | "unknown" | null;

const statOf = (writer: RootWriter, relativePath: string): Seen => {
    const said = ask(writer, () => writer.stat(relativePath));

    return "left" in said ? "unknown" : said.answer;
};

const isStamp = (stamp: Seen): stamp is Stamp => stamp !== null && stamp !== "unknown";

/** Writes the journal down before the next row is begun, with that row's name: after a stop it is the only one whose file can be aside. */
const save = async (env: Environment, journal: Journal): Promise<void> => {
    journal.running = journal.ops.find((op) => !op.done && !op.skipped)?.path;
    await env.store.writeJournal(journal.id, journal);
};

/** Runs the steps of a restore whose journal is written; one that had to stop can be finished or undone. */
const unlessStopped = async (work: () => Promise<ApplyResult>): Promise<ApplyResult | Stopped> => {
    try {
        return await work();
    } catch (error) {
        if (error instanceof RestoreStopped) {
            return { stopped: error.why };
        }

        throw error;
    }
};

/** Puts one row in place, held to what was there when it was planned: `done`, `skipped` (the path changed and is left alone) or `outside` (the writer refused a link or a path out of the folder). */
const perform = (writer: RootWriter, op: JournalOp, content: Buffer | undefined): "done" | "outside" | "skipped" => {
    const said = ask(writer, () => {
        if (content === undefined || op.entry === undefined) {
            writer.remove(op.path, expectOf(op));
        } else if (op.entry.mode === "120000") {
            writer.writeLink(op.path, content.toString("utf8"), expectOf(op));
        } else {
            writer.writeFile(op.path, content, op.entry.mode === "100755", expectOf(op));
        }
    });

    if ("answer" in said) {
        return "done";
    }

    return said.left === "outside_folder" ? "outside" : "skipped";
};

const tidy = (writer: RootWriter, ops: ReadonlyArray<JournalOp>): void => {
    const folders = new Set<string>();

    for (const op of ops) {
        if (op.op === "delete" && op.done) {
            for (let at = op.path.lastIndexOf("/"); at > 0; at = op.path.lastIndexOf("/", at - 1)) {
                folders.add(op.path.slice(0, at));
            }
        }
    }

    // Deepest first: a folder only empties once what is under it has gone.
    const deepestFirst = [...folders].toSorted((left, right) => right.length - left.length);

    for (const folder of deepestFirst) {
        try {
            writer.removeEmptyDir(folder);
        } catch {
            // A folder that stays is no reason to fail a restore.
        }
    }
};

const phraseOf = (restored: number, skipped: number, outside: boolean): RestorePhrase => {
    if (skipped === 0) {
        return "restored";
    }

    return restored === 0 && outside ? "outside_folder" : "partly_restored";
};

const finishJournal = async (env: Environment, journal: Journal, outside: boolean): Promise<ApplyResult> => {
    // A file that was put in place and is not seen there now (taken away since, lost with a power cut, its folder closed) is never told as restored.
    for (const op of journal.ops) {
        if (!op.done || op.entry === undefined || isStamp(statOf(env.writer, op.path))) {
            continue;
        }

        op.done = false;
        op.skipped = true;
    }

    const restored = journal.ops.filter((op) => op.done).length;
    const skipped = journal.ops.length - restored;

    tidy(env.writer, journal.ops);
    journal.state = skipped === 0 ? "done" : "partly";
    await save(env, journal);

    return {
        phrase: phraseOf(restored, skipped, outside),
        restored,
        restoreId: journal.id,
        skipped,
    };
};

const depthOf = (file: string): number => file.split("/").length;

/**
 * The order rows are done in: deletions first, deepest first, then the writes by path. A file that takes the place of a folder needs the folder
 * gone, and a folder is only empty once what was under it has been deleted.
 */
const inOrder = (ops: ReadonlyArray<JournalOp>): JournalOp[] =>
    ops.toSorted((left, right) => {
        if ((left.op === "delete") !== (right.op === "delete")) {
            return left.op === "delete" ? -1 : 1;
        }

        return left.op === "delete" ? depthOf(right.path) - depthOf(left.path) || compareText(left.path, right.path) : compareText(left.path, right.path);
    });

const runOps = async (env: Environment, journal: Journal, contents: ReadonlyMap<string, Buffer>): Promise<boolean> => {
    let outside = false;
    let tidied = false;

    for (const op of journal.ops) {
        if (op.done || op.skipped) {
            continue;
        }

        // The folders the deletions emptied go before the first write, which may be a file where one of them was.
        if (!tidied && op.op !== "delete") {
            tidy(env.writer, journal.ops);
            tidied = true;
        }

        const result = perform(env.writer, op, op.entry === undefined ? undefined : contents.get(op.entry.oid));

        op.done = result === "done";
        op.skipped = result !== "done";
        outside ||= result === "outside";
        // After each file, so a crash leaves a journal that says exactly how far it got.
        await save(env, journal);
    }

    return outside;
};

/** Whether a file stands at a path that no deletion of `ops` removes. A folder there is judged when the row runs: it may be empty by then. */
const isTaken = (writer: RootWriter, file: string, ops: ReadonlyArray<JournalOp>): boolean => {
    const there = statOf(writer, file);

    return (
        isStamp(there) &&
        there.kind !== "dir" &&
        ops.every((op) => op.op !== "delete" || op.expect === "absent" || op.expect.dev !== there.dev || op.expect.ino !== there.ino)
    );
};

export interface ApplyInput {
    /** For a block undo: kept on its journal ({@link Journal.blocksUndone}). */
    blocksUndone?: string[];
    checkpointId: string;
    /** The pre-restore capture of the folder: the plan was made again from it and matched the token. */
    current: Captured;
    restoreId: string;
    /** The rows to choose from: all `applyPlan` reads of a row is what to do and where. */
    rows: ReadonlyArray<Pick<PlanRow, "op" | "path">>;
    selected: ReadonlyArray<number>;
    target: Map<string, Entry>;
}

/**
 * Applies the ticked rows of a plan. The caller holds the root's lock, has refused a running session, captured the folder (`current`) and
 * checked that its plan still has the token the person confirmed. Every write is held to the identity the file had in that capture, so a file
 * that changed since is skipped, not overwritten. Which rows ran is journaled after each file.
 */
export const applyPlan = async (env: Environment, input: ApplyInput): Promise<ApplyResult | "checkpoint_gone" | "folder_changed" | Stopped> => {
    const { rows } = input;
    const picked = [...new Set(input.selected)].toSorted((left, right) => left - right);

    if (picked.some((index) => !Number.isSafeInteger(index) || index < 0 || index >= rows.length)) {
        return "folder_changed";
    }

    const ops: JournalOp[] = [];

    for (const index of picked) {
        const row = rows[index];

        if (row === undefined) {
            continue;
        }

        const stamp = input.current.stamps.get(row.path);

        ops.push({
            done: false,
            ...(row.op !== "delete" && { entry: input.target.get(row.path) }),
            expect: stamp ?? "absent",
            op: row.op,
            path: row.path,
            skipped: false,
        });
    }

    let contents: Map<string, Buffer>;

    try {
        contents = await readBlobs(env.plain, ops.flatMap((op) => (op.entry === undefined ? [] : [op.entry.oid])));
    } catch {
        return "checkpoint_gone";
    }

    // A path that had nothing under its own name can still be taken: by a file whose name differs only in case and whose own row was not ticked, or
    // that the capture skipped. The writer would refuse such a row; it is skipped from the start, so that an undo never takes the file for restored.
    try {
        for (const op of ops) {
            op.skipped = op.expect === "absent" && op.op !== "delete" && isTaken(env.writer, op.path, ops);
        }
    } catch (error) {
        if (error instanceof RestoreStopped) {
            // Nothing has changed and no journal says otherwise: refused, not stopped half-way.
            return "folder_changed";
        }

        throw error;
    }

    const journal: Journal = {
        ...(input.blocksUndone !== undefined && { blocksUndone: input.blocksUndone }),
        checkpointId: input.checkpointId,
        id: input.restoreId,
        ops: inOrder(ops),
        preRestore: input.current.tree,
        startedAt: env.clock(),
        state: "applying",
    };

    await save(env, journal);

    return await unlessStopped(async () => await finishJournal(env, journal, await runOps(env, journal, contents)));
};

/** The ids of restores that an undo has taken over: an undo's journal names the restore it reverses, whatever state the restore's own was left in. */
export const supersededIds = async (store: CheckpointStore): Promise<Set<string>> => {
    const taken = new Set<string>();
    const ids = await store.journals();

    for (const id of ids) {
        const journal = await store.readJournalOrUnreadable(id);

        if (journal !== "unreadable" && journal?.undoOf !== undefined) {
            taken.add(journal.undoOf);
        }
    }

    return taken;
};

/**
 * Journals of restores that did not finish: the app stopped, or the folder's lock was lost, while they ran. A restore an undo has taken over
 * is not one of them, even when the app stopped before it was closed: only the undo is finished, never both.
 */
export const interruptedJournals = async (store: CheckpointStore): Promise<Journal[]> => {
    const found: Journal[] = [];
    const taken = await supersededIds(store);
    const ids = await store.journals();

    for (const id of ids) {
        const journal = await store.readJournalOrUnreadable(id);

        if (journal !== "unreadable" && journal?.state === "applying" && !taken.has(journal.id)) {
            found.push(journal);
        }
    }

    return found;
};

/** The ids of journals that are there and cannot be read: any of them may be a restore that did not finish, so none may be taken for "no restore is open". */
export const unreadableJournals = async (store: CheckpointStore): Promise<string[]> => {
    const found: string[] = [];
    const ids = await store.journals();

    for (const id of ids) {
        if ((await store.readJournalOrUnreadable(id)) === "unreadable") {
            found.push(id);
        }
    }

    return found;
};

/** The identities found on the way to a path, from the root down, ending at the path itself or at the first name that is missing or not a folder. */
interface Way {
    ids: string[];
    /** Something stands at the path, or in its way. */
    taken: boolean;
}

const wayTo = (writer: RootWriter, file: string): Way => {
    const segments = file.split("/");
    const ids: string[] = [];

    for (let depth = 1; depth <= segments.length; depth += 1) {
        const stamp = statOf(writer, segments.slice(0, depth).join("/"));

        if (!isStamp(stamp)) {
            return { ids, taken: false };
        }

        ids.push(`${stamp.dev}:${stamp.ino}`);

        if (stamp.kind !== "dir") {
            break;
        }
    }

    return { ids, taken: true };
};

/**
 * Whether what stands at a deleted row's path, or in its way, is the file a written row names, or a folder on the way to it. The two rows are then
 * about one place on disk: `Foo.ts` and `foo.ts` on a disk that takes them for one name (macOS), or `a` and `a/b.txt`. Told by the identity on
 * disk, never by comparing names, because only the disk knows which names it takes for one.
 */
const samePlace = (deleted: Way, written: Way): boolean => {
    const occupant = deleted.taken ? deleted.ids.at(-1) : undefined;

    return occupant !== undefined && written.ids.includes(occupant);
};

/**
 * Whether a row's work is already on disk: the file holds the restored content, or the path is gone for a delete. Deletions run before writes,
 * so a file at the place of a deletion that has not run is still the old file under its old name, whatever name found it: the write has not run.
 * `unknown` when a file is there and cannot be read.
 */
const alreadyApplied = async (env: Environment, op: JournalOp, toDelete: ReadonlyArray<Way>): Promise<boolean | "unknown"> => {
    const now = await entryOnDisk(env.root, op.path);

    if (op.entry === undefined) {
        return now === undefined && statOf(env.writer, op.path) === null;
    }

    if (now === undefined) {
        const there = statOf(env.writer, op.path);

        return there === "unknown" || there?.kind === "file" || there?.kind === "link" ? "unknown" : false;
    }

    if (now.oid !== op.entry.oid || now.mode !== op.entry.mode) {
        return false;
    }

    const written = toDelete.length === 0 ? undefined : wayTo(env.writer, op.path);

    return written === undefined || toDelete.every((way) => !samePlace(way, written));
};

/** What stands at the paths of the deletions a journal does not have as done. */
const notDeleted = (writer: RootWriter, journal: Journal): Way[] => journal.ops.filter((op) => op.op === "delete" && !op.done).map((op) => wayTo(writer, op.path));

/**
 * Undoes the half of a row the app stopped in: the writer moves the old file aside before it uses the name again, and in between the name is
 * missing. Asked for every row that is not done. Only the row the journal names as running can be the one, so only it stops the run when the
 * writer cannot say; a journal without that name holds every row to it. A row is left when its old file changed while it was aside (it is back,
 * with the newer text), or cannot go back (the new one had been put in place and was taken away since).
 */
const undoCutOffRows = (writer: RootWriter, journal: Journal): void => {
    for (const op of journal.ops) {
        const { expect } = op;

        if (expect === "absent" || op.done) {
            continue;
        }

        const mayBeAside = !op.skipped && (journal.running === undefined || journal.running === op.path);
        const said = ask(writer, () => writer.putBack(op.path, expect, op.entry !== undefined), mayBeAside);

        // Any other word is about a row that was not begun: what it does or finds when it runs decides.
        if ("left" in said && said.left === "changed") {
            op.skipped = true;
        }
    }
};

/**
 * Runs the rows an interrupted restore had not done ("Finish restore"). A file that already holds the restored content is done (the app died
 * after writing it); one that is neither that nor what it was is the person's own and is skipped.
 */
export const finishJournalOps = async (env: Environment, journal: Journal): Promise<ApplyResult | Stopped> =>
    await unlessStopped(async () => {
        undoCutOffRows(env.writer, journal);

        const toDelete = notDeleted(env.writer, journal);

        for (const op of journal.ops) {
            if (!op.done && !op.skipped && (await alreadyApplied(env, op, toDelete)) === true) {
                op.done = true;
            }
        }

        // Before the first change: what was found out here is not found out again after another stop.
        await save(env, journal);

        const contents = await readBlobs(env.plain, journal.ops.flatMap((op) => (op.done || op.entry === undefined ? [] : [op.entry.oid])));

        return await finishJournal(env, journal, await runOps(env, journal, contents));
    });

const undoOps = async (env: Environment, journal: Journal): Promise<ApplyResult> => {
    const before = await listTree(env.plain, journal.preRestore);

    undoCutOffRows(env.writer, journal);
    await save(env, journal);

    const toDelete = notDeleted(env.writer, journal);
    const looked: { applied: boolean; op: JournalOp; stamp: Seen }[] = [];

    for (const op of journal.ops) {
        // A row the restore skipped left its file alone, and whatever is there now is the person's.
        if (op.skipped) {
            continue;
        }

        // What the path is now is read before it is judged: a file made in between is a changed file, not the state the undo expects.
        const stamp = statOf(env.writer, op.path);
        // A change that landed just before the app stopped has no marker in the journal, and is the restore's all the same.
        const applied = await alreadyApplied(env, op, toDelete);

        // One that cannot be read may be the restore's: it is told as left.
        if (applied !== false || op.done) {
            looked.push({ applied: applied === true, op, stamp });
        }
    }

    // Files the restore wrote and that are still as it left them: the undo takes each away, unless the folder held another one at that path.
    const goes = looked.filter((look) => look.applied && look.op.entry !== undefined && !before.has(look.op.path)).map((look) => wayTo(env.writer, look.op.path));
    const inverse = looked.map(({ applied, op, stamp }): JournalOp => {
        const entry = before.get(op.path);
        // A deleted file whose place the restore's own file took: that one goes first, and this one is put back where nothing is.
        const deleted = !applied && op.op === "delete" ? wayTo(env.writer, op.path) : undefined;
        const makesRoom = deleted !== undefined && goes.some((written) => samePlace(deleted, written));

        return {
            done: false,
            ...(entry !== undefined && { entry }),
            expect: makesRoom || !isStamp(stamp) ? "absent" : stamp,
            op: opFor(entry, !makesRoom && isStamp(stamp)),
            path: op.path,
            // What the restore left must still be there, and the writer must be able to say what it is now.
            skipped: !makesRoom && (!applied || stamp === "unknown"),
        };
    });

    // The rows the undo has nothing to do for, whose file is not what the folder held before the restore all the same: missing, or saved since.
    for (const op of journal.ops) {
        if (op.expect === "absent" || looked.some((look) => look.op === op)) {
            continue;
        }

        const entry = before.get(op.path);
        const now = await entryOnDisk(env.root, op.path);

        if (now === undefined || now.oid !== entry?.oid || now.mode !== entry.mode) {
            inverse.push({ ...op, done: false, entry, skipped: true });
        }
    }

    const contents = await readBlobs(env.plain, inverse.flatMap((op) => (op.entry === undefined ? [] : [op.entry.oid])));
    const undo: Journal = { ...journal, id: randomBytes(8).toString("hex"), ops: inOrder(inverse), startedAt: env.clock(), state: "applying", undoOf: journal.id };

    // The undo's journal exists before its first change, as a restore's does; only then is the restore's own closed.
    await save(env, undo);
    await env.store.writeJournal(journal.id, { ...journal, state: "undone" });

    return await finishJournal(env, undo, await runOps(env, undo, contents));
};

/**
 * Puts back, for each row the restore did, what the folder held just before it (the journal's pre-restore tree): "Undo restore". A file that
 * is no longer what the restore left is the person's own since and stays. A row the restore never got to left its file as it was, and one it
 * was cut off in is taken back first. A file that is not what the folder held before the restore is told as left, whatever the reason.
 *
 * The undo is a journal of its own, so that an undo the app stops in is finished or undone like any other restore; the restore's journal is
 * closed first, and is never run again.
 */
export const undoJournal = async (env: Environment, journal: Journal): Promise<ApplyResult | Stopped> => await unlessStopped(async () => await undoOps(env, journal));
