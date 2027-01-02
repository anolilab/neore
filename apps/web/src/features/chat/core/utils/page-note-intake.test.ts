import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { initialSplitLayout } from "@/features/chat/split/split-layout";
import { useSplitLayoutStore } from "@/features/chat/split/split-layout-store";

import { samplePageNote } from "./page-note.test-kit";
import { readPageNoteBatch } from "./page-note-batch";
import { takeInPageNotes } from "./page-note-intake";
import type { PageNotesRequest } from "./page-note-requests";
import { PAGE_NOTES_TAKE_MS, pageNotesChannel, resetPageNotesForTests } from "./page-note-requests";

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0]);

const note = (words = "Wrong colour") => {
    const { page, spot } = samplePageNote(1);

    return { note: words, page, picture: { data: JPEG, height: 200, width: 320 }, spot };
};

const batch = (notes: unknown[] = [note()]) => {
    return { id: "batch-1", notes };
};

const intake = (overrides: Partial<Parameters<typeof takeInPageNotes>[1]> = {}) => {
    return {
        accountAtStart: "user-1",
        currentAccount: () => "user-1",
        isSignedIn: true,
        openNewChat: vi.fn(async () => {}),
        pathname: "/chat",
        ...overrides,
    };
};

/** Takes what is asked, as a composer would, and says `added`. */
const composer = (target: string | undefined, taken: PageNotesRequest[]) =>
    pageNotesChannel.consume(
        (request) => {
            taken.push(request);
            request.answer("added");
        },
        (request) => request.threadId === target,
    );

const stops: (() => void)[] = [];

beforeEach(() => {
    useSplitLayoutStore.setState({ layout: initialSplitLayout() });
});

afterEach(() => {
    for (const stop of stops) {
        stop();
    }

    stops.length = 0;

    resetPageNotesForTests();
    vi.useRealTimers();
});

describe("a batch from the desktop app", () => {
    it("is read field by field", () => {
        expect(readPageNoteBatch(batch())?.notes).toEqual([
            { note: "Wrong colour", page: samplePageNote(1).page, picture: JPEG, spot: samplePageNote(1).spot },
        ]);
    });

    it("is refused whole when any part of it is over a bound", () => {
        const big = new Uint8Array(1024 * 1024 + 1);

        big.set(JPEG);

        const most = new Uint8Array(1024 * 1024);

        most.set(JPEG);

        for (const value of [
            undefined,
            { id: "batch-1" },
            batch([]),
            batch(Array.from({ length: 11 }, () => note())),
            batch([note(), note(" ")]),
            batch([note("a".repeat(2001))]),
            batch([{ ...note(), picture: { data: big, height: 1, width: 1 } }]),
            batch([{ ...note(), picture: { data: new Uint8Array([1, 2, 3]), height: 1, width: 1 } }]),
            batch([{ ...note(), picture: { data: "data:image/jpeg;base64,", height: 1, width: 1 } }]),
            batch([{ ...note(), page: { address: "ftp://shop.example/", title: "" } }]),
            batch([{ ...note(), spot: { ...note().spot, path: "a".repeat(301) } }]),
            { ...batch(), id: "x".repeat(101) },
        ]) {
            expect(readPageNoteBatch(value)).toBeUndefined();
        }

        // Ten pictures of a megabyte each are the most.
        const megabyte = { ...note(), picture: { data: most, height: 1, width: 1 } };
        const ten = Array.from({ length: 10 }, () => {
            return { ...megabyte };
        });

        expect(readPageNoteBatch(batch(ten))).toBeDefined();
    });

    it("that is no batch is answered as not added, never with its words", async () => {
        await expect(takeInPageNotes({ id: "batch-9", notes: "<b>" }, intake())).resolves.toEqual({ id: "batch-9", result: "invalid" });
        await expect(takeInPageNotes("?", intake())).resolves.toBeUndefined();
    });

    it("is not taken signed out, or across an account switch", async () => {
        await expect(takeInPageNotes(batch(), intake({ isSignedIn: false }))).resolves.toEqual({ id: "batch-1", result: "signed-out" });
        await expect(takeInPageNotes(batch(), intake({ currentAccount: () => "user-2" }))).resolves.toEqual({ id: "batch-1", result: "no-box" });
    });

    it("goes to the chat of the focused pane and not its neighbour", async () => {
        const { dispatch } = useSplitLayoutStore.getState();

        dispatch({ threadId: "left", type: "open" });
        dispatch({ threadId: "right", type: "openBeside" });

        const focused = useSplitLayoutStore.getState().layout;
        const inFocus = focused.panes[focused.focus]?.tabs.at(-1);
        const other = inFocus === "left" ? "right" : "left";
        const taken: PageNotesRequest[] = [];
        const ignored: PageNotesRequest[] = [];

        stops.push(composer(other, ignored), composer(inFocus, taken));

        await expect(takeInPageNotes(batch(), intake({ pathname: `/chat/${other}` }))).resolves.toEqual({ id: "batch-1", result: "added" });
        expect(taken).toHaveLength(1);
        expect(ignored).toHaveLength(0);
    });

    it("goes to the chat in the address, else the new chat, which opens from anywhere else", async () => {
        const taken: PageNotesRequest[] = [];
        const chat: PageNotesRequest[] = [];

        stops.push(composer("t-7", chat), composer(undefined, taken));

        const openNewChat = vi.fn(async () => {});

        await takeInPageNotes(batch(), intake({ openNewChat, pathname: "/chat/t-7" }));
        await takeInPageNotes(batch(), intake({ openNewChat, pathname: "/chat/" }));
        expect(openNewChat).not.toHaveBeenCalled();

        await takeInPageNotes(batch(), intake({ openNewChat, pathname: "/develop/issues" }));

        expect(openNewChat).toHaveBeenCalledOnce();
        expect(chat).toHaveLength(1);
        expect(taken).toHaveLength(2);
    });

    it("is answered `no-box` when no composer takes it in time, and is not left for one that opens later", async () => {
        vi.useFakeTimers();

        const answer = takeInPageNotes(batch(), intake());

        await vi.advanceTimersByTimeAsync(PAGE_NOTES_TAKE_MS);
        await expect(answer).resolves.toEqual({ id: "batch-1", result: "no-box" });

        const late: PageNotesRequest[] = [];

        stops.push(composer(undefined, late));

        expect(late).toHaveLength(0);
    });
});
