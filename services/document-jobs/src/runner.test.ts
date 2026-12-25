import { describe, expect, it } from "vitest";

import { JOB_TIMEOUT_MS, MAX_ATTEMPTS, MAX_JOB_BYTES, MAX_PROBLEM_PAGES_PER_JOB, PART_BYTES, PROGRESS_INTERVAL_MS } from "./constants";
import type { Harness } from "./harness";
import { container, makeHarness, MIB, ndjson, sixPages, slice, spec } from "./harness";
import type { JobRecord, Manifest } from "./messages";
import { JobRunner } from "./runner";

const run = async (harness: Harness): Promise<JobRunner> => {
    const runner = new JobRunner(harness.deps);

    await runner.begin(spec);
    await runner.whenIdle();

    return runner;
};

const puts = (harness: Harness) => harness.calls.filter((call) => call.method === "PUT");
const extracts = (harness: Harness) => harness.calls.filter((call) => call.method === "POST");

describe("transfer", () => {
    it("splits a file into 64 MiB parts with the right ranges", async () => {
        const harness = makeHarness({ script: container((_call, init) => sixPages(init)) });

        harness.objects.set(spec.key, 2 * PART_BYTES + 5);

        await run(harness);

        expect(harness.ranges).toStrictEqual([
            { length: PART_BYTES, offset: 0 },
            { length: PART_BYTES, offset: PART_BYTES },
            { length: 5, offset: 2 * PART_BYTES },
        ]);
        expect(puts(harness).map((call) => call.path)).toStrictEqual(["/jobs/job-1/parts/0", "/jobs/job-1/parts/1", "/jobs/job-1/parts/2"]);

        const [extract] = extracts(harness);

        expect(extract?.path).toBe("/jobs/job-1/extract");
        expect(Object.fromEntries(extract?.query ?? [])).toStrictEqual({ format: "markdown", mime: "application/pdf", ocr: "0", parts: "3" });
        expect(PART_BYTES).toBe(64 * MIB);
    });

    it("sends exactly one part for a small file, and the OCR flag as asked", async () => {
        const harness = makeHarness({ script: container((_call, init) => sixPages(init)) });
        const runner = new JobRunner(harness.deps);

        await runner.begin({ ...spec, format: "plain", ocr: true });
        await runner.whenIdle();

        expect(harness.ranges).toStrictEqual([{ length: 10, offset: 0 }]);
        expect(Object.fromEntries(extracts(harness)[0]?.query ?? [])).toMatchObject({ format: "plain", ocr: "1", parts: "1" });
    });

    it("refuses an object over 2 GiB before any byte is read or sent", async () => {
        const harness = makeHarness({ script: container((_call, init) => sixPages(init)) });

        harness.objects.set(spec.key, MAX_JOB_BYTES + 1);

        const runner = await run(harness);

        expect(await runner.status()).toMatchObject({ reason: "too_large", state: "failed" });
        expect(harness.ranges).toHaveLength(0);
        // Nothing was asked of the container, not even to clean up: that would start an instance for a job that never used one.
        expect(harness.calls).toHaveLength(0);
        expect(harness.destroyed + harness.stopped).toBe(0);
        expect(harness.messages).toStrictEqual([{ fileId: "file-1", jobId: "job-1", pagesDone: 0, pagesTotal: 0, reason: "too_large", type: "failed" }]);
    });

    it("takes an object of exactly 2 GiB", async () => {
        const harness = makeHarness({ script: container((_call, init) => sixPages(init)) });

        harness.objects.set(spec.key, MAX_JOB_BYTES);

        await run(harness);

        expect(puts(harness)).toHaveLength(MAX_JOB_BYTES / PART_BYTES);
    });

    it("fails a missing or empty object", async () => {
        const missing = makeHarness({ script: container((_call, init) => sixPages(init)) });

        missing.objects.clear();

        expect(await (await run(missing)).status()).toMatchObject({ reason: "not_found", state: "failed" });
        expect(missing.calls).toHaveLength(0);

        const empty = makeHarness({ script: container((_call, init) => sixPages(init)) });

        empty.objects.set(spec.key, 0);

        expect(await (await run(empty)).status()).toMatchObject({ reason: "empty", state: "failed" });
        expect(empty.calls).toHaveLength(0);
    });

    it("clears a part the container already holds (409) and sends it again", async () => {
        let first = true;
        const harness = makeHarness({
            script: (call, init) => {
                if (call.method === "PUT" && first) {
                    first = false;

                    return Response.json({ error: "busy" }, { status: 409 });
                }

                if (call.method === "PUT") {
                    return Response.json({});
                }

                return call.method === "DELETE" ? new Response(null, { status: 204 }) : sixPages(init);
            },
        });

        expect(await (await run(harness)).status()).toMatchObject({ state: "done" });
        expect(harness.calls.map((call) => call.method)).toStrictEqual(["PUT", "DELETE", "PUT", "POST", "DELETE"]);
    });

    it("fails a part the container refuses for good", async () => {
        const harness = makeHarness({ script: () => Response.json({ error: "too big" }, { status: 413 }) });

        expect(await (await run(harness)).status()).toMatchObject({ reason: "too_large", state: "failed" });
    });
});

