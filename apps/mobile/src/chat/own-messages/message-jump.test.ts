import { beforeEach, describe, expect, it, vi } from "vitest";

import type { JumpEvent, JumpInput, ListView, OwnOrder } from "./message-jump";
import { createMessageJump, MAX_OLDER_PAGES, placeIn, stepsUp } from "./message-jump";

const HEIGHT = 600;

const viewAt = (tops: Record<string, number>): ListView => {
    return {
        height: HEIGHT,
        isOnScreen: (id) => (tops[id] ?? Infinity) < HEIGHT && (tops[id] ?? -Infinity) > -50,
        topOf: (id) => tops[id],
    };
};

describe(placeIn, () => {
    it("is the last message that starts above the middle of the view, and says when its start is out of sight", () => {
        expect(placeIn(["a", "b", "c"], viewAt({ a: -2000, b: -400, c: 500 }))).toStrictEqual({ id: "b", isStartAbove: true });
        expect(placeIn(["a", "b", "c"], viewAt({ a: -2000, b: 0, c: 500 }))).toStrictEqual({ id: "b", isStartAbove: false });
    });

    it("is nowhere above the first message, and skips one the list does not hold yet", () => {
        expect(placeIn(["a"], viewAt({ a: 500 }))).toStrictEqual({ id: undefined, isStartAbove: false });
        expect(placeIn(["a", "b"], viewAt({ a: -10 }))).toStrictEqual({ id: "a", isStartAbove: true });
    });
});

describe(stepsUp, () => {
    it("counts up from a message, and is undefined while too few are loaded or the message is gone", () => {
        expect(stepsUp(["a", "b", "c"], "c", 2)).toBe("a");
        expect(stepsUp(["b", "c"], "c", 2)).toBeUndefined();
        expect(stepsUp(["a", "b"], "c", 1)).toBeUndefined();
    });
});

