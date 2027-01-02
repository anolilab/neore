/** Steps changed in two places are offered with both choices, by mouse and by keyboard, and the region that announces them is on the page before they come. */

// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ConflictRow } from "./workflow-conflict-notice";
import WorkflowConflictNotice from "./workflow-conflict-notice";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

afterEach(cleanup);

const KEEP_MINE = /^Keep mine/u;

const edited: ConflictRow = { id: "b", kind: "edited", label: "Write the summary", theirsRemoved: false };

const show = (conflicts: ConflictRow[]) => {
    const onChoose = vi.fn();
    const onShow = vi.fn();

    render(<WorkflowConflictNotice conflicts={conflicts} onChoose={onChoose} onShow={onShow} />);

    return { onChoose, onShow };
};

describe("steps changed in two places", () => {
    it("keeps an empty live region on the page when there is nothing to choose", () => {
        show([]);

        expect(screen.getByRole("status").textContent).toBe("");
    });

    it("names the step and offers both versions, and a click on either is the person's choice", async () => {
        const user = userEvent.setup();
        const { onChoose } = show([edited]);

        expect(screen.getByRole("status").textContent).toContain("“Write the summary” was also changed somewhere else.");

        await user.click(screen.getByRole("button", { name: "Keep mine, for “Write the summary”" }));
        await user.click(screen.getByRole("button", { name: "Use theirs, for “Write the summary”" }));

        expect(onChoose.mock.calls).toEqual([
            ["b", "mine"],
            ["b", "theirs"],
        ]);
    });

    it("can be answered with the keyboard alone", async () => {
        const user = userEvent.setup();
        const { onChoose, onShow } = show([edited]);

        await user.tab();
        await user.keyboard("{Enter}");

        expect(onShow).toHaveBeenCalledWith("b");

        await user.tab();
        await user.keyboard("{Enter}");
        await user.tab();
        await user.keyboard(" ");

        expect(onChoose.mock.calls).toEqual([
            ["b", "mine"],
            ["b", "theirs"],
        ]);
    });

    it("says what happened in each case: removed there, removed here, put into a group that is gone", () => {
        show([
            { ...edited, id: "1", theirsRemoved: true },
            { ...edited, id: "2", kind: "removed" },
            { ...edited, id: "3", kind: "group" },
        ]);

        const text = screen.getByRole("status").textContent;

        expect(text).toContain("was removed somewhere else, and you changed it.");
        expect(text).toContain("You removed “Write the summary”, but it was changed somewhere else.");
        expect(text).toContain("was put into a group that was removed somewhere else.");
        expect(screen.getAllByRole("button", { name: KEEP_MINE })).toHaveLength(3);
    });
});
