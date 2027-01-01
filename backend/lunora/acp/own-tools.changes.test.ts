/**
 * Neore's own tools that change a pull request (`acp/own-tools.ts`, `lib/own-tool-gate.ts`), through `POST /hosts/mcp`: who is asked and when the person's Auto
 * counts, what an approval is for, and whose pull request it can reach. The cloud tools' own rules on the host are tested in `source-control/pr-agent-host.test.ts`.
 * The harness is one database for every shard, so each refusal of another account's data is proved by an explicit owner comparison.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { pair, type Paired, type Row, run, seedSession, state, teardown } from "../../test/gateway-token-fixtures";
import type { Id } from "../_generated/dataModel";

const host = vi.hoisted(() => {
    return { done: [] as unknown[][], openedFor: [] as string[] };
});

vi.mock("../_generated/internal", async (importOriginal) => {
    const fixtures = await import("../../test/gateway-token-fixtures");

    return await fixtures.internalMock(await importOriginal());
});
vi.mock("../lib/job-queue", async (importOriginal) => {
    const fixtures = await import("../../test/gateway-token-fixtures");

    return fixtures.jobQueueMock(await importOriginal());
});
vi.mock("../lib/cross-shard", async () => {
    const fixtures = await import("../../test/gateway-token-fixtures");

    return fixtures.crossShardMock();
});
vi.mock("../source-control/open-host", async () => {
    const { githubDriver } = await import("../source-control/drivers/github");
    const did =
        (name: string, answer?: unknown) =>
        async (_request: unknown, ...args: unknown[]) => {
            host.done.push([name, ...args]);

            return answer;
        };
    const thread = { canResolve: true, canUnresolve: true, comments: [], id: "T1", isResolved: false };
    const driver = {
        ...githubDriver,
        editPullRequest: async (_request: unknown, ref: unknown, edit: unknown, beforeWrite: () => Promise<void>) => {
            await beforeWrite();
            host.done.push(["edit", ref, edit]);
        },
        getPullRequest: async () => {
            return { body: "Adds sum()", headSha: "b".repeat(40) };
        },
        listChecks: async () => {
            return { checks: [{ id: "11", name: "test", state: "failure" }], total: 1 };
        },
        listThreads: async () => {
            return { endCursor: null, hasMore: false, items: [thread] };
        },
        replyToThread: did("reply", { id: "c2" }),
        rerunCheck: did("rerun"),
        setThreadResolved: did("resolve"),
    };

    return {
        openHost: async (_ctx: unknown, userId: string) => {
            host.openedFor.push(userId);

            return {
                driver,
                readToken: async () => {
                    return {
                        accessToken: "t",
                        renew: async () => {
                            return { problem: "expired" };
                        },
                    };
                },
            };
        },
    };
});

const { createHostStream } = await import("../chat/streaming/persistent/host");
const { ownToolsFixtures } = await import("../../test/own-tools-fixtures");
const { call, post, ready, reset, turnOn } = await ownToolsFixtures();
const { descriptionRevisionOf } = await import("../source-control/pr-agent-host");

const PULL = { number: 7, repository: "acme/site" };
const REF = { number: 7, repository: "acme/site" };
const REPLY = { ...PULL, body: "Done in the last commit.", commentId: "c1" };

const CHANGES = [
    ["reply_to_review_comment", "replyToReviewComment", REPLY, ["reply", REF, "c1", REPLY.body]],
    ["resolve_review_thread", "resolveReviewThread", { ...PULL, threadId: "T1" }, ["resolve", REF, "T1", true]],
    ["rerun_failed_checks", "rerunFailedChecks", { ...PULL, checkIds: ["11"] }, ["rerun", REF, "11"]],
    ["edit_pull_request", "editPullRequest", { ...PULL, title: "Add sum" }, ["edit", REF, { title: "Add sum" }]],
] as const;
const BUILTINS = CHANGES.map(([, builtin]) => builtin);

const link = async (threadId: string, userId = state.owner, number = PULL.number) =>
    await run(
        async (ctx) =>
            await ctx.db.insert("pullRequestThreads", {
                createdAt: 1,
                kind: "linked",
                number,
                repository: PULL.repository,
                threadId: threadId as Id<"threads">,
                userId,
            }),
    );

const choose = async (mode: string, builtins: ReadonlyArray<string> = BUILTINS) =>
    await run(
        async (ctx) =>
            await ctx.db.insert("aiUserPreferences", {
                toolPermissions: Object.fromEntries(builtins.map((name) => [`builtin:${name}`, mode])),
                userId: state.owner,
            }),
    );

/** A turn of the chat, by default one the person's own words began. */
const turn = async (threadId: string, turnId = "t1", over: Row = {}): Promise<string> =>
    (await run(
        async (ctx) =>
            await createHostStream(
                ctx,
                { hostState: "running", messageId: "m", ownWords: true, threadId: threadId as Id<"threads">, turnId, userId: state.owner, ...over } as never,
                Date.now(),
            ),
    )) as unknown as string;

