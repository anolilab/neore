import { describe, expect, it, vi } from "vitest";

import { parseJobSpec } from "../../../services/document-jobs/src/validate";
import { ABANDONED_JOB, documentJobIdOf, hasLiveDocumentJob, isSafeJobPath, JOB_ID_PATTERN } from "./document-job-id";
import { createDocumentJobsClient, isSubmittableDocument, newDocumentJobId, parseDocumentJobStatus, type DocumentJobSpec } from "./document-jobs-client";

const SECRET_REQUIRED = /secret/u;
const KEY = `agent-files/${"a".repeat(64)}/123e4567-e89b-12d3-a456-426614174000`;
const SPEC: DocumentJobSpec = { fileId: "file1", format: "plain", jobId: "job1", key: KEY, mime: "application/pdf", ocr: false };
const STATUS = { fileId: "file1", jobId: "job1", pagesDone: 0, pagesTotal: 0, state: "queued" };

const answer = (status: number, body: unknown = STATUS): Response => Response.json(body, { status });

describe("what the Worker takes", () => {
    it("agrees with the Worker's own check, so a file it would refuse is never submitted", () => {
        const user = "u".repeat(32);
        const knowledgeKey = `knowledge/${user}/${"i".repeat(21)}`;
        const knowledgeFileId = `knowledge:${user}:${"f".repeat(32)}`;
        const pdf = { fileId: "f", key: KEY, mime: "application/pdf" };
        const knowledge = { ...pdf, fileId: knowledgeFileId, key: knowledgeKey };
        const short = { ...pdf, fileId: "knowledge:user-1:f1", key: "knowledge/user-1/upload-1" };
        const accepted = [
            pdf,
            { ...pdf, key: `agent-files/${"b".repeat(64)}`, mime: "text/plain" },
            knowledge,
            { ...pdf, fileId: "knowledge:user-1:file-1", key: "knowledge/user-1/upload_1" },
        ];
        const refused = [
            { ...pdf, key: `uploads/user/abc` },
            { ...pdf, key: `extracted/f/j/manifest.json` },
            { ...pdf, key: `agent-files/${"a".repeat(63)}` },
            { ...pdf, mime: "text/plain; charset=utf-8" },
            { ...pdf, mime: "pdf" },
            { ...pdf, mime: `a/${"b".repeat(300)}` },
            { ...pdf, fileId: "a/b" },
            { ...pdf, fileId: ".." },
            // A knowledge id with a chat key, and a knowledge key with a chat id or another user's.
            { ...pdf, fileId: knowledgeFileId },
            { ...pdf, fileId: "knowledge:" },
            { ...knowledge, fileId: "f" },
            { ...knowledge, fileId: `knowledge:${"v".repeat(32)}:${"f".repeat(32)}` },
            { ...knowledge, fileId: `knowledge:${user}` },
            { ...knowledge, fileId: `${knowledgeFileId}:extra` },
            { ...knowledge, key: `knowledge/${user}` },
            { ...knowledge, key: `knowledge/${user}/../x` },
            { ...knowledge, key: `knowledge/${user}/${"i".repeat(65)}` },
            { ...short, fileId: "knowledge:user-1:f.1" },
            { ...short, fileId: `${short.fileId}\n` },
            { ...short, fileId: "Knowledge:user-1:f1" },
            { ...short, key: "knowledge/user-1/.." },
            { ...short, key: "knowledge/user-1/up.1" },
            { ...short, key: `${short.key}\n` },
            { ...short, key: `${short.key}\nx` },
            { ...short, key: "Knowledge/user-1/upload-1" },
            { ...short, key: "knowledge/user-1/%2e%2e" },
            { ...short, key: "knowledge%2Fuser-1%2Fupload-1" },
            // Letters outside ASCII, U+017F and the Kelvin sign U+212A among them: `\w` takes those two once a pattern ignores case.
            { ...short, key: "knowledge/user-1/upload-\u{17F}" },
            { ...short, key: "knowledge/user-1/upload-\u{212A}" },
            { ...short, fileId: "knowledge:us\u{E9}r:f1", key: "knowledge/us\u{E9}r/upload-1" },
            { ...short, fileId: "knowledge:u\u{17F}er:f1", key: "knowledge/u\u{17F}er/upload-1" },
            { ...short, fileId: "knowledge:\u{212A}:f1", key: "knowledge/\u{212A}/upload-1" },
            { ...knowledge, fileId: `knowledge:${"u".repeat(65)}:f`, key: `knowledge/${"u".repeat(65)}/i` },
            // Both parts fit their own 64, but the whole file id is over its 128.
            { ...knowledge, fileId: `knowledge:${"u".repeat(64)}:${"f".repeat(64)}`, key: `knowledge/${"u".repeat(64)}/i` },
        ];

        for (const [cases, expected] of [
            [accepted, true],
            [refused, false],
        ] as const) {
            for (const file of cases) {
                const worker = parseJobSpec({ ...SPEC, ...file });

                expect(worker.ok, `Worker: ${JSON.stringify(file)}`).toBe(expected);
                expect(isSubmittableDocument(file), `backend: ${JSON.stringify(file)}`).toBe(expected);
            }
        }
    });

    it("makes job ids the Worker accepts, each its own", () => {
        const ids = new Set(Array.from({ length: 50 }, () => newDocumentJobId()));

        expect(ids.size).toBe(50);
        expect([...ids].every((id) => JOB_ID_PATTERN.test(id))).toBe(true);
        expect(parseJobSpec({ ...SPEC, jobId: [...ids][0] }).ok).toBe(true);
        expect(JOB_ID_PATTERN.test(`${ABANDONED_JOB}x`)).toBe(false);
    });

    it("builds a prefix only from ids the Worker's own rules allow, since a queue message names them", () => {
        expect(isSafeJobPath("file1", "job-1_x")).toBe(true);
        expect(isSafeJobPath("k57:abc.def", "123e4567-e89b-12d3-a456-426614174000")).toBe(true);

        for (const [fileId, jobId] of [
            ["", "job1"],
            ["file1", ""],
            ["..", "job1"],
            ["a/../b", "job1"],
            ["file1", "job/1"],
            ["file1", "abandoned:job1"],
            ["file1", "j".repeat(65)],
            ["f".repeat(129), "job1"],
        ] as const) {
            expect(isSafeJobPath(fileId, jobId), `${fileId} ${jobId}`).toBe(false);
        }
    });

    it("tells a run of the Worker from one given up", () => {
        expect(hasLiveDocumentJob({})).toBe(false);
        expect(hasLiveDocumentJob({ extractionJobId: "abc" })).toBe(true);
        expect(hasLiveDocumentJob({ extractionJobId: `${ABANDONED_JOB}abc` })).toBe(false);
        // The marker keeps the id a cancel is sent for.
        expect(documentJobIdOf({})).toBeUndefined();
        expect(documentJobIdOf({ extractionJobId: "abc" })).toBe("abc");
        expect(documentJobIdOf({ extractionJobId: `${ABANDONED_JOB}abc` })).toBe("abc");
    });
});

