/**
 * What the poster tells the backend of a form question (`ingest.ts`, `host-events.ts`): the three events, in order with the turn's other events, cut
 * to the limits both sides hold, and never a log line with the question or the answer.
 */
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { HostEvent } from "./host-events";
import { capQuestionRefused, capQuestionResolved, questionFitsOnePost, wireBytes } from "./host-events";
import { HostPoster, POST_INTERVAL_MS } from "./ingest";
import type { HostQuestionField } from "./question";
import { QUESTION_LIMITS, QUESTION_WAIT_MS } from "./question";

/** A half of an emoji, which the backend refuses: in unicode mode a pair is one character, so only a lone one matches. */
const LONE_SURROGATE = /\p{Surrogate}/u;

/** What the person and the agent wrote: it appears in no log line and in no file. */
const WORDS = /Ada|Which|Your key|Sign in/u;

let scratch: string;
let posted: HostEvent[];
let logs: string[];
let poster: HostPoster;

const settle = async (ms = 0): Promise<void> => {
    await vi.advanceTimersByTimeAsync(ms);
    await vi.advanceTimersByTimeAsync(0);
};

const fields: HostQuestionField[] = [{ id: "f0", kind: "text", label: "Name", required: true }];

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    scratch = await mkdtemp(path.join(tmpdir(), "neore-acp-question-ingest-"));
    posted = [];
    logs = [];
    poster = new HostPoster({
        cancelTurn: () => {},
        deviceId: () => "dev1",
        endpoint: new URL("https://backend.test/hosts/ingest"),
        fetch: (async (_url: URL | string, init?: RequestInit) => {
            const { payload } = JSON.parse(String(init?.body)) as { payload: string };
            const post = JSON.parse(payload) as { events: HostEvent[]; threadId?: string };

            if (post.threadId === undefined) {
                return Response.json({ ended: false, next: 0, threadId: "thread-1" });
            }

            posted.push(...post.events);

            return Response.json({ ended: false, next: posted.length });
        }) as typeof fetch,
        log: (message) => {
            logs.push(message);
        },
        now: () => 1_000_000,
        random: () => 0.5,
        sign: () => "sig",
        stateFile: path.join(scratch, "turns.json"),
    });
});

afterEach(async () => {
    poster.stop();
    await poster.persisted();
    vi.useRealTimers();
    await rm(scratch, { force: true, recursive: true });
});

describe("a question's events", () => {
    it("are posted with the turn's other events, in the order they happened", async () => {
        poster.sessionOpened("s1", { agentKey: "claude", agentLabel: "Claude Code", folderId: "f1", folderLabel: "neore" });
        await settle();
        poster.turnStarted("s1", "t1", "go");
        poster.permissionRequested("s1", "t1", { kind: "permission_request", options: [], requestId: "p1", tool: "Bash" });
        poster.questionRequested("s1", "t1", { fields, kind: "question_request", message: "Which?", requestId: "q1" });
        poster.permissionResolved("s1", "t1", "p1", "allowed");
        poster.questionResolved("s1", "t1", { answers: [{ id: "f0", value: "Ada" }], kind: "question_resolved", outcome: "answered", requestId: "q1" });
        poster.questionRefused("s1", "t1", { kind: "question_refused", labels: ["Your key"], message: "Sign in", reason: "secret" });
        await settle(POST_INTERVAL_MS * 8);
        await poster.persisted();

        expect(posted.map((event) => event.kind)).toEqual([
            "turn_start",
            "permission_request",
            "question_request",
            "permission_resolved",
            "question_resolved",
            "question_refused",
        ]);
        // The post says how long the question still waits, not when it was asked.
        expect(posted[2]).toEqual({ fields, kind: "question_request", message: "Which?", requestId: "q1", waitLeftMs: expect.any(Number) });

        const { waitLeftMs } = posted[2] as unknown as { waitLeftMs: number };

        expect(waitLeftMs).toBeLessThanOrEqual(QUESTION_WAIT_MS);
        expect(waitLeftMs).toBeGreaterThan(QUESTION_WAIT_MS - POST_INTERVAL_MS * 8);
        expect(posted[4]).toEqual({ answers: [{ id: "f0", value: "Ada" }], kind: "question_resolved", outcome: "answered", requestId: "q1" });
        // Nothing the person or the agent wrote reaches a log line.
        expect(logs.join("\n")).not.toMatch(WORDS);
        // And nothing is kept on disk beside the ids of the running turns.
        const files = await readdir(scratch);

        for (const file of files) {
            // eslint-disable-next-line no-await-in-loop -- a handful of small files
            expect(await readFile(path.join(scratch, file), "utf8")).not.toMatch(WORDS);
        }
    });
});

