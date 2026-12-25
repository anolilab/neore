/**
 * A file a page wants to save. Nothing lands where the person can open it until they said yes twice, in the panel and in the system's
 * save dialog: the page's bytes wait in a folder of the app's own, and are moved out, marked as downloaded, when they are complete.
 */
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { copyFile, mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";

import type { DownloadItem } from "electron";

import { safeFileName } from "../copy-file.js";
import type { SiteAnswer, SiteQuestion } from "./questions.js";

export interface DownloadIo {
    /** The app's own folder for files on their way. */
    folder: string;
    mark: (file: string) => Promise<void>;
    /** The system's save dialog; undefined when the person cancels it. */
    pickPath: (name: string) => Promise<string | undefined>;
}

/** Moves a file, by copying where the two places are on different volumes. A copy does not always carry the mark along. */
const move = async (from: string, to: string, mark: DownloadIo["mark"]): Promise<void> => {
    try {
        await rename(from, to);
    } catch {
        // Beside the target and under another name until it is whole and marked: a copy that breaks off leaves nothing there.
        const partial = `${to}.${randomUUID()}.part`;

        try {
            await copyFile(from, partial);
            await mark(partial);
            await rename(partial, to);
        } finally {
            await rm(partial, { force: true });
        }

        await rm(from, { force: true });
    }
};

const finished = (item: DownloadItem): Promise<boolean> =>
    new Promise((resolve) => {
        // It may be complete already: a small file arrives while the person decides.
        if (item.getState() !== "progressing") {
            resolve(item.getState() === "completed");

            return;
        }

        item.once("done", (_event, state) => resolve(state === "completed"));
    });

/** Empties the folder: what a crash or a quit left behind. */
export const clearDownloads = (folder: string): void => {
    try {
        rmSync(folder, { force: true, recursive: true });
    } catch {
        // Something holds a file there (a virus scanner). It must not keep the app from starting.
    }
};

/**
 * Runs one download. Call it from inside `will-download`: the path has to be set before that handler returns, or the system asks for
 * one itself. Answers what to tell the person, or undefined when they said no.
 */
export const runDownload = async (
    item: DownloadItem,
    { from, site }: { from: string | undefined; site: string },
    ask: (question: SiteQuestion) => Promise<SiteAnswer>,
    io: DownloadIo,
): Promise<string | undefined> => {
    const waiting = path.join(io.folder, randomUUID());
    const name = safeFileName(item.getFilename(), item.getMimeType());

    item.setSavePath(waiting);
    // Nothing more is fetched, or written, for a file nobody has agreed to.
    item.pause();

    try {
        await mkdir(io.folder, { mode: 0o700, recursive: true });

        const { allow } = await ask({ file: name, ...(from !== undefined && from !== site && { from }), kind: "download", site });
        const target = allow ? await io.pickPath(name) : undefined;

        if (target === undefined) {
            return undefined;
        }

        const done = finished(item);

        item.resume();

        if (!(await done)) {
            return `${name} could not be downloaded.`;
        }

        // Marked before it is where the person can open it.
        await io.mark(waiting);
        await move(waiting, target, io.mark);

        return `Saved ${path.basename(target)}.`;
    } catch {
        return `${name} could not be saved.`;
    } finally {
        if (item.getState() === "progressing") {
            item.cancel();
        }

        await rm(waiting, { force: true });
    }
};