describe("slices", () => {
    it("writes each slice to R2 in order, then a manifest with the total and the warnings", async () => {
        const harness = makeHarness({
            script: container((_call, init) =>
                ndjson(
                    [
                        { pages: 6, slices: 3, type: "meta" },
                        slice(1, 2, { warnings: [{ message: "a", source: "x" }] }),
                        { type: "ping" },
                        slice(3, 4, { warnings: [{ message: "a", source: "x" }] }),
                        slice(5, 6),
                        { pages: 6, readPages: 6, type: "done" },
                    ],
                    "close",
                    init?.signal,
                ),
            ),
        });
        const runner = await run(harness);

        expect([...harness.written.keys()]).toStrictEqual([
            "extracted/file-1/job-1/slices/1-2.json",
            "extracted/file-1/job-1/slices/3-4.json",
            "extracted/file-1/job-1/slices/5-6.json",
            "extracted/file-1/job-1/manifest.json",
        ]);
        // A slice is stored as the server sent it.
        expect(JSON.parse(harness.written.get("extracted/file-1/job-1/slices/3-4.json") ?? "")).toMatchObject({ from: 3, to: 4, type: "slice" });

        const manifest = JSON.parse(harness.written.get("extracted/file-1/job-1/manifest.json") ?? "") as Manifest;

        expect(manifest.slices.map(({ from, to }) => [from, to])).toStrictEqual([
            [1, 2],
            [3, 4],
            [5, 6],
        ]);
        expect(manifest).toMatchObject({ fileId: "file-1", pagesDone: 6, pagesTotal: 6, totalChars: "page 1".length * 6 });
        expect(manifest.warnings).toStrictEqual([{ message: "a", source: "x" }]);
        expect(await runner.status()).toMatchObject({ pagesDone: 6, pagesTotal: 6, slicesDone: 3, state: "done" });
        expect(harness.messages.at(-1)).toStrictEqual({ fileId: "file-1", jobId: "job-1", pagesDone: 6, pagesTotal: 6, type: "done" });
        // The container's copy is deleted and its instance stopped.
        expect(harness.calls.at(-1)).toMatchObject({ method: "DELETE", path: "/jobs/job-1" });
        expect(harness.stopped).toBe(1);
        expect(harness.destroyed).toBe(0);
    });

    it("reads a document that is not a PDF as one slice with no page count", async () => {
        const harness = makeHarness({
            script: container(() =>
                ndjson(
                    [
                        { pages: null, slices: 1, type: "meta" },
                        slice(1, 1, { content: "hello", pages: undefined }),
                        { pages: null, readPages: 0, type: "done" },
                    ],
                    "close",
                ),
            ),
        });
        const runner = await run(harness);

        expect(await runner.status()).toMatchObject({ pagesDone: 1, pagesTotal: 1, state: "done" });
    });

    it("sends progress at most every 3 seconds, then the end", async () => {
        const events = [
            { pages: 10, slices: 10, type: "meta" },
            ...Array.from({ length: 10 }, (_, index) => slice(index + 1, index + 1)),
            { pages: 10, readPages: 10, type: "done" },
        ];
        const harness = makeHarness({
            // Each slice takes a second.
            onPut: (state) => {
                state.clock.now += 1000;
            },
            script: container((_call, init) => ndjson(events, "close", init?.signal)),
        });

        await run(harness);

        const progress = harness.messages.filter((message) => message.type === "progress");

        expect(progress.map((message) => message.pagesDone)).toStrictEqual([1, 4, 7, 10]);
        expect(progress.every((message) => message.pagesTotal === 10)).toBe(true);
        expect(PROGRESS_INTERVAL_MS).toBe(3000);
        expect(harness.messages.map((message) => message.type).at(-1)).toBe("done");
    });

    it("fails with the server's reason, and keeps the slices already stored", async () => {
        const harness = makeHarness({
            script: container(() =>
                ndjson([{ pages: 6, slices: 3, type: "meta" }, slice(1, 2), { error: "no", reason: "slice_crashed", status: 500, type: "error" }], "close"),
            ),
        });
        const runner = await run(harness);

        expect(await runner.status()).toMatchObject({ pagesDone: 2, reason: "slice_crashed", slicesDone: 1, state: "failed" });
        expect(harness.written.has("extracted/file-1/job-1/slices/1-2.json")).toBe(true);
        expect(harness.written.has("extracted/file-1/job-1/manifest.json")).toBe(false);
        expect(harness.messages.at(-1)).toStrictEqual({
            fileId: "file-1",
            jobId: "job-1",
            pagesDone: 2,
            pagesTotal: 6,
            reason: "slice_crashed",
            type: "failed",
        });
        expect(harness.destroyed).toBe(1);
    });

    it("reports a scan as failed no_text", async () => {
        const harness = makeHarness({
            script: container(() =>
                ndjson(
                    [
                        { pages: 3, slices: 1, type: "meta" },
                        { error: "No text", reason: "no_text", scanned: true, status: 422, type: "error" },
                    ],
                    "close",
                ),
            ),
        });

        expect(harness.messages).toHaveLength(0);
        expect(await (await run(harness)).status()).toMatchObject({ reason: "no_text", state: "failed" });
    });

    it("fails an event line that is not JSON, and a slice with no page range", async () => {
        const garbled = makeHarness({ script: container(() => new Response("this is not json\n")) });

        expect(await (await run(garbled)).status()).toMatchObject({ reason: "bad_event", state: "failed" });

        const odd = makeHarness({ script: container(() => ndjson([{ from: 3, to: 1, type: "slice" }], "close")) });

        expect(await (await run(odd)).status()).toMatchObject({ reason: "bad_event", state: "failed" });
    });
});

