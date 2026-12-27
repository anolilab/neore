/**
 * Reading a state file. One that is not there is a first run, and one that is damaged is the reader's to judge. A read that FAILS is neither: a backup or a virus
 * scanner holds the file, or a disk is waking up, and what the file says is still in it. It is tried again shortly, and when it stays
 * unreadable nothing may be written over it in this run.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { writeFileAtomicSync } from "./atomic-file";

const PAUSES_MS = [50, 150, 400];

const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

/** A folder in the file's place does not go away by waiting. */
const isLasting = (error: unknown): boolean => codeOf(error) === "EISDIR";

/** The text of a state file, or undefined when there is none. Throws when it is there and cannot be read. */
export const readState = async (file: string): Promise<string | undefined> => {
    for (const pause of [...PAUSES_MS, undefined]) {
        try {
            // eslint-disable-next-line no-await-in-loop -- one try after the other
            return await readFile(file, "utf8");
        } catch (error) {
            if (codeOf(error) === "ENOENT") {
                return undefined;
            }

            if (pause === undefined || isLasting(error)) {
                throw error;
            }

            // eslint-disable-next-line no-await-in-loop -- as above
            await new Promise((resolve) => {
                setTimeout(resolve, pause);
            });
        }
    }

    return undefined;
};

/** As {@link readState}, for what is read while the app starts, where nothing can be awaited. */
const readStateSync = (file: string): string | undefined => {
    for (const pause of [...PAUSES_MS, undefined]) {
        try {
            return readFileSync(file, "utf8");
        } catch (error) {
            if (codeOf(error) === "ENOENT") {
                return undefined;
            }

            if (pause === undefined || isLasting(error)) {
                throw error;
            }

            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pause);
        }
    }

    return undefined;
};

const UNREADABLE = "STATE_UNREADABLE";

/** The error {@link StateFile.write} throws for a file that could not be read at the start. Its message is fit to show the person. */
export const stateUnreadable = (file: string): Error =>
    Object.assign(new Error(`${path.basename(file)} could not be read when Neore started, so nothing is saved over it. Quit Neore and start it again.`), { code: UNREADABLE });

/** Whether an error is {@link stateUnreadable}'s. */
export const isStateUnreadable = (error: unknown): error is Error => codeOf(error) === UNREADABLE;

/** A state file that is read once, as the app starts, and replaced whole at each change. */
export class StateFile {
    /** The file is there and could not be read: what it says is not known, and {@link write} refuses. */
    public readonly isUnreadable: boolean = false;

    /** What it said at the start; undefined when it was not there or could not be read. */
    public readonly text: string | undefined;

    public constructor(private readonly file: string) {
        try {
            this.text = readStateSync(file);
        } catch (error) {
            this.isUnreadable = true;
            console.error(`[neore-desktop] ${path.basename(file)} could not be read (${codeOf(error) ?? "unknown"}); nothing is saved over it in this run`);
        }
    }

    public write(text: string): void {
        if (this.isUnreadable) {
            throw stateUnreadable(this.file);
        }

        mkdirSync(path.dirname(this.file), { mode: 0o700, recursive: true });
        writeFileAtomicSync(this.file, text, { mode: 0o600 });
    }
}
