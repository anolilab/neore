import { describe, expect, it } from "vitest";

import { TAINT_VERSION } from "../../devices/lib/taint-version";
import { taintOfSession } from "./session-taint";

describe(taintOfSession, () => {
    it("is what the session recorded when it could name every source", () => {
        expect(taintOfSession({ handoffSentAt: 1, taintedBy: ["files"], taintVersion: TAINT_VERSION })).toStrictEqual(["files"]);
        expect(taintOfSession({ handoffSentAt: 1, taintVersion: TAINT_VERSION })).toStrictEqual([]);
    });

    it("does not vouch for an earlier session that was handed another chat's turns, or is about to be", () => {
        expect(taintOfSession({ handoffSentAt: 1 })).toStrictEqual(["web"]);
        expect(taintOfSession({}, true)).toStrictEqual(["web"]);
        expect(taintOfSession({ handoffSentAt: 1, taintedBy: ["files"] })).toStrictEqual(["web", "files"]);
    });

    it("leaves an earlier session alone that was handed nothing", () => {
        expect(taintOfSession({})).toStrictEqual([]);
    });
});