describe("a container that goes away", () => {
    it("goes on from the page after the last stored slice, sending the parts again", async () => {
        let extractCalls = 0;
        const harness = makeHarness({
            script: container((call, init) => {
                extractCalls += 1;

                if (extractCalls === 1) {
                    // The instance is killed after two slices: the stream ends with no `done`.
                    return ndjson([{ pages: 6, slices: 3, type: "meta" }, slice(1, 2), slice(3, 4)], "error", init?.signal);
                }

                expect(call.query.get("fromPage")).toBe("5");

                return ndjson([{ pages: 6, slices: 1, type: "meta" }, slice(5, 6), { pages: 6, readPages: 2, type: "done" }], "close", init?.signal);
            }),
        });
        const runner = await run(harness);

        expect(extractCalls).toBe(2);
        expect(extracts(harness)[0]?.query.has("fromPage")).toBe(false);
        // A new instance holds nothing: every part goes again.
        expect(puts(harness)).toHaveLength(2);
        expect([...harness.written.keys()].filter((key) => key.includes("/slices/"))).toStrictEqual([
            "extracted/file-1/job-1/slices/1-2.json",
            "extracted/file-1/job-1/slices/3-4.json",
            "extracted/file-1/job-1/slices/5-6.json",
        ]);

        const manifest = JSON.parse(harness.written.get("extracted/file-1/job-1/manifest.json") ?? "") as Manifest;

        expect(manifest.slices.map(({ from, to }) => [from, to])).toStrictEqual([
            [1, 2],
            [3, 4],
            [5, 6],
        ]);
        expect(await runner.status()).toMatchObject({ pagesDone: 6, slicesDone: 3, state: "done" });
    });

    it("also goes on when the stream ends cleanly with no done", async () => {
        let extractCalls = 0;
        const harness = makeHarness({
            script: container((_call, init) => {
                extractCalls += 1;

                return extractCalls === 1
                    ? ndjson([{ pages: 4, slices: 2, type: "meta" }, slice(1, 2)], "close")
                    : ndjson([{ pages: 4, slices: 1, type: "meta" }, slice(3, 4), { pages: 4, readPages: 2, type: "done" }], "close", init?.signal);
            }),
        });

        expect(await (await run(harness)).status()).toMatchObject({ pagesDone: 4, state: "done" });
        expect(extracts(harness)[1]?.query.get("fromPage")).toBe("3");
    });

    it("gives up after the attempts with no slice between them", async () => {
        const harness = makeHarness({ script: container(() => new Response("down", { status: 503 })) });
        const runner = await run(harness);

        expect(extracts(harness)).toHaveLength(MAX_ATTEMPTS);
        expect(await runner.status()).toMatchObject({ reason: "container_failed", state: "failed" });
        expect(harness.messages.at(-1)).toMatchObject({ reason: "container_failed", type: "failed" });
    });

    it("starts again in a new instance from what the old one stored (the alarm)", async () => {
        let extractCalls = 0;
        const stored = new Map<string, unknown>();
        const written = new Map<string, string>();
        // The first instance reads one slice and is then evicted: its stream never ends.
        const first = makeHarness({
            script: container((_call, init) => {
                extractCalls += 1;

                return ndjson([{ pages: 6, slices: 3, type: "meta" }, slice(1, 2)], "hang", init?.signal);
            }),
            stored,
            written,
        });
        const evicted = new JobRunner(first.deps);

        await evicted.begin(spec);
        await waitFor(() => stored.has("slices") && (stored.get("slices") as unknown[]).length === 1);

        // The second instance knows only storage and R2.
        const second = makeHarness({
            script: container((call, init) => {
                expect(call.query.get("fromPage")).toBe("3");

                return ndjson(
                    [{ pages: 6, slices: 2, type: "meta" }, slice(3, 4), slice(5, 6), { pages: 6, readPages: 4, type: "done" }],
                    "close",
                    init?.signal,
                );
            }),
            stored,
            written,
        });
        const revived = new JobRunner(second.deps);

        await revived.watchdog();
        await revived.whenIdle();

        expect(extractCalls).toBe(1);
        expect(await revived.status()).toMatchObject({ pagesDone: 6, slicesDone: 3, state: "done" });
        expect(second.messages.at(-1)?.type).toBe("done");
    });

    it("ends a stream that has gone silent, and reads on from the last slice", async () => {
        let extractCalls = 0;
        const harness = makeHarness({
            script: container((call, init) => {
                extractCalls += 1;

                if (extractCalls === 1) {
                    return ndjson([{ pages: 4, slices: 2, type: "meta" }, slice(1, 2)], "hang", init?.signal);
                }

                expect(call.query.get("fromPage")).toBe("3");

                return ndjson([{ pages: 4, slices: 1, type: "meta" }, slice(3, 4), { pages: 4, readPages: 2, type: "done" }], "close", init?.signal);
            }),
        });
        const runner = new JobRunner(harness.deps);

        await runner.begin(spec);
        await waitFor(() => harness.written.has("extracted/file-1/job-1/slices/1-2.json"));

        // No event for ten minutes.
        harness.clock.now += 10 * 60 * 1000;
        await runner.watchdog();
        await runner.whenIdle();

        expect(extractCalls).toBe(2);
        expect(await runner.status()).toMatchObject({ pagesDone: 4, state: "done" });
    });
});

