import type { ArchivedRetentionDays } from "@neore/ai/organization-policy";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { RetentionPreview } from "@/features/settings/lib/archived-retention-preview";

import ArchivedRetentionControl from "./archived-retention-control";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/core/macro", () => {
    return {
        plural: (count: number, forms: { one: string; other: string }) => (count === 1 ? forms.one : forms.other).replace("#", () => String(count)),
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

const loadPreview = vi.fn<(days: ArchivedRetentionDays) => Promise<RetentionPreview>>();
const onSave = vi.fn<(days: ArchivedRetentionDays | null) => Promise<boolean>>();

const preview = (fields: Partial<RetentionPreview> = {}): RetentionPreview => {
    return { complete: true, count: 0, locked: 0, titles: [], ...fields };
};

const renderControl = (days: ArchivedRetentionDays | null = null) =>
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <ArchivedRetentionControl
                days={days}
                description="When."
                label="Delete archived chats after"
                loadPreview={loadPreview}
                onSave={onSave}
                scope="me"
            />
        </QueryClientProvider>,
    );

const pick = async (name: string) => {
    await userEvent.click(screen.getByRole("combobox", { name: "Delete archived chats after" }));
    await userEvent.click(await screen.findByRole("option", { name }));
};

const confirm = () => screen.getByRole("button", { name: "Turn on" });

beforeEach(() => {
    loadPreview.mockReset();
    onSave.mockReset();
    onSave.mockResolvedValue(true);
});

describe("ArchivedRetentionControl", () => {
    it("is off when nothing was chosen", () => {
        renderControl();

        expect(screen.getByRole("combobox").textContent).toContain("Never");
    });

    it("shows what would go, by title, before a window can be turned on, and saves only on the confirm", async () => {
        let isCounted = false;

        loadPreview.mockImplementation(async () => {
            await vi.waitUntil(() => isCounted);

            return preview({ count: 4, locked: 1, titles: [{ threadId: "a", title: "Old plan" }, { threadId: "b" }] });
        });
        renderControl();
        await pick("90 days");

        expect(loadPreview).toHaveBeenCalledWith(90);
        expect(confirm()).toHaveProperty("disabled", true);

        isCounted = true;

        await waitFor(() => expect(confirm()).toHaveProperty("disabled", false));

        const dialog = within(screen.getByRole("alertdialog"));

        expect(dialog.getByText("4 archived chats would be deleted.")).toBeTruthy();
        expect(dialog.getAllByRole("listitem").map((item) => item.textContent)).toStrictEqual(["Old plan", "Untitled chat"]);
        expect(dialog.getByText("And 1 more.")).toBeTruthy();
        expect(dialog.getByText("1 of them is locked and not named here.")).toBeTruthy();
        expect(onSave).not.toHaveBeenCalled();

        await userEvent.click(confirm());

        expect(onSave).toHaveBeenCalledExactlyOnceWith(90);
        await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    });

    it("cannot be turned on while the chats could not be counted", async () => {
        loadPreview.mockRejectedValue(new Error("offline"));
        renderControl();
        await pick("30 days");

        expect(await screen.findByRole("alert")).toBeTruthy();
        expect(confirm()).toHaveProperty("disabled", true);
    });

    it("says that a number is a minimum when a part could not be counted", async () => {
        loadPreview.mockResolvedValue(preview({ complete: false, count: 7 }));
        renderControl();
        await pick("30 days");

        expect(await screen.findByText("At least 7 archived chats would be deleted.")).toBeTruthy();
        expect(screen.queryByRole("listitem")).toBeNull();
    });

    it("changes nothing when the dialog is cancelled, and stays open when the save fails", async () => {
        loadPreview.mockResolvedValue(preview());
        onSave.mockResolvedValue(false);
        renderControl(365);
        await pick("30 days");
        await waitFor(() => expect(confirm()).toHaveProperty("disabled", false));
        await userEvent.click(confirm());

        expect(screen.getByRole("alertdialog")).toBeTruthy();

        onSave.mockClear();
        await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

        await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
        expect(onSave).not.toHaveBeenCalled();
    });

    it("turns off at once, with nothing to confirm", async () => {
        renderControl(90);
        await pick("Never");

        expect(onSave).toHaveBeenCalledExactlyOnceWith(null);
        expect(loadPreview).not.toHaveBeenCalled();
    });
});
