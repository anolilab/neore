/** The save button says what the save is doing, not only whether something is unsaved. */

// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useSyncStore } from "../../stores/sync-store";
import SaveButton from "./save-button";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { date: () => "12:00:05" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});
vi.mock("@ui/components/tooltip", () => {
    return {
        Tooltip: ({ children }: { children: unknown }) => children,
        TooltipContent: () => null,
        TooltipTrigger: ({ render: element }: { render: unknown }) => element,
    };
});

afterEach(() => {
    cleanup();
    useSyncStore.getState().reset();
});

const show = (isDirty: boolean) => {
    const onSave = vi.fn();

    render(<SaveButton isDirty={isDirty} onSave={onSave} />);

    return onSave;
};

const say = (status: { attempt: number; phase: "failed" | "offline" | "pending" | "retrying" | "saved" | "saving"; retryAt: number | null }): void => {
    act(() => {
        useSyncStore.getState().set({ ...status, conflicts: [] });
    });
};

describe("the save button", () => {
    it("is 'Saved' and off when nothing is unsaved, and 'Save' when something is", () => {
        show(false);

        expect((screen.getByRole("button", { name: "Saved" }) as HTMLButtonElement).disabled).toBe(true);

        cleanup();
        show(true);

        expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(false);
    });

    it("says it is saving, and announces a save that is being tried again, which stays pressable", () => {
        const onSave = show(true);

        say({ attempt: 0, phase: "saving", retryAt: null });

        expect(screen.getByRole("button", { name: "Saving…" })).toBeTruthy();

        say({ attempt: 2, phase: "retrying", retryAt: Date.now() + 2000 });

        const button = screen.getByRole("button", { name: "Not saved, trying again" }) as HTMLButtonElement;

        button.click();

        expect(onSave).toHaveBeenCalledTimes(1);
        expect(screen.getByRole("status").textContent).toBe("Not saved, trying again");
    });

    it("says it is offline, and lets the person press Save once they are back", () => {
        show(true);
        say({ attempt: 0, phase: "offline", retryAt: null });

        expect(screen.getByRole("button", { name: "Not saved, offline" })).toBeTruthy();
        expect(screen.getByRole("status").textContent).toBe("Not saved, offline");
    });

    it("says so when nothing will mend the save, and still lets the person try", () => {
        show(true);
        say({ attempt: 0, phase: "failed", retryAt: null });

        expect((screen.getByRole("button", { name: "Not saved" }) as HTMLButtonElement).disabled).toBe(false);
    });
});