describe("cancel and limits", () => {
    it("cancel drops the stream, deletes the container's copy and destroys it", async () => {
        const harness = makeHarness({
            script: container((_call, init) => ndjson([{ pages: 6, slices: 3, type: "meta" }, slice(1, 2)], "hang", init?.signal)),
        });
        const runner = new JobRunner(harness.deps);

        await runner.begin(spec);
        await waitFor(() => harness.written.has("extracted/file-1/job-1/slices/1-2.json"));

        expect(await runner.cancel()).toMatchObject({ pagesDone: 2, reason: "cancelled", state: "cancelled" });
        await runner.whenIdle();

        expect(harness.calls.some((call) => call.method === "DELETE" && call.path === "/jobs/job-1")).toBe(true);
        expect(harness.destroyed).toBe(1);
        expect(harness.messages.at(-1)).toStrictEqual({ fileId: "file-1", jobId: "job-1", pagesDone: 2, pagesTotal: 6, reason: "cancelled", type: "failed" });
        // What was read stays, and the job is not read again.
        expect(harness.written.has("extracted/file-1/job-1/slices/1-2.json")).toBe(true);
        expect(harness.written.has("extracted/file-1/job-1/manifest.json")).toBe(false);
        expect(extracts(harness)).toHaveLength(1);
    });

    it("cancel of a finished job changes nothing, and of an unknown job answers nothing", async () => {
        const harness = makeHarness({ script: container((_call, init) => sixPages(init)) });
        const runner = await run(harness);

        expect(await runner.cancel()).toMatchObject({ state: "done" });
        expect(await new JobRunner(makeHarness({ script: container(() => new Response()) }).deps).cancel()).toBeUndefined();
    });

    it("fails a job that has run for more than 2 hours", async () => {
        const stored = new Map<string, unknown>();
        const record: JobRecord = {
            ...spec,
            attempts: 0,
            containerUsed: true,
            notified: false,
            pagesDone: 2,
            pagesTotal: 6,
            slicesDone: 1,
            startedAt: 1_700_000_000_000,
            state: "running",
            updatedAt: 1_700_000_000_000,
        };

        stored.set("job", record);

        const harness = makeHarness({ script: container((_call, init) => sixPages(init)), stored });

        harness.clock.now = record.startedAt + JOB_TIMEOUT_MS + 1;

        const runner = new JobRunner(harness.deps);

        await runner.watchdog();

        expect(await runner.status()).toMatchObject({ reason: "job_timeout", state: "failed" });
        expect(harness.messages.at(-1)).toMatchObject({ reason: "job_timeout", type: "failed" });
        expect(extracts(harness)).toHaveLength(0);
    });
});

