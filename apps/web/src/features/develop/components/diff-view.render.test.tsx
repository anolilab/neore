/**
 * Each content line of a diff the reviewer cannot comment on still has a copy-link action: it puts the host's anchor for
 * that line, on the pull request's files page, on the clipboard, once the file's anchor has been worked out. One live region for the
 * whole diff announces the result.
 */

import { createHash } from "node:crypto";

import { CheckIcon } from "@phosphor-icons/react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import DiffView from "./diff-view";

/** An icon has no name in the page, only its drawing. */
const CHECK = `path[d="${/ d="([^"]+)"/.exec(renderToStaticMarkup(<CheckIcon />))?.[1] ?? ""}"]`;

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { t: text };
        },
    };
});

const COPY_LINK = /Copy link/;
const PATCH = "@@ -1,2 +1,2 @@\n keep\n-old\n+fresh\n";
const PULL = "https://github.com/octo/hello/pull/7";
const SHA = "a".repeat(40);

const click = async (element: HTMLElement) => {
    fireEvent.click(element);
    // The clipboard write settles after a few microtasks; let the state it sets land.
    await act(async () => {
        await Promise.resolve();
    });
};

// A touch screen shows every line's copy control; the tests that look for one do not hover first. Hover and focus reveal have their own tests.
beforeEach(() => {
    Object.defineProperty(globalThis, "matchMedia", {
        configurable: true,
        value: (query: string) => {
            return { addEventListener: () => {}, matches: true, media: query, removeEventListener: () => {} };
        },
        writable: true,
    });
});

const TOTAL = /^[12]$/u;
/** A changed word: its text, or the piece of code in it that has a colour. */
const MARKED = ".diff-word, .diff-word *";

