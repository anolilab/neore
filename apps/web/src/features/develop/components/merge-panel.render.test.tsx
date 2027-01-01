/**
 * Auto-merge can be on while the host shows this account no merge methods (the repository's settings come
 * back only to some accounts): the control that turns it off must still be there.
 */

import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps, ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import MergePanel from "./merge-panel";

const { autoMerge, merge, status } = vi.hoisted(() => {
    return {
        autoMerge: {
            mutateAsync: vi.fn(async () => {
                return { status: "ok" };
            }),
        },
        merge: vi.fn(async (_input: unknown): Promise<object> => {
            return { sha: "b", status: "ok" };
        }),
        status: {
            current: {} as {
                data?: { autoMergeAllowed: boolean; autoMergeEnabled: boolean; branchDeletion?: string; methods: string[]; state: string; status: string };
                isError?: boolean;
                isPending?: boolean;
            },
        },
    };
});

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { t: text };
        },
    };
});

interface ConfirmProps {
    children?: ReactNode;
    confirmDisabled?: boolean;
    confirmLabel?: string;
    onConfirm: () => void;
    open: boolean;
}

vi.mock("@neore/ui/components/confirm-dialog", () => {
    return {
        default: ({ children, confirmDisabled, confirmLabel, onConfirm, open }: ConfirmProps) =>
            open ? (
                <>
                    {children}
                    <button disabled={confirmDisabled} onClick={onConfirm} type="button">{`confirm:${String(confirmLabel)}`}</button>
                </>
            ) : null,
    };
});

vi.mock("../lib/use-merge", () => {
    return {
        useChecksAndMergeActions: () => {
            return { autoMerge: { ...autoMerge, isPending: false }, merge: { isPending: false, mutateAsync: merge } };
        },
        useMergeStatus: () => status.current,
    };
});

vi.mock("../lib/use-review-messages", () => {
    return {
        useReviewMessages: () => {
            return { edit: String, write: String };
        },
    };
});

const WAITS = /Merging waits for the latest state/u;
const CONFIRM = /^confirm:/u;
const UNKNOWN_METHODS = /does not show which ways of merging/u;
const NATIVE = { degradation: "none", supported: true };
const capabilities = { groups: { merge: { auto: NATIVE, deleteSourceBranch: NATIVE, now: NATIVE, squashMessage: NATIVE } } } as never;

const ready = (overrides: { autoMergeEnabled?: boolean; branchDeletion?: string; methods?: string[] }) => {
    status.current = {
        data: { autoMergeAllowed: true, autoMergeEnabled: false, methods: [], state: "clean", status: "ok", ...overrides },
        isError: false,
        isPending: false,
    };
};

const panel = (stale: boolean, more: Partial<ComponentProps<typeof MergePanel>> = {}) => (
    <MergePanel
        address={{ number: 7, repository: "octo/hello" }}
        baseBranch="main"
        baseSha="base1"
        capabilities={capabilities}
        headBranch="fix/thing"
        headSha={"a".repeat(40)}
        hostLabel="GitHub"
        requestNoun="pull request"
        stale={stale}
        {...more}
    />
);

const renderPanel = () => render(panel(false));

