// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act, Profiler, useEffect, useState } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ChunkBatcher, ShownRow } from "./chunk-batcher";
import { appendTexts, createChunkBatcher } from "./chunk-batcher";
import { deletedUserText } from "./deleted-user-text";
import type { ChatFile } from "./files/chat-files";
import type { OpenOutcome } from "./files/open-file";
import { MessageRowView } from "./message-row";

const textRenders: string[] = [];

// eslint-disable-next-line no-restricted-syntax -- the phone's files are native modules
vi.mock(import("./files/file-tools"), () => ({ chatPictures: { get: async ({ url }: { url: string }) => `file:///shown/${url.split("/").at(-1) ?? ""}` } } as never));

// eslint-disable-next-line no-restricted-syntax -- a native module; the player has its own test (`files/voice-note.test.tsx`)
vi.mock(import("./files/phone-voice-player"), () => ({ voicePlayer: { isHeld: () => false, stateOf: () => undefined, subscribe: () => () => {} } } as never));

// The native primitives as plain DOM elements; `Text` records what it rendered, so a skipped row shows as no entry.
// eslint-disable-next-line no-restricted-syntax -- react-native's primitives cannot load in Node; there is nothing to inject
vi.mock(import("react-native"), () => ({
    AccessibilityInfo: { announceForAccessibility: () => {} },
    Image: ({ source }: { source: { uri: string } }) => <img alt="" src={source.uri} />,
    Pressable: ({ accessibilityLabel, children, onPress }: { accessibilityLabel?: string; children: ReactNode; onPress?: () => void }) => (
            <button aria-label={accessibilityLabel} onClick={onPress} type="button">
                {children}
            </button>
    ),
    Text: ({ children }: { children: ReactNode }) => {
        textRenders.push(String(children));

        return <span>{children}</span>;
    },
    View: ({ children, style }: { children: ReactNode; style?: { borderStartWidth?: number; paddingStart?: number } }) => <div data-style={JSON.stringify(style ?? {})}>{children}</div>,
} as never));

const row = (id: string, text: string): ShownRow => {
    return { createdAt: 0, id, role: "assistant", shareText: text, status: "local", syncedAt: 0, text, threadId: "t", updatedAt: 0 };
};

const onShare = () => {};
const onOpenChanges = () => {};
const onOpenFile = vi.fn<(file: ChatFile) => Promise<OpenOutcome>>();
/** Commits of the chat: rows have no state of their own, so the list commits exactly when the screen renders. */
const screenRenders = { count: 0 };
/** A frame as the tests model it: 16 ms on the fake clock. */
const FRAME_MS = 16;
const wiring: { batcher?: ChunkBatcher } = {};

const countScreenRender = () => {
    screenRenders.count += 1;
};

const keepBatcher = (batcher: ChunkBatcher) => {
    wiring.batcher = batcher;
};

/** The chat screen's wiring: rows in state, a batcher that writes them once a frame, one memoised view per row. */
const Chat = ({ initial }: { initial: ShownRow[] }) => {
    const [rows, setRows] = useState(initial);
    const [batcher] = useState(() =>
        createChunkBatcher({
            apply: (texts) => {
                setRows((current) => appendTexts(current, texts));
            },
            cancelFrame: (handle) => {
                clearTimeout(handle);
            },
            requestFrame: (callback) => Number(setTimeout(callback, FRAME_MS)),
        }),
    );

    useEffect(() => {
        keepBatcher(batcher);
    }, [batcher]);

    return (
        <Profiler id="chat" onRender={countScreenRender}>
            <ul>
                {rows.map((shown) => (
                    <MessageRowView key={shown.id} onOpenChanges={onOpenChanges} onOpenFile={onOpenFile} onShare={onShare} row={shown} />
                ))}
            </ul>
        </Profiler>
    );
};

