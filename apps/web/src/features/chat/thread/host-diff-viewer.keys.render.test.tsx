/** Moving through an agent's diff by change and by file, beside the keys its lists of lines already have. */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import HostDiffViewer from "./host-diff-viewer";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

    return {
        Trans: ({ children }: { children: unknown }) => <>{children as never}</>,
        useLingui: () => {
            return { t: text };
        },
    };
});

const PATCH = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,1 +1,2 @@",
    " first",
    "+second",
    "@@ -10,1 +10,2 @@",
    " tenth",
    "+eleventh",
    "diff --git a/src/b.ts b/src/b.ts",
    "--- a/src/b.ts",
    "+++ b/src/b.ts",
    "@@ -1,1 +1,2 @@",
    " other",
    "+more",
].join("\n");

const line = (text: string) => screen.getByRole("option", { name: new RegExp(`${text}$`, "u") });
// eslint-disable-next-line testing-library/no-node-access -- focus placement is what these tests assert
const focused = () => document.activeElement;
const file = (path: string) => screen.getByRole("region", { name: `Changes to ${path}` });

describe("HostDiffViewer: the review keys", () => {
    beforeEach(() => {
        Element.prototype.scrollIntoView = vi.fn();
    });

    it("moves by change and by file, stays put at both ends, and has no viewed keys", async () => {
        const user = userEvent.setup();

        render(<HostDiffViewer comment={{ messageId: "m1", threadId: "t1" }} patch={PATCH} />);

        await user.click(line("second"));
        await user.keyboard("j");
        expect(focused()).toBe(line("tenth"));

        await user.keyboard("j");
        expect(focused()).toBe(line("other"));

        await user.keyboard("jnvu");
        expect(focused()).toBe(line("other"));

        await user.keyboard("k");
        expect(focused()).toBe(line("tenth"));

        await user.keyboard("n");
        expect(focused()).toBe(file("src/b.ts"));

        await user.keyboard("p");
        expect(focused()).toBe(file("src/a.ts"));

        await user.keyboard("pk");
        expect(focused()).toBe(file("src/a.ts"));
    });

    it("keeps the list's own keys, and a letter typed in a comment box", async () => {
        const user = userEvent.setup();

        render(<HostDiffViewer comment={{ messageId: "m1", threadId: "t1" }} patch={PATCH} />);

        await user.click(line("first"));
        await user.keyboard("j");
        // The line a change was reached at is the list's tab stop: the arrows go on from there.
        await user.keyboard("{ArrowDown}");
        expect(focused()).toBe(line("eleventh"));

        await user.keyboard("{Home}");
        expect(focused()).toBe(line("first"));

        await user.keyboard("{Shift>}{ArrowDown}{/Shift}");
        expect(line("first").getAttribute("aria-selected")).toBe("true");
        expect(line("second").getAttribute("aria-selected")).toBe("true");

        await user.keyboard("{Escape}jj{End} ");
        expect(line("more").getAttribute("aria-selected")).toBe("true");

        await user.keyboard("c");
        const box = screen.getByRole<HTMLTextAreaElement>("textbox");

        await user.keyboard("jk np");
        expect(box.value).toBe("jk np");
        expect(focused()).toBe(box);

        // From a line again, a move leaves the box and its text where they are.
        await user.tab({ shift: true });
        await user.keyboard("p");
        expect(focused()).toBe(file("src/a.ts"));
        expect(box.isConnected).toBe(true);
        expect(box.value).toBe("jk np");
    });

    it("goes from block to block in a large diff, whose lines are drawn in blocks of 100", async () => {
        const user = userEvent.setup();
        // The second change starts right after the first block's last line.
        const hunk = (start: number, count: number) => [
            `@@ -${String(start)},${String(count)} +${String(start)},${String(count)} @@`,
            ...Array.from({ length: count }, (_, index) => ` row ${String(start + index)}`),
        ];
        const patch = ["--- a/src/big.ts", "+++ b/src/big.ts", ...hunk(1, 98), ...hunk(200, 500)].join("\n");

        render(<HostDiffViewer comment={{ messageId: "m1", threadId: "t1" }} patch={patch} />);

        await user.click(line("row 97"));
        await user.keyboard("{ArrowDown}{ArrowDown}");
        expect(focused()).toBe(line("row 200"));

        await user.keyboard("{Home}j");
        expect(focused()).toBe(line("row 200"));

        // The selected line is in the first change, and a selection stays in one.
        await user.keyboard("{Escape}{Shift>}{ArrowDown}{ArrowDown}{/Shift}{End}");
        expect(screen.getAllByRole("option", { selected: true })).toHaveLength(3);
        expect(focused()).toBe(line("row 699"));

        await user.keyboard("k");
        expect(focused()).toBe(line("row 1"));
    });

    it("moves through a read-only diff as well, from its one tab stop and from a line that was clicked", async () => {
        const user = userEvent.setup();

        render(<HostDiffViewer patch={PATCH} />);

        // Both files have a change with the first header.
        const change = (header: string) => screen.getAllByRole("group", { name: `Change: ${header}` })[0];
        const group = (path: string) => screen.getByRole("group", { name: `Changes to ${path}` });

        await user.tab();
        await user.keyboard("jj");
        expect(focused()).toBe(change("@@ -10,1 +10,2 @@"));

        await user.keyboard("n");
        expect(focused()).toBe(group("src/b.ts"));

        await user.keyboard("n");
        expect(focused()).toBe(group("src/b.ts"));

        await user.click(screen.getByText("+second"));
        await user.keyboard("j");
        expect(focused()).toBe(change("@@ -10,1 +10,2 @@"));

        // The click is behind: back on the file, the keys start at the file again.
        await user.keyboard("npj");
        expect(focused()).toBe(change("@@ -1,1 +1,2 @@"));
    });
});
