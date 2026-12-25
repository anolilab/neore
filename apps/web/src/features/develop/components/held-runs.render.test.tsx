/** Letting a held run start: nothing without a confirmation, and the host's refusal in words. */
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import HeldRuns from "./held-runs";

const { approve, held } = vi.hoisted(() => {
    return { approve: vi.fn(), held: { current: undefined as unknown } };
});

vi.mock("@lingui/core/macro", () => {
    return { plural: (count: number, forms: { one: string; other: string }) => (count === 1 ? forms.one : forms.other).replace("#", () => String(count)) };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("../lib/use-conversation", () => {
    return {
        useHeldRuns: () => {
            return { approve: { isPending: false, mutateAsync: approve }, runs: { data: held.current } };
        },
    };
});

const show = () => render(<HeldRuns address={{ number: 7, repository: "octo/hello" }} headSha="abc" hostLabel="Host" />);

afterEach(() => {
    approve.mockReset();
});

describe("HeldRuns", () => {
    it("shows nothing when no run waits", () => {
        held.current = { runs: [], status: "ok" };
        show();

        expect(screen.queryByRole("heading")).toBeNull();
    });

    it("starts a run only after the person confirmed, and says why the host refused", async () => {
        held.current = { runs: [{ id: "5", name: "CI", url: null }], status: "ok" };
        approve.mockResolvedValue({ reason: "A newer commit was pushed", status: "rejected" });
        show();
        fireEvent.click(screen.getByRole("button", { name: "Let it run: CI" }));

        const dialog = await screen.findByRole("alertdialog");

        expect(approve).not.toHaveBeenCalled();
        fireEvent.click(within(dialog).getByRole("button", { name: "Let it run" }));

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toContain("A newer commit was pushed");
        expect(approve).toHaveBeenCalledWith({ headSha: "abc", runId: "5" });
    });
});
