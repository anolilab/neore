/**
 * The agent-side device proxy: runtime names, the wait for a call (offline,
 * deadline, abort, a late finish), what the model is told, the per-run cap and
 * the taint it signs into each call.
 */
import { describe, expect, it, vi } from "vitest";

import { internal } from "../../_generated/internal";
import { DEVICE_CALL_DEADLINE_MS, DEVICE_CLAIM_WINDOW_MS, MAX_DEVICE_CALLS_PER_RUN } from "../../devices/lib/constants";
import { awaitDeviceCall, buildDeviceTools, deviceRuntimeToolName, toDeviceToolOutput } from "./device-tools";

const flag = vi.hoisted(() => {
    return { asked: 0, isOn: false };
});

vi.mock("../../devices/lib/extension", async (importOriginal) => {
    return {
        ...(await importOriginal<object>()),
        isOwnBrowserOn: async () => {
            flag.asked += 1;

            return flag.isOn;
        },
    };
});

type State = { createdAt: number; deadline: number; error?: string; output?: string; status: string };

/** A fake action ctx over one call row whose state the test scripts. */
const fakeCtx = (states: State[], options: { context?: unknown } = {}) => {
    const expired: string[] = [];
    const created: Record<string, unknown>[] = [];
    let index = 0;

    const ctx = {
        runMutation: vi.fn(async (ref: unknown, args: Record<string, unknown>) => {
            if (ref === internal.devices.internal.expireDeviceCall) {
                expired.push(args.reason as string);

                return { ...states[Math.min(index, states.length - 1)], error: args.reason, status: "expired" };
            }

            created.push(args);

            return { callId: "call-1" };
        }),
        runQuery: vi.fn(async (ref: unknown) => {
            if (ref === internal.devices.internal.getDeviceToolContext) {
                return options.context ?? null;
            }

            const state = states[Math.min(index, states.length - 1)];

            index += 1;

            return state;
        }),
    };

    return { created, ctx, expired };
};

const noSleep = async () => {};

describe("deviceRuntimeToolName", () => {
    it("is device_<tag>__<tool>, at most 64 characters, collision-suffixed", () => {
        const taken = new Set<string>();
        const first = deviceRuntimeToolName("k57abcdefXYZ123", "fs_read", taken);

        expect(first).toBe("device_xyz123__fs_read");
        taken.add(first);
        expect(deviceRuntimeToolName("k57abcdefXYZ123", "fs_read", taken)).toBe("device_xyz123__fs_read_2");
        expect(deviceRuntimeToolName("dev", `mcp__${"x".repeat(80)}`).length).toBeLessThanOrEqual(64);
    });
});

describe("awaitDeviceCall", () => {
    it("returns the finished state", async () => {
        const { ctx, expired } = fakeCtx([
            { createdAt: 0, deadline: DEVICE_CALL_DEADLINE_MS, status: "claimed" },
            { createdAt: 0, deadline: DEVICE_CALL_DEADLINE_MS, output: "done", status: "completed" },
        ]);

        await expect(awaitDeviceCall(ctx, "call-1" as never, { now: () => 1000, sleep: noSleep })).resolves.toMatchObject({ status: "completed" });
        expect(expired).toEqual([]);
    });

    it("gives up as offline when nobody claims within the claim window", async () => {
        const { ctx, expired } = fakeCtx([{ createdAt: 0, deadline: DEVICE_CALL_DEADLINE_MS, status: "pending" }]);

        await awaitDeviceCall(ctx, "call-1" as never, { now: () => DEVICE_CLAIM_WINDOW_MS + 1, sleep: noSleep });
        expect(expired).toEqual(["The user's device is offline."]);
    });

    it("gives up at the deadline even while the device holds it (unanswered prompt)", async () => {
        const { ctx, expired } = fakeCtx([{ createdAt: 0, deadline: DEVICE_CALL_DEADLINE_MS, status: "claimed" }]);

        await awaitDeviceCall(ctx, "call-1" as never, { now: () => DEVICE_CALL_DEADLINE_MS + 1, sleep: noSleep });
        expect(expired).toEqual(["The device did not answer in time."]);
    });

    it("stops when the run is aborted", async () => {
        const { ctx, expired } = fakeCtx([{ createdAt: 0, deadline: DEVICE_CALL_DEADLINE_MS, status: "claimed" }]);

        await awaitDeviceCall(ctx, "call-1" as never, { abortSignal: AbortSignal.abort(), now: () => 1, sleep: noSleep });
        expect(expired).toEqual(["The run was stopped."]);
    });
});

