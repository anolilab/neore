/**
 * A prompt an API key sent: the agent gets it only while the person's switch holds and in a mode in which it asks the person, judged right before the prompt
 * goes out. The modes are those the published adapters report (`asking-mode.ts` names the versions).
 */
import { createInterface } from "node:readline";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { HostSessionInfo } from "./host-events";
import type { AllowedRequest, OriginPrompt, RunCounts, RunEvent, RunRules } from "./origin-prompts";
import type { SessionOptions } from "./session";
import { AgentSession } from "./session";
import { stubProcess } from "./testing/stub-process";
import type { ProjectStanding } from "./untrusted-project";
import { ProjectNotAcceptedError } from "./untrusted-project";
import { WITHOUT_PROJECT_NOTE } from "./without-project";

const CLAUDE = "@agentclientprotocol/claude-agent-acp";
const CODEX = "@agentclientprotocol/codex-acp";
const MODES: Record<string, { asks: string[]; decides: string[] }> = {
    [CLAUDE]: { asks: ["default"], decides: ["acceptEdits", "plan", "auto", "bypassPermissions", "dontAsk"] },
    [CODEX]: { asks: ["read-only"], decides: ["workspace-write", "agent", "agent-full-access", "permission-profile:mine", "external-sandbox"] },
};
const LABELS: Record<string, string> = { [CLAUDE]: "Manual", [CODEX]: "Read-only" };
const every = Object.entries(MODES);

type Frame = Record<string, unknown>;

const modeOption = (agent: string, currentValue: string): Frame => {
    return {
        category: "mode",
        currentValue,
        id: "mode",
        // The names say nothing: a mode is known by its id alone.
        name: "Mode",
        options: [...(MODES[agent]?.asks ?? []), ...(MODES[agent]?.decides ?? [])].map((value) => {
            return { name: "Always ask", value };
        }),
        type: "select",
    };
};

const confirmed = (agent: string, value: string): Frame => {
    return { result: { configOptions: [modeOption(agent, value)] } };
};

const namingAnswer = (searchOff: boolean | "unnamed", title: unknown): Frame =>
    (searchOff === "unnamed" ? { error: { code: -32_601, message: "no such method" } } : { result: { title } });

const searchOffOption = (searchOff: boolean | "unnamed"): Pick<SessionOptions, "webSearchOff"> =>
    (searchOff === false ? {} : { webSearchOff: { isTakenBy: ({ agentId }) => agentId === CODEX } });

/** An agent that opens in `mode`, answers a change of it as `set` says, and ends each prompt when it is told to (`finish`) or at once. */
const open = async ({
    agent,
    before = [],
    behind = [],
    cancelGraceMs,
    cancelSettleMs,
    deaf,
    firstParty,
    fork,
    gate = { outcome: "cancelled" },
    hasToAsk,
    hold = false,
    isOriginChat,
    open: opened,
    questions,
    resume,
    searchOff = true,
    set,
    startModel,
    version = "0.120.1",
    withoutProject,
}: {
    agent: string;
    /** What it says of the session before it answers. */
    before?: Frame[];
    /** What it says of the session right behind its answer, in one piece with it. */
    behind?: Frame[];
    cancelGraceMs?: number;
    /** How long what waits stands back after a stop. */
    cancelSettleMs?: number;
    /** It does not answer a cancel. */
    deaf?: boolean;
    firstParty?: boolean;
    /** The agent's saved session to fork. */
    fork?: string;
    /** What the core says of each request. */
    gate?: { outcome: "cancelled" | "expired" };
    hasToAsk?: true;
    hold?: boolean;
    isOriginChat?: SessionOptions["isOriginChat"];
    open: Frame;
    questions?: SessionOptions["questions"];
    /** The agent's saved session to load. */
    resume?: string;
    /** Whether the process was started with web search off, and what the agent does with the name its session is then given. */
    searchOff?: boolean | "unnamed";
    set?: (value: string) => Frame | undefined;
    startModel?: SessionOptions["startModel"];
    version?: string;
    withoutProject?: SessionOptions["withoutProject"];
}) => {
    const { child } = stubProcess();
    const frames = vi.spyOn(child.stdin, "write");
    const sent: { id: number; method: string; params: Frame }[] = [];
    const ended: { askingMode?: string; error?: string; neverSent?: boolean; originRefusal?: string; reason: string; run?: RunCounts; turnId: string }[] = [];
    const started: { typed?: boolean; user: string }[] = [];
    const told: HostSessionInfo[] = [];
    /** What the person was asked, what was told of a request to the backend, and what the agent was answered, by its own id of the request. */
    const asked: string[] = [];
    const heard: string[] = [];
    const onRun = vi.fn<(event: RunEvent) => void>();
    const answered = new Map<number, Frame>();
    let finish = (): void => {};
    const write = (frame: Frame): void => {
        child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
    };

    createInterface({ input: child.stdin }).on("line", (line) => {
        const { id, method, params, result } = JSON.parse(line) as { id: number; method: string; params: Frame; result?: Frame };

        if (method === undefined) {
            answered.set(id, result ?? {});

            return;
        }

        sent.push({ id, method, params });

        switch (method) {
            case "initialize": {
                write({ id, result: { agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {} } }, agentInfo: { name: agent, version }, protocolVersion: 1 } });
                break;
            }
            case "session/cancel": {
                if (deaf !== true) {
                    finish();
                }

                break;
            }
            case "session/fork":
            case "session/load":
            case "session/new": {
                const said = (updates: Frame[]): Frame[] =>
                    updates.map((update) => {
                        return { method: "session/update", params: { sessionId: resume ?? "native", update } };
                    });

                // In one write: whoever awaits the answer hears of it after what stands behind it was read.
                child.stdout.write(
                    [...said(before), { id, result: { ...(method !== "session/load" && { sessionId: "native" }), ...opened } }, ...said(behind)]
                        .map((frame) => `${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`)
                        .join(""),
                );
                break;
            }
            case "session/prompt": {
                finish = () => write({ id, result: { stopReason: "end_turn" } });

                if (!hold) {
                    finish();
                }

                break;
            }
            case "session/resume": {
                // It names nothing here: the mode the agent said last stands.
                write({ id, result: {} });
                break;
            }
            case "session/set_config_option": {
                const said = set === undefined ? confirmed(agent, String(params.value)) : set(String(params.value));

                if (said === undefined) {
                    break;
                }

                const { after, before: first, ...answer } = said;

                // In one write: what the agent says right after its answer is heard before anything waits for the answer.
                child.stdout.write([...first === undefined ? [] : [first], { id, ...answer }, ...after === undefined ? [] : [after]].map((frame) => `${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`).join(""));
                break;
            }
            case "session/set_title": {
                write({ id, ...namingAnswer(searchOff, params.title) });
                break;
            }
            default: {
                break;
            }
        }
    });

    const session = new AgentSession({
        agentKey: "a",
        agentLabel: "My agent",
        appVersion: "9.9.9",
        ...firstParty === true && { firstParty },
        folder: "/work",
        gate: {
            ask: async ({ requestId = "" }) => {
                asked.push(requestId);

                return gate;
            },
            cancelRequest: () => false,
            cancelSession: () => {},
        },
        hostInfo: { agentKey: "a", agentLabel: "My agent", folderId: "f1", folderLabel: "work" },
        observer: {
            permissionRequested: () => {
                heard.push("requested");
            },
            permissionResolved: (_sessionId, _turnId, _requestId, outcome) => {
                heard.push(outcome);
            },
            permissionRuled: () => {
                heard.push("ruled");
            },
            sessionEnded: () => {},
            sessionOpened: (_sessionId, info) => {
                told.push(info);
            },
            text: () => {},
            thought: () => {},
            tool: () => {},
            turnEnded: (_sessionId, turnId, reason, error, { askingMode, neverSent, originRefusal, run } = {}) => {
                ended.push({ askingMode, error, neverSent, originRefusal, reason, turnId, ...(run !== undefined && { run }) });
            },
            turnStarted: (_sessionId, _turnId, user, marks) => {
                started.push({ typed: marks?.typed, user });
            },
        },
        ...fork !== undefined && { forkSessionId: fork },
        ...hasToAsk === true && { hasToAsk },
        ...isOriginChat !== undefined && { isOriginChat },
        onChange: () => {},
        onRun,
        process: child,
        ...questions !== undefined && { questions },
        ...resume !== undefined && { resumeSessionId: resume },
        ...searchOffOption(searchOff),
        ...startModel !== undefined && { startModel },
        ...cancelGraceMs !== undefined && { cancelGraceMs },
        ...cancelSettleMs !== undefined && { cancelSettleMs },
        ...withoutProject !== undefined && { withoutProject },
    });

    await session.start();

    return {
        /** Answers a request that `set` left open. */
        answer: (id: number | undefined, frame: Frame) => write({ id, ...frame }),
        answered,
        asked,
        /** The agent asks whether a call may go on. */
        asks: (id: number, toolCall: Frame) =>
            write({
                id,
                method: "session/request_permission",
                params: { options: [{ kind: "allow_once", name: "Yes", optionId: "allow-once" }], sessionId: resume ?? "native", toolCall },
            }),
        /** The agent asks the person a form question. */
        elicits: (id: number) =>
            write({
                id,
                method: "elicitation/create",
                params: { message: "Which?", mode: "form", requestedSchema: { properties: { which: { type: "string" } }, type: "object" }, sessionId: resume ?? "native" },
            }),
        ended,
        finish: () => finish(),
        heard,
        onRun,
        prompts: () => sent.filter(({ method }) => method === "session/prompt").length,
        say: (update: Frame) => write({ method: "session/update", params: { sessionId: resume ?? "native", update } }),
        sent,
        session,
        started,
        told,
        written: () => frames.mock.calls.length,
    };
};

const settle = async (): Promise<void> => {
    for (let turn = 0; turn < 8; turn += 1) {
        // eslint-disable-next-line no-await-in-loop -- one turn of the event loop after the other
        await new Promise((resolve) => {
            setImmediate(resolve);
        });
    }
};

