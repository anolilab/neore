/**
 * One extraction job, driven from a Durable Object. The runner holds no Cloudflare types: the object, the container, R2,
 * the queue and the clock come in through `RunnerDependencies`, so the whole run is tested with fakes.
 *
 * The record in storage is the truth. The runner keeps it in memory too (one object, so a cancel and the run that
 * is reading a stream see the same state) and writes it after every step that matters. A run that is lost (the
 * object was evicted, the container was rolled out) starts again from the record: every part is sent again, and the
 * native server is asked to read from the page after the last stored slice (`fromPage`).
 */

import {
    JOB_TIMEOUT_MS,
    MAX_ATTEMPTS,
    MAX_EVENT_LINE_BYTES,
    MAX_JOB_BYTES,
    MAX_PROBLEM_PAGES_PER_JOB,
    MAX_WARNINGS_PER_JOB,
    MAX_WARNINGS_PER_SLICE,
    PART_BYTES,
    PART_TRIES,
    PROGRESS_INTERVAL_MS,
    STALL_MS,
} from "./constants";
import { LineTooLongError, readLines } from "./lines";
import type { ExtractionMessage, JobRecord, JobSpec, JobStatus, JsonObject, Manifest, PageOutcomeCounts, ProblemPage, SliceEntry } from "./messages";
import { isTerminal, manifestKey, sliceKey } from "./messages";

export interface ContainerClient {
    destroy: () => Promise<void>;
    /** `path` is the native server's path and query, e.g. `/jobs/x/parts/0`. */
    fetch: (path: string, init?: RequestInit) => Promise<Response>;
    stop: () => Promise<void>;
}

export interface Store {
    get: <T>(key: string) => Promise<T | undefined>;
    put: (key: string, value: unknown) => Promise<void>;
}

export interface RunnerDependencies {
    /** Sets the alarm that calls `watchdog()` again; replaces an earlier one. */
    arm: () => Promise<void>;
    container: ContainerClient;
    /** Clears the alarm: the job is over and its last message is sent. */
    disarm: () => Promise<void>;
    files: Pick<R2Bucket, "get" | "head" | "put">;
    log?: (message: string, detail?: unknown) => void;
    now: () => number;
    queue: { send: (message: ExtractionMessage) => Promise<unknown> };
    sleep: (ms: number) => Promise<void>;
    /** Keeps `work` alive past the call that started it (`ctx.waitUntil`). */
    spawn: (work: Promise<unknown>) => void;
    store: Store;
}

export interface BeginResult {
    job: JobStatus;
    status: "conflict" | "created" | "existing";
}

const JOB_KEY = "job";
const SLICES_KEY = "slices";
const PROBLEMS_KEY = "problems";

type Outcome = "finished" | "retry";

const statusOf = ({ attempts: _attempts, containerUsed: _containerUsed, notified: _notified, ...status }: JobRecord): JobStatus => status;

const isSameJob = (a: JobSpec, b: JobSpec): boolean =>
    a.key === b.key && a.fileId === b.fileId && a.mime === b.mime && a.format === b.format && a.ocr === b.ocr;

const isRecord = (value: unknown): value is JsonObject => typeof value === "object" && value !== null;

const countChars = (event: JsonObject): number => {
    let chars = typeof event.content === "string" ? event.content.length : 0;

    if (Array.isArray(event.pages)) {
        for (const page of event.pages) {
            if (isRecord(page) && typeof page.content === "string") {
                chars += page.content.length;
            }
        }
    }

    return chars;
};

const warningsOf = (event: JsonObject): SliceEntry["warnings"] =>
    Array.isArray(event.warnings)
        ? event.warnings
              .filter(
                  (warning): warning is { message: string; source: string } =>
                      isRecord(warning) && typeof warning.message === "string" && typeof warning.source === "string",
              )
              .slice(0, MAX_WARNINGS_PER_SLICE)
              .map(({ message, source }) => {
                  return { message, source };
              })
        : [];

const COUNT_KEYS = ["degraded", "empty", "failed", "succeeded"] as const;

const PROBLEM_REASON = /^[a-z_]{1,40}$/u;

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isProblem = (listed: unknown): listed is ProblemPage =>
    isRecord(listed) &&
    (listed.outcome === "degraded" || listed.outcome === "failed") &&
    typeof listed.page === "number" &&
    Number.isSafeInteger(listed.page) &&
    listed.page >= 1 &&
    typeof listed.reason === "string" &&
    PROBLEM_REASON.test(listed.reason);

