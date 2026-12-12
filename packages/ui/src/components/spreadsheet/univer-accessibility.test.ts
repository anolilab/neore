// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

import { observeUniverAccessibility } from "./univer-accessibility";

describe(observeUniverAccessibility, () => {
    afterEach(() => {
        vi.useRealTimers();
        document.body.replaceChildren();
    });

    it("resets a canvas's positive tabindex that Univer writes after inserting it, before the next frame", async () => {
        vi.useFakeTimers({ toFake: ["requestAnimationFrame"] });

        const root = document.createElement("div");
        const canvas = document.createElement("canvas");

        document.body.append(root);
        root.append(canvas);

        const stop = observeUniverAccessibility(root);

        // No node is added here: only the attribute changes.
        canvas.setAttribute("tabindex", "1");
        await Promise.resolve();

        expect(canvas.getAttribute("tabindex")).toBe("0");
        stop();
    });

    it("unnames Univer's notification region that mounts after the sheet, before the next frame", async () => {
        vi.useFakeTimers({ toFake: ["requestAnimationFrame"] });

        const root = document.createElement("div");

        document.body.append(root);

        const stop = observeUniverAccessibility(root);
        const region = document.createElement("section");

        region.setAttribute("aria-live", "polite");
        region.setAttribute("aria-label", "Notifications alt+T");
        root.append(region);
        await Promise.resolve();

        // No frame has run (they are faked), so the repair ran in the observer's own callback.
        expect(region.hasAttribute("aria-label")).toBe(false);
        stop();
    });
});
