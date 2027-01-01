/**
 * Reading a state file. One that is not there is a first run. A read that FAILS says nothing: a backup or a virus scanner holds the file, or a disk is waking
 * up, and what the file says is still in it. It is tried again shortly, and when it stays unreadable nothing may be written over it in this run.
 *
 * A damaged file is set aside, once, as `<file>.damaged`, so the next write does not destroy what is left of it. It is no first run either, now or after
 * a restart: whoever reads one says what is safe meanwhile. A file that is written whole each time (one switch) is known again with the next write. Of one
 * that is a list ({@link StateFileOptions.isPartial}), a write says only what it adds: the rest stays unknown until the person goes on without it ({@link goOnWithout}).
 */
import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";

import { writeFileAtomic, writeFileAtomicSync } from "./atomic-file";

const PAUSES_MS = [50, 150, 400];

/** What the main thread may still wait while the app starts, for all files together: a folder that cannot be read must not hold it up file by file. */
const startPauses = [...PAUSES_MS];

const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

/** A folder in the file's place does not go away by waiting. */
const isLasting = (error: unknown): boolean => codeOf(error) === "EISDIR";

const asideOf = (file: string): string => `${file}.damaged`;

const isWhole = (text: string): boolean => {
    try {
        const data: unknown = JSON.parse(text);

        return typeof data === "object" && data !== null;
    } catch {
        return false;
    }
};

/** The text of the file as it is, or undefined when there is none. */
const textOf = (file: string): string | undefined => {
    try {
        return readFileSync(file, "utf8");
    } catch (error) {
        if (codeOf(error) === "ENOENT") {
            return undefined;
        }

        throw error;
    }
};

/** One look at the file. Throws when it is there and could not be read, or is damaged and could not be set aside. */
const look = (file: string): string | undefined => {
    const text = textOf(file);

    if (text === undefined || isWhole(text)) {
        return text;
    }

    renameSync(file, asideOf(file));
    console.error(`[neore-desktop] ${path.basename(file)} was damaged and is set aside`);

    return undefined;
};

const trying = async (read: () => string | undefined): Promise<string | undefined> => {
    for (const pause of PAUSES_MS) {
        try {
            return read();
        } catch (error) {
            if (isLasting(error)) {
                throw error;
            }

            // eslint-disable-next-line no-await-in-loop -- one try after the other
            await new Promise((resolve) => {
                setTimeout(resolve, pause);
            });
        }
    }

    return read();
};

/** The JSON text of a state file, or undefined when there is none or it was damaged. Throws when it is there and cannot be read. */
export const readState = async (file: string): Promise<string | undefined> => await trying(() => look(file));

/** As {@link readState}, for a file whose name says something too: a damaged one stays where it is, and its text is returned. */
export const readStateAsIs = async (file: string): Promise<string | undefined> => await trying(() => textOf(file));

/** As {@link readState}, for what is read while the app starts, where nothing can be awaited. */
const readStateSync = (file: string): string | undefined => {
    for (;;) {
        try {
            return look(file);
        } catch (error) {
            const pause = isLasting(error) ? undefined : startPauses.shift();

            if (pause === undefined) {
                throw error;
            }

            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pause);
        }
    }
};

/** The files of this run that are read as a {@link StateFile}, those of them that could not be read, with why, and those the person goes on without although they stay in the way. */
const files = { known: new Set<string>(), passed: new Set<string>(), unreadable: new Map<string, unknown>() };

/** Whether the file was damaged, in this run or an earlier one, and what it held is still missing. */
const isDamaged = (file: string): boolean => existsSync(asideOf(file));

const retireCopy = (file: string): void => {
    if (isDamaged(file)) {
        renameSync(asideOf(file), `${asideOf(file)}.old`);
    }
};

const isMissed = (file: string): boolean => !files.passed.has(file) && (files.unreadable.has(file) || isDamaged(file));

export const canGoOnWithout = (): boolean => [...files.known].some((file) => isMissed(file));

const whyUnreadable = (error: unknown): string => {
    if ((error as NodeJS.ErrnoException).syscall === "rename") {
        return "it is damaged and could not be moved aside";
    }

    switch (codeOf(error)) {
        case "EACCES":
        case "EPERM": {
            return "Neore may not read it";
        }
        case "EBUSY": {
            return "another program holds it";
        }
        case "EISDIR": {
            return "a folder is in its place";
        }
        default: {
            return codeOf(error) ?? "unknown";
        }
    }
};

/**
 * The person's word that what is missing is to count as never set. A copy of each file stays. One that could not be read is read again first: when it can be
 * read now, nothing of it is given up. Answers what the person has to know.
 */