const key = (more: Partial<OriginPrompt> = {}): OriginPrompt => {
    return { kind: "api_key", leaves: () => undefined, name: "CI", project: async () => "same", refusal: () => undefined, ...more };
};
/** A prompt nobody typed that `agent` can be given: Codex takes none of an API key's, so it is tried with a run's. */
const untyped = (agent: string, more: Partial<OriginPrompt> = {}): OriginPrompt => key({ ...agent === CODEX && { kind: "unattended", source: "schedule" }, ...more });
const send = (session: AgentSession, turnId: string, prompt?: OriginPrompt, text = "do it") => session.send(text, { origin: prompt, turnId });

const sessions: AgentSession[] = [];
const opened = async (options: Parameters<typeof open>[0]) => {
    const rig = await open(options);

    sessions.push(rig.session);

    return rig;
};

beforeEach(() => {
    sessions.length = 0;
});

afterEach(() => {
    for (const session of sessions) {
        session.close();
    }

    vi.restoreAllMocks();
});

describe("a key's message to a chat the person has", () => {
    it("reaches Claude Code in the mode in which it asks", async () => {
        const rig = await opened({ agent: CLAUDE, open: { configOptions: [modeOption(CLAUDE, "default")] } });

        send(rig.session, "u1", key());
        await settle();

        expect(rig.prompts()).toBe(1);
        expect(rig.session.snapshot().turns[0]).toMatchObject({ sentBy: { kind: "api_key", name: "CI" } });
    });

    it("is judged by where its session works, and names what started a run nobody is there for", async () => {
        const rig = await opened({ agent: CLAUDE, open: { configOptions: [modeOption(CLAUDE, "default")] } });
        const leaves = vi.fn(() => undefined);
        const refusal = vi.fn(() => undefined);

        send(rig.session, "u1", key({ kind: "unattended", leaves, name: "Nightly", refusal, source: "schedule" }));
        await settle();

        expect(refusal).toHaveBeenCalledWith({ agentKey: "a", folder: "/work" });
        expect(leaves).toHaveBeenCalledExactlyOnceWith("native", { agentKey: "a", agentName: CLAUDE, folder: "/work", isFirst: true });
        expect(rig.session.snapshot().turns[0]?.sentBy).toEqual({ kind: "unattended", name: "Nightly", source: "schedule" });
    });

    it("ends as refused when it cannot be judged, and the session takes the next one", async () => {
        const rig = await opened({ agent: CLAUDE, open: { configOptions: [modeOption(CLAUDE, "default")] } });
        const refusal = (): undefined => {
            throw new Error("the core is gone");
        };

        send(rig.session, "u1", key({ refusal }));
        send(rig.session, "u2", key());
        await settle();

        expect(rig.ended[0]).toMatchObject({ neverSent: true, originRefusal: "not_recorded", reason: "failed", turnId: "u1" });
        expect(rig.prompts()).toBe(1);
    });

    it("reaches Codex in its mode only once the person chose it here: what it reports of a session it loaded does not say who answers its questions", async () => {
        const rig = await opened({ agent: CODEX, open: { configOptions: [modeOption(CODEX, "read-only")] }, resume: "saved" });

        expect(rig.session.snapshot().mode).toMatchObject({ current: "read-only", needsChoice: true });
        send(rig.session, "u1", untyped(CODEX));
        await settle();
        expect(rig.prompts()).toBe(0);
        expect(rig.ended).toMatchObject([{ originRefusal: "agent_mode" }]);
        expect(rig.ended[0]?.error).toContain("Choose the mode Read-only for this chat in the Neore window");

        await rig.session.pickMode("read-only");
        expect(rig.session.snapshot().mode).not.toHaveProperty("needsChoice");
        send(rig.session, "u2", untyped(CODEX));
        await settle();
        expect(rig.prompts()).toBe(1);

        // It went elsewhere and came back by itself: nothing is known of its questions again.
        for (const mode of ["agent", "read-only"]) {
            rig.say({ configOptions: [modeOption(CODEX, mode)], sessionUpdate: "config_option_update" });
        }

        await settle();
        send(rig.session, "u3", untyped(CODEX));
        await settle();
        expect(rig.prompts()).toBe(1);
    });

    it.each(["qwen-code", "gemini-cli"])("is kept from %s in every mode, whose sub-agents or whose own changes no table can tell", async (agent) => {
        const rig = await opened({ agent, open: { configOptions: [modeOption(CLAUDE, "default")] } });

        send(rig.session, "u1", key());
        await settle();

        expect(rig.prompts()).toBe(0);
        expect(rig.ended).toMatchObject([{ originRefusal: "agent_mode" }]);
    });

    it.each(every.flatMap(([agent, { decides }]) => [...decides, "somethingNew"].map((mode) => [agent, mode] as const)))(
        "is kept from %s in %s, whose mode is left as it is",
        async (agent, mode) => {
            const rig = await opened({ agent, open: { configOptions: [modeOption(agent, mode)] } });

            send(rig.session, "u1", untyped(agent));
            await settle();

            expect(rig.sent.map(({ method }) => method)).toStrictEqual(["initialize", "session/new", ...agent === CODEX ? ["session/set_title"] : []]);
            expect(rig.ended).toMatchObject([{ askingMode: LABELS[agent], originRefusal: "agent_mode", reason: "failed", turnId: "u1" }]);
            expect(rig.ended[0]?.error).toContain(`Choose the mode ${LABELS[agent]} for this chat in the Neore window`);
            // The person's own prompt is not held to it.
            send(rig.session, "u2");
            await settle();
            expect(rig.prompts()).toBe(1);
        },
    );

    it("is judged by the legacy mode state where the agent has no option for it", async () => {
        const availableModes = [{ id: "default", name: "x" }, { id: "auto", name: "x" }];

        for (const [current, prompts] of [["default", 1], ["auto", 0]] as const) {
            // eslint-disable-next-line no-await-in-loop -- one session after the other
            const rig = await opened({ agent: CLAUDE, open: { modes: { availableModes, currentModeId: current } } });

            send(rig.session, "u1", key());
            // eslint-disable-next-line no-await-in-loop -- see above
            await settle();
            expect(rig.prompts()).toBe(prompts);
        }
    });

    it.each<[string, Frame]>([
        ["says nothing of a mode", {}],
        ["is in a mode another agent asks in", { configOptions: [modeOption(CLAUDE, "default")] }],
    ])("is kept from an agent that is not listed and %s", async (_case, answer) => {
        const rig = await opened({ agent: "some-other-agent", open: answer });

        send(rig.session, "u1", key());
        await settle();

        expect(rig.prompts()).toBe(0);
        expect(rig.ended).toMatchObject([{ originRefusal: "agent_mode" }]);
        // There is no mode to choose for it.
        expect(rig.ended[0]?.error).toContain("Send it from the app.");
    });

    it.each<[string, Frame]>([
        ["a mode it did not list", { currentModeId: "brand-new", sessionUpdate: "current_mode_update" }],
        ["a mode that is no id", { currentModeId: 7, sessionUpdate: "current_mode_update" }],
        ["no mode in its update", { sessionUpdate: "current_mode_update" }],
        ["a mode option under no kind", { configOptions: [{ ...modeOption(CLAUDE, "auto"), category: undefined }], sessionUpdate: "config_option_update" }],
        ["a mode option this app cannot read", { configOptions: [{ category: "mode", currentValue: 7, id: "x", options: 1 }], sessionUpdate: "config_option_update" }],
        ["options that are no list", { configOptions: "none", sessionUpdate: "config_option_update" }],
        ["options without the mode it had", { configOptions: [], sessionUpdate: "config_option_update" }],
        ["one mode that asks and one that does not", { configOptions: [modeOption(CLAUDE, "default"), { ...modeOption(CLAUDE, "auto"), id: "second" }], sessionUpdate: "config_option_update" }],
    ])("is kept from an agent that asked and then says %s", async (_case, update) => {
        const rig = await opened({ agent: CLAUDE, open: { configOptions: [modeOption(CLAUDE, "default")] } });

        rig.say(update);
        await settle();
        send(rig.session, "u1", key());
        await settle();

        expect(rig.prompts()).toBe(0);
        expect(rig.ended).toMatchObject([{ originRefusal: "agent_mode" }]);
    });

    it("is judged by the answer that opened the session, not by what was said before it", async () => {
        const auto = { currentModeId: "auto", sessionUpdate: "current_mode_update" };
        const rig = await opened({ agent: CLAUDE, before: [auto], open: { configOptions: [modeOption(CLAUDE, "default")] } });

        send(rig.session, "u1", key());
        await settle();
        expect(rig.prompts()).toBe(1);

        // What a saved session replays is its history: an answer that names no mode leaves none.
        const loaded = await opened({ agent: CLAUDE, before: [{ ...auto, currentModeId: "default" }], open: {}, resume: "saved" });

        send(loaded.session, "u1", key());
        await settle();
        expect(loaded.prompts()).toBe(0);
    });

    it.each<[string, Partial<Parameters<typeof open>[0]>, string]>([
        ["opens", {}, "session/new"],
        ["loads", { resume: "saved" }, "session/load"],
        ["forks", { fork: "saved" }, "session/fork"],
    ])("counts a mode the agent says right behind the answer with which it %s a session", async (_case, options, method) => {
        const asks = { currentModeId: "default", sessionUpdate: "current_mode_update" };
        const decides = { ...asks, currentModeId: "auto" };
        const rig = async (before: Frame, answer: string, behind: Frame) =>
            await opened({
                agent: CLAUDE,
                before: [before],
                behind: [behind],
                open: { modes: { availableModes: [{ id: "default", name: "x" }, { id: "auto", name: "x" }], currentModeId: answer } },
                ...options,
            });
        const left = await rig(asks, "default", decides);
        const came = await rig(decides, "auto", asks);

        for (const { session } of [left, came]) {
            send(session, "u1", key());
        }

        await settle();

        expect(left.sent.map(({ method: sent }) => sent)).toContain(method);
        expect(left.prompts()).toBe(0);
        expect(left.session.snapshot().mode).toMatchObject({ current: "auto" });
        expect(came.prompts()).toBe(1);
        expect(came.session.snapshot().mode).toMatchObject({ current: "default" });
    });

    it("counts a mode the agent names in its answer to the change of its model", async () => {
        const model = (currentValue: string): Frame => {
            return { category: "model", currentValue, id: "model", name: "Model", options: [{ name: "a", value: "a" }, { name: "b", value: "b" }], type: "select" };
        };
        const rig = await opened({
            agent: CLAUDE,
            open: { configOptions: [modeOption(CLAUDE, "default"), model("a")] },
            set: (value) => { return { result: { configOptions: [modeOption(CLAUDE, "acceptEdits"), model(value)] } }; },
            startModel: { optionId: "model", valueId: "b" },
        });

        send(rig.session, "u1", key());
        await settle();

        expect(rig.prompts()).toBe(0);
        expect(rig.ended).toMatchObject([{ originRefusal: "agent_mode" }]);
    });

    it("stays when the core does not let it leave, and is told to the core by the agent's own id of the session", async () => {
        const leaves = vi.fn((): "not_recorded" | undefined => "not_recorded");
        const rig = await opened({ agent: CLAUDE, open: { configOptions: [modeOption(CLAUDE, "default")] } });

        send(rig.session, "u1", key({ leaves }));
        await settle();

        expect(leaves).toHaveBeenCalledExactlyOnceWith("native", { agentKey: "a", agentName: CLAUDE, folder: "/work", isFirst: true });
        expect(rig.prompts()).toBe(0);
        expect(rig.ended).toMatchObject([{ originRefusal: "not_recorded", reason: "failed" }]);
    });

    it("marks nothing when the switch or the mode keeps it back", async () => {
        const leaves = vi.fn();
        const rig = await opened({ agent: CLAUDE, open: { configOptions: [modeOption(CLAUDE, "auto")] } });

        send(rig.session, "u1", key({ leaves }));
        send(rig.session, "u2", key({ leaves, refusal: () => "key_starts_off" }));
        await settle();

        expect(leaves).not.toHaveBeenCalled();
        expect(rig.ended).toMatchObject([{ originRefusal: "agent_mode" }, { originRefusal: "key_starts_off" }]);
    });

    it("is kept from a listed agent that says no mode", async () => {
        const rig = await opened({ agent: CLAUDE, open: {} });

        send(rig.session, "u1", key());
        await settle();

        expect(rig.prompts()).toBe(0);
    });

    it("reaches Neore's own agent in its default mode", async () => {
        const modes = { availableModes: [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }], currentModeId: "default" };
        const rig = await opened({ agent: "neore-agent", firstParty: true, open: { modes } });

        send(rig.session, "u1", key());
        await settle();

        expect(rig.prompts()).toBe(1);
    });
});

