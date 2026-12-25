/** A branch node sends the run down one branch; nodes only the other branches reach are skipped. */
import { describe, expect, it } from "vitest";

import { executionContextOf } from "./test-execution-context";
import type { WorkflowEdge, WorkflowNode } from "./core";
import { createBranchRouter, executeBranchNode, getExecutionOrder } from "./core";
import { type BranchPredicate, convertCondition, evaluatePredicate, UNSUPPORTED_CONDITION_MESSAGE } from "./predicates";

const node = (id: string, type = "text", data: Record<string, unknown> = {}): WorkflowNode => {
    return { data, id, position: { x: 0, y: 0 }, type };
};

const edge = (source: string, target: string, sourceHandle?: string): WorkflowEdge => {
    return { id: `${source}-${target}-${sourceHandle ?? ""}`, source, target, ...(sourceHandle && { sourceHandle }) };
};

const branchNode = (data: Record<string, unknown> = {}) =>
    node("check", "branch", {
        branches: [
            { id: "true", label: "True" },
            { id: "false", label: "False" },
        ],
        ...data,
    });

/** The graph start, check, then yes and yesOut on `output-0`, no and noOut on `output-1`. */
const fork = () => {
    const nodes = [node("start"), branchNode(), node("yes"), node("no"), node("yesOut", "output"), node("noOut", "output")];
    const edges = [edge("start", "check"), edge("check", "yes", "output-0"), edge("check", "no", "output-1"), edge("yes", "yesOut"), edge("no", "noOut")];

    return { edges, nodes };
};

/** What a run visits: the nodes in execution order, minus the ones the router skips, choosing as it goes. */
const visited = (graph: { edges: WorkflowEdge[]; nodes: WorkflowNode[] }, chosen: Record<string, string>): { ran: string[]; skipped: string[] } => {
    const router = createBranchRouter(graph);
    const ran: string[] = [];
    const skipped: string[] = [];

    for (const id of getExecutionOrder(graph.nodes, graph.edges)) {
        if (router.isSkipped(id)) {
            skipped.push(id);
            continue;
        }

        ran.push(id);

        if (chosen[id] !== undefined) {
            router.choose(id, chosen[id]);
        }
    }

    return { ran, skipped };
};

describe("the execution order", () => {
    it("lists every node whichever branch a branch node would choose, so routing is decided per node as it is reached", () => {
        const { edges, nodes } = fork();

        expect(new Set(getExecutionOrder(nodes, edges))).toStrictEqual(new Set(nodes.map((n) => n.id)));
    });

    it("fails a branch node whose condition is more than a simple comparison, and never runs its text", () => {
        const context = executionContextOf({ nodeOutputs: { start: "hello" } });

        for (const condition of ["input.nope.deeper", "globalThis.workflowRan = true", "input.length > 2 || true"]) {
            expect(executeBranchNode(branchNode({ condition }), context)).toStrictEqual({ error: UNSUPPORTED_CONDITION_MESSAGE, success: false });
        }

        expect(globalThis).not.toHaveProperty("workflowRan");
    });
});

describe("which branch a branch node takes", () => {
    const context = executionContextOf({ nodeOutputs: { start: "hello" } });

    it("takes the first branch when the node's condition holds, and the else branch when it does not", () => {
        expect(executeBranchNode(branchNode({ condition: "input.length > 2" }), context)).toMatchObject({ branchId: "true", success: true });
        expect(executeBranchNode(branchNode({ condition: "input.length > 100" }), context)).toMatchObject({ branchId: "false", success: true });
    });

    it("takes the first branch whose own condition holds, and a branch with no rule when none before it does", () => {
        const branches = [{ condition: "input === 'bye'", id: "a" }, { condition: "input.includes('ell')", id: "b" }, { id: "else" }];

        expect(executeBranchNode(branchNode({ branches }), context)).toMatchObject({ branchId: "b" });
        expect(executeBranchNode(branchNode({ branches: [branches[0], branches[2]] }), context)).toMatchObject({ branchId: "else" });
    });

    it("takes the first branch when every branch has a rule and none holds", () => {
        expect(
            executeBranchNode(
                branchNode({
                    branches: [
                        { condition: "input === 1", id: "a" },
                        { condition: "input === 2", id: "b" },
                    ],
                }),
                context,
            ),
        ).toMatchObject({
            branchId: "a",
        });
    });
});

