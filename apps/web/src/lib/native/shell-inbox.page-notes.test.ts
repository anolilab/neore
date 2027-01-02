import { beforeEach, describe, expect, it, vi } from "vitest";

const shell = vi.hoisted(() => {
    return {
        capabilities: [] as string[],
        listeners: [] as (() => void)[],
        settled: [] as unknown[],
        waiting: [] as unknown[],
    };
});

vi.mock("./bridge", () => {
    return {
        getNative: () => {
            return {
                onPageNotes: (listener: () => void) => {
                    shell.listeners.push(listener);

                    return () => {
                        shell.listeners.length = 0;
                    };
                },
                settlePageNotes: async (answer: unknown) => {
                    shell.settled.push(answer);
                },
                takePageNotes: async () => shell.waiting.shift(),
            };
        },
        hasNativeCapability: (capability: string) => shell.capabilities.includes(capability),
    };
});

const { onNativePageNotes, settleNativePageNotes } = await import("./shell-inbox");

beforeEach(() => {
    shell.capabilities = ["page-notes"];
    shell.listeners.length = 0;
    shell.settled.length = 0;
    shell.waiting.length = 0;
});

describe("page notes from the desktop app", () => {
    it("subscribes nothing without the capability, so the shell offers no pointing", () => {
        shell.capabilities = [];

        onNativePageNotes(vi.fn(), () => "user-1")();

        expect(shell.listeners).toHaveLength(0);
    });

    it("hands over a batch as it came, with the account signed in when it was taken", async () => {
        const handler = vi.fn();

        shell.waiting.push({ id: "b1" });
        onNativePageNotes(handler, () => "user-1");

        await vi.waitFor(() => expect(handler).toHaveBeenCalledWith({ id: "b1" }, "user-1"));

        shell.waiting.push({ id: "b2" });
        shell.listeners[0]?.();

        await vi.waitFor(() => expect(handler).toHaveBeenLastCalledWith({ id: "b2" }, "user-1"));
        expect(handler).toHaveBeenCalledTimes(2);
    });

    it("says what became of a batch", async () => {
        await settleNativePageNotes({ id: "b1", result: "added" });

        expect(shell.settled).toEqual([{ id: "b1", result: "added" }]);
    });
});
