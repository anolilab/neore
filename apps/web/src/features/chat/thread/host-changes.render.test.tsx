// @vitest-environment jsdom

import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import HostChanges from "./host-changes";
import { turnDiffChannel } from "./turn-diff-request";

vi.mock("@lingui/react/macro", () => {
    return {
        Plural: ({ one, other, value }: { one: string; other: string; value: number }) => (value === 1 ? one : other).split("#").join(String(value)),
        Trans: ({ children }: { children: unknown }) => children,
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

// Asks the computer about one block of the diff, over the chat and the backend: neither is here (`block-undo.stories.tsx`).
vi.mock("@/features/chat/checkpoints/block-undo", () => {
    return { BlockUndoProvider: ({ children }: { children: unknown }) => children };
});

// The draft reaches for the backend; it has its own suite (`host/diff-comments.render.test.tsx`).
vi.mock("@/features/chat/host/diff-comments-draft", () => {
    return { default: () => null };
});

const ONE_FILE = /1 file changed/u;
const TOO_LARGE = /too large/u;

const files = [
    { added: 2, path: "src/a.ts", removed: 1 },
    { added: 4, path: "b.md", removed: 0 },
];

// The dialog's scroll area measures itself; jsdom has no layout.
/* eslint-disable class-methods-use-this -- an inert stand-in */
class InertResizeObserver {
    public disconnect(): void {}

    public observe(): void {}

    public unobserve(): void {}
}
/* eslint-enable class-methods-use-this */

beforeEach(() => {
    vi.stubGlobal("ResizeObserver", InertResizeObserver);
});

describe("a host turn's changes", () => {
    it("lists each file with its counts and opens the patch as plain text", async () => {
        const user = userEvent.setup();

        render(<HostChanges changes={{ files, patch: "--- a/src/a.ts\n+++ b/src/a.ts\n+<img src=x onerror=alert(1)>\n" }} />);

        expect(screen.getByTitle("src/a.ts")).toBeTruthy();
        expect(screen.getByText("b.md")).toBeTruthy();
        expect(screen.queryByTestId("host-changes-patch")).toBeNull();

        await user.click(screen.getByRole("button", { name: "Open diff" }));

        const patch = screen.getByTestId("host-changes-patch");

        expect(patch.textContent).toContain("+<img src=x onerror=alert(1)>");
        expect(screen.queryByRole("img")).toBeNull();
    });

    it("spells out what a path hides wherever the file is named", async () => {
        const path = "src/\u{202E}a.ts";
        const user = userEvent.setup();

        render(
            <HostChanges
                changes={{ files: [{ added: 1, path, removed: 1 }], patch: `--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-a\n+b\n` }}
                messageId="m1"
                threadId="t1"
            />,
        );

        expect(screen.getByRole("button", { name: "Comment on src/⟨U+202E⟩a.ts" })).toBeTruthy();
        await user.click(screen.getByRole("button", { name: "Open diff" }));
        expect(screen.getByRole("heading", { name: "src/⟨U+202E⟩a.ts" })).toBeTruthy();
        expect(screen.getByRole("region", { name: "Changes to src/⟨U+202E⟩a.ts" })).toBeTruthy();
        expect(screen.getByRole("listbox", { name: "Lines of src/⟨U+202E⟩a.ts" })).toBeTruthy();
    });

    it("opens at the file a name in its own reply asks for", async () => {
        const patch =
            "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\ndiff --git a/b.md b/b.md\n--- a/b.md\n+++ b/b.md\n@@ -1 +1 @@\n-a\n+b\n";
        const scrolled = vi.fn();

        Element.prototype.scrollIntoView = scrolled;
        render(<HostChanges changes={{ files, patch }} messageId="m1" replyId="m1" threadId="t1" />);

        act(() => turnDiffChannel.request({ messageId: "another", path: "b.md" }));
        expect(screen.queryByTestId("host-changes-patch")).toBeNull();

        act(() => turnDiffChannel.request({ messageId: "m1", path: "b.md" }));
        expect(screen.getByTestId("host-changes-patch")).toBeTruthy();
        await waitFor(() => expect(scrolled).toHaveBeenCalled());
        expect(document.activeElement?.getAttribute("aria-label")).toBe("Changes to b.md");
    });

    it("counts one file in the singular", () => {
        render(<HostChanges changes={{ files: files.slice(0, 1), patch: "--- a\n" }} />);

        expect(screen.getByText(ONE_FILE)).toBeTruthy();
    });

    it("says the diff is too large and offers no diff, keeping the files", () => {
        render(<HostChanges changes={{ files, patch: { tooLarge: true } }} />);

        expect(screen.getByTitle("src/a.ts")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Open diff" })).toBeNull();
        expect(screen.getByText(TOO_LARGE)).toBeTruthy();
    });
});
