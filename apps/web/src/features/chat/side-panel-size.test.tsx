import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";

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

    it("keeps a stored size within the panels' limits", () => {
        store().setUserPreferences({ sidePanelSize: 95 });

        expect(renderHook(() => useSidePanelSize(50)).result.current).toMatchObject({ chatSize: "30%", panelSize: "70%" });
    });
});