describe("createDocumentJobsClient", () => {
    it("is never made without the secret: an empty header is never sent", () => {
        expect(() => createDocumentJobsClient(vi.fn(), "")).toThrow(SECRET_REQUIRED);
    });

    it("posts the spec with the secret", async () => {
        const via = vi.fn(async () => answer(202));
        const outcome = await createDocumentJobsClient(via, "s3cret").submit(SPEC);
        const [url, init] = via.mock.calls[0] as unknown as [string, RequestInit];

        expect(outcome).toEqual({ ok: true, status: STATUS });
        expect(url).toBe("https://document-jobs.internal/jobs");
        expect(init.method).toBe("POST");
        expect(new Headers(init.headers).get("x-internal-secret")).toBe("s3cret");
        expect(new Headers(init.headers).get("content-type")).toBe("application/json");
        expect(JSON.parse(init.body as string)).toEqual(SPEC);
    });

    it("takes a job the Worker already has (200) as taken", async () => {
        const outcome = await createDocumentJobsClient(async () => answer(200), "s").submit(SPEC);

        expect(outcome.ok).toBe(true);
    });

    it("tells a refusal of this request from a Worker that is away", async () => {
        const outcomeOf = async (response: () => Response | Promise<never>) => await createDocumentJobsClient(async () => await response(), "s").submit(SPEC);

        expect(await outcomeOf(() => answer(409, { error: "x" }))).toEqual({ kind: "rejected", ok: false, status: 409 });
        expect(await outcomeOf(() => answer(401, {}))).toMatchObject({ kind: "rejected" });
        expect(await outcomeOf(() => answer(400, {}))).toMatchObject({ kind: "rejected" });
        expect(await outcomeOf(() => answer(503, {}))).toMatchObject({ kind: "unavailable" });
        expect(await outcomeOf(() => answer(429, {}))).toMatchObject({ kind: "unavailable" });
        expect(await outcomeOf(() => answer(202, { nonsense: true }))).toMatchObject({ kind: "unavailable" });
        expect(
            await outcomeOf(async () => {
                throw new Error("no route");
            }),
        ).toEqual({ kind: "unavailable", ok: false });
    });

    it("reads a job's status, and says when it is unknown or the Worker is away", async () => {
        const status = { ...STATUS, pagesDone: 10, pagesTotal: 40, reason: "no_text", state: "failed" };

        expect(await createDocumentJobsClient(async () => answer(200, status), "s").status("job1")).toEqual({ ok: true, status });
        expect(await createDocumentJobsClient(async () => answer(404, {}), "s").status("job1")).toEqual({ kind: "not_found", ok: false });
        expect(await createDocumentJobsClient(async () => answer(500, {}), "s").status("job1")).toEqual({ kind: "unavailable", ok: false });
        expect(
            await createDocumentJobsClient(async () => {
                throw new Error("x");
            }, "s").status("job1"),
        ).toEqual({
            kind: "unavailable",
            ok: false,
        });
    });

    it("cancels with DELETE, counts a job it never knew as stopped, and says when it could not ask", async () => {
        const via = vi.fn(async () => answer(200));

        expect(await createDocumentJobsClient(via, "s").cancel("job 1/x")).toBe(true);
        expect((via.mock.calls[0] as unknown as [string, RequestInit])[0]).toBe("https://document-jobs.internal/jobs/job%201%2Fx");
        expect((via.mock.calls[0] as unknown as [string, RequestInit])[1].method).toBe("DELETE");
        expect(await createDocumentJobsClient(async () => answer(404, {}), "s").cancel("j")).toBe(true);
        expect(await createDocumentJobsClient(async () => answer(500, {}), "s").cancel("j")).toBe(false);
        expect(
            await createDocumentJobsClient(async () => {
                throw new Error("x");
            }, "s").cancel("j"),
        ).toBe(false);
    });
});

describe("parseDocumentJobStatus", () => {
    it("reads what the Worker answers and nothing it does not know", () => {
        expect(parseDocumentJobStatus({ ...STATUS, extra: 1, reason: "no_text" })).toEqual({ ...STATUS, reason: "no_text" });
        expect(parseDocumentJobStatus({ ...STATUS, state: "weird" })).toBeUndefined();
        expect(parseDocumentJobStatus({ ...STATUS, pagesDone: -1 })).toBeUndefined();
        expect(parseDocumentJobStatus({ ...STATUS, pagesTotal: "4" })).toBeUndefined();
        expect(parseDocumentJobStatus(null)).toBeUndefined();
    });
});