/** The page outcomes of a `slice` event: the four counts, and the pages that are degraded or failed. Nothing for an event without them. */
const outcomesOf = (event: JsonObject): { counts: PageOutcomeCounts; problems: ProblemPage[] } | undefined => {
    const found = event.pageOutcomes;

    if (!isRecord(found) || COUNT_KEYS.some((key) => !isCount(found[key]))) {
        return undefined;
    }

    const listed: unknown[] = Array.isArray(found.pages) ? found.pages : [];

    return {
        counts: { degraded: found.degraded as number, empty: found.empty as number, failed: found.failed as number, succeeded: found.succeeded as number },
        problems: listed
            .filter((page) => isProblem(page))
            .map(({ outcome, page, reason }) => {
                return { outcome, page, reason };
            }),
    };
};

const warningKey = ({ message, source }: { message: string; source: string }): string => `${source}\u{0}${message}`;

/** The warnings of a new slice that no stored slice has, as long as the job's total stays under its cap. */
const newWarnings = (stored: SliceEntry[], found: SliceEntry["warnings"]): SliceEntry["warnings"] => {
    const known = new Set(stored.flatMap((slice) => slice.warnings.map((warning) => warningKey(warning))));
    const fresh: SliceEntry["warnings"] = [];

    for (const warning of found) {
        if (known.size >= MAX_WARNINGS_PER_JOB) {
            break;
        }

        if (!known.has(warningKey(warning))) {
            known.add(warningKey(warning));
            fresh.push(warning);
        }
    }

    return fresh;
};

/** The manifest's page outcomes: the counts of the slices that reported them, added up, and the problem pages. Nothing when none did. */
const pageOutcomesOf = (slices: SliceEntry[], problems: ProblemPage[]): Pick<Manifest, "pageOutcomes" | "problemPages"> => {
    const reported = slices.flatMap((slice) => (slice.outcomes === undefined ? [] : [slice.outcomes]));

    if (reported.length === 0) {
        return { pageOutcomes: undefined, problemPages: undefined };
    }

    const total: PageOutcomeCounts = { degraded: 0, empty: 0, failed: 0, succeeded: 0 };

    for (const outcomes of reported) {
        for (const key of COUNT_KEYS) {
            total[key] += outcomes[key];
        }
    }

    return { pageOutcomes: total, problemPages: problems.length > 0 ? problems : undefined };
};

const decoder = new TextDecoder();

/** The page range of a `slice` event, read from the start of its line, so the line can be stored before it is decoded. */
const SLICE_HEAD = /^\{"type":"slice","from":(\d{1,9}),"to":(\d{1,9})[,}]/u;

const peekSlice = (line: Uint8Array): { from: number; to: number } | undefined => {
    const head = SLICE_HEAD.exec(decoder.decode(line.subarray(0, 96)));

    return head === null ? undefined : { from: Number(head[1]), to: Number(head[2]) };
};

export class JobRunner {
    readonly #deps: RunnerDependencies;

    #attemptAbort: AbortController | undefined;

    #job: JobRecord | undefined;

    #lastEventAt = 0;

    #lastProgressAt = -Infinity;

    #running: Promise<void> | undefined;

    #problems: ProblemPage[] | undefined;

    #slices: SliceEntry[] | undefined;

    public constructor(dependencies: RunnerDependencies) {
        this.#deps = dependencies;
    }

    /** Resolves when no run is going: what a test awaits after `begin`. */
    public async whenIdle(): Promise<void> {
        while (this.#running !== undefined) {
            await this.#running;
        }
    }

    public async status(): Promise<JobStatus | undefined> {
        const job = await this.#load();

        return job === undefined ? undefined : statusOf(job);
    }

