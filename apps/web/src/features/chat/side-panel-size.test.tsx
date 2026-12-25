import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useUIStateStore } from "@/features/layout/stores/ui-state-store";

import { useSidePanelSize } from "./side-panel-size";

const store = () => useUIStateStore.getState();

beforeEach(() => store().setUserPreferences({ sidePanelSize: undefined }));

describe("useSidePanelSize", () => {
    it("keeps what the person dragged for the next chat, and ignores layouts the library makes itself", () => {
        const { result, unmount } = renderHook(() => useSidePanelSize(50));

        expect(result.current).toMatchObject({ chatSize: "50%", panelSize: "50%" });

        act(() => result.current.onLayoutChanged({ canvas: 40, thread: 60 }, { isUserInteraction: false }));
        expect(result.current.panelSize).toBe("50%");

        act(() => result.current.onLayoutChanged({ canvas: 35, thread: 65 }, { isUserInteraction: true }));
        unmount();

        expect(renderHook(() => useSidePanelSize(50)).result.current).toMatchObject({ chatSize: "65%", panelSize: "35%" });
    });

    it("goes back to the default when it is reset", () => {
        store().setUserPreferences({ sidePanelSize: 35 });

        const { result } = renderHook(() => useSidePanelSize(40));
        const resize = vi.fn();

        result.current.panelRef.current = { resize } as never;
        act(() => result.current.resetSize());

        expect(resize).toHaveBeenCalledWith("40%");
        expect(result.current.panelSize).toBe("40%");
    });

    it("keeps a stored size within the panels' limits", () => {
        store().setUserPreferences({ sidePanelSize: 95 });

        expect(renderHook(() => useSidePanelSize(50)).result.current).toMatchObject({ chatSize: "30%", panelSize: "70%" });
    });
});
