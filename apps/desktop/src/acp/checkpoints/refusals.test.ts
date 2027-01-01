/**
 * What a refusal of the writer means, over every word, every step and every kind of row, for Finish and for Undo. Each case is judged by what is on
 * the disk afterwards: a refusal that was read as an answer has lost a file before, and the result said nothing of it.
 */
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { trackedWorlds } from "../testing/checkpoint-world";
import { stampOfSync } from "../testing/stamp";
import type { RunGit } from "./git";
import type { Environment } from "./restore";
import { finishJournalOps, undoJournal } from "./restore";
import type { CheckpointStore } from "./store";
import { blobOid } from "./tree";
import type { Journal, JournalOp } from "./types";

type Step = "putBack" | "stat" | "write";
type Action = "finish" | "undo";
type State = "begun" | "cut off" | "done" | "landed" | "not begun";

const ROW = "sub/row.txt";
const OTHER = "z.txt";
const TREE = "a".repeat(40);
/** Not an answer about the path. The last is what a core without this method says. */
const CAN_PASS = new Set(["aside_denied", "core.checkpointPutBack is not a function", "io", "not_enabled", "unsupported_platform"]);
const PHRASES = ["changed", "denied", "outside_folder", "path", "secret", "too_large", ...CAN_PASS];
/** What the run says it stopped for; `fault` for every other word. */
const REASONS: Record<string, string> = { aside_denied: "denied", denied: "denied", not_enabled: "not_enabled", outside_folder: "in_the_way" };
const STEPS: Step[] = ["putBack", "stat", "write"];
const LEFT = /^\.neore-restore-/u;

/** What the row's file held before the restore and what the restore puts there; `undefined` is no file. */
const ROWS: Record<string, { after?: string; before?: string }> = {
    create: { after: "new\n" },
    delete: { before: "old and longer\n" },
    replace: { after: "new\n", before: "old and longer\n" },
};
const CASES = Object.keys(ROWS).flatMap((row) =>
    (["not begun", "begun", "cut off", "landed", "done"] as const)
        .filter((state) => row !== "create" || state !== "cut off")
        .flatMap((state) => (["finish", "undo"] as const).map((action) => [action, row, state] as const)),
);

const makeCase = trackedWorlds();

/** A restore of two files that the app stopped in, with the row under test in this state, and a git store that is only what it reads. */
const stopped = (row: string, state: State, running = state === "done" || state === "not begun" ? OTHER : ROW) => {
    const world = makeCase();
    const { after, before } = ROWS[row] ?? {};
    const at = (file: string): string => path.join(world.folder, file);
    const read = (file: string): string | undefined => (stampOfSync(at(file)) === null ? undefined : readFileSync(at(file), "utf8"));
    const oidOf = (text: string): string => blobOid(Buffer.from(text));
    const texts = new Map(["new\n", "old and longer\n", "other new\n", "other old and longer\n"].map((text) => [oidOf(text), text]));
    const tree = [...(before === undefined ? [] : [[ROW, before]]), [OTHER, "other old and longer\n"]];
    const plain: RunGit = async (args, options) =>
        Buffer.from(
            args[0] === "ls-tree"
                ? tree.map(([file, text = ""]) => `100644 blob ${oidOf(text)}\t${file}\0`).join("")
                : String(options?.input)
                      .trim()
                      .split("\n")
                      .map((oid) => `${oid} blob ${String(texts.get(oid)?.length)}\n${texts.get(oid) ?? ""}\n`)
                      .join(""),
        );
    const journals: Record<string, Journal> = {};
    const store = {
        writeJournal: async (id: string, journal: Journal) => {
            journals[id] = structuredClone(journal);
        },
    } as unknown as CheckpointStore;
    const env: Environment = { clock: () => 1, plain, root: world.folder, store, writer: world.writer };

    mkdirSync(at("sub"));
    writeFileSync(at(OTHER), "other old and longer\n");

    if (before !== undefined) {
        writeFileSync(at(ROW), before);
    }

    const opOf = (file: string, text: string | undefined): JournalOp => {
        const expected = stampOfSync(at(file)) ?? "absent";
        const written = expected === "absent" ? "recreate" : "restore";

        return {
            done: false,
            ...(text !== undefined && { entry: { mode: "100644", oid: oidOf(text) } }),
            expect: expected,
            op: text === undefined ? "delete" : written,
            path: file,
            skipped: false,
        };
    };
    const ops = [{ ...opOf(ROW, after), done: state === "done" }, opOf(OTHER, "other new\n")];

    if (state === "cut off") {
        renameSync(at(ROW), at("sub/.neore-restore-7-3-1"));

        if (after !== undefined) {
            writeFileSync(at("sub/.neore-restore-7-2-1"), after);
        }
    } else if (state === "landed" || state === "done") {
        rmSync(at(ROW), { force: true });

        if (after !== undefined) {
            writeFileSync(at(ROW), after);
        }
    }

    journals.r = {
        checkpointId: "c",
        id: "r",
        ops,
        preRestore: TREE,
        running,
        startedAt: 1,
        state: "applying",
    };

    /** The journal that is offered in the local window, and what a click on it does. */
    const open = (): Journal | undefined => {
        const all = Object.values(journals);
        const taken = new Set(all.map((journal) => journal.undoOf));

        return structuredClone(all.find((journal) => journal.state === "applying" && !taken.has(journal.id)));
    };
    const click = async (action: Action) => {
        const journal = open() as Journal;

        return action === "undo" && journal.undoOf === undefined ? await undoJournal(env, journal) : await finishJournalOps(env, journal);
    };

    return {
        asideIsLeft: () => before !== undefined && stampOfSync(at("sub")) !== null && readdirSync(at("sub")).some((name) => LEFT.test(name) && read(`sub/${name}`) === before),
        click,
        env,
        open,
        read,
        want: { finish: { other: "other new\n", row: after }, undo: { other: "other old and longer\n", row: before } },
        world,
    };
};

