/** What a run is refused for before anything is written, and the inputs it is written with. */
import { describe, expect, it, vi } from "vitest";

import { internal } from "../_generated/internal";
import type { RunGraph } from "./graph";
import { launchRun } from "./launch";

const node = (id: string, type: string, data: Record<string, unknown> = {}) => {
    return { data, id, position: { x: 0, y: 0 }, type };
};

const SCHEMA = { properties: { count: { type: "number" }, topic: { type: "string" } }, required: ["topic"], type: "object" };

const launch = async (
    graph: RunGraph | null,
    options: { coerceInputs?: boolean; inputs?: Record<string, unknown>; isAnonymous?: boolean; paused?: boolean } = {},
) => {
    const started = vi.fn(async (_reference: unknown, _args: Record<string, unknown>) => "run-1");
    const runQuery = async (reference: unknown) => {
        if (reference === internal.chat.pause_scope.pauseScopeForSend) {
            return { ownThread: true, ...(options.paused && { scope: "all" }) };
        }

        return reference === internal.workflow.launch.getGraphForRun ? graph : null;
    };
    const outcome = await launchRun({ runMutation: started, runQuery } as never, {
        account: { isAdmin: false, isAnonymous: options.isAnonymous ?? false, plan: null },
        coerceInputs: options.coerceInputs,
        inputs: options.inputs,
        origin: "manual",
        projectId: "project-1" as never,
        userId: "user-a",
    }).catch((error: unknown) => (error as Error).message);

    return { outcome, written: started.mock.calls[0]?.[1] };
};

const withInput = { edges: [], nodes: [node("in", "input", { schema: SCHEMA })] };

describe(launchRun, () => {
    it("leaves the canvas's notes and groups out of the run", async () => {
        const { written } = await launch({
            edges: [{ id: "e", source: "note", target: "a" }],
            nodes: [node("note", "comment"), node("box", "group"), node("a", "text")],
        });

        expect(written?.["graph"]).toStrictEqual({ edges: [], nodes: [node("a", "text")] });
    });

    it.each<[string, RunGraph | null, Parameters<typeof launch>[1], string]>([
        ["a workflow that is not the person's", null, {}, "Workflow not found"],
        ["a paused account", withInput, { paused: true }, "paused"],
        ["an empty workflow", { edges: [], nodes: [node("note", "comment")] }, {}, "no steps"],
        ["a step type it does not know", { edges: [], nodes: [node("a", "constructor")] }, {}, "Unknown step type"],
        ["a wait of more than 30 days", { edges: [], nodes: [node("a", "wait", { mode: "until", until: "2999-01-01T00:00:00Z" })] }, {}, "more than 30 days"],
        [
            "a loop",
            {
                edges: [
                    { id: "1", source: "a", target: "b" },
                    { id: "2", source: "b", target: "a" },
                ],
                nodes: [node("a", "text"), node("b", "text")],
            },
            {},
            "loop",
        ],
        ["two input steps", { edges: [], nodes: [node("a", "input"), node("b", "input")] }, {}, "only one input step"],
        ["a guest's paid image", { edges: [], nodes: [node("a", "image", { mode: "generate", prompt: "p" })] }, { isAnonymous: true }, "Create an account"],
        ["a missing input", withInput, {}, "topic: is required"],
        ["an input of another type", withInput, { inputs: { count: "2", topic: "a" } }, "count: must be a number"],
        ["an input nobody asked for", withInput, { inputs: { topic: "a", typo: 1 } }, "typo: is not a known field"],
        ["inputs for a workflow that takes none", { edges: [], nodes: [node("a", "text")] }, { inputs: { a: 1 } }, "a: is not a known field"],
    ])("refuses %s, and writes nothing", async (_case, graph, options, message) => {
        const { outcome, written } = await launch(graph, options);

        expect(String(outcome).toLowerCase()).toContain(message.toLowerCase());
        expect(written).toBeUndefined();
    });

    it("writes the inputs as their types, and as variables for the text templates", async () => {
        const { written } = await launch(withInput, { coerceInputs: true, inputs: { count: "2", topic: "tides" } });

        expect(written).toMatchObject({ inputs: { count: 2, topic: "tides" }, variables: { count: "2", topic: "tides" } });
    });
});
