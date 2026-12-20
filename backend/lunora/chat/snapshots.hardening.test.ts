/**
 * Snapshot links under pressure, on the harness: the content of tool details (a JSON null, media), a read that spends the byte budget on
 * its last row, the reader's failures (a session that cannot be read, the per-link rate limit), a long list of a maker's links and a lock
 * that must not move a chat's cutoff back. The races of the maker's places are in `snapshots.places.test.ts`, the erasure's in
 * `snapshots.erasure.test.ts`, the basics in `snapshots.test.ts`.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { limiter, resetRace, session, shard } from "../../test/snapshot-race";
import { ADMIN, asText, createSnapshotKit, NOW, OWNER, STRANGER } from "../../test/snapshot-test-kit";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../lib/cross-shard", async () => {
    const helpers = await import("../../test/snapshot-race");

    return helpers.crossShardMock();
});
vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    const helpers = await import("../../test/snapshot-race");

    return helpers.sessionHelpersMock(await importOriginal());
});
vi.mock("../auth", async (importOriginal) => {
    const helpers = await import("../../test/snapshot-race");

    return helpers.authMock(await importOriginal());
});
vi.mock("../lib/rate-limiter", async (importOriginal) => {
    const helpers = await import("../../test/snapshot-race");

    return helpers.rateLimiterMock(await importOriginal());
});
vi.mock("../lib/rls/scope", async (importOriginal) => {
    const helpers = await import("../../test/snapshot-race");

    return helpers.rlsScopeMock(await importOriginal());
});

const { default: schema } = await import("../schema");
const snapshots = await import("./snapshots");
const { softDeleteThread } = await import("../agent/threads");
const { REDACTED } = await import("../lib/secret-redaction");
const { enableThreadLock, lockThread } = await import("../agent/thread-lock");

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;

const { addMessage, as, create, draftOf, insertLink, read, seedChat } = createSnapshotKit({
    harness: () => harness,
    snapshots,
    threadId: () => threadId,
});

beforeAll(async () => {
    registerModule(registry, "chat_snapshots", snapshots);
}, 60_000);

beforeEach(async () => {
    process.env.STORAGE_SIGNING_SECRET = "p".repeat(40);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    harness = lunoraTest(schema as never);
    shard.harness = harness as never;
    threadId = (await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "Keys", userId: OWNER }))) as string;
});

afterEach(() => {
    resetRace();
    vi.useRealTimers();
    harness.close();
});

describe("what a tool's details hold", () => {
    it("keeps a JSON null in tool details as null, not as a withheld value", async () => {
        await addMessage(0, "user", [asText("go")]);
        await addMessage(1, "assistant", [{ input: { page: null }, toolCallId: "t1", toolName: "lookup", type: "tool-call" }]);
        await addMessage(1, "tool", [{ output: { type: "json", value: { value: null } }, toolCallId: "t1", toolName: "lookup", type: "tool-result" }], {
            stepOrder: 1,
            tool: true,
        });

        const text = JSON.stringify(await draftOf(OWNER, true));

        expect(text).toContain(String.raw`{\"value\":null}`);
        expect(text).not.toContain(REDACTED);
    });

    it("hides the media of a tool result, inline or stored, and keeps the details around it", async () => {
        const svg = "<svg xmlns='http://www.w3.org/2000/svg'><text>private chart</text></svg>";

        await addMessage(0, "user", [asText("draw")]);
        await addMessage(1, "assistant", [{ input: { code: "plot()" }, toolCallId: "t1", toolName: "codeExecution", type: "tool-call" }]);
        await addMessage(
            1,
            "tool",
            [
                {
                    output: {
                        type: "json",
                        value: {
                            results: [
                                { format: "svg", type: "image", value: svg },
                                { format: "png", type: "image", url: "storage:uploads/u/chart.png", value: "" },
                                { type: "text", value: "42" },
                            ],
                            screenshot: "iVBORw0KGgoAAAANSUhEUgAA",
                            stdout: "done",
                        },
                    },
                    toolCallId: "t1",
                    toolName: "codeExecution",
                    type: "tool-result",
                },
            ],
            { stepOrder: 1, tool: true },
        );

        const text = JSON.stringify(await draftOf(OWNER, true));

        expect(text).not.toContain("private chart");
        expect(text).not.toContain("chart.png");
        expect(text).not.toContain("iVBOR");
        expect(text).toContain("[media hidden]");
        expect(text).toContain("done");
        expect(text).toContain("42");
    });
});

describe("reading a chat whose stored rows spend the budget", () => {
    it("refuses a chat whose last read took the budget over though it then reached the top of the path", async () => {
        // The oldest row is the big one: the read crosses the 16 MiB budget on it and finds nothing after it, so "reached the top" is
        // true while the budget is spent. What a reader would see is small (the tool output is not shown without tool details).
        await addMessage(
            0,
            "tool",
            [{ output: { type: "text", value: "x".repeat(1_900_000) }, toolCallId: "call-0", toolName: "fetch", type: "tool-result" }],
            {
                stepOrder: 0,
                tool: true,
            },
        );
        await addMessage(1, "user", [asText("question")]);

        for (let step = 1; step <= 9; step += 1) {
            await addMessage(
                2,
                "tool",
                [{ output: { type: "text", value: "x".repeat(1_750_000) }, toolCallId: `call-${String(step)}`, toolName: "fetch", type: "tool-result" }],
                { stepOrder: step, tool: true },
            );
        }

        await expect(as(OWNER).query(snapshots.previewSnapshot as never, { includeToolDetails: false, threadId } as never)).rejects.toMatchObject({
            data: { code: "SNAPSHOT_TOO_LONG" },
        });
    });
});

describe("reading a link", () => {
    it("fails with the error, not as unavailable, when the viewer's session cannot be read", async () => {
        await seedChat();
        const { token } = await create();

        session.failing = true;

        await expect(read(token)).rejects.toThrow("the session store is down");

        session.failing = false;

        expect(await read(token)).not.toBeNull();
    });

    it("spends the link's own rate limit only for a link that shows its chat", async () => {
        await seedChat();
        const { token } = await create();

        limiter.calls.length = 0;
        await read(token);

        const live = limiter.calls.length;

        await harness.run(async (ctx: any) => await ctx.runMutation(softDeleteThread, { threadId } as never));
        limiter.calls.length = 0;

        expect(await read(token)).toBeNull();
        expect(limiter.calls).toHaveLength(live - 1);
    });
});

describe("the end of a chat's links when it is locked again", () => {
    it("never moves the cutoff back when `lockThread` runs after a later stamp", async () => {
        await seedChat();
        await as(OWNER).mutation(enableThreadLock as never, { passcode: "correct horse battery", threadId } as never);

        const later = NOW + 5000;

        await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { snapshotsEndedAt: later }));
        await as(OWNER).mutation(lockThread as never, { threadId } as never);

        const thread = (await harness.run(async (ctx: any) => await ctx.db.get("threads", threadId))) as { snapshotsEndedAt?: number };

        expect(thread.snapshotsEndedAt).toBe(later);
    });
});

describe("a maker's list of links", () => {
    it("lists a maker's links past the cap, so an account that got over it can revoke them all", async () => {
        const otherChat = (await harness.run(
            async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "Theirs", userId: STRANGER }),
        )) as string;

        for (let index = 0; index < 120; index += 1) {
            await insertLink({ createdAt: NOW - index, createdBy: ADMIN, ownerId: STRANGER, tokenHash: `many-${String(index)}` }, otherChat);
        }

        expect(await as(ADMIN).query(snapshots.listSnapshots as never, {} as never)).toHaveLength(120);
    });
});
