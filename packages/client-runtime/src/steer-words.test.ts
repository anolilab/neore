import { describe, expect, it } from "vitest";

import type { HostSendResult } from "./host-send";
import {
    appendParagraph,
    createSteerWords,
    givesBackWords,
    prependParagraph,
    settleDelivery,
    STEER_GRACE_MS,
    STEER_WATCH_MS,
    steerMayBeTaken,
    steerStillWatched,
    steerVerdictOf,
    withoutParagraph,
    withoutSentPrefix,
} from "./steer-words";

const make = () => {
    let counter = 0;

    return createSteerWords(() => {
        counter += 1;

        return `id-${String(counter)}`;
    });
};

const sentWith = (...answers: HostSendResult[]) => {
    const sent: { requestId: string; steer: true; text: string; threadId: string }[] = [];
    const send = async (input: { requestId: string; steer: true; text: string; threadId: string }): Promise<HostSendResult> => {
        sent.push(input);

        return answers.shift() ?? { ok: true };
    };

    return { send, sent };
};

describe("the request id of words sent into a running turn", () => {
    it("is the same for a retry of the same words, and another for other words or another thread", () => {
        const words = make();
        const first = words.requestId("t1", "go left");

        expect(words.requestId("t1", "go left")).toBe(first);
        expect(words.requestId("t2", "go left")).not.toBe(first);
    });

    it("is forgotten when other words begin, and when the words are settled", () => {
        const words = make();
        const first = words.requestId("t1", "go left");

        words.requestId("t1", "go right");
        expect(words.requestId("t1", "go left")).not.toBe(first);

        const second = words.requestId("t1", "go left");

        words.settle("t1", "go left");
        expect(words.requestId("t1", "go left")).not.toBe(second);
    });

    it("goes when the account goes", () => {
        const words = make();
        const first = words.requestId("t1", "go left");

        words.clear();
        expect(words.requestId("t1", "go left")).not.toBe(first);
    });
});

describe("words held beside a draft", () => {
    it("are the box's first paragraph, kept while the box holds them and forgotten when it does not", () => {
        const words = make();

        words.requestId("t8", "go left");

        expect(words.heldIn("t8", "go left")).toBeUndefined();
        expect(words.heldIn("t8", "go left\n\nmore")).toBe("go left");
        expect(words.heldIn("t8", "go left more")).toBeUndefined();

        words.forgetOthers("t8", "go left\n\nmore");
        expect(words.heldIn("t8", "go left\n\nmore")).toBe("go left");

        words.forgetOthers("t8", "go right\n\nmore");
        expect(words.heldIn("t8", "go left\n\nmore")).toBeUndefined();
    });
});

describe("words given back to the box", () => {
    it("keep the order they were sent in, also when they come back one at a time, and go ahead of what was typed since", () => {
        const words = make();
        const first = words.begin("t5", "go left");
        const second = words.begin("t5", "go right");

        words.giveBack("t5", second);
        expect(words.mergeReturned("t5", "and test")?.text).toBe("go right\n\nand test");

        words.giveBack("t5", first);
        expect(words.mergeReturned("t5", "go right\n\nand test")?.text).toBe("go left\n\ngo right\n\nand test");
        expect(words.mergeReturned("t5", "anything")).toBeUndefined();
    });

    it("go in front of a box that no longer starts with the words that came back before", () => {
        const words = make();
        const first = words.begin("t6", "one");
        const second = words.begin("t6", "two");

        words.giveBack("t6", second);
        words.mergeReturned("t6", "");
        words.giveBack("t6", first);

        expect(words.mergeReturned("t6", "something else")?.text).toBe("one\n\nsomething else");
    });

    it("tell their subscribers when a thread's steers change", () => {
        const words = make();
        let told = 0;
        const stop = words.subscribe(() => {
            told += 1;
        });
        const before = words.steersOf("t7");

        words.begin("t7", "go left");
        stop();
        words.begin("t7", "go right");

        expect(told).toBe(1);
        expect(words.steersOf("t7")).not.toBe(before);
    });
});