describe("the queue", () => {
    it("sends the final message again from the alarm when the queue was down", async () => {
        let down = true;
        const harness = makeHarness({ queueFails: () => down, script: container((_call, init) => sixPages(init)) });
        const runner = await run(harness);

        expect(await runner.status()).toMatchObject({ state: "done" });
        expect(harness.messages).toHaveLength(0);

        down = false;
        await runner.watchdog();

        expect(harness.messages).toStrictEqual([{ fileId: "file-1", jobId: "job-1", pagesDone: 6, pagesTotal: 6, type: "done" }]);

        await runner.watchdog();

        expect(harness.messages).toHaveLength(1);
    });
});

describe("begin", () => {
    it("is idempotent for the same job and a conflict for another file under the same id", async () => {
        const harness = makeHarness({ script: container((_call, init) => sixPages(init)) });
        const runner = new JobRunner(harness.deps);

        expect((await runner.begin(spec)).status).toBe("created");
        await runner.whenIdle();
        expect((await runner.begin(spec)).status).toBe("existing");
        expect(
            (
                await runner.begin({
                    ...spec,
                    key: "agent-files/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/12345678-1234-1234-1234-123456789abd",
                })
            ).status,
        ).toBe("conflict");
        expect(extracts(harness)).toHaveLength(1);
    });

    it("reads a failed job again from its last slice", async () => {
        let extractCalls = 0;
        const harness = makeHarness({
            script: container((call, init) => {
                extractCalls += 1;

                return extractCalls === 1
                    ? ndjson([{ pages: 4, slices: 2, type: "meta" }, slice(1, 2), { error: "x", reason: "slice_crashed", status: 500, type: "error" }], "close")
                    : (expect(call.query.get("fromPage")).toBe("3"),
                      ndjson([{ pages: 4, slices: 1, type: "meta" }, slice(3, 4), { pages: 4, readPages: 2, type: "done" }], "close", init?.signal));
            }),
        });
        const runner = await run(harness);

        expect(await runner.status()).toMatchObject({ state: "failed" });
        expect((await runner.begin(spec)).status).toBe("existing");
        await runner.whenIdle();
        expect(await runner.status()).toMatchObject({ pagesDone: 4, reason: undefined, state: "done" });
    });
});

