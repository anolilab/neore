import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, screen, userEvent, waitFor } from "storybook/test";

import { Button } from "./button";
import {
    Dialog,
    DialogClose,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogPanel,
    DialogTitle,
    DialogTrigger,
} from "./responsive-dialog";

const pressed = fn();
const triggerClass = "rounded-md border px-3 py-1.5 text-sm";

/**
 * Waits until a bottom sheet (the vaul drawer) has played its exit animation. A closed sheet is marked `data-state="closed"`,
 * not Base UI's `data-closed`, and stays mounted until its slide-out animation ends. An animation moves on only as the
 * browser draws frames, which a loaded CI runner can hold back past `waitFor`'s 1s default. Take the sheet before the
 * press that closes it, then check it is gone after this.
 */
const sheetExitEnded = async (sheet: Element): Promise<void> => {
    await waitFor(() => expect(sheet).toHaveAttribute("data-state", "closed"));
    await Promise.allSettled(sheet.getAnimations().map(async (animation) => await animation.finished));
};

/** A centered dialog on wide screens and a bottom sheet below 768 px; the Mobile viewport shows the sheet. */
const meta = {
    args: { onOpenChange: fn(), open: true },
    component: Dialog,
    render: (args) => (
        <Dialog {...args}>
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>Invite people</DialogTitle>
                    <DialogDescription>They get an email with a link to join.</DialogDescription>
                </DialogHeader>
                <DialogPanel>
                    <p className="text-sm">Invitations expire after seven days.</p>
                </DialogPanel>
                <DialogFooter>
                    <DialogClose render={<Button variant="outline">Cancel</Button>} />
                    <Button>Send invite</Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    ),
    title: "UI/Responsive dialog",
} satisfies Meta<typeof Dialog>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Default: Story = {};

/** The sheet's close button and trigger are the elements given to them, with their text. */
export const Phone: Story = {
    args: { open: undefined },
    globals: { viewport: { isRotated: false, value: "mobile" } },
    play: async ({ canvas }) => {
        await userEvent.click(canvas.getByRole("button", { name: "Invite people" }));

        const sheet = await screen.findByRole("dialog");

        await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
        await sheetExitEnded(sheet);
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    },
    render: (args) => (
        <Dialog {...args}>
            <DialogTrigger render={<Button variant="outline">Invite people</Button>} />
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>Invite people</DialogTitle>
                    <DialogDescription>They get an email with a link to join.</DialogDescription>
                </DialogHeader>
                <DialogFooter>
                    <DialogClose render={<Button variant="outline">Cancel</Button>} />
                </DialogFooter>
            </DialogContent>
        </Dialog>
    ),
};

/** On the sheet too, what stands beside `render` reaches the button: its text, its name, its handler, and that it is off. */
export const PhoneTextAsChildren: Story = {
    args: { open: undefined },
    globals: { viewport: { isRotated: false, value: "mobile" } },
    play: async ({ canvas }) => {
        pressed.mockClear();
        await userEvent.click(canvas.getByRole("button", { name: "Invite people" }));
        await expect(pressed).toHaveBeenCalledOnce();
        await expect(await screen.findByRole("button", { name: "Discard the invitation" })).toBeDisabled();

        const sheet = screen.getByRole("dialog");

        await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
        await sheetExitEnded(sheet);
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    },
    render: (args) => (
        <Dialog {...args}>
            <DialogTrigger onClick={pressed} render={<Button variant="outline" />}>
                Invite people
            </DialogTrigger>
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>Invite people</DialogTitle>
                    <DialogDescription>They get an email with a link to join.</DialogDescription>
                </DialogHeader>
                <DialogFooter>
                    <DialogClose aria-label="Discard the invitation" disabled render={<Button variant="destructive" />}>
                        Discard
                    </DialogClose>
                    <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    ),
};

export const OpensFromTrigger: Story = {
    args: { open: undefined },
    play: async ({ canvas }) => {
        await userEvent.click(canvas.getByRole("button", { name: "Invite people" }));
        await expect(await screen.findByRole("dialog", { name: "Invite people" })).toBeInTheDocument();
    },
    render: (args) => (
        <Dialog {...args}>
            <DialogTrigger className={triggerClass}>Invite people</DialogTrigger>
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>Invite people</DialogTitle>
                    <DialogDescription>They get an email with a link to join.</DialogDescription>
                </DialogHeader>
                <DialogFooter>
                    <Button>Send invite</Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    ),
};
