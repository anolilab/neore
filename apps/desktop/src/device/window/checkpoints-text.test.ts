import { describe, expect, it } from "vitest";

import { checkpointsConfirmation, checkpointsLabel } from "./checkpoints-text";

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
});