describe(createBranchRouter, () => {
    it("runs the chosen branch and skips the other branch and everything downstream of it", () => {
        expect(visited(fork(), { check: "true" })).toStrictEqual({
            ran: ["start", "check", "yes", "yesOut"],
            skipped: ["no", "noOut"],
        });
        expect(visited(fork(), { check: "false" })).toStrictEqual({
            ran: ["start", "check", "no", "noOut"],
            skipped: ["yes", "yesOut"],
        });
    });

    it("reads a handle named after a branch id the same as its output-<index> handle", () => {
        const graph = { ...fork(), edges: [edge("start", "check"), edge("check", "yes", "true"), edge("check", "no", "false")] };

        expect(
            visited({ edges: graph.edges, nodes: graph.nodes.filter((n) => n.id !== "yesOut" && n.id !== "noOut") }, { check: "false" }).skipped,
        ).toStrictEqual(["yes"]);
    });

    it("runs a join that a live path still reaches, and skips one only dead paths reach", () => {
        const nodes = [node("start"), branchNode(), node("yes"), node("no"), node("join"), node("noOnlyJoin")];
        const edges = [
            edge("start", "check"),
            edge("check", "yes", "output-0"),
            edge("check", "no", "output-1"),
            edge("yes", "join"),
            edge("no", "join"),
            edge("no", "noOnlyJoin"),
        ];

        expect(visited({ edges, nodes }, { check: "true" })).toStrictEqual({
            ran: ["start", "check", "yes", "join"],
            skipped: ["no", "noOnlyJoin"],
        });
    });

    it("follows an edge out of a branch node that names no branch, and never skips a node with no incoming edge", () => {
        const nodes = [node("start"), branchNode(), node("any"), node("alone")];
        const edges = [edge("start", "check"), edge("check", "any")];

        expect(visited({ edges, nodes }, { check: "false" }).skipped).toStrictEqual([]);
    });

    it("routes nested branches", () => {
        const second = node("second", "branch", { branches: [{ id: "a" }, { id: "b" }] });
        const nodes = [branchNode(), second, node("deep"), node("other"), node("shallow")];
        const edges = [
            edge("check", "second", "output-0"),
            edge("check", "shallow", "output-1"),
            edge("second", "deep", "output-0"),
            edge("second", "other", "output-1"),
        ];

        expect(visited({ edges, nodes }, { check: "true", second: "b" })).toStrictEqual({
            ran: ["check", "second", "other"],
            skipped: ["shallow", "deep"],
        });
        expect(visited({ edges, nodes }, { check: "false" }).skipped).toStrictEqual(["second", "deep", "other"]);
    });
});

