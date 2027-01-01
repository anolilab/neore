/** What the covers do with the value, the clock, the storage and the shortcut. The copy rule and the forms need a browser: `hiding.stories.tsx`. */
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useUIStateStore } from "@/features/layout/stores/ui-state-store";
import { exactClockUser } from "@/lib/exact-clock-user-test-kit";

import { HIDING_KEY, isHiding, setHiding, useStandIn } from "../lib/hiding";
import HidingHost from "./hiding-host";
import { Private, PrivateField } from "./private";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

const ADDRESS = "ada@example.test";
const COVERED = "Email, hidden. Show it for a moment";
const COVERED_FIELD = "Email, hidden. Show it to read or edit it";

const page = (): string => document.documentElement.outerHTML;

const AddressForm = ({ address = ADDRESS, onSave }: { address?: string; onSave: (value: string) => void }) => {
    const [value, setValue] = useState(address);

    return (
        <form
            onSubmit={(event) => {
                event.preventDefault();
                onSave(value);
            }}
        >
            <PrivateField label="Email" value={value}>
                <input aria-label="Email" onChange={(event) => setValue(event.target.value)} value={value} />
            </PrivateField>
            <button type="submit">Save</button>
        </form>
    );
};

const Labelled = () => {
    const standIn = useStandIn();

    return <button aria-label={`Remove ${standIn(ADDRESS, "someone")}`} type="button" />;
};

beforeEach(() => {
    localStorage.clear();
    setHiding(false);
});

afterEach(() => {
    vi.useRealTimers();
    setHiding(false);
});

describe("hiding private details", () => {
    it("leaves the page as it is while off", () => {
        const { asFragment } = render(<Private label="Email">{ADDRESS}</Private>);

        // The text alone: no element around it.
        expect([...asFragment().childNodes].map((node) => node.nodeName)).toStrictEqual(["#text"]);
    });

    it("keeps a value out of the document, shows it on a press and covers it again after ten seconds", async () => {
        vi.useFakeTimers();

        const user = exactClockUser();

        setHiding(true);
        render(<Private label="Email">{ADDRESS}</Private>);

        // Before the covers have loaded too.
        expect(page()).not.toContain(ADDRESS);

        await act(async () => {
            await vi.dynamicImportSettled();
        });
        await user.click(screen.getByRole("button", { name: COVERED }));
        expect(screen.getByText(ADDRESS)).not.toBeNull();

        act(() => {
            vi.advanceTimersByTime(9999);
        });
        expect(page()).toContain(ADDRESS);

        act(() => {
            vi.advanceTimersByTime(1);
        });
        expect(page()).not.toContain(ADDRESS);
    });

    it("covers labels, and what is on screen already, as soon as it is turned on here or in another tab", () => {
        render(
            <>
                <Private label="Email">{ADDRESS}</Private>
                <Labelled />
            </>,
        );
        expect(screen.getByRole("button", { name: `Remove ${ADDRESS}` })).not.toBeNull();

        act(() => {
            localStorage.setItem(HIDING_KEY, "1");
            globalThis.dispatchEvent(new StorageEvent("storage", { key: HIDING_KEY }));
        });

        expect(page()).not.toContain(ADDRESS);
        expect(screen.getByRole("button", { name: "Remove someone" })).not.toBeNull();
    });

    it("is on from the first render after a reload", async () => {
        localStorage.setItem(HIDING_KEY, "1");
        vi.resetModules();

        const { Private: Reloaded } = await import("./private");

        render(<Reloaded label="Email">{ADDRESS}</Reloaded>);
        expect(page()).not.toContain(ADDRESS);
    });

    it("saves the value of a covered field, and what was typed into it", async () => {
        const user = userEvent.setup();
        const onSave = vi.fn();

        setHiding(true);
        render(<AddressForm onSave={onSave} />);

        const cover = await screen.findByRole("button", { name: COVERED_FIELD });

        expect(page()).not.toContain(ADDRESS);
        await user.click(screen.getByRole("button", { name: "Save" }));
        expect(onSave).toHaveBeenLastCalledWith(ADDRESS);

        await user.click(cover);

        const field = screen.getByRole("textbox", { name: "Email" });

        // The press put the focus into it.
        await user.keyboard("!");
        expect(field).toHaveProperty("value", `${ADDRESS}!`);
        await user.clear(field);
        // Empty and then filled under the person's hands: the field stays.
        await user.type(field, "grace@example.test");
        await user.click(screen.getByRole("button", { name: "Save" }));

        expect(onSave).toHaveBeenLastCalledWith("grace@example.test");
        expect(screen.queryByRole("textbox")).toBeNull();
    });

    it("leaves an empty field the server drew in place, focus and all, and covers it once it is left", async () => {
        const user = userEvent.setup();
        const container = document.createElement("div");
        const onRecoverableError = vi.fn();

        container.innerHTML = renderToString(<AddressForm address="" onSave={vi.fn()} />);

        document.body.appendChild(container);

        const field = screen.getByRole<HTMLInputElement>("textbox", { name: "Email" });

        field.focus();
        setHiding(true);

        const root = await act(async () => hydrateRoot(container, <AddressForm address="" onSave={vi.fn()} />, { onRecoverableError }));

        await user.keyboard(ADDRESS);
        expect(onRecoverableError).not.toHaveBeenCalled();
        expect(screen.getByRole("textbox", { name: "Email" })).toBe(field);
        expect(field.value).toBe(ADDRESS);

        await user.tab();
        expect(await screen.findByRole("button", { name: COVERED_FIELD })).toBeDefined();
        expect(page()).not.toContain(ADDRESS);
        act(() => root.unmount());
        container.remove();
    });

    it("only turns on by the shortcut, however often it is pressed, and off by the sign", async () => {
        const user = userEvent.setup();

        useUIStateStore.getState().setKeyboardShortcuts({ hideWhileSharing: "ctrl+shift+u" });
        render(<HidingHost />);

        await user.keyboard("{Control>}{Shift>}u{/Shift}{/Control}");
        expect(isHiding()).toBe(true);
        await user.keyboard("{Control>}{Shift>}u{/Shift}{/Control}");
        expect(isHiding()).toBe(true);
        expect(screen.getByRole("status").textContent).toBe("Hiding is onTurn off");

        await user.click(screen.getByRole("button", { name: "Turn off" }));
        expect(isHiding()).toBe(false);
    });
});
