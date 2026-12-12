/**
 * Each content line of a diff the reviewer cannot comment on still has a copy-link action: it puts the host's anchor for
 * that line, on the pull request's files page, on the clipboard, once the file's anchor has been worked out. One live region for the
 * whole diff announces the result.
 */

import { createHash } from "node:crypto";

import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import DiffView from "./diff-view";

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
const PATCH = "@@ -1,2 +1,2 @@\n keep\n-old\n+new\n";
const PULL = "https://github.com/octo/hello/pull/7";
const SHA = "a".repeat(40);

const click = async (element: HTMLElement) => {
    fireEvent.click(element);
    // The clipboard write settles after a few microtasks; let the state it sets land.
    await act(async () => {
        await Promise.resolve();
    });
};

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
        const removed = await screen.findByRole("button", { name: "Copy link to the old file, line 2" });
        const added = screen.getByRole("button", { name: "Copy link to the new file, line 2" });

        await click(removed);

        expect(writeText).toHaveBeenLastCalledWith(`${PULL}/files#${anchor}L2`);

        await click(added);

        expect(writeText).toHaveBeenLastCalledWith(`${PULL}/files#${anchor}R2`);
        expect(screen.getAllByRole("status")).toHaveLength(1);
        expect(screen.getByRole("status").textContent).toBe("Link copied");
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

        const copy = await screen.findByRole("button", { name: "Copy link to the new file, line 2" });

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

        const copy = await screen.findByRole("button", { name: "Copy link to the new file, line 2" });

        copy.focus();
        // The base moved and the patch with it: same branch, head, side, number and text, so only the base commit tells the rows apart.
        rerender(view("t"));

        expect(onLinkFocusLost).toHaveBeenCalledTimes(1);
    });

    it("drops a copy waiting for the clipboard when another patch shows at once, so it does not copy a line number of other code", async () => {
        let release: (value: undefined) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers
        const gate = new Promise<undefined>((resolve) => {
            release = resolve;
        });
        const writeText = vi
            .fn<(text: string) => Promise<void>>()
            .mockImplementationOnce(async () => {
                await gate;
            })
            .mockResolvedValue(undefined);

        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

        const B = "b".repeat(40);
        const { rerender } = render(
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

        fireEvent.click(await screen.findByRole("button", { name: "Copy link to the new file, line 2" }));
        fireEvent.click(screen.getByRole("button", { name: "Copy link to the old file, line 2" }));
        // Another patch shows in the same render that makes it current: the link stays available, but the waiting copy is of another patch.
        rerender(
            <DiffView baseBranch="main" baseSha="s" headSha={B} patch={PATCH} patchBase="main" patchBaseSha="s" patchSha={B} path="src/a.ts" pullUrl={PULL} />,
        );
        await act(async () => {
            release(undefined);
        });

        expect(writeText).toHaveBeenCalledTimes(1);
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

        await click(await screen.findByRole("button", { name: "Copy link to the new file, line 2" }));

        // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access -- the check mark is an icon with no text
        expect(container.querySelectorAll("svg.lucide-check")).toHaveLength(1);
        expect(screen.getByRole("status").textContent).toBe("Link copied");

        // The same line (path, side, number, text) in another comparison: it was never copied from this diff.
        rerender(view(B));
        await screen.findByRole("button", { name: "Copy link to the new file, line 2" });

        // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access -- the check mark is an icon with no text
        expect(container.querySelectorAll("svg.lucide-check")).toHaveLength(0);
        expect(screen.getByRole("status").textContent).toBe("");
    });
});
