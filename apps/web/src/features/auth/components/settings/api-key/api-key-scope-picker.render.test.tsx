import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import ApiKeyScopePicker, { READ_ONLY_SCOPES } from "./api-key-scope-picker";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

const WARNING = /Whoever holds this key/u;

describe("<ApiKeyScopePicker>", () => {
    it("leaves the chats on the person's computers out of what a click ticks at once", async () => {
        const user = userEvent.setup();
        const onChange = vi.fn();

        render(<ApiKeyScopePicker onChange={onChange} value={READ_ONLY_SCOPES} />);

        for (const name of ["Read only", "Full access"]) {
            await user.click(screen.getByRole("button", { name }));

            expect([...(onChange.mock.lastCall?.[0] as Set<string>)].filter((scope) => scope.startsWith("computer_chats"))).toStrictEqual([]);
        }

        await user.click(screen.getByRole("checkbox", { name: "Chats on your computers: Write" }));
        expect([...(onChange.mock.lastCall?.[0] as Set<string>)]).toContain("computer_chats:write");
    });

    it("says what the scope lets a key's holder do once it is ticked", () => {
        const { rerender } = render(<ApiKeyScopePicker onChange={vi.fn()} value={READ_ONLY_SCOPES} />);

        expect(screen.queryByText(WARNING)).toBeNull();
        rerender(<ApiKeyScopePicker onChange={vi.fn()} value={new Set(["computer_chats:write"])} />);
        expect(screen.getByText(WARNING)).not.toBeNull();
    });
});
