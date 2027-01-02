import type { Meta, StoryObj } from "@storybook/react-vite";
import type { PropsWithChildren } from "react";
import { useState } from "react";
import { expect, fn, screen, userEvent, waitFor } from "storybook/test";

import { AlertDialog, AlertDialogAction, AlertDialogContent, AlertDialogDescription, AlertDialogTitle, AlertDialogTrigger } from "./alert-dialog";
import { Autocomplete, AutocompleteInput, AutocompleteItem, AutocompleteList, AutocompletePopup } from "./autocomplete";
import { Combobox, ComboboxInput, ComboboxItem, ComboboxList, ComboboxPopup } from "./combobox";
import { Dialog, DialogPopup, DialogTitle, DialogTrigger } from "./dialog";
import { Drawer, DrawerContent, DrawerDescription, DrawerTitle } from "./drawer";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./dropdown-menu";
import { Input } from "./input";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "./popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./select";

const cities = ["Bergen", "Lisbon", "Utrecht"];
const picked = fn();

const CitySelect = () => (
    <Select items={Object.fromEntries(cities.map((city) => [city, city]))} onValueChange={picked}>
        <SelectTrigger aria-label="City">
            <SelectValue />
        </SelectTrigger>
        <SelectContent>
            {cities.map((city) => (
                <SelectItem key={city} value={city}>
                    {city}
                </SelectItem>
            ))}
        </SelectContent>
    </Select>
);

const InDrawer = ({ children }: PropsWithChildren) => {
    const [isOpen, setIsOpen] = useState(true);

    return (
        <Drawer onOpenChange={setIsOpen} open={isOpen}>
            <DrawerContent>
                <DrawerTitle>Travel</DrawerTitle>
                <DrawerDescription>Where to go, and what to remember.</DrawerDescription>
                <div className="space-y-3 p-2">
                    <Input aria-label="Note" />
                    {children}
                </div>
            </DrawerContent>
        </Drawer>
    );
};

/** A modal drawer keeps the focus and the pointer to itself, so what opens from it is drawn inside it (`popup-container.tsx`). */
const meta = {
    beforeEach: () => {
        picked.mockClear();
    },
    component: InDrawer,
    title: "UI/Popups in a drawer",
} satisfies Meta<typeof InDrawer>;

export default meta;

type Story = StoryObj<typeof meta>;

const typeNote = async (): Promise<void> => {
    await userEvent.type(await screen.findByRole("textbox", { name: "Note" }), "Bring a coat");
};

/** Whether the middle of it can be hit: nothing lies over it, and the window does not cut it off. */
const isInReach = (element: HTMLElement): boolean => {
    const { height, left, top, width } = element.getBoundingClientRect();
    const hit = document.elementFromPoint(left + width / 2, top + height / 2);

    return hit !== null && (element.contains(hit) || hit.contains(element));
};

/** How many times `exitEnded` reads the animations again for those that a newer style change started. */
const MAX_EXIT_PASSES = 10;

/**
 * Waits until a closing popup has played its exit. It is marked `data-closed` and stays until its exit animations have ended,
 * and they move on only as the browser draws frames, which can trail `waitFor`'s 1s on a loaded runner. Take `part` before the
 * press that closes it, and check it is gone after this. `part` may be inside the marked element (a select's list).
 */
const exitEnded = async (part: Element): Promise<void> => {
    const popup = part.closest("[data-open], [data-closed]") ?? part;

    await waitFor(() => expect(popup).toHaveAttribute("data-closed"));

    for (let pass = 0; pass < MAX_EXIT_PASSES; pass += 1) {
        const running = popup.getAnimations({ subtree: true }).filter((animation) => animation.playState !== "finished");

        if (running.length === 0) {
            return;
        }

        await Promise.allSettled(running.map(async (animation) => await animation.finished));
    }
};

