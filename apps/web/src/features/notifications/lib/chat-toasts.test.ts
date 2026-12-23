import { describe, expect, it } from "vitest";

import { replyAlertWanted } from "./chat-toasts";

const finishedReply = [{ role: "user" }, { role: "assistant", status: "success" }];
const failedReply = [{ role: "user" }, { role: "assistant", status: "error" }];

describe("replyAlertWanted", () => {
    it("is on for an account that never chose, and while the settings load", () => {
        expect(replyAlertWanted(undefined, finishedReply)).toBe(true);
        expect(replyAlertWanted({}, failedReply)).toBe(true);
    });

    it("follows the finished switch for a reply that finished, and not the failed one", () => {
        expect(replyAlertWanted({ pushFinishedEnabled: false }, finishedReply)).toBe(false);
        expect(replyAlertWanted({ pushFailedEnabled: false }, finishedReply)).toBe(true);
    });

    it("follows the failed switch for a reply that failed, so a failure is not lost with finished off", () => {
        expect(replyAlertWanted({ pushFinishedEnabled: false }, failedReply)).toBe(true);
        expect(replyAlertWanted({ pushFailedEnabled: false }, failedReply)).toBe(false);
    });
});
