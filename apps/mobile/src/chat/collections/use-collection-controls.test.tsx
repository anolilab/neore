// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CollectionRow, ThreadRow } from "@/offline/types";

import type { CollectionChange } from "./use-collection-controls";
import { RESTORE_OFFER_MS, useCollectionControls } from "./use-collection-controls";

const { alert, mutation } = vi.hoisted(() => {
    return { alert: vi.fn(), mutation: vi.fn() };
});

// eslint-disable-next-line no-restricted-syntax -- there is nothing to inject: the hook imports the client itself
vi.mock(
    import("@/lib/lunora"),
    () =>
        ({
            getClient: () => {
                return { mutation };
            },
        }) as never,
);

// The native primitives as plain DOM elements; react-native's own cannot load in Node.
// eslint-disable-next-line no-restricted-syntax -- there is nothing to inject: the hook's sheets import the primitives themselves
vi.mock(
    import("react-native"),
    () =>
        ({
            Alert: { alert },
            Modal: ({ children }: { children: ReactNode }) => <div>{children}</div>,
            Pressable: ({ children, onPress }: { children: ReactNode; onPress?: () => void }) => (
                <button onClick={onPress} type="button">
                    {children}
                </button>
            ),
            StyleSheet: { absoluteFill: {} },
            Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
            TextInput: () => <input />,
            View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
        }) as never,
);

type Controls = ReturnType<typeof useCollectionControls>;

const release: CollectionRow = { color: "blue", id: "c1", name: "Release", syncedAt: 1, updatedAt: 1 };
const members: ThreadRow[] = ["a", "b", "c"].map((id) => {
    return { collectionId: "c1", id, status: "finish", syncedAt: 1, title: id, updatedAt: 1 };
});

const mounted: Root[] = [];

beforeEach(() => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers();
    alert.mockReset();
    mutation.mockReset();
});

afterEach(() => {
    act(() => {
        for (const root of mounted) {
            root.unmount();
        }
    });
    mounted.length = 0;
    vi.useRealTimers();
});

const mount = (props: { canWrite?: boolean; selection?: string[]; threads?: ThreadRow[] } = {}) => {
    const onChange = vi.fn<(change: CollectionChange) => void>();
    const notify = vi.fn<(message: string) => void>();
    const latest: { controls?: Controls } = {};
    const Probe = () => {
        const controls = useCollectionControls({
            canWrite: props.canWrite ?? true,
            collections: [release],
            notify,
            onChange,
            selection: new Set(props.selection),
            threads: props.threads ?? members,
        });

        useEffect(() => {
            latest.controls = controls;
        });

        return <div>{controls.overlays}</div>;
    };
    const container = document.createElement("div");
    const root = createRoot(container);

    mounted.push(root);
    act(() => {
        root.render(<Probe />);
    });

    return { container, latest, notify, onChange };
};

/** The confirm button of the last alert the hook raised. */
const confirmAlert = async () => {
    const buttons = alert.mock.calls.at(-1)?.[2] as { onPress?: () => unknown; style?: string }[];
    const confirm = buttons.find((button) => button.style !== "cancel");

    await act(async () => {
        await confirm?.onPress?.();
    });
};