describe(createMessageJump, () => {
    /** A chat of messages 1,000 points apart, of which the screen's rows can be ahead of the list's. */
    const chat = {
        events: [] as JumpEvent[],
        held: [] as string[],
        order: { hasOlder: false, ids: [], isWhole: true } as OwnOrder,
        /** The older pages left, newest first: the person's messages in each. */
        pages: [] as string[][],
        readOlder: vi.fn<() => Promise<boolean>>(),
        /** The scrolls that run, each ended by the test. */
        scrolls: [] as { end: () => void; id: string }[],
        top: 0,
    };
    let jump = createMessageJump();

    const topOf = (id: string): number | undefined => {
        const index = chat.order.ids.indexOf(id);

        return index === -1 ? undefined : index * 1000 - chat.top;
    };
    const input = (over: Partial<JumpInput> = {}): JumpInput => {
        return {
            isReadingOlder: false,
            list: {
                has: (id) => chat.order.ids.includes(id),
                hold: (id) => {
                    chat.held.push(id);
                },
                measure: () => viewAt(Object.fromEntries(chat.order.ids.map((id, index) => [id, index * 1000 - chat.top]))),
                scrollTo: async (id) => {
                    await new Promise<void>((resolve) => {
                        chat.scrolls.push({ end: resolve, id });
                    });
                },
                scrollToEnd: () => {},
            },
            onEvent: (event) => {
                chat.events.push(event);
            },
            read: () => chat.order,
            readOlder: chat.readOlder,
            ...over,
        };
    };
    const settled = async () => {
        await new Promise((resolve) => {
            setImmediate(resolve);
        });
    };
    const tap = async (direction: "next" | "previous") => {
        jump.move(direction);
        await settled();
    };
    const wentTo = () => chat.scrolls.map(({ id }) => id);
    const landLast = async () => {
        const last = chat.scrolls.at(-1);

        chat.top += topOf(last?.id ?? "") ?? 0;
        last?.end();
        await settled();
    };
    /** Opens a chat scrolled to `top`. */
    const open = async (ids: string[], { hasOlder = false, top = 0 }: { hasOlder?: boolean; top?: number } = {}) => {
        chat.order = { hasOlder, ids, isWhole: !hasOlder };
        chat.top = top;
        jump.update(input());
        await settled();
    };

    beforeEach(() => {
        jump = createMessageJump();
        Object.assign(chat, { events: [], held: [], pages: [], scrolls: [] });
        chat.readOlder.mockReset().mockImplementation(async () => {
            const page = chat.pages.shift() ?? [];

            chat.order = { hasOlder: chat.pages.length > 0, ids: [...page, ...chat.order.ids], isWhole: chat.pages.length === 0 };

            return true;
        });
    });

    it("goes to the start of the question being answered first, then to the one before it", async () => {
        await open(["a", "b", "c"], { top: 1500 });

        await tap("previous");
        await landLast();
        await tap("previous");

        expect(wentTo()).toStrictEqual(["b", "a"]);
    });

    it("moves two messages for two quick taps, while the first scroll still runs", async () => {
        await open(["a", "b", "c", "d"], { top: 3000 });

        await tap("previous");
        await tap("previous");

        expect(wentTo()).toStrictEqual(["c", "b"]);
        expect(jump.getState()).toMatchObject({ position: 2, total: 4 });
    });

    it("says where it went", async () => {
        await open(["a", "b"], { hasOlder: true, top: 1000 });

        await tap("previous");

        expect(chat.events).toStrictEqual([{ id: "a", isWhole: false, kind: "went", position: 1, total: 2 }]);
    });

    it("holds the message it went to, and nothing once the person has scrolled", async () => {
        await open(["a", "b", "c"], { top: 2000 });

        await tap("previous");
        expect(jump.isMoving()).toBe(true);
        await landLast();
        expect(chat.held).toStrictEqual(["b"]);
        expect(jump.isMoving()).toBe(false);

        await tap("previous");
        jump.readerScrolled();
        await landLast();
        expect(chat.held).toStrictEqual(["b"]);
    });

    it("counts from where the person has scrolled to, not from the last jump", async () => {
        await open(["a", "b", "c", "d"], { top: 3000 });
        await tap("previous");
        jump.readerScrolled();
        chat.top = 1000;

        await tap("previous");

        expect(wentTo()).toStrictEqual(["c", "a"]);
    });

    it("counts from a message near the end that the list could not bring to its top", async () => {
        await open(["a", "b", "c"], { top: 0 });
        jump.go("c");
        await settled();
        // The end of the chat: "c" is on screen, below the reading line.
        chat.top = 1600;
        chat.scrolls.at(-1)?.end();
        await settled();

        await tap("previous");

        expect(wentTo()).toStrictEqual(["c", "b"]);
    });

    it("reads older messages at the oldest loaded one until there is one of the person's, and goes on to it", async () => {
        chat.pages = [[], ["x", "y"]];
        await open(["a"], { hasOlder: true });

        await tap("previous");

        expect(chat.readOlder).toHaveBeenCalledTimes(2);
        expect(wentTo()).toStrictEqual(["y"]);
        expect(chat.events.map(({ kind }) => kind)).toStrictEqual(["looking", "went"]);
    });

    it("takes a second tap while older messages are read as one message more, and a tap down as one less", async () => {
        const read = Promise.withResolvers<void>();

        chat.readOlder.mockImplementationOnce(async () => {
            await read.promise;
            chat.order = { hasOlder: false, ids: ["x", "y", "z", "a"], isWhole: true };

            return true;
        });
        await open(["a"], { hasOlder: true });

        await tap("previous");
        await tap("previous");
        await tap("previous");
        await tap("next");
        expect(jump.getState().isLooking).toBe(true);
        read.resolve();
        await settled();

        expect(wentTo()).toStrictEqual(["y"]);
        expect(chat.readOlder).toHaveBeenCalledOnce();
    });

    it("waits for a read of the screen's own instead of starting a second one", async () => {
        await open(["a"], { hasOlder: true });
        jump.update(input({ isReadingOlder: true }));

        await tap("previous");
        expect(chat.readOlder).not.toHaveBeenCalled();

        chat.order = { hasOlder: true, ids: ["x", "a"], isWhole: false };
        jump.update(input());
        await settled();

        expect(chat.readOlder).not.toHaveBeenCalled();
        expect(wentTo()).toStrictEqual(["x"]);
    });

    it("scrolls to a message just read only once the list holds it", async () => {
        chat.pages = [["x"]];
        await open(["a"], { hasOlder: true });

        const { list } = input();

        jump.update(input({ list: { ...list, has: () => false } }));
        await tap("previous");
        expect(wentTo()).toStrictEqual([]);

        jump.update(input());
        await settled();
        expect(wentTo()).toStrictEqual(["x"]);
    });

    it("stops looking when the person scrolls: what was read is there, and nothing moves", async () => {
        const read = Promise.withResolvers<void>();

        chat.readOlder.mockImplementationOnce(async () => {
            await read.promise;
            chat.order = { hasOlder: true, ids: ["x", "a"], isWhole: false };

            return true;
        });
        await open(["a"], { hasOlder: true });
        await tap("previous");
        jump.readerScrolled();
        read.resolve();
        await settled();
        jump.update(input());

        expect(wentTo()).toStrictEqual([]);
        expect(jump.getState()).toMatchObject({ isLooking: false, total: 2 });
    });

    it("gives up after a bounded number of pages, and says so", async () => {
        chat.pages = Array.from({ length: MAX_OLDER_PAGES + 5 }, () => []);
        await open(["a"], { hasOlder: true });

        await tap("previous");

        expect(chat.readOlder).toHaveBeenCalledTimes(MAX_OLDER_PAGES);
        expect(chat.events.at(-1)).toStrictEqual({ kind: "notFound" });
        expect(jump.getState()).toMatchObject({ canGoUp: true, isLooking: false });
    });

    it.each([
        ["the chat begins", [[]], true, "first"],
        ["the read fails", [["x"]], false, "failed"],
    ] as const)("stays where it is when %s", async (_name, pages, isRead, kind) => {
        chat.pages = pages.map((page) => [...page]);

        if (!isRead) {
            chat.readOlder.mockResolvedValue(false);
        }

        await open(["a"], { hasOlder: true });
        await tap("previous");

        expect(wentTo()).toStrictEqual([]);
        expect(chat.events.at(-1)).toStrictEqual({ kind });
        expect(jump.getState().isLooking).toBe(false);
    });

    it("goes as far as there is when two taps ask for more than the chat has", async () => {
        chat.pages = [["x"]];
        await open(["a"], { hasOlder: true });

        jump.move("previous");
        jump.move("previous");
        await settled();

        expect(wentTo()).toStrictEqual(["x"]);
    });

    it("counts from the screen again when the message it went to is deleted or on another branch", async () => {
        await open(["a", "b", "c", "d"], { top: 3000 });
        await tap("previous");
        await landLast();

        chat.order = { hasOlder: false, ids: ["a", "b", "d"], isWhole: true };
        jump.update(input());
        await settled();

        expect(jump.getState()).toMatchObject({ position: 3, total: 3 });
        expect(jump.isMoving()).toBe(false);
    });

    it("has nothing for a chat without a message of the person's, or one whose rows went with a lock", async () => {
        await open(["a", "b"], { hasOlder: true, top: 1000 });
        expect(jump.getState().total).toBe(2);

        await open([]);

        expect(jump.getState()).toStrictEqual({ canGoDown: false, canGoUp: false, isLooking: false, isWhole: true, position: undefined, total: 0 });
        await tap("previous");
        expect(chat.scrolls).toHaveLength(0);
    });

    it("offers no way up at the first message of a whole chat, nor down at the last", async () => {
        await open(["a", "b"]);
        expect(jump.getState()).toMatchObject({ canGoDown: true, canGoUp: false, isWhole: true, position: 1 });

        chat.top = 1000;
        jump.scrolled();
        expect(jump.getState()).toMatchObject({ canGoDown: false, canGoUp: true, position: 2 });
    });
});
