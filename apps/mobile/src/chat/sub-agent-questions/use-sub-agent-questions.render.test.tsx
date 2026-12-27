// @vitest-environment jsdom
import { api } from "@neore/backend/api";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useSubAgentQuestions } from "./use-sub-agent-questions";

const { query, subscribe } = vi.hoisted(() => {
    return { query: vi.fn(), subscribe: vi.fn() };
});

// eslint-disable-next-line no-restricted-syntax -- there is nothing to inject: the hook imports the client itself
vi.mock(
    import("@/lib/lunora"),
    () =>
        ({
            getClient: () => {
                return { query, subscribe };
            },
        }) as never,
);

// One object each, as the providers' state is: a new one each render would restart the hooks' reads.
// eslint-disable-next-line no-restricted-syntax -- there is nothing to inject: the hook reads the signed-in account itself
vi.mock(import("@/auth/auth-state"), () => {
    const auth = { hasToken: true, status: "signed-in", user: { id: "user-1" } };

    return { useAuth: () => auth } as never;
});

// eslint-disable-next-line no-restricted-syntax -- there is nothing to inject: the hook reads the connection state itself
vi.mock(import("@/offline/offline-context"), () => {
    const offline = { reportRead: vi.fn() };

    return { useOffline: () => offline } as never;
});

const request = (approvalId: string, childThreadId: string, question?: unknown) => {
    return { alwaysRefused: false, approvalId, childThreadId, hidesText: false, input: "", omittedCharacters: 0, othersOpen: 0, question: question === undefined ? { question: `Question ${approvalId}?` } : question, runId: `run-${childThreadId}`, server: null, skillSlug: null, toolName: null };
};

/** What the server answers, by the thread whose list is asked for. */
const lists = new Map<string, { cut: string[]; requests: ReturnType<typeof request>[] }>();
const mounted: Root[] = [];

const Probe = ({ threadId }: { threadId: string }) => <output>{JSON.stringify(useSubAgentQuestions(threadId))}</output>;

/** What the hook answered on its last render. */
const seen = (): { cut: boolean; questions: { approvalId: string; childThreadId: string }[] } =>
    JSON.parse(document.body.querySelector("output")?.textContent ?? "{}");

const mount = async (threadId: string) => {
    const node = document.createElement("div");
    const root = createRoot(node);

    document.body.append(node);
    mounted.push(root);
    await act(async () => {
        root.render(<Probe threadId={threadId} />);
    });
};

beforeEach(() => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    query.mockReset();
    query.mockResolvedValue(null);
    subscribe.mockReset();
    subscribe.mockImplementation((reference: unknown, arguments_: { parentThreadId: string }, onResult: (result: unknown) => void) => {
        expect(reference).toBe(api.sub_agents.functions.listSubAgentApprovals);
        onResult(lists.get(arguments_.parentThreadId) ?? { cut: [], requests: [] });

        return () => {};
    });

    lists.clear();
});

afterEach(() => {
    act(() => {
        for (const root of mounted) {
            root.unmount();
        }
    });
    mounted.length = 0;
    document.body.replaceChildren();
});

describe("the questions waiting in a chat", () => {
    it("lists the questions of the chat's own sub-agents, and leaves out their tool approvals", async () => {
        lists.set("parent-chat", { cut: [], requests: [request("a1", "child-1"), request("a2", "child-2", null)] });

        await mount("parent-chat");

        expect(seen().questions.map((entry) => [entry.approvalId, entry.childThreadId])).toStrictEqual([["a1", "child-1"]]);
        expect(seen().cut).toBe(false);
    });

    it("shows a sub-agent's own chat its question only, read through its parent", async () => {
        query.mockResolvedValue({ branchType: "subagent", parentThreadId: "parent-chat", threadId: "child-1" });
        lists.set("parent-chat", { cut: ["run-child-1", "run-child-2"], requests: [request("a1", "child-1"), request("b1", "child-2")] });

        await mount("child-1");

        expect(query).toHaveBeenCalledWith(api.agent.threads.getThreadRelationship, { threadId: "child-1" });
        expect(seen().questions.map((entry) => entry.approvalId)).toStrictEqual(["a1"]);
        // Only the cut of the run this chat shows counts.
        expect(seen().cut).toBe(true);
    });

    it("shows nothing from a parent in a chat that is a branch, not a sub-agent", async () => {
        query.mockResolvedValue({ branchType: "branch", parentThreadId: "parent-chat", threadId: "branch-1" });
        lists.set("parent-chat", { cut: [], requests: [request("a1", "branch-1")] });

        await mount("branch-1");

        expect(seen().questions).toStrictEqual([]);
        expect(subscribe).not.toHaveBeenCalledWith(expect.anything(), { parentThreadId: "parent-chat" }, expect.anything(), expect.anything());
    });

    it("still lists the chat's own sub-agents' questions when its relationship cannot be read", async () => {
        query.mockRejectedValue(new Error("refused"));
        lists.set("chat-1", { cut: [], requests: [request("a1", "child-1")] });

        await mount("chat-1");

        expect(seen().questions.map((entry) => entry.approvalId)).toStrictEqual(["a1"]);
        expect(subscribe).toHaveBeenCalledTimes(1);
    });
});