describe("what an add leaves behind", () => {
    it("tracks a taken call and settles the words' id", async () => {
        const words = make();
        const { send, sent } = sentWith({ callId: "call-1", ok: true, steered: true });
        const outcome = await words.add({ send, threadId: "t1", words: "go left" });

        expect(outcome).toMatchObject({ callId: "call-1", kind: "added" });
        expect(words.steersOf("t1")).toMatchObject([{ callId: "call-1", state: "waiting", words: "go left" }]);
        expect(words.hasAttempt("t1", "go left")).toBe(false);
        expect(sent[0]?.steer).toBe(true);
    });

    it("keeps the id of a lost answer, so the retry is the same message", async () => {
        const words = make();
        const { send, sent } = sentWith({ error: "unreachable", ok: false }, { callId: "call-1", duplicate: true, ok: true });

        expect(await words.add({ send, threadId: "t1", words: "go left" })).toMatchObject({ kind: "refused", mayBeTaken: true });
        expect(words.hasAttempt("t1", "go left")).toBe(true);
        expect(await words.add({ send, threadId: "t1", words: "go left" })).toMatchObject({ callId: "call-1", kind: "added" });
        expect(sent[1]?.requestId).toBe(sent[0]?.requestId);
    });

    it("keeps the id for an answer that does not read the first try only when there was one", async () => {
        const words = make();
        const { send } = sentWith({ error: "not_found", ok: false }, { error: "unreachable", ok: false }, { error: "not_found", ok: false });

        // A first try refused before the first try is looked for proves nothing: the id is spent.
        expect(await words.add({ send, threadId: "t1", words: "go left" })).toMatchObject({ mayBeTaken: false });
        expect(words.hasAttempt("t1", "go left")).toBe(false);

        await words.add({ send, threadId: "t1", words: "go left" });
        expect(await words.add({ send, threadId: "t1", words: "go left" })).toMatchObject({ mayBeTaken: true });
        expect(words.hasAttempt("t1", "go left")).toBe(true);
    });

    it("keeps the id of other words the app still holds, and only of those it names", async () => {
        const words = make();
        const { send, sent } = sentWith(
            { error: "unreachable", ok: false },
            { ok: true },
            { ok: true },
            { error: "unreachable", ok: false },
            { ok: true },
            { ok: true },
        );
        const add = async (text: string, keep?: string[]) => await words.add({ keep, send, threadId: "t", words: text });

        await add("in the card");
        await add("in the box", ["in the card"]);
        await add("in the card", ["in the box"]);
        await add("named by nobody");
        await add("in the box");
        await add("named by nobody");

        expect(sent[2]?.requestId).toBe(sent[0]?.requestId);
        expect(sent[5]?.requestId).not.toBe(sent[3]?.requestId);
    });

    it("tells that the turn is over and spends the id", async () => {
        const words = make();
        const { send } = sentWith({ error: "turn_not_running", ok: false });

        expect(await words.add({ send, threadId: "t1", words: "go left" })).toMatchObject({ kind: "turn_over" });
        expect(words.hasAttempt("t1", "go left")).toBe(false);
    });
});

describe("the judgement of a refusal and of the computer's word", () => {
    it("treats a lost answer, and the answers before the first try is read after an earlier try, as possibly taken", () => {
        expect(steerMayBeTaken("unreachable", false)).toBe(true);
        expect(steerMayBeTaken("not_allowed", true)).toBe(true);
        expect(steerMayBeTaken("not_allowed", false)).toBe(false);
        expect(steerMayBeTaken("offline", true)).toBe(false);
    });

    it("gives words back only for `failed`", () => {
        expect(givesBackWords("failed")).toBe(true);
        expect(givesBackWords("unknown")).toBe(false);
        expect(givesBackWords("delivered")).toBe(false);
        expect(givesBackWords(undefined)).toBe(false);
    });
});

describe("words held among other paragraphs", () => {
    it("are found wherever they stand as a paragraph, and an id follows them there", () => {
        const words = make();

        words.requestId("t3", "A");

        // Given-back words of another add landed ahead of them: A is the second paragraph, not the first.
        expect(words.heldIn("t3", "C\n\nA")).toBe("A");
        expect(words.heldIn("t3", "C\n\nA\n\nmore")).toBe("A");
        expect(words.heldIn("t3", "A\n\nC")).toBe("A");
        // A part of a paragraph is not a paragraph.
        expect(words.heldIn("t3", "C\n\nA!")).toBeUndefined();
        expect(words.heldIn("t3", "xA\n\nC")).toBeUndefined();

        words.forgetOthers("t3", "C\n\nA");
        expect(words.hasAttempt("t3", "A")).toBe(true);

        words.forgetOthers("t3", "C\n\nB");
        expect(words.hasAttempt("t3", "A")).toBe(false);
    });

    it("come out of the box where they stand, and what is around them stays", () => {
        expect(withoutParagraph("A", "A")).toBe("");
        expect(withoutParagraph("A\n\nC", "A")).toBe("C");
        expect(withoutParagraph("C\n\nA", "A")).toBe("C");
        expect(withoutParagraph("C\n\nA\n\nD", "A")).toBe("C\n\nD");
        expect(withoutParagraph("C\n\nAB", "A")).toBeUndefined();
        expect(withoutParagraph("C", "")).toBeUndefined();
    });

    it("join and cut the way both clients do", () => {
        expect(withoutSentPrefix("go left and test", "go left")).toBe("and test");
        expect(withoutSentPrefix("other", "go left")).toBe("other");
        expect(appendParagraph(undefined, "A")).toBe("A");
        expect(appendParagraph("A", "B")).toBe("A\n\nB");
        expect(prependParagraph("A", "  ")).toBe("A");
        expect(prependParagraph("A", "B")).toBe("A\n\nB");
    });
});