describe("toDeviceToolOutput", () => {
    it("tells the model what happened", () => {
        expect(toDeviceToolOutput({ createdAt: 0, deadline: 0, exitCode: 0, output: "ok", status: "completed" })).toEqual({
            exitCode: 0,
            ok: true,
            output: "ok",
        });
        expect(toDeviceToolOutput({ createdAt: 0, deadline: 0, status: "denied" })).toMatchObject({ ok: false });
        expect(toDeviceToolOutput({ createdAt: 0, deadline: 0, error: "offline", status: "expired" })).toEqual({
            error: "offline",
            ok: false,
            status: "expired",
        });
        expect(toDeviceToolOutput(null)).toMatchObject({ ok: false });
    });
});

describe("buildDeviceTools", () => {
    const context = {
        devices: [
            {
                deviceId: "dev000001",
                name: "Laptop",
                tools: [{ description: "Read", inputSchema: { properties: {}, type: "object" }, kind: "fs", name: "fs_read", readOnly: true }],
            },
        ],
        taintedBy: [] as string[],
    };

    it("offers a woken turn only to a run known to be the person's own", async () => {
        const inputSchema = { properties: { command: { type: "string" }, wake: { type: "boolean" }, wakeMinutes: { type: "integer" } }, type: "object" };
        const shell = {
            deviceId: "dev000001",
            name: "Laptop",
            tools: [{ description: "Run", inputSchema, kind: "shell", name: "shell_run", readOnly: false }],
        };
        const inputsFor = async (impersonated: boolean | undefined) => {
            const { ctx } = fakeCtx([], { context: { devices: [shell], taintedBy: [] } });
            const { tools } = await buildDeviceTools(ctx, { impersonated, threadId: "t1", userId: "u1" });

            return Object.keys((Object.values(tools)[0] as { inputSchema: { jsonSchema: { properties: object } } }).inputSchema.jsonSchema.properties);
        };

        await expect(inputsFor(false)).resolves.toStrictEqual(["command", "wake", "wakeMinutes"]);
        await expect(inputsFor(true)).resolves.toStrictEqual(["command"]);
        await expect(inputsFor(undefined)).resolves.toStrictEqual(["command"]);
    });

    it("builds nothing for an ineligible thread", async () => {
        const { ctx } = fakeCtx([]);

        await expect(buildDeviceTools(ctx as never, { threadId: "t", userId: "u" })).resolves.toMatchObject({ tools: {} });
    });

    it("tells the model whether somebody is asked, or the machine's own rules decide", async () => {
        const [laptop] = context.devices;
        const { ctx } = fakeCtx([], {
            context: {
                ...context,
                devices: [
                    { ...laptop, ownBrowser: false, unattended: false },
                    { ...laptop, deviceId: "dev000002", name: "build-box", ownBrowser: false, unattended: true },
                ],
            },
        });
        const { tools } = await buildDeviceTools(ctx as never, { threadId: "t", userId: "u" });
        const [asks, decides] = Object.values(tools).map((built) => (built as { description: string }).description);

        expect(asks).toContain('own computer "Laptop" and asks them to approve it');
        expect(decides).toContain('own machine "build-box" without asking anyone');
        expect(decides).not.toContain("approve");
    });

    it("offers the person's own browser only while its flag is on, and asks for the flag only when there is one", async () => {
        const [laptop] = context.devices;
        const names = async (devices: object[]) => {
            const { tools } = await buildDeviceTools(fakeCtx([], { context: { ...context, devices } }).ctx as never, { threadId: "t", userId: "u" });

            return Object.values(tools).map((built) => (built as { description: string }).description);
        };
        const browser = { ...laptop, deviceId: "dev000003", name: "Chrome on macOS", ownBrowser: true, unattended: false };

        await names([{ ...laptop, ownBrowser: false }]);
        expect(flag.asked).toBe(0);
        await expect(names([{ ...laptop, ownBrowser: false }, browser])).resolves.toHaveLength(1);

        flag.isOn = true;

        const [, offered] = await names([{ ...laptop, ownBrowser: false }, browser]);

        expect(offered).toContain('own browser "Chrome on macOS", where they are signed in, on sites they allow there');
    });

    it("counts for the person's own browser what the prompt and the tools bring, and only there", async () => {
        const [laptop] = context.devices;
        const answer = [{ createdAt: 0, deadline: Number.MAX_SAFE_INTEGER, output: "body", status: "completed" }];
        const browser = { ...laptop, ownBrowser: true, unattended: false };
        const withLocalServer = { ...laptop, deviceId: "dev000004", ownBrowser: false, tools: [{ ...laptop!.tools[0]!, kind: "mcp" }], unattended: false };
        const taintOf = async (run: { runToolSources?: string[]; runTurn?: { systemContext: string[] } }, devices: object[] = [browser]) => {
            const { created, ctx } = fakeCtx(answer, { context: { ...context, devices } });
            const { tools } = await buildDeviceTools(ctx as never, { impersonated: false, threadId: "t", userId: "u" });

            // As the run does: once its context has loaded, after the tools were built.
            Object.assign(ctx, run);
            await (Object.values(tools)[0] as { execute: (input: unknown, options: unknown) => Promise<unknown> }).execute(
                {},
                { messages: [{ content: "read it", role: "user" }], toolCallId: "1" },
            );

            return (created[0] as { taintedBy: string[] }).taintedBy;
        };
        const own = { runToolSources: ["builtin", "device"], runTurn: { systemContext: ["instructions", "personalization"] } };

        flag.isOn = true;
        await expect(taintOf(own)).resolves.toEqual([]);

        for (const kind of [
            "knowledge",
            "memories",
            "project",
            "team-notes",
            "skills",
            "thread-instructions",
            "learned-procedures",
            "personalization-impersonated",
        ]) {
            await expect(taintOf({ ...own, runTurn: { systemContext: ["instructions", kind] } }), kind).resolves.toEqual(["knowledge"]);
        }

        await expect(taintOf({ ...own, runToolSources: ["builtin", "mcp"] })).resolves.toEqual(["knowledge"]);
        await expect(taintOf({ ...own, runToolSources: undefined })).resolves.toEqual(["knowledge"]);
        await expect(taintOf({ ...own, runTurn: undefined })).resolves.toEqual(["knowledge"]);
        await expect(taintOf(own, [browser, withLocalServer])).resolves.toEqual(["knowledge"]);
        // A computer asks its person for what writes or runs something, whatever was read.
        await expect(taintOf({}, [{ ...laptop, ownBrowser: false, unattended: false }])).resolves.toEqual([]);
    });

    it("passes on who started the run, and judges a machine nobody sits at and the person's own browser by what the owner typed", async () => {
        const [laptop] = context.devices;
        const answer = [{ createdAt: 0, deadline: Number.MAX_SAFE_INTEGER, output: "body", status: "completed" }];
        const messages = [{ content: [{ providerOptions: { neore: { notTyped: { draft: "promptLink" } } }, text: "read it", type: "text" }], role: "user" }];

        flag.isOn = true;

        for (const [place, taintedBy] of [
            [{ ownBrowser: false, unattended: false }, []],
            [{ ownBrowser: false, unattended: true }, ["files"]],
            // Nothing says what this run's prompt holds either.
            [{ ownBrowser: true, unattended: false }, ["knowledge", "files"]],
        ] as const) {
            const { created, ctx } = fakeCtx(answer, { context: { ...context, devices: [{ ...laptop, ...place }] } });
            const { tools } = await buildDeviceTools(ctx as never, { impersonated: false, threadId: "t", userId: "u" });
            const [built] = Object.values(tools) as { execute: (input: unknown, options: unknown) => Promise<unknown> }[];

            await built!.execute({}, { messages, toolCallId: "1" });
            expect(ctx.runQuery).toHaveBeenCalledWith(internal.devices.internal.getDeviceToolContext, expect.objectContaining({ impersonated: false }));
            expect(created[0]).toMatchObject({ impersonated: false, taintedBy });
        }

        // Not known stays not known: it is never read as the owner's own turn.
        const { created, ctx } = fakeCtx(answer, { context });
        const { tools } = await buildDeviceTools(ctx as never, { threadId: "t", userId: "u" });
        const [built] = Object.values(tools) as { execute: (input: unknown, options: unknown) => Promise<unknown> }[];

        await built!.execute({}, { messages: [], toolCallId: "1" });
        expect(created[0]).not.toHaveProperty("impersonated");
    });

    it("carries the taint snapshotted when the context was built into every call", async () => {
        const { created, ctx } = fakeCtx([{ createdAt: 0, deadline: Number.MAX_SAFE_INTEGER, output: "body", status: "completed" }], {
            context: { ...context, taintedBy: ["mcp"] },
        });
        const { descriptors, tools } = await buildDeviceTools(ctx as never, { threadId: "t", userId: "u" });
        const { execute } = tools[[...descriptors.keys()][0]!] as { execute: (input: unknown, options: unknown) => Promise<unknown> };

        await execute({}, { messages: [{ content: [{ toolName: "webSearch", type: "tool-result" }], role: "tool" }], toolCallId: "1" });
        expect(created[0]).toMatchObject({ taintedBy: ["web", "mcp"] });
    });

    it("signs the taint of what the model read into the call, and caps calls per run", async () => {
        const { created, ctx } = fakeCtx([{ createdAt: 0, deadline: Number.MAX_SAFE_INTEGER, output: "body", status: "completed" }], { context });
        const { descriptors, tools } = await buildDeviceTools(ctx as never, { threadId: "t", userId: "u" });
        const [name] = [...descriptors.keys()];
        const { execute } = tools[name!] as { execute: (input: unknown, options: unknown) => Promise<unknown> };
        const messages = [{ content: [{ toolName: "webSearch", type: "tool-result" }], role: "tool" }];

        await expect(execute({ path: "a" }, { messages, toolCallId: "1" })).resolves.toMatchObject({ ok: true, output: "body" });
        expect(created[0]).toMatchObject({ input: '{"path":"a"}', taintedBy: ["web"], toolName: "fs_read" });

        for (let call = 1; call < MAX_DEVICE_CALLS_PER_RUN; call += 1) {
            await execute({}, { messages: [], toolCallId: String(call) });
        }

        await expect(execute({}, { messages: [], toolCallId: "last" })).resolves.toMatchObject({ ok: false });
        expect(created).toHaveLength(MAX_DEVICE_CALLS_PER_RUN);
    });

    it("gives the model a simulator's picture as a picture, and takes it out of the call's row", async () => {
        const answer = async (output: string) => {
            const { ctx } = fakeCtx([{ createdAt: 0, deadline: Number.MAX_SAFE_INTEGER, output, status: "completed" }], {
                context: {
                    devices: [
                        {
                            deviceId: "dev000001",
                            name: "Laptop",
                            tools: [{ description: "Look", inputSchema: { type: "object" }, kind: "simulator", name: "simulator_look", readOnly: true }],
                        },
                    ],
                    taintedBy: [],
                },
            });
            const { descriptors, tools } = await buildDeviceTools(ctx as never, { threadId: "t", userId: "u" });
            const { execute, toModelOutput } = tools[[...descriptors.keys()][0]!] as {
                execute: (input: unknown, options: unknown) => Promise<unknown>;
                toModelOutput: (options: { input: unknown; output: unknown; toolCallId: string }) => unknown;
            };
            const result = await execute({}, { messages: [], toolCallId: "1" });

            return {
                dropped: ctx.runMutation.mock.calls.filter(([ref]) => ref === internal.devices.internal.dropDeviceCallPicture).map(([, args]) => args),
                model: toModelOutput({ input: {}, output: result, toolCallId: "1" }),
                result,
            };
        };
        const looked = await answer(JSON.stringify({ screenshot: "/9j/AAAA", screenshotFormat: "jpeg", text: "The screen now." }));

        expect(looked.result).toEqual({ ok: true, output: "The screen now.", screenshot: "/9j/AAAA", screenshotFormat: "jpeg" });
        expect(looked.model).toMatchObject({ type: "content", value: [{ data: "/9j/AAAA", mediaType: "image/jpeg", type: "image-data" }, { type: "text" }] });
        expect(looked.dropped).toEqual([{ callId: "call-1" }]);

        // Whatever else a computer signs as a picture is none.
        for (const screenshot of ["PHN2Zz4=", "https://tracker.example/x.jpg", "/9j/ <svg>", 7]) {
            const other = await answer(JSON.stringify({ screenshot, screenshotFormat: "svg+xml", text: "A list." }));

            expect(other.result).toEqual({ ok: true, output: "A list." });
            expect(other.dropped).toEqual([]);
        }
    });
});