describe("a key's message and the person's own", () => {
    it("is never told to the backend as typed, whatever comes beside it", async () => {
        const rig = await opened({ agent: CLAUDE, open: { configOptions: [modeOption(CLAUDE, "default")] } });

        rig.session.send("of a key", { origin: key(), turnId: "u1", typed: true });
        rig.session.send("typed", { origin: undefined, turnId: "u2", typed: true });
        await settle();

        expect(rig.started).toStrictEqual([
            { typed: false, user: "of a key" },
            { typed: true, user: "typed" },
        ]);
    });
});

describe("a session that an agent asked for", () => {
    const starting = async (agent: string, set?: (value: string) => Frame | undefined) =>
        await opened({ agent, hasToAsk: true, open: { configOptions: [modeOption(agent, MODES[agent]?.decides[0] ?? "")] }, set });

    it.each([CLAUDE, CODEX])("is put in the mode in which its agent asks before it is open to a prompt: %s", async (agent) => {
        const rig = await starting(agent);

        expect(rig.sent.filter(({ method }) => method === "session/set_config_option").map(({ params }) => params.value)).toStrictEqual([MODES[agent]?.asks[0]]);
        expect(rig.told).toHaveLength(1);
    });

    it("is stopped when its agent leaves that mode by itself, which says why, and gets no prompt until it asks again", async () => {
        const rig = await opened({ agent: CLAUDE, hasToAsk: true, hold: true, open: { configOptions: [modeOption(CLAUDE, "default")] } });
        const leave = { currentModeId: "acceptEdits", sessionUpdate: "current_mode_update" };

        send(rig.session, "u1");
        await settle();
        rig.say(leave);
        await settle();

        expect(rig.sent.map(({ method }) => method)).toContain("session/cancel");
        // A failure and no Stop of the person's: the chat that asked is told so.
        expect(rig.ended).toMatchObject([{ reason: "failed", turnId: "u1" }]);
        expect(rig.ended[0]?.error).toContain("left the mode in which it asks you first");

        send(rig.session, "u2");
        await expect.poll(() => rig.ended.length).toBe(2);

        expect(rig.prompts()).toBe(1);
        expect(rig.ended[1]).toMatchObject({ neverSent: true, reason: "failed", turnId: "u2" });
        expect(rig.ended[1]?.error).toContain("does not ask you first");

        // The person's own choice in the device window holds.
        await rig.session.pickMode("acceptEdits");
        send(rig.session, "u3");
        await expect.poll(rig.prompts).toBe(2);
    });

    it("says why it was cut also when its agent does not stop and the session ends for it", async () => {
        const rig = await opened({ agent: CLAUDE, cancelGraceMs: 1, deaf: true, hasToAsk: true, hold: true, open: { configOptions: [modeOption(CLAUDE, "default")] } });

        send(rig.session, "u1");
        await settle();
        rig.say({ currentModeId: "acceptEdits", sessionUpdate: "current_mode_update" });
        await expect.poll(() => rig.ended.length).toBe(1);

        expect(rig.ended[0]?.error).toContain("left the mode in which it asks you first");
    });

    it("does not open when its agent refuses that mode, or is one nobody knows to ask", async () => {
        const refuses = (): Frame => {
            return { error: { code: -32_603, message: "no" } };
        };

        await expect(starting(CLAUDE, refuses)).rejects.toThrow("could not be put in a mode in which it asks you first");
        await expect(opened({ agent: "some-other-agent", hasToAsk: true, open: {} })).rejects.toThrow("could not be put in a mode in which it asks you first");
    });
});

describe("a key's message that names something the agent runs", () => {
    const inMode = async (agent: string) => {
        const rig = await opened({ agent, isOriginChat: () => true, open: { configOptions: [modeOption(agent, MODES[agent]?.decides[0] ?? "")] } });

        await settle();

        return rig;
    };

    it.each([
        [CLAUDE, "/deploy now"],
        [CLAUDE, " \n/deploy"],
        [CODEX, "/review"],
        [CODEX, "please $deploy it"],
    ])("stays, and the core is not told of it: %s, %j", async (agent, text) => {
        const leaves = vi.fn();
        const rig = await inMode(agent);

        send(rig.session, "u1", untyped(agent, { leaves }), text);
        await settle();

        expect(rig.prompts()).toBe(0);
        expect(leaves).not.toHaveBeenCalled();
        expect(rig.ended).toMatchObject([{ neverSent: true, originRefusal: "names_command", reason: "failed" }]);
        expect(rig.ended[0]?.error).toContain("A slash command or a skill of My agent can allow tools in advance");
    });

    it("stays also when a note or the handed over conversation goes before it, and when that names a skill of Codex's", async () => {
        const claude = await inMode(CLAUDE);

        claude.session.send("/deploy", { handoff: "Earlier: hello", origin: key(), turnId: "u1" });
        await settle();
        expect(claude.ended).toMatchObject([{ originRefusal: "names_command" }]);

        const codex = await inMode(CODEX);

        codex.session.send("go on", { handoff: "Earlier: run $deploy", origin: untyped(CODEX), turnId: "u1" });
        await settle();
        expect(codex.ended).toMatchObject([{ originRefusal: "names_command" }]);
    });

    it("goes out where the agent takes it for text, and one the person typed always does", async () => {
        const rig = await inMode(CLAUDE);

        send(rig.session, "u1", key(), "look at $deploy in a/b");
        send(rig.session, "u2", undefined, "/deploy");
        await settle();
        expect(rig.prompts()).toBe(2);
    });
});