    /**
     * Accepts a job and starts it. The same job again is a no-op that answers its status (a job that failed is read
     * from its last slice again); another job under the same id is a conflict.
     */
    public async begin(spec: JobSpec): Promise<BeginResult> {
        const existing = await this.#load();

        if (existing !== undefined) {
            if (!isSameJob(existing, spec)) {
                return { job: statusOf(existing), status: "conflict" };
            }

            if (existing.state === "failed") {
                existing.state = "queued";
                existing.reason = undefined;
                existing.attempts = 0;
                existing.notified = false;
                existing.startedAt = this.#deps.now();
                await this.#save(existing);
            }

            if (!isTerminal(existing.state)) {
                await this.#deps.arm();
                this.#start();
            }

            return { job: statusOf(existing), status: "existing" };
        }

        const now = this.#deps.now();
        const job: JobRecord = {
            ...spec,
            attempts: 0,
            containerUsed: false,
            notified: false,
            pagesDone: 0,
            pagesTotal: 0,
            slicesDone: 0,
            startedAt: now,
            state: "queued",
            updatedAt: now,
        };

        this.#job = job;
        this.#slices = [];
        this.#problems = [];
        await this.#deps.store.put(SLICES_KEY, []);
        await this.#deps.store.put(PROBLEMS_KEY, []);
        await this.#save(job);
        await this.#deps.arm();
        this.#start();

        return { job: statusOf(job), status: "created" };
    }

    /** Stops the job: the stream is dropped, the container's copy deleted and the instance destroyed. Slices already stored stay. */
    public async cancel(): Promise<JobStatus | undefined> {
        const job = await this.#load();

        if (job === undefined) {
            return undefined;
        }

        await this.#finish(job, "cancelled", "cancelled");

        return statusOf(job);
    }

    /**
     * The alarm. Ends a job past its time, starts a run again when this instance has none (it was evicted, or the
     * run ended in an error), ends a stream that has gone silent, and sends a final message that did not get out.
     */
    public async watchdog(): Promise<void> {
        try {
            await this.#tick();
        } finally {
            // `Container.alarm` drops a schedule whose callback threw and re-arms nothing: a watchdog that is not set again
            // again would be gone for good, with a job still open.
            await this.#rearm();
        }
    }

    async #tick(): Promise<void> {
        const job = await this.#load();

        if (job === undefined) {
            return;
        }

        if (isTerminal(job.state)) {
            if (!job.notified) {
                await this.#notifyEnd(job);
            }

            return;
        }

        if (this.#deps.now() - job.startedAt > JOB_TIMEOUT_MS) {
            await this.#finish(job, "failed", "job_timeout");

            return;
        }

