import { beforeEach, describe, expect, it, vi } from "vitest";

import type { JumpEvent, JumpInput, ListView, OwnOrder } from "./message-jump";
import { createMessageJump, stepsUp } from "./message-jump";

const HEIGHT = 600;

const viewAt = (tops: Record<string, number>): ListView => {
    return {
        height: HEIGHT,
        isAtEnd: false,
        isOnScreen: (id) => (tops[id] ?? Infinity) < HEIGHT && (tops[id] ?? -Infinity) > -50,
        topOf: (id) => tops[id],
    };
};

describe(stepsUp, () => {
    it("counts up from a message, and is undefined while too few are loaded or the message is gone", () => {
        expect(stepsUp(["a", "b", "c"], "c", 2)).toBe("a");
        expect(stepsUp(["b", "c"], "c", 2)).toBeUndefined();
        expect(stepsUp(["a", "b"], "c", 1)).toBeUndefined();
    });
});

const settled = async () => {
    await new Promise((resolve) => {
        setImmediate(resolve);
    });
};

describe(createMessageJump, () => {
    /** A chat of messages 1,000 points apart, of which the screen's rows can be ahead of the list's. */
    const chat = {
        events: [] as JumpEvent[],
        held: [] as string[],
        order: { hasOlder: false, ids: [], isWhole: true } as OwnOrder,
        /** The older pages left, newest first: the person's messages in each. */
        pages: [] as string[][],
        readOlder: vi.fn<JumpInput["readOlder"]>(),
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
            },
            onEvent: (event) => {
                chat.events.push(event);
            },
            read: () => chat.order,
            readOlder: chat.readOlder,
            ...over,
        };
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
        chat.readOlder.mockReset().mockImplementation(async (isEnough) => {
            while (chat.pages.length > 0 && !isEnough(chat.order.ids)) {
                const page = chat.pages.shift() ?? [];

                // eslint-disable-next-line no-await-in-loop -- a page takes its time
                await settled();
                chat.order = { hasOlder: chat.pages.length > 0, ids: [...page, ...chat.order.ids], isWhole: chat.pages.length === 0 };
                // The screen renders the page, before the fill has ended.
                jump.update(input());
            }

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
        jump.letGo();
        await landLast();
        expect(chat.held).toStrictEqual(["b"]);
    });

    it("counts from where the person has scrolled to, not from the last jump", async () => {
        await open(["a", "b", "c", "d"], { top: 3000 });
        await tap("previous");
        jump.letGo();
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

    /** A fill the test ends by itself, with these messages above the loaded ones. */
    const heldFill = () => {
        const held = Promise.withResolvers<boolean>();

        chat.readOlder.mockImplementationOnce(async () => await held.promise);

        return async (ids: string[], isRead = true) => {
            chat.order = { hasOlder: false, ids: [...ids, ...chat.order.ids], isWhole: true };
            held.resolve(isRead);
            await settled();
        };
    };
    const kinds = () => chat.events.map(({ kind }) => kind);

    it("reads older messages at the oldest loaded one until there is one of the person's, goes on to it, and reads no further", async () => {
        chat.pages = [[], ["x", "y"], ["w"]];
        await open(["a"], { hasOlder: true });

        jump.move("previous");
        await vi.waitFor(() => {
            expect(wentTo()).toStrictEqual(["y"]);
        });
        await settled();

        expect(chat.pages).toStrictEqual([["w"]]);
        expect(kinds()).toStrictEqual(["looking", "went"]);
    });

    it("takes a second tap while older messages are read as one message more, and a tap down as one less", async () => {
        const end = heldFill();

        await open(["a"], { hasOlder: true });
        await tap("previous");
        await tap("previous");
        await tap("previous");
        await tap("next");
        expect(jump.getState().isLooking).toBe(true);
        await end(["x", "y", "z"]);

        expect(wentTo()).toStrictEqual(["y"]);
        expect(chat.readOlder).toHaveBeenCalledOnce();
    });

    it("scrolls to a message just read only once the list holds it", async () => {
        const end = heldFill();

        await open(["a"], { hasOlder: true });

        const { list } = input();

        jump.update(input({ list: { ...list, has: () => false } }));
        await tap("previous");
        await end(["x"]);
        expect(wentTo()).toStrictEqual([]);

        jump.update(input());
        await settled();
        expect(wentTo()).toStrictEqual(["x"]);
    });

    it("stops looking when the person scrolls: what was read is there, and nothing moves", async () => {
        const end = heldFill();

        await open(["a"], { hasOlder: true });
        await tap("previous");

        const [[isEnough] = []] = chat.readOlder.mock.calls;

        expect(isEnough?.(["a"])).toBe(false);
        jump.letGo();
        expect(isEnough?.(["a"])).toBe(true);
        await end(["x"]);
        jump.update(input());

        expect(wentTo()).toStrictEqual([]);
        expect(kinds()).toStrictEqual(["looking"]);
        expect(jump.getState()).toMatchObject({ isLooking: false, total: 2 });
    });

    it.each<[string, { hasOlder: boolean; isRead: boolean }, string]>([
        ["the chat begins", { hasOlder: false, isRead: true }, "first"],
        ["as much as one tap reads held none", { hasOlder: true, isRead: true }, "notFound"],
        ["the read fails", { hasOlder: true, isRead: false }, "failed"],
    ])("stays where it is, and says why, when %s", async (_name, { hasOlder, isRead }, kind) => {
        chat.readOlder.mockImplementation(async () => {
            chat.order = { ...chat.order, hasOlder };

            return isRead;
        });
        await open(["a"], { hasOlder: true });
        await tap("previous");

        expect(wentTo()).toStrictEqual([]);
        expect(kinds()).toStrictEqual(["looking", kind]);
        expect(jump.getState()).toMatchObject({ canGoUp: hasOlder, isLooking: false });
    });

    it("goes as far as there is when two taps ask for more than was read", async () => {
        const end = heldFill();

        await open(["a"], { hasOlder: true });
        await tap("previous");
        await tap("previous");
        await end(["x"], false);

        expect(wentTo()).toStrictEqual(["x"]);
        expect(kinds()).toStrictEqual(["looking", "went"]);
    });

    it("lets go of a message that is deleted, or on another branch, before the scroll there has ended", async () => {
        await open(["a", "b", "c", "d"], { top: 3000 });
        await tap("previous");
        expect(jump.isMoving()).toBe(true);

        chat.order = { hasOlder: false, ids: ["a", "b", "d"], isWhole: true };
        jump.update(input());
        await settled();

        expect(jump.isMoving()).toBe(false);
        expect(jump.getState()).toMatchObject({ currentId: "d", position: 3, total: 3 });
    });

    it("has nothing for a chat without a message of the person's, or one whose rows went with a lock", async () => {
        await open(["a", "b"], { hasOlder: true, top: 1000 });
        expect(jump.getState().total).toBe(2);

        await open([]);

        expect(jump.getState()).toMatchObject({ canGoDown: false, canGoUp: false, currentId: undefined, position: undefined, total: 0 });
        await tap("previous");
        expect(chat.scrolls).toHaveLength(0);
    });

    it("offers no way up at the first message of a whole chat, nor down at the last", async () => {
        await open(["a", "b"]);
        expect(jump.getState()).toMatchObject({ canGoDown: true, canGoUp: false, currentId: "a", isWhole: true, position: 1 });

        chat.top = 1000;
        jump.scrolled();
        expect(jump.getState()).toMatchObject({ canGoDown: false, canGoUp: true, currentId: "b", position: 2 });
    });
});