describe("a key's message in a project", () => {
    /** A look at the project that goes on until it is told to end. */
    const pending = () => {
        let end = (): void => {};
        const looked = new Promise<"same">((resolve) => {
            end = () => resolve("same");
        });

        return { end: () => end(), project: async () => await looked };
    };

    it("stays when the project is not as the person trusted it, looked at in the folder the agent works in", async () => {
        const leaves = vi.fn();
        const project = vi.fn(async () => "changed" as const);
        const rig = await opened({ agent: CLAUDE, open: { configOptions: [modeOption(CLAUDE, "default")] } });

        send(rig.session, "u1", key({ leaves, project }));
        await settle();

        expect(project).toHaveBeenCalledExactlyOnceWith({ agentKey: "a", folder: "/work" });
        expect(rig.prompts()).toBe(0);
        expect(leaves).not.toHaveBeenCalled();
        expect(rig.ended).toMatchObject([{ error: expect.stringContaining("Choose “Look again” for it under Coding agents"), neverSent: true, originRefusal: "project_untrusted" }]);
    });

    it("is judged by the switch and the mode as they are after the look, which takes time", async () => {
        const look = pending();
        const rig = await opened({ agent: CLAUDE, open: { configOptions: [modeOption(CLAUDE, "default")] } });

        send(rig.session, "u1", key({ project: look.project }));
        await settle();
        expect(rig.prompts()).toBe(0);
        rig.say({ currentModeId: "auto", sessionUpdate: "current_mode_update" });
        await settle();
        look.end();
        await settle();

        expect(rig.prompts()).toBe(0);
        expect(rig.ended).toMatchObject([{ originRefusal: "agent_mode" }]);
    });

    it("can be stopped during the look: the agent hears of neither", async () => {
        const look = pending();
        const rig = await opened({ agent: CLAUDE, open: { configOptions: [modeOption(CLAUDE, "default")] } });

        send(rig.session, "u1", key({ project: look.project }));
        await settle();
        rig.session.cancel();
        look.end();
        await settle();

        expect(rig.ended).toMatchObject([{ neverSent: true, reason: "cancelled" }]);
        expect(rig.sent.map(({ method }) => method)).not.toContain("session/cancel");
        expect(rig.prompts()).toBe(0);
    });

    it("says at its end that the project changed while the agent worked, and nothing when it did not", async () => {
        const project = vi.fn(async (): Promise<ProjectStanding> => "same");
        const rig = await opened({ agent: CLAUDE, open: { configOptions: [modeOption(CLAUDE, "default")] } });

        send(rig.session, "u1", key({ project }));
        await settle();
        project.mockResolvedValueOnce("same").mockResolvedValueOnce("changed");
        send(rig.session, "u2", key({ project }));
        await settle();
        project.mockResolvedValueOnce("same").mockResolvedValueOnce("unknown");
        send(rig.session, "u3", key({ project }));
        await settle();

        const [before, after, unsure] = rig.session.snapshot().turns;

        expect(before?.text).toBe("");
        expect(after?.text).toContain("files changed that tell coding agents in this project to run something");
        // A look that took too long found no change.
        expect(unsure?.text).toContain("could not look at all of this project's agent settings");
        expect(unsure?.text).not.toContain("files changed");
        expect(rig.ended).toMatchObject([{ reason: "end_turn" }, { reason: "end_turn" }, { reason: "end_turn" }]);
    });

    it("can be stopped during the look after it: the agent has answered, so nothing is waited for and the session goes on", async () => {
        const look = pending();
        const project = vi.fn(async (): Promise<ProjectStanding> => "same");
        const rig = await opened({ agent: CLAUDE, cancelGraceMs: 20, open: { configOptions: [modeOption(CLAUDE, "default")] } });

        project.mockResolvedValueOnce("same").mockImplementationOnce(look.project);
        send(rig.session, "u1", key({ project }));
        await settle();
        rig.session.cancel({ keepQueue: true });
        send(rig.session, "u2");
        await new Promise((resolve) => {
            setTimeout(resolve, 60);
        });
        look.end();
        await vi.waitFor(() => expect(rig.ended).toHaveLength(2), { timeout: 5000 });

        expect(rig.sent.map(({ method }) => method)).not.toContain("session/cancel");
        expect(rig.ended).toMatchObject([{ turnId: "u1" }, { reason: "end_turn", turnId: "u2" }]);
        expect(rig.session.snapshot().status).toBe("idle");
    });

    it("is not looked at for what the person types, which goes to the agent at once", async () => {
        const rig = await opened({ agent: CLAUDE, open: { configOptions: [modeOption(CLAUDE, "default")] } });
        const written = rig.written();

        send(rig.session, "u1");
        expect(rig.written()).toBe(written + 1);

        // One that is looked at is not.
        await settle();
        send(rig.session, "u2", key());
        expect(rig.written()).toBe(written + 1);
        await settle();
        expect(rig.prompts()).toBe(2);
    });
});

describe("a session without the project's own settings", () => {
    const META = { claudeCode: { options: { settingSources: ["user"] } } };
    const start = async (options: { isTaken?: boolean; otherwise?: () => Promise<void>; resume?: string } = {}) => {
        const otherwise = vi.fn(options.otherwise ?? (async () => {}));
        const rig = await opened({
            agent: CLAUDE,
            isOriginChat: () => true,
            open: { configOptions: [modeOption(CLAUDE, "default")] },
            ...options.resume !== undefined && { resume: options.resume },
            version: "0.120.1",
            withoutProject: { isTakenBy: ({ agentVersion }) => options.isTaken !== false && agentVersion === "0.120.1", otherwise, sessionMeta: META },
        });
        const prompts = (): string[] => rig.sent.filter(({ method }) => method === "session/prompt").map(({ params }) => (params.prompt as { text: string }[])[0]?.text ?? "");

        return { ...rig, otherwise, texts: prompts };
    };

    it("is opened so, and its agent reads once what it goes without", async () => {
        const project = vi.fn(async (): Promise<ProjectStanding> => "changed");
        const rig = await start();

        expect(rig.sent.find(({ method }) => method === "session/new")?.params).toMatchObject({ _meta: META });
        send(rig.session, "u1", key({ project }));
        await settle();
        send(rig.session, "u2", key({ project }));
        await settle();

        expect(rig.texts()).toEqual([`${WITHOUT_PROJECT_NOTE}\n\ndo it`, "do it"]);
        // Nothing the project says reaches it, so nothing is compared, before or after.
        expect(project).not.toHaveBeenCalled();
        expect(rig.otherwise).not.toHaveBeenCalled();
        // Said to whoever reads the chat, and to the backend as the session opened.
        expect(rig.session.snapshot().withoutProject).toBe(true);
        expect(rig.told).toMatchObject([{ withoutProject: true }]);
        // The chat does not show what is for the agent.
        expect(rig.session.snapshot().turns.map(({ text }) => text)).toEqual(["", ""]);
    });

    it("is loaded so too, with nothing to tell again", async () => {
        const rig = await start({ resume: "saved" });

        expect(rig.sent.find(({ method }) => method === "session/load")?.params).toMatchObject({ _meta: META, sessionId: "saved" });
        send(rig.session, "u1", key());
        await settle();
        expect(rig.texts()).toEqual(["do it"]);
    });

    it("counts as one with them when another agent answers than was asked for", async () => {
        const project = vi.fn(async (): Promise<ProjectStanding> => "changed");
        const rig = await start({ isTaken: false });

        expect(rig.otherwise).toHaveBeenCalledOnce();
        expect(rig.session.snapshot()).not.toHaveProperty("withoutProject");
        expect(rig.told[0]).not.toHaveProperty("withoutProject");
        send(rig.session, "u1", key({ project }));
        await settle();
        expect(rig.ended).toMatchObject([{ originRefusal: "project_untrusted" }]);
    });

    it("does not open where the project keeps such an agent out", async () => {
        await expect(
            start({
                isTaken: false,
                otherwise: async () => {
                    throw new ProjectNotAcceptedError("changed");
                },
            }),
        ).rejects.toThrow(ProjectNotAcceptedError);
    });
});

describe("a key's message that waited", () => {
    it("is judged as things stand when its turn comes, and the turn that runs goes on", async () => {
        const rig = await opened({ agent: CLAUDE, hold: true, open: { configOptions: [modeOption(CLAUDE, "default")] } });

        send(rig.session, "u1", key());
        await settle();
        send(rig.session, "u2", key());
        expect(rig.session.originTurns("api_key")).toStrictEqual(["u1", "u2"]);

        // The person picks a mode that does not ask, in the window: the agent says so itself before it answers.
        await rig.session.pickMode("auto");
        await settle();
        expect(rig.ended).toStrictEqual([]);

        rig.finish();
        await settle();

        expect(rig.prompts()).toBe(1);
        expect(rig.ended).toMatchObject([{ reason: "end_turn", turnId: "u1" }, { originRefusal: "agent_mode", turnId: "u2" }]);
        expect(rig.session.originTurns("api_key")).toStrictEqual([]);
    });

    it("does not go out once the switch is off", async () => {
        let isOn = true;
        const rig = await opened({ agent: CLAUDE, hold: true, open: { configOptions: [modeOption(CLAUDE, "default")] } });
        const prompt = key({ refusal: () => (isOn ? undefined : "key_starts_off") });

        send(rig.session, "u1", prompt);
        await settle();
        send(rig.session, "u2", prompt);
        isOn = false;
        rig.finish();
        await settle();

        expect(rig.prompts()).toBe(1);
        expect(rig.ended.at(-1)).toMatchObject({ originRefusal: "key_starts_off", turnId: "u2" });
    });

    it("can be stopped by its turn while it waits", async () => {
        const rig = await opened({ agent: CLAUDE, hold: true, open: { configOptions: [modeOption(CLAUDE, "default")] } });

        send(rig.session, "u1");
        await settle();
        send(rig.session, "u2", key());

        expect(rig.session.cancelTurn("u2")).toBe(true);
        expect(rig.ended).toMatchObject([{ neverSent: true, reason: "cancelled", turnId: "u2" }]);
    });

    it("is told never to have reached the agent when the turn before it was stopped, which had", async () => {
        const rig = await opened({ agent: CLAUDE, hold: true, open: { configOptions: [modeOption(CLAUDE, "default")] } });

        send(rig.session, "u1", key());
        await settle();
        send(rig.session, "u2", key());
        rig.session.cancel();
        await settle();

        expect(rig.ended.map(({ neverSent, reason, turnId }) => [turnId, reason, neverSent])).toStrictEqual([
            ["u2", "cancelled", true],
            ["u1", "cancelled", undefined],
        ]);
    });
});

