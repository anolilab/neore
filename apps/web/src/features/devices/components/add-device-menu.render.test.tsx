/**
 * The Add device menu lists every kind of device: one that cannot be started from this page keeps its place and its reason.
 */

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AddDeviceKind } from "./add-device-menu";
import AddDeviceMenu from "./add-device-menu";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

const { toast } = vi.hoisted(() => {
    return { toast: { info: vi.fn() } };
});

vi.mock("sonner", () => {
    return { toast };
});

const COMPUTER_ITEM = /computer label/u;
const SSH_ITEM = /ssh label/u;

const kind = (key: string, overrides: Partial<AddDeviceKind> = {}): AddDeviceKind => {
    return { description: `${key} description`, key, label: `${key} label`, onSelect: vi.fn(), ...overrides };
};

const open = async (kinds: AddDeviceKind[]): Promise<void> => {
    render(<AddDeviceMenu kinds={kinds} />);
    await userEvent.click(screen.getByRole("button", { name: "Add device" }));
};

describe("<AddDeviceMenu>", () => {
    beforeEach(() => {
        toast.info.mockClear();
    });

    it("names every kind, with its reason in place of its description when it is off", async () => {
        await open([kind("computer"), kind("ssh", { off: "Pair this computer first." })]);

        const computer = await screen.findByRole("menuitem", { name: COMPUTER_ITEM });

        expect(computer.textContent).toContain("computer description");

        const ssh = await screen.findByRole("menuitem", { name: SSH_ITEM });

        expect(ssh.textContent).toContain("Pair this computer first.");
        expect(ssh.textContent).not.toContain("ssh description");
    });

    it("starts a kind that is on", async () => {
        const computer = kind("computer");

        await open([computer]);
        await userEvent.click(await screen.findByRole("menuitem", { name: COMPUTER_ITEM }));

        expect(computer.onSelect).toHaveBeenCalledTimes(1);
        expect(toast.info).not.toHaveBeenCalled();
    });

    it("says why a kind that is off cannot start, and starts nothing", async () => {
        const ssh = kind("ssh", { off: "Pair this computer first." });

        await open([ssh]);
        await userEvent.click(await screen.findByRole("menuitem", { name: SSH_ITEM }));

        expect(ssh.onSelect).not.toHaveBeenCalled();
        expect(toast.info).toHaveBeenCalledWith("Pair this computer first.");
    });
});
