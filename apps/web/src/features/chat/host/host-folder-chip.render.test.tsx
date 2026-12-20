/**
 * The folder chip of the host context row. Plain text everywhere but the desktop shell with the `open-folder` capability, for a
 * session on this computer; there a menu that sends ids only.
 */
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import HostFolderChip from "./host-folder-chip";

const harness = vi.hoisted(() => {
    return {
        capable: false,
        list: vi.fn(),
        open: vi.fn(),
        toastError: vi.fn(),
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("sonner", () => {
    return { toast: { error: harness.toastError } };
});

vi.mock("@/lib/native/use-native-capability", () => {
    return { useNativeCapability: () => harness.capable };
});

vi.mock("@/lib/native/bridge", () => {
    return {
        listOpenTargets: harness.list,
        openFolder: harness.open,
    };
});

/** What the menu's positioning asks of the browser; jsdom has none. */
function ResizeObserverStub() {
    return { disconnect: vi.fn(), observe: vi.fn(), unobserve: vi.fn() };
}

const FOLDER_ID = "a1".repeat(8);
const TARGETS = [
    { id: "zed", label: "Zed" },
    { id: "files", label: "File manager" },
    { id: "vscode", label: "Visual Studio Code" },
];

beforeEach(() => {
    vi.stubGlobal("ResizeObserver", ResizeObserverStub);
    harness.capable = true;
    harness.list.mockReset().mockResolvedValue(TARGETS);
    harness.open.mockReset().mockResolvedValue({ ok: true });
    harness.toastError.mockReset();
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("host folder chip", () => {
    it("is plain text in a browser or an older shell, and asks the shell nothing", () => {
        harness.capable = false;
        render(<HostFolderChip deviceId="d1" folderId={FOLDER_ID} folderLabel="billing" />);

        expect(screen.queryByRole("button")).toBeNull();
        expect(screen.getByText("billing")).toBeDefined();
        expect(harness.list).not.toHaveBeenCalled();
    });

    it("is plain text when the page has no folder id or no computer id", () => {
        const { rerender } = render(<HostFolderChip deviceId="d1" folderLabel="billing" />);

        expect(screen.queryByRole("button")).toBeNull();

        rerender(<HostFolderChip folderId={FOLDER_ID} folderLabel="billing" />);
        expect(screen.queryByRole("button")).toBeNull();
        expect(harness.list).not.toHaveBeenCalled();
    });

    it("is plain text for a session on another computer, where the shell lists nothing", async () => {
        harness.list.mockResolvedValue([]);
        render(<HostFolderChip deviceId="server" folderId={FOLDER_ID} folderLabel="billing" />);

        await waitFor(() => expect(harness.list).toHaveBeenCalledWith("server"));
        expect(screen.queryByRole("button")).toBeNull();
        expect(screen.getByText("billing")).toBeDefined();
    });

    it("is a menu button in the shell for a session on this computer, and sends ids only", async () => {
        const user = userEvent.setup();

        render(<HostFolderChip deviceId="d1" folderId={FOLDER_ID} folderLabel="billing" />);

        await user.click(await screen.findByRole("button", { name: "Open folder billing" }));
        // The shell's order is kept: the last pick first.
        const items = await screen.findAllByRole("menuitem");

        expect(items.map((item) => item.textContent)).toStrictEqual(["Zed", "File manager", "Visual Studio Code"]);

        await user.click(screen.getByRole("menuitem", { name: "Visual Studio Code" }));

        expect(harness.open).toHaveBeenCalledWith({ deviceId: "d1", folderId: FOLDER_ID, target: "vscode" });
        expect(harness.toastError).not.toHaveBeenCalled();
    });

    it("says why in one fixed sentence when the shell refuses, and the generic one when the call fails", async () => {
        const user = userEvent.setup();

        render(<HostFolderChip deviceId="d1" folderId={FOLDER_ID} folderLabel="billing" />);

        harness.open.mockResolvedValueOnce({ ok: false, reason: "folder-gone" });
        await user.click(await screen.findByRole("button", { name: "Open folder billing" }));
        await user.click(await screen.findByRole("menuitem", { name: "File manager" }));
        expect(harness.toastError).toHaveBeenLastCalledWith("That folder is not there any more");

        harness.open.mockResolvedValueOnce({ ok: false, reason: "editor-missing" });
        await user.click(screen.getByRole("button", { name: "Open folder billing" }));
        await user.click(await screen.findByRole("menuitem", { name: "Zed" }));
        expect(harness.toastError).toHaveBeenLastCalledWith("That editor is not installed");

        harness.open.mockResolvedValueOnce(false);
        await user.click(screen.getByRole("button", { name: "Open folder billing" }));
        await user.click(await screen.findByRole("menuitem", { name: "Zed" }));
        expect(harness.toastError).toHaveBeenLastCalledWith("Neore could not open it");
    });

    it("does not show the previous computer's menu after the session changes", async () => {
        const { rerender } = render(<HostFolderChip deviceId="d1" folderId={FOLDER_ID} folderLabel="billing" />);

        await screen.findByRole("button", { name: "Open folder billing" });

        harness.list.mockResolvedValue([]);
        rerender(<HostFolderChip deviceId="d2" folderId={FOLDER_ID} folderLabel="billing" />);

        expect(screen.queryByRole("button")).toBeNull();
    });
});