/** Waits for a condition the background run reaches, without a fixed delay. */
async function waitFor(condition: () => boolean): Promise<void> {
    for (let index = 0; index < 200 && !condition(); index += 1) {
        await new Promise((resolve) => {
            setTimeout(resolve, 5);
        });
    }

    expect(condition()).toBe(true);
}

describe("scoping and safety", () => {
    it("writes each job's output under its own folder, so two jobs on one file never overwrite each other", async () => {
        const written = new Map<string, string>();
        const first = makeHarness({ script: container((_call, init) => sixPages(init)), written });
        const second = makeHarness({ script: container((_call, init) => sixPages(init)), written });
        const runner = new JobRunner(second.deps);

        await run(first);
        await runner.begin({ ...spec, jobId: "job-2" });
        await runner.whenIdle();

        expect(written.has("extracted/file-1/job-1/manifest.json")).toBe(true);
        expect(written.has("extracted/file-1/job-2/manifest.json")).toBe(true);
        expect(written.has("extracted/file-1/job-2/slices/3-4.json")).toBe(true);

        for (const key of written.keys()) {
            expect(key.startsWith("extracted/file-1/job-")).toBe(true);
        }
    });

    it("stores a slice whose page range is not at the start of the line", async () => {
        const harness = makeHarness({
            script: container(() =>
                ndjson(
                    [
                        { pages: 2, slices: 1, type: "meta" },
                        { content: "x", from: 1, pages: [], to: 2, type: "slice" },
                        { pages: 2, readPages: 2, type: "done" },
                    ],
                    "close",
                ),
            ),
        });

        expect(await (await run(harness)).status()).toMatchObject({ pagesDone: 2, state: "done" });
        expect(harness.written.has("extracted/file-1/job-1/slices/1-2.json")).toBe(true);
    });

    it("fails a slice line over the cap in bytes, whatever its length in characters", async () => {
        const line = `{"type":"slice","from":1,"to":1,"content":"${"é".repeat(5 * 1024 * 1024)}"}\n`;
        const harness = makeHarness({ script: container(() => new Response(line)) });

        // 5 Mi characters of two bytes each: over 8 MiB.
        expect(await (await run(harness)).status()).toMatchObject({ reason: "slice_too_large", state: "failed" });
        expect(harness.written.size).toBe(0);
    });

    it("keeps at most a few warnings per slice and per job", async () => {
        const many = (tag: string) => Array.from({ length: 60 }, (_, index) => ({ message: `${tag}${index}`, source: "x" }));
        const harness = makeHarness({
            script: container(() =>
                ndjson(
                    [
                        { pages: 6, slices: 3, type: "meta" },
                        slice(1, 2, { warnings: many("a") }),
                        slice(3, 4, { warnings: many("b") }),
                        slice(5, 6, { warnings: many("c") }),
                        { pages: 6, readPages: 6, type: "done" },
                    ],
                    "close",
                ),
            ),
        });

        await run(harness);

        const manifest = JSON.parse(harness.written.get("extracted/file-1/job-1/manifest.json") ?? "") as Manifest;

        expect(manifest.warnings).toHaveLength(60);
        expect(new Set(manifest.warnings.map((warning) => warning.message)).size).toBe(60);
    });
});

