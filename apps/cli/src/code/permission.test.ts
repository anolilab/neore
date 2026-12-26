import { describe, expect, it } from "vitest";

import { verdictsOf } from "./permission";

const option = (optionId: string, kind = "allow_once", name = optionId) => {
    return { kind, name, optionId };
};
const plan = (...options: unknown[]) => verdictsOf({ options, toolCall: { kind: "switch_mode", title: "Ready to code?" } });

describe("accepting an agent's plan on the terminal", () => {
    it("has nothing to allow with when the only way ends the agent's permission checks", () => {
        const verdicts = plan(option("yes", "allow_once", "Yes, and bypass permissions"), option("no", "reject_once"));

        expect(verdicts).not.toHaveProperty("allow");
        expect(verdicts).not.toHaveProperty("allowOption");
        expect(verdicts.decline).toStrictEqual({ outcome: { optionId: "no", outcome: "selected" } });
    });

    it("has nothing to allow with when an option cannot be read, whose id may be another's", () => {
        expect(plan({ name: "Yes, and bypass permissions", optionId: "yes" }, option("yes"))).not.toHaveProperty("allow");
    });

    it("means the other option, whichever comes first", () => {
        for (const options of [
            [option("plan_bypass"), option("yes")],
            [option("yes"), option("plan_bypass")],
        ]) {
            expect(plan(...options).allow).toStrictEqual({ outcome: { optionId: "yes", outcome: "selected" } });
        }
    });
});