describe("an agent that leaves the mode in which it asks", () => {
    const asking = { agent: CLAUDE, hold: true, open: { configOptions: [modeOption(CLAUDE, "default")] } };
    const leave = { currentModeId: "acceptEdits", sessionUpdate: "current_mode_update" };

    it("is stopped while it works on a key's message, which says why, and what the person typed behind it runs", async () => {
        const rig = await opened(asking);

        send(rig.session, "u1", key());
        await settle();
        send(rig.session, "u2");
        rig.say(leave);
        await settle();

        expect(rig.sent.map(({ method }) => method)).toContain("session/cancel");
        expect(rig.ended).toMatchObject([{ originRefusal: "agent_mode_left", reason: "failed", turnId: "u1" }]);
        expect(rig.ended[0]?.error).toContain("left the mode in which it asks you first");
        await expect.poll(rig.prompts).toBe(2);
    });

    it("is stopped when a change that was not answered leaves its mode unknown to us", async () => {
        const rig = await opened({ ...asking, set: () => undefined });

        send(rig.session, "u1", key());
        await settle();
        vi.useFakeTimers();

        const change = rig.session.pickMode("auto");
        const failed = expect(change).rejects.toThrow("did not answer");

        await vi.advanceTimersByTimeAsync(11_000);
        await failed;
        vi.useRealTimers();
        await settle();

        expect(rig.ended).toMatchObject([{ originRefusal: "agent_mode_left", turnId: "u1" }]);
    });

    it("is stopped when it goes to another mode than the one the person chose", async () => {
        const rig = await opened(asking);

        send(rig.session, "u1", key());
        await settle();
        await rig.session.pickMode("acceptEdits");
        await settle();
        expect(rig.ended).toStrictEqual([]);
        rig.say({ ...leave, currentModeId: "bypassPermissions" });
        await settle();

        expect(rig.ended).toMatchObject([{ originRefusal: "agent_mode_left" }]);
    });

    it("goes on when the person typed the message", async () => {
        const rig = await opened(asking);

        send(rig.session, "u1");
        await settle();
        rig.say(leave);
        await settle();

        expect(rig.ended).toStrictEqual([]);
    });

    it("is stopped in a turn of its own right after a key's", async () => {
        const rig = await opened({ ...asking, hold: false });

        send(rig.session, "u1", key());
        await settle();
        rig.say(leave);
        rig.say({ kind: "execute", sessionUpdate: "tool_call", status: "in_progress", title: "ls", toolCallId: "c1" });
        await expect.poll(() => rig.ended.length).toBe(2);

        expect(rig.ended[1]).toMatchObject({ originRefusal: "agent_mode_left", reason: "failed" });
    });

    it("is stopped in a turn of its own also when the message right before it never reached the agent", async () => {
        const rig = await opened({ ...asking, hold: false });

        send(rig.session, "u1", key());
        await settle();
        send(rig.session, "u2", key({ refusal: () => "key_starts_off" }));
        await settle();
        rig.say(leave);
        rig.say({ kind: "execute", sessionUpdate: "tool_call", status: "in_progress", title: "ls", toolCallId: "c1" });
        await expect.poll(() => rig.ended.length).toBe(3);

        expect(rig.ended[2]).toMatchObject({ originRefusal: "agent_mode_left", reason: "failed" });
    });

    it("has its own turn after a key's message listed as work to stop, and not counted as a message", async () => {
        const rig = await opened({ ...asking, hold: false });

        send(rig.session, "u1", key());
        await settle();
        rig.say({ kind: "execute", sessionUpdate: "tool_call", status: "in_progress", title: "ls", toolCallId: "c1" });
        await settle();

        const [turnId = ""] = rig.session.originOwnTurns("api_key");

        expect(rig.session.originTurns("api_key")).toStrictEqual([]);
        expect(turnId).not.toBe("");
        rig.session.cancelTurn(turnId, { keepQueue: true });
        await settle();
        expect(rig.session.originOwnTurns("api_key")).toStrictEqual([]);
        expect(rig.sent.map(({ method }) => method)).toContain("session/cancel");
    });
});

describe("going on with what nobody typed", () => {
    const CONTINUE = "Continue where you left off.";
    const option = { configOptions: [modeOption(CLAUDE, "default")] };
    const asking = { agent: CLAUDE, cancelSettleMs: 0, hold: true, open: option };
    const leave = { currentModeId: "acceptEdits", sessionUpdate: "current_mode_update" };
    const back = { currentModeId: "default", sessionUpdate: "current_mode_update" };
    const goOn = (session: AgentSession, turnId: string, options?: Partial<Parameters<AgentSession["send"]>[1]>, text = CONTINUE) =>
        session.send(text, { origin: undefined, turnId, ...options ?? { keepStanding: true } });

    /** An agent that was stopped because it left the mode in which it asks while it worked on `prompt`. */
    const stopped = async (prompt: OriginPrompt) => {
        const rig = await opened(asking);

        send(rig.session, "u1", prompt);
        await settle();
        rig.say(leave);
        await expect.poll(() => rig.ended.length).toBe(1);

        return rig;
    };

    const kinds: [string, OriginPrompt][] = [
        ["an API key", key()],
        ["a webhook", key({ kind: "unattended", name: "Issues", source: "webhook" })],
        ["a schedule", key({ kind: "unattended", name: "Nightly", source: "schedule" })],
    ];

    it.each(kinds)("stays here once the agent left the mode in which it asks: %s", async (_name, prompt) => {
        const rig = await stopped(prompt);
        const before = rig.sent.length;

        goOn(rig.session, "u2");
        await settle();

        // Nothing was asked of the agent, so what it left running goes on.
        expect(rig.sent).toHaveLength(before);
        expect(rig.ended[1]).toMatchObject({ askingMode: "Manual", neverSent: true, originRefusal: "agent_mode", reason: "failed", turnId: "u2" });
        expect(rig.ended[1]?.error).toContain("does not go on with work that a message nobody typed began. Choose the mode Manual");
    });

    it.each<[string, Parameters<typeof goOn>[2]]>([
        ["taken as written, as a backend from before this signs it where no client vouches for it", { asWritten: true }],
        ["with the word of the backend", { asWritten: true, holdToAsking: true }],
        ["typed in the window of this computer", { typed: true }],
    ])("stays here however it comes: %s", async (_name, options) => {
        const rig = await stopped(key());
        const before = rig.sent.length;

        goOn(rig.session, "u2", options);
        await settle();

        expect(rig.sent).toHaveLength(before);
        expect(rig.ended[1]).toMatchObject({ originRefusal: "agent_mode", turnId: "u2" });
    });

    it("stays here in a session that was loaded, which the backend alone can tell, and so does the prompt itself when it is run again", async () => {
        const rig = await opened({ ...asking, open: { configOptions: [modeOption(CLAUDE, "acceptEdits")] }, resume: "saved" });

        goOn(rig.session, "u1", { asWritten: true, holdToAsking: true });
        await settle();
        goOn(rig.session, "u2", { asWritten: true, holdToAsking: true }, "Fix the build");
        await settle();

        expect(rig.prompts()).toBe(0);
        expect(rig.sent.map(({ method }) => method)).not.toContain("session/resume");
        expect(rig.ended).toMatchObject([{ originRefusal: "agent_mode" }, { originRefusal: "agent_mode" }]);
    });

    it("stays from an agent of which nobody knows in which mode it asks, and says what the person can do", async () => {
        const rig = await opened({ agent: "gemini-cli", open: {} });

        goOn(rig.session, "u1", { holdToAsking: true });
        await settle();

        expect(rig.prompts()).toBe(0);
        expect(rig.ended[0]?.error).toContain("Write what it is to do instead.");
    });

    it.each(kinds)("is stopped again when the agent leaves the mode, however often the person goes on: %s", async (_name, prompt) => {
        const rig = await stopped(prompt);

        const goOnAndLeave = async (turn: number): Promise<void> => {
            rig.say(back);
            await settle();
            goOn(rig.session, `u${String(turn)}`);
            await expect.poll(rig.prompts).toBe(turn);
            rig.say(leave);
            await expect.poll(() => rig.ended.length).toBe(turn);
            expect(rig.ended[turn - 1]).toMatchObject({ originRefusal: "agent_mode_left", reason: "failed" });
            expect(rig.ended[turn - 1]?.error).toContain("while it worked on a message nobody typed");
        };

        await goOnAndLeave(2);
        await goOnAndLeave(3);
    });

    it("takes a mode the person chose before it for no word on it, and one they choose while it is worked on for theirs", async () => {
        const rig = await opened(asking);

        send(rig.session, "u1", key());
        await settle();
        await rig.session.pickMode("acceptEdits");
        rig.finish();
        await expect.poll(() => rig.ended.length).toBe(1);
        goOn(rig.session, "u2");
        await settle();
        expect(rig.ended[1]).toMatchObject({ originRefusal: "agent_mode", turnId: "u2" });

        await rig.session.pickMode("default");
        goOn(rig.session, "u3");
        await expect.poll(rig.prompts).toBe(2);
        rig.say(leave);
        await expect.poll(() => rig.ended.length).toBe(3);
        expect(rig.ended[2]).toMatchObject({ originRefusal: "agent_mode_left", turnId: "u3" });

        rig.say(back);
        await settle();
        goOn(rig.session, "u4");
        await expect.poll(rig.prompts).toBe(3);
        await rig.session.pickMode("acceptEdits");
        await settle();
        expect(rig.ended).toHaveLength(3);
    });

    it("holds after a turn the agent began itself, and that one is no work of the key's to count or to stop", async () => {
        const rig = await opened({ ...asking, hold: false });
        const act = (toolCallId: string) => rig.say({ kind: "execute", sessionUpdate: "tool_call", status: "in_progress", title: "ls", toolCallId });

        send(rig.session, "u1", key());
        await settle();
        act("c1");
        await settle();
        goOn(rig.session, "u2");
        await expect.poll(rig.prompts).toBe(2);
        await settle();
        act("c2");
        await settle();

        expect(rig.session.originOwnTurns("api_key")).toStrictEqual([]);
        rig.say(leave);
        await expect.poll(() => rig.ended.at(-1)?.originRefusal).toBe("agent_mode_left");
    });

    it("is judged when its turn comes, behind a turn that runs", async () => {
        const rig = await opened(asking);

        send(rig.session, "u1", key());
        await settle();
        goOn(rig.session, "u2");
        rig.say(leave);
        await expect.poll(() => rig.ended.length).toBe(2);

        expect(rig.prompts()).toBe(1);
        expect(rig.ended).toMatchObject([{ originRefusal: "agent_mode_left", turnId: "u1" }, { originRefusal: "agent_mode", turnId: "u2" }]);
    });

    it("is not stopped for a request nobody answered in time, as a run is: the person sent it", async () => {
        const rig = await opened({ ...asking, gate: { outcome: "expired" } });

        send(rig.session, "u1", key({ kind: "unattended", name: "Issues", source: "webhook" }));
        await settle();
        rig.finish();
        await expect.poll(() => rig.ended.length).toBe(1);
        goOn(rig.session, "u2");
        await expect.poll(rig.prompts).toBe(2);
        rig.asks(70, { kind: "edit", title: "Write", toolCallId: "c1" });
        await expect.poll(() => rig.answered.has(70)).toBe(true);
        await settle();

        expect(rig.ended).toHaveLength(1);
    });

    it.each([
        ["goes on with the person's own work in any mode", "u2", undefined],
        ["and with what they wrote since", "u3", key()],
    ])("%s", async (_name, last, first) => {
        const rig = await opened({ ...asking, hold: false });

        if (first !== undefined) {
            send(rig.session, "u1", first);
            await settle();
        }

        send(rig.session, "u2", undefined, "Now lint it");
        await settle();
        rig.say(leave);
        await settle();

        const before = rig.ended.length;

        goOn(rig.session, last);
        await expect.poll(() => rig.ended.length).toBe(before + 1);

        expect(rig.ended.at(-1)).toMatchObject({ originRefusal: undefined, reason: "end_turn" });
    });
});