describe(useCollectionControls, () => {
    it("wakes every snoozed chat of a collection with one online-only call, and offers it only while one is snoozed", async () => {
        // A snooze that ended, and an archived chat's, leave nothing to wake.
        const asleep = members.map((thread, index) => {
            return { ...thread, snoozedUntil: index === 0 ? Date.now() - 1 : Date.now() + 1000, status: index === 0 ? "finish" : "archived" };
        });
        const plain = mount({ threads: asleep });

        act(() => {
            plain.latest.controls?.openMenu?.(release);
        });

        expect(plain.container.textContent).not.toContain("Wake all");

        const snoozed = members.map((thread) => {
            return { ...thread, snoozedUntil: Date.now() + 1000 };
        });
        const { container, latest, notify, onChange } = mount({ threads: snoozed });

        mutation.mockResolvedValue({ unsnoozed: ["a"] });
        act(() => {
            latest.controls?.openMenu?.(release);
        });
        await act(async () => {
            [...container.querySelectorAll("button")].find((button) => button.textContent === "Wake all")?.click();
            await Promise.resolve();
        });

        expect(mutation).toHaveBeenCalledExactlyOnceWith(expect.anything(), { chosenAt: expect.any(Number) as number, collectionId: "c1" }, { onlineOnly: true });
        expect(onChange).toHaveBeenCalledWith({ kind: "reread" });
        expect(notify).toHaveBeenCalledWith("Snooze ended");
    });

    it("asks before it archives, and sends nothing until the person confirms", () => {
        const { container, latest } = mount();

        act(() => {
            latest.controls?.openMenu?.(release);
        });

        const archive = [...container.querySelectorAll("button")].find((button) => button.textContent === "Archive all");

        act(() => {
            archive?.click();
        });

        expect(alert).toHaveBeenCalledTimes(1);
        expect(alert.mock.calls[0]?.[1]).toContain("Chats in this collection: 3");
        expect(mutation).not.toHaveBeenCalled();
    });

    it("archives with one online-only call, tells what was skipped, and offers Restore all for ten seconds", async () => {
        const { container, latest, notify, onChange } = mount();

        mutation.mockResolvedValue({ archived: ["a", "b"], batchAt: 77, skipped: [{ code: "running", threadId: "c" }] });
        act(() => {
            latest.controls?.openMenu?.(release);
        });
        act(() => {
            [...container.querySelectorAll("button")].find((button) => button.textContent === "Archive all")?.click();
        });
        await confirmAlert();

        expect(mutation).toHaveBeenCalledTimes(1);
        expect(mutation.mock.calls[0]?.[2]).toStrictEqual({ onlineOnly: true });
        expect(onChange).toHaveBeenCalledWith({ ids: ["a", "b"], kind: "archived" });
        expect(notify).toHaveBeenCalledWith("Archived: 2. Skipped: 1.\nstill running: 1");
        expect(latest.controls?.offer).toEqual({ batchAt: 77, collectionId: "c1" });

        act(() => {
            vi.advanceTimersByTime(RESTORE_OFFER_MS);
        });

        expect(latest.controls?.offer).toBeUndefined();
    });

    it("offers no Restore all when nothing was archived", async () => {
        const { container, latest } = mount();

        mutation.mockResolvedValue({ archived: [], batchAt: 77, skipped: [{ code: "locked", threadId: "a" }] });
        act(() => {
            latest.controls?.openMenu?.(release);
        });
        act(() => {
            [...container.querySelectorAll("button")].find((button) => button.textContent === "Archive all")?.click();
        });
        await confirmAlert();

        expect(latest.controls?.offer).toBeUndefined();
    });

    it("says that nothing was archived when the call fails, and offers nothing", async () => {
        const { container, latest, notify, onChange } = mount();

        mutation.mockRejectedValue(new Error("write conflict"));
        act(() => {
            latest.controls?.openMenu?.(release);
        });
        act(() => {
            [...container.querySelectorAll("button")].find((button) => button.textContent === "Archive all")?.click();
        });
        await confirmAlert();

        expect(notify).toHaveBeenCalledWith("Nothing was archived. Try again.");
        expect(onChange).not.toHaveBeenCalled();
        expect(latest.controls?.offer).toBeUndefined();
    });

    it("restores the batch it archived, with the batch's own stamp", async () => {
        const { container, latest, notify } = mount();

        mutation.mockResolvedValueOnce({ archived: ["a"], batchAt: 77, skipped: [] });
        act(() => {
            latest.controls?.openMenu?.(release);
        });
        act(() => {
            [...container.querySelectorAll("button")].find((button) => button.textContent === "Archive all")?.click();
        });
        await confirmAlert();

        mutation.mockResolvedValueOnce({ restored: ["a"] });
        await act(async () => {
            await latest.controls?.restore();
        });

        expect(mutation.mock.calls[1]?.[1]).toEqual({ batchAt: 77, collectionId: "c1" });
        expect(notify).toHaveBeenLastCalledWith("Restored: 1");
        expect(latest.controls?.offer).toBeUndefined();
    });

    it("sends one call for two quick presses of Restore all, and offers no menu while a call is out", async () => {
        const { container, latest } = mount();

        mutation.mockResolvedValueOnce({ archived: ["a"], batchAt: 77, skipped: [] });
        act(() => {
            latest.controls?.openMenu?.(release);
        });
        act(() => {
            [...container.querySelectorAll("button")].find((button) => button.textContent === "Archive all")?.click();
        });
        await confirmAlert();

        const answer = Promise.withResolvers<unknown>();

        mutation.mockReturnValueOnce(answer.promise);
        act(() => {
            latest.controls?.restore();
            latest.controls?.restore();
        });

        expect(mutation).toHaveBeenCalledTimes(2);
        expect(latest.controls?.openMenu).toBeUndefined();

        await act(async () => {
            answer.resolve({ restored: ["a"] });
        });

        expect(latest.controls?.openMenu).toBeDefined();
    });

    it("files the picked chats in the chosen collection with one call", async () => {
        const { container, latest, onChange } = mount({ selection: ["a", "b"] });

        mutation.mockResolvedValue({ applied: ["a", "b"], refused: [] });
        act(() => {
            latest.controls?.openPicker?.();
        });
        await act(async () => {
            [...container.querySelectorAll("button")].find((button) => button.textContent === "Release")?.click();
        });

        expect(mutation).toHaveBeenCalledTimes(1);
        expect(mutation.mock.calls[0]?.[1]).toEqual({ collectionId: "c1", threadIds: ["a", "b"] });
        expect(onChange).toHaveBeenCalledWith({ ids: ["a", "b"], kind: "filed" });
    });

    it("offers no menu and no picker while the person cannot write", () => {
        const { latest } = mount({ canWrite: false });

        expect(latest.controls?.openMenu).toBeUndefined();
        expect(latest.controls?.openPicker).toBeUndefined();
    });
});
