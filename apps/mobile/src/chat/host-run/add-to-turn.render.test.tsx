// @vitest-environment jsdom

/** "Add to this turn" on the phone: the web's rules, over a fake client and a fake send. */
import type { HostSendResult } from "@neore/client-runtime";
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

describe("words added to the turn that runs, on the phone", () => {
    const mounted: { container: HTMLElement; root: Root } = {} as never;
    const seen: { latest?: Latest } = {};
    const answers: HostSendResult[] = [];
    const sentInputs: { draftFrom?: string; requestId: string; text: string }[] = [];
    const announced: string[] = [];
    let capabilities: unknown = STEERS;
    let delivery = "delivered";
    let draft: DraftStore;

    const client = (): AddToTurnClient =>
        ({
            query: async () => delivery,
            subscribe: (_ref: unknown, _args: unknown, onValue: (value: unknown) => void) => {
                onValue(capabilities);

                return () => {};
            },
        }) as never;

    const Harness = ({ isHostTurn = true }: { isHostTurn?: boolean }) => {
        const state = useAddToTurn({
            announce: (message) => {
                announced.push(message);
            },
            client,
            draft,
            isHostTurn,
            post: async (input) => {
                sentInputs.push({ requestId: input.requestId, text: input.text, ...(input.draftFrom !== undefined && { draftFrom: input.draftFrom }) });

                return answers.shift() ?? { ok: true };
            },
            text,
            threadId: "t1",
        });

        useEffect(() => {
            seen.latest = state;
        });

        return null;
    };

    const render = (isHostTurn = true) => {
        act(() => {
            mounted.root.render(<Harness isHostTurn={isHostTurn} />);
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

    beforeEach(() => {
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        vi.useFakeTimers();
        steerWords.clear();
        answers.length = 0;
        sentInputs.length = 0;
        announced.length = 0;
        capabilities = STEERS;
        delivery = "delivered";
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

    it("is offered only while a coding agent's turn runs and its computer takes words", () => {
        render();
        expect(seen.latest?.composerAction({ disabled: false, reason: undefined })).toBeDefined();

        render(false);
        expect(seen.latest?.composerAction({ disabled: false, reason: undefined })).toBeUndefined();

        capabilities = NO_STEER;
        render(true);
        expect(seen.latest?.composerAction({ disabled: false, reason: undefined })).toBeUndefined();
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
        expect(seen.latest?.givenBack).toBeUndefined();
    });

    it.each([
        ["applied", "addedToTurn"],
        ["handed_back", "runsNext"],
        ["dropped", "notAdded"],
    ] as const)("tells the sender what the agent did with the words (%s)", async (outcome, key) => {
        answers.push({ callId: "call-1", ok: true, steered: true });
        render();
        await add();
        delivery = outcome;
        await tick();

        expect(seen.latest?.notice && noticeText(seen.latest.notice, text)).toBe(text[key]);
        expect(announced).toContain(text[key]);
        expect(draft.get()).toBe("");
    });

    it("keeps the words in the box, with the reason, when the request was refused, and retries under the same id after a lost answer", async () => {
        answers.push({ error: "unreachable", ok: false }, { callId: "call-1", duplicate: true, ok: true });
        render();
        await add();

        expect(draft.get()).toBe("go left");
        expect(seen.latest?.notice && noticeText(seen.latest.notice, text)).toBe(text.mayBeTaken);

        await add();

        expect(sentInputs[1]?.requestId).toBe(sentInputs[0]?.requestId);
        expect(draft.get()).toBe("");
    });

    it("says the turn is over, and keeps the words, when it ended before they went in", async () => {
        answers.push({ error: "turn_not_running", ok: false });
        render();
        await add();

        expect(seen.latest?.notice && noticeText(seen.latest.notice, text)).toBe(text.addTurnOver);
        expect(draft.get()).toBe("go left");
    });

    it("offers words the computer never took back, and puts them in the box only when the person asks", async () => {
        answers.push({ callId: "call-1", ok: true, steered: true });
        render();
        await add();
        draft.set("and then");
        delivery = "failed";
        await tick();

        expect(seen.latest?.givenBack).toBe("go left");
        // Never merged by itself.
        expect(draft.get()).toBe("and then");

        act(() => {
            seen.latest?.putBack();
        });

        expect(draft.get()).toBe("go left\n\nand then");
        expect(seen.latest?.givenBack).toBeUndefined();
    });

    it("does not give back words the computer took and lost, which the agent may have", async () => {
        answers.push({ callId: "call-1", ok: true, steered: true });
        render();
        await add();
        delivery = "unknown";
        await tick();

        expect(seen.latest?.givenBack).toBeUndefined();
        expect(seen.latest?.notice).toBeUndefined();
    });

    it("names where words the person did not type came from, and says so when the server refuses them", async () => {
        draft = createDraftStore();
        draft.fill("Try the other fixture", "suggestion");
        answers.push({ error: "not_allowed", ok: false });
        render();
        await add();

        expect(sentInputs).toEqual([{ draftFrom: "suggestion", requestId: expect.any(String), text: "Try the other fixture" }]);
        expect(seen.latest?.notice && noticeText(seen.latest.notice, text)).toBe(text.notTypedWords);
        expect(draft.get()).toBe("Try the other fixture");
        expect(draft.draftFrom()).toBe("suggestion");
    });

    it("sends nothing for an empty box", async () => {
        draft = createDraftStore("  ");
        render();
        await add();

        expect(sentInputs).toEqual([]);
    });
});