describe(MessageRowView, () => {
    const mounted: { container?: HTMLElement; root?: Root } = {};

    beforeEach(() => {
        vi.useFakeTimers();
        // React reads this to allow `act` outside a testing library.
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        mounted.container = document.createElement("div");
        mounted.root = createRoot(mounted.container);
    });

    afterEach(() => {
        wiring.batcher?.discard();
        act(() => {
            mounted.root?.unmount();
        });
        vi.useRealTimers();
        textRenders.length = 0;
        screenRenders.count = 0;
    });

    it("renders the chat once for a frame of chunks, and only the streaming row again", () => {
        act(() => {
            mounted.root?.render(<Chat initial={[row("question", "Why?"), row("older", "An earlier answer"), row("reply", "")]} />);
        });

        for (const chunk of ["Be", "cause ", "it ", "is", "."]) {
            act(() => {
                wiring.batcher?.add("reply", chunk);
            });
        }

        act(() => {
            vi.advanceTimersByTime(FRAME_MS);
        });

        expect(mounted.container?.textContent).toContain("Because it is.");
        expect(screenRenders.count).toBe(2);
        expect(textRenders.filter((text) => text === "Why?")).toHaveLength(1);
        expect(textRenders.filter((text) => text === "An earlier answer")).toHaveLength(1);
        expect(textRenders.filter((text) => text === "Because it is.")).toHaveLength(1);
    });

    it("draws a fast 14,000-character reply at most about ten times a second, each time only its own row, and ends with all of it", () => {
        const piece = "abcdefghijklmnopqrst";
        const pieces = 700;
        const everyMs = 43;
        const seconds = (pieces * everyMs) / 1000;

        act(() => {
            mounted.root?.render(<Chat initial={[row("question", "Why?"), row("older", "An earlier answer"), row("reply", "")]} />);
        });

        // One `act` per step: a single one around the whole stream would merge every update into one render.
        for (let index = 0; index < pieces; index += 1) {
            act(() => {
                wiring.batcher?.add("reply", piece);
            });
            act(() => {
                vi.advanceTimersByTime(everyMs);
            });
        }

        act(() => {
            wiring.batcher?.flush();
        });

        const replyRenders = textRenders.filter((text) => text.startsWith(piece));

        expect(mounted.container?.textContent).toContain(piece.repeat(pieces));
        expect(replyRenders.length).toBeLessThanOrEqual(Math.ceil(seconds * 10) + 2);
        expect(screenRenders.count).toBe(replyRenders.length + 1);
        expect(textRenders.filter((text) => text === "Why?")).toHaveLength(1);
        expect(textRenders.filter((text) => text === "An earlier answer")).toHaveLength(1);
    });

    it("shows an agent's files: a picture drawn from a file of ours, a document as a card that says why it could not be opened", async () => {
        const picture: ChatFile = { isImage: true, mediaType: "image/png", name: "chart.png", url: "https://api.neore.test/chart" };
        const report: ChatFile = { isImage: false, mediaType: "application/pdf", name: "report.pdf", url: "https://api.neore.test/report" };

        onOpenFile.mockResolvedValue("expired");
        await act(async () => {
            mounted.root?.render(<Chat initial={[{ ...row("reply", ""), files: [picture, report], status: "success" }]} />);
            await Promise.resolve();
        });

        // The reply is its files: nothing is still to come.
        expect(mounted.container?.textContent).not.toContain("...");
        expect(mounted.container?.querySelector("img")?.getAttribute("src")).toBe("file:///shown/chart");

        await act(async () => {
            mounted.container?.querySelector<HTMLButtonElement>("button[aria-label='File: report.pdf']")?.click();
            await Promise.resolve();
        });

        expect(onOpenFile).toHaveBeenCalledExactlyOnceWith(report);
        expect(mounted.container?.textContent).toContain("The link to this file has ended.");
    });

    it("shows what a voice note says apart from the typed text, and no waiting dots for a recording alone", () => {
        const files: ChatFile[] = [{ isImage: false, isVoiceNote: true, mediaType: "audio/wav", name: "voice-note.wav", url: "https://api.neore.test/n?sig=x" }];
        const spoken: ShownRow = { ...row("m1", ""), files, role: "user", voiceTranscript: "Move the review" };
        const container = document.createElement("div");
        const root = createRoot(container);

        act(() => root.render(<MessageRowView onOpenChanges={onOpenChanges} onOpenFile={onOpenFile} onShare={onShare} row={spoken} />));

        expect(container.textContent).toBe("Voice notePlayTranscriptMove the review");

        act(() => root.unmount());
    });

    it("neither draws nor opens a picture the server holds back, and says why", () => {
        const held: ChatFile = { held: "blocked", isImage: true, mediaType: "image/png", name: "chart.png", url: "https://api.neore.test/chart" };

        act(() => {
            mounted.root?.render(<Chat initial={[{ ...row("reply", ""), files: [held], status: "success" }]} />);
        });

        expect(mounted.container?.querySelector("img")).toBeNull();
        expect(mounted.container?.querySelector("button")).toBeNull();
        expect(mounted.container?.textContent).toContain("flagged for review");
    });
});

