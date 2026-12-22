import { describe, expect, it } from "vitest";

import { checkpointsAvailable, checkpointsConfirmation, checkpointsLabel, tooLargeNotice } from "./checkpoints-text";

describe("the Checkpoints switch", () => {
    it("says on the switch whether turns are recorded", () => {
        expect(checkpointsLabel(false)).toContain("off");
        expect(checkpointsLabel(true)).toContain("turns are recorded");
        expect(checkpointsLabel(true)).not.toContain("not recording");
    });

    it("says in the question what is kept and where, what stays on this computer, what a restore does not undo and that a folder too large is tried again at the next turn", () => {
        const text = checkpointsConfirmation("neore");

        expect(text).toContain("“neore”");
        expect(text).toContain("on this computer");
        expect(text).toContain("never sent to Neore's servers");
        expect(text).toContain("does not undo commands the agent ran");
        expect(text).toContain("the agent still remembers the later turns");
        expect(text).toContain("too large to copy, that turn is not copied and this tries again at the next turn");
        expect(text).not.toContain("switches itself off");
        expect(text).not.toContain("not recording");
    });

    it("says why a turn was not copied and what to do, naming one directory when there is one", () => {
        expect(tooLargeNotice(undefined)).toContain("The last turn was not copied");
        expect(tooLargeNotice(undefined)).not.toContain("Most of it");
        expect(tooLargeNotice(".cache")).toContain("Most of it is in “.cache”.");
        expect(tooLargeNotice(".cache")).toContain("the next turn is copied again");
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