describe("the caps", () => {
    it("keep answers to a question that was answered, and no others, each text cut", () => {
        const answered = capQuestionResolved({
            answers: [
                { id: "f0", value: "ä".repeat(5000) },
                { id: "f1", value: [2] },
            ],
            kind: "question_resolved",
            outcome: "answered",
            requestId: "q",
        });

        expect(answered.answers?.[0]?.value as string).toHaveLength(QUESTION_LIMITS.textAnswer);
        expect(answered.answers?.[1]).toEqual({ id: "f1", value: [2] });
        expect(capQuestionResolved({ answers: [{ id: "f0", value: "leak" }], kind: "question_resolved", outcome: "declined", requestId: "q" })).toEqual({
            kind: "question_resolved",
            outcome: "declined",
            requestId: "q",
        });
    });

    it("counts an answer in UTF-16 units like the backend and never splits an emoji at the cap", () => {
        // The pair would straddle the cut: it is dropped whole, not split.
        const value = `${"a".repeat(QUESTION_LIMITS.textAnswer - 2)}😀😀`;
        const capped = capQuestionResolved({ answers: [{ id: "f0", value }], kind: "question_resolved", outcome: "answered", requestId: "q" });
        const cutValue = capped.answers?.[0]?.value as string;

        expect(cutValue.length).toBeLessThanOrEqual(QUESTION_LIMITS.textAnswer);
        expect(cutValue).not.toMatch(LONE_SURROGATE);
        expect(cutValue.endsWith("…")).toBe(true);

        const fits = "😀".repeat(QUESTION_LIMITS.textAnswer / 2);

        expect(capQuestionResolved({ answers: [{ id: "f0", value: fits }], kind: "question_resolved", outcome: "answered", requestId: "q" }).answers?.[0]?.value).toBe(fits);
    });

    it("cut the answers together until the event is one post, so ten long answers never make a post that is refused whole", () => {
        const answers = Array.from({ length: QUESTION_LIMITS.fields }, (_unused, position) => {
            return { id: `f${String(position)}`, value: "\n".repeat(QUESTION_LIMITS.textAnswer) };
        });
        const capped = capQuestionResolved({ answers, kind: "question_resolved", outcome: "answered", requestId: "q" });

        expect(wireBytes(capped)).toBeLessThanOrEqual(150_000);
        expect(capped.answers).toHaveLength(QUESTION_LIMITS.fields);
        expect((capped.answers?.[0]?.value as string).length).toBeGreaterThan(1000);
    });

    it("cut the labels of a refused form to ten, and leave them out when there are none", () => {
        const labels = Array.from({ length: 14 }, (_, index) => `L${String(index)}`);

        expect(capQuestionRefused({ kind: "question_refused", labels, message: "m", reason: "secret" }).labels).toHaveLength(10);
        expect(capQuestionRefused({ kind: "question_refused", labels: [], message: "m", reason: "secret" })).toEqual({
            kind: "question_refused",
            message: "m",
            reason: "secret",
        });
    });

    it("know whether a question fits one post", () => {
        const choices = Array.from(
            { length: QUESTION_LIMITS.choices },
            (_, index) => `${"語".repeat(QUESTION_LIMITS.label - 3)}${String(index).padStart(3, "0")}`,
        );
        const largest = Array.from({ length: QUESTION_LIMITS.fields }, (_, index) => {
            return { choices, id: `f${String(index)}`, kind: "choice" as const, label: "L", required: true };
        });

        expect(questionFitsOnePost({ fields, kind: "question_request", message: "Which?", requestId: "q" })).toBe(true);
        expect(questionFitsOnePost({ fields: largest, kind: "question_request", message: "Which?", requestId: "q" })).toBe(false);
    });
});