/** Escape is for what is open on top: the drawer and what was typed in it stay. */
const escapeCloses = async (popup: HTMLElement): Promise<void> => {
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(popup.isConnected && popup.dataset["open"] !== undefined).toBe(false));
    // It fades as the browser draws frames, which a loaded machine holds back for longer than a wait lasts.
    await Promise.allSettled(popup.getAnimations({ subtree: true }).map(async (animation) => await animation.finished));
    // A closed select stays in the page, hidden.
    await waitFor(() => expect(popup).not.toBeVisible());
    await expect(screen.getByRole("textbox", { name: "Note" })).toHaveValue("Bring a coat");
};

export const InSelect: Story = {
    args: { children: <CitySelect /> },
    play: async () => {
        await typeNote();

        const trigger = screen.getByRole("combobox", { name: "City" });

        await userEvent.click(trigger);
        await waitFor(() => expect(isInReach(screen.getByRole("option", { name: "Lisbon" }))).toBe(true));
        await escapeCloses(screen.getByRole("listbox"));

        await userEvent.click(trigger);

        const list = await screen.findByRole("listbox");

        await userEvent.click(await screen.findByRole("option", { name: "Lisbon" }));
        await expect(picked).toHaveBeenLastCalledWith("Lisbon");
        await exitEnded(list);
        await waitFor(() => expect(trigger).toHaveFocus());

        await userEvent.keyboard("{Enter}");
        await waitFor(() => expect(screen.getByRole("option", { name: "Lisbon" })).toHaveFocus());

        const reopened = screen.getByRole("listbox");

        await userEvent.keyboard("{ArrowUp}{Enter}");
        await waitFor(() => expect(picked).toHaveBeenLastCalledWith("Bergen"));
        await exitEnded(reopened);
        await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());

        // With nothing open on top, Escape is the drawer's again. The drawer (vaul) marks a closed sheet `data-state="closed"`
        // and keeps it mounted until its slide-out animation ends, which a loaded runner can hold back past `waitFor`'s 1s.
        const sheet = screen.getByRole("dialog");

        await userEvent.keyboard("{Escape}");
        await waitFor(() => expect(sheet).toHaveAttribute("data-state", "closed"));
        await Promise.allSettled(sheet.getAnimations().map(async (animation) => await animation.finished));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    },
};

export const InCombobox: Story = {
    args: {
        children: (
            <Combobox items={cities}>
                <ComboboxInput aria-label="City" showTrigger={false} />
                <ComboboxPopup>
                    <ComboboxList>
                        {(city: string) => (
                            <ComboboxItem key={city} value={city}>
                                {city}
                            </ComboboxItem>
                        )}
                    </ComboboxList>
                </ComboboxPopup>
            </Combobox>
        ),
    },
    play: async () => {
        await typeNote();

        const input = screen.getByRole("combobox", { name: "City" });

        await userEvent.click(input);
        await escapeCloses(await screen.findByRole("listbox"));
        await userEvent.type(input, "ut");
        await waitFor(() => expect(isInReach(screen.getByRole("option", { name: "Utrecht" }))).toBe(true));
        await userEvent.click(screen.getByRole("option", { name: "Utrecht" }));
        await expect(input).toHaveValue("Utrecht");
        await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    },
};

export const InAutocomplete: Story = {
    args: {
        children: (
            <Autocomplete items={cities}>
                <AutocompleteInput aria-label="City" />
                <AutocompletePopup>
                    <AutocompleteList>
                        {(city: string) => (
                            <AutocompleteItem key={city} value={city}>
                                {city}
                            </AutocompleteItem>
                        )}
                    </AutocompleteList>
                </AutocompletePopup>
            </Autocomplete>
        ),
    },
    play: async () => {
        await typeNote();

        const input = screen.getByRole("combobox", { name: "City" });

        await userEvent.type(input, "ber");
        await userEvent.click(await screen.findByRole("option", { name: "Bergen" }));
        await expect(input).toHaveValue("Bergen");
        await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    },
};

