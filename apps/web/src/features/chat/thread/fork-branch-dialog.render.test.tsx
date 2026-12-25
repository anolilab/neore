import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import ForkBranchDialog from "./fork-branch-dialog";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { i18n: { locale: "en" }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

describe("ForkBranchDialog", () => {
    it("creates the branch on Enter, but not on the Enter that confirms an input method's candidate", async () => {
        const user = userEvent.setup();
        const onCreate = vi.fn(async (_title: string) => {});

        render(<ForkBranchDialog onCancel={() => {}} onCreate={onCreate} open />);

        const input = screen.getByLabelText("Branch Title");

        await user.type(input, "にほん");
        // As a browser sends it: still composing, and keyCode 229, the input method's mark.
        fireEvent.keyDown(input, { isComposing: true, key: "Enter", keyCode: 229, which: 229 });

        expect(onCreate).not.toHaveBeenCalled();

        await user.keyboard("{Enter}");

        expect(onCreate).toHaveBeenCalledWith("にほん");
    });
});
