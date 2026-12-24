/** The review of one suggestion: the diff, what is written out, and which of the buttons a viewer gets. */
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import SkillProposalReviewDialog from "./skill-proposal-review-dialog";

const state = vi.hoisted(() => {
    return { decide: vi.fn(), proposal: {} as Record<string, unknown> };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("sonner", () => {
    return { toast: Object.assign(vi.fn(), { error: vi.fn() }) };
});

vi.mock("../hooks/use-skill-proposals", () => {
    return {
        useDecideSkillProposal: () => {
            return { isPending: false, mutateAsync: state.decide };
        },
        useSkillProposal: () => {
            return { data: state.proposal, isError: false };
        },
    };
});

class ResizeObserverStub {
    disconnect() {
        return this;
    }

    observe() {
        return this;
    }

    unobserve() {
        return this;
    }
}

vi.stubGlobal("ResizeObserver", ResizeObserverStub);

const proposal = (fields: Record<string, unknown> = {}) => {
    return {
        canDecide: true,
        current: { instructions: "Be brief.", name: "Summaries" },
        isMine: false,
        stale: false,
        status: "pending",
        suggestion: { instructions: "Be thorough.", note: "Too short\u{200B}" },
        ...fields,
    };
};

const INVISIBLE_WARNING = /contains invisible characters/u;
const OUT_OF_DATE = /can no longer be applied/u;

const open = () => render(<SkillProposalReviewDialog onApplied={vi.fn()} onClose={vi.fn()} proposalId="p1" />);

describe("reviewing a suggestion", () => {
    beforeEach(() => {
        state.decide.mockReset().mockResolvedValue({ status: "accepted" });
        state.proposal = proposal();
    });

    it("shows both sides, warns of invisible characters, and accepts", () => {
        open();

        expect(screen.getByText("Be brief.")).toBeTruthy();
        expect(screen.getByText("Be thorough.")).toBeTruthy();
        expect(screen.getByText("Too short⟨U+200B⟩")).toBeTruthy();
        expect(screen.getByText(INVISIBLE_WARNING)).toBeTruthy();

        fireEvent.click(screen.getByRole("button", { name: "Accept" }));

        expect(state.decide).toHaveBeenCalledWith({ decision: "accept", proposalId: "p1" });
    });

    it("says when it is out of date, and does not offer to apply it", () => {
        state.proposal = proposal({ stale: true });
        open();

        expect(screen.getByText(OUT_OF_DATE)).toBeTruthy();
        expect(screen.getByRole("button", { name: "Accept" }).hasAttribute("disabled")).toBe(true);
    });

    it("gives its proposer only the way to take it back", () => {
        state.proposal = proposal({ canDecide: false, isMine: true });
        open();

        expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Reject" })).toBeNull();
        expect(screen.getByRole("button", { name: "Withdraw" })).toBeTruthy();
    });
});