describe(evaluatePredicate, () => {
    const outputs = { fetch: { items: ["a", "b"], meta: { count: 3, name: "report", ok: true } }, text: "hello world" };
    const check = (predicate: BranchPredicate) => evaluatePredicate(predicate, outputs);

    it("compares values with the operators", () => {
        expect(check({ left: "fetch.meta.count", op: "eq", right: 3 })).toBe(true);
        expect(check({ left: "fetch.meta.count", op: "eq", right: "3" })).toBe(false);
        expect(check({ left: "fetch.meta.count", op: "ne", right: 4 })).toBe(true);
        expect(check({ left: "fetch.meta.count", op: "gt", right: 2 })).toBe(true);
        expect(check({ left: "fetch.meta.count", op: "lt", right: 2 })).toBe(false);
        expect(check({ left: "fetch.meta.ok", op: "eq", right: true })).toBe(true);
        expect(check({ left: "text", op: "contains", right: "world" })).toBe(true);
        expect(check({ left: "fetch.items", op: "contains", right: "b" })).toBe(true);
        expect(check({ left: "fetch.meta.name", op: "exists" })).toBe(true);
    });

    it("orders a numeric text against a number, and reads a text's length", () => {
        expect(evaluatePredicate({ left: "answer", op: "gt", right: 5 }, { answer: " 10 " })).toBe(true);
        expect(check({ left: "text.length", op: "eq", right: 11 })).toBe(true);
    });

    it("does not order or search values of different types", () => {
        expect(check({ left: "fetch.meta.count", op: "gt", right: "2" })).toBe(false);
        expect(check({ left: "text", op: "gt", right: 2 })).toBe(false);
        expect(check({ left: "fetch.meta.count", op: "contains", right: 3 })).toBe(false);
        expect(check({ left: "text", op: "contains", right: 1 })).toBe(false);
    });

    it("is false, never an exception, for a path that does not resolve", () => {
        for (const op of ["contains", "eq", "exists", "gt", "lt", "ne"] as const) {
            expect(check({ left: "nobody.value", op, right: 1 })).toBe(false);
            expect(check({ left: "fetch.meta.missing", op, right: 1 })).toBe(false);
            expect(check({ left: "text.length.deeper", op, right: 1 })).toBe(false);
        }

        expect(check({ left: "", op: "exists" })).toBe(false);
    });

    it("does not read the prototype chain", () => {
        expect(check({ left: "fetch.constructor", op: "exists" })).toBe(false);
        expect(check({ left: "constructor", op: "exists" })).toBe(false);
        expect(check({ left: "fetch.meta.__proto__", op: "exists" })).toBe(false);
    });
});

describe(convertCondition, () => {
    it.each([
        ["input.length > 0", { left: "input.length", op: "gt", right: 0 }],
        [" input === 'yes'; ", { left: "input", op: "eq", right: "yes" }],
        ['input == "yes"', { left: "input", op: "eq", right: "yes" }],
        ["input !== true", { left: "input", op: "ne", right: true }],
        ["input.items[0].done === true", { left: "input.items.0.done", op: "eq", right: true }],
        ['nodeOutputs["node-1"].score < -1.5', { left: "node-1.score", op: "lt", right: -1.5 }],
        ["nodeOutputs.fetch.tags.includes('x')", { left: "fetch.tags", op: "contains", right: "x" }],
    ])("converts %s", (condition, predicate) => {
        expect(convertCondition(condition)).toStrictEqual(predicate);
    });

    it.each([
        "input",
        "input == 3",
        "input.status !== 'error'",
        "input >= 3",
        "input.length > 0 && true",
        "variables.x === 'a'",
        "fetch('https://x.example')",
        "input === input",
        "",
    ])("leaves %s to the person", (condition) => {
        expect(convertCondition(condition)).toBeUndefined();
    });
});

describe("a branch with a predicate", () => {
    const branches = [
        { id: "big", predicate: { left: "start.count", op: "gt", right: 10 } },
        { id: "small", predicate: { left: "start.count", op: "exists" } },
    ];

    it("picks the first branch whose predicate holds, without evaluating any text", () => {
        expect(executeBranchNode(branchNode({ branches }), executionContextOf({ nodeOutputs: { start: { count: 50 } } }))).toMatchObject({ branchId: "big" });
        expect(executeBranchNode(branchNode({ branches }), executionContextOf({ nodeOutputs: { start: { count: 5 } } }))).toMatchObject({ branchId: "small" });
    });

    it("takes the branch with no rule when no predicate holds, and ignores the condition text of a branch that has a predicate", () => {
        const context = executionContextOf({ nodeOutputs: { other: 1 } });
        const withElse = [...branches, { id: "else" }];

        expect(executeBranchNode(branchNode({ branches: withElse, condition: "throw new Error('never')" }), context)).toMatchObject({
            branchId: "else",
            success: true,
        });
        expect(executeBranchNode(branchNode({ branches }), context)).toMatchObject({ branchId: "big", success: true });
    });
});