const patchSession = async (fields: Row) =>
    await run(async (ctx) => {
        const session = await ctx.db.acpSessions.findFirst({ where: { hostSessionId: "s1" } });

        await ctx.db.patch("acpSessions", session._id, fields);
    });

const VOUCHED = { ownWordsTurnId: "t1" };

/** A chat with its pull request linked, its turn begun by the person's own words, and every change set to Auto. */
const onAuto = async (): Promise<{ device: Paired; threadId: string }> => {
    const opened = await ready();

    await link(opened.threadId);
    await choose("auto");
    await turn(opened.threadId);

    return opened;
};

beforeEach(async () => {
    await reset();
    host.done.length = 0;
    host.openedFor.length = 0;
});

afterEach(teardown);

describe("what is offered", () => {
    it("is the four changes beside the reads and the watch, each said to change something, and no merge", async () => {
        const { device } = await ready();
        const listed = await post(device, { request: "tools", server: "neore" });
        const tools = new Map((listed.json.tools as Row[]).map((tool) => [tool.name as string, tool]));

        expect([...tools.keys()]).toEqual([
            "list_chats",
            "read_chat",
            "read_pull_request",
            "read_failing_checks",
            ...CHANGES.map(([name]) => name),
            "watch_pull_request",
        ]);
        expect([...tools.keys()].join(" ")).not.toContain("merge");

        for (const [name] of CHANGES) {
            expect(tools.get(name)).toMatchObject({
                annotations: { destructiveHint: name === "edit_pull_request", openWorldHint: true, readOnlyHint: false },
                inputSchema: { additionalProperties: false, type: "object" },
            });
            // The question always shows which pull request it is about.
            expect(tools.get(name)?.inputSchema.required.slice(0, 2)).toEqual(["repository", "number"]);
        }

        await expect(call(device, "merge_pull_request", { ...PULL, headSha: "b".repeat(40) })).resolves.toEqual({ json: { outcome: "refused" }, status: 200 });
    });

    it("is nothing of it while the switch is off, whatever the turn", async () => {
        const { device } = await onAuto();

        await turnOn(false);

        for (const [name, , input] of CHANGES) {
            await expect(call(device, name, input, VOUCHED)).resolves.toEqual({ json: { error: "server_not_allowed" }, status: 403 });
        }

        expect(host.done).toEqual([]);
    });

    it("leaves out and refuses what the person set to Off, an approval brought along included", async () => {
        const { device, threadId } = await ready();

        await link(threadId);
        await turn(threadId);

        const asked = await call(device, "reply_to_review_comment", REPLY);

        await choose("off");

        const listed = await post(device, { request: "tools", server: "neore" });

        expect(listed.json.tools.map((tool: Row) => tool.name)).toEqual([
            "list_chats",
            "read_chat",
            "read_pull_request",
            "read_failing_checks",
            "watch_pull_request",
        ]);
        await expect(call(device, "reply_to_review_comment", REPLY, { ...VOUCHED, approved: asked.json.fingerprint })).resolves.toEqual({
            json: { outcome: "refused" },
            status: 200,
        });
        expect(host.done).toEqual([]);
    });
});