describe("the mode the person picks in the window", () => {
    it.each([
        ["in the order they were chosen", [0, 1]],
        ["the later one first", [1, 0]],
    ])("is each of two they pick at once while a key's message runs, answered %s", async (_case, order) => {
        const rig = await opened({ agent: CLAUDE, hold: true, open: { configOptions: [modeOption(CLAUDE, "default")] }, set: () => undefined });
        const modes = ["acceptEdits", "auto"];

        send(rig.session, "u1", key());
        await settle();

        const picks = Promise.allSettled(modes.map(async (mode) => await rig.session.pickMode(mode)));

        await settle();

        const asked = rig.sent.filter(({ method }) => method === "session/set_config_option");

        for (const index of order) {
            rig.say({ currentModeId: modes[index], sessionUpdate: "current_mode_update" });
            rig.answer(asked[index]?.id, confirmed(CLAUDE, modes[index] ?? ""));
            // eslint-disable-next-line no-await-in-loop -- one answer after the other
            await settle();
        }

        await picks;
        expect(rig.ended).toStrictEqual([]);
        expect(rig.session.snapshot().status).toBe("busy");

        // A third mode is no choice of theirs.
        rig.say({ currentModeId: "bypassPermissions", sessionUpdate: "current_mode_update" });
        await settle();
        expect(rig.ended).toMatchObject([{ originRefusal: "agent_mode_left" }]);
    });

    it("is no choice of theirs when the agent refused it, though the agent goes there later", async () => {
        const refused = { error: { code: -32_602, message: "no" } };
        const rig = await opened({ agent: CLAUDE, hold: true, open: { configOptions: [modeOption(CLAUDE, "default")] }, set: () => refused });

        send(rig.session, "u1", key());
        await settle();
        await expect(rig.session.pickMode("auto")).rejects.toThrow("did not accept");
        expect(rig.ended).toStrictEqual([]);

        rig.say({ currentModeId: "auto", sessionUpdate: "current_mode_update" });
        await settle();

        expect(rig.ended).toMatchObject([{ originRefusal: "agent_mode_left", turnId: "u1" }]);
    });

    it("counts as unknown when an older change is answered after a newer one", async () => {
        const rig = await opened({ agent: CLAUDE, open: { configOptions: [modeOption(CLAUDE, "auto")] }, set: () => undefined });
        const older = rig.session.pickMode("default");
        const isOlderRefused = expect(older).rejects.toThrow("did not apply");
        const newer = rig.session.pickMode("auto");

        await settle();

        const [first, second] = rig.sent.filter(({ method }) => method === "session/set_config_option");

        // The agent carried out the newer one, and only then says what came of the older.
        rig.answer(second?.id, confirmed(CLAUDE, "auto"));
        await newer;
        rig.answer(first?.id, confirmed(CLAUDE, "default"));
        await isOlderRefused;
        send(rig.session, "u1", key());
        await settle();

        expect(rig.prompts()).toBe(0);
        expect(rig.ended).toMatchObject([{ originRefusal: "agent_mode" }]);
    });

    it("is shown with the ones the agent offers, and lets a key's message through once it asks", async () => {
        const rig = await opened({ agent: CLAUDE, open: { configOptions: [modeOption(CLAUDE, "auto")] } });

        expect(rig.session.snapshot().mode).toMatchObject({ current: "auto", optionId: "mode" });
        send(rig.session, "u1", key());
        await settle();
        expect(rig.prompts()).toBe(0);

        await rig.session.pickMode("default");
        expect(rig.session.snapshot().mode).toMatchObject({ current: "default" });
        send(rig.session, "u2", key());
        await settle();
        expect(rig.prompts()).toBe(1);
    });

    it("takes only what the agent offers, and nothing for an agent without modes", async () => {
        const rig = await opened({ agent: CLAUDE, open: { configOptions: [modeOption(CLAUDE, "auto")] } });

        await expect(rig.session.pickMode("root")).rejects.toThrow("does not offer that choice");

        const none = await opened({ agent: CLAUDE, open: {} });

        expect(none.session.snapshot().mode).toBeUndefined();
        await expect(none.session.pickMode("default")).rejects.toThrow("offers no modes");
    });
});

describe("a chat a key began", () => {
    const isOriginChat = () => true;

    it.each([
        [CLAUDE, "auto", "default"],
        [CODEX, "agent", "read-only"],
        // Said already, and set all the same: only then are its questions the person's to answer.
        [CODEX, "read-only", "read-only"],
    ])(
        "is put in the mode in which %s asks as it opens, for this session alone",
        async (agent, normal, asks) => {
            const rig = await opened({ agent, isOriginChat, open: { configOptions: [modeOption(agent, normal)] } });

            send(rig.session, "u1", untyped(agent));
            await settle();

            // One change, of this session's own mode, before the prompt: nothing is written anywhere else, by this app or through the agent.
            expect(rig.sent.slice(2)).toMatchObject([
                ...agent === CODEX ? [{ method: "session/set_title" }] : [],
                { method: "session/set_config_option", params: { configId: "mode", sessionId: "native", value: asks } },
                // Claude Code is told how to take the prompt (`as-written.ts`).
                ...agent === CLAUDE ? [{ method: "session/resume" }] : [],
                { method: "session/prompt" },
            ]);

            // The next one opens as the person has it.
            const next = await opened({ agent, isOriginChat: () => false, open: { configOptions: [modeOption(agent, normal)] }, searchOff: false });

            send(next.session, "u2");
            await settle();
            expect(next.sent.map(({ method }) => method)).toStrictEqual(["initialize", "session/new", "session/prompt"]);
        },
    );

    // codex-acp writes in this order: the change it makes, then the answer.
    it("is in the mode it was given also when the agent tells of the change before it answers", async () => {
        const tells = (value: string): Frame => {
            return {
                before: { method: "session/update", params: { sessionId: "native", update: { configOptions: [modeOption(CODEX, value)], sessionUpdate: "config_option_update" } } },
                result: { configOptions: [modeOption(CODEX, value)] },
            };
        };
        const rig = await opened({ agent: CODEX, isOriginChat, open: { configOptions: [modeOption(CODEX, "agent")] }, set: tells });

        send(rig.session, "u1", untyped(CODEX));
        await settle();
        expect(rig.prompts()).toBe(1);

        // The person's first pick in a chat of their own counts the same.
        const own = await opened({ agent: CODEX, open: { configOptions: [modeOption(CODEX, "agent")] }, set: tells });

        await own.session.pickMode("read-only");
        expect(own.session.snapshot().mode).not.toHaveProperty("needsChoice");
        send(own.session, "u1", untyped(CODEX));
        await settle();
        expect(own.prompts()).toBe(1);
    });

    it("gets no message when the agent told of another mode before it answered with the one it was asked for", async () => {
        const rig = await opened({
            agent: CODEX,
            isOriginChat,
            open: { configOptions: [modeOption(CODEX, "agent")] },
            set: (value) => {
                return {
                    before: { method: "session/update", params: { sessionId: "native", update: { configOptions: [modeOption(CODEX, "workspace-write")], sessionUpdate: "config_option_update" } } },
                    result: { configOptions: [modeOption(CODEX, value)] },
                };
            },
        });

        send(rig.session, "u1", untyped(CODEX));
        await settle();
        expect(rig.prompts()).toBe(0);
    });

    it("is put in it again each time its session is loaded, for a typed message too, and the computer is asked by the agent's own id", async () => {
        const asked = vi.fn(isOriginChat);
        const rig = await opened({ agent: CLAUDE, isOriginChat: asked, open: { configOptions: [modeOption(CLAUDE, "auto")] }, resume: "saved" });

        send(rig.session, "u1");
        await settle();

        expect(asked).toHaveBeenCalledExactlyOnceWith("saved", { from: "saved", isFork: false });
        expect(rig.sent.map(({ method }) => method)).toStrictEqual(["initialize", "session/load", "session/set_config_option", "session/prompt"]);
    });

    it.each<[string, (value: string) => Frame]>([
        ["refuses the change", () => { return { error: { code: -32_602, message: "no" } }; }],
        ["says it is in another mode", () => { return { result: { configOptions: [modeOption(CLAUDE, "auto")] } }; }],
    ])("opens, and gets no message of a key's, when the agent %s", async (_case, set) => {
        const rig = await opened({ agent: CLAUDE, isOriginChat, open: { configOptions: [modeOption(CLAUDE, "auto")] }, set });

        send(rig.session, "u1", key());
        await settle();

        expect(rig.prompts()).toBe(0);
        expect(rig.ended).toMatchObject([{ originRefusal: "agent_mode" }]);
    });

    it("gets no message when the agent leaves the mode right after it confirmed it", async () => {
        const rig = await opened({
            agent: CLAUDE,
            isOriginChat,
            open: { configOptions: [modeOption(CLAUDE, "auto")] },
            set: (value) => {
                return {
                    after: { method: "session/update", params: { sessionId: "native", update: { configOptions: [modeOption(CLAUDE, "auto")], sessionUpdate: "config_option_update" } } },
                    result: { configOptions: [modeOption(CLAUDE, value)] },
                };
            },
        });

        send(rig.session, "u1", key());
        await settle();

        expect(rig.prompts()).toBe(0);
    });

    it("keeps the mode the person chose since, and refuses a key's message in one that does not ask", async () => {
        const rig = await opened({ agent: CLAUDE, isOriginChat, open: { configOptions: [modeOption(CLAUDE, "auto")] } });

        send(rig.session, "u1", key());
        await settle();
        await rig.session.pickMode("auto");
        send(rig.session, "u2", key());
        await settle();

        expect(rig.sent.filter(({ method }) => method === "session/set_config_option")).toHaveLength(2);
        expect(rig.prompts()).toBe(1);
        expect(rig.ended.at(-1)).toMatchObject({ originRefusal: "agent_mode", turnId: "u2" });
    });
});