describe("MergePanel with no merge method allowed", () => {
    beforeEach(() => {
        autoMerge.mutateAsync.mockClear();
    });

    it("says the methods are unknown and offers nothing when auto-merge is off", () => {
        ready({});

        renderPanel();

        expect(screen.getByText(UNKNOWN_METHODS)).toBeTruthy();
        expect(screen.queryByRole("button")).toBeNull();
    });

    it("still turns auto-merge off when it is on", async () => {
        const user = userEvent.setup();

        ready({ autoMergeEnabled: true });

        renderPanel();

        expect(screen.queryByRole("button", { name: "Merge" })).toBeNull();

        await user.click(screen.getByRole("button", { name: "Turn off auto-merge" }));
        await user.click(screen.getByRole("button", { name: "confirm:Turn off" }));

        await vi.waitFor(() => expect(autoMerge.mutateAsync).toHaveBeenCalledWith(expect.objectContaining({ enabled: false })));
    });

    it("closes a confirmation that was open when the page went stale, and does not open it again when it is fresh again", async () => {
        const user = userEvent.setup();

        ready({ methods: ["squash"] });
        autoMerge.mutateAsync.mockClear();

        const view = render(panel(false));

        await user.click(screen.getByRole("button", { name: "Merge when ready" }));
        expect(screen.getByRole("button", { name: "confirm:Merge when ready" })).toBeTruthy();

        // A refresh was refused while the dialog was open.
        view.rerender(panel(true));

        expect(screen.queryByRole("button", { name: "confirm:Merge when ready" })).toBeNull();

        view.rerender(panel(false));

        expect(screen.queryByRole("button", { name: "confirm:Merge when ready" })).toBeNull();
        expect(autoMerge.mutateAsync).not.toHaveBeenCalled();
    });

    it("does not reopen a confirmation that was open when the page went stale, even if the status read failed meanwhile", async () => {
        const user = userEvent.setup();

        ready({ methods: ["squash"] });
        autoMerge.mutateAsync.mockClear();

        const view = render(panel(false));

        await user.click(screen.getByRole("button", { name: "Merge when ready" }));
        expect(screen.getByRole("button", { name: "confirm:Merge when ready" })).toBeTruthy();

        // The refresh was refused, and the status read failed too, so the panel returns before its controls.
        status.current = { isError: true };
        view.rerender(panel(true));

        // Both reads recover on a fresh page.
        ready({ methods: ["squash"] });
        view.rerender(panel(false));

        expect(screen.queryByRole("button", { name: "confirm:Merge when ready" })).toBeNull();
        expect(autoMerge.mutateAsync).not.toHaveBeenCalled();
    });

    it("still turns auto-merge off while the page is stale, since that only stops a merge", async () => {
        const user = userEvent.setup();

        ready({ autoMergeEnabled: true });
        autoMerge.mutateAsync.mockClear();

        render(panel(true));

        const off = screen.getByRole("button", { name: "Turn off auto-merge" });

        expect((off as HTMLButtonElement).disabled).toBe(false);

        await user.click(off);
        await user.click(screen.getByRole("button", { name: "confirm:Turn off" }));

        await vi.waitFor(() => expect(autoMerge.mutateAsync).toHaveBeenCalledWith(expect.objectContaining({ enabled: false })));
    });

    it("sends the base branch and base commit the reviewer confirmed with the write, so the host can refuse a retarget with the same head", async () => {
        const user = userEvent.setup();

        ready({ methods: ["squash"] });
        autoMerge.mutateAsync.mockClear();

        render(panel(false));

        await user.click(screen.getByRole("button", { name: "Merge when ready" }));
        await user.click(screen.getByRole("button", { name: "confirm:Merge when ready" }));

        await vi.waitFor(() =>
            expect(autoMerge.mutateAsync).toHaveBeenCalledWith({
                enabled: true,
                expected: { baseBranch: "main", baseSha: "base1", headSha: "a".repeat(40) },
                headSha: "a".repeat(40),
                method: "squash",
            }),
        );
    });

    it("says before auto-merge is turned on that the branch goes with the merge", async () => {
        const user = userEvent.setup();

        ready({ branchDeletion: "chosen", methods: ["squash"] });
        render(panel(false));
        await user.click(screen.getByRole("button", { name: "Merge when ready" }));

        expect(screen.getByText("is set to delete the branch", { exact: false })).toBeTruthy();
    });

    it("says why merging is off whenever the page is stale, not only after a refresh failed", () => {
        ready({ methods: ["squash"] });

        const view = render(panel(false));

        expect(screen.queryByText(WAITS)).toBeNull();

        view.rerender(panel(true));

        expect(screen.getByText(WAITS)).toBeTruthy();
    });

    it.each(["Merge when ready", "Squash and merge"])("keeps keyboard focus on %s when a refresh starts under it, and does not act on it", async (name) => {
        const user = userEvent.setup();

        ready({ methods: ["squash"] });

        const view = render(panel(false));
        const button = screen.getByRole("button", { name });

        button.focus();
        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(button);

        // A background refresh starts while no confirmation is open.
        view.rerender(panel(true));

        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(screen.getByRole("button", { name }));
        expect(screen.getByRole("button", { name }).getAttribute("aria-disabled")).toBe("true");

        await user.click(screen.getByRole("button", { name }));

        expect(screen.queryByRole("button", { name: CONFIRM })).toBeNull();
    });

    it("moves keyboard focus to the panel when a refresh closes the confirmation that was open", async () => {
        const user = userEvent.setup();

        ready({ methods: ["squash"] });

        const view = render(panel(false));

        await user.click(screen.getByRole("button", { name: "Merge when ready" }));
        view.rerender(panel(true));

        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Merge" }).closest("section"));
    });
});

