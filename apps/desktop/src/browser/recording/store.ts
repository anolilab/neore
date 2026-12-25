/**
 * The recordings of what agents did in the browser panel: pictures and captions in a folder of the app's data, readable by the person alone. They are made
 * and kept on this computer and go nowhere from here; the oldest make room for new ones.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import type { Point } from "../agent/driver.js";
import { isProfileId } from "../profile.js";

export interface RecordedMoment {
    /** Milliseconds since the recording began. */
    at: number;
    caption: string;
    /** Where the agent clicked, in the page's own measure. */
    click?: Point;
    height: number;
    width: number;
}

export interface RecordingInfo {
    agent: string;
    /** When it began. */
    at: number;
    id: string;
    moments: number;
    profile: string;
}

export interface Recording extends RecordingInfo {
    steps: RecordedMoment[];
}

export const MAX_RECORDINGS = 50;
export const KEEP_MS = 30 * 24 * 60 * 60_000;

const ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u;
const MAX_MOMENTS = 200;

export const isRecordingId = (value: unknown): value is string => typeof value === "string" && ID.test(value);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

const numberOf = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);

const readMoment = (value: unknown): RecordedMoment | undefined => {
    if (!isRecord(value) || typeof value.caption !== "string") {
        return undefined;
    }

    const { at, caption, click, height, width } = value;

    return {
        at: numberOf(at),
        caption: caption.slice(0, 500),
        height: numberOf(height),
        width: numberOf(width),
        ...isRecord(click) && { click: { x: numberOf(click.x), y: numberOf(click.y) } },
    };
};

/** A system that looks at new files (a virus scanner, a preview) can hold on to one for a moment. */
const deleteFolder = async (folder: string): Promise<void> => await rm(folder, { force: true, maxRetries: 5, recursive: true, retryDelay: 100 });

export class RecordingStore {
    /** What is written and deleted, one after the other: a deletion that begins while a recording is written deletes that one too. */
    private queue: Promise<unknown> = Promise.resolve();

    public constructor(
        private readonly folder: string,
        private readonly now: () => number,
    ) {}

    /** Keeps a recording. It is there whole or not at all: the folder gets its name last. */
    public async add(recording: Omit<Recording, "id" | "moments">, pictures: ReadonlyArray<Buffer>): Promise<string> {
        return await this.inTurn(async () => {
            const id = randomUUID();
            const unfinished = path.join(this.folder, `${id}.new`);

            try {
                await mkdir(unfinished, { mode: 0o700, recursive: true });
                await Promise.all(pictures.map(async (picture, index) => await writeFile(path.join(unfinished, `${String(index)}.jpg`), picture, { mode: 0o600 })));
                await writeFile(path.join(unfinished, "recording.json"), JSON.stringify({ ...recording, id }), { mode: 0o600 });
                await rename(unfinished, path.join(this.folder, id));
            } catch (error) {
                await deleteFolder(unfinished);
                throw error;
            }

            await this.letGo();

            return id;
        });
    }

    /** All that are kept, the newest first. */
    public async list(): Promise<RecordingInfo[]> {
        const names = await this.names();
        const recordings = await Promise.all(names.map(async (id) => await this.read(id)));

        return recordings
            .filter((recording) => recording !== undefined)
            .map(({ steps: _steps, ...info }) => info)
            .toSorted((a, b) => b.at - a.at);
    }

    public async read(id: string): Promise<Recording | undefined> {
        if (!isRecordingId(id)) {
            return undefined;
        }

        try {
            const value: unknown = JSON.parse(await readFile(path.join(this.folder, id, "recording.json"), "utf8"));

            if (!isRecord(value) || !Array.isArray(value.steps) || !isProfileId(value.profile)) {
                return undefined;
            }

            const steps = value.steps.slice(0, MAX_MOMENTS).map((step) => readMoment(step)).filter((step) => step !== undefined);

            return { agent: String(value.agent).slice(0, 200), at: numberOf(value.at), id, moments: steps.length, profile: value.profile, steps };
        } catch {
            return undefined;
        }
    }

    public async picture(id: string, index: number): Promise<Buffer | undefined> {
        if (!isRecordingId(id) || !Number.isSafeInteger(index) || index < 0 || index >= MAX_MOMENTS) {
            return undefined;
        }

        try {
            return await readFile(path.join(this.folder, id, `${String(index)}.jpg`));
        } catch {
            return undefined;
        }
    }

    public async remove(id: string): Promise<void> {
        if (isRecordingId(id)) {
            await this.inTurn(async () => await deleteFolder(path.join(this.folder, id)));
        }
    }

    /** Deletes what is kept of one profile, or everything. */
    public async clear(profile?: string): Promise<void> {
        await this.inTurn(async () => {
            if (profile === undefined) {
                await deleteFolder(this.folder);

                return;
            }

            const recordings = await this.list();

            await Promise.all(recordings.filter((recording) => recording.profile === profile).map(async ({ id }) => await deleteFolder(path.join(this.folder, id))));
        });
    }

    /** Lets go of what is too old or too many, and of what an app that was ended left half-written. */
    public async prune(): Promise<void> {
        await this.inTurn(async () => await this.letGo());
    }

    private async letGo(): Promise<void> {
        const recordings = await this.list();
        const kept = new Set(recordings.slice(0, MAX_RECORDINGS).filter(({ at }) => at > this.now() - KEEP_MS).map(({ id }) => id));
        const entries = await this.entries();

        await Promise.all(entries.filter((name) => !kept.has(name)).map(async (name) => await deleteFolder(path.join(this.folder, name))));
    }

    private async inTurn<Result>(work: () => Promise<Result>): Promise<Result> {
        const before = this.queue;
        const mine = (async () => {
            await before;

            return await work();
        })();
        const settled = async (): Promise<void> => {
            try {
                await mine;
            } catch {
                // Its own caller's to hear of, and no reason for the next one not to run.
            }
        };

        this.queue = settled();

        return await mine;
    }

    private async entries(): Promise<string[]> {
        try {
            return await readdir(this.folder);
        } catch {
            return [];
        }
    }

    private async names(): Promise<string[]> {
        const entries = await this.entries();

        return entries.filter((name) => isRecordingId(name));
    }
}