describe("the person's setting", () => {
    it.each(CHANGES)("asks by default, and does what was approved with the person's own connection: %s", async (name, _builtin, input, done) => {
        const { device, threadId } = await ready();

        await link(threadId);
        await turn(threadId);

        const asked = await call(device, name, input, VOUCHED);

        expect(asked.json).toMatchObject({ outcome: "ask", server: "Neore" });
        expect(host.openedFor).toEqual([]);

        const approved = await call(device, name, input, { approved: asked.json.fingerprint });

        expect(approved.json).toMatchObject({ outcome: "ran", result: { structuredContent: { status: "ok" } } });
        expect(host.done).toEqual([done]);
        expect(new Set(host.openedFor)).toEqual(new Set([state.owner]));
    });

    it.each(CHANGES)("runs it unasked on their Auto, in a turn their own words began: %s", async (name, _builtin, input, done) => {
        const { device } = await onAuto();
        const ranNow = await call(device, name, input, VOUCHED);

        expect(ranNow.json).toMatchObject({ outcome: "ran", result: { structuredContent: { status: "ok" } } });
        expect(host.done).toEqual([done]);
    });

    it("is lifted by neither the chat's `full` mode nor a time-boxed allow", async () => {
        const { device, threadId } = await ready();

        await link(threadId);
        await turn(threadId);
        await run(async (ctx) => {
            await ctx.db.patch("threads", threadId, { permissionMode: "full" });
            await ctx.db.insert("aiUserPreferences", {
                toolPermissionGrants: Object.fromEntries(BUILTINS.map((name) => [`builtin:${name}`, Date.now() + 3_600_000])),
                userId: state.owner,
            });
        });

        for (const [name, , input] of CHANGES) {
            await expect(call(device, name, input, VOUCHED)).resolves.toMatchObject({ json: { outcome: "ask" } });
        }
    });

    it("does not lift the watch: that asks every time, in a turn of their own words too", async () => {
        const { device } = await onAuto();

        await run(async (ctx) => {
            const row = await ctx.db.query("aiUserPreferences").first();

            await ctx.db.patch("aiUserPreferences", row._id, { toolPermissions: { "builtin:watchPullRequest": "auto" } });
        });

        await expect(call(device, "watch_pull_request", PULL, VOUCHED)).resolves.toMatchObject({ json: { outcome: "ask" } });
    });

    it("asks on Auto for a text that hides something from who reads it", async () => {
        const { device } = await onAuto();

        await expect(call(device, "reply_to_review_comment", { ...REPLY, body: "Fine \u{202E}kcabdna" }, VOUCHED)).resolves.toMatchObject({
            json: { outcome: "ask" },
        });
        expect(host.done).toEqual([]);
    });
});

