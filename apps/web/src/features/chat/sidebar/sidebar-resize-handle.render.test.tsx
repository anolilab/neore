// @vitest-environment jsdom

import { DirectionProvider } from "@neore/ui/components/direction";
import { fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useUIStateStore } from "@/features/layout/stores/ui-state-store";

import SidebarResizeHandle from "./sidebar-resize-handle";

const WINDOW_WIDTH = 1400;
const PANEL_WIDTH = 400;

describe("dragging the edge of the details panel", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it.each([
        { clientX: WINDOW_WIDTH - PANEL_WIDTH, direction: "ltr" as const },
        { clientX: PANEL_WIDTH, direction: "rtl" as const },
    ])("measures the width from the window edge the panel sits at ($direction)", ({ clientX, direction }) => {
        vi.stubGlobal("innerWidth", WINDOW_WIDTH);

        const { container } = render(
            <DirectionProvider direction={direction}>
                <SidebarResizeHandle />
            </DirectionProvider>,
        );

        // eslint-disable-next-line testing-library/no-node-access -- a pointer-only strip, hidden from assistive technology
        fireEvent.mouseDown(container.firstElementChild as Element);
        fireEvent.mouseMove(document, { clientX });
        fireEvent.mouseUp(document);

        expect(useUIStateStore.getState().rightSidebarWidth).toBe(PANEL_WIDTH);
    });
});
