// @vitest-environment jsdom

import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import TeammateSteerPanel from "./teammate-steer-panel";

const THREAD_ID = "k57abcdefghjkmnpqrstvwxyz0123456";
const NOW = 1_000_000;
const AUTHOR_NAME = /Ana Writer/u;

const env = vi.hoisted(() => {
    return {
        calls: { accept: [] as unknown[], ack: [] as unknown[], veto: [] as unknown[] },
        /** The ids of the messages whose text is not all on screen. */
        clipped: new Set<string>(),
        held: [] as Record<string, unknown>[],
        seenAt: 0,
        visibility: "visible" as DocumentVisibilityState,
    };
});

const filled = (strings: TemplateStringsArray, ...values: unknown[]): string => String.raw({ raw: strings }, ...values);

vi.mock("@lingui/react/macro", () => {
    return {
        Trans: ({ children }: { children: unknown }) => children,
        useLingui: () => {
            return { t: filled };
        },
    };
});
vi.mock("@lingui/core/macro", () => {
    return {
        plural: (count: number, forms: { one: string; other: string }) => (count === 1 ? forms.one : forms.other).split("#").join(String(count)),
    };
});
vi.mock("@tanstack/react-query", async () => {
    const { useState } = await import("react");

    return {
        skipToken: Symbol("skipToken"),
        useMutation: (options: { name: "accept" | "ack" | "veto" }) => {
            // Stable across renders, as TanStack's own functions are.
            const [mutation] = useState(() => {
                return {
                    mutate: (args: unknown) => {
                        env.calls[options.name].push(args);
                    },
                    mutateAsync: async (args: unknown) => {
                        env.calls[options.name].push(args);

                        const open = env.held.map((entry) => {
                            return { id: entry["id"], seenAt: env.seenAt, windowMs: entry["windowMs"] };
                        });

                        return { now: Date.now(), open };
                    },
                };
            });

            return mutation;
        },
        useQuery: () => {
            return { data: env.held.length > 0 ? { heldSteers: env.held, streamId: "s1" } : null };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    const mutation = (name: string) => {
        return {
            mutationOptions: () => {
                return { name };
            },
        };
    };

    return {
        useCRPC: () => {
            return {
                chat: {
                    streaming: {
                        getActiveStreamForThread: {
                            queryOptions: () => {
                                return {};
                            },
                        },
                    },
                    teammate_steering: { acceptHeldSteer: mutation("accept"), ackHeldSteer: mutation("ack"), vetoHeldSteer: mutation("veto") },
                },
            };
        },
    };
});
vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatThread: () => {
            return { threadId: THREAD_ID };
        },
    };
});
vi.mock("@/features/chat/thread/is-wholly-visible", () => {
    return { isWhollyVisible: (element?: HTMLElement) => element !== undefined && !env.clipped.has(element.dataset.heldSteer ?? "") };
});
vi.mock("@/features/chat/thread/message-author", () => {
    return { PersonName: () => "Ana Writer" };
});

const held = (fields: Record<string, unknown> = {}) => {
    return { authorId: "writer-1", id: "writer-1:s1", text: "also check the totals", windowMs: 8000, ...fields };
};

const settle = async (ms: number): Promise<void> => {
    await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
    });
};

describe(TeammateSteerPanel, () => {
    beforeEach(() => {
        vi.useFakeTimers({ now: NOW });
        env.calls = { accept: [], ack: [], veto: [] };
        env.held = [held()];
        env.clipped.clear();
        env.seenAt = NOW;
        env.visibility = "visible";
        vi.spyOn(document, "visibilityState", "get").mockImplementation(() => env.visibility);
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    it("shows the whole message and who wrote it, with both answers", async () => {
        render(<TeammateSteerPanel />);
        await settle(0);

        expect(screen.getByText("also check the totals")).toBeTruthy();
        expect(screen.getByText(AUTHOR_NAME)).toBeTruthy();
        expect(screen.getByText("Added at the next step after 8 seconds unless you stop it.")).toBeTruthy();

        fireEvent.click(screen.getByRole("button", { name: "Don't add" }));
        fireEvent.click(screen.getByRole("button", { name: "Add now" }));

        expect(env.calls.veto).toStrictEqual([{ id: "writer-1:s1", streamId: "s1", threadId: THREAD_ID }]);
        expect(env.calls.accept).toStrictEqual([{ id: "writer-1:s1", streamId: "s1", threadId: THREAD_ID }]);
    });

    it("confirms the viewing at once, on a beat, and again right after the wait ends", async () => {
        render(<TeammateSteerPanel />);
        await settle(0);

        expect(env.calls.ack).toStrictEqual([{ ids: ["writer-1:s1"], streamId: "s1", threadId: THREAD_ID }]);

        await settle(5000);

        expect(env.calls.ack).toHaveLength(2);

        // The wait ends at 8 s, between two beats.
        await settle(3200);

        expect(env.calls.ack).toHaveLength(3);
        expect(screen.getByText("Will be added at the reply's next step.")).toBeTruthy();
    });

    it("confirms nothing from a hidden tab", async () => {
        env.visibility = "hidden";
        render(<TeammateSteerPanel />);
        await settle(20_000);

        expect(env.calls.ack).toStrictEqual([]);

        env.visibility = "visible";
        fireEvent(document, new Event("visibilitychange"));
        await settle(0);

        expect(env.calls.ack).toHaveLength(1);
    });

    it("confirms only the messages whose whole text is on screen", async () => {
        env.held = [held(), held({ authorId: "writer-2", id: "writer-2:s1", text: "a long one" })];
        env.clipped.add("writer-2:s1");
        render(<TeammateSteerPanel />);
        await settle(0);

        expect(env.calls.ack).toStrictEqual([{ ids: ["writer-1:s1"], streamId: "s1", threadId: THREAD_ID }]);

        env.calls.ack = [];
        env.clipped.add("writer-1:s1");
        await settle(20_000);

        expect(env.calls.ack).toStrictEqual([]);
    });

    it.each([
        ["one that waits for an explicit add", { windowMs: 0 }],
        ["one already accepted", { acceptedAt: NOW }],
    ])("sends no confirmation for %s", async (_case, fields) => {
        env.held = [held(fields)];
        render(<TeammateSteerPanel />);
        await settle(20_000);

        expect(env.calls.ack).toStrictEqual([]);
    });
});