describe("Auto outside the person's own words", () => {
    /** What each of the changes is answered, and whether anything was done. */
    const answersOn = async (device: Paired, fields: Row = VOUCHED): Promise<unknown[]> => {
        const outcomes: unknown[] = [];

        for (const [name, , input] of CHANGES) {
            const { json } = await call(device, name, input, fields);

            outcomes.push(json.outcome);
        }

        return [...outcomes, host.done.length];
    };
    const ASKED = [...CHANGES.map(() => "ask"), 0];

    it("asks when the computer vouches for no turn, as an older one does, or for another one", async () => {
        const { device } = await onAuto();

        expect(await answersOn(device, {})).toEqual(ASKED);
        expect(await answersOn(device, { ownWordsTurnId: "t0" })).toEqual(ASKED);
    });

    it.each([
        ["a prompt nobody vouched for, a hook's or the agent's own turn", { ownWords: false }],
        ["a webhook's", { origin: { marksSession: false, of: { id: "e1", kind: "unattended", name: "Issues", source: "webhook" } } }],
        ["an API key's", { origin: { marksSession: false, of: { id: "k1", kind: "api_key", name: "CI" } } }],
    ])("asks when what is stored of the turn does not say so, whatever the computer says: %s", async (_name, over) => {
        const { device, threadId } = await ready();

        await link(threadId);
        await choose("auto");
        await turn(threadId, "t1", over);
        expect(await answersOn(device)).toEqual(ASKED);
    });

    it("asks for a turn that is over, or is not the chat's newest", async () => {
        const { device, threadId } = await ready();

        await link(threadId);
        await choose("auto");

        const streamId = await turn(threadId);

        // The first is live still, as when its end is on its way, and a newer one began.
        const newer = await turn(threadId, "t2", { ownWords: false });

        expect(await answersOn(device)).toEqual(ASKED);
        await run(async (ctx) => await ctx.db.delete("persistentStreams", newer));

        await run(async (ctx) => await ctx.db.patch("persistentStreams", streamId, { status: "done" }));
        expect(await answersOn(device)).toEqual(ASKED);
    });

    it.each([
        ["what an API key or a webhook sent", { originPrompted: true }],
        ["another chat's text, a page or a file others wrote", { taintedBy: ["web"] }],
        ["what nobody here knows, as a fork or a loaded session does", { restored: true }],
    ])("asks in a session that ever held %s", async (_name, fields) => {
        const { device } = await onAuto();

        await patchSession(fields);
        expect(await answersOn(device)).toEqual(ASKED);
    });

    it("asks when the named turn is another account's, or another chat's of the person", async () => {
        const { device, threadId } = await ready();

        await link(threadId);
        await choose("auto");
        await turn(threadId, "t1", { userId: state.other });
        expect(await answersOn(device)).toEqual(ASKED);

        const { threadId: elsewhere } = await seedSession(device, "s2", { organization: "none" });

        await turn(elsewhere, "t9");
        expect(await answersOn(device, { ownWordsTurnId: "t9" })).toEqual(ASKED);
    });

    it("does nothing at all in a turn an admin acting as the person began, asked about or not", async () => {
        const { device, threadId } = await ready();

        await link(threadId);
        await choose("auto");
        await turn(threadId, "t1", { impersonated: true });

        for (const [name, , input] of CHANGES) {
            await expect(call(device, name, input, VOUCHED)).resolves.toEqual({ json: { error: "not_allowed" }, status: 403 });
        }

        expect(host.done).toEqual([]);
    });
});