describe("page outcomes", () => {
    const manifestOf = (harness: Harness): Manifest => JSON.parse(harness.written.get("extracted/file-1/job-1/manifest.json") ?? "") as Manifest;
    const outcomes = (counts: { degraded?: number; empty?: number; failed?: number; succeeded?: number }, pages: unknown[] = []) => {
        return { pageOutcomes: { degraded: 0, empty: 0, failed: 0, succeeded: 0, ...counts, pages } };
    };

    it("adds up the slices' counts and lists the degraded and failed pages in page order", async () => {
        const harness = makeHarness({
            script: container((_call, init) =>
                ndjson(
                    [
                        { pages: 6, slices: 3, type: "meta" },
                        slice(1, 2, outcomes({ empty: 1, succeeded: 1 }, [{ outcome: "empty", page: 2, reason: "blank" }])),
                        slice(
                            3,
                            4,
                            outcomes({ degraded: 1, failed: 1 }, [
                                { outcome: "degraded", page: 3, reason: "doubtful_words" },
                                { outcome: "failed", page: 4, reason: "dropped" },
                            ]),
                        ),
                        slice(5, 6, outcomes({ succeeded: 2 })),
                        { pages: 6, readPages: 6, type: "done" },
                    ],
                    "close",
                    init?.signal,
                ),
            ),
        });

        await run(harness);

        const manifest = manifestOf(harness);

        // Blank pages are counted, not listed.
        expect(manifest.pageOutcomes).toStrictEqual({ degraded: 1, empty: 1, failed: 1, succeeded: 3 });
        expect(manifest.problemPages).toStrictEqual([
            { outcome: "degraded", page: 3, reason: "doubtful_words" },
            { outcome: "failed", page: 4, reason: "dropped" },
        ]);
        // The slice list keeps its shape.
        expect(manifest.slices[0]).toStrictEqual({ chars: 12, from: 1, key: "extracted/file-1/job-1/slices/1-2.json", to: 2 });
    });

    it("keeps the problem page of a three-frame image, whose one slice covers all its frames", async () => {
        const harness = makeHarness({
            script: container((_call, init) =>
                ndjson(
                    [
                        { pages: 3, slices: 1, type: "meta" },
                        slice(
                            1,
                            3,
                            outcomes({ degraded: 2, succeeded: 1 }, [
                                { outcome: "degraded", page: 2, reason: "mostly_doubtful" },
                                { outcome: "degraded", page: 3, reason: "doubtful_words" },
                            ]),
                        ),
                        { pages: 3, readPages: 3, type: "done" },
                    ],
                    "close",
                    init?.signal,
                ),
            ),
        });

        await run(harness);

        expect(manifestOf(harness).problemPages).toStrictEqual([
            { outcome: "degraded", page: 2, reason: "mostly_doubtful" },
            { outcome: "degraded", page: 3, reason: "doubtful_words" },
        ]);
    });

    it("leaves the fields out for a server that reports none, and ignores what it cannot read", async () => {
        const harness = makeHarness({
            script: container((_call, init) =>
                ndjson(
                    [
                        { pages: 6, slices: 3, type: "meta" },
                        slice(1, 2),
                        slice(3, 4, { pageOutcomes: { degraded: "many", empty: 0, failed: 0, pages: [], succeeded: 2 } }),
                        slice(5, 6, { pageOutcomes: { degraded: -1, empty: 0, failed: 0, succeeded: 2 } }),
                        { pages: 6, readPages: 6, type: "done" },
                    ],
                    "close",
                    init?.signal,
                ),
            ),
        });

        await run(harness);

        expect(manifestOf(harness)).not.toHaveProperty("pageOutcomes");
        expect(manifestOf(harness)).not.toHaveProperty("problemPages");
    });

    it("drops listed pages that are not valid or not in the slice, and caps the list but not the counts", async () => {
        const many = Array.from({ length: MAX_PROBLEM_PAGES_PER_JOB + 30 }, (_, index) => ({ outcome: "failed", page: 1 + index, reason: "dropped" }));
        const harness = makeHarness({
            script: container((_call, init) =>
                ndjson(
                    [
                        { pages: 2, slices: 1, type: "meta" },
                        slice(1, 600, {
                            ...outcomes({ failed: 530 }, [
                                ...many,
                                { outcome: "failed", page: 9999, reason: "dropped" },
                                { outcome: "failed", page: 2, reason: "Not a Reason!" },
                                { outcome: "succeeded", page: 3, reason: "x" },
                            ]),
                            pages: [{ content: "text", pageNumber: 1 }],
                        }),
                        { pages: 600, readPages: 600, type: "done" },
                    ],
                    "close",
                    init?.signal,
                ),
            ),
        });

        await run(harness);

        const manifest = manifestOf(harness);

        expect(manifest.pageOutcomes?.failed).toBe(530);
        expect(manifest.problemPages).toHaveLength(MAX_PROBLEM_PAGES_PER_JOB);
        expect(manifest.problemPages?.at(0)).toStrictEqual({ outcome: "failed", page: 1, reason: "dropped" });
        expect(manifest.problemPages?.every((problem) => problem.page <= 600 && problem.reason === "dropped")).toBe(true);
    });
});