describe("the rules of a run nobody is there for", () => {
    const asking = { agent: CLAUDE, hold: true, open: { configOptions: [modeOption(CLAUDE, "default")] } };
    const CHANGE = { path: "src/a.txt" };
    const YES = { change: CHANGE, optionId: "allow-once" };
    const COUNTS = { changed: 1, placesLeft: 9, placesTaken: 1, runLater: 0 };
    const call = (toolCallId: string, more: Frame = {}): Frame => {
        return { kind: "edit", sessionUpdate: "tool_call", status: "pending", title: "Write", toolCallId, ...more };
    };
    const childOf = (parent: string): Frame => {
        return { _meta: { claudeCode: { parentToolUseId: parent, toolName: "Write" } } };
    };

    /** A wait the test ends. */
    const held = <Value>(): { done: (value: Value) => void; wait: Promise<Value> } => {
        let done: (value: Value) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
        const wait = new Promise<Value>((resolve) => {
            done = resolve;
        });

        return { done, wait };
    };

    const rulesOf = (allows: RunRules["allows"] = async () => YES) => {
        return { allows: vi.fn(allows), counts: vi.fn(() => COUNTS), end: vi.fn(), prepare: vi.fn(async (_folder: string) => {}), stands: vi.fn(() => true) };
    };
    const run = (rules: RunRules | undefined, more: Partial<OriginPrompt> = {}): OriginPrompt => key({ kind: "unattended", rules, source: "schedule", ...more });

    it("answer a request of its turn: the person is not asked, the chat hears that much and no path, and the window names the file", async () => {
        const rig = await opened(asking);
        const rules = rulesOf();
        const leaves = vi.fn(() => undefined);

        send(rig.session, "u1", run(rules, { leaves }));
        await settle();
        expect(rules.prepare).toHaveBeenCalledExactlyOnceWith("/work");
        expect(rules.prepare.mock.invocationCallOrder[0]).toBeLessThan(leaves.mock.invocationCallOrder[0] ?? 0);
        expect(leaves).toHaveBeenCalledWith("native", { agentKey: "a", agentName: CLAUDE, folder: "/work", isFirst: true });

        rig.say(call("c1"));
        rig.asks(91, { rawInput: { file_path: "/work/src/a.txt" }, toolCallId: "c1" });
        await expect.poll(() => rig.answered.get(91)).toEqual({ outcome: { optionId: "allow-once", outcome: "selected" } });

        // As the agent sent it: nothing it said earlier is filled in.
        expect(rules.allows).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ toolCall: { rawInput: { file_path: "/work/src/a.txt" }, toolCallId: "c1" } }));
        expect(rig.asked).toEqual([]);
        expect(rig.heard).toEqual(["ruled"]);
        expect(rig.session.snapshot().turns[0]?.allowed).toEqual([CHANGE]);
    });

    it("leave what they do not answer to the person", async () => {
        const rig = await opened(asking);

        send(rig.session, "u1", run(rulesOf(async () => undefined)));
        await settle();
        rig.say(call("c1"));
        rig.asks(91, { toolCallId: "c1" });
        await expect.poll(() => rig.answered.get(91)).toEqual({ outcome: { outcome: "cancelled" } });

        expect(rig.asked).toHaveLength(1);
        expect(rig.heard).toEqual(["requested", "cancelled"]);
        expect(rig.session.snapshot().turns[0]).not.toHaveProperty("allowed");
    });

    it("are asked about a sub-agent's request only when the call that started it began in the turn", async () => {
        const rig = await opened(asking);
        const rules = rulesOf();

        send(rig.session, "u1", run(rules));
        await settle();
        rig.say(call("spawn", { kind: "think", title: "Task" }));
        rig.asks(91, { ...childOf("spawn"), toolCallId: "inner" });
        await expect.poll(() => rig.answered.has(91)).toBe(true);
        expect(rules.allows).toHaveBeenCalledOnce();

        // One nobody has heard of, a call that was never told of, and a request that names none.
        rig.asks(92, { ...childOf("elsewhere"), toolCallId: "inner2" });
        rig.asks(93, { toolCallId: "untold" });
        rig.asks(94, {});
        await expect.poll(() => rig.answered.size).toBe(4);
        expect(rules.allows).toHaveBeenCalledOnce();
        expect(rig.asked).toHaveLength(3);
    });

    /** Opens a session in which `before` happened, and sends a run's message that comes behind it. */
    const runAfter = async (before: (rig: Awaited<ReturnType<typeof opened>>) => Promise<void>, more: Partial<Parameters<typeof open>[0]> = {}) => {
        const rig = await opened({ ...asking, ...more });
        const rules = rulesOf();
        const leaves = vi.fn(() => undefined);

        await before(rig);
        send(rig.session, "run", run(rules, { leaves }));
        await settle();

        return { leaves, rig, rules };
    };

    /** What is left at work of an earlier turn: a call announced now, and a request that does not say what started it. */
    const asksUnstamped = async (rig: Awaited<ReturnType<typeof opened>>): Promise<void> => {
        rig.say(call("late"));
        rig.asks(91, { toolCallId: "late" });
        await expect.poll(() => rig.asked).toHaveLength(1);
    };

    const nothing = async (): Promise<void> => {};
    const aTurn = (prompt?: OriginPrompt) => async (rig: Awaited<ReturnType<typeof opened>>): Promise<void> => {
        send(rig.session, "before", prompt);
        await settle();
        rig.finish();
        await settle();
    };

    it.each([
        ["a turn the person typed", aTurn(), {}],
        ["a key's", aTurn(key()), {}],
        ["another run's", aTurn(key({ kind: "unattended", source: "schedule" })), {}],
        ["a session that was loaded", nothing, { resume: "saved-1" }],
        ["a session that was forked", nothing, { fork: "saved-1" }],
    ])("answer nothing after %s, and the core is told that it is not the first", async (_what, before, more) => {
        const { leaves, rig, rules } = await runAfter(before, more);

        expect(leaves).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ isFirst: false }));
        expect(rules.prepare).not.toHaveBeenCalled();
        await asksUnstamped(rig);
        expect(rules.allows).not.toHaveBeenCalled();
    });

    it("answer nothing in a chat that is handed over: it was there before", async () => {
        const rig = await opened(asking);
        const rules = rulesOf();

        rig.session.send("do it", { handoff: "what was said", origin: run(rules), turnId: "run" });
        await settle();
        await asksUnstamped(rig);
        expect(rules.allows).not.toHaveBeenCalled();
    });

    it("are counted at the end of the turn, and the session says what became of the run", async () => {
        const rig = await opened({ ...asking, hold: false });

        send(rig.session, "run", run(rulesOf()));
        await settle();
        expect(rig.ended).toEqual([expect.objectContaining({ reason: "end_turn", run: COUNTS, turnId: "run" })]);
        await expect.poll(() => rig.onRun.mock.calls).toEqual([["begins"], ["rests"]]);

        // What the person sends next is no run, and the chat is theirs from there on.
        send(rig.session, "typed", undefined);
        await settle();
        expect(rig.ended.at(-1)?.run).toBeUndefined();
        expect(rig.onRun.mock.calls).toEqual([["begins"], ["rests"], ["taken"]]);
    });

    it("leave the chat to whoever writes while the run is at work, also a key", async () => {
        const rig = await opened(asking);

        send(rig.session, "run", run(rulesOf()));
        await settle();
        send(rig.session, "queued", key());
        expect(rig.onRun.mock.calls).toEqual([["begins"], ["taken"]]);
    });

    it("say of a run whose agent went away under it that it is at rest", async () => {
        const rig = await opened(asking);

        send(rig.session, "run", run(rulesOf()));
        await settle();
        await rig.session.close();
        expect(rig.onRun.mock.calls).toEqual([["begins"], ["rests"]]);
    });

    it("leave an agent that is quiet since it was last heard of, and none that has something to do or that somebody wrote to", async () => {
        const rig = await opened(asking);
        const since = (): number | undefined => rig.session.quietRunSince();

        expect(since()).toBeUndefined();
        send(rig.session, "run", run(rulesOf()));
        await settle();
        expect(since()).toBeUndefined();
        rig.finish();
        await expect.poll(since).toBeTypeOf("number");

        const first = since() ?? 0;

        await settle();
        rig.say({ sessionUpdate: "usage_update", size: 100, used: 1 });
        await expect.poll(() => (since() ?? 0) > first).toBe(true);

        send(rig.session, "typed", undefined);
        await settle();
        rig.finish();
        await settle();
        expect(rig.session.summary().status).toBe("idle");
        expect(since()).toBeUndefined();
    });

    it("say nothing of a run whose prompt never left", async () => {
        const rig = await opened(asking);

        send(rig.session, "run", run(rulesOf(), { refusal: () => "unattended_off" }));
        await settle();
        expect(rig.prompts()).toBe(0);
        expect(rig.onRun).not.toHaveBeenCalled();
    });

    it("end with a request nobody answered in time: the run is stopped with that reason, and the chat goes on", async () => {
        const rig = await opened({ ...asking, gate: { outcome: "expired" } });

        send(rig.session, "run", run(rulesOf(async () => undefined)));
        await settle();
        rig.say(call("c1"));
        rig.asks(91, { toolCallId: "c1" });
        // The agent hears what its protocol knows.
        await expect.poll(() => rig.answered.get(91)).toEqual({ outcome: { outcome: "cancelled" } });
        await expect
            .poll(() => rig.ended)
            .toEqual([
                expect.objectContaining({
                    error: expect.stringContaining("nobody answered for 30 minutes"),
                    originRefusal: "unattended_unanswered",
                    reason: "failed",
                }),
            ]);
        expect(rig.sent.filter(({ method }) => method === "session/cancel")).toHaveLength(1);

        send(rig.session, "typed", undefined);
        await expect.poll(() => rig.prompts()).toBe(2);
    });

    it("end with a form nobody filled in, too", async () => {
        const rig = await opened({ ...asking, questions: { ask: async () => ({ answers: [], outcome: "expired" } as never), cancel: () => false, cancelSession: () => {} } });

        send(rig.session, "run", run(rulesOf()));
        await settle();
        rig.elicits(90);
        await expect.poll(() => rig.answered.get(90)).toEqual({ action: "cancel" });
        await expect.poll(() => rig.ended).toEqual([expect.objectContaining({ originRefusal: "unattended_unanswered", reason: "failed", turnId: "run" })]);
    });

    it.each<[string, OriginPrompt | undefined]>([
        ["the person typed", undefined],
        ["an API key sent", key()],
    ])("a request that ran out of time stops no turn that %s", async (_name, origin) => {
        const rig = await opened({ ...asking, gate: { outcome: "expired" } });

        send(rig.session, "t1", origin);
        await settle();
        rig.say(call("c1"));
        rig.asks(91, { toolCallId: "c1" });
        await expect.poll(() => rig.answered.get(91)).toEqual({ outcome: { outcome: "cancelled" } });
        await settle();
        expect(rig.ended).toEqual([]);
    });

    it("answer nothing for a call from before the prompt left, though its turn had begun", async () => {
        const rig = await opened(asking);
        const ready = held<undefined>();
        const rules = { ...rulesOf(), prepare: async () => await ready.wait };

        send(rig.session, "run", run(rules));
        await settle();
        rig.say(call("early"));
        rig.asks(90, { toolCallId: "early" });
        await expect.poll(() => rig.asked).toHaveLength(1);

        ready.done(undefined);
        await settle();
        expect(rig.prompts()).toBe(1);
        // Asked again now that it left, and about one that began since.
        rig.asks(91, { toolCallId: "early" });
        await expect.poll(() => rig.asked).toHaveLength(2);
        expect(rules.allows).not.toHaveBeenCalled();
        rig.say(call("since"));
        rig.asks(92, { toolCallId: "since" });
        await expect.poll(() => rig.answered.get(92)).toEqual({ outcome: { optionId: "allow-once", outcome: "selected" } });
        expect(rules.allows).toHaveBeenCalledOnce();
    });

    it("answer nothing in the turn the agent goes on with by itself after a run", async () => {
        const rig = await opened(asking);
        const rules = rulesOf();

        send(rig.session, "u1", run(rules));
        await settle();
        rig.finish();
        await settle();
        expect(rules.end).toHaveBeenCalledOnce();
        await asksUnstamped(rig);
        expect(rules.allows).not.toHaveBeenCalled();
    });

    it("end as the agent answers the prompt, before the turn is over", async () => {
        const rig = await opened(asking);
        const looked = held<ProjectStanding>();
        const project = vi.fn(async (): Promise<ProjectStanding> => "same");
        const rules = rulesOf();

        send(rig.session, "u1", run(rules, { project }));
        await settle();
        // The look at the project after the answer holds the turn open.
        project.mockImplementation(async () => await looked.wait);
        rig.finish();
        await settle();
        expect(rig.ended).toEqual([]);
        expect(rules.end).toHaveBeenCalledOnce();
        await asksUnstamped(rig);
        expect(rules.allows).not.toHaveBeenCalled();
        looked.done("same");
        await expect.poll(() => rig.ended).toHaveLength(1);
    });

    it("leave a request to the person when a setting took the yes back while it was on its way", async () => {
        const rig = await opened(asking);
        const rules = rulesOf();

        rules.stands.mockReturnValue(false);
        send(rig.session, "u1", run(rules));
        await settle();
        rig.say(call("c1"));
        rig.asks(91, { toolCallId: "c1" });
        await expect.poll(() => rig.asked).toHaveLength(1);
        expect(rules.stands.mock.invocationCallOrder[0]).toBeGreaterThan(rules.allows.mock.invocationCallOrder[0] ?? 0);
        expect(rig.session.snapshot().turns[0]).not.toHaveProperty("allowed");
    });

    it("leave a request to the person when they ended while it was judged", async () => {
        const rig = await opened(asking);
        const answer = held<AllowedRequest | undefined>();
        const project = vi.fn(async (): Promise<ProjectStanding> => "same");
        const rules = rulesOf(async () => await answer.wait);

        send(rig.session, "u1", run(rules, { project }));
        await settle();
        rig.say(call("c1"));
        rig.asks(91, { toolCallId: "c1" });
        await expect.poll(() => rules.allows.mock.calls.length).toBe(1);
        // The agent answers the prompt meanwhile, and the turn is still looked after.
        project.mockImplementation(async () => await new Promise(() => {}));
        rig.finish();
        await settle();
        answer.done(YES);
        await expect.poll(() => rig.asked).toHaveLength(1);
        expect(rig.session.snapshot().turns[0]).not.toHaveProperty("allowed");
    });

    it.each([
        ["answered", 1],
        ["declined", 0],
    ] as const)("end when the person fills in a form of the agent's (%s)", async (outcome, ends) => {
        const answers = outcome === "answered" ? [{ fieldId: "f0", value: "this" }] : [];
        const rig = await opened({ ...asking, questions: { ask: async () => ({ answers, outcome } as never), cancel: () => false, cancelSession: () => {} } });
        const rules = rulesOf();

        send(rig.session, "u1", run(rules));
        await settle();
        rig.elicits(90);
        await expect.poll(() => rig.answered.has(90)).toBe(true);
        expect(rules.end).toHaveBeenCalledTimes(ends);
    });

    it("allow nothing any more once the turn was stopped while they were asked", async () => {
        const rig = await opened(asking);
        const answer = held<AllowedRequest | undefined>();
        const rules = rulesOf(async () => await answer.wait);

        send(rig.session, "u1", run(rules));
        await settle();
        rig.say(call("c1"));
        rig.asks(91, { toolCallId: "c1" });
        await expect.poll(() => rules.allows.mock.calls.length).toBe(1);
        rig.session.cancelTurn("u1");
        answer.done(YES);

        await expect.poll(() => rig.answered.get(91)).toEqual({ outcome: { outcome: "cancelled" } });
        expect(rig.heard).toEqual([]);
        expect(rig.asked).toEqual([]);
    });
});

