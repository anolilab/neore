/** The approval page's code field and details, as a screen reader meets them. */

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { DeviceCodeDetails, DeviceCodeField, DeviceCodeForm } from "./device-code-parts";

const HINT = /shows in your terminal/u;
const INSTRUCTION = /matches the one in your terminal/u;

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

describe("DeviceCodeField", () => {
    it("is a labelled, required field described by what to type and where the code comes from", () => {
        render(<DeviceCodeField onChange={vi.fn()} value="" />);

        const field = screen.getByLabelText<HTMLInputElement>("Code");
        const hint = screen.getByText(HINT);

        expect(field.required).toBe(true);
        expect(field.getAttribute("aria-describedby")).toBe(hint.id);
        expect(hint.textContent).toContain("Continue");
    });
});

describe("DeviceCodeDetails", () => {
    it("puts the code in a named list, described by the instruction to compare it with the terminal", () => {
        render(<DeviceCodeDetails code="ABCD-EFGH" hostname="devbox" />);

        const list = screen.getByRole("group", { name: "Sign-in request" });

        expect(list.textContent).toContain("ABCD-EFGH");
        expect(list.textContent).toContain("devbox");

        const instruction = screen.getByText(INSTRUCTION);

        expect(list.getAttribute("aria-describedby")).toBe(instruction.id);
    });
});

describe("DeviceCodeForm", () => {
    it("says what is wrong, with an alert, and goes nowhere when the code has no letters or digits", async () => {
        const user = userEvent.setup();

        const onCode = vi.fn();

        render(<DeviceCodeForm onCode={onCode} />);
        await user.clear(screen.getByLabelText("Code"));
        await user.type(screen.getByLabelText("Code"), " -- ");
        await user.click(screen.getByRole("button", { name: "Continue" }));

        expect(screen.getByRole("alert").textContent).toContain("letters and digits");
        expect(screen.getByLabelText("Code").matches(":focus")).toBe(true);
        expect(onCode).not.toHaveBeenCalled();
    });

    it("passes the normalised code on and clears the alert once the person types again", async () => {
        const user = userEvent.setup();

        const onCode = vi.fn();

        render(<DeviceCodeForm onCode={onCode} />);
        await user.click(screen.getByRole("button", { name: "Continue" }));
        expect(screen.getByRole("alert")).toBeTruthy();

        await user.clear(screen.getByLabelText("Code"));
        await user.type(screen.getByLabelText("Code"), "abcd-efgh");
        expect(screen.queryByRole("alert")).toBeNull();

        await user.click(screen.getByRole("button", { name: "Continue" }));
        expect(onCode).toHaveBeenCalledWith("ABCDEFGH");
    });

    it("takes the code out of a pasted approval link instead of cutting it", async () => {
        const user = userEvent.setup();

        const onCode = vi.fn();

        render(<DeviceCodeForm onCode={onCode} />);
        await user.clear(screen.getByLabelText("Code"));
        await user.type(screen.getByLabelText("Code"), "https://app.neore.test/auth/device?user_code=ABCD-EFGH");
        await user.click(screen.getByRole("button", { name: "Continue" }));

        expect(onCode).toHaveBeenCalledWith("ABCDEFGH");
    });

    it("ties the error to the field: the description names it while it shows and drops it when it clears", async () => {
        const user = userEvent.setup();

        render(<DeviceCodeForm onCode={vi.fn()} />);

        const field = screen.getByLabelText("Code");

        await user.click(screen.getByRole("button", { name: "Continue" }));

        const alert = screen.getByRole("alert");
        const described = (field.getAttribute("aria-describedby") ?? "").split(" ");

        expect(described).toContain(alert.id);
        expect(described).toContain(screen.getByText(HINT).id);
        expect(field.getAttribute("aria-invalid")).toBe("true");

        await user.clear(field);
        await user.type(field, "a");

        expect(field.getAttribute("aria-describedby")).toBe(screen.getByText(HINT).id);
        expect(field.getAttribute("aria-invalid")).toBe("false");
    });
});