describe("MergePanel buttons in the card", () => {
    const inCard = (state: string, primary: "merge" | "merge_when_ready" = "merge"): { card: (string | null)[]; options: (string | null)[] } => {
        status.current = { data: { autoMergeAllowed: true, autoMergeEnabled: false, methods: ["squash"], state, status: "ok" } };

        const slot = document.createElement("div");
        const view = render(panel(false, { actionSlot: slot, primary }));
        const names = (place: HTMLElement): (string | null)[] =>
            within(place)
                .queryAllByRole("button")
                .map((button) => button.textContent);

        return { card: names(slot), options: names(view.container) };
    };

    it("offers waiting only among the merge options when the host would merge now, and beside the merge when it would not", () => {
        expect(inCard("clean")).toEqual({ card: ["Squash and merge"], options: ["Merge when ready"] });
        expect(inCard("blocked")).toEqual({ card: ["Squash and merge", "Merge when ready"], options: [] });
    });

    it("keeps waiting in the card when that is the card's own next step", () => {
        expect(inCard("clean", "merge_when_ready")).toEqual({ card: ["Squash and merge", "Merge when ready"], options: [] });
    });
});

describe("MergePanel options of a merge", () => {
    const COMMON = {
        expected: { baseBranch: "main", baseSha: "base1", headSha: "a".repeat(40) },
        headSha: "a".repeat(40),
    };
    const confirm = () => fireEvent.click(screen.getByRole("button", { name: "confirm:Merge" }));
    const openMerge = (name: string) => {
        render(panel(false));
        fireEvent.click(screen.getByRole("button", { name }));
    };

    beforeEach(() => {
        merge.mockClear();
    });

    it("sends the branch's deletion and the commit's words the person gave", async () => {
        const user = userEvent.setup();

        ready({ branchDeletion: "offered", methods: ["squash"] });
        openMerge("Squash and merge");

        await user.click(screen.getByRole("checkbox", { name: "Delete the branch fix/thing after the merge" }));
        await user.type(screen.getByLabelText("Commit message"), "Why");

        // A message alone has no title to stand under.
        expect((screen.getByRole("button", { name: "confirm:Merge" }) as HTMLButtonElement).disabled).toBe(true);

        await user.type(screen.getByLabelText("Commit title"), "What");
        merge.mockResolvedValueOnce({ sha: "b", sourceBranch: "kept", status: "ok" });
        confirm();

        await vi.waitFor(() =>
            expect(merge).toHaveBeenCalledWith({ ...COMMON, commit: { body: "Why", title: "What" }, deleteSourceBranch: true, method: "squash" }),
        );
        expect(await screen.findByText("Merged on GitHub. The branch fix/thing could not be deleted: delete it there.")).toBeTruthy();
    });

    it("starts from what the host is set to, and keeps the branch when the person says so", async () => {
        const user = userEvent.setup();

        ready({ branchDeletion: "chosen", methods: ["merge"] });
        openMerge("Merge commit");

        const box = screen.getByRole("checkbox", { name: "Delete the branch fix/thing after the merge" });

        expect(box.getAttribute("aria-checked")).toBe("true");
        // Only a squash makes a commit of its own words.
        expect(screen.queryByLabelText("Commit title")).toBeNull();

        await user.click(box);
        confirm();

        await vi.waitFor(() => expect(merge).toHaveBeenCalledWith({ ...COMMON, deleteSourceBranch: false, method: "merge" }));
    });

    it.each(["none", "always"])("asks nothing about a branch whose deletion is %s", async (branchDeletion) => {
        ready({ branchDeletion, methods: ["merge"] });
        openMerge("Merge commit");

        expect(screen.queryByRole("checkbox")).toBeNull();

        confirm();

        await vi.waitFor(() => expect(merge).toHaveBeenCalledWith({ ...COMMON, method: "merge" }));
    });
});
