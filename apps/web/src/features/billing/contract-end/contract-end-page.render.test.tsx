/** The public forms: what they send, what the person keeps, and where to turn when sending fails. */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import ContractEndPage from "./contract-end-page";

const { declare } = vi.hoisted(() => {
    return { declare: vi.fn() };
});

vi.mock("@lingui/react/macro", () => {
    return {
        Trans: ({ children }: { children: ReactNode }) => children,
        useLingui: () => {
            return {
                i18n: { locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return { useAction: () => declare };
});
vi.mock("@/features/auth/components/auth/gate-page", () => {
    return { default: ({ children }: { children: ReactNode }) => <main>{children}</main> };
});

const fillIn = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.type(screen.getByLabelText("Name"), "Ada Lovelace");
    await user.type(screen.getByLabelText("Email"), "ada@ex.test");
    await user.type(screen.getByLabelText("Contract"), "Neore Pro");
};

describe("ContractEndPage", () => {
    beforeEach(() => {
        declare.mockReset();
        declare.mockResolvedValue({ receivedAt: Date.UTC(2027, 0, 2, 13), reference: "NE-1A2B3C4D" });
    });

    it("sends a cancellation, and gives a receipt that can be saved", async () => {
        const user = userEvent.setup();

        render(<ContractEndPage purpose="cancel" />);
        await fillIn(user);
        await user.click(screen.getByRole("button", { name: "Cancel now" }));

        expect(await screen.findByRole("heading", { name: "We have received your cancellation" })).toBeDefined();
        expect(declare).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ contract: "Neore Pro", email: "ada@ex.test", kind: "cancel", name: "Ada Lovelace" }),
        );

        const file = decodeURIComponent(screen.getByRole("link", { name: "Save as a file" }).getAttribute("href") ?? "");

        expect(file).toContain("NE-1A2B3C4D");
        expect(file).toContain("Neore Pro");
        expect(file).toContain("2027");
    });

    it("asks for a reason only when the contract is ended for an important one", async () => {
        const user = userEvent.setup();

        render(<ContractEndPage purpose="cancel" />);
        expect(screen.queryByLabelText("Reason")).toBeNull();
        await user.click(screen.getByRole("radio", { name: "Cancel for an important reason" }));
        await user.type(screen.getByLabelText("Reason"), "It stopped working");
        await fillIn(user);
        await user.click(screen.getByRole("button", { name: "Cancel now" }));
        await screen.findByRole("heading", { name: "We have received your cancellation" });

        expect(declare).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "terminate", reason: "It stopped working" }));
    });

    it("does not send a withdrawal without a name, and keeps what was typed when sending fails", async () => {
        const user = userEvent.setup();

        render(<ContractEndPage purpose="withdraw" />);
        await user.click(screen.getByRole("button", { name: "Confirm withdrawal" }));
        expect(await screen.findByText("Enter your name")).toBeDefined();
        expect(declare).not.toHaveBeenCalled();

        declare.mockRejectedValueOnce(new Error("offline"));
        await fillIn(user);
        await user.click(screen.getByRole("button", { name: "Confirm withdrawal" }));

        expect(await screen.findByRole("alert")).toBeDefined();
        expect(screen.getByLabelText<HTMLInputElement>("Name").value).toBe("Ada Lovelace");
    });
});
