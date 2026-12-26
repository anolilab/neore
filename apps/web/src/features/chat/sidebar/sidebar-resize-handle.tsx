import { useDirection } from "@neore/ui/components/use-direction";
import type { FC, MouseEvent as ReactMouseEvent } from "react";

import { RIGHT_SIDEBAR_MAX_WIDTH, RIGHT_SIDEBAR_MIN_WIDTH, useUIStateStore } from "@/features/layout/stores/ui-state-store";

// Minimum center content width to always keep visible
const MIN_CENTER_WIDTH = 320;
// Left sidebar width from route.tsx: calc(var(--spacing) * 66) = 264px
const LEFT_SIDEBAR_WIDTH = 264;

const SidebarResizeHandle: FC = () => {
    const setRightSidebarWidth = useUIStateStore((s) => s.setRightSidebarWidth);
    const isLeftSidebarOpen = useUIStateStore((s) => s.sidebars["left"]?.isOpen ?? true);
    const isRtl = useDirection() === "rtl";

    const handleMouseDown = (e: ReactMouseEvent) => {
        e.preventDefault();

        // Compute effective max before drag starts so it's stable during the gesture
        const occupiedByLeft = isLeftSidebarOpen ? LEFT_SIDEBAR_WIDTH : 0;
        const effectiveMax = Math.min(RIGHT_SIDEBAR_MAX_WIDTH, window.innerWidth - occupiedByLeft - MIN_CENTER_WIDTH);

        let lastWidth = 0;

        const handleMouseMove = (moveEvent: MouseEvent) => {
            // The panel sits at the page's end, which is the left edge of a right-to-left page.
            const fromEdge = isRtl ? moveEvent.clientX : window.innerWidth - moveEvent.clientX;
            const newWidth = Math.min(effectiveMax, Math.max(RIGHT_SIDEBAR_MIN_WIDTH, fromEdge));

            lastWidth = newWidth;
            // Direct DOM update avoids React re-renders during drag
            const wrapper = document.querySelector("[data-sidebar-right-wrapper]") as HTMLElement | null;

            if (wrapper) {
                wrapper.style.setProperty("--sidebar-width", `${newWidth}px`);
            }
        };

        const handleMouseUp = () => {
            if (lastWidth > 0) {
                setRightSidebarWidth(lastWidth);
            }

            document.body.style.cursor = "";
            document.body.style.userSelect = "";
            document.removeEventListener("mousemove", handleMouseMove);
            document.removeEventListener("mouseup", handleMouseUp);
        };

        document.body.style.cursor = "col-resize";
        document.body.style.userSelect = "none";
        document.addEventListener("mousemove", handleMouseMove);
        document.addEventListener("mouseup", handleMouseUp);
    };

    return (
        <div
            aria-hidden="true"
            className="hover:bg-sidebar-border/60 active:bg-sidebar-border absolute start-0 top-0 z-50 h-full w-1 cursor-col-resize transition-colors"
            onMouseDown={handleMouseDown}
        />
    );
};

export default SidebarResizeHandle;