/** One end of a restore while one step of the row is refused with one word. */
const endRefused = async ([action, row, state]: readonly [Action, string, State], step: Step, phrase: string): Promise<void> => {
    const made = stopped(row, state);
    const where = `${step} refused with ${phrase}`;
    const disk = () => {
        return { other: made.read(OTHER), row: made.read(ROW) };
    };
    let isAsked = false;

    made.world.set.refuse = (asked, file) => {
        // The writer looks for a file aside, and says `changed` of it, only while its name is free.
        const isSaid = step !== "putBack" || phrase !== "changed" || disk().row === undefined;
        const isIt = asked === step && file === ROW && isSaid;

        isAsked ||= isIt;

        return isIt ? phrase : undefined;
    };

    const result = await made.click(action);
    const mayBeAside = step === "putBack" && ["begun", "cut off", "landed"].includes(state);

    made.world.set.refuse = undefined;

    if (isAsked && (CAN_PASS.has(phrase) || (mayBeAside && phrase !== "changed"))) {
        expect(result, where).toEqual({ stopped: REASONS[phrase] ?? "fault" });
        // Still offered, and whole once the writer has no more to refuse.
        expect(await made.click(action), where).toMatchObject({ phrase: "restored", skipped: 0 });
        expect(disk(), where).toEqual(made.want[action]);

        return;
    }

    expect(result, where).not.toHaveProperty("stopped");
    expect(made.open(), where).toBeUndefined();
    // The other file is never held up by this one.
    expect(disk().other, where).toBe(made.want[action].other);

    if (disk().row !== made.want[action].row) {
        expect(result, where).toMatchObject({ skipped: 1 });
        expect(result, where).not.toMatchObject({ phrase: "restored" });
    }

    // Over, with the file beside its name: only when the writer said that this very file must not go back.
    if (disk().row === undefined && made.asideIsLeft()) {
        expect(where).toBe("putBack refused with changed");
    }
};

describe("a restore that is ended while the writer refuses", () => {
    it.each(CASES)("%s: a row to %s that was %s", async (action, row, state) => {
        const made = stopped(row, state);

        expect(await made.click(action)).toMatchObject({ phrase: "restored", skipped: 0 });
        expect({ other: made.read(OTHER), row: made.read(ROW) }).toEqual(made.want[action]);

        for (const step of STEPS) {
            // eslint-disable-next-line no-await-in-loop -- one step after the other
            await Promise.all(PHRASES.map(async (phrase) => await endRefused([action, row, state], step, phrase)));
        }
    });

    it.each(CASES)("%s: stops while the whole folder cannot be opened, with a row to %s that was %s", async (action, row, state) => {
        const made = stopped(row, state);

        made.world.set.refuse = () => "outside_folder";
        expect(await made.click(action)).toEqual({ stopped: "closed" });
        made.world.set.refuse = undefined;
        expect(await made.click(action)).toMatchObject({ phrase: "restored", skipped: 0 });
        expect({ other: made.read(OTHER), row: made.read(ROW) }).toEqual(made.want[action]);
    });

    it.each(["finish", "undo"] as const)("%s: stops when the writer could not put the old file back itself, and ends whole later", async (action) => {
        const made = stopped("replace", "begun");
        const { set } = made.world;

        // The restore, not the undo, is where the row is run.
        set.strandedAt = 1;
        expect(await made.click("finish")).toEqual({ stopped: "fault" });
        expect(made.read(ROW)).toBeUndefined();
        expect(made.asideIsLeft()).toBe(true);

        expect(await made.click(action)).toMatchObject({ phrase: "restored", skipped: 0 });
        expect({ other: made.read(OTHER), row: made.read(ROW) }).toEqual(made.want[action]);
    });

    // After a power cut the journal can name another row than the one the app was in.
    it.runIf(process.getuid?.() !== 0).each([
        ["finish", "replace"],
        ["undo", "replace"],
        ["finish", "delete"],
        ["undo", "delete"],
    ] as const)("%s: stops for a file to %s that is aside in a folder that may not be written, though the journal names another row", async (action, row) => {
        const made = stopped(row, "cut off", OTHER);
        const sub = path.join(made.world.folder, "sub");

        chmodSync(sub, 0o555);

        const result = await made.click(action);

        chmodSync(sub, 0o755);
        expect(result).toEqual({ stopped: "denied" });
        expect(made.asideIsLeft()).toBe(true);

        expect(await made.click(action)).toMatchObject({ phrase: "restored", skipped: 0 });
        expect({ other: made.read(OTHER), row: made.read(ROW) }).toEqual(made.want[action]);
    });

    it.each(["finish", "undo"] as const)("%s: holds every row to it when the journal does not name the one it was in", async (action) => {
        const made = stopped("replace", "cut off");
        const journal = made.open() as Journal;

        delete journal.running;
        made.world.set.refuse = (step) => (step === "putBack" ? "denied" : undefined);
        expect(await (action === "finish" ? finishJournalOps : undoJournal)(made.env, journal)).toEqual({ stopped: "denied" });
    });

    it("is told as left by an undo when the restored file cannot be read", async () => {
        const made = stopped("replace", "landed");

        chmodSync(path.join(made.world.folder, ROW), 0o000);

        // The super-user reads it all the same.
        if (process.getuid?.() !== 0) {
            expect(await made.click("undo")).toMatchObject({ phrase: "partly_restored", skipped: 1 });
        }
    });
});