export const InPopover: Story = {
    args: {
        children: (
            <Popover>
                <PopoverTrigger>Pick a city</PopoverTrigger>
                <PopoverContent>
                    <PopoverTitle>City</PopoverTitle>
                    <Input aria-label="Name of the city" />
                    <CitySelect />
                </PopoverContent>
            </Popover>
        ),
    },
    play: async () => {
        await typeNote();
        await userEvent.click(screen.getByRole("button", { name: "Pick a city" }));

        const popover = await screen.findByRole("dialog", { name: "City" });

        await userEvent.type(screen.getByRole("textbox", { name: "Name of the city" }), "Oslo");
        await expect(screen.getByRole("textbox", { name: "Name of the city" })).toHaveValue("Oslo");
        // One on top of the other: each Escape closes one.
        await userEvent.click(screen.getByRole("combobox", { name: "City" }));
        await escapeCloses(await screen.findByRole("listbox"));
        await expect(popover).toBeInTheDocument();
        await escapeCloses(popover);
    },
};

export const InMenu: Story = {
    args: {
        children: (
            <DropdownMenu>
                <DropdownMenuTrigger>More</DropdownMenuTrigger>
                <DropdownMenuContent>
                    <DropdownMenuItem onClick={() => picked("copy")}>Copy</DropdownMenuItem>
                    <DropdownMenuItem>Rename</DropdownMenuItem>
                </DropdownMenuContent>
            </DropdownMenu>
        ),
    },
    play: async () => {
        await typeNote();

        const trigger = screen.getByRole("button", { name: "More" });

        await userEvent.click(trigger);
        await escapeCloses(await screen.findByRole("menu"));
        await userEvent.click(trigger);

        const menu = await screen.findByRole("menu");

        await userEvent.click(await screen.findByRole("menuitem", { name: "Copy" }));
        await expect(picked).toHaveBeenLastCalledWith("copy");
        await exitEnded(menu);
        await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    },
};

export const InDialog: Story = {
    args: {
        children: (
            <Dialog>
                <DialogTrigger>Edit</DialogTrigger>
                <DialogPopup>
                    <DialogTitle>Edit the trip</DialogTitle>
                    <Input aria-label="Name of the trip" />
                    <CitySelect />
                </DialogPopup>
            </Dialog>
        ),
    },
    play: async () => {
        await typeNote();
        await userEvent.click(screen.getByRole("button", { name: "Edit" }));

        const dialog = await screen.findByRole("dialog", { name: "Edit the trip" });

        await userEvent.type(screen.getByRole("textbox", { name: "Name of the trip" }), "North");
        await expect(screen.getByRole("textbox", { name: "Name of the trip" })).toHaveValue("North");
        await userEvent.click(screen.getByRole("combobox", { name: "City" }));
        await waitFor(() => expect(isInReach(screen.getByRole("option", { name: "Bergen" }))).toBe(true));
        await userEvent.click(screen.getByRole("option", { name: "Bergen" }));
        await expect(picked).toHaveBeenLastCalledWith("Bergen");
        await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
        await escapeCloses(dialog);
    },
};

export const InAlert: Story = {
    args: {
        children: (
            <AlertDialog>
                <AlertDialogTrigger>Delete</AlertDialogTrigger>
                <AlertDialogContent>
                    <AlertDialogTitle>Delete the trip?</AlertDialogTitle>
                    <AlertDialogDescription>It cannot be brought back.</AlertDialogDescription>
                    <AlertDialogAction onClick={() => picked("deleted")}>Delete it</AlertDialogAction>
                </AlertDialogContent>
            </AlertDialog>
        ),
    },
    play: async () => {
        await typeNote();
        await userEvent.click(screen.getByRole("button", { name: "Delete" }));

        const action = await screen.findByRole("button", { name: /^Delete it/u });

        await waitFor(() => expect(isInReach(action)).toBe(true));
        await userEvent.click(action);
        await expect(picked).toHaveBeenLastCalledWith("deleted");
        await escapeCloses(await screen.findByRole("alertdialog"));
    },
};
