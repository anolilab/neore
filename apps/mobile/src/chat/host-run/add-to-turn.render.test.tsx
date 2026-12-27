// @vitest-environment jsdom

/** "Add to this turn" on the phone: the web's rules, over a fake client and a fake send. */
import type { HostSendResult } from "@neore/client-runtime";
import { STEER_GRACE_MS } from "@neore/client-runtime";
import { act, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DraftStore } from "../draft-store";
import { createDraftStore } from "../draft-store";
import type { AddToTurnClient } from "./add-to-turn";
import { noticeText, STEER_POLL_MS, steerWords, useAddToTurn } from "./add-to-turn";
import { hostRunText } from "./text";

// eslint-disable-next-line no-restricted-syntax -- a native module
vi.mock(import("expo-crypto"), () => ({ randomUUID: () => crypto.randomUUID() }) as never);

const text = hostRunText("en");
const STEERS = { groups: { turns: { followUp: { kind: "steer" } } }, reportedAt: 1, version: 1 };
const NO_STEER = { groups: { turns: { followUp: { kind: "queue" } } }, reportedAt: 1, version: 1 };

type Latest = ReturnType<typeof useAddToTurn>;
const ENABLED = { disabled: false, reason: undefined };

describe("words added to the turn that runs, on the phone", () => {
    const mounted: { container: HTMLElement; root: Root } = {} as never;
    const seen: { latest?: Latest } = {};
    const answers: (HostSendResult | Promise<HostSendResult>)[] = [];
    const sentInputs: { draftFrom?: string; requestId: string; text: string }[] = [];
    const announced: string[] = [];
    let capabilities: unknown = STEERS;
    let isCapabilitiesError = false;
    let deliveries: Record<string, string> = {};
    let draft: DraftStore;

    const client = (): AddToTurnClient =>
        ({
            query: async (_ref: unknown, args: { callId: string }) => deliveries[args.callId] ?? "delivered",
            subscribe: (_ref: unknown, _args: unknown, onValue: (value: unknown) => void, options?: { onError?: (error: unknown) => void }) => {
                if (isCapabilitiesError) {
                    options?.onError?.(new Error("down"));
                } else if (capabilities !== "loading") {
                    onValue(capabilities);
                }

                return () => {};
            },
        }) as never;

    interface HarnessProps {
        control?: { disabled: boolean; reason: string | undefined };
        isStageRunning?: boolean;
        isTurnRunning?: boolean;
    }

    const Harness = ({ control = ENABLED, isStageRunning = true, isTurnRunning = true }: HarnessProps) => {
        const state = useAddToTurn({
            announce: (message) => {
                announced.push(message);
            },
            client,
            control,
            draft,
            isStageRunning,
            isTurnRunning,
            post: async (input) => {
                sentInputs.push({ requestId: input.requestId, text: input.text, ...input.draftFrom !== undefined && { draftFrom: input.draftFrom } });

                return await answers.shift() ?? { ok: true };
            },
            text,
            threadId: "t1",
        });

        useEffect(() => {
            seen.latest = state;
        });

        return null;
    };

    const render = (props: HarnessProps = {}) => {
        act(() => {
            mounted.root.render(<Harness {...props} />);
        });
    };
    const add = async () => {
        await act(async () => {
            await seen.latest?.add();
        });
    };
    const tick = async () => {
        await act(async () => {
            await vi.advanceTimersByTimeAsync(STEER_POLL_MS);
        });
    };
    const noticeNow = () => seen.latest?.notice && noticeText(seen.latest.notice, text);

    beforeEach(() => {
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        vi.useFakeTimers();
        steerWords.clear();
        answers.length = 0;
        sentInputs.length = 0;
        announced.length = 0;
        capabilities = STEERS;
        isCapabilitiesError = false;
        deliveries = {};
        draft = createDraftStore("go left");
        mounted.container = document.createElement("div");
        mounted.root = createRoot(mounted.container);
    });

    afterEach(() => {
        act(() => {
            mounted.root.unmount();
        });
        vi.useRealTimers();
    });

    it("is offered only while a coding agent's turn runs on the computer and its computer takes words", () => {
        render();
        expect(seen.latest?.composerAction()).toBeDefined();

        render({ isTurnRunning: false });
        expect(seen.latest?.composerAction()).toBeUndefined();

        // Accepted by the computer, not yet running: nothing can be taken into it.
        render({ isStageRunning: false });
        expect(seen.latest?.composerAction()).toBeUndefined();

        capabilities = NO_STEER;
        act(() => {
            mounted.root.unmount();
        });
        mounted.root = createRoot(mounted.container);
        render();
        expect(seen.latest?.composerAction()).toBeUndefined();
    });

    it("offers nothing while the computer's report is loading or cannot be read", () => {
        capabilities = "loading";
        render();
        expect(seen.latest?.composerAction()).toBeUndefined();

        act(() => {
            mounted.root.unmount();
        });
        mounted.root = createRoot(mounted.container);
        isCapabilitiesError = true;
        render();
        expect(seen.latest?.composerAction()).toBeUndefined();
    });

    it("sends the words as a steer, empties the box once the backend has them, and says nothing for a computer that reports no outcome", async () => {
        answers.push({ callId: "call-1", ok: true, steered: true });
        render();
        await add();

        expect(sentInputs).toEqual([{ requestId: expect.any(String), text: "go left" }]);
        expect(draft.get()).toBe("");

        await tick();
        await tick();

        expect(seen.latest?.notice).toBeUndefined();
        expect(seen.latest?.returned).toBeUndefined();
    });

    it.each([
        ["applied", "addedToTurn"],
        ["handed_back", "runsNext"],
        ["dropped", "notAdded"],
    ] as const)("tells the sender what the agent did with the words (%s)", async (outcome, key) => {
        answers.push({ callId: "call-1", ok: true, steered: true });
        render();
        await add();
        deliveries["call-1"] = outcome;
        await tick();

        expect(noticeNow()).toBe(text[key]);
        expect(announced).toContain(text[key]);
        expect(draft.get()).toBe("");
    });

    it("keeps the words in the box, with the reason, when the request was refused, and retries under the same id after a lost answer", async () => {
        answers.push({ error: "unreachable", ok: false }, { callId: "call-1", duplicate: true, ok: true });
        render();
        await add();

        expect(draft.get()).toBe("go left");
        expect(noticeNow()).toBe(text.mayBeTaken);

        await add();

        expect(sentInputs[1]?.requestId).toBe(sentInputs[0]?.requestId);
        expect(draft.get()).toBe("");
    });

    it("forgets the id of words that were typed over, so a retry of other words never carries it", async () => {
        answers.push({ error: "unreachable", ok: false });
        render();
        await add();

        act(() => {
            draft.set("go right");
        });
        act(() => {
            draft.set("go left");
        });
        await add();

        expect(sentInputs[1]?.requestId).not.toBe(sentInputs[0]?.requestId);
    });

    it("sends words that may be in the turn already alone, under their id, though the box holds more", async () => {
        answers.push({ error: "unreachable", ok: false }, { callId: "call-1", ok: true });
        render();
        await add();

        expect(seen.latest?.hasHeld()).toBe(true);

        act(() => {
            draft.set("go left\n\nand then right");
        });

        expect(seen.latest?.hasHeld()).toBe(true);

        await add();

        expect(sentInputs[1]).toEqual({ requestId: sentInputs[0]?.requestId, text: "go left" });
        expect(draft.get()).toBe("and then right");
    });

    it("is not held by words that were never sent", () => {
        render();

        expect(seen.latest?.hasHeld()).toBe(false);
    });

    it("keys the add on the trimmed words, so a retry with stray spaces is the same request", async () => {
        answers.push({ error: "unreachable", ok: false }, { callId: "call-1", ok: true });
        draft = createDraftStore("go left");
        render();
        await add();
        act(() => {
            draft.set("go left  ");
        });
        await add();

        expect(sentInputs[1]?.requestId).toBe(sentInputs[0]?.requestId);
        expect(sentInputs[1]?.text).toBe("go left");
    });

    it("says the turn is not running, and keeps the words, when it ended before they went in", async () => {
        answers.push({ error: "turn_not_running", ok: false });
        render();
        await add();

        expect(noticeNow()).toBe(text.turn_not_running);
        expect(draft.get()).toBe("go left");
    });

    it("judges the turn again when an add runs after a review, and tells the person instead of doing nothing", async () => {
        render({ isTurnRunning: false });
        await add();

        expect(sentInputs).toEqual([]);
        expect(noticeNow()).toBe(text.turn_not_running);
        expect(announced).toContain(text.turn_not_running);
        expect(draft.get()).toBe("go left");
    });

    it("sends nothing while writing is off, and says why", async () => {
        render({ control: { disabled: true, reason: "You are offline." } });
        await add();

        expect(sentInputs).toEqual([]);
        expect(noticeNow()).toBe("You are offline.");
    });

    it("offers words the computer never took back, and puts them in the box only when the person asks", async () => {
        answers.push({ callId: "call-1", ok: true, steered: true });
        render();
        await add();
        act(() => {
            draft.set("and then");
        });
        deliveries["call-1"] = "failed";
        await tick();

        expect(seen.latest?.returned?.words).toBe("go left");
        expect(seen.latest?.returned?.reason).toBe(text.notTaken);
        // Never merged by itself.
        expect(draft.get()).toBe("and then");

        act(() => {
            seen.latest?.putBack();
        });

        expect(draft.get()).toBe("go left\n\nand then");
        expect(seen.latest?.returned).toBeUndefined();
    });

    it("keeps words that came back for the person when the chat is left and opened again", async () => {
        answers.push({ callId: "call-1", ok: true, steered: true });
        render();
        await add();
        deliveries["call-1"] = "failed";
        await tick();

        act(() => {
            mounted.root.unmount();
        });
        mounted.root = createRoot(mounted.container);
        render();

        expect(seen.latest?.returned?.words).toBe("go left");
    });

    it("puts several words that came back in the order they were sent, whichever came back first", async () => {
        answers.push({ callId: "call-1", ok: true }, { callId: "call-2", ok: true });
        render();
        await add();
        act(() => {
            draft.set("second");
        });
        await add();
        deliveries["call-2"] = "failed";
        await tick();
        deliveries["call-1"] = "failed";
        await tick();

        expect(seen.latest?.returned?.words).toBe("go left\n\nsecond");

        act(() => {
            draft.set("");
            seen.latest?.putBack();
        });

        expect(draft.get()).toBe("go left\n\nsecond");
    });

    it("lets the person drop words that came back", async () => {
        answers.push({ callId: "call-1", ok: true, steered: true });
        render();
        await add();
        deliveries["call-1"] = "failed";
        await tick();
        act(() => {
            seen.latest?.dismissReturned();
        });

        expect(seen.latest?.returned).toBeUndefined();
    });

    it("lets the person dismiss the last notice", async () => {
        answers.push({ error: "turn_not_running", ok: false });
        render();
        await add();
        act(() => {
            seen.latest?.dismissNotice();
        });

        expect(seen.latest?.notice).toBeUndefined();
    });

    it("keeps reading a call for a while after the turn ended, then lets it go without a word", async () => {
        answers.push({ callId: "call-1", ok: true, steered: true });
        render();
        await add();
        render({ isTurnRunning: false });
        await tick();

        // Within the grace: still waited on, and what the agent did is still told.
        expect(steerWords.steersOf("t1")).toHaveLength(1);

        deliveries["call-1"] = "handed_back";
        await tick();

        expect(noticeNow()).toBe(text.runsNext);
        expect(steerWords.steersOf("t1")).toHaveLength(0);
    });

    it("forgets a call the computer says no more of once the grace after the turn has passed", async () => {
        answers.push({ callId: "call-1", ok: true, steered: true });
        render();
        await add();
        render({ isTurnRunning: false });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(STEER_GRACE_MS + STEER_POLL_MS);
        });

        expect(steerWords.steersOf("t1")).toHaveLength(0);
        expect(seen.latest?.notice).toBeUndefined();
        expect(seen.latest?.returned).toBeUndefined();
    });

    it("does not give back words the computer took and lost, which the agent may have", async () => {
        answers.push({ callId: "call-1", ok: true, steered: true });
        render();
        await add();
        deliveries["call-1"] = "unknown";
        await tick();

        expect(seen.latest?.returned).toBeUndefined();
        expect(seen.latest?.notice).toBeUndefined();
    });

    it("leaves the words of an add that is out out of what is kept for the chat, and says so", async () => {
        const gate = Promise.withResolvers<HostSendResult>();

        answers.push(gate.promise);
        render();

        let pending: Promise<void> | undefined;

        act(() => {
            pending = seen.latest?.add();
        });

        expect(seen.latest?.inFlight()).toBe("go left");

        await act(async () => {
            gate.resolve({ callId: "call-1", ok: true });
            await pending;
        });

        expect(seen.latest?.inFlight()).toBeUndefined();
    });

    it("keeps the words of an add whose chat was left for the person when it is refused after that", async () => {
        const gate = Promise.withResolvers<HostSendResult>();

        answers.push(gate.promise);
        render();

        let pending: Promise<void> | undefined;

        act(() => {
            pending = seen.latest?.add();
        });
        act(() => {
            mounted.root.unmount();
        });
        await act(async () => {
            gate.resolve({ error: "unreachable", ok: false });
            await pending;
        });
        mounted.root = createRoot(mounted.container);
        render();

        expect(seen.latest?.returned?.words).toBe("go left");
        expect(seen.latest?.returned?.reason).toBe(text.mayBeTaken);
    });

    it("does not keep words the person did not type for later when the chat was left before they were refused, which would bring them back as typed", async () => {
        const gate = Promise.withResolvers<HostSendResult>();

        draft = createDraftStore();
        draft.fill("Try the other fixture", "suggestion");
        answers.push(gate.promise);
        render();

        let pending: Promise<void> | undefined;

        act(() => {
            pending = seen.latest?.add();
        });
        act(() => {
            mounted.root.unmount();
        });
        await act(async () => {
            gate.resolve({ error: "not_allowed", ok: false });
            await pending;
        });
        mounted.root = createRoot(mounted.container);
        render();

        expect(seen.latest?.returned).toBeUndefined();
    });

    it("names where words the person did not type came from, and says so when the server refuses them", async () => {
        draft = createDraftStore();
        draft.fill("Try the other fixture", "suggestion");
        answers.push({ error: "not_allowed", ok: false });
        render();
        await add();

        expect(sentInputs).toEqual([{ draftFrom: "suggestion", requestId: expect.any(String), text: "Try the other fixture" }]);
        expect(noticeNow()).toBe(text.notTypedWords);
        expect(draft.get()).toBe("Try the other fixture");
        expect(draft.draftFrom()).toBe("suggestion");
    });

    it("reads a post that throws as a lost answer, never leaving the add out", async () => {
        answers.push(Promise.reject(new Error("boom")));
        render();
        await add();

        expect(noticeNow()).toBe(text.mayBeTaken);
        expect(draft.get()).toBe("go left");
        expect(seen.latest?.composerAction()?.isAdding).toBe(false);
    });

    it("sends nothing for an empty box", async () => {
        draft = createDraftStore("  ");
        render();
        await add();

        expect(sentInputs).toEqual([]);
    });
});
