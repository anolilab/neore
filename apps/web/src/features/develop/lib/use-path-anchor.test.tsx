// @vitest-environment jsdom
import { renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { useDiffFileLink } from "./use-path-anchor";

const PULL = "https://github.com/octo/hello/pull/7";
const LINK = /\/pull\/7\/files#diff-[\da-f]{64}$/;
const shown = { base: "main", baseSha: "base1", sha: "head1" };

/** Renders the link for a patch and the current comparison next to one that matches, and waits for the matching one: the anchor is then known to both. */
const linkNextToControl = async (patch: Parameters<typeof useDiffFileLink>[2], current: Parameters<typeof useDiffFileLink>[3], stale = false) => {
    const { result: matching } = renderHook(() => useDiffFileLink("src/a.ts", PULL, shown, { ...shown }));
    const { result: tested } = renderHook(() => useDiffFileLink("src/a.ts", PULL, patch, current, stale));

    await waitFor(() => expect(matching.current).toMatch(LINK));

    return tested.current;
};

describe("useDiffFileLink", () => {
    it("builds the link when the patch on screen is the comparison the pull request is at now", async () => {
        const { result } = renderHook(() => useDiffFileLink("src/a.ts", PULL, shown, { ...shown }));

        await waitFor(() => expect(result.current).toMatch(LINK));
    });

    it.each([
        ["another head", { ...shown, sha: "head2" }],
        ["another base branch", { ...shown, base: "release" }],
        ["another base commit", { ...shown, baseSha: "base2" }],
        ["no base commit now", { ...shown, baseSha: undefined }],
    ])("offers no link for a patch read at a comparison other than the current one: %s", async (_name, current) => {
        expect(await linkNextToControl(shown, current)).toBeUndefined();
    });

    it("offers no link for a patch without a verified base commit, or while the pull request is stale", async () => {
        expect(await linkNextToControl({ ...shown, baseSha: "" }, { ...shown, baseSha: "" })).toBeUndefined();
        expect(await linkNextToControl(shown, { ...shown }, true)).toBeUndefined();
    });
});
