import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PresenceUser } from "./use-workflow-presence";

const { heartbeat, state } = vi.hoisted(() => {
    return { heartbeat: vi.fn(), state: { presence: [] as unknown[] } };
});

vi.mock("@tanstack/react-query", () => {
    return {
        skipToken: Symbol("skipToken"),
        useMutation: () => {
            return { mutate: heartbeat };
        },
        useQuery: () => {
            return { data: state.presence };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                workflow: {
                    presence: {
                        disconnect: { mutationOptions: vi.fn() },
                        heartbeat: { mutationOptions: vi.fn() },
                        listPresence: { queryOptions: vi.fn() },
                    },
                },
            };
        },
    };
});

const { default: useWorkflowPresence } = await import("./use-workflow-presence");

const PROJECT_ID = "workflow-1";

const session = (sessionId: string): PresenceUser => {
    return { cursorPosition: null, lastHeartbeat: 0, sessionId, userColor: "#ef4444", userId: "ada", userName: "Ada" };
};

/** Each call's `cursorPosition`, for the beats that carry one. */
const sentCursors = () => heartbeat.mock.calls.map(([beat]) => beat.cursorPosition);

describe(useWorkflowPresence, () => {
    beforeEach(() => {
        vi.useFakeTimers();
        heartbeat.mockClear();
        state.presence = [];
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("sends no beat for a mouse pause while this is the only session; the 15 s beat carries the latest position, and null after leaving", () => {
        const { result } = renderHook(() => useWorkflowPresence(PROJECT_ID));

        state.presence = [session(result.current.sessionId)];
        heartbeat.mockClear();

        act(() => {
            result.current.updateCursor({ x: 1, y: 1 });
            vi.advanceTimersByTime(100);
            result.current.updateCursor({ x: 5, y: 6 });
            vi.advanceTimersByTime(100);
        });

        expect(heartbeat).not.toHaveBeenCalled();

        act(() => {
            vi.advanceTimersByTime(15_000);
        });

        expect(sentCursors()).toStrictEqual([{ x: 5, y: 6 }]);

        act(() => {
            result.current.updateCursor(null);
            vi.advanceTimersByTime(100);
        });

        expect(heartbeat).toHaveBeenCalledTimes(1);

        act(() => {
            vi.advanceTimersByTime(15_000);
        });

        expect(sentCursors()).toStrictEqual([{ x: 5, y: 6 }, null]);
    });

    it("sends one beat for a pause while another session is present", () => {
        const { rerender, result } = renderHook(() => useWorkflowPresence(PROJECT_ID));

        state.presence = [session(result.current.sessionId), session("other")];
        rerender();
        heartbeat.mockClear();

        act(() => {
            result.current.updateCursor({ x: 1, y: 1 });
            result.current.updateCursor({ x: 2, y: 3 });
            vi.advanceTimersByTime(100);
        });

        expect(heartbeat).toHaveBeenCalledTimes(1);
        expect(heartbeat.mock.calls[0]?.[0]).toMatchObject({ cursorPosition: { x: 2, y: 3 }, projectId: PROJECT_ID });
    });

    it("sends nothing when the list of sessions is refreshed, also when another session is present", () => {
        const { rerender, result } = renderHook(() => useWorkflowPresence(PROJECT_ID));

        state.presence = [session(result.current.sessionId), session("other")];
        rerender();
        heartbeat.mockClear();

        for (let update = 0; update < 3; update += 1) {
            state.presence = [session(result.current.sessionId), session("other")];
            rerender();
        }

        act(() => {
            vi.advanceTimersByTime(1000);
        });

        expect(heartbeat).not.toHaveBeenCalled();
    });

    it("sends nothing when the other session leaves before the timer fires", () => {
        const { rerender, result } = renderHook(() => useWorkflowPresence(PROJECT_ID));

        state.presence = [session(result.current.sessionId), session("other")];
        rerender();
        heartbeat.mockClear();

        act(() => {
            result.current.updateCursor({ x: 1, y: 1 });
            vi.advanceTimersByTime(50);
        });

        state.presence = [session(result.current.sessionId)];
        rerender();

        act(() => {
            vi.advanceTimersByTime(100);
        });

        expect(heartbeat).not.toHaveBeenCalled();
    });

    it("drops a waiting pause and the old position when the workflow changes", () => {
        const { rerender, result } = renderHook(({ projectId }) => useWorkflowPresence(projectId), { initialProps: { projectId: PROJECT_ID } });

        state.presence = [session(result.current.sessionId), session("other")];
        rerender({ projectId: PROJECT_ID });

        act(() => {
            result.current.updateCursor({ x: 1, y: 1 });
        });
        heartbeat.mockClear();
        rerender({ projectId: "workflow-2" });

        act(() => {
            vi.advanceTimersByTime(100);
        });

        expect(heartbeat.mock.calls.map(([beat]) => [beat.projectId, beat.cursorPosition])).toStrictEqual([["workflow-2", null]]);
    });

    it("sends selection and editing beats at once while alone", () => {
        const { result } = renderHook(() => useWorkflowPresence(PROJECT_ID));

        heartbeat.mockClear();

        act(() => {
            result.current.updateSelectedNode("node-1");
            result.current.startEditingNode("node-1");
        });

        expect(heartbeat).toHaveBeenCalledTimes(2);
        expect(heartbeat.mock.calls[0]?.[0]).toMatchObject({ selectedNodeId: "node-1" });
        expect(heartbeat.mock.calls[1]?.[0]).toMatchObject({ editingNodeId: "node-1", selectedNodeId: "node-1" });
    });
});
