import { describe, expect, it } from "vitest";

import { internal } from "../_generated/internal";
import { LAPSE_UNCLAIMED_JOB_REF, RUN_JOB_ONCE_REF } from "./job-once-refs";

describe("job-once-refs", () => {
    it("names the same functions as the generated references", () => {
        expect(RUN_JOB_ONCE_REF).toBe(internal.lib.job_once.runJobOnce.__lunoraRef);
        expect(LAPSE_UNCLAIMED_JOB_REF).toBe(internal.lib.job_once.lapseUnclaimedJob.__lunoraRef);
    });
});