describe("DiffView copy link", () => {
    beforeEach(() => {
        // The copy result is set two animation frames after the write; this test is not about frames, so they pass at once.
        vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
            callback();

            return 0;
        });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("copies the link to a line on the new side, and to a removed line on the old side, on the files page", async () => {
        const writeText = vi.fn(async () => {});

        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

        render(
            <DiffView
                baseBranch="main"
                baseSha="s"
                headSha={SHA}
                patch={PATCH}
                patchBase="main"
                patchBaseSha="s"
                patchSha={SHA}
                path="src/a.ts"
                pullUrl={PULL}
            />,
        );

        const anchor = `diff-${createHash("sha256").update("src/a.ts").digest("hex")}`;

        // The removed line (old side) and the added line (new side) are both numbered 2; the side is in each name.
        // The buttons appear once the file's anchor is known.
        const removed = await screen.findByTitle("Copy link to the old file, line 2");
        const added = screen.getByTitle("Copy link to the new file, line 2");

        await click(removed);

        expect(writeText).toHaveBeenLastCalledWith(`${PULL}/files#${anchor}L2`);

        await click(added);

        expect(writeText).toHaveBeenLastCalledWith(`${PULL}/files#${anchor}R2`);
        expect(screen.getAllByRole("status")).toHaveLength(1);
        expect(screen.getByRole("status").textContent).toBe("Link copied");
    });

    it.each([false, true])("marks the words that changed in a line (side by side: %s)", (isSideBySide) => {
        render(
            <DiffView
                baseBranch="main"
                baseSha="s"
                headSha={SHA}
                isSideBySide={isSideBySide}
                patch={"@@ -1,2 +1,2 @@\n-const total = 1;\n-gone\n+const total = 2;\n+entirely different\n"}
                patchBase="main"
                patchBaseSha="s"
                patchSha={SHA}
                path="src/a.ts"
                pullUrl={PULL}
            />,
        );

        expect(screen.getAllByText(TOTAL, { selector: MARKED }).map((mark) => mark.textContent)).toEqual(["1", "2"]);
    });

    it("offers no copy action when the pull request address has no known shape", async () => {
        // A diff with a good address renders beside it: its buttons appear only once the file's anchor is known, so waiting
        // for them means the anchors of both are in, and the bad address is then judged on its own.
        render(
            <>
                <div data-testid="bad">
                    <DiffView
                        baseBranch="main"
                        baseSha="s"
                        headSha={SHA}
                        patch={PATCH}
                        patchBase="main"
                        patchBaseSha="s"
                        patchSha={SHA}
                        path="src/a.ts"
                        pullUrl="https://example.test/x"
                    />
                </div>
                <DiffView
                    baseBranch="main"
                    baseSha="s"
                    headSha={SHA}
                    patch={PATCH}
                    patchBase="main"
                    patchBaseSha="s"
                    patchSha={SHA}
                    path="src/a.ts"
                    pullUrl={PULL}
                />
            </>,
        );

        await screen.findAllByRole("button", { name: COPY_LINK });

        expect(within(screen.getByTestId("bad")).queryByRole("button")).toBeNull();
    });

    it("offers no copy action when both base commits are empty strings", async () => {
        render(
            <>
                <div data-testid="empty">
                    <DiffView
                        baseBranch="main"
                        baseSha=""
                        headSha={SHA}
                        patch={PATCH}
                        patchBase="main"
                        patchBaseSha=""
                        patchSha={SHA}
                        path="src/a.ts"
                        pullUrl={PULL}
                    />
                </div>
                <DiffView
                    baseBranch="main"
                    baseSha="s"
                    headSha={SHA}
                    patch={PATCH}
                    patchBase="main"
                    patchBaseSha="s"
                    patchSha={SHA}
                    path="src/a.ts"
                    pullUrl={PULL}
                />
            </>,
        );

        await screen.findAllByRole("button", { name: COPY_LINK });

        expect(within(screen.getByTestId("empty")).queryByRole("button")).toBeNull();
    });

    it("does not carry a focused line copy button over to a different line when another comparison shows at once", async () => {
        const onLinkFocusLost = vi.fn();
        const B = "b".repeat(40);
        const { rerender } = render(
            <DiffView
                baseBranch="main"
                baseSha="s"
                headSha={SHA}
                onLinkFocusLost={onLinkFocusLost}
                patch={PATCH}
                patchBase="main"
                patchBaseSha="s"
                patchSha={SHA}
                path="src/a.ts"
                pullUrl={PULL}
            />,
        );

        const copy = await screen.findByTitle("Copy link to the new file, line 2");

        copy.focus();
        rerender(
            <DiffView
                baseBranch="main"
                baseSha="s"
                headSha={B}
                onLinkFocusLost={onLinkFocusLost}
                patch={"@@ -1,2 +1,2 @@\n other\n-x\n+y\n"}
                patchBase="main"
                patchBaseSha="s"
                patchSha={B}
                path="src/a.ts"
                pullUrl={PULL}
            />,
        );

        expect(onLinkFocusLost).toHaveBeenCalledTimes(1);
    });

    it("hands focus on when a focused row stays rendered but loses its copy action", async () => {
        const onLinkFocusLost = vi.fn();
        const diff = (pullUrl: string) => (
            <DiffView
                baseBranch="main"
                baseSha="s"
                headSha={SHA}
                onLinkFocusLost={onLinkFocusLost}
                patch={PATCH}
                patchBase="main"
                patchBaseSha="s"
                patchSha={SHA}
                path="src/a.ts"
                pullUrl={pullUrl}
            />
        );
        const { rerender } = render(diff(PULL));

        await screen.findByTitle("Copy link to the new file, line 2");

        // eslint-disable-next-line testing-library/no-node-access -- the row is the focus holder
        const row = screen.getByText("+fresh").closest(".group") as HTMLElement;

        act(() => {
            row.focus();
        });
        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(row);

        // The address no longer names a pull request: the row is still there, as plain text, and focus must not be left on it.
        rerender(diff("https://example.test/x"));

        expect(row.isConnected).toBe(true);
        expect(row.getAttribute("role")).toBeNull();
        expect(onLinkFocusLost).toHaveBeenCalledTimes(1);
    });

    it("does not carry a focused line copy button over to the same line of another base commit", async () => {
        const onLinkFocusLost = vi.fn();
        const view = (baseSha: string) => (
            <DiffView
                baseBranch="main"
                baseSha={baseSha}
                headSha={SHA}
                onLinkFocusLost={onLinkFocusLost}
                patch={PATCH}
                patchBase="main"
                patchBaseSha={baseSha}
                patchSha={SHA}
                path="src/a.ts"
                pullUrl={PULL}
            />
        );
        const { rerender } = render(view("s"));

        const copy = await screen.findByTitle("Copy link to the new file, line 2");

        copy.focus();
        // The base moved and the patch with it: same branch, head, side, number and text, so only the base commit tells the rows apart.
        rerender(view("t"));

        expect(onLinkFocusLost).toHaveBeenCalledTimes(1);
    });

    it("does not show a line of a replacement patch as copied when it has the same path, side and number as the line copied before", async () => {
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn(async () => {}) } });

        const B = "b".repeat(40);
        const view = (sha: string) => (
            <DiffView
                baseBranch="main"
                baseSha="s"
                headSha={sha}
                patch={PATCH}
                patchBase="main"
                patchBaseSha="s"
                patchSha={sha}
                path="src/a.ts"
                pullUrl={PULL}
            />
        );
        const { container, rerender } = render(view(SHA));

        await click(await screen.findByTitle("Copy link to the new file, line 2"));

        // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access -- the check mark is an icon with no text
        expect(container.querySelectorAll(CHECK)).toHaveLength(1);
        expect(screen.getByRole("status").textContent).toBe("Link copied");

        // The same line (path, side, number, text) in another comparison: it was never copied from this diff.
        rerender(view(B));
        await screen.findByTitle("Copy link to the new file, line 2");

        // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access -- the check mark is an icon with no text
        expect(container.querySelectorAll(CHECK)).toHaveLength(0);
        expect(screen.getByRole("status").textContent).toBe("");
    });
});