describe("what an approval is for", () => {
    it("is the one call the person was shown: another text, comment or pull request is asked about again", async () => {
        const { device, threadId } = await ready();

        await link(threadId);
        await link(threadId, state.owner, 8);

        const asked = await call(device, "reply_to_review_comment", REPLY);
        const approved = { approved: asked.json.fingerprint };

        for (const other of [
            { ...REPLY, body: "Something else" },
            { ...REPLY, commentId: "c9" },
            { ...REPLY, number: 8 },
        ]) {
            await expect(call(device, "reply_to_review_comment", other, approved)).resolves.toMatchObject({ json: { outcome: "ask" } });
        }

        await expect(call(device, "edit_pull_request", { ...PULL, title: "x" }, approved)).resolves.toMatchObject({ json: { outcome: "ask" } });
        expect(host.done).toEqual([]);
    });

    it("is used by a signed call once", async () => {
        const { device, threadId } = await ready();

        await link(threadId);

        const asked = await call(device, "reply_to_review_comment", REPLY);
        const again = { approved: asked.json.fingerprint, nonce: "same" };

        await call(device, "reply_to_review_comment", REPLY, again);
        await expect(call(device, "reply_to_review_comment", REPLY, again)).resolves.toEqual({ json: { error: "replayed" }, status: 403 });
        expect(host.done).toHaveLength(1);
    });

    it("is asked for only what can be shown whole, and for input the cloud tool takes", async () => {
        const { device, threadId } = await ready();

        await link(threadId);

        for (const [name, input] of [
            ["reply_to_review_comment", { ...REPLY, body: "字".repeat(9000) }],
            ["reply_to_review_comment", { ...REPLY, commentId: "../c1" }],
            ["reply_to_review_comment", { ...PULL, commentId: "c1" }],
            ["reply_to_review_comment", { body: "x", commentId: "c1" }],
            ["resolve_review_thread", { ...PULL, resolved: "yes", threadId: "T1" }],
            ["rerun_failed_checks", { ...PULL, checkIds: [] }],
            ["edit_pull_request", { ...PULL, descriptionRevision: "r", title: "x" }],
            ["edit_pull_request", { ...PULL, title: "x", userId: "other" }],
        ] as const) {
            const refused = await call(device, name, input);

            expect(refused.json, JSON.stringify(input).slice(0, 80)).toMatchObject({
                outcome: "ran",
                result: { isError: true, structuredContent: { status: "bad_input" } },
            });
        }

        expect(host.openedFor).toEqual([]);
    });

    it("rewrites a description only as it was when the agent read it", async () => {
        const { device } = await onAuto();
        const edit = { ...PULL, body: "Adds sum() and its test" };

        await expect(call(device, "edit_pull_request", { ...edit, descriptionRevision: "stale" }, VOUCHED)).resolves.toMatchObject({
            json: { result: { isError: true, structuredContent: { status: "description_changed" } } },
        });
        await expect(call(device, "edit_pull_request", { ...edit, descriptionRevision: descriptionRevisionOf("Adds sum()") }, VOUCHED)).resolves.toMatchObject({
            json: { result: { structuredContent: { status: "ok" } } },
        });
        expect(host.done).toHaveLength(1);
    });
});

describe("whose pull request", () => {
    it("is one linked to the agent's own chat by its owner, and no other reaches a host", async () => {
        const { device, threadId } = await ready();
        const { threadId: elsewhere } = await seedSession(device, "s2", { organization: "none" });

        await choose("auto");
        await turn(threadId);
        await link(threadId, state.other);
        await link(elsewhere);

        for (const [name, , input] of CHANGES) {
            await expect(call(device, name, input, VOUCHED)).resolves.toMatchObject({
                json: { outcome: "ran", result: { isError: true, structuredContent: { status: "not_linked" } } },
            });
        }

        expect(host.openedFor).toEqual([]);
    });

    it("is out of reach of another account's computer, of a locked chat, and of an organization that caps its agents", async () => {
        const { device, threadId } = await onAuto();
        const stranger = await pair(state.other);

        await turnOn(true, state.other);
        await expect(call(stranger, "reply_to_review_comment", REPLY, VOUCHED)).resolves.toEqual({ json: { error: "unknown_session" }, status: 403 });

        // An organization the owner is no member of (any more): the cap asked is the one of the chat's own organization, whatever space they are in.
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { organizationId: "gone" }));
        await expect(call(device, "reply_to_review_comment", REPLY, VOUCHED)).resolves.toEqual({ json: { error: "organization_cap" }, status: 403 });

        // And of one they are in, whose cap is below Auto.
        await run(async (ctx) => {
            await ctx.db.insert("member", { createdAt: 0, organizationId: "capped", role: "member", userId: state.owner });
            await ctx.db.insert("organizationPolicies", {
                document: JSON.stringify({ permissionCap: "ask", schemaVersion: 1 }),
                organizationId: "capped",
                revision: 1,
                schemaVersion: 1,
                updatedAt: 1,
            });
            await ctx.db.patch("threads", threadId, { organizationId: "capped" });
        });
        await expect(call(device, "reply_to_review_comment", REPLY, VOUCHED)).resolves.toEqual({ json: { error: "organization_cap" }, status: 403 });

        await run(async (ctx) => await ctx.db.patch("threads", threadId, { lockedAt: 1 }));
        await expect(call(device, "reply_to_review_comment", REPLY, VOUCHED)).resolves.toMatchObject({ json: { error: "locked" }, status: 403 });
        expect(host.done).toEqual([]);
    });
});
