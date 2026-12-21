import { describe, expect, it } from "vitest";

import { checkpointsAvailable, checkpointsConfirmation, checkpointsLabel } from "./checkpoints-text";

describe("the Checkpoints switch", () => {
    it("says on the switch whether turns are recorded", () => {
        expect(checkpointsLabel(false)).toContain("off");
        expect(checkpointsLabel(true)).toContain("turns are recorded");
        expect(checkpointsLabel(true)).not.toContain("not recording");
    });

    it("says in the question what is kept and where, what stays on this computer, what a restore does not undo and that a folder too large switches it off", () => {
        const text = checkpointsConfirmation("neore");

        expect(text).toContain("“neore”");
        expect(text).toContain("on this computer");
        expect(text).toContain("never sent to Neore's servers");
        expect(text).toContain("does not undo commands the agent ran");
        expect(text).toContain("the agent still remembers the later turns");
        expect(text).toContain("too large to copy, this switches itself off");
        expect(text).not.toContain("not recording");
    });

    it("says on Windows that nothing is copied, instead of claiming turns are recorded", () => {
        expect(checkpointsAvailable("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Electron/45.0.0")).toBe(false);
        expect(checkpointsAvailable("Mozilla/5.0 (X11; Linux x86_64) Electron/45.0.0")).toBe(true);
        expect(checkpointsLabel(true, false)).toContain("not available on Windows");
        expect(checkpointsLabel(true, false)).not.toContain("recorded");
        expect(checkpointsConfirmation("neore", false)).toContain("not available on Windows");
        expect(checkpointsConfirmation("neore", false)).not.toContain("a copy of its files is kept");
    });
});
