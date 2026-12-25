import { describe, expect, it } from "vitest";

import { ownReplyOutcome, replyAlertWanted } from "./chat-toasts";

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

    it("does not judge a stream that ended before its reply was written by the turn before it", () => {
        const earlierFailed = [{ role: "user" }, { role: "assistant", status: "error" }, { role: "user" }];

        expect(ownReplyOutcome(earlierFailed)).toBeUndefined();
        expect(ownReplyOutcome([{ role: "user" }, { role: "assistant", status: "streaming" }])).toBeUndefined();
        expect(ownReplyOutcome([{ role: "user" }, { role: "assistant", status: "pending" }])).toBeUndefined();
        expect(ownReplyOutcome([])).toBeUndefined();
    });

    it("does not judge a turn a coding agent began itself by the reply before it", () => {
        const divider = { parts: [{ data: { agentLabel: "Claude Code" }, type: "data-ownTurn" }], role: "system" };

        expect(ownReplyOutcome([...finishedReply, divider])).toBeUndefined();
        expect(ownReplyOutcome([...finishedReply, divider, { role: "assistant", status: "failed" }])).toBe("failed");
    });

    it("reads the outcome of the newest turn's own reply", () => {
        expect(ownReplyOutcome([{ role: "user" }, { role: "assistant", status: "error" }, { role: "user" }, { role: "assistant", status: "success" }])).toBe(
            "finished",
        );
        expect(ownReplyOutcome([{ role: "user" }, { role: "assistant", status: "success" }, { role: "user" }, { role: "assistant", status: "failed" }])).toBe(
            "failed",
        );
    });

    it("wants the notice for an unknown outcome when either switch is on, and not when both are off", () => {
        const unknown = [{ role: "user" }];

        expect(replyAlertWanted({ pushFinishedEnabled: false }, unknown)).toBe(true);
        expect(replyAlertWanted({ pushFailedEnabled: false }, unknown)).toBe(true);
        expect(replyAlertWanted({ pushFailedEnabled: false, pushFinishedEnabled: false }, unknown)).toBe(false);
    });
});
