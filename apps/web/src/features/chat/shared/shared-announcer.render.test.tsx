// @vitest-environment jsdom

/** The Shared view's status region: its words belong to one account in one organization, and a change of either drops them for good. */
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => {
    return { organizationId: "org-1", userId: "me" };
});

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthActiveOrganization: () => {
            return { data: { id: session.organizationId } };
        },
        useAuthSession: () => {
            return { data: { user: { id: session.userId } } };
        },
    };
});

const { ANNOUNCE_GAP_MS, announceShared, default: SharedAnnouncer } = await import("./shared-announcer");

const advance = async (ms: number) => {
    await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
    });
};

beforeEach(() => {
    vi.useFakeTimers();
    session.organizationId = "org-1";
    session.userId = "me";
});

afterEach(() => {
    vi.useRealTimers();
});

describe("SharedAnnouncer", () => {
    it("says the words after the gap, in the context they were made in", async () => {
        render(<SharedAnnouncer />);
        act(() => {
            announceShared("One: no longer shared with you.", "me|org-1");
        });

        expect(screen.getByRole("status").textContent).toBe("");

        await advance(ANNOUNCE_GAP_MS);

        expect(screen.getByRole("status").textContent).toBe("One: no longer shared with you.");
    });

    it("drops words still waiting when the account changes, and does not bring them back with the account", async () => {
        const { rerender } = render(<SharedAnnouncer />);

        act(() => {
            announceShared("One: no longer shared with you.", "me|org-1");
        });
        session.userId = "someone-else";
        rerender(<SharedAnnouncer />);
        await advance(ANNOUNCE_GAP_MS * 2);

        expect(screen.getByRole("status").textContent).toBe("");

        session.userId = "me";
        rerender(<SharedAnnouncer />);
        await advance(ANNOUNCE_GAP_MS * 2);

        expect(screen.getByRole("status").textContent).toBe("");
    });

    it("drops words already said when the organization changes", async () => {
        const { rerender } = render(<SharedAnnouncer />);

        act(() => {
            announceShared("One: no longer shared with you.", "me|org-1");
        });
        await advance(ANNOUNCE_GAP_MS);
        session.organizationId = "org-2";
        rerender(<SharedAnnouncer />);

        expect(screen.getByRole("status").textContent).toBe("");

        session.organizationId = "org-1";
        rerender(<SharedAnnouncer />);

        expect(screen.getByRole("status").textContent).toBe("");
    });
});
