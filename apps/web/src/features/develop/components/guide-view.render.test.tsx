/** The suggestions of a guide: a suggestion that acts only on a click. */

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { GuideProposalView } from "./guide-view";
import { GuideProposals } from "./guide-view";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { i18n: { _: (descriptor: { id: string }) => descriptor.id, locale: "en" }, t: text };
        },
    };
});

const PROPOSALS: GuideProposalView[] = [
    { body: "Rename this.", id: "proposal-1", kind: "comment", line: 3, path: "src/a.ts", side: "new", startLine: null, status: "proposed" },
    { id: "proposal-2", kind: "label", name: "needs-tests", reason: "No test", status: "proposed" },
    { body: "Done already.", id: "proposal-3", kind: "comment", line: 9, path: "src/b.ts", side: "new", startLine: 7, status: "applied" },
];

describe("GuideProposals", () => {
    it("applies nothing until the person clicks, and offers no apply for a label", () => {
        const onApply = vi.fn();
        const onDismiss = vi.fn();

        render(<GuideProposals busy={false} hostLabel="the host" onApply={onApply} onDismiss={onDismiss} proposals={PROPOSALS} />);

        expect(onApply).not.toHaveBeenCalled();
        // One apply button: the label has none, and the applied comment is done.
        expect(screen.getAllByRole("button", { name: "Add to my review" })).toHaveLength(1);
        expect(screen.getByText("Added to your review")).toBeTruthy();

        fireEvent.click(screen.getByRole("button", { name: "Add to my review" }));

        expect(onApply).toHaveBeenCalledExactlyOnceWith("proposal-1");
        expect(onDismiss).not.toHaveBeenCalled();
    });

    it("disables the buttons while a write is in flight", () => {
        render(<GuideProposals busy hostLabel="the host" onApply={vi.fn()} onDismiss={vi.fn()} proposals={PROPOSALS} />);

        for (const button of screen.getAllByRole("button")) {
            expect((button as HTMLButtonElement).disabled).toBe(true);
        }
    });
});