describe("no text", () => {
    it("fails a job whose slices were all empty, also after a restart, as a whole read does", async () => {
        let extractCalls = 0;
        const harness = makeHarness({
            script: container(() => {
                extractCalls += 1;

                const events =
                    extractCalls === 1
                        ? [{ pages: 4, slices: 2, type: "meta" }, slice(1, 2, { pages: [{ content: "", pageNumber: 1 }] })]
                        : [{ pages: 4, slices: 1, type: "meta" }, slice(3, 4, { pages: [] }), { pages: 4, readPages: 2, type: "done" }];

                return ndjson(events, "close");
            }),
        });
        const runner = await run(harness);

        expect(await runner.status()).toMatchObject({ reason: "no_text", state: "failed" });
        expect(harness.written.has("extracted/file-1/job-1/manifest.json")).toBe(false);
        expect(harness.messages.at(-1)).toMatchObject({ reason: "no_text", type: "failed" });
    });
});

describe("the watchdog", () => {
    it("is set again when a step of it throws, and not when the job is over and told", async () => {
        let arms = 0;
        let disarms = 0;
        let failNext = false;
        const harness = makeHarness({ script: container((_call, init) => sixPages(init)) });
        const runner = new JobRunner({
            ...harness.deps,
            arm: () => {
                arms += 1;

                return Promise.resolve();
            },
            disarm: () => {
                disarms += 1;

                return Promise.resolve();
            },
            queue: {
                send: (message) => {
                    if (failNext) {
                        return Promise.reject(new Error("queue down"));
                    }

                    harness.messages.push(message);

                    return Promise.resolve();
                },
            },
            store: {
                get: (key) => (failNext ? Promise.reject(new Error("storage down")) : harness.deps.store.get(key)),
                put: (key, value) => harness.deps.store.put(key, value),
            },
        });

        await runner.begin(spec);
        await runner.whenIdle();
        // Over and told: the last tick clears it.
        expect(disarms).toBeGreaterThan(0);

        // A new instance that cannot read its storage: the tick throws, and the alarm must still be set again.
        const fresh = new JobRunner({
            ...harness.deps,
            arm: () => {
                arms += 1;

                return Promise.resolve();
            },
            store: { get: () => Promise.reject(new Error("storage down")), put: () => Promise.resolve() },
        });
        const before = arms;

        await expect(fresh.watchdog()).rejects.toThrow("storage down");
        expect(arms).toBe(before + 1);
        failNext = false;
    });

    it("is set again while the job is open, even when ending it throws", async () => {
        let arms = 0;
        const stored = new Map<string, unknown>();
        const open: JobRecord = {
            ...spec,
            attempts: 0,
            containerUsed: false,
            notified: false,
            pagesDone: 0,
            pagesTotal: 0,
            slicesDone: 0,
            startedAt: 0,
            state: "running",
            updatedAt: 0,
        };

        stored.set("job", open);

        const harness = makeHarness({ script: container((_call, init) => sixPages(init)), stored });

        harness.clock.now = JOB_TIMEOUT_MS * 2;

        const runner = new JobRunner({
            ...harness.deps,
            arm: () => {
                arms += 1;

                return Promise.resolve();
            },
            store: {
                get: (key) => harness.deps.store.get(key),
                put: () => Promise.reject(new Error("storage down")),
            },
        });

        await expect(runner.watchdog()).rejects.toThrow("storage down");
        // The job was not ended (its state was set in memory first, and it is not told): the alarm stays.
        expect(arms).toBe(1);
    });
});
