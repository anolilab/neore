import { describe, expect, it } from "vitest";

import { checkpointsConfirmation, checkpointsLabel } from "./checkpoints-text";

describe("the Checkpoints switch", () => {
    it("says plainly, on the switch and in the question, that no turn is recorded yet", () => {
        expect(checkpointsLabel(false)).toContain("not recording turns yet");
        expect(checkpointsLabel(true)).toContain("not recording turns yet");
        expect(checkpointsConfirmation("neore")).toContain("not recording agent turns yet");
        expect(checkpointsConfirmation("neore")).toContain("nothing can be rolled back");
        expect(checkpointsConfirmation("neore")).toContain("“neore”");
    });
});