        if (this.#running === undefined) {
            this.#start();
        } else if (this.#deps.now() - this.#lastEventAt > STALL_MS) {
            this.#deps.log?.("the stream has gone silent, ending this run", { jobId: job.jobId });
            this.#attemptAbort?.abort();
        }
    }

    /** Sets the alarm again, unless the job is over and its last message is out (or there is no job). */
    async #rearm(): Promise<void> {
        let job: JobRecord | undefined;

        try {
            job = await this.#load();
        } catch {
            // Storage failed: the state is unknown, and an alarm that is not needed costs one empty tick.
            await this.#deps.arm();

            return;
        }

        await (job === undefined || (isTerminal(job.state) && job.notified) ? this.#deps.disarm() : this.#deps.arm());
    }

    async #load(): Promise<JobRecord | undefined> {
        this.#job ??= await this.#deps.store.get<JobRecord>(JOB_KEY);

        return this.#job;
    }

    async #loadSlices(): Promise<SliceEntry[]> {
        this.#slices ??= (await this.#deps.store.get<SliceEntry[]>(SLICES_KEY)) ?? [];

        return this.#slices;
    }

    async #loadProblems(): Promise<ProblemPage[]> {
        this.#problems ??= (await this.#deps.store.get<ProblemPage[]>(PROBLEMS_KEY)) ?? [];

        return this.#problems;
    }

    async #save(job: JobRecord): Promise<void> {
        job.updatedAt = this.#deps.now();
        await this.#deps.store.put(JOB_KEY, job);
    }

    #start(): void {
        if (this.#running !== undefined) {
            return;
        }

        const run: Promise<void> = this.#drive()
            .catch((error: unknown) => {
                this.#deps.log?.("a run ended with an error; the alarm starts another", error);
            })
            .finally(() => {
                if (this.#running === run) {
                    this.#running = undefined;
                }
            });

        this.#running = run;
        this.#deps.spawn(run);
    }

    async #drive(): Promise<void> {
        const job = await this.#load();

        if (job === undefined) {
            return;
        }

        while (!isTerminal(job.state)) {
            let outcome: Outcome;

            try {
                outcome = await this.#attempt(job);
            } catch (error) {
                this.#deps.log?.("an attempt was interrupted", error);
                outcome = "retry";
            }

            if (outcome === "finished" || isTerminal(job.state)) {
                return;
            }

            job.attempts += 1;

            if (job.attempts >= MAX_ATTEMPTS) {
                await this.#finish(job, "failed", "container_failed");

                return;
            }

            await this.#save(job);
            await this.#deps.sleep(Math.min(30_000, 2000 * 2 ** (job.attempts - 1)));
        }
    }

    /** One pass: check the object, send every part, then read the events. */
    async #attempt(job: JobRecord): Promise<Outcome> {
        const abort = new AbortController();
        const remaining = job.startedAt + JOB_TIMEOUT_MS - this.#deps.now();

        if (remaining <= 0) {
            await this.#finish(job, "failed", "job_timeout");

            return "finished";
        }

        const timer = setTimeout(() => {
            this.#finish(job, "failed", "job_timeout").catch(() => {});
        }, remaining);

        this.#attemptAbort = abort;
        this.#lastEventAt = this.#deps.now();

        try {
            job.state = "running";
            await this.#save(job);

            const head = await this.#deps.files.head(job.key);

            if (head === null) {
                await this.#finish(job, "failed", "not_found");

                return "finished";
            }

            if (head.size > MAX_JOB_BYTES) {
                await this.#finish(job, "failed", "too_large");

                return "finished";
            }

            if (head.size === 0) {
                await this.#finish(job, "failed", "empty");

                return "finished";
            }

            const parts = Math.ceil(head.size / PART_BYTES);

            // From here a container is asked for, and then cleanup has an instance to delete from and stop.
            job.containerUsed = true;
            await this.#save(job);

            for (let part = 0; part < parts; part += 1) {
                const offset = part * PART_BYTES;
                const sent = await this.#sendPart(job, part, offset, Math.min(PART_BYTES, head.size - offset), abort.signal);

                if (sent !== "ok") {
                    return sent;
                }

                this.#lastEventAt = this.#deps.now();
            }

            return await this.#extract(job, parts, abort.signal);
        } finally {
            clearTimeout(timer);
            abort.abort();

            if (this.#attemptAbort === abort) {
                this.#attemptAbort = undefined;
            }
        }
    }

    async #sendPart(job: JobRecord, part: number, offset: number, length: number, signal: AbortSignal): Promise<"ok" | Outcome> {
        for (let attempt = 0; attempt < PART_TRIES; attempt += 1) {
            if (signal.aborted || isTerminal(job.state)) {
                return "retry";
            }

            try {
                const object = await this.#deps.files.get(job.key, { range: { length, offset } });

                if (object === null || !("body" in object)) {
                    await this.#finish(job, "failed", "not_found");

                    return "finished";
                }

                const response = await this.#deps.container.fetch(`/jobs/${job.jobId}/parts/${part}`, {
                    body: object.body,
                    headers: { "content-type": "application/octet-stream" },
                    method: "PUT",
                    signal,
                    // Node's fetch refuses a stream body without it; the Workers runtime ignores it.
                    ...({ duplex: "half" } as RequestInit),
                });
                const answer = await response.text().catch(() => "");

                if (response.ok) {
                    return "ok";
                }

                if (response.status === 413) {
                    await this.#finish(job, "failed", "too_large");

                    return "finished";
                }

                if (response.status === 409) {
                    // The instance still holds another run of this job (or a half-sent part): start it clean.
                    await this.#deleteRemote(job);
                } else if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
                    this.#deps.log?.("the container refused a part", { answer, status: response.status });
                    await this.#finish(job, "failed", "bad_request");

                    return "finished";
                }
            } catch (error) {
                this.#deps.log?.("a part did not get through", error);
            }

            await this.#deps.sleep(500 * 2 ** attempt);
        }

        return "retry";
    }

    async #extract(job: JobRecord, parts: number, signal: AbortSignal): Promise<Outcome> {
        const query = new URLSearchParams({
            format: job.format,
            mime: job.mime,
            ocr: job.ocr ? "1" : "0",
            parts: String(parts),
        });

        // Only a document with a page count (a PDF) can go on from a page; any other is read whole again.
        if (job.slicesDone > 0 && job.pagesTotal > 0) {
            query.set("fromPage", String(job.pagesDone + 1));
        }

        const response = await this.#deps.container.fetch(`/jobs/${job.jobId}/extract?${query.toString()}`, { method: "POST", signal });

        if (!response.ok || response.body === null) {
            const answer = await response.text().catch(() => "");

            this.#deps.log?.("the container refused the extract", { answer, status: response.status });

            if (response.status === 409) {
                await this.#deleteRemote(job);
            } else if (response.status === 400) {
                await this.#finish(job, "failed", "bad_request");

                return "finished";
            }

            return "retry";
        }

        const slices = await this.#loadSlices();

        try {
            for await (const line of readLines(response.body, MAX_EVENT_LINE_BYTES, signal)) {
                this.#lastEventAt = this.#deps.now();

                if (isTerminal(job.state) || (await this.#handleLine(job, slices, line)) === "finished") {
                    return "finished";
                }
            }
        } catch (error) {
            if (error instanceof LineTooLongError) {
                await this.#finish(job, "failed", "slice_too_large");

                return "finished";
            }

            throw error;
        }

        // The stream ended with no `done` and no `error`: the container went away.
        return "retry";
    }

    /** One event line of the stream. */
    async #handleLine(job: JobRecord, slices: SliceEntry[], line: Uint8Array): Promise<"finished" | "next"> {
        const head = peekSlice(line);

        if (head !== undefined) {
            return (await this.#storeSlice(job, slices, line, head)) ? "next" : "finished";
        }

        let event: unknown;

        try {
            event = JSON.parse(decoder.decode(line));
        } catch {
            await this.#finish(job, "failed", "bad_event");

            return "finished";
        }

        if (!isRecord(event)) {
            return "next";
        }

        switch (event.type) {
            case "done": {
                await this.#complete(job, slices);

                return "finished";
            }

            case "error": {
                await this.#finish(job, "failed", typeof event.reason === "string" && event.reason !== "" ? event.reason : "extraction_failed");

                return "finished";
            }

            case "meta": {
                if (typeof event.pages === "number" && event.pages > 0) {
                    job.pagesTotal = event.pages;
                    await this.#save(job);
                }

                return "next";
            }

            case "slice": {
                // Its page range was not at the start of the line.
                return (await this.#storeSlice(job, slices, line, event as { from: unknown; to: unknown })) ? "next" : "finished";
            }

            default: {
                // `ping`, and any event a newer server adds.
                return "next";
            }
        }
    }

    /**
     * Writes one slice to R2 as the server sent it, then records it. In that order: a kill between the two only makes the
     * slice be read again. The line is stored before it is decoded, and nothing but its counts is kept after.
     */
    async #storeSlice(job: JobRecord, slices: SliceEntry[], line: Uint8Array, range: { from: unknown; to: unknown }): Promise<boolean> {
        const { from, to } = range;

        if (typeof from !== "number" || typeof to !== "number" || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || to < from) {
            await this.#finish(job, "failed", "bad_event");

            return false;
        }

        const key = sliceKey(job.fileId, job.jobId, from, to);

        await this.#deps.files.put(key, line, { httpMetadata: { contentType: "application/json" } });

        if (isTerminal(job.state)) {
            return false;
        }

        let event: unknown;

        try {
            event = JSON.parse(decoder.decode(line));
        } catch {
            await this.#finish(job, "failed", "bad_event");

            return false;
        }

        const outcomes = isRecord(event) ? outcomesOf(event) : undefined;
        const entry: SliceEntry = {
            chars: isRecord(event) ? countChars(event) : 0,
            from,
            key,
            outcomes: outcomes?.counts,
            to,
            warnings: newWarnings(
                slices.filter((slice) => slice.from !== from),
                isRecord(event) ? warningsOf(event) : [],
            ),
        };
        const at = slices.findIndex((slice) => slice.from === from);

        if (at === -1) {
            slices.push(entry);
        } else {
            slices[at] = entry;
        }

        slices.sort((a, b) => a.from - b.from);
        await this.#deps.store.put(SLICES_KEY, slices);

        if (outcomes !== undefined) {
            // A slice read again replaces what its first read listed; only the counts are exact past the cap.
            const stored = await this.#loadProblems();
            const others = stored.filter(({ page }) => page < from || page > to);
            const problems = [...others, ...outcomes.problems.filter(({ page }) => page >= from && page <= to)]
                .toSorted((a, b) => a.page - b.page)
                .slice(0, MAX_PROBLEM_PAGES_PER_JOB);

            this.#problems = problems;
            await this.#deps.store.put(PROBLEMS_KEY, problems);
        }

        job.pagesDone = Math.max(job.pagesDone, to);
        job.slicesDone = slices.length;
        job.attempts = 0;
        await this.#save(job);

        const now = this.#deps.now();

        if (now - this.#lastProgressAt >= PROGRESS_INTERVAL_MS) {
            this.#lastProgressAt = now;
            await this.#send(this.#message("progress", job)).catch((error: unknown) => {
                this.#deps.log?.("a progress message was not sent", error);
            });
        }

        return true;
    }

    /** The manifest, then the end of the job. */
    async #complete(job: JobRecord, slices: SliceEntry[]): Promise<void> {
        const totalChars = slices.reduce((sum, slice) => sum + slice.chars, 0);

        // Every slice read, here or before a restart, was empty: the same answer a whole read gives (a scan).
        if (totalChars === 0) {
            await this.#finish(job, "failed", "no_text");

            return;
        }

        const outcomeFields = pageOutcomesOf(slices, await this.#loadProblems());
        const manifest: Manifest = {
            completedAt: this.#deps.now(),
            fileId: job.fileId,
            format: job.format,
            jobId: job.jobId,
            mime: job.mime,
            ocr: job.ocr,
            ...outcomeFields,
            pagesDone: job.pagesDone,
            pagesTotal: Math.max(job.pagesTotal, job.pagesDone),
            slices: slices.map(({ chars, from, key, to }) => {
                return { chars, from, key, to };
            }),
            totalChars,
            warnings: slices.flatMap((slice) => slice.warnings).slice(0, MAX_WARNINGS_PER_JOB),
        };

        await this.#deps.files.put(manifestKey(job.fileId, job.jobId), JSON.stringify(manifest), { httpMetadata: { contentType: "application/json" } });
        await this.#finish(job, "done");
    }

    /**
     * Ends the job: the state is set before anything is awaited, so a cancel, a timeout and the run that is reading
     * the stream cannot each end it. The final message goes out before the cleanup, which is best effort.
     */
    async #finish(job: JobRecord, state: "cancelled" | "done" | "failed", reason?: string): Promise<void> {
        if (isTerminal(job.state)) {
            return;
        }

        job.state = state;
        job.reason = reason;

        if (state === "done") {
            job.pagesTotal = Math.max(job.pagesTotal, job.pagesDone);
        }

        this.#attemptAbort?.abort();
        await this.#save(job);
        await this.#notifyEnd(job);
        await this.#cleanup(job, state);

        if (job.notified) {
            await this.#deps.disarm();
        }
    }

    async #notifyEnd(job: JobRecord): Promise<void> {
        try {
            await this.#send(this.#message(job.state === "done" ? "done" : "failed", job));
            job.notified = true;
        } catch (error) {
            // Left unset: the alarm tries again.
            this.#deps.log?.("the final message was not sent", error);
        }

        await this.#save(job);
    }

    async #send(message: ExtractionMessage): Promise<void> {
        let lastError: unknown;

        for (let attempt = 0; attempt < 3; attempt += 1) {
            try {
                await this.#deps.queue.send(message);

                return;
            } catch (error) {
                lastError = error;
                await this.#deps.sleep(250 * 2 ** attempt);
            }
        }

        throw lastError;
    }

    #message(type: ExtractionMessage["type"], job: JobRecord): ExtractionMessage {
        return {
            fileId: job.fileId,
            jobId: job.jobId,
            pagesDone: job.pagesDone,
            pagesTotal: job.pagesTotal,
            type,
            ...(job.reason !== undefined && type === "failed" && { reason: job.reason }),
        };
    }

    async #deleteRemote(job: JobRecord): Promise<void> {
        try {
            const response = await this.#deps.container.fetch(`/jobs/${job.jobId}`, { method: "DELETE" });

            await response.body?.cancel();
        } catch {
            // Best effort: the container may already be gone.
        }
    }

    /** The container's copy of the job is deleted and its instance is stopped (cancelled and failed jobs: killed). */
    async #cleanup(job: JobRecord, state: "cancelled" | "done" | "failed"): Promise<void> {
        // Asking an idle object's container for anything would start one.
        if (!job.containerUsed) {
            return;
        }

        await this.#deleteRemote(job);

        try {
            await (state === "done" ? this.#deps.container.stop() : this.#deps.container.destroy());
        } catch (error) {
            this.#deps.log?.("the container was not stopped", error);
        }
    }
}