describe("what a delivery says of the words", () => {
    it("is a verdict only when the agent did something with them", () => {
        expect(steerVerdictOf("applied")).toBe("applied");
        expect(steerVerdictOf("handed_back")).toBe("handed_back");
        expect(steerVerdictOf("dropped")).toBe("dropped");

        for (const nothing of ["delivered", "failed", "pending", "unknown", null, undefined] as const) {
            expect(steerVerdictOf(nothing)).toBeUndefined();
        }
    });

    it("keeps a delivered call watched while its turn runs and shortly after it ends, and gives up after", () => {
        const running = { isRunning: true };

        expect(steerStillWatched({ trackedAt: 1000 }, 1000 + STEER_WATCH_MS - 1, running)).toBe(true);
        expect(steerStillWatched({ trackedAt: 1000 }, 1000 + STEER_WATCH_MS, running)).toBe(false);
        // The turn ended: its computer may still say what became of the words.
        expect(steerStillWatched({ trackedAt: 1000 }, 5000, { endedAt: 4000, isRunning: false })).toBe(true);
        expect(steerStillWatched({ trackedAt: 1000 }, 4000 + STEER_GRACE_MS, { endedAt: 4000, isRunning: false })).toBe(false);
        expect(steerStillWatched({ trackedAt: 1000 }, 2000, { isRunning: false })).toBe(false);
        expect(steerStillWatched({}, 2000, running)).toBe(false);
    });
});

describe("what is done with a steer once its call is read", () => {
    const steer = { trackedAt: 1000 };
    const running = { isRunning: true };

    it("waits for a call not yet answered, and for a delivered one while its turn runs or has just ended", () => {
        expect(settleDelivery(undefined, steer, 2000, running)).toEqual({ kind: "wait" });
        expect(settleDelivery("pending", steer, 2000, running)).toEqual({ kind: "wait" });
        expect(settleDelivery("delivered", steer, 2000, running)).toEqual({ kind: "wait" });
        expect(settleDelivery("delivered", steer, 5000, { endedAt: 4000, isRunning: false })).toEqual({ kind: "wait" });
        expect(settleDelivery("delivered", steer, 2000, { isRunning: false })).toEqual({ kind: "drop" });
        expect(settleDelivery("delivered", steer, 1000 + STEER_WATCH_MS, running)).toEqual({ kind: "drop" });
    });

    it("tells a verdict even after the turn ended, gives words back only for a call the computer never took, and forgets one it lost or one this build does not know", () => {
        expect(settleDelivery("applied", steer, 2000, running)).toEqual({ kind: "verdict", verdict: "applied" });
        expect(settleDelivery("handed_back", steer, 9000, { endedAt: 4000, isRunning: false })).toEqual({ kind: "verdict", verdict: "handed_back" });
        expect(settleDelivery("failed", steer, 2000, running)).toEqual({ kind: "give_back" });
        expect(settleDelivery("unknown", steer, 2000, running)).toEqual({ kind: "drop" });
        expect(settleDelivery("something_new" as never, steer, 2000, running)).toEqual({ kind: "drop" });
    });
});

describe("an add whose send throws, and words nobody wants back", () => {
    it("reads a thrown send as a lost answer: the words keep their id and the steer is not left sending", async () => {
        const words = make();
        const outcome = await words.add({
            send: async () => {
                throw new Error("no sign-in");
            },
            threadId: "t1",
            words: "go left",
        });

        expect(outcome).toMatchObject({ error: "unreachable", kind: "refused", mayBeTaken: true });
        expect(words.hasAttempt("t1", "go left")).toBe(true);
    });

    it("forgets returned words that are discarded, and only those", () => {
        const words = make();
        const gone = words.begin("t1", "gone");
        const kept = words.begin("t1", "kept");

        words.giveBack("t1", gone);
        words.discardReturned("t1");

        expect(words.steersOf("t1").map((steer) => steer.id)).toEqual([kept]);
    });
});