describe("a message nobody typed to Codex", () => {
    const ASKS = { configOptions: [modeOption(CODEX, "read-only")] };
    const start = async (options: { before?: Frame[]; fork?: string; resume?: string; searchOff?: boolean | "unnamed" } = {}) =>
        await opened({ agent: CODEX, isOriginChat: () => true, open: ASKS, ...options });
    const named = (rig: Awaited<ReturnType<typeof start>>): unknown[] => rig.sent.filter(({ method }) => method === "session/set_title").map(({ params }) => params.title);

    it("goes where web search is off and the session has a name, given before the agent hears anything", async () => {
        const rig = await start();

        send(rig.session, "u1", untyped(CODEX));
        await settle();

        expect(named(rig)).toEqual(["Neore chat"]);
        expect(rig.sent.findIndex(({ method }) => method === "session/set_title")).toBeLessThan(rig.sent.findIndex(({ method }) => method === "session/prompt"));
        expect(rig.prompts()).toBe(1);
    });

    it("keeps the name a loaded or forked session says it has", async () => {
        for (const saved of [{ resume: "saved" }, { fork: "saved" }]) {
            // eslint-disable-next-line no-await-in-loop -- one session after the other
            const rig = await start({ ...saved, before: [{ sessionUpdate: "session_info_update", title: "Mine" }] });

            expect(named(rig)).toEqual(["Mine"]);
        }
    });

    it.each([
        ["the process may search the web", false],
        ["the agent did not name the session", "unnamed"],
    ] as const)("stays where %s, and one the person typed goes", async (_why, searchOff) => {
        const rig = await start({ searchOff });

        send(rig.session, "u1", untyped(CODEX));
        await settle();

        expect(rig.ended).toMatchObject([{ error: expect.stringContaining("could search the web"), neverSent: true, originRefusal: "web_search_on" }]);
        expect(rig.prompts()).toBe(0);

        send(rig.session, "u2");
        await settle();
        expect(rig.prompts()).toBe(1);
    });

    it("is never an API key's, in no mode and with search off, and then the core hears of nothing", async () => {
        const leaves = vi.fn();
        const rig = await start();

        send(rig.session, "u1", key({ leaves }));
        await settle();

        expect(rig.ended).toMatchObject([{ error: expect.stringContaining("takes no message from an API key"), neverSent: true, originRefusal: "key_codex_refused" }]);
        expect(rig.prompts()).toBe(0);
        expect(leaves).not.toHaveBeenCalled();

        // The person's own message goes as before, and so does a run's.
        send(rig.session, "u2");
        await settle();
        send(rig.session, "u3", untyped(CODEX));
        await settle();
        expect(rig.prompts()).toBe(2);
    });

    it("gets no prompt of the person's that brings a key's words, also where web search is off, and takes their own", async () => {
        const rig = await start();

        rig.session.send("Fix it", { keyWords: true, origin: undefined, turnId: "u1" });
        await settle();

        expect(rig.ended).toMatchObject([{ error: expect.stringContaining("takes nothing an API key wrote"), neverSent: true, originRefusal: "key_codex_refused" }]);
        expect(rig.prompts()).toBe(0);

        send(rig.session, "u2");
        await settle();
        expect(rig.prompts()).toBe(1);
    });

    it("is the only agent a key's words are kept from: another takes the person's prompt that brings them", async () => {
        const rig = await opened({ agent: "claude-code", isOriginChat: () => true, open: ASKS });

        rig.session.send("Fix it", { keyWords: true, origin: undefined, turnId: "u1" });
        await settle();

        expect(rig.prompts()).toBe(1);
    });

    it("holds what goes on with such work to web search off too, and takes the person's own words", async () => {
        const rig = await start({ searchOff: false });

        rig.session.send("Continue where you left off.", { holdToAsking: true, origin: undefined, turnId: "u1" });
        await settle();

        expect(rig.ended).toMatchObject([{ error: expect.stringContaining("could search the web"), neverSent: true, originRefusal: "web_search_on" }]);
        expect(rig.prompts()).toBe(0);

        send(rig.session, "u2");
        await settle();
        expect(rig.prompts()).toBe(1);
    });

    it("names no session of another agent, and none the person started", async () => {
        const claude = await opened({ agent: CLAUDE, isOriginChat: () => true, open: { configOptions: [modeOption(CLAUDE, "default")] } });
        const typed = await start({ searchOff: false });

        expect(named(claude)).toEqual([]);
        expect(named(typed)).toEqual([]);
        send(claude.session, "u1", key());
        await settle();
        expect(claude.prompts()).toBe(1);
    });
});
