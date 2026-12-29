// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import KeepAfterMerge from "./keep-after-merge";

const state = vi.hoisted(() => {
    return { archivesMerged: false, links: [] as unknown[], mutate: vi.fn() };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@tanstack/react-query", () => {
    return {
        useMutation: () => {
            return { isPending: false, mutate: state.mutate };
        },
    };
});
vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUserSettings: () => {
            return { data: { autoArchiveMergedChats: state.archivesMerged } };
        },
    };
});
vi.mock("@/features/develop/lib/use-develop", () => {
    return {
        useThreadPullRequests: () => {
            return { data: state.links };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return { source_control: { merge_keep: { setKeepAfterMerge: { mutationOptions: String } } } };
        },
    };
});

const NAME = "Keep this chat open after the merge";

beforeEach(() => {
    state.archivesMerged = false;
    state.links = [];
    state.mutate.mockClear();
});

describe(KeepAfterMerge, () => {
    it("shows the agent's mark, says who set it, and lets the owner undo it", async () => {
        const user = userEvent.setup();

        const { rerender } = render(<KeepAfterMerge mark={{ by: "agent", keep: true }} threadId="t1" />);
        const toggle = screen.getByRole("switch", { description: "The assistant turned this on because work is left to do here.", name: NAME });

        expect(toggle.getAttribute("aria-checked")).toBe("true");

        await user.click(toggle);

        expect(state.mutate).toHaveBeenCalledWith({ keep: false, threadId: "t1" });

        // With the setting off too, the switch the owner just used stays where it was.
        rerender(<KeepAfterMerge mark={{ by: "owner", keep: false }} threadId="t1" />);

        expect(screen.getByRole("switch", { name: NAME }).getAttribute("aria-checked")).toBe("false");
    });

    it.each([
        ["with a linked pull request while merged chats are archived", true, 1, true],
        ["without a linked pull request", true, 0, false],
        ["while merged chats are not archived", false, 1, false],
    ])("in an unmarked chat %s", (_case, archivesMerged, links, shown) => {
        state.archivesMerged = archivesMerged;
        state.links = Array.from({ length: links });
        render(<KeepAfterMerge mark={undefined} threadId="t1" />);

        expect(screen.queryByRole("switch", { name: NAME }) !== null).toBe(shown);
    });
});