describe("a message whose writer's account is gone", () => {
    it("says so above the words, which stay, and nothing above any other message", () => {
        const host = document.createElement("div");
        const root = createRoot(host);
        const written: ShownRow = { ...row("m1", "still here"), role: "user" };

        act(() => root.render(<MessageRowView onOpenChanges={onOpenChanges} onOpenFile={onOpenFile} onShare={onShare} row={{ ...written, isFromDeletedUser: true }} />));

        expect(host.textContent).toContain("Deleted user");
        expect(host.textContent).toContain("still here");

        act(() => root.render(<MessageRowView onOpenChanges={onOpenChanges} onOpenFile={onOpenFile} onShare={onShare} row={written} />));

        expect(host.textContent).not.toContain("Deleted user");

        act(() => root.unmount());
    });

    it("says it in the phone's language, and in English for one it has no words for", () => {
        expect(deletedUserText("de-AT")).toBe("Gelöschter Benutzer");
        expect(deletedUserText("sv")).toBe("Deleted user");
    });
});

describe("a reply the person added words to while it ran", () => {
    it("draws their words as a divider where the agent took them, apart from the agent's own text", () => {
        const host = document.createElement("div");
        const root = createRoot(host);
        const steered: ShownRow = { ...row("m2", "on it and then done"), hostSteers: [{ at: 5, words: "go **left**" }] };

        act(() => root.render(<MessageRowView onOpenChanges={onOpenChanges} onOpenFile={onOpenFile} onShare={onShare} row={steered} />));

        const pieces = [...host.querySelectorAll("span")].map((entry) => entry.textContent);

        // The agent's text on both sides, and the person's words as typed, under a label.
        expect(pieces).toEqual(expect.arrayContaining(["on it", " and then done", "go **left**"]));
        expect(host.textContent).toContain("You added to the turn");

        act(() => root.unmount());
    });

    it("sets the divider off on the start side of the line, so a right-to-left language gets it on the right", () => {
        const host = document.createElement("div");
        const root = createRoot(host);
        const steered: ShownRow = { ...row("m4", "on it and then done"), hostSteers: [{ at: 5, words: "go left" }] };

        act(() => root.render(<MessageRowView onOpenChanges={onOpenChanges} onOpenFile={onOpenFile} onShare={onShare} row={steered} />));

        const styles = [...host.querySelectorAll<HTMLElement>("[data-style]")].map((entry) => entry.dataset.style ?? "");

        expect(styles.some((style) => style.includes("borderStartWidth") && style.includes("paddingStart"))).toBe(true);
        expect(styles.some((style) => style.includes("borderLeftWidth") || style.includes("paddingLeft"))).toBe(false);

        act(() => root.unmount());
    });

    it("draws the words added to a turn that wrote no text, with no placeholder in their place", () => {
        const host = document.createElement("div");
        const root = createRoot(host);
        const steered: ShownRow = { ...row("m3", ""), files: [], hostSteers: [{ at: 0, words: "go left" }] };

        act(() => root.render(<MessageRowView onOpenChanges={onOpenChanges} onOpenFile={onOpenFile} onShare={onShare} row={steered} />));

        expect(host.textContent).toContain("go left");
        expect(host.textContent).toContain("You added to the turn");
        expect(host.textContent).not.toContain("...");

        act(() => root.unmount());
    });
});
