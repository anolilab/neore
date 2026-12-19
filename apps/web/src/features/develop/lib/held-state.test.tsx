// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";

import { useHeldState } from "./held-state";

describe("useHeldState", () => {
    it("drops a write from a component that is gone, so a late reply cannot overwrite the text typed in the one that took its place", () => {
        const { result: parent } = renderHook(() => useState<string | null>(null));
        const { result: first, unmount } = renderHook(() => useHeldState<string | null>(null, parent.current));
        const [, lateWrite] = first.current;

        unmount();

        const { result: second } = renderHook(() => useHeldState<string | null>(null, parent.current));

        act(() => {
            second.current[1]("newer text");
        });
        act(() => {
            lateWrite(null);
            lateWrite((current) => `${current ?? ""} stale`);
        });

        expect(parent.current[0]).toBe("newer text");
    });

    it("still takes the writes of the component that is on screen", () => {
        const { result: parent } = renderHook(() => useState<string | null>(null));
        const { result: view } = renderHook(() => useHeldState<string | null>(null, parent.current));

        act(() => {
            view.current[1]("typed");
        });

        expect(parent.current[0]).toBe("typed");
    });
});