describe("DiffView code colours", () => {
    it("colours the code of a line, as text, and leaves what the line says as it was", () => {
        const line = '+const a = "<img src=x onerror=alert(1)>";';

        render(
            <DiffView
                baseBranch="main"
                headSha={SHA}
                patch={`@@ -1 +1,2 @@\n keep\n${line}\n`}
                patchBase="main"
                patchSha={SHA}
                path="src/a.ts"
                pullUrl={PULL}
            />,
        );

        const keyword = screen.getByText("const");

        expect(keyword.style.getPropertyValue("--diff-token")).not.toBe("");
        expect(keyword.parentElement?.textContent).toBe(line);
        expect(screen.queryByRole("img")).toBeNull();
    });
});

describe("DiffView with a pointer that can hover", () => {
    beforeEach(() => {
        Object.defineProperty(globalThis, "matchMedia", {
            configurable: true,
            value: (query: string) => {
                return { addEventListener: () => {}, matches: false, media: query, removeEventListener: () => {} };
            },
            writable: true,
        });
    });

    const LARGE = `@@ -1,400 +1,400 @@\n${Array.from({ length: 400 }, (_unused, index) => `+line ${String(index + 1)}`).join("\n")}\n`;
    const large = () => (
        <DiffView baseBranch="main" baseSha="s" headSha={SHA} patch={LARGE} patchBase="main" patchBaseSha="s" patchSha={SHA} path="notes.txt" pullUrl={PULL} />
    );

    // The pointer's own buttons, which only a revealed line mounts (a row is a button for a keyboard and a screen reader, and is not one of these).
    // eslint-disable-next-line testing-library/no-node-access -- counts the <button> elements, not the rows that act as buttons
    const lineButtons = () => document.querySelectorAll("button");

    it("mounts no copy button and one live region for a large patch, and shows the control only for the line the pointer is on", async () => {
        render(large());

        // The file's anchor is worked out asynchronously; hovering a line is what makes its control appear once it is.
        // eslint-disable-next-line testing-library/no-node-access -- the row is the element the pointer enters
        const row = screen.getByText("+line 7").closest(".group") as HTMLElement;

        expect(lineButtons()).toHaveLength(0);
        expect(screen.getAllByRole("status")).toHaveLength(1);

        fireEvent.mouseEnter(row);

        expect(await within(row).findByTitle("Copy link to the new file, line 7")).toBeTruthy();
        expect(lineButtons()).toHaveLength(1);

        fireEvent.mouseLeave(row);

        expect(lineButtons()).toHaveLength(0);
    });

    it("makes one row of a large patch the tab stop, and names each row for the copy it does", async () => {
        render(large());

        // eslint-disable-next-line testing-library/no-node-access -- the rows are the tab stops
        const rows = () => [...document.querySelectorAll<HTMLElement>("[data-copy-row]")];

        await waitFor(() => {
            expect(rows()).toHaveLength(400);
        });

        expect(rows().filter((row) => row.tabIndex === 0)).toHaveLength(1);
        expect(rows()[0]?.getAttribute("role")).toBe("button");
        expect(rows()[6]?.getAttribute("aria-label")).toBe("Copy link to the new file, line 7: +line 7");
    });

    it("lets a keyboard user reach a line, see its copy control, and copy its link with Enter or a click, with no button mounted on the other lines", async () => {
        const user = userEvent.setup();

        const writeText = vi.fn(async () => {});

        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
        vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
            callback();

            return 0;
        });
        render(large());

        // eslint-disable-next-line testing-library/no-node-access -- the row is the tab stop
        const row = screen.getByText("+line 7").closest(".group") as HTMLElement;

        await waitFor(() => {
            expect(row.getAttribute("role")).toBe("button");
        });
        // Not the stop yet: one row of the patch is, and the others are reached with the arrow keys.
        expect(row.tabIndex).toBe(-1);
        expect(lineButtons()).toHaveLength(0);

        act(() => {
            row.focus();
        });

        expect(row.tabIndex).toBe(0);
        expect(await within(row).findByTitle("Copy link to the new file, line 7")).toBeTruthy();
        expect(lineButtons()).toHaveLength(1);

        act(() => {
            row.focus();
        });
        await user.keyboard("{ArrowDown}");

        expect(document.activeElement?.getAttribute("aria-label")).toContain("line 8");

        act(() => {
            row.focus();
        });
        await user.keyboard("{Enter}");
        await act(async () => {
            await Promise.resolve();
        });

        expect(writeText).toHaveBeenCalledTimes(1);
        expect(String((writeText.mock.calls as unknown[][])[0]?.[0])).toContain("R7");

        // A press on the visible copy icon does not move focus onto it (it is hidden from a screen reader; the row is the control).
        expect(fireEvent.mouseDown(within(row).getByTitle("Copy link to the new file, line 7"))).toBe(false);

        // A click on the row (what a screen reader or voice control sends) copies too, once.
        fireEvent.click(row);
        await act(async () => {
            await Promise.resolve();
        });

        expect(writeText).toHaveBeenCalledTimes(2);
        vi.unstubAllGlobals();
    });

    it("goes on to the next block of a large diff with the arrow keys", async () => {
        const user = userEvent.setup();
        const lines = Array.from({ length: 600 }, (_, index) => ` row ${String(index + 1)}`);

        render(
            <DiffView
                baseBranch="main"
                baseSha="s"
                headSha={SHA}
                patch={["@@ -1,600 +1,600 @@", ...lines].join("\n")}
                patchBase="main"
                patchBaseSha="s"
                patchSha={SHA}
                path="src/a.ts"
                pullUrl={PULL}
            />,
        );

        const last = await screen.findByRole("button", { name: "Copy link to the new file, line 99: row 99" });

        act(() => last.focus());
        await user.keyboard("{ArrowDown}");
        expect(document.activeElement?.getAttribute("aria-label")).toContain("line 100:");

        await user.keyboard("{ArrowUp}");
        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(last);
    });

    it("side by side, has each line's control once, in the order of the pairs, and the arrows go through them", async () => {
        const user = userEvent.setup();

        render(
            <DiffView
                baseBranch="main"
                baseSha="s"
                headSha={SHA}
                isSideBySide
                patch={["@@ -1,3 +1,2 @@", " same", "-old one", "-old two", "+new one"].join("\n")}
                patchBase="main"
                patchBaseSha="s"
                patchSha={SHA}
                path="src/a.ts"
                pullUrl={PULL}
            />,
        );

        const names = () => screen.getAllByRole("button").map((button) => button.getAttribute("aria-label"));

        await waitFor(() =>
            expect(names()).toEqual([
                "Copy link to the new file, line 1:  same",
                "Copy link to the old file, line 2: -old one",
                "Copy link to the new file, line 2: +new one",
                "Copy link to the old file, line 3: -old two",
            ]),
        );
        // Unchanged text stands on both sides, and is told once.
        expect(screen.getAllByText("same", { exact: false })).toHaveLength(2);

        act(() => screen.getAllByRole("button")[0]?.focus());
        await user.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(screen.getAllByRole("button")[3]);
    });
});
