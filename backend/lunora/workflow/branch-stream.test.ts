/** The streaming run skips what an unchosen branch alone reaches: no row is run, one `skipped` row is written. */
import { describe, expect, it, vi } from "vitest";

import streamWorkflowHttpAction from "./http";

// A function reference is its dotted path, so the fake context can answer by name.
const { reference } = vi.hoisted(() => {
    const build = (parts: string[]): unknown =>
        new Proxy(() => {}, {
            get: (_target, key) => {
                if (typeof key === "symbol") {
                    return undefined;
                }

                return key === "toString" ? () => parts.join(".") : build([...parts, key]);
            },
        });

    return { reference: build };
});

vi.mock("../_generated/api", () => {
    return { api: reference(["api"]) };
});
vi.mock("../_generated/internal", () => {
    return { internal: reference(["internal"]) };
});
vi.mock("../auth/lib/helper", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth/lib/helper")>()),
        getCurrentUserInternal: async () => {
            return { _id: "user-1" };
        },
    };
});
vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        checkRateLimit: async () => {
            return { ok: true };
        },
    };
});

const node = (id: string, type: string, data: Record<string, unknown> = {}) => {
    return { data, id, position: { x: 0, y: 0 }, type };
};

interface Content {
    edges: Record<string, unknown>[];
    nodes: ReturnType<typeof node>[];
}

/** The graph start, check, then yes and out on the first branch and no on the second. */
const forkOf = (checkData: Record<string, unknown>, start = "hello"): Content => {
    return {
        edges: [
            { id: "e1", source: "start", target: "check" },
            { id: "e2", source: "check", sourceHandle: "output-0", target: "yes" },
            { id: "e3", source: "check", sourceHandle: "output-1", target: "no" },
            { id: "e4", source: "yes", target: "out" },
        ],
        nodes: [
            node("start", "text", { content: start, mode: "input" }),
            node("check", "branch", checkData),
            node("yes", "text", { content: "yes", mode: "input" }),
            node("no", "text", { content: "no", mode: "input" }),
            node("out", "output"),
        ],
    };
};

const withPredicate = {
    branches: [
        { id: "true", predicate: { left: "start", op: "contains", right: "hell" } },
        { id: "false", label: "False" },
    ],
};

const run = async (content: Content) => {
    const calls: { args: Record<string, unknown>; name: string }[] = [];
    const runMutation = vi.fn(async (called: unknown, args: Record<string, unknown>) => {
        calls.push({ args, name: String(called) });

        return { _id: `row-${calls.length}` };
    });
    const runQuery = vi.fn(async (called: unknown) => {
        const path = String(called);

        if (path.endsWith("getWorkflow")) {
            return { workflowContent: content };
        }

        if (path.endsWith("getUserAuthFlagsQuery")) {
            return { isAnonymous: false, plan: null, role: "user" };
        }

        return undefined;
    });
    const response = await streamWorkflowHttpAction(
        { auth: { getIdentity: async () => null }, runMutation, runQuery } as never,
        new Request("https://x/workflow/stream", { body: JSON.stringify({ projectId: "p1" }), method: "POST" }),
    );
    const text = await response.text();

    if (!response.ok) {
        throw new Error(`${response.status} ${text}`);
    }

    const events = text
        .split("\n\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => JSON.parse(line.slice(6)) as { nodeId?: string; type: string });
    const ofType = (type: string) => events.filter((event) => event.type === type).map((event) => event.nodeId);
    const rows = calls.filter((call) => call.name.endsWith("node_executions.create")).map((call) => [call.args.nodeId, call.args.status]);

    return { events, rows, skipped: ofType("node_skipped"), started: ofType("node_start") };
};

describe("/workflow/stream with a branch", () => {
    it("runs the first branch when its predicate holds and reports the other one skipped", async () => {
        const { events, rows, skipped, started } = await run(forkOf(withPredicate));

        expect(started).toStrictEqual(["start", "check", "yes", "out"]);
        expect(skipped).toStrictEqual(["no"]);
        expect(events.at(-1)?.type).toBe("complete");
        expect(rows).toContainEqual(["no", "skipped"]);
        expect(rows).toContainEqual(["yes", "running"]);
    });

    it("runs the else branch when no predicate holds, and skips the first branch and what follows it", async () => {
        const { rows, skipped, started } = await run(forkOf(withPredicate, "goodbye"));

        expect(started).toStrictEqual(["start", "check", "no"]);
        expect(skipped).toStrictEqual(["yes", "out"]);
        expect(rows).toContainEqual(["yes", "skipped"]);
        expect(rows).toContainEqual(["out", "skipped"]);
    });

    it("routes a node-level condition: the false side is the else branch", async () => {
        const data = {
            branches: [
                { id: "true", label: "True" },
                { id: "false", label: "False" },
            ],
            condition: "input.length > 100",
        };

        const whenFalse = await run(forkOf(data));
        const whenTrue = await run(forkOf({ ...data, condition: "input.length > 1" }));

        expect(whenFalse.started).toStrictEqual(["start", "check", "no"]);
        expect(whenTrue.started).toStrictEqual(["start", "check", "yes", "out"]);
    });

    it("leaves every edge live when the branch cannot be evaluated", async () => {
        const { events, skipped, started } = await run(forkOf({ branches: [{ condition: "input.nope.deeper", id: "true" }, { id: "false" }] }));

        expect(started).toStrictEqual(["start", "check", "yes", "no", "out"]);
        expect(skipped).toStrictEqual([]);
        expect(events.at(-1)?.type).toBe("complete");
    });
});

describe("/workflow/stream with a failing node", () => {
    it("reports the node's error and the run's, and starts nothing after it", async () => {
        const content = {
            edges: [
                { id: "e1", source: "start", target: "broken" },
                { id: "e2", source: "broken", target: "after" },
            ],
            nodes: [
                node("start", "text", { content: "hello", mode: "input" }),
                node("broken", "not-a-node"),
                node("after", "text", { content: "after", mode: "input" }),
            ],
        };
        const { events, started } = await run(content);

        expect(started).toStrictEqual(["start", "broken"]);
        expect(events.filter((event) => event.type === "node_error").map((event) => event.nodeId)).toStrictEqual(["broken"]);
        expect(events.at(-1)?.type).toBe("error");
    });
});