export const goOnWithout = (): string => {
    const back: string[] = [];
    const stuck: string[] = [];

    const missed = [...files.known].filter((file) => isMissed(file));

    for (const file of missed) {
        if (files.unreadable.has(file)) {
            try {
                if (look(file) !== undefined) {
                    back.push(file);

                    continue;
                }

                files.unreadable.delete(file);
            } catch {
                try {
                    renameSync(file, `${asideOf(file)}.old`);
                    files.unreadable.delete(file);
                } catch {
                    files.passed.add(file);
                    stuck.push(file);
                }

                continue;
            }
        }

        retireCopy(file);
    }

    return [
        "Neore goes on without them.",
        back.length > 0 && `These can be read again, so nothing of them is given up. Quit Neore and start it again: ${back.join(", ")}.`,
        stuck.length > 0 && `These could not be moved away, so nothing is saved there and Neore asks again at its next start: ${stuck.join(", ")}.`,
    ]
        .filter(Boolean)
        .join(" ");
};

/** What the person has to know, in one message for all files: which, where and why. */
export const lostNote = (): string | undefined => {
    const missed = [...files.known].filter((file) => isMissed(file));
    const unreadable = missed.filter((file) => files.unreadable.has(file)).map((file) => `${file} (${whyUnreadable(files.unreadable.get(file))})`);
    const damaged = missed.filter((file) => !files.unreadable.has(file));
    const notes = [
        unreadable.length > 0 && `Neore could not read these files, and saves nothing over them: ${unreadable.join(", ")}. Quit Neore and start it again.`,
        damaged.length > 0 && `These files were damaged, and a copy of each is kept beside it with the ending .damaged: ${damaged.join(", ")}.`,
    ].filter(Boolean);

    return notes.length === 0
        ? undefined
        : `${notes.join(" ")} Neore refuses what it cannot be sure of without them, such as starting an agent. What you set again works at once; for the rest, go on without them.`;
};

const UNREADABLE = "STATE_UNREADABLE";

/** The error a {@link StateFile} throws when it is to be written and could not be read. Its message is fit to show the person. */
export const stateUnreadable = (file: string): Error =>
    Object.assign(new Error(`${path.basename(file)} could not be read when Neore started, so nothing is saved over it. Quit Neore and start it again.`), { code: UNREADABLE });

/** Whether an error is {@link stateUnreadable}'s. */
export const isStateUnreadable = (error: unknown): error is Error => codeOf(error) === UNREADABLE;

/** What one read of a file gave: its text if there is any, or why it could not be read. */
interface Found {
    error?: unknown;
    text?: string;
}

interface StateFileOptions {
    found?: Found;
    /** The file is a list, and each write says only what is known of it: after a damaged one the rest stays unknown. */
    isPartial?: boolean;
}

const foundSync = (file: string): Found => {
    try {
        return { text: readStateSync(file) };
    } catch (error) {
        return { error };
    }
};

/** A state file that is read once and replaced whole at each change. */
export class StateFile {
    /** As `new StateFile`, where the read can be awaited. */
    public static async open(file: string, options: StateFileOptions = {}): Promise<StateFile> {
        try {
            return new StateFile(file, { ...options, found: { text: await readState(file) } });
        } catch (error) {
            return new StateFile(file, { ...options, found: { error } });
        }
    }

    /** What it said when it was read; undefined when it was not there, could not be read or was damaged. */
    public readonly text: string | undefined;

    private readonly isPartial: boolean;

    public constructor(
        private readonly file: string,
        { found = foundSync(file), isPartial = false }: StateFileOptions = {},
    ) {
        this.isPartial = isPartial;
        this.text = found.text;
        files.known.add(file);

        if (found.error === undefined) {
            files.unreadable.delete(file);
        } else {
            files.unreadable.set(file, found.error);
            console.error(`[neore-desktop] ${path.basename(file)} could not be read (${codeOf(found.error) ?? "unknown"}); nothing is saved over it in this run`);
        }
    }

    /** The file is there and could not be read: what it says is not known, and {@link write} and {@link replace} refuse. */
    public get isUnreadable(): boolean {
        return files.unreadable.has(this.file);
    }

    /** What it said is not known, or not all of it, and may have been a "no". */
    public get isLost(): boolean {
        return isMissed(this.file);
    }

    public write(text: string): void {
        this.refuseUnreadable();
        mkdirSync(path.dirname(this.file), { mode: 0o700, recursive: true });
        writeFileAtomicSync(this.file, text, { mode: 0o600 });
        this.written();
    }

    public async replace(text: string): Promise<void> {
        this.refuseUnreadable();
        await mkdir(path.dirname(this.file), { mode: 0o700, recursive: true });
        await writeFileAtomic(this.file, text, { mode: 0o600 });
        this.written();
    }

    private written(): void {
        if (!this.isPartial) {
            retireCopy(this.file);
        }
    }

    private refuseUnreadable(): void {
        if (this.isUnreadable) {
            throw stateUnreadable(this.file);
        }
    }
}
