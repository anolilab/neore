// @vitest-environment jsdom

/** Renders `useAddFiles` in a probe with the pickers, the file system and the system's alerts answered by the test. */
import { MAX_ATTACHED_FILES } from "@neore/backend/document-limits";
import { act, createElement, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { drainMicrotasks } from "@/lib/drain-microtasks";

import type { AttachmentList } from "./attachment-list";
import { createAttachmentList } from "./attachment-list";
import type { FileSource, PickedFile, PickOutcome } from "./pick-files";
import { useAddFiles } from "./use-add-files";

const harness = vi.hoisted(() => {
    return {
        alerts: [] as { buttons?: { onPress?: () => void; text: string }[]; message?: string; title: string }[],
        discarded: [] as string[],
        openedSettings: 0,
        /** Settles the picker that is open. */
        pick: undefined as { reject: (error: Error) => void; resolve: (outcome: unknown) => void } | undefined,
        /** Every picker opened: its source, and how many files it was told the message still takes. */
        pickers: [] as [string, number][],
    };
});

// eslint-disable-next-line no-restricted-syntax -- the lock asks through a native module; nothing leaves the app here
vi.mock(import("@/app-lock/phone-lock"), () => ({ appLock: { handOff: async <T,>(work: () => Promise<T>) => await work() } } as never));

// eslint-disable-next-line no-restricted-syntax -- react-native cannot load in Node
vi.mock(import("react-native"), () => ({
    AccessibilityInfo: { announceForAccessibility: () => {} },
    Alert: {
        alert: (title: string, message?: string, buttons?: { onPress?: () => void; text: string }[]) => {
            harness.alerts.push({ buttons, message, title });
        },
    },
    Linking: {
        openSettings: async () => {
            harness.openedSettings += 1;
        },
    },
} as never));

// eslint-disable-next-line no-restricted-syntax -- the pickers are native modules
vi.mock(import("./pick-files"), () => ({
    pickFiles: async (source: FileSource, room: number) => {
        harness.pickers.push([source, room]);

        return await new Promise((resolve, reject) => {
            harness.pick = { reject, resolve };
        });
    },
} as never));

// A picked file named `gone…` could not be read; any other weighs 10 bytes.
// eslint-disable-next-line no-restricted-syntax -- native file system
vi.mock(import("@/share-in/keep-files"), () => {
    return {
        keepFiles: async (found: ReadonlyArray<PickedFile>) => {
            return {
                files: found.filter(({ name }) => !name.startsWith("gone")).map((file) => {
                    return { ...file, size: 10 };
                }),
                unreadable: found.filter(({ name }) => name.startsWith("gone")).map(({ name }) => name),
            };
        },
    };
});

// eslint-disable-next-line no-restricted-syntax -- native file system
vi.mock(import("@/share-in/kept-files"), () => ({
    discardFile: (uri: string) => {
        harness.discarded.push(uri);
    },
} as never));

const file = (name: string, type = "text/plain"): PickedFile => {
    return { name, type, uri: `file:///${name}` };
};

/** One line for each file that was not added. */
const BOTH_NAMED = /movie\.mov.*\n.*gone\.pdf/u;

describe(useAddFiles, () => {
    const mounted: { root?: Root } = {};
    const shown: { current?: ReturnType<typeof useAddFiles> } = {};
    let attachments: AttachmentList;

    const keep = (hook: ReturnType<typeof useAddFiles>) => {
        shown.current = hook;
    };

    const Probe = () => {
        const hook = useAddFiles(attachments);

        useEffect(() => {
            keep(hook);
        });

        return null;
    };

    const press = (source: FileSource) => {
        act(() => shown.current?.add(source));
    };

    const answer = async (outcome: PickOutcome) => {
        await act(async () => {
            harness.pick?.resolve(outcome);
            await drainMicrotasks();
        });
    };

    const names = (): string[] => attachments.list().map(({ name }) => name);

    beforeEach(() => {
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        harness.alerts = [];
        harness.discarded = [];
        harness.openedSettings = 0;
        harness.pick = undefined;
        harness.pickers = [];
        attachments = createAttachmentList([{ ...file("first.txt"), size: 10 }], () => {});
        mounted.root = createRoot(document.createElement("div"));
        act(() => mounted.root?.render(createElement(Probe)));
    });

    afterEach(() => {
        act(() => mounted.root?.unmount());
    });

    it("puts what was picked after the files that are there, one picker at a time, and says so until they are in", async () => {
        press("photos");
        press("files");

        expect(harness.pickers).toStrictEqual([["photos", MAX_ATTACHED_FILES - 1]]);
        expect(shown.current?.adding).toBe("Adding files…");

        await answer({ files: [file("a.png", "image/png"), file("b.png", "image/png")], kind: "picked" });

        expect(names()).toStrictEqual(["first.txt", "a.png", "b.png"]);
        expect(shown.current?.adding).toBeUndefined();
        expect(harness.alerts).toStrictEqual([]);
    });

    it("changes nothing when the picker was closed", async () => {
        press("files");
        await answer({ files: [], kind: "picked" });

        expect(names()).toStrictEqual(["first.txt"]);
        expect(shown.current?.adding).toBeUndefined();
        expect(harness.alerts).toStrictEqual([]);
    });

    it("names a file it cannot take, deletes its copy and keeps the rest", async () => {
        press("files");
        await answer({ files: [file("movie.mov", "video/quicktime"), file("gone.pdf"), file("notes.txt")], kind: "picked" });

        expect(names()).toStrictEqual(["first.txt", "notes.txt"]);
        expect(harness.discarded).toStrictEqual(["file:///movie.mov"]);
        expect(harness.alerts).toMatchObject([{ message: expect.stringMatching(BOTH_NAMED) as string }]);
    });

    it("counts the files already attached, and opens no picker for a full message", async () => {
        const many = Array.from({ length: MAX_ATTACHED_FILES }, (_value, index) => file(`${String(index)}.txt`));

        press("files");
        await answer({ files: many, kind: "picked" });

        expect(names()).toHaveLength(MAX_ATTACHED_FILES);
        expect(harness.discarded).toStrictEqual([`file:///${String(MAX_ATTACHED_FILES - 1)}.txt`]);

        press("photos");
        await act(async () => await drainMicrotasks());

        expect(harness.pickers).toHaveLength(1);
        expect(harness.alerts.at(-1)?.title).toContain(String(MAX_ATTACHED_FILES));
        expect(shown.current?.adding).toBeUndefined();
    });

    it("offers the settings once the system no longer asks for the camera", async () => {
        press("camera");
        await answer({ canAskAgain: true, kind: "denied" });

        expect(harness.alerts).toMatchObject([{ buttons: undefined }]);

        press("camera");
        await answer({ canAskAgain: false, kind: "denied" });
        harness.alerts[1]?.buttons?.at(-1)?.onPress?.();

        expect(harness.openedSettings).toBe(1);
    });

    it("says that a picker did not open, and opens the next one", async () => {
        press("camera");
        await act(async () => {
            harness.pick?.reject(new Error("no camera"));
            await drainMicrotasks();
        });

        expect(harness.alerts).toHaveLength(1);
        expect(shown.current?.adding).toBeUndefined();

        press("photos");

        expect(harness.pickers).toHaveLength(2);
    });

    it("deletes what was picked for a chat that was left meanwhile", async () => {
        press("photos");
        act(() => mounted.root?.render(null));
        await answer({ files: [file("a.png", "image/png")], kind: "picked" });

        expect(harness.discarded).toStrictEqual(["file:///a.png"]);
        expect(names()).toStrictEqual(["first.txt"]);
    });
});
