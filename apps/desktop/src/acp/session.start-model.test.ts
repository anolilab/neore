/** The model a chat was started for: the session is on it before it takes a prompt, or it does not open and says why. */
import { createInterface } from "node:readline";

import { describe, expect, it, vi } from "vitest";

import type { SessionStatePatch } from "./host-events";
import { AgentSession } from "./session";
import type { StartModel } from "./start-model";
import { stubProcess } from "./testing/stub-process";

const CHOICES = [{ name: "Fast", value: "fast" }, { name: "Deep", value: "deep" }];
const MODEL = { category: "Model", currentValue: "fast", id: "model", name: "Model", options: CHOICES, type: "select" };
const DEEP: StartModel = { optionId: "model", valueId: "deep" };

/** `reply`: what the agent answers when it is asked for the model; without it, that it is on it. */
const starting = (startModel: StartModel | undefined, { reply, resumeSessionId, ...opens }: { configOptions?: object[]; modes?: object; reply?: object; resumeSessionId?: string } = {}) => {
    const { child } = stubProcess();
    const methods: string[] = [];
    const sessionOpened = vi.fn();
    const states: SessionStatePatch[] = [];
    const say = (frame: object) => child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
    const answers: Record<string, object> = {
        initialize: { result: { agentCapabilities: { loadSession: true }, protocolVersion: 1 } },
        "session/load": { result: { configOptions: [MODEL], ...opens } },
        "session/new": { result: { configOptions: [MODEL], sessionId: "fresh", ...opens } },
        "session/prompt": { result: { stopReason: "end_turn" } },
        "session/set_config_option": reply ?? { result: { configOptions: [{ ...MODEL, currentValue: "deep" }] } },
    };

    createInterface({ input: child.stdin }).on("line", (line) => {
        const { id, method } = JSON.parse(line) as { id: number; method: string };

        methods.push(method);
        say({ id, ...answers[method] });
    });

    const session = new AgentSession({
        agentKey: "example",
        agentLabel: "Example",
        appVersion: "9.9.9",
        folder: "/work",
        gate: { ask: async () => { return { outcome: "cancelled" }; }, cancelRequest: () => false, cancelSession: () => {} },
        hostInfo: { agentKey: "example", agentLabel: "Example", folderId: "f1", folderLabel: "work" },
        observer: {
            permissionRequested: () => {},
            permissionResolved: () => {},
            sessionEnded: () => {},
            sessionOpened,
            sessionState: (_id, state) => {
                states.push(state);
            },
            text: () => {},
            thought: () => {},
            tool: () => {},
            turnEnded: () => {},
            turnStarted: () => {},
        },
        onChange: () => {},
        process: child,
        ...startModel !== undefined && { startModel },
        ...resumeSessionId !== undefined && { resumeSessionId },
    });

    return { methods, session, sessionOpened, states };
};

describe("a session started for a model", () => {
    it.each([["a new session", undefined, "session/new"], ["a saved session it loads", "saved", "session/load"]])(
        "takes it in %s before a prompt can leave, and is told of only on it",
        async (_name, resumeSessionId, opening) => {
            const { methods, session, states } = starting(DEEP, { ...resumeSessionId !== undefined && { resumeSessionId } });
            const start = session.start();

            // Typed at the computer while the session starts.
            expect(() => session.send("early")).toThrow("still starting");
            await start;
            session.send("fix it");
            await expect.poll(() => methods.length).toBe(4);

            expect(methods).toEqual(["initialize", opening, "session/set_config_option", "session/prompt"]);
            expect(states).toHaveLength(1);
            expect(states[0]?.configOptions?.[0]?.currentValue).toBe("deep");
        },
    );

    it("asks for nothing when the agent is on it already, nor when no model was chosen", async () => {
        const on = starting({ optionId: "model", valueId: "fast" });
        const without = starting(undefined);

        await Promise.all([on.session.start(), without.session.start()]);

        expect(on.methods).toEqual(["initialize", "session/new"]);
        expect(without.methods).toEqual(["initialize", "session/new"]);
    });

    const gone = "The agent does not offer the model this chat was started for. Nothing was sent to it.";
    const refused = "The agent did not take the model this chat was started for. Nothing was sent to it.";

    it.each<[string, string, StartModel, Parameters<typeof starting>[1]]>([
        ["does not list it any more", gone, { optionId: "model", valueId: "old" }, {}],
        ["offers no options", gone, DEEP, { configOptions: [] }],
        ["files that option under modes", gone, DEEP, { configOptions: [{ ...MODEL, category: "mode" }] }],
        ["files that option under nothing", gone, DEEP, { configOptions: [{ ...MODEL, category: undefined }] }],
        ["lists that option as a mode too", gone, DEEP, { modes: { availableModes: [{ id: "model", name: "Everything" }], currentModeId: "model" } }],
        ["refuses it", refused, DEEP, { reply: { error: { code: -32_000, message: "not in your plan: private words" } } }],
        ["answers that it is on another one", refused, DEEP, { reply: { result: { configOptions: [MODEL] } } }],
    ])("ends, and says why in the app's own words, when the agent %s", async (_name, words, model, agent) => {
        const { methods, session, sessionOpened, states } = starting(model, agent);

        await expect(session.start()).rejects.toMatchObject({ message: words });

        expect(methods).not.toContain("session/prompt");
        expect(session.summary().status).toBe("ended");
        expect(sessionOpened).not.toHaveBeenCalled();
        expect(states).toEqual([]);
    });
});
